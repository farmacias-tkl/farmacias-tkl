/**
 * Resumen de un pedido, para una nota interna (plan 6.7). No es una respuesta al cliente y no
 * pasa por el camino de una respuesta: tiene su propia comprobación.
 *
 * Cuándo corresponde: cuando el menú acaba de cerrar una vuelta que entró por el recorrido de
 * pedido (compuerta 11), o cuando la compuerta 14 derivó la respuesta pero dejó armar el
 * resumen ("quiero X a domicilio"). Con un reclamo, una urgencia, una persona atendiendo o el
 * agente apagado no hay resumen: lo deciden las mismas compuertas que al decidir.
 *
 * Quién pone cada cosa:
 *
 *  - Modalidad, sucursal, cobertura, receta electrónica y adjuntos los copia el CÓDIGO de las
 *    respuestas del cliente en el recorrido del menú. El modelo no participa.
 *  - Los productos los ubica el MODELO, que no escribe ningún valor: por cada ítem dice en qué
 *    mensaje está, cuál es el tramo continuo que lo contiene, y qué fragmento exacto del tramo
 *    es cada campo. El código comprueba que el tramo esté tal cual en ese mensaje y una sola
 *    vez, que cada campo esté dentro del tramo de su ítem y una sola vez, que ni el tramo ni un
 *    campo corten una palabra o un número ("60 mg" no vale dentro de "160 mg"), y que los
 *    tramos de dos ítems no se pisen. Lo que no se puede comprobar queda en "falta confirmar".
 *  - A qué ítem se refiere una corrección o una cancelación lo ata el CÓDIGO, por el producto
 *    que nombra; el modelo no elige. Una negación nunca borra un ítem: lo marca. Una corrección
 *    vale solo si nombra el mismo producto, hay un solo ítem con ese producto y viene después;
 *    si no, se muestran los dos valores o queda un aviso. Se aplican en el orden de la
 *    conversación: gana la última.
 *
 * Límite: esto baja el riesgo de un campo cambiado, no lo lleva a cero. Un tramo literal puede
 * estar mal elegido, y un ítem que el modelo no lista no aparece. Por eso la nota dice siempre
 * que hay que revisarla contra la conversación.
 *
 * El resumen lleva fragmentos del texto del cliente, ya filtrado: es para la nota interna, no
 * para un registro.
 *
 * PURO.
 */
import { FAILURE_REASON, cleanUsage, conversationKey, lastCustomerMessageId, segmentMs } from "./decide";
import { crossMessageCodes, finalCheck, LEAK_CODES, type LeakCode } from "./final-check";
import { HOME_DELIVERY_OPTION, PICKUP_OPTION, prescriptionLinkRegex } from "./gate-patterns";
import { closedOrderRound, runGates } from "./gates";
import { isPlainName, isProgramName } from "./insurer-reply";
import { coverageLine, readInsurers } from "./insurer-written";
import type { AgentModel, ExtractOutput, KnowledgeSource, ModelMessage, ModelResult, ModelUsage } from "./model";
import {
  DEFAULT_PII_FILTER_CONFIG, PLACEHOLDER_LABELS, filterConversation, readSafeText, type CoverageState, type PiiCounts, type PiiFilterConfig,
} from "./pii-filter";
import { isContraceptivePlan, namesContraceptive, withContraceptivePlan, withoutVariantBase } from "./plans";
import { asksForProduct, compiled, isMenuClosing } from "./text-rules";
import type { ConversationSnapshot, OrderMode } from "./types";

export const PENDING_TEXT = "falta confirmar";
/** Tope de ítems en una respuesta del modelo, y de mensajes que se le mandan. */
export const MAX_ITEMS = 20;
export const MAX_MESSAGES = 30;
const MAX_SPAN_CHARS = 300;

/** Un dato comprobado, o "falta confirmar" con los valores que se vieron (ninguno, o más de uno). */
export type Field<T> = { status: "ok"; value: T } | { status: "pending"; values: T[] };

export type ItemNote = "CORRECTED" | "POSSIBLE_CORRECTION" | "POSSIBLY_CANCELLED";

export interface SummaryItem {
  /** El mensaje del cliente del que salió. */
  messageId: string;
  product: Field<string>;
  presentation: Field<string>;
  concentration: Field<string>;
  quantity: Field<string>;
  note: ItemNote | null;
  /** Es un anticonceptivo (plans.ts). Solo si lo es. */
  contraceptive?: true;
}

export type ExtractionState = "ok" | "MODEL_REFUSAL" | "MODEL_INVALID_OUTPUT" | "MODEL_ERROR" | "FINAL_CHECK" | "KNOWLEDGE_NOT_LOADED";

export interface OrderSummary {
  conversationKey: string;
  segmentStartAt: number;
  /** El cierre del menú al que queda atada la nota, para que no se repita. `null` si no vino por el menú. */
  closingMessageId: string | null;
  lastCustomerMessageId: string | null;
  mode: Field<OrderMode>;
  coverage: Field<CoverageState>;
  /** Obras sociales de la lista que nombró el cliente en esta vuelta. Solo si la cobertura es obra social. */
  insurerIds: string[];
  /** Programas de descuento de laboratorio que nombró en esta vuelta, haya contestado o no la pregunta de la cobertura. */
  programIds: string[];
  unlistedInsurer: boolean;
  /** Cómo escribió la que no está en la lista (17/12). `null`: no hay, o lo que escribió no se puede copiar. */
  writtenInsurer: string | null;
  /** La que el menú mostró como registrada (17/12). `text` en `null`: no se puede copiar. */
  registeredInsurer: { text: string | null } | null;
  /** Lo que nombró y no está en la lista es un bono o programa de laboratorio. */
  unlistedProgram: boolean;
  /** Contestó la pregunta de la cobertura nombrando solo programas: no declaró una obra social. */
  coverageIsProgram: boolean;
  /** Al contestar la pregunta de la cobertura nombró un bono o programa que no está en la lista. */
  coverageUnlistedProgram?: boolean;
  /** La sucursal que trae la conversación (su etiqueta). */
  branchId: string | null;
  /** Esa y las que nombró el cliente. Más de una, o una que solo nombró el cliente: falta confirmar. */
  branchIds: string[];
  /** Plataformas de receta electrónica cuyos links mandó el cliente: el dominio de la configuración, no el link. */
  prescriptionProviders: string[];
  items: SummaryItem[];
  /** Ítems que devolvió el modelo y no se pudieron comprobar: no se muestran. */
  unverifiedItems: number;
  /** El cliente dio algo de baja y no se pudo atar a un ítem. */
  cancellationSeen: boolean;
  /** El cliente corrigió algo y no se pudo atar a un ítem. */
  correctionSeen: boolean;
  /** Una corrección traía un valor que no se pudo comprobar: el ítem no se da por corregido. */
  uncheckedCorrection: boolean;
  /** La vuelta tenía más mensajes de los que se le mandan al modelo, o uno demasiado largo para leerlo: algo no se leyó. */
  truncated: boolean;
  /** Adjuntos del cliente en esta vuelta. No se identifican. */
  attachments: number;
  /** De esos, los que el cliente llamó comprobante: no son una receta. */
  receipts: number;
  extraction: ExtractionState;
  leakCodes: LeakCode[];
  needsHuman: boolean;
  modelUsage: ModelUsage[];
  replaced: PiiCounts;
}

export type OrderSummaryResult =
  | { ok: true; summary: OrderSummary }
  /**
   * NOT_DUE: no corresponde un resumen. NO_ORDER: correspondía mirar y no hay ningún producto.
   * FINAL_CHECK, KNOWLEDGE_NOT_LOADED y EXTRACTION_FAILED: en un pedido escrito suelto no se pudo mirar, y dice por qué.
   */
  | { ok: false; reason: "NOT_DUE" | "NO_ORDER" | "INVALID_SNAPSHOT" | "KNOWLEDGE_NOT_LOADED" }
  | { ok: false; reason: "EXTRACTION_FAILED"; extraction: ExtractionState; modelUsage: ModelUsage[] }
  | { ok: false; reason: "FINAL_CHECK"; leakCodes: LeakCode[] };

export interface OrderSummaryDeps {
  model: AgentModel;
  knowledge: KnowledgeSource | null;
  branchNames?: Readonly<Record<string, string>>;
}

/** Un adjunto que el cliente llama comprobante no es una receta. */
export const SAYS_PRESCRIPTION = /(?<![\p{L}\p{Nd}])recetas?(?![\p{L}\p{Nd}])/iu;
export const SAYS_RECEIPT = /(?<![\p{L}\p{Nd}])(?:comprobante|transferencia|pago)(?![\p{L}\p{Nd}])/iu;

const normalize = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
const words = (text: string) => normalize(text).split(/[^\p{L}\p{Nd}]+/u).filter(Boolean);
const pending = <T>(values: T[] = []): Field<T> => ({ status: "pending", values });
const ok = <T>(value: T): Field<T> => ({ status: "ok", value });
const distinct = <T>(values: T[]) => [...new Set(values)];

const FIELDS = ["product", "presentation", "concentration", "quantity"] as const;
const DETAILS = ["presentation", "concentration", "quantity"] as const;
const KINDS = ["item", "correction", "cancellation"];

const JOINS = /[\p{L}\p{Nd}]/u;
const DIGIT = /\p{Nd}/u;
/** Lo que separa dos ítems dentro de un mensaje. Una coma entre dígitos ("2,5") no lo es. */
const ITEM_SEPARATOR = /\s[ye]\s|[;\n+]|,\s/iu;
const ADDRESS_MARK = `[${PLACEHOLDER_LABELS.DIRECCION}`;
/** Si lo que está en `[at, at + length)` empieza y termina en un borde: no corta una palabra ni un número. */
function bounded(text: string, at: number, length: number): boolean {
  const end = at + length;
  const before = text[at - 1], after = text[end];
  if (before !== undefined && JOINS.test(before)) return false;
  if (after !== undefined && JOINS.test(after)) return false;
  // "1 250" también es un solo número: un espacio entre dígitos no es un borde si lo que sigue
  // es un grupo de miles (tres cifras). "400 1 venda" son dos números: dos productos seguidos.
  const digitsFrom = (i: number) => { let n = 0; while (DIGIT.test(text[i + n] ?? "")) n++; return n; };
  if (before === " " && DIGIT.test(text[at - 2] ?? "") && digitsFrom(at) === 3) return false;
  if (after === " " && DIGIT.test(text[end - 1] ?? "") && digitsFrom(end + 1) === 3) return false;
  // "2,5" y "1/2" son un solo número: un fragmento no puede empezar ni terminar en el medio.
  if (before !== undefined && /[.,/]/.test(before) && DIGIT.test(text[at] ?? "") && DIGIT.test(text[at - 2] ?? "")) return false;
  if (after !== undefined && /[.,/]/.test(after) && DIGIT.test(text[end - 1] ?? "") && DIGIT.test(text[end + 1] ?? "")) return false;
  return true;
}
/** Dónde está `part` en `text` como pieza entera, si está así una sola vez. Si no está, o está dos veces, -1. */
function locate(text: string, part: string): number {
  let found = -1;
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + 1)) {
    if (!bounded(text, at, part.length)) continue;
    if (found !== -1) return -1;
    found = at;
  }
  return found;
}

export interface Checked {
  kind: string;
  n: number;
  start: number;
  end: number;
  messageId: string;
  fields: Record<(typeof FIELDS)[number], string | null>;
  /** El modelo dio algún campo que no se pudo comprobar. */
  rejected: boolean;
  /** El modelo reconoce el producto como un anticonceptivo (plans.ts). */
  contraceptive?: true;
}

/** La forma de lo que devolvió el modelo. Cualquier cosa fuera de esto invalida la respuesta entera. */
export function wellFormed(value: unknown): value is ExtractOutput {
  if (!value || typeof value !== "object" || !Array.isArray((value as ExtractOutput).items)) return false;
  const items = (value as ExtractOutput).items;
  if (items.length > MAX_ITEMS) return false;
  return items.every((i) => i !== null && typeof i === "object" && typeof i.message === "number" && typeof i.span === "string"
    && KINDS.includes(i.kind) && FIELDS.every((f) => i[f] === null || typeof i[f] === "string"));
}

/**
 * Comprueba cada ítem que devolvió el modelo contra el mensaje del que dice que salió. Lo que
 * no se puede comprobar queda en `null`. `texts`: los mensajes que se le mandaron, en ese orden.
 */
export function checkItems(value: ExtractOutput, texts: ReadonlyArray<{ id: string; plain: string }>): Array<Checked | null> {
  const checked: Array<Checked | null> = value.items.map((raw) => {
    const message = Number.isInteger(raw.message) ? texts[raw.message - 1] : undefined;
    if (!message || raw.span === "" || raw.span.length > MAX_SPAN_CHARS) return null;
    // Tiene que estar tal cual, una sola vez (si aparece dos veces no se sabe cuál es) y sin cortar una palabra o un número.
    const at = locate(message.plain, raw.span);
    if (at === -1) return null;
    // Un tramo es UN ítem: si adentro hay un separador de ítems ("dos cremas y tres"), puede traer el dato de otro.
    // Una cancelación solo marca, no trae valores: puede ser la frase entera.
    if (raw.kind !== "cancellation" && ITEM_SEPARATOR.test(raw.span)) return null;
    // Y no toca una marca del filtro: lo que hay adentro de los corchetes no lo escribió el cliente.
    const end = at + raw.span.length;
    for (const mark of message.plain.matchAll(/\[[^\]]*\]/g)) if (at < mark.index + mark[0].length && mark.index < end) return null;
    const fields = Object.fromEntries(FIELDS.map((f) => {
      const fragment = raw[f]?.trim() ?? "";
      // Dentro del tramo de su ítem, una sola vez, entero y sin marcas del filtro.
      const valid = fragment !== "" && !/[[\]]/.test(fragment) && locate(raw.span, fragment) !== -1;
      return [f, valid ? fragment : null];
    })) as Checked["fields"];
    // Un ítem nuevo sin producto comprobado no se puede nombrar.
    if (raw.kind === "item" && fields.product === null) return null;
    const rejected = FIELDS.some((f) => raw[f] !== null && fields[f] === null);
    return { kind: raw.kind, n: raw.message, start: at, end: at + raw.span.length, messageId: message.id, fields, rejected, ...(raw.contraceptive === true ? { contraceptive: true as const } : {}) };
  });
  // Los tramos de dos ítems no se pisan: si se pisan, no se usa ninguno de los dos.
  const overlapping = new Set<number>();
  checked.forEach((a, i) => checked.forEach((b, j) => {
    if (a && b && i < j && a.n === b.n && a.start < b.end && b.start < a.end) { overlapping.add(i); overlapping.add(j); }
  }));
  for (const i of overlapping) checked[i] = null;
  return checked;
}

export async function summarizeOrder(s: ConversationSnapshot, deps: OrderSummaryDeps): Promise<OrderSummaryResult> {
  // 1. ¿Corresponde? Lo dicen las mismas compuertas que al decidir.
  const start = segmentMs(s);
  if (start === null) return { ok: false, reason: "NOT_DUE" };
  const gate = runGates(s);
  const round = gate.action === "order_summary" ? closedOrderRound(s) : null;
  // Escrito suelto: una consulta de envío (compuerta 14), o un mensaje sin contestar que pide un
  // producto y pasó todas las compuertas: sin reclamo, urgencia ni una persona atendiendo.
  const loose = (gate.action === "derive" && gate.gate === 14 && "orderSummaryAllowed" in gate)
    || (gate.action === "pass" && asksForProduct(s.messages, s.segmentStartAt));
  if (!round && !loose) return { ok: false, reason: "NOT_DUE" };

  // 2. Los mensajes de esta vuelta. De acá en adelante no se vuelve a leer la foto.
  const all = s.messages.map((m) => ({ ...m }));
  // Escrito suelto: solo lo que está sin contestar. Lo anterior a un cierre del menú o a una
  // respuesta ya tuvo su resumen; así un "gracias" posterior no arma otra nota del mismo pedido.
  let looseFrom = 0;
  all.forEach((m, i) => { if (!m.isInternalNote && (isMenuClosing(m) || (m.author !== "customer" && m.author !== "unknown"))) looseFrom = i + 1; });
  const inRound = all.filter((m, i) => m.at.getTime() >= start && (round ? i >= round.from && i <= round.closing : i >= looseFrom));
  const customer = inRound.filter((m) => m.author === "customer" && !m.isInternalNote);
  const branchNames = { ...(deps.branchNames ?? {}) };
  const snapshotMode = s.orderMode === "pickup" || s.orderMode === "delivery" ? s.orderMode : null;
  const snapshotBranch = s.branchId ?? null;
  const knowledge = deps.knowledge;

  // 3. Lo que copia el código.
  const chosen = distinct(customer.flatMap((m): OrderMode[] => {
    const text = m.text?.trim();
    return text === HOME_DELIVERY_OPTION ? ["delivery"] : text === PICKUP_OPTION ? ["pickup"] : [];
  }));
  const modes = distinct([...chosen, ...(snapshotMode ? [snapshotMode] : [])]);
  const mode: Field<OrderMode> = modes.length === 1 ? ok(modes[0]) : pending(modes);

  const filterConfig: PiiFilterConfig = {
    ...DEFAULT_PII_FILTER_CONFIG,
    prescriptionDomains: s.config.prescriptionDomains,
    insurers: knowledge?.insurers ?? [],
    contactNames: [...(s.contactNames ?? [])],
  };
  // El filtro corre sobre la conversación ENTERA: una pregunta de identificación anterior a esta
  // vuelta sigue tapando su respuesta. La cobertura, en cambio, es la que se contestó en esta vuelta.
  let whole, filtered;
  try {
    whole = filterConversation(all, filterConfig);
    filtered = filterConversation(inRound, filterConfig);
  } catch { return { ok: false, reason: "INVALID_SNAPSHOT" }; }
  const roundIds = new Set(customer.map((m) => m.id));
  const safe = whole.messages.filter((m) => m.author === "customer" && roundIds.has(m.id)).map((m) => ({ id: m.id, text: m.text, plain: readSafeText(m.text) }));
  const plainById = new Map(safe.map((m) => [m.id, m.plain]));

  // Sucursales que nombró el cliente. Un mensaje donde el filtro vio una dirección no cuenta: "en el centro" puede ser su casa.
  const named = Object.entries(branchNames).filter(([, name]) => {
    const wanted = normalize(String(name)).replace(/^tkl /, "");
    if (wanted === "") return false;
    return customer.some((m) => {
      if (m.text === null || (plainById.get(m.id) ?? ADDRESS_MARK).includes(ADDRESS_MARK)) return false;
      const text = normalize(m.text);
      const at = text.indexOf(wanted);
      return at !== -1 && bounded(text, at, wanted.length);
    });
  }).map(([id]) => id);
  const branchIds = distinct([...(snapshotBranch ? [snapshotBranch] : []), ...named.sort()]);
  // Receta electrónica: se busca el link en el mensaje original, dominio por dominio de la
  // configuración. Lo que se anota es ese dominio de la configuración, nunca texto del cliente.
  let prescriptionProviders: string[];
  try {
    prescriptionProviders = s.config.prescriptionDomains.filter((domain) => {
      const rx = compiled(prescriptionLinkRegex([domain]));
      return customer.some((m) => m.text !== null && rx.test(m.text));
    }).map((domain) => domain.replace(/\\/g, "")).sort();
  } catch { return { ok: false, reason: "INVALID_SNAPSHOT" }; }

  // El nombre de la obra social que contestó en el menú, y el que no está en la lista (17/12).
  const told = readInsurers(inRound, knowledge?.insurers ?? [], filterConfig);
  // Al pedirle el nombre dijo que es particular: vale eso. Si dio un nombre, tiene obra social aunque no se haya visto la pregunta anterior.
  const coverage: CoverageState | null = told.isPrivate ? "particular" : filtered.coverage ?? (told.ids.length > 0 || told.written !== null ? "obra_social" : null);
  const isProgram = (id: string) => knowledge?.insurers.find((i) => i.id === id)?.kind === "programa";
  const summary: OrderSummary = {
    conversationKey: conversationKey(s), segmentStartAt: start,
    closingMessageId: round ? s.messages[round.closing].id : null, lastCustomerMessageId: lastCustomerMessageId(s),
    mode, coverage: coverage === null ? pending() : ok(coverage),
    // Una obra social que solo mencionó no es su cobertura: se muestra solo si contestó que tiene.
    insurerIds: coverage === "obra_social" ? withoutVariantBase(distinct([...filtered.insurerIds.filter((id) => !isProgram(id)), ...told.ids])).sort() : [],
    // Un programa no es la cobertura: el operador tiene que verlo aunque el cliente pague particular.
    programIds: [...new Set([...filtered.insurerIds, ...filtered.coverageReplyIds])].filter(isProgram).sort(),
    unlistedInsurer: filtered.unlistedProgram || told.written !== null, writtenInsurer: told.written?.text ?? null, registeredInsurer: told.registered, unlistedProgram: filtered.unlistedProgram,
    coverageIsProgram: filtered.coverageReplyIds.length > 0 && filtered.coverageReplyIds.every(isProgram),
    coverageUnlistedProgram: filtered.coverageReplyUnlistedProgram,
    branchId: snapshotBranch, branchIds, prescriptionProviders,
    items: [], unverifiedItems: 0, cancellationSeen: false, correctionSeen: false, uncheckedCorrection: false,
    truncated: safe.length > MAX_MESSAGES || safe.some((m) => m.plain.includes(`[${PLACEHOLDER_LABELS.TEXTO_LARGO}`)),
    attachments: customer.filter((m) => m.attachment !== null).length,
    receipts: customer.filter((m) => m.attachment !== null && m.text !== null && SAYS_RECEIPT.test(m.text) && !SAYS_PRESCRIPTION.test(m.text)).length,
    extraction: "ok", leakCodes: [], needsHuman: false, modelUsage: [], replaced: whole.counts,
  };
  const failed = (extraction: ExtractionState, extra: Partial<OrderSummary> = {}): OrderSummaryResult =>
    // Por el menú, el operador tiene que saber que hay un pedido aunque no se haya podido leer.
    // Escrito suelto no se sabe si lo hay: se informa que no se pudo mirar, no que no hay pedido.
    (round ? { ok: true, summary: { ...summary, extraction, needsHuman: true, ...extra } }
      : extraction === "ok" ? { ok: false, reason: "NO_ORDER" } : { ok: false, reason: "EXTRACTION_FAILED", extraction, modelUsage: summary.modelUsage });

  // 4. Control final, y la llamada al modelo con los mensajes del cliente.
  // Sin el conocimiento el filtro no reconoce las obras sociales: no se manda nada.
  if (!knowledge) return round ? failed("KNOWLEDGE_NOT_LOADED") : { ok: false, reason: "KNOWLEDGE_NOT_LOADED" };
  const texts = safe.slice(-MAX_MESSAGES);
  const alone = finalCheck(texts.map((t) => t.text));
  // Y los mensajes seguidos del cliente, juntos, como estaban en la conversación (revisión del 13/12, A1).
  const sentIds = new Set(texts.map((t) => t.id));
  const cross = crossMessageCodes(whole.messages);
  const found = new Set<LeakCode>([...(alone.ok ? [] : alone.codes), ...whole.messages.flatMap((m, i) => (sentIds.has(m.id) ? cross[i] : []))]);
  const check = found.size === 0 ? { ok: true as const } : { ok: false as const, codes: LEAK_CODES.filter((code) => found.has(code)) };
  if (!check.ok) return round ? failed("FINAL_CHECK", { leakCodes: check.codes }) : { ok: false, reason: "FINAL_CHECK", leakCodes: check.codes };
  if (texts.length === 0) return failed("ok", { needsHuman: false });

  const sent: ModelMessage[] = texts.map((t, i) => ({ n: i + 1, author: "cliente", text: t.text }));
  let r: ModelResult<ExtractOutput>;
  try { r = await deps.model.extract({ messages: sent.map((m) => ({ ...m })) }); } catch { return failed("MODEL_ERROR"); }
  if (!r || typeof r !== "object" || typeof r.ok !== "boolean") return failed("MODEL_ERROR");
  const usage = cleanUsage(r.usage, "extract");
  if (usage) summary.modelUsage = [usage];
  if (!r.ok) return failed(Object.hasOwn(FAILURE_REASON, r.failure) ? FAILURE_REASON[r.failure] : "MODEL_ERROR");
  if (!wellFormed(r.value)) return failed("MODEL_INVALID_OUTPUT");

  // 5. Comprobación de cada ítem contra el mensaje.
  const checked = checkItems(r.value, texts);
  summary.unverifiedItems = checked.filter((x) => x === null).length;

  const toItem = (x: Checked, note: ItemNote | null): SummaryItem => ({
    messageId: x.messageId, note,
    product: x.fields.product === null ? pending() : ok(x.fields.product),
    presentation: x.fields.presentation === null ? pending() : ok(x.fields.presentation),
    concentration: x.fields.concentration === null ? pending() : ok(x.fields.concentration),
    quantity: x.fields.quantity === null ? pending() : ok(x.fields.quantity),
    ...(x.contraceptive === true || (x.fields.product !== null && namesContraceptive(x.fields.product)) ? { contraceptive: true as const } : {}),
  });
  // Primero los ítems; después las correcciones y cancelaciones, en el orden de la conversación.
  const placed: Array<{ item: SummaryItem; source: Checked }> = [];
  for (const x of checked) {
    if (!x || x.kind !== "item") continue;
    const entry = { item: toItem(x, null), source: x };
    placed.push(entry);
    summary.items.push(entry.item);
  }
  const after = (x: Checked, y: Checked) => x.n > y.n || (x.n === y.n && x.start >= y.end);
  const changes = checked.filter((x): x is Checked => x !== null && x.kind !== "item").sort((a, b) => a.n - b.n || a.start - b.start);
  for (const x of changes) {
    // A qué ítem se refiere lo dice el producto que nombra, no el modelo.
    const earlier = placed.filter((p) => after(x, p.source));
    const product = x.fields.product;
    const same = product === null ? [] : earlier.filter((p) => p.item.product.status === "ok" && normalize(p.item.product.value) === normalize(product));
    // Los que lo nombran por una parte ("crema" por "crema hidratante", "ibuprofeno" por "ibuprofeno 400").
    const wanted = product === null ? [] : words(product);
    const related = wanted.length === 0 ? [] : earlier.filter((p) => {
      const have = p.item.product.status === "ok" ? words(p.item.product.value) : [];
      return have.length > 0 && (wanted.every((w) => have.includes(w)) || have.every((w) => wanted.includes(w)));
    });
    // Un aviso de cancelación no se pisa con nada posterior.
    const mark = (item: SummaryItem, note: ItemNote) => { if (item.note !== "POSSIBLY_CANCELLED") item.note = note; };
    if (x.kind === "cancellation") {
      // Para marcar alcanza con que lo nombre por una parte. Marcar no borra nada.
      const targets = related.length > 0 ? related : product === null && earlier.length === 1 ? earlier : [];
      if (targets.length === 0) summary.cancellationSeen = true;
      for (const t of targets) t.item.note = "POSSIBLY_CANCELLED";
      continue;
    }
    if (same.length === 1 && related.length === 1 && !x.rejected) {
      // El mismo producto, uno solo, después, y con todos sus campos comprobados: valen los valores nuevos.
      for (const f of DETAILS) if (x.fields[f] !== null) same[0].item[f] = ok(x.fields[f]!);
      mark(same[0].item, "CORRECTED");
    } else if (same.length === 1 && related.length === 1) {
      // Es de ese ítem, pero trae un valor que no se pudo comprobar: no se da por corregido.
      mark(same[0].item, "POSSIBLE_CORRECTION");
      summary.uncheckedCorrection = true;
    } else if (product !== null) {
      // Otro producto, o más de un ítem que puede ser: no pisa nada. Queda como otro ítem, para confirmar.
      for (const t of related) mark(t.item, "POSSIBLE_CORRECTION");
      summary.items.push(toItem(x, "POSSIBLE_CORRECTION"));
    } else if (earlier.length === 1) {
      // No nombra el producto y hay un solo ítem: los dos valores, y falta confirmar.
      const target = earlier[0].item;
      for (const f of DETAILS) {
        const value = x.fields[f];
        if (value === null) continue;
        const before = target[f];
        target[f] = pending(distinct([...(before.status === "ok" ? [before.value] : before.values), value]));
      }
      mark(target, "POSSIBLE_CORRECTION");
    } else {
      summary.correctionSeen = true;
    }
  }

  // Con un anticonceptivo, la obra social es su plan anticonceptivos, si la planilla lo tiene (17/12).
  if (summary.items.some((i) => i.contraceptive === true && i.note !== "POSSIBLY_CANCELLED")) summary.insurerIds = withContraceptivePlan(summary.insurerIds, knowledge.insurers).sort();

  summary.needsHuman = summary.unverifiedItems > 0 || summary.truncated || summary.uncheckedCorrection;
  // Escrito suelto y sin ningún producto: no hay pedido. Salvo que no se haya leído todo.
  if (!round && summary.items.length === 0 && !summary.truncated) return { ok: false, reason: "NO_ORDER" };
  return { ok: true, summary };
}

// ── La nota ────────────────────────────────────────────────────────────────────────

const MODE_TEXT: Record<OrderMode, string> = { pickup: "retiro en sucursal", delivery: "envío a domicilio" };
const COVERAGE_TEXT: Record<CoverageState, string> = { obra_social: "obra social", particular: "particular" };
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** La nota interna, escrita por el código. Mismo resumen, mismo texto. */
export function renderOrderNote(summary: OrderSummary, deps: { knowledge: KnowledgeSource | null; branchNames?: Readonly<Record<string, string>> }): string {
  const field = <T>(f: Field<T>, show: (value: T) => string) =>
    (f.status === "ok" ? show(f.value) : f.values.length > 0 ? `${PENDING_TEXT} (dijo: ${f.values.map(show).join(" / ")})` : PENDING_TEXT);
  const plain = (f: Field<string>) => field(f, (v) => v);
  const branch = (id: string) => {
    const name = deps.branchNames && Object.hasOwn(deps.branchNames, id) ? String(deps.branchNames[id]).trim().replace(/^tkl\s+/i, "") : "";
    // Como en la compuerta 15: un nombre cargado con forma de dato no se escribe.
    return name === "" || !isPlainName(name) ? "sucursal sin nombre cargado" : `TKL ${name}`;
  };
  const lines = ["Resumen del pedido, armado por el agente. Revisar contra la conversación.", `Modalidad: ${field(summary.mode, (m) => MODE_TEXT[m])}`];

  const branches = summary.branchIds.map(branch);
  const fromConversation = summary.branchIds.length === 1 && summary.branchIds[0] === summary.branchId;
  lines.push(`Sucursal: ${branches.length === 0 ? PENDING_TEXT : fromConversation ? branches[0]
    : branches.length === 1 ? `${branches[0]} (la nombró el cliente: ${PENDING_TEXT})` : `${branches.join(" / ")} (más de una: ${PENDING_TEXT})`}`);

  const names = (ids: readonly string[]) => ids.map((id) => deps.knowledge?.insurerDisplayName(id) ?? null).filter((n): n is string => n !== null);
  const insurers = names(summary.insurerIds);
  // El nombre de un programa lo cargó una persona: con forma de dato no se escribe.
  const programs = (summary.programIds ?? []).map((id) => deps.knowledge?.insurerDisplayName(id) ?? null).filter((n): n is string => n !== null)
    .map((name) => (isProgramName(name) ? name : "programa sin nombre cargado"));
  // Las nombró en la conversación; cuál es la suya lo confirma el operador.
  const wrote = summary.unlistedInsurer && (!summary.unlistedProgram || summary.writtenInsurer !== null);
  const coverage = coverageLine({
    value: summary.coverage.status === "ok" ? summary.coverage.value : null, names: insurers, unlisted: wrote, written: summary.writtenInsurer, registered: summary.registeredInsurer,
    hasPrescription: summary.prescriptionProviders.length > 0 || summary.attachments > summary.receipts, pending: field(summary.coverage, (v) => COVERAGE_TEXT[v]), plan: summary.insurerIds.length > 0 && summary.insurerIds.every(isContraceptivePlan),
  });
  const declaredInsurer = summary.coverage.status === "ok" && summary.coverage.value === "obra_social";
  const unlisted = summary.unlistedProgram ? "nombró un bono o programa que no está en la lista" : null;
  // Contestó la cobertura solo con un bono que no está en la lista: no declaró una obra social.
  const onlyUnlistedProgram = declaredInsurer && summary.coverageUnlistedProgram === true && insurers.length === 0 && (summary.programIds ?? []).length === 0;
  // Un programa de laboratorio no es una obra social (12/12). Si contestó la pregunta de la
  // cobertura solo con el programa, la línea dice eso y nada más.
  const program = programs.length > 0 ? `Programa de descuento (nombró: ${programs.join(" / ")})` : null;
  const onlyProgram = program !== null && declaredInsurer && summary.coverageIsProgram && insurers.length === 0 && !summary.unlistedInsurer;
  lines.push(`Cobertura: ${[...(onlyProgram || onlyUnlistedProgram ? [] : [coverage]), ...(unlisted ? [unlisted] : []), ...(program ? [program] : [])].join(" — ")}`);

  if (summary.items.length === 0) {
    lines.push(`Pedido: ${PENDING_TEXT}. Leer la conversación.`);
  } else {
    lines.push("Pedido:");
    summary.items.forEach((item, i) => {
      const note = item.note === "POSSIBLY_CANCELLED" ? ` — puede haberlo cancelado: ${PENDING_TEXT}`
        : item.note === "POSSIBLE_CORRECTION" ? ` — puede haberlo corregido: ${PENDING_TEXT}`
        : item.note === "CORRECTED" ? " — corregido por el cliente" : "";
      lines.push(`${i + 1}. ${plain(item.product)} · presentación: ${plain(item.presentation)} · concentración: ${plain(item.concentration)} · cantidad: ${plain(item.quantity)}${note}`);
    });
  }
  if (summary.unverifiedItems > 0) lines.push(`Hay ${plural(summary.unverifiedItems, "ítem que no se pudo", "ítems que no se pudieron")} comprobar: leer la conversación.`);
  if (summary.cancellationSeen) lines.push(`El cliente dio algo de baja y no se pudo saber qué: ${PENDING_TEXT}.`);
  if (summary.uncheckedCorrection) lines.push(`El cliente corrigió un valor que el agente no pudo comprobar: ${PENDING_TEXT}.`);
  if (summary.correctionSeen) lines.push(`El cliente corrigió algo y no se pudo saber qué: ${PENDING_TEXT}.`);
  if (summary.truncated) lines.push("El agente no leyó todos los mensajes (son muchos, o alguno es demasiado largo): puede faltar algún producto.");
  if (summary.prescriptionProviders.length > 0) lines.push(`Receta electrónica: ${summary.prescriptionProviders.map((p) => p || "link recibido").join(" / ")}.`);
  if (summary.attachments > 0) lines.push(`Adjuntos: ${plural(summary.attachments, "adjunto recibido", "adjuntos recibidos")}, sin identificar.`);
  if (summary.extraction !== "ok") lines.push("El agente no pudo leer el pedido.");
  return lines.join("\n");
}
