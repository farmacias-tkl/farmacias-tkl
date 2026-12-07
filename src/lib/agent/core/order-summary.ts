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
 *  - Modalidad, sucursal, cobertura y adjuntos los copia el CÓDIGO de las respuestas del
 *    cliente en el recorrido del menú. El modelo no participa.
 *  - Los productos los ubica el MODELO, que no escribe ningún valor: por cada ítem dice en qué
 *    mensaje está, cuál es el tramo continuo que lo contiene, y qué fragmento exacto del tramo
 *    es cada campo. El código comprueba que el tramo esté tal cual en ese mensaje y una sola
 *    vez, que cada campo esté dentro del tramo de su ítem, y que los tramos de dos ítems no se
 *    pisen. Lo que no se puede comprobar queda en "falta confirmar".
 *  - Una negación nunca borra un ítem: lo marca. Una corrección vale solo si nombra el mismo
 *    producto en un mensaje posterior; si no, se muestran los dos valores.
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
import { finalCheck, type LeakCode } from "./final-check";
import { HOME_DELIVERY_OPTION, PICKUP_OPTION } from "./gate-patterns";
import { closedOrderRound, runGates } from "./gates";
import type { AgentModel, ExtractOutput, KnowledgeSource, ModelMessage, ModelResult, ModelUsage } from "./model";
import {
  DEFAULT_PII_FILTER_CONFIG, filterConversation, readSafeText, type CoverageState, type PiiCounts, type PiiFilterConfig,
} from "./pii-filter";
import type { ConversationSnapshot, OrderMode } from "./types";

export const PENDING_TEXT = "falta confirmar";
/** Tope de ítems en una respuesta del modelo, y de mensajes que se le mandan. */
export const MAX_ITEMS = 20;
const MAX_MESSAGES = 30;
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
}

export type ExtractionState = "ok" | "MODEL_REFUSAL" | "MODEL_INVALID_OUTPUT" | "MODEL_ERROR" | "FINAL_CHECK";

export interface OrderSummary {
  conversationKey: string;
  segmentStartAt: number;
  /** El cierre del menú al que queda atada la nota, para que no se repita. `null` si no vino por el menú. */
  closingMessageId: string | null;
  lastCustomerMessageId: string | null;
  mode: Field<OrderMode>;
  coverage: Field<CoverageState>;
  /** Obras sociales de la lista que nombró el cliente en esta vuelta. */
  insurerIds: string[];
  unlistedInsurer: boolean;
  /** La sucursal de la conversación y las que nombró el cliente. Más de una: falta confirmar. */
  branchIds: string[];
  items: SummaryItem[];
  /** Ítems que devolvió el modelo y no se pudieron comprobar: no se muestran. */
  unverifiedItems: number;
  /** El cliente dio algo de baja y no se pudo atar a un ítem. */
  cancellationSeen: boolean;
  /** Adjuntos del cliente en esta vuelta. No se identifican. */
  attachments: number;
  extraction: ExtractionState;
  leakCodes: LeakCode[];
  needsHuman: boolean;
  modelUsage: ModelUsage[];
  replaced: PiiCounts;
}

export type OrderSummaryResult =
  | { ok: true; summary: OrderSummary }
  /** NOT_DUE: no corresponde un resumen. NO_ORDER: correspondía mirar y no hay ningún producto. */
  | { ok: false; reason: "NOT_DUE" | "NO_ORDER" | "INVALID_SNAPSHOT" };

export interface OrderSummaryDeps {
  model: AgentModel;
  knowledge: KnowledgeSource | null;
  branchNames?: Readonly<Record<string, string>>;
}

const normalize = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
const pending = <T>(values: T[] = []): Field<T> => ({ status: "pending", values });
const ok = <T>(value: T): Field<T> => ({ status: "ok", value });
const distinct = <T>(values: T[]) => [...new Set(values)];

const FIELDS = ["product", "presentation", "concentration", "quantity"] as const;
const KINDS = ["item", "correction", "cancellation"];

interface Checked {
  kind: string;
  target: number | null;
  n: number;
  start: number;
  end: number;
  messageId: string;
  fields: Record<(typeof FIELDS)[number], string | null>;
}

/** La forma de lo que devolvió el modelo. Cualquier cosa fuera de esto invalida la respuesta entera. */
function wellFormed(value: unknown): value is ExtractOutput {
  if (!value || typeof value !== "object" || !Array.isArray((value as ExtractOutput).items)) return false;
  const items = (value as ExtractOutput).items;
  if (items.length > MAX_ITEMS) return false;
  return items.every((i) => i !== null && typeof i === "object" && typeof i.message === "number" && typeof i.span === "string"
    && KINDS.includes(i.kind) && (i.target === null || typeof i.target === "number")
    && FIELDS.every((f) => i[f] === null || typeof i[f] === "string"));
}

export async function summarizeOrder(s: ConversationSnapshot, deps: OrderSummaryDeps): Promise<OrderSummaryResult> {
  // 1. ¿Corresponde? Lo dicen las mismas compuertas que al decidir.
  const start = segmentMs(s);
  if (start === null) return { ok: false, reason: "NOT_DUE" };
  const gate = runGates(s);
  const round = gate.action === "order_summary" ? closedOrderRound(s) : null;
  const loose = gate.action === "derive" && gate.gate === 14 && "orderSummaryAllowed" in gate;
  if (!round && !loose) return { ok: false, reason: "NOT_DUE" };

  // 2. Los mensajes de esta vuelta. De acá en adelante no se vuelve a leer la foto.
  const inRound = s.messages
    .filter((m, i) => m.at.getTime() >= start && (!round || (i >= round.from && i <= round.closing)))
    .map((m) => ({ ...m }));
  const customer = inRound.filter((m) => m.author === "customer" && !m.isInternalNote);
  const branchNames = { ...(deps.branchNames ?? {}) };
  const snapshotMode = s.orderMode === "pickup" || s.orderMode === "delivery" ? s.orderMode : null;
  const snapshotBranch = s.branchId ?? null;

  // 3. Lo que copia el código.
  const chosen = distinct(customer.flatMap((m): OrderMode[] => {
    const text = m.text?.trim();
    return text === HOME_DELIVERY_OPTION ? ["delivery"] : text === PICKUP_OPTION ? ["pickup"] : [];
  }));
  const modes = distinct([...chosen, ...(snapshotMode ? [snapshotMode] : [])]);
  const mode: Field<OrderMode> = modes.length === 1 ? ok(modes[0]) : pending(modes);

  const named = Object.entries(branchNames).filter(([, name]) => {
    const wanted = normalize(name).replace(/^tkl /, "");
    if (wanted === "") return false;
    const rx = new RegExp(`(?<![\\p{L}\\p{Nd}])${wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{Nd}])`, "u");
    return customer.some((m) => m.text !== null && rx.test(normalize(m.text)));
  }).map(([id]) => id);
  const branchIds = distinct([...(snapshotBranch ? [snapshotBranch] : []), ...named.sort()]);

  const filterConfig: PiiFilterConfig = {
    ...DEFAULT_PII_FILTER_CONFIG,
    prescriptionDomains: s.config.prescriptionDomains,
    insurers: deps.knowledge?.insurers ?? [],
    contactNames: [...(s.contactNames ?? [])],
  };
  let filtered;
  try { filtered = filterConversation(inRound, filterConfig); } catch { return { ok: false, reason: "INVALID_SNAPSHOT" }; }

  const summary: OrderSummary = {
    conversationKey: conversationKey(s), segmentStartAt: start,
    closingMessageId: round ? s.messages[round.closing].id : null, lastCustomerMessageId: lastCustomerMessageId(s),
    mode, coverage: filtered.coverage === null ? pending() : ok(filtered.coverage),
    insurerIds: [...filtered.insurerIds].sort(), unlistedInsurer: filtered.unlistedInsurer, branchIds,
    items: [], unverifiedItems: 0, cancellationSeen: false,
    attachments: customer.filter((m) => m.attachment !== null).length,
    extraction: "ok", leakCodes: [], needsHuman: false, modelUsage: [], replaced: filtered.counts,
  };
  const failed = (extraction: ExtractionState, extra: Partial<OrderSummary> = {}): OrderSummaryResult =>
    // Sin ítems, un pedido escrito suelto no es un pedido comprobado; por el menú, el operador tiene que saber que hay uno.
    (round ? { ok: true, summary: { ...summary, extraction, needsHuman: true, ...extra } } : { ok: false, reason: "NO_ORDER" });

  // 4. Control final, y la llamada al modelo con los mensajes del cliente.
  const texts = filtered.messages.filter((m) => m.author === "customer").slice(-MAX_MESSAGES).map((m) => ({ id: m.id, text: m.text, plain: readSafeText(m.text) }));
  const check = finalCheck(texts.map((t) => t.text));
  if (!check.ok) return round ? failed("FINAL_CHECK", { leakCodes: check.codes }) : { ok: false, reason: "NO_ORDER" };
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
  const checked: Array<Checked | null> = r.value.items.map((raw) => {
    const message = Number.isInteger(raw.message) ? texts[raw.message - 1] : undefined;
    if (!message || raw.span === "" || raw.span.length > MAX_SPAN_CHARS) return null;
    const at = message.plain.indexOf(raw.span);
    // Tiene que estar tal cual y una sola vez: si aparece dos veces no se sabe cuál es.
    if (at === -1 || message.plain.indexOf(raw.span, at + 1) !== -1) return null;
    const fields = Object.fromEntries(FIELDS.map((f) => {
      const fragment = raw[f];
      // Dentro del tramo de su ítem, y sin marcas del filtro.
      const valid = fragment !== null && fragment.trim() !== "" && raw.span.includes(fragment) && !/[[\]]/.test(fragment);
      return [f, valid ? fragment.trim() : null];
    })) as Checked["fields"];
    // Un ítem nuevo sin producto comprobado no se puede nombrar.
    if (raw.kind === "item" && fields.product === null) return null;
    return { kind: raw.kind, target: raw.target, n: raw.message, start: at, end: at + raw.span.length, messageId: message.id, fields };
  });
  // Los tramos de dos ítems no se pisan: si se pisan, no se usa ninguno de los dos.
  const overlapping = new Set<number>();
  checked.forEach((a, i) => checked.forEach((b, j) => {
    if (a && b && i < j && a.n === b.n && a.start < b.end && b.start < a.end) { overlapping.add(i); overlapping.add(j); }
  }));
  for (const i of overlapping) checked[i] = null;
  summary.unverifiedItems = checked.filter((x) => x === null).length;

  const toItem = (x: Checked, note: ItemNote | null): SummaryItem => ({
    messageId: x.messageId, note,
    product: x.fields.product === null ? pending() : ok(x.fields.product),
    presentation: x.fields.presentation === null ? pending() : ok(x.fields.presentation),
    concentration: x.fields.concentration === null ? pending() : ok(x.fields.concentration),
    quantity: x.fields.quantity === null ? pending() : ok(x.fields.quantity),
  });
  /** El ítem del resumen que salió de cada posición de la lista del modelo. */
  const placed = new Map<number, { item: SummaryItem; source: Checked }>();
  checked.forEach((x, i) => {
    if (!x) return;
    if (x.kind === "item") {
      const entry = { item: toItem(x, null), source: x };
      placed.set(i, entry);
      summary.items.push(entry.item);
      return;
    }
    // Una corrección o una cancelación apunta a un ítem anterior de la lista, y viene después en la conversación.
    const target = x.target !== null && Number.isInteger(x.target) && x.target - 1 < i ? placed.get(x.target - 1) : undefined;
    const later = target !== undefined && (x.n > target.source.n || (x.n === target.source.n && x.start >= target.source.end));
    if (x.kind === "cancellation") {
      if (target && later) target.item.note = "POSSIBLY_CANCELLED";
      else summary.cancellationSeen = true;
      return;
    }
    const sameProduct = target !== undefined && x.fields.product !== null && target.item.product.status === "ok"
      && normalize(x.fields.product) === normalize(target.item.product.value);
    if (target && later && sameProduct) {
      // Es del mismo ítem: valen los valores nuevos.
      for (const f of ["presentation", "concentration", "quantity"] as const) if (x.fields[f] !== null) target.item[f] = ok(x.fields[f]!);
      target.item.note = "CORRECTED";
    } else if (target && later && x.fields.product === null) {
      // No se puede atar por código: los dos valores, y falta confirmar.
      for (const f of ["presentation", "concentration", "quantity"] as const) {
        const value = x.fields[f];
        if (value === null) continue;
        const before = target.item[f];
        target.item[f] = pending(distinct([...(before.status === "ok" ? [before.value] : before.values), value]));
      }
      target.item.note = "POSSIBLE_CORRECTION";
    } else {
      // Otro producto, o no se sabe de qué: no pisa nada. Si se puede nombrar, queda como otro ítem.
      if (target) target.item.note = "POSSIBLE_CORRECTION";
      if (x.fields.product !== null) summary.items.push(toItem(x, "POSSIBLE_CORRECTION"));
      else summary.unverifiedItems++;
    }
  });

  if (!round && summary.items.length === 0) return { ok: false, reason: "NO_ORDER" };
  summary.needsHuman = summary.unverifiedItems > 0;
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
    const name = deps.branchNames && Object.hasOwn(deps.branchNames, id) ? deps.branchNames[id].trim().replace(/^tkl\s+/i, "") : "";
    return name === "" ? "sucursal sin nombre cargado" : `TKL ${name}`;
  };
  const lines = ["Resumen del pedido, armado por el agente. Revisar contra la conversación.", `Modalidad: ${field(summary.mode, (m) => MODE_TEXT[m])}`];

  const branches = summary.branchIds.map(branch);
  lines.push(`Sucursal: ${branches.length === 0 ? PENDING_TEXT : branches.length === 1 ? branches[0] : `${branches.join(" / ")} (más de una: ${PENDING_TEXT})`}`);

  const insurers = summary.insurerIds.map((id) => deps.knowledge?.insurerDisplayName(id) ?? null).filter((n): n is string => n !== null);
  let coverage = field(summary.coverage, (v) => COVERAGE_TEXT[v]);
  if (insurers.length > 0) coverage += ` (${insurers.join(" / ")})`;
  if (summary.unlistedInsurer) coverage += " — nombró una obra social que no está en la lista";
  lines.push(`Cobertura: ${coverage}`);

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
  if (summary.attachments > 0) lines.push(`Adjuntos: ${plural(summary.attachments, "adjunto recibido", "adjuntos recibidos")}, sin identificar.`);
  if (summary.extraction !== "ok") lines.push("El agente no pudo leer el pedido.");
  return lines.join("\n");
}
