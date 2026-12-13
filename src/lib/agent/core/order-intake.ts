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
import { HOME_DELIVERY_OPTION, PICKUP_OPTION, prescriptionLinkRegex } from "./gate-patterns";
import { closedOrderRound, runGates } from "./gates";
import { isGreetingOnly } from "./greeting";
import type { AgentModel, ExtractOutput, KnowledgeSource, ModelMessage, ModelResult, ModelUsage } from "./model";
import { saysCancellation } from "./operator-matters";
import {
  addCommitment, addItem, cancelForm, commitmentKind, detailKey, emptyForm, eventsNotice, hasOrder, isActive, markReady, markTaken, matchOption, notePrescription, noteReceipt,
  removeItem, setDetail, setField, setItemField, settleCommitments, settleModified, tickCommitments, type FormEvent, type FormItem, type Meta, type OrderForm,
} from "./order-form";
import { checkItems, MAX_MESSAGES, summarizeOrder, wellFormed, type OrderSummaryResult } from "./order-summary";
import { NONE_OPEN_TODAY_TEXT, OPEN_TODAY_START, ORDER_TAKEN_TEXT, askedIn, optionPromotionText } from "./order-texts";
import { DEFAULT_PII_FILTER_CONFIG, PLACEHOLDER_LABELS, filterConversation, readSafeText, type FilteredMessage, type PiiCounts, type PiiFilterConfig } from "./pii-filter";
import { asksForProduct, compiled, isMenuClosing } from "./text-rules";
import type { ConversationSnapshot, OrderMode, SnapshotMessage } from "./types";

export interface IntakeDeps {
  model: AgentModel;
  knowledge: KnowledgeSource | null;
  branchNames?: Readonly<Record<string, string>>;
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
const SAYS_PRESCRIPTION = word("recetas?");
const SAYS_RECEIPT = word("comprobante|transferencia|pago");
const SAYS_PRIVATE = word("particular|sin obra social|sin cobertura");
const SAYS_NO = word("no|ma[nñ]ana|otro d[ií]a|cuando puedan|sin apuro");
const SAYS_YES = word("s[ií]|dale|hoy|urgente|ya|cuanto antes|lo antes posible|por favor|porfa");
const SAYS_TODAY = word("(?:para|lo necesito|lo quiero|la necesito|la quiero) hoy|hoy mismo");
const SAYS_NOT_TODAY = word("para ma[nñ]ana|no es para hoy|no (?:lo|la) necesito hoy");
const QUESTION = /[?¿]/;
const mark = (kind: keyof typeof PLACEHOLDER_LABELS) => `[${PLACEHOLDER_LABELS[kind]}`;
/** Hasta cuánto de una respuesta libre se anota tal cual. */
const MAX_FREE_ANSWER = 120;

function readMode(text: string, answering: boolean): OrderMode | null {
  const exact = text.trim();
  if (exact === HOME_DELIVERY_OPTION) return "delivery";
  if (exact === PICKUP_OPTION) return "pickup";
  const pickup = (answering ? ANSWERS_PICKUP : SAYS_PICKUP).test(text) || SAYS_PICKUP.test(text);
  const delivery = (answering ? ANSWERS_DELIVERY : SAYS_DELIVERY).test(text) || SAYS_DELIVERY.test(text);
  return pickup === delivery ? null : pickup ? "pickup" : "delivery";
}

const clone = (form: OrderForm): OrderForm => JSON.parse(JSON.stringify(form)) as OrderForm;

export async function advanceOrderForm(prior: OrderForm | null, s: ConversationSnapshot, deps: IntakeDeps): Promise<IntakeResult> {
  const key = conversationKey(s);
  const start = segmentMs(s);
  const untouched = (form: OrderForm): IntakeResult => ({ form, events: [], notice: null, consumed: form.turnConsumed, seededSummary: null, modelUsage: [], leakCodes: [], replaced: null });
  // Sin tramo conocido no se sabe qué es de esta compra y qué de una anterior: no se lee nada.
  if (start === null) return untouched(prior ? clone(prior) : emptyForm(key, 0));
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
  const result: IntakeResult = { form, events: [], notice: null, consumed: false, seededSummary: null, modelUsage: [], leakCodes: [], replaced: null };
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
  try { whole = filterConversation(all, filterConfig); } catch { return untouched(prior ? clone(prior) : emptyForm(key, start)); }
  result.replaced = whole.counts;
  const safeById = new Map<string, FilteredMessage>(whole.messages.map((m) => [m.id, m]));
  const cross = crossMessageCodes(whole.messages);
  const crossById = new Map(whole.messages.map((m, i) => [m.id, cross[i]]));
  const branches: KnownBranch[] = knownBranches(knowledge, deps.branchNames ?? {}) ?? [];
  const isProgram = (id: string) => knowledge?.insurers.find((i) => i.id === id)?.kind === "programa";
  // Con un reclamo o una urgencia la conversación es de una persona: no se llama al modelo.
  const modelAllowed = knowledge !== null && !(gate.action === "derive" && (gate.gate === 9 || gate.gate === 10));
  const isPublic = (m: SnapshotMessage) => !m.isInternalNote && m.author !== "unknown";
  /** Si la tanda que se está leyendo es la última del cliente: la que disparó esta vuelta. */
  let readingLatest = true;

  /** Los productos que nombra esa tanda de mensajes del cliente. `null` si no se pudieron leer. */
  async function extract(run: readonly SnapshotMessage[]) {
    // El reclamo o la urgencia frenan la lectura de lo que llega ahora. Lo anterior se lee como se habría leído en su momento.
    if (knowledge === null || (!modelAllowed && readingLatest)) return null;
    const texts = run.flatMap((m) => { const safe = safeById.get(m.id); return safe ? [{ id: m.id, text: safe.text, plain: readSafeText(safe.text) }] : []; }).slice(-MAX_MESSAGES);
    // Solo marcas del filtro (un link de receta, un dato tapado): no hay nada que leer.
    if (!texts.some((t) => /\p{L}{3}/u.test(t.plain.replace(/\[[^\]]*\]/g, "")))) return [];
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

  const active = () => form.items.filter((i) => i.status !== "quitado");
  /** El ítem al que se refiere ese producto: el de igual nombre, o el único que lo contiene o está contenido. */
  const itemFor = (product: string | null): FormItem | null => {
    if (product === null) return active().length === 1 ? active()[0] : null;
    const wanted = wordsOf(product);
    const same = active().filter((i) => wordsOf(i.product).join(" ") === wanted.join(" "));
    if (same.length === 1) return same[0];
    const related = active().filter((i) => { const have = wordsOf(i.product); return wanted.every((w) => have.includes(w)) || have.every((w) => wanted.includes(w)); });
    return same.length === 0 && related.length === 1 ? related[0] : null;
  };

  /** Una tanda de mensajes seguidos del cliente. `previous`: el último mensaje público de otro, antes de la tanda. */
  async function readCustomer(run: readonly SnapshotMessage[], previous: SnapshotMessage | null): Promise<void> {
    const last = run[run.length - 1];
    const meta: Meta = { at: last.at.getTime(), messageId: last.id, by: "cliente" };
    const raw = run.map((m) => m.text ?? "").join("\n").trim();
    const safe = run.map((m) => { const f = safeById.get(m.id); return f ? readSafeText(f.text) : ""; }).join("\n").trim();
    const asks = QUESTION.test(raw);
    // La pregunta del agente que esta tanda contesta: tiene que ser lo último que se le dijo.
    const q = form.asked !== null && previous !== null && previous.author === "agent" && form.asked.messageId === previous.id ? form.asked : null;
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

    // Una cancelación. Si nombra uno solo de varios productos, se quita ese; si no, es el pedido.
    if (raw !== "" && saysCancellation(raw) && hasOrder(form) && isActive(form)) {
      const said = new Set(wordsOf(raw));
      const namedItems = active().filter((i) => wordsOf(i.product).every((w) => said.has(w)));
      if (namedItems.length === 1 && active().length > 1) removeItem(form, namedItems[0].id, meta);
      else cancelForm(form, meta);
      form.turnConsumed = true;
      return;
    }
    if (!isActive(form)) return;

    // Modalidad. Sin que se le pregunte, solo si no es una consulta ("¿hacen envíos?").
    const answersLogistics = q !== null && (q.kind === "mode" || q.kind === "address" || q.kind === "pickup_branch");
    const mode = raw === "" || (asks && !answersLogistics) ? null : readMode(raw, q?.kind === "mode");
    const modeChanged = mode !== null && took(setField(form, "mode", mode, "cliente", meta));
    if (q?.kind === "mode" && form.mode.value !== null) answered();

    // Sucursal de retiro: al contestar la pregunta, o dicha junto con el retiro. Un mensaje con una dirección no nombra una sucursal.
    if (form.mode.value === "pickup" && branches.length > 0 && raw !== "" && !safe.includes(mark("DIRECCION")) && (q?.kind === "pickup_branch" || !asks)) {
      const match = matchBranch(raw, branches, false);
      const chosen = match.kind === "one" ? branches.find((b) => b.id === match.id) : undefined;
      // Sin la pregunta, solo si la dijo junto con el retiro o el mensaje no dice otra cosa.
      if (chosen && (q?.kind === "pickup_branch" || modeChanged || SAYS_PICKUP.test(raw) || answersOnlyBranch(raw, branches))) {
        const shown = (name: string) => `TKL ${name.replace(/^tkl\s+/i, "")}`;
        const before = branches.find((b) => b.id === form.branch.value);
        took(setField(form, "branch", chosen.id, "cliente", { ...meta, show: shown(chosen.name), ...(before ? { showBefore: shown(before.name) } : {}) }));
        if (q?.kind === "pickup_branch") answered();
      }
    }

    // Datos de facturación y de entrega: solo que llegaron. El filtro ya los tapó.
    if (safe.includes(mark("DNI"))) took(setField(form, "dni", true, "cliente", meta));
    if (safe.includes(mark("AFILIADO"))) took(setField(form, "affiliate", true, "cliente", meta));
    if (form.mode.value !== "pickup" && (safe.includes(mark("DIRECCION")) || (q?.kind === "address" && !modeChanged && raw !== "" && !asks && !isClosingOnly(raw)))) {
      took(setField(form, "address", true, "cliente", meta));
      resolved = true;
      if (q?.kind === "address") answered();
    }

    // Cobertura: la resuelve el filtro, sobre la pregunta y esta respuesta.
    let turn;
    try { turn = filterConversation([...(previous !== null && previous.text !== null ? [previous] : []), ...run], filterConfig); } catch { turn = null; }
    if (turn !== null) {
      const insurers = turn.insurerIds.filter((id) => !isProgram(id));
      const coverage = turn.coverage ?? (asks || raw === "" ? null : SAYS_PRIVATE.test(raw) ? "particular" : insurers.length > 0 ? "obra_social" : null);
      if (coverage !== null) {
        took(setField(form, "coverage", coverage, "cliente", meta));
        form.insurerIds = coverage === "obra_social" ? [...new Set([...form.insurerIds, ...insurers])].sort() : [];
        resolved = true;
        if (q?.kind === "coverage") answered();
      }
      const programs = [...turn.insurerIds, ...turn.coverageReplyIds].filter(isProgram);
      if (programs.length > 0) form.programIds = [...new Set([...form.programIds, ...programs])].sort();
      if (turn.unlistedInsurer) form.unlistedInsurer = true;
    }

    // La respuesta a la aclaración de un producto.
    if (q?.kind === "clarification" && q.itemId !== null && q.detail !== null && !asks && safe !== "" && !isClosingOnly(raw)) {
      const detail = form.items.find((i) => i.id === q.itemId)?.details[q.detail];
      if (detail && detail.answer.state === "a_confirmar" && !modeChanged) {
        const option = matchOption(raw, detail.options);
        // Una de las opciones la confirma. Otra cosa se anota como la escribió, para que la confirme el operador.
        took(option !== null ? setDetail(form, q.itemId, q.detail, option, "confirmado", meta) : setDetail(form, q.itemId, q.detail, safe.slice(0, MAX_FREE_ANSWER), "a_confirmar_operador", meta));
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
      took(option !== null ? setField(form, "payment", option, "cliente", meta) : setField(form, "payment", safe.slice(0, MAX_FREE_ANSWER), "cliente", meta, "a_confirmar_operador"));
      answered();
    }

    // Los productos: lo único que lee el modelo. Solo si el mensaje pide algo, contesta "¿qué
    // necesitás?", o hay un pedido en marcha y el código no supo de qué habla.
    const requests = asksForProduct(run, null);
    // Pide algo: el pedido empezó, se pueda o no leer qué producto es.
    if (requests) { form.started = true; resolved = true; }
    const itemsBefore = form.items.length;
    const plain = run.some((m) => m.text !== null && !isClosingOnly(m.text) && !isGreetingOnly(m.text));
    const wanted = q?.kind === "items" || requests || (hasOrder(form) && !resolved && !asks && plain);
    if (wanted && plain) {
      const checked = await extract(run);
      if (checked === null) { if (requests || q?.kind === "items") form.itemsUnread = true; }
      else {
        if (checked.some((x) => x === null) && (requests || q?.kind === "items")) form.itemsUnread = true;
        for (const x of checked) {
          if (x === null) continue;
          const at: Meta = { ...meta, messageId: x.messageId };
          const { product, presentation, concentration, quantity } = x.fields;
          if (x.kind === "item" && product !== null) {
            addItem(form, { product, presentation, concentration, quantity }, knowledge?.productClarification?.(product) ?? null, at);
            form.started = true;
            resolved = true;
          } else if (x.kind === "cancellation") {
            const target = itemFor(product);
            if (target) took(removeItem(form, target.id, at)); else form.itemsUnread = true;
          } else if (x.kind === "correction") {
            const target = x.rejected ? null : itemFor(product);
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
              addItem(form, { product, presentation, concentration, quantity }, knowledge?.productClarification?.(product) ?? null, at, "a_confirmar");
              resolved = true;
            } else form.itemsUnread = true;
          }
        }
        if (q?.kind === "items" && (active().length > 0 || form.prescription.received)) answered();
      }
      // Contestó qué necesita y no quedó ningún producto leído: no se le pregunta de nuevo. Lo lee el operador.
      if (q?.kind === "items" && form.items.length === itemsBefore && !form.prescription.received) form.itemsUnread = true;
    }
    if (resolved) form.turnConsumed = true;
  }

  /** El pedido que cerró el menú: se lee entero, una vez, con las mismas reglas que su resumen. */
  async function readMenuClosing(index: number): Promise<void> {
    const closing = all[index];
    if (form.seeded.includes(closing.id)) return;
    const prefix: ConversationSnapshot = { ...s, messages: all.slice(0, index + 1), triggerMessageId: closing.id };
    if (closedOrderRound(prefix) === null) return;
    // Otro pedido por el menú es otra ficha (un cierre nuevo es un pedido nuevo, 07/12): la anterior no se mezcla.
    if (form.seeded.length > 0) Object.assign(form, emptyForm(key, start as number), { seeded: [...form.seeded], taken: false });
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
      if (summary.prescriptionProviders.length > 0 || summary.attachments > 0) notePrescription(form, { providers: summary.prescriptionProviders, attachments: summary.attachments }, menu);
      for (const item of summary.items) {
        if (item.product.status !== "ok") { form.itemsUnread = true; continue; }
        const value = (f: typeof item.quantity) => (f.status === "ok" ? f.value : null);
        const product = item.product.value;
        addItem(form, { product, presentation: value(item.presentation), concentration: value(item.concentration), quantity: value(item.quantity) }, knowledge?.productClarification?.(product) ?? null,
          { ...menu, by: "cliente", messageId: item.messageId }, item.note === null || item.note === "CORRECTED" ? "vigente" : "a_confirmar");
      }
      if (summary.needsHuman || summary.extraction !== "ok") form.itemsUnread = true;
    }
    markReady(form, menu);
  }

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
      const menuTurn = next !== null ? next.author === "bot" : s.status === "pending";
      readingLatest = !all.slice(end + 1).some((x) => x.author === "customer" && isPublic(x));
      if (!menuTurn) await readCustomer(run, previous);
      i = end;
      continue;
    }
    // Un mensaje de otro: lo que el cliente escriba después es otra tanda.
    form.turnConsumed = false;
    if (m.author === "agent" && m.text !== null) {
      const asked = askedIn(m.text, form);
      form.asked = asked === null ? null : { ...asked, messageId: m.id };
      if (asked !== null) {
        const kind = asked.kind === "clarification" ? detailKey(asked.itemId as number, asked.detail as number) : asked.kind;
        form.askedKinds.push(kind);
        // La promoción dicha junto con la pregunta es la oferta de la conversación.
        const item = asked.kind === "clarification" ? form.items.find((x) => x.id === asked.itemId) : undefined;
        const text = m.text;
        if (item && item.label !== null && form.offer === null) {
          for (const option of item.details[asked.detail as number].options) {
            const promotion = knowledge?.optionPromotion?.(item.label, option, m.at) ?? null;
            if (promotion !== null && text.includes(optionPromotionText(option, promotion.period, promotion.offer))) { form.offer = { key: promotion.key, messageId: m.id }; break; }
          }
        }
      }
      if ((m.text.includes(OPEN_TODAY_START) || m.text.includes(NONE_OPEN_TODAY_TEXT)) && !form.askedKinds.includes("open_today")) form.askedKinds.push("open_today");
      if (m.text.includes(ORDER_TAKEN_TEXT) && hasOrder(form)) markReady(form, meta);
    } else if (m.author === "operator") {
      markTaken(form, meta);
      const kind = m.text === null ? null : commitmentKind(m.text);
      if (kind !== null && isActive(form)) addCommitment(form, kind, meta);
      else settleCommitments(form, "cumplido", meta);
    } else if (m.author === "bot") {
      form.asked = null;
      if (isMenuClosing(m)) await readMenuClosing(i);
    }
  }
  if (all.length > 0) form.cursor = all[all.length - 1].id;

  // Lo que dice la etiqueta, si el cliente no dijo otra cosa.
  if (hasOrder(form) && isActive(form)) {
    const label: Meta = { at: now, messageId: null, by: "menu" };
    if (form.mode.value === null && (s.orderMode === "pickup" || s.orderMode === "delivery")) setField(form, "mode", s.orderMode, "etiqueta", label);
    if (form.mode.value === "pickup" && form.branch.value === null && typeof s.branchId === "string") setField(form, "branch", s.branchId, "etiqueta", label);
    // La conversación está asignada a una persona: el pedido es suyo, haya escrito o no.
    if (s.assignee.kind === "human") markTaken(form, { at: now, messageId: null, by: "operador" });
  }
  tickCommitments(form, now);
  return finish();
}
