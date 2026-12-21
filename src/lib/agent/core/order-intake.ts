/**
 * La ficha de pedido se actualiza con lo NUEVO (Dirección/Supervisión, 13/12).
 *
 * `advanceOrderForm` recibe la ficha como quedó la última vez y la foto de la conversación, y lee
 * solo los mensajes que llegaron después del último leído (`cursor`). Cada mensaje se interpreta
 * una vez: la misma foto otra vez no cambia nada, y el modelo nunca vuelve a leer un mensaje viejo.
 *
 * Quién lee qué:
 *  - El CÓDIGO lee todo lo que tiene forma fija: la respuesta a cada pregunta del agente
 *    (modalidad, sucursal, cobertura, opción de una aclaración, "para hoy", medio de pago), la
 *    presencia de un dato de facturación (por la marca que deja el filtro, nunca el dato), una
 *    receta, una cancelación, lo que escribe el operador (sus compromisos) y el cierre del menú.
 *  - El MODELO solo dice qué productos nombra un mensaje nuevo del cliente. Recibe ese mensaje ya
 *    filtrado y con el control final, y lo que devuelve se comprueba contra el texto (order-summary.ts).
 *    Con un reclamo o una urgencia no se lo llama.
 *
 * Con el menú del bot en curso no se lee nada: el pedido es del menú, y se lee entero cuando cierra.
 * Con un operador presente la ficha se sigue actualizando; el agente no le escribe al cliente.
 */
import { answersOnlyBranch, matchBranch, type KnownBranch } from "./branch-question";
import { isClosingOnly } from "./closing";
import { cleanUsage, conversationKey, knownBranches, segmentMs } from "./decide";
import { crossMessageCodes, finalCheck, type LeakCode } from "./final-check";
import { HOME_DELIVERY_OPTION, MENU_LEAVE_ORDER_OPTIONS, MENU_ORDER_FLOW_FRAGMENT, MENU_ORDER_OPTION, PICKUP_OPTION, prescriptionLinkRegex } from "./gate-patterns";
import { closedOrderRound, runGates } from "./gates";
import { isGreetingOnly } from "./greeting";
import { planBranches } from "./insurer-reply";
import { readInsurers } from "./insurer-written";
import type { AgentModel, ExtractOutput, KnowledgeSource, ModelMessage, ModelResult, ModelUsage } from "./model";
import { saysCancellation } from "./operator-matters";
import {
  addCommitment, addItem, cancelForm, commitmentKind, detailKey, emptyForm, eventsNotice, hasOrder, isActive, markReady, markTaken, matchOption, notePrescription, noteReceipt,
  planOf, refreshClarifications, removeItem, settlePlan, setDetail, setField, setInsurers, setItemField, settleCommitments, settleModified, tickCommitments, type FormEvent, type FormItem, type Meta, type OrderForm,
} from "./order-form";
import { checkItems, MAX_MESSAGES, SAYS_PRESCRIPTION, SAYS_RECEIPT, summarizeOrder, wellFormed, type OrderSummaryResult } from "./order-summary";
import type { GeoClient } from "./geo";
import { deliveryFor, geoFor, knownPlaces, nearestToMessage, shippingGeoFor, shippingGeoOn } from "./geo-locate";
import { asksPlace, placeAt, placeText, type PlaceAsk, type PlaceText } from "./geo-place";
import { NONE_OPEN_TODAY_TEXT, OPEN_TODAY_START, ORDER_TAKEN_TEXT, SUGGEST_PICKUP_ONE_END, SUGGEST_PICKUP_TWO_END, TOKEN_REMINDER_TEXT, askedIn, isWaitNotice, optionPromotionText } from "./order-texts";
import { DEFAULT_PII_FILTER_CONFIG, PLACEHOLDER_LABELS, filterConversation, readSafeText, type FilteredMessage, type PiiCounts, type PiiFilterConfig } from "./pii-filter";
import { isContraceptivePlan, namesContraceptive, PLAN_PICKUP_END, withContraceptivePlan, withoutVariantBase } from "./plans";
import { asksShippingAddress, bringsAddress } from "./shipping";
import { asksForProduct, compiled, isMenuClosing } from "./text-rules";
import type { ConversationSnapshot, OrderMode, SnapshotMessage } from "./types";

export interface IntakeDeps {
  model: AgentModel;
  knowledge: KnowledgeSource | null;
  branchNames?: Readonly<Record<string, string>>;
  /** El servicio de mapas (15/12). Se usa solo con el interruptor de la configuración prendido. */
  geo?: GeoClient;
}

export interface IntakeResult {
  /** La ficha nueva. La que entró no se toca. */
  form: OrderForm;
  /** Los cambios de esta vuelta. */
  events: FormEvent[];
  /** El aviso para el operador, si hubo un cambio importante o venció un compromiso. Uno solo. */
  notice: string | null;
  /** Lo que el cliente escribió desde la última respuesta se leyó como parte del pedido. */
  consumed: boolean;
  /** El resumen del pedido que cerró el menú, si se leyó en esta vuelta y el cierre es lo último: no hace falta armarlo de nuevo. */
  seededSummary: OrderSummaryResult | null;
  /** Las sucursales más cercanas al lugar que el cliente dio al contestar dónde retira. Vale para esta vuelta: no se guarda. */
  suggested: string[];
  /** Lo que falta para ubicar el lugar que acaba de dar (17/12). */
  askPlace: PlaceAsk | null;
  modelUsage: ModelUsage[];
  /** Si el control final frenó un mensaje antes de mandarlo al modelo: los códigos, nunca el texto. */
  leakCodes: LeakCode[];
  /** Cuántos datos reemplazó el filtro en la conversación, por tipo. `null` si no llegó a correr. */
  replaced: PiiCounts | null;
}

const L = "\\p{L}";
const word = (source: string) => new RegExp(`(?<![${L}])(?:${source})(?![${L}])`, "iu");
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const wordsOf = (text: string) => fold(text).split(/[^\p{L}\p{Nd}]+/u).filter(Boolean);

/** Dicho sin que nadie pregunte, solo lo que no deja dudas. "Mandame un jarabe" pide un producto: no elige el envío. */
const SAYS_PICKUP = word("retir[a-záéíóú]*|pas(?:o|ar|amos|ar[ií]a)(?: a)? (?:a )?buscar(?:lo|la|los|las)?|(?:lo|la|los|las) busco|voy a buscar(?:lo|la|los|las)?");
const SAYS_DELIVERY = word("a (?:mi )?domicilio|a (?:mi )?casa|delivery|(?:con|por) env[ií]o|env[ií]o a");
/** Como respuesta a "¿Lo retirás o te lo enviamos?" alcanza con menos. */
const ANSWERS_PICKUP = word("retir[a-záéíóú]*|busc[a-záéíóú]*|pas[oa]|paso por|sucursal|local|farmacia");
const ANSWERS_DELIVERY = word("env[ií][a-záéíóú]*|mand[a-záéíóú]*|tra[eé][a-záéíóú]*|llev[a-záéíóú]*|domicilio|casa|delivery");
const SAYS_PRIVATE = word("particular|sin obra social|sin cobertura");
const SAYS_NO = word("no|ma[nñ]ana|otro d[ií]a|cuando puedan|sin apuro");
/** Acepta la sucursal que se le sugirió. */
const ACCEPTS = word("s[ií]|dale|ok|okey|bueno|buen[ií]simo|perfecto|listo|de una|joya|ah[ií]|en esa|esa");
const SAYS_YES = word("s[ií]|dale|hoy|urgente|ya|cuanto antes|lo antes posible|por favor|porfa");
const SAYS_TODAY = word("(?:para|lo necesito|lo quiero|la necesito|la quiero) hoy|hoy mismo");
const SAYS_NOT_TODAY = word("para ma[nñ]ana|no es para hoy|no (?:lo|la) necesito hoy");
const QUESTION = /[?¿]/;
/** "No lo retiro", "no me lo manden": una modalidad negada no es una elección. */
const NOT_PICKUP = /(?<![\p{L}])no\s+(?:(?:lo|la|los|las|me|te|se)\s+){0,2}(?:retir|busc|pas[oa])[\p{L}]*/giu;
const NOT_DELIVERY = /(?<![\p{L}])no\s+(?:(?:lo|la|los|las|me|te|se)\s+){0,2}(?:mand|env[ií]|tra[eéi]|llev)[\p{L}]*/giu;
/** "Mandámelo a Los Inventados 742": pide el envío y escribe adónde, con palabras que el filtro no reconoce como una dirección. */
const SENDS_TO = /(?<![\p{L}])(?:mand|env[ií]|llev|tra[eé])[\p{L}]*\s+(?:\p{L}+\s+){0,2}?a(?:l)?\s+(?:\p{L}+\s+){1,4}\d{2,5}(?![\p{Nd}])/iu;
/** El nombre de un archivo escrito a mano puede llevar el nombre de una persona. */
const FILE_NAME = /[\p{L}\p{Nd}_-]+\.(?:pdf|jpe?g|png|heic|webp|gif|docx?)(?![\p{L}])/iu;
/** Una respuesta libre que nombra un dato, o trae un número largo, no se copia en la ficha. */
const SENSITIVE_ANSWER = /(?<![\p{L}])(?:token|clave|c[oó]digo|contrase[nñ]a|pin|dni|documento|afiliad[oa]|credencial|carnet|tarjeta|cvv|cbu|alias)(?![\p{L}])|\d{4,}|\[/iu;
export const READ_CONVERSATION = "leer la conversación";
const NOT_YET = word("todav[ií]a no|no (?:la |lo )?s[eé]|no (?:la |lo )?tengo|despu[eé]s te (?:la |lo )?(?:paso|digo|mando)|ahora te (?:la |lo )?(?:paso|digo|mando)");
const ADDS = word("agreg[a-záéíóú]*|sum[aá](?:me|le|les)|tambi[eé]n (?:quiero|necesito|llevo)|adem[aá]s");
/**
 * "Mejor uno y lo retiro", "que sean tres", "perdón, dos": cambia la cantidad sin volver a nombrar el producto. La cantidad tiene que
 * quedar sola (al final, antes de una coma o de "y"): "mejor uno de estos días", "perdón, una consulta" no son esto.
 */
const CHANGES_QUANTITY = /(?<!\p{L})(?:mejor|que sean?|perd[oó]n|al final|en realidad)(?!\p{L})[,:]?\s+(?:que sean?\s+)?(un[oa]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|\d{1,2})(?=\s*(?:$|[,.;!\n]|y\s|nom[aá]s(?!\p{L})))/iu;
const WHOLE_ORDER = word("pedido|compra|todo");
/** "Sacame la crema", "sin el jarabe": una baja de un producto, dicha sin la palabra cancelar. */
const REMOVES = word("sac[aá](?:me|lo|la|los|las|le)?|quit[aá](?:me|lo|la|los|las|le)?|sin (?:el|la|los|las)");
const takesOut = (text: string) => saysCancellation(text) || REMOVES.test(text);
/** Palabras que no nombran un producto en un mensaje de baja. */
const CANCEL_FILLER = new Set("el la los las lo un una unos unas de del al a y o que me te se por favor porfa mejor ya no si quiero necesito gracias hola dar baja final es eso ese esa esto".split(" "));
const ASKS_DNI = word("dni|documento");
const ASKS_AFFILIATE = word("afiliad[oa]|credencial|carnet");
const COURTESY = word("gracias por (?:esperar|la espera|aguardar)|disculp[aáe]\\p{L}* la demora|perd[oó]n por la demora|ya estoy con vos|un momento|un segundo|aguardame");
const mark = (kind: keyof typeof PLACEHOLDER_LABELS) => `[${PLACEHOLDER_LABELS[kind]}`;
/** Hasta cuánto de una respuesta libre se anota tal cual. */
const MAX_FREE_ANSWER = 120;

function readMode(text: string, answering: boolean): OrderMode | null {
  const exact = text.trim();
  if (exact === HOME_DELIVERY_OPTION) return "delivery";
  if (exact === PICKUP_OPTION) return "pickup";
  const sends = SENDS_TO.test(text);
  const pickupText = text.replace(NOT_PICKUP, " ");
  const deliveryText = text.replace(NOT_DELIVERY, " ");
  const pickup = (answering ? ANSWERS_PICKUP : SAYS_PICKUP).test(pickupText) || SAYS_PICKUP.test(pickupText);
  const delivery = sends || (answering ? ANSWERS_DELIVERY : SAYS_DELIVERY).test(deliveryText) || SAYS_DELIVERY.test(deliveryText);
  return pickup === delivery ? null : pickup ? "pickup" : "delivery";
}

const clone = (form: OrderForm): OrderForm => JSON.parse(JSON.stringify(form)) as OrderForm;

/**
 * Sin la toma del pedido (el tema "pedidos y pagos" fuera del alcance): no se lee nada, no sale nada al modelo ni al servicio de
 * mapas, y lo que quedó guardado de antes no se reanuda. La ficha que se devuelve está vacía.
 */
export function idleIntake(s: ConversationSnapshot): IntakeResult {
  return { form: emptyForm(conversationKey(s), segmentMs(s) ?? 0), events: [], notice: null, consumed: false, seededSummary: null, suggested: [], askPlace: null, modelUsage: [], leakCodes: [], replaced: null };
}

/**
 * La ficha como estaba, sin leer lo nuevo (un turno con una consulta clínica): no se anota nada, no sale nada al modelo ni al servicio
 * de mapas, y el cursor no avanza. Lo que el cliente escribió se lee cuando el turno deje de ser de una persona.
 */
export function heldIntake(prior: OrderForm | null, s: ConversationSnapshot): IntakeResult {
  const key = conversationKey(s), start = segmentMs(s);
  const form = prior !== null && prior.conversationKey === key && (start === null || prior.segmentStartAt === start) ? clone(prior) : emptyForm(key, start ?? 0);
  return { form, events: [], notice: null, consumed: form.turnConsumed, seededSummary: null, suggested: [], askPlace: null, modelUsage: [], leakCodes: [], replaced: null };
}

export async function advanceOrderForm(prior: OrderForm | null, s: ConversationSnapshot, deps: IntakeDeps): Promise<IntakeResult> {
  const key = conversationKey(s);
  const start = segmentMs(s);
  const untouched = (form: OrderForm): IntakeResult => ({ form, events: [], notice: null, consumed: form.turnConsumed, seededSummary: null, suggested: [], askPlace: null, modelUsage: [], leakCodes: [], replaced: null });
  // Sin tramo conocido no se sabe qué es de esta compra y qué de una anterior: no se lee nada.
  const own = prior !== null && prior.conversationKey === key ? prior : null;
  if (start === null) return untouched(own ? clone(own) : emptyForm(key, 0));
  // Otro tramo, u otra conversación: la ficha empieza de nuevo. Una compra anterior no se da por válida.
  let form = prior !== null && prior.conversationKey === key && prior.segmentStartAt === start ? clone(prior) : emptyForm(key, start);

  // Apagado, fuera de alcance, en pausa, resuelta o con la foto mal armada: no se lee nada.
  const gate = runGates(s);
  if (gate.action === "silent" && gate.gate <= 6) return untouched(form);

  const all = s.messages.map((m) => ({ ...m, at: new Date(m.at) }));
  let from = 0;
  if (form.cursor !== null) {
    const seen = all.findIndex((m) => m.id === form.cursor);
    // El último mensaje leído ya no está en la foto: no se puede saber qué es nuevo. Se empieza de nuevo.
    if (seen === -1) form = emptyForm(key, start);
    else from = seen + 1;
  }
  // Al leer la conversación entera, lo anterior al último pedido que cerró el menú ya fue de otra ficha: no se lee.
  if (form.cursor === null) {
    const closings = all.flatMap((m, i) => (m.at.getTime() >= start && !m.isInternalNote && isMenuClosing(m) && closedOrderRound({ ...s, messages: all.slice(0, i + 1), triggerMessageId: m.id }) !== null ? [i] : []));
    if (closings.length >= 2) from = closings[closings.length - 2] + 1;
  }
  const knowledge = deps.knowledge;
  const now = new Date(s.now).getTime();
  const known = new Set(form.events);
  const result: IntakeResult = { form, events: [], notice: null, consumed: false, seededSummary: null, suggested: [], askPlace: null, modelUsage: [], leakCodes: [], replaced: null };
  // Por reloj no hay ningún mensaje nuevo que ubicar: no sale nada al servicio de mapas.
  // Cada uso con su interruptor (19/12): la sucursal más cercana para retirar, y la zona del envío.
  const geo = s.clock === true ? null : geoFor(s.config, deps.geo, "nearness");
  const zoneGeo = s.clock === true ? null : shippingGeoFor(s.config, deps.geo, "zone");
  const places = geo === null && zoneGeo === null ? [] : knownPlaces(knowledge);
  const finish = (): IntakeResult => {
    result.events = form.events.filter((e) => !known.has(e));
    result.notice = eventsNotice(result.events);
    result.consumed = form.turnConsumed;
    return result;
  };
  // El aviso del cambio anterior ya salió: la ficha vuelve a su estado.
  settleModified(form);

  const filterConfig: PiiFilterConfig = { ...DEFAULT_PII_FILTER_CONFIG, prescriptionDomains: s.config.prescriptionDomains, insurers: knowledge?.insurers ?? [], contactNames: [...(s.contactNames ?? [])] };
  let whole;
  try { whole = filterConversation(all, filterConfig); } catch { return untouched(own && own.segmentStartAt === start ? clone(own) : emptyForm(key, start)); }
  // El nombre para preguntar y las opciones de cada aclaración pendiente son los de la hoja de ahora, no los que traiga la ficha.
  if (knowledge !== null) refreshClarifications(form, (product) => knowledge.productClarification?.(product) ?? null);
  result.replaced = whole.counts;
  const safeById = new Map<string, FilteredMessage>(whole.messages.map((m) => [m.id, m]));
  const cross = crossMessageCodes(whole.messages);
  const crossById = new Map(whole.messages.map((m, i) => [m.id, cross[i]]));
  const branches: KnownBranch[] = knownBranches(knowledge, deps.branchNames ?? {}) ?? [];
  const isProgram = (id: string) => knowledge?.insurers.find((i) => i.id === id)?.kind === "programa";
  // Con un reclamo o una urgencia la conversación es de una persona: no se llama al modelo.
  const modelAllowed = knowledge !== null && !(gate.action === "derive" && (gate.gate === 9 || gate.gate === 10));
  const isPublic = (m: SnapshotMessage) => !m.isInternalNote && m.author !== "unknown";
  /** Una pregunta por el lugar se hace una vez por tramo. */
  const alreadyAsked = (ask: PlaceAsk) => all.some((m) => m.author === "agent" && m.at.getTime() >= start && asksPlace(m.text, ask));
  /** Si la tanda que se está leyendo es la última del cliente: la que disparó esta vuelta. */
  let readingLatest = true;

  /** Los productos que nombra esa tanda de mensajes del cliente. `null` si no se pudieron leer. */
  async function extract(run: readonly SnapshotMessage[]) {
    // El reclamo o la urgencia frenan la lectura de lo que llega ahora. Lo anterior se lee como se habría leído en su momento.
    if (knowledge === null || (!modelAllowed && readingLatest)) return null;
    const texts = run.flatMap((m) => { const safe = safeById.get(m.id); return safe ? [{ id: m.id, text: safe.text, plain: readSafeText(safe.text) }] : []; }).slice(-MAX_MESSAGES);
    // Solo marcas del filtro (un link de receta, un dato tapado): no hay nada que leer.
    if (!texts.some((t) => /\p{L}{3}/u.test(t.plain.replace(/\[[^\]]*\]/g, "")))) return [];
    // Una dirección o el nombre de un archivo que el filtro no tapó: ese mensaje no sale. Los productos los lee el operador.
    if (texts.some((t) => SENDS_TO.test(t.plain) || FILE_NAME.test(t.plain))) return null;
    const alone = finalCheck(texts.map((t) => t.text));
    const found = new Set<LeakCode>([...(alone.ok ? [] : alone.codes), ...texts.flatMap((t) => crossById.get(t.id) ?? [])]);
    if (found.size > 0) { result.leakCodes = [...new Set([...result.leakCodes, ...found])]; return null; }
    const sent: ModelMessage[] = texts.map((t, i) => ({ n: i + 1, author: "cliente", text: t.text }));
    let r: ModelResult<ExtractOutput>;
    try { r = await deps.model.extract({ messages: sent }); } catch { return null; }
    if (!r || typeof r !== "object" || typeof r.ok !== "boolean") return null;
    const usage = cleanUsage(r.usage, "extract");
    if (usage) result.modelUsage.push(usage);
    if (!r.ok) return null;
    if (!wellFormed(r.value)) return null;
    return checkItems(r.value, texts);
  }

  const insurerName = (id: string) => knowledge?.insurerDisplayName(id) ?? id;
  const shownBranch = (id: string) => `TKL ${(branches.find((b) => b.id === id)?.name ?? "").replace(/^tkl\s+/i, "")}`.trim();
  /** Con un anticonceptivo en el pedido, la cobertura es el plan, y se retira solo donde se atiende (17/12). */
  const withPlan = (meta: Meta) => { if (knowledge !== null) settlePlan(form, knowledge.insurers, (id) => planBranches(id, knowledge), insurerName, shownBranch, meta); };
  /** La pregunta del plan ofrece también el envío: "prefiero el envío" lo elige. Con una sucursal nombrada, eligió esa. */
  const prefersDelivery = (text: string, previous: SnapshotMessage | null) => form.asked?.kind === "pickup_branch" && (previous?.text ?? "").includes(PLAN_PICKUP_END) && !QUESTION.test(text) && matchBranch(text, branches, false).kind === "none";
  const active = () => form.items.filter((i) => i.status !== "quitado");
  /** El ítem al que se refiere ese producto: el de igual nombre, o el único que lo contiene o está contenido. */
  const itemFor = (product: string | null): FormItem | null => {
    if (product === null) return null;
    const wanted = wordsOf(product);
    const same = active().filter((i) => wordsOf(i.product).join(" ") === wanted.join(" "));
    if (same.length === 1) return same[0];
    const related = active().filter((i) => { const have = wordsOf(i.product); return wanted.every((w) => have.includes(w)) || have.every((w) => wanted.includes(w)); });
    return same.length === 0 && related.length === 1 ? related[0] : null;
  };

  /** Lo que se puede anotar de una respuesta libre. Con forma de dato, solo que hay que leerla. */
  const freeAnswer = (run: readonly SnapshotMessage[], safe: string, raw: string): string => {
    const filtered = run.flatMap((m) => { const f = safeById.get(m.id); return f ? [f.text] : []; });
    return SENSITIVE_ANSWER.test(safe) || SENSITIVE_ANSWER.test(raw) || filtered.length !== run.length || !finalCheck(filtered).ok ? READ_CONVERSATION : safe.slice(0, MAX_FREE_ANSWER);
  };

  /**
   * Una tanda de mensajes seguidos del cliente, en orden. Se lee junta, salvo que un mensaje
   * cancele o cambie la modalidad que dijo otro de la misma tanda: ahí se corta, para que leerla
   * entera dé lo mismo que haberla leído mensaje por mensaje.
   */
  async function readCustomer(run: readonly SnapshotMessage[], previous: SnapshotMessage | null): Promise<void> {
    const answering = form.asked?.kind === "mode";
    const parts: SnapshotMessage[][] = [[]];
    let said: OrderMode | null = null;
    for (const m of run) {
      const text = m.text ?? "";
      const mode = text === "" || QUESTION.test(text) ? null : readMode(text, answering || prefersDelivery(text, previous));
      const cancels = text !== "" && takesOut(text);
      const current = parts[parts.length - 1];
      if (current.length > 0 && (cancels || (mode !== null && said !== null && mode !== said))) parts.push([m]);
      else current.push(m);
      if (mode !== null) said = mode;
    }
    let consumed = false;
    for (const part of parts) {
      form.turnConsumed = false;
      await readPart(part, previous);
      if (part.length > 0) withPlan({ at: part[part.length - 1].at.getTime(), messageId: part[part.length - 1].id, by: "cliente" });
      consumed = consumed || form.turnConsumed;
    }
    form.turnConsumed = consumed;
  }

  async function readPart(run: readonly SnapshotMessage[], previous: SnapshotMessage | null): Promise<void> {
    const last = run[run.length - 1];
    const meta: Meta = { at: last.at.getTime(), messageId: last.id, by: "cliente" };
    const raw = run.map((m) => m.text ?? "").join("\n").trim();
    const safe = run.map((m) => { const f = safeById.get(m.id); return f ? readSafeText(f.text) : ""; }).join("\n").trim();
    const asks = QUESTION.test(raw);
    // La pregunta del agente que esta tanda contesta: tiene que ser lo último que se le dijo.
    const q = form.asked !== null && previous !== null && previous.author === "agent" && form.asked.messageId === previous.id ? form.asked : null;
    /** Contesta en qué barrio o localidad queda la dirección que ya había dado: el lugar es esa dirección, ahí. */
    const givesLocality = q !== null && asksPlace(previous?.text ?? null, "locality");
    const place = (): PlaceText | null => (givesLocality ? placeAt(all, all.indexOf(last), places) : placeText(raw, places));
    let resolved = false;
    const took = (events: readonly FormEvent[]) => { if (events.length > 0) resolved = true; return events.length > 0; };
    const answered = () => { form.asked = null; };

    // Una receta: el link de una plataforma (se anota el dominio configurado) o un adjunto que el cliente llama receta.
    const attachments = run.filter((m) => m.attachment !== null).length;
    const providers = s.config.prescriptionDomains.filter((domain) => { const rx = compiled(prescriptionLinkRegex([domain])); return run.some((m) => m.text !== null && rx.test(m.text)); }).map((d) => d.replace(/\\/g, ""));
    const prescription = SAYS_PRESCRIPTION.test(raw);
    if (providers.length > 0 || (attachments > 0 && prescription)) { took(notePrescription(form, { providers, attachments: prescription ? attachments : 0 }, meta)); resolved = true; }
    // Un comprobante se anota, pero lo mira una persona: no cuenta como parte de la toma del pedido.
    else if (attachments > 0 && SAYS_RECEIPT.test(raw)) noteReceipt(form, meta);
    // Un adjunto que no es una receta (un comprobante, o no se sabe qué): lo mira una persona, diga lo que diga el resto del mensaje.
    const otherAttachment = attachments > 0 && !prescription;

    // Una cancelación. Si nombra uno solo de varios productos, se quita ese; si no, es el pedido.
    if (raw !== "" && takesOut(raw) && hasOrder(form) && isActive(form)) {
      const said = wordsOf(raw);
      // Un producto queda nombrado por una palabra suya que no comparte con los demás.
      const named = active().filter((i) => wordsOf(i.product).some((w) => said.includes(w) && !active().some((other) => other !== i && wordsOf(other.product).includes(w))));
      const shared = active().some((i) => wordsOf(i.product).some((w) => said.includes(w)));
      const other = said.filter((w) => !CANCEL_FILLER.has(w) && !/^(?:cancel|sac|quit|sin$)/.test(w) && !active().some((i) => wordsOf(i.product).includes(w)));
      if (WHOLE_ORDER.test(raw) || (named.length === active().length && named.length > 0)) cancelForm(form, meta);
      else if (named.length === 1) removeItem(form, named[0].id, meta);
      // No nombra nada: es el pedido. Si nombra algo que no se pudo atar a un producto, lo lee el operador.
      else if (named.length === 0 && !shared && other.length === 0 && (saysCancellation(raw) || active().length <= 1)) cancelForm(form, meta);
      else form.itemsUnread = true;
      form.turnConsumed = true;
      return;
    }
    if (!isActive(form)) return;

    // "Mejor uno y lo retiro" (revisión de Codex): cambia la cantidad sin nombrar el producto, y puede venir en la respuesta a otra
    // pregunta, que el modelo no llega a leer. Con un solo producto en el pedido, es de ese. Con más de uno, lo lee el operador.
    const fewer = hasOrder(form) && !asks ? CHANGES_QUANTITY.exec(raw) : null;
    if (fewer !== null) { if (active().length === 1) took(setItemField(form, active()[0].id, "quantity", fewer[1].toLowerCase(), meta)); else if (active().length > 1) form.itemsUnread = true; }

    // Modalidad. Sin que se le pregunte, solo si no es una consulta ("¿hacen envíos?").
    const answersLogistics = q !== null && (q.kind === "mode" || q.kind === "address" || q.kind === "pickup_branch");
    const mode = raw === "" || (asks && !answersLogistics) ? null : readMode(raw, q?.kind === "mode" || (q !== null && prefersDelivery(raw, previous)));
    const modeChanged = mode !== null && took(setField(form, "mode", mode, "cliente", meta));
    if (q?.kind === "mode" && form.mode.value !== null) answered();

    // Sucursal de retiro: al contestar la pregunta, o dicha junto con el retiro. Un mensaje con una dirección no nombra una sucursal.
    if (form.mode.value === "pickup" && branches.length > 0 && raw !== "" && !safe.includes(mark("DIRECCION")) && (q?.kind === "pickup_branch" || !asks)) {
      const match = matchBranch(raw, branches, false);
      // "Sí" a la sucursal que se le sugirió: es la que nombra esa sugerencia, que es lo que el cliente recibió.
      const offered = match.kind !== "one" && q?.kind === "pickup_branch" && !asks && ACCEPTS.test(raw) && !SAYS_NO.test(raw) && (previous?.text ?? "").includes(SUGGEST_PICKUP_ONE_END) ? matchBranch(previous?.text ?? "", branches, false) : null;
      const picked = match.kind === "one" ? match.id : offered !== null && offered.kind === "one" ? offered.id : null;
      const chosen = picked === null ? undefined : branches.find((b) => b.id === picked);
      // Sin la pregunta, solo si la dijo junto con el retiro o el mensaje no dice otra cosa.
      if (chosen && (q?.kind === "pickup_branch" || modeChanged || SAYS_PICKUP.test(raw) || answersOnlyBranch(raw, branches))) {
        const shown = (name: string) => `TKL ${name.replace(/^tkl\s+/i, "")}`;
        const before = branches.find((b) => b.id === form.branch.value);
        took(setField(form, "branch", chosen.id, "cliente", { ...meta, show: shown(chosen.name), ...(before ? { showBefore: shown(before.name) } : {}) }));
        if (q?.kind === "pickup_branch") answered();
      }
    }

    // Contestó dónde retira con un lugar (una dirección, un barrio, una referencia): se le sugiere la más cercana
    // que abra hoy y trabaje con su cobertura. Solo en la tanda que disparó esta vuelta, y una vez.
    const suggestedBefore = (previous?.text ?? "").includes(SUGGEST_PICKUP_ONE_END) || (previous?.text ?? "").includes(SUGGEST_PICKUP_TWO_END);
    if (geo !== null && knowledge !== null && readingLatest && q?.kind === "pickup_branch" && form.mode.value === "pickup" && form.branch.state !== "confirmado" && raw !== "" && !asks && !modeChanged && !suggestedBefore
      // Una localidad o un barrio que la planilla ya conoce se resuelve con la planilla, sin salir al mapa.
      && matchBranch(raw, branches, false).kind === "none") {
      const today = new Date(s.now);
      const time = new Date(today.getTime() - 3 * 3_600_000).toISOString().slice(11, 16);
      const covered = [...form.insurerIds, ...form.programIds];
      const eligible = branches.filter((b) => {
        const hours = knowledge.hoursToday?.(b.id, today) ?? null;
        if (hours !== null && hours.day.when === "today" && hours.day.ranges.length === 0) return false;
        // Lo quiere para hoy y esa ya cerró.
        if (hours !== null && form.forToday.value === true && hours.day.ranges.every((r) => r.to <= time)) return false;
        return covered.every((id) => knowledge.branchesAccepting(id).includes(b.id));
      }).map((b) => ({ id: b.id, point: knowledge.branchPoint?.(b.id) ?? null }));
      const near = await nearestToMessage(geo, place(), eligible, places);
      result.suggested = near.ids;
      // Hay más de un lugar igual, o la referencia no se conoce: se le pregunta lo que falta.
      if (near.ask !== null && !alreadyAsked(near.ask)) { result.askPlace = near.ask; resolved = true; }
      // Con una sugerencia para hacerle, lo que escribió queda leído como parte del pedido.
      if (result.suggested.length > 0) resolved = true;
    }

    // Datos de facturación y de entrega: solo que llegaron. El filtro ya los tapó.
    // Si se lo pidió una persona o el agente, la respuesta entera queda tapada: vale como recibido si trae un número.
    // El recordatorio del token nombra la credencial, pero no pide ningún número.
    const asked = previous !== null && previous.text !== null && previous.author !== "bot" ? previous.text.replace(TOKEN_REMINDER_TEXT, "") : "";
    // Contestó a "Pasame tu dirección" de una consulta de envío, o la escribió en la misma consulta (17/12).
    const shippingQuery = !hasOrder(form) && gate.action === "derive" && gate.gate === 14 && gate.reason === "SHIPPING_COST";
    const gaveForShipping = shippingQuery && previous !== null && asksShippingAddress(previous) && !asks && bringsAddress(raw);
    const gave = !asks && /\d{5,}/.test(raw);
    if (safe.includes(mark("DNI")) || (gave && ASKS_DNI.test(asked))) took(setField(form, "dni", true, "cliente", meta));
    if (safe.includes(mark("AFILIADO")) || (gave && ASKS_AFFILIATE.test(asked))) took(setField(form, "affiliate", true, "cliente", meta));
    // Otra dirección después de la que ya se ubicó, la haya marcado el filtro o no.
    const another = form.delivery !== undefined && form.delivery.messageId !== meta.messageId && !asks && (safe.includes(mark("DIRECCION")) || placeText(raw, knownPlaces(knowledge))?.kind === "address");
    if (form.mode.value !== "pickup" && (another || gaveForShipping || safe.includes(mark("DIRECCION")) || (q?.kind === "address" && !modeChanged && raw !== "" && !asks && !isClosingOnly(raw) && !NOT_YET.test(raw)))) {
      const first = took(setField(form, "address", true, "cliente", meta));
      // Otra dirección después: lo que se había calculado para la anterior deja de valer, haya o no servicio de mapas.
      if (another) Reflect.deleteProperty(form, "delivery");
      // La zona, la distancia y la tarifa del envío, para la nota del operador. Solo con un pedido de envío
      // armado o una consulta por el costo del envío, y solo en la tanda que disparó esta vuelta: una vuelta, una búsqueda.
      // La consulta por el costo sin un pedido la ubica la decisión (18/12, decide.ts), que además le contesta: acá no, para no buscar dos veces.
      if (zoneGeo !== null && knowledge !== null && readingLatest && form.mode.value === "delivery" && hasOrder(form) && (first || another || givesLocality)) {
        // Con el cálculo del costo apagado se identifica solo la zona: ni la distancia ni la tarifa (revisión de Codex).
        const info = await deliveryFor(zoneGeo, place(), { zones: knowledge.deliveryZones?.() ?? [], doubtKm: knowledge.deliveryDoubtKm?.(), branchPoint: (id) => knowledge.branchPoint?.(id) ?? null, known: places, quote: shippingGeoOn(s.config, "fare") });
        if (info !== null) form.delivery = { ...info, messageId: meta.messageId };
        if (info?.result === "ambigua" && !alreadyAsked("locality")) result.askPlace = "locality";
      }
      resolved = true;
      if (q?.kind === "address") answered();
    }
    // No sabe en qué localidad queda la dirección que ya pasó: el pedido sigue, y lo confirma el operador.
    else if (givesLocality && q?.kind === "address" && form.billing.address && raw !== "" && !asks && !modeChanged) { resolved = true; answered(); }

    // Cobertura: la resuelve el filtro, sobre la pregunta y esta respuesta.
    let turn;
    const question = previous !== null && previous.text !== null ? [previous] : [];
    try { turn = filterConversation([...question, ...run], filterConfig); } catch { turn = null; }
    if (turn !== null) {
      // Con el nombre corto de la planilla ("OSIN" por "OSIN (ex IOSIN)"), y la que no está en la lista como la escribió (17/12).
      const told = readInsurers([...question, ...run], knowledge?.insurers ?? [], filterConfig);
      const insurers = withoutVariantBase([...new Set([...turn.insurerIds.filter((id) => !isProgram(id)), ...told.ids])]);
      const coverage = turn.coverage ?? (asks || raw === "" ? null : SAYS_PRIVATE.test(raw) ? "particular" : insurers.length > 0 ? "obra_social" : null);
      if (coverage !== null) {
        took(setField(form, "coverage", coverage, "cliente", meta));
        // Otra obra social reemplaza a la que había: es un cambio, con su aviso si el pedido ya pasó.
        if (coverage !== "obra_social") { form.insurerIds = []; form.unlistedInsurer = false; form.writtenInsurer = null; }
        else if (insurers.length > 0) {
          if (insurers.some(isContraceptivePlan)) form.contraceptive = true;
          // Repite la obra social con el plan ya puesto: no es un cambio.
          const same = withContraceptivePlan(insurers, knowledge?.insurers ?? []).sort().join("|") === form.insurerIds.join("|");
          if (!same) took(setInsurers(form, insurers, insurerName, meta)); form.unlistedInsurer = false; form.writtenInsurer = null; }
        resolved = true;
        if (q?.kind === "coverage") answered();
      }
      const programs = [...turn.insurerIds, ...turn.coverageReplyIds].filter(isProgram);
      if (programs.length > 0) form.programIds = [...new Set([...form.programIds, ...programs])].sort();
      if (turn.unlistedProgram || told.written !== null) form.unlistedInsurer = true;
      if (told.written !== null) form.writtenInsurer = told.written.text;
    }

    // La respuesta a la aclaración de un producto.
    if (q?.kind === "clarification" && q.itemId !== null && q.detail !== null && !asks && safe !== "" && !isClosingOnly(raw)) {
      const detail = form.items.find((i) => i.id === q.itemId)?.details[q.detail];
      if (detail && detail.answer.state === "a_confirmar" && !modeChanged) {
        const option = matchOption(raw, detail.options);
        // Una de las opciones la confirma. Otra cosa se anota como la escribió, para que la confirme el operador.
        took(option !== null ? setDetail(form, q.itemId, q.detail, option, "confirmado", meta) : setDetail(form, q.itemId, q.detail, freeAnswer(run, safe, raw), "a_confirmar_operador", meta));
        answered();
      }
    }

    // "¿Lo necesitás para hoy?"
    if (raw !== "") {
      const today = q?.kind === "today" ? (SAYS_NO.test(raw) ? false : SAYS_YES.test(raw) ? true : null) : asks ? null : SAYS_NOT_TODAY.test(raw) ? false : SAYS_TODAY.test(raw) ? true : null;
      if (today !== null) { took(setField(form, "forToday", today, "cliente", meta)); resolved = true; if (q?.kind === "today") answered(); }
    }

    // El medio de pago, entre los de la hoja.
    if (q?.kind === "payment" && !asks && safe !== "" && !isClosingOnly(raw) && form.mode.value !== null) {
      const option = matchOption(raw, knowledge?.paymentMethods?.(form.mode.value) ?? []);
      took(option !== null ? setField(form, "payment", option, "cliente", meta) : setField(form, "payment", freeAnswer(run, safe, raw), "cliente", meta, "a_confirmar_operador"));
      answered();
    }

    // Los productos: lo único que lee el modelo. Solo si el mensaje pide algo, contesta "¿qué
    // necesitás?", o hay un pedido en marcha y el código no supo de qué habla.
    const requests = asksForProduct(run, null) || (hasOrder(form) && !asks && ADDS.test(raw));
    // Pide algo: el pedido empezó, se pueda o no leer qué producto es.
    if (requests) { form.started = true; resolved = true; }
    const itemsBefore = form.items.length;
    const plain = run.some((m) => m.text !== null && !isClosingOnly(m.text) && !isGreetingOnly(m.text));
    // Que el código haya leído una cosa del mensaje (la modalidad, la sucursal, la dirección) no deja sin leer lo demás (Dirección, 21/12):
    // si el mensaje nombra un producto del pedido, lo lee el modelo también. "Mejor tres del jarabe y lo retiro" cambia las dos cosas.
    // Ante la duda (el modelo no pudo, o lo que leyó no se comprueba en el mensaje) lo anotado queda como estaba y el operador queda avisado.
    const stem = (w: string) => w.replace(/(?:es|s)$/, "");
    const said = wordsOf(raw).map(stem);
    const touches = hasOrder(form) && !asks && active().some((i) => wordsOf(i.product).some((w) => w.length >= 4 && said.includes(stem(w))));
    const wanted = q?.kind === "items" || requests || (hasOrder(form) && !asks && plain && (!resolved || touches));
    // Lo que el modelo no llega a ver (segunda pasada, 22/12): la respuesta a «¿a qué dirección?» va tapada entera. Si el código leyó ahí la
    // modalidad y el mensaje dice algo más (nombra un producto del pedido, o le queda una parte que el código no leyó y no es un lugar), no hay
    // cómo comprobarlo: lo anotado queda como estaba y la ficha avisa que hay algo sin leer.
    const unseen = /\p{L}{3}/u.test(raw) && !/\p{L}{3}/u.test(safe.replace(/\[[^\]]*\]/g, ""));
    const rest = () => raw.split(/[,.;\n]+|\s+(?:y|e|pero)\s+/i).map((clause) => clause.trim()).filter((clause) => /\p{L}{4}/u.test(clause) && readMode(clause, true) === null
      && !isClosingOnly(clause) && !isGreetingOnly(clause) && placeText(clause) === null && matchBranch(clause, branches, false).kind === "none");
    if (unseen && plain && hasOrder(form) && !asks && mode !== null && (touches || rest().length > 0)) form.itemsUnread = true;
    if (wanted && plain) {
      const checked = await extract(run);
      if (checked === null) { if (requests || q?.kind === "items" || touches) { form.itemsUnread = true; if (namesContraceptive(raw)) form.contraceptive = true; } }
      else {
        if (checked.some((x) => x === null) && (requests || q?.kind === "items" || touches)) form.itemsUnread = true;
        for (const x of checked) {
          if (x === null) continue;
          const at: Meta = { ...meta, messageId: x.messageId };
          const { product, presentation, concentration, quantity } = x.fields;
          // Un producto que ya está en el pedido, en un mensaje que no pide nada (se lo leyó porque lo nombra al decir otra cosa): para anotarlo de
          // nuevo tiene que haber evidencia de que quiere otro (segunda pasada, 22/12). Nombrado y nada más, no cambia nada; con otra cantidad u
          // otra presentación no se sabe si es otro o una corrección: no se toca, y la ficha avisa.
          const already = x.kind === "item" && !requests && q?.kind !== "items" ? itemFor(product) : null;
          if (already) { if (quantity !== null || presentation !== null || concentration !== null) form.itemsUnread = true; continue; }
          if (x.kind === "item" && product !== null) {
            addItem(form, { product, presentation, concentration, quantity, contraceptive: x.contraceptive }, knowledge?.productClarification?.(product) ?? null, at);
            form.started = true;
            resolved = true;
          } else if (x.kind === "cancellation") {
            // Solo si se sabe sin dudas de qué producto habla, y el código pudo comprobarlo en el mensaje.
            const target = x.rejected ? null : itemFor(product);
            if (target) took(removeItem(form, target.id, at)); else form.itemsUnread = true;
          } else if (x.kind === "correction") {
            // Sin nombrar el producto y con un solo producto en el pedido, la cantidad nueva es de ese: no hay otro del que pueda ser.
            const target = x.rejected ? null : itemFor(product) ?? (product === null && quantity !== null && presentation === null && concentration === null && active().length === 1 ? active()[0] : null);
            if (target) {
              if (quantity !== null) took(setItemField(form, target.id, "quantity", quantity, at));
              if (concentration !== null) took(setItemField(form, target.id, "concentration", concentration, at));
              if (presentation !== null) {
                // Si es una de las opciones de su aclaración, cambia esa respuesta.
                const d = target.details.findIndex((detail) => matchOption(presentation, detail.options) !== null);
                took(d === -1 ? setItemField(form, target.id, "presentation", presentation, at) : setDetail(form, target.id, d, matchOption(presentation, target.details[d].options) as string, "confirmado", at));
              }
            } else if (product !== null) {
              // No se sabe de qué ítem es: queda como otro, para que lo confirme el operador.
              addItem(form, { product, presentation, concentration, quantity, contraceptive: x.contraceptive }, knowledge?.productClarification?.(product) ?? null, at, "a_confirmar");
              resolved = true;
            } else form.itemsUnread = true;
          }
        }
        if (q?.kind === "items" && (active().length > 0 || form.prescription.received)) answered();
      }
      // Contestó qué necesita y no quedó ningún producto leído: no se le pregunta de nuevo. Lo lee el operador.
      if (q?.kind === "items" && form.items.length === itemsBefore && !form.prescription.received) form.itemsUnread = true;
    }
    if (resolved && !otherAttachment) form.turnConsumed = true;
  }

  /** El pedido que cerró el menú: se lee entero, una vez, con las mismas reglas que su resumen. */
  async function readMenuClosing(index: number): Promise<void> {
    const prefix: ConversationSnapshot = { ...s, messages: all.slice(0, index + 1), triggerMessageId: all[index].id };
    const round = closedOrderRound(prefix);
    if (round === null) return;
    // Si el menú mandó el cierre dos veces seguidas, el pedido es uno: queda atado al primero.
    const closing = all[round.closing];
    if (form.seeded.includes(closing.id)) return;
    // Un pedido por el menú es otra ficha (un cierre nuevo es un pedido nuevo, 07/12): lo anterior, del menú o del chat, no se mezcla.
    if (form.seeded.length > 0 || hasOrder(form)) {
      // Lo del envío y la obra social del pedido anterior tampoco se mezclan: son campos optativos, y la ficha vacía no los pisa.
      for (const key of ["delivery", "writtenInsurer", "registeredInsurer", "contraceptive"]) Reflect.deleteProperty(form, key);
      Object.assign(form, emptyForm(key, start as number), { seeded: [...form.seeded], taken: false });
    }
    form.seeded.push(closing.id);
    form.started = true;
    const menu: Meta = { at: closing.at.getTime(), messageId: closing.id, by: "menu" };
    // El resumen decide por su cuenta si puede leer (con un reclamo o una urgencia no llama al modelo).
    const read = await summarizeOrder(prefix, deps);
    if (index === all.length - 1) result.seededSummary = read;
    if (!read.ok) form.itemsUnread = true;
    else {
      const summary = read.summary;
      result.modelUsage.push(...summary.modelUsage);
      if (summary.mode.status === "ok") setField(form, "mode", summary.mode.value, "menu", menu);
      if (summary.mode.status === "ok" && summary.mode.value === "pickup" && summary.branchId !== null) setField(form, "branch", summary.branchId, "etiqueta", menu);
      if (summary.coverage.status === "ok") setField(form, "coverage", summary.coverage.value, "menu", menu);
      form.insurerIds = [...summary.insurerIds];
      form.programIds = [...summary.programIds];
      form.unlistedInsurer = summary.unlistedInsurer;
      form.writtenInsurer = summary.writtenInsurer;
      form.registeredInsurer = summary.registeredInsurer;
      // Un adjunto que el cliente llama comprobante no es una receta.
      const receipts = all.slice(round.from, round.closing).filter((m) => m.author === "customer" && isPublic(m) && m.attachment !== null && m.text !== null && SAYS_RECEIPT.test(m.text) && !SAYS_PRESCRIPTION.test(m.text)).length;
      if (receipts > 0) noteReceipt(form, menu);
      const attachments = Math.max(0, summary.attachments - receipts);
      if (summary.prescriptionProviders.length > 0 || attachments > 0) notePrescription(form, { providers: summary.prescriptionProviders, attachments }, menu);
      for (const item of summary.items) {
        if (item.product.status !== "ok") { form.itemsUnread = true; continue; }
        const value = (f: typeof item.quantity) => (f.status === "ok" ? f.value : null);
        const product = item.product.value;
        addItem(form, { product, presentation: value(item.presentation), concentration: value(item.concentration), quantity: value(item.quantity), contraceptive: item.note === "POSSIBLY_CANCELLED" ? false : item.contraceptive }, knowledge?.productClarification?.(product) ?? null,
          { ...menu, by: "cliente", messageId: item.messageId }, item.note === null || item.note === "CORRECTED" ? "vigente" : "a_confirmar");
      }
      // Nombró el plan con todas las letras: vale aunque ningún producto se haya leído como un anticonceptivo.
      if (form.insurerIds.some(isContraceptivePlan) && !form.items.some((i) => i.contraceptive === true)) form.contraceptive = true;
      withPlan(menu);
      if (summary.needsHuman || summary.cancellationSeen || summary.extraction !== "ok") form.itemsUnread = true;
    }
    markReady(form, menu);
  }

  /** El cliente entró al pedido por el menú, el menú le preguntó algo y todavía no cerró: le contesta al menú. */
  const answersMenu = (index: number, previous: SnapshotMessage | null): boolean => {
    if (previous === null || previous.author !== "bot" || isMenuClosing(previous)) return false;
    const leave = MENU_LEAVE_ORDER_OPTIONS as readonly string[];
    for (let p = index - 1; p >= 0 && all[p].at.getTime() >= (start as number); p--) {
      const m = all[p];
      if (!isPublic(m) || m.text === null) continue;
      if (isMenuClosing(m) || (m.author === "customer" && leave.includes(m.text))) return false;
      if ((m.author === "customer" && m.text === MENU_ORDER_OPTION) || (m.author === "bot" && m.text.includes(MENU_ORDER_FLOW_FRAGMENT))) return true;
    }
    return false;
  };

  for (let i = from; i < all.length; i++) {
    const m = all[i];
    if (m.at.getTime() < start || !isPublic(m)) continue;
    const meta: Meta = { at: m.at.getTime(), messageId: m.id, by: m.author === "operator" ? "operador" : m.author === "bot" ? "menu" : "agente" };
    if (m.author === "customer") {
      let end = i;
      while (end + 1 < all.length && (all[end + 1].author === "customer" || !isPublic(all[end + 1]))) end++;
      const run = all.slice(i, end + 1).filter((x) => x.author === "customer" && isPublic(x));
      const next = all[end + 1] ?? null;
      let previous: SnapshotMessage | null = null;
      for (let p = i - 1; p >= 0 && previous === null; p--) if (isPublic(all[p]) && all[p].author !== "customer") previous = all[p];
      // Lo que el cliente le contesta al menú no se lee acá: se lee con el cierre.
      const menuTurn = next !== null ? next.author === "bot" : s.status === "pending" || answersMenu(i, previous);
      readingLatest = !all.slice(end + 1).some((x) => x.author === "customer" && isPublic(x));
      if (!menuTurn) await readCustomer(run, previous);
      i = end;
      continue;
    }
    // Un mensaje de otro: lo que el cliente escriba después es otra tanda.
    form.turnConsumed = false;
    if (m.author === "agent" && m.text !== null) {
      const asked = askedIn(m.text, form);
      // El aviso de la espera no es una pregunta nueva: la que estaba pendiente sigue pendiente.
      if (asked === null && form.asked !== null && isWaitNotice(m.text)) form.asked = { ...form.asked, messageId: m.id };
      else form.asked = asked === null ? null : { ...asked, messageId: m.id };
      if (asked !== null) {
        const kind = asked.kind === "clarification" ? detailKey(asked.itemId as number, asked.detail as number) : m.text.includes(PLAN_PICKUP_END) ? "plan_branch" : asked.kind;
        // La pregunta por la localidad o la calle completa una respuesta: no cuenta como repetir la de la sucursal.
        if (!asksPlace(m.text)) form.askedKinds.push(kind);
        // La promoción dicha junto con la pregunta es la oferta de la conversación.
        const item = asked.kind === "clarification" ? form.items.find((x) => x.id === asked.itemId) : undefined;
        const text = m.text;
        if (item && item.label !== null && form.offer === null) {
          for (const option of item.details[asked.detail as number].options) {
            const promotion = knowledge?.optionPromotion?.(item.label, option, m.at, form.mode.value === "pickup" ? form.branch.value : null) ?? null;
            if (promotion !== null && text.includes(optionPromotionText(option, promotion.period, promotion.offer))) { form.offer = { key: promotion.key, messageId: m.id }; break; }
          }
        }
      }
      if ((m.text.includes(OPEN_TODAY_START) || m.text.includes(NONE_OPEN_TODAY_TEXT)) && !form.askedKinds.includes("open_today")) form.askedKinds.push("open_today");
      if (m.text.includes(ORDER_TAKEN_TEXT) && hasOrder(form)) markReady(form, meta);
      // El aviso de la espera y el recordatorio del token: lo que vale es que el cliente los recibió.
      if (isWaitNotice(m.text) && !form.askedKinds.includes("wait_notice")) form.askedKinds.push("wait_notice");
      if (m.text.includes(TOKEN_REMINDER_TEXT) && !form.askedKinds.includes("token")) form.askedKinds.push("token");
    } else if (m.author === "operator") {
      markTaken(form, meta);
      const kind = m.text === null ? null : commitmentKind(m.text);
      if (kind !== null && isActive(form)) addCommitment(form, kind, meta);
      // Un mensaje de cortesía ("gracias por esperar") no es lo que prometió.
      else if (m.text === null || !(isClosingOnly(m.text) || isGreetingOnly(m.text) || (m.text.length <= 60 && COURTESY.test(m.text)))) settleCommitments(form, "cumplido", meta);
    } else if (m.author === "bot") {
      form.asked = null;
      if (isMenuClosing(m)) await readMenuClosing(i);
    }
  }
  if (all.length > 0) form.cursor = all[all.length - 1].id;

  // Lo que dice la etiqueta, si el cliente no dijo otra cosa.
  if (hasOrder(form) && isActive(form)) {
    const plan = planOf(form);
    const label: Meta = { at: now, messageId: null, by: "menu" };
    if (form.mode.value === null && (s.orderMode === "pickup" || s.orderMode === "delivery")) setField(form, "mode", s.orderMode, "etiqueta", label);
    if (form.mode.value === "pickup" && form.branch.value === null && typeof s.branchId === "string" && (plan === null || knowledge === null || planBranches(plan, knowledge).length === 0 || planBranches(plan, knowledge).includes(s.branchId))) {
      setField(form, "branch", s.branchId, "etiqueta", label);
      withPlan(label);
    }
    // La conversación está asignada a una persona: el pedido es suyo, haya escrito o no.
    if (s.assignee.kind === "human") markTaken(form, { at: now, messageId: null, by: "operador" });
  }
  tickCommitments(form, now);
  return finish();
}
