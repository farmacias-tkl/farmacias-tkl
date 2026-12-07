/**
 * La decisión del agente para una foto de la conversación.
 *
 * En orden, y cada paso puede cortar:
 *   1. Compuertas 1 a 14 en código (gates.ts). Ninguna llama al modelo.
 *   2. Filtro de datos personales sobre la conversación.
 *   3. Compuerta 15: obra social que no está en la lista, sin conocimiento o sin sucursal.
 *      El agente nunca responde que una obra social no se trabaja: deriva.
 *   4. Control final sobre lo que se le va a mandar al modelo. Recién acá puede haber una
 *      llamada al modelo.
 *   5. Clasificar. El tema y la intención se validan contra las listas.
 *   6. El código elige el conocimiento: el de ese tema, para esa sucursal y esa fecha. Cada
 *      entrada pasa por el filtro y por el control final.
 *   7. Redactar, y las reglas sobre el texto (post-rules.ts).
 *   8. Segunda lectura: solo el texto y las entradas citadas.
 *   9. Permisos efectivos: qué deja hacer el modo con esa acción.
 *
 * Cualquier falla, duda o rechazo deriva a una persona. No se reintenta nada.
 *
 * La decisión lleva códigos de listas cerradas, claves del conocimiento y cantidades. El único
 * texto es el de la respuesta, que salió del modelo y pasó las reglas. El resumen de un pedido
 * es del 7b: acá queda anotado que corresponde (`orderSummary`), sin armarlo.
 *
 * PURO, salvo el modelo, que se pasa desde afuera.
 */
import { finalCheck, leakCodes, type LeakCode } from "./final-check";
import { runGates, type DeriveReason, type SilentReason } from "./gates";
import {
  INTENTS, TOPICS, type AgentModel, type Intent, type KnowledgeSource, type ModelEntry, type ModelFailure, type ModelMessage, type ModelResult,
  type ModelUsage, type SelectFailure, type Topic,
} from "./model";
import {
  DEFAULT_PII_FILTER_CONFIG, filterConversation, filterKnowledgeText, type FilteredMessage, type PiiCounts, type PiiFilterConfig,
  type SafeText,
} from "./pii-filter";
import { checkDraft, MAX_REPLY_CHARS, type PostRule } from "./post-rules";
import type { ClaimSignals } from "./text-rules";
import type { AgentMode, ConversationSnapshot } from "./types";

export type DecisionAction = "reply" | "suggest" | "derive" | "silent";

export type DecisionReason =
  | SilentReason | DeriveReason | "CLAIM" | "ORDER_FLOW_CLOSED" | "SHIPPING_QUERY"
  // Compuerta 15
  | "INSURER_NOT_LISTED" | "INSURER_NO_DATA" | "INSURER_NOT_ACCEPTED"
  // Antes del modelo
  | "FINAL_CHECK" | "KNOWLEDGE_NOT_LOADED"
  // El modelo
  | "MODEL_REFUSAL" | "MODEL_INVALID_OUTPUT" | "MODEL_ERROR" | "NO_CLEAR_TOPIC" | "INTENT_NOT_HANDLED"
  // El conocimiento
  | SelectFailure | "KNOWLEDGE_ENTRY_REJECTED" | "DAY_CHANGED"
  // La respuesta
  | "DRAFT_REJECTED" | "NOT_SUPPORTED" | "INSURER_ACCEPTED" | "ANSWERED" | "ANSWERED_BY_CODE";

/** Respuestas que arma el código con un texto fijo. El texto lo pone quien ejecuta la decisión, con la redacción aprobada. */
export type DecisionTemplate = "INSURER_ACCEPTED" | "INSURER_UNDER_REVIEW";

export interface Decision {
  action: DecisionAction;
  reason: DecisionReason;
  /** La compuerta que frenó, si alguna. 0 es la foto mal armada. */
  gate: number | null;
  needsHuman: boolean;
  topic: Topic | null;
  intent: Intent | null;
  /** La respuesta o la sugerencia. Solo sale del modelo, después de las reglas y de la segunda lectura. */
  text: string | null;
  template: DecisionTemplate | null;
  /** El pedido cerró su recorrido por el menú: corresponde el resumen interno (7b), atado al mensaje de cierre. */
  orderSummary: { closingMessageId: string } | null;
  /**
   * Esta decisión no frena el resumen interno de un pedido. No dice que haya un pedido: si lo
   * hay, lo decide el 7b. Es lo que deja con resumen a "quiero X a domicilio".
   */
  orderSummaryAllowed: boolean;
  claim: ClaimSignals | null;
  usedKeys: string[];
  knowledgeVersion: number | null;
  verification: { failedRule: PostRule | null; secondReading: "supported" | "unsupported" | "failed" | "not_run" };
  modelUsage: ModelUsage[];
  /** Cuántos datos reemplazó el filtro, por tipo. `null` si no llegó a correr. */
  replaced: PiiCounts | null;
  /** Qué formas de dato encontró el control final. Códigos, nunca el texto. */
  leakCodes: LeakCode[];
  /** Con qué se decidió, para poder revalidar (revalidate.ts). */
  branchId: string | null;
  metricsConfigVersion: number | null;
  decidedAt: Date;
  /** El último mensaje público del cliente que se tuvo en cuenta. */
  lastCustomerMessageId: string | null;
}

export interface DecideDeps {
  model: AgentModel;
  /** `null`: no hay ninguna versión confirmada del conocimiento. */
  knowledge: KnowledgeSource | null;
}

/** Cuántas entradas escritas por el código (promociones) puede llevar una respuesta. */
export const MAX_CODE_ENTRIES = 3;

/** Cuántos mensajes, como mucho, se le mandan al modelo: los últimos del tramo. */
export const MAX_MODEL_MESSAGES = 30;

const AUTHOR: Record<FilteredMessage["author"], ModelMessage["author"]> = { customer: "cliente", bot: "menu", operator: "operador", agent: "agente" };

const FAILURE_REASON: Record<ModelFailure, DecisionReason> = { refusal: "MODEL_REFUSAL", invalid_output: "MODEL_INVALID_OUTPUT", error: "MODEL_ERROR" };

/**
 * Qué permite el modo con una respuesta lista: en "solo sugerir" no hay respuesta pública
 * aunque el tema esté habilitado; en los otros dos, solo si el tema está habilitado.
 */
export function effectiveAction(mode: AgentMode, topic: Topic, enabledTopics: readonly string[]): "reply" | "suggest" | null {
  if (mode === "off") return null;
  if (mode === "suggest") return "suggest";
  return enabledTopics.includes(topic) ? "reply" : "suggest";
}

/** El último mensaje público del cliente de la foto. Es un identificador opaco, no texto. */
export function lastCustomerMessageId(s: ConversationSnapshot): string | null {
  if (!Array.isArray(s.messages)) return null;
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const m = s.messages[i];
    if (m?.author === "customer" && !m.isInternalNote) return typeof m.id === "string" ? m.id : null;
  }
  return null;
}

/** Día calendario de Argentina (UTC−3, sin horario de verano). */
const arDay = (at: Date) => new Date(at.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);

/** El uso que informó el modelo, copiado campo por campo: lo que no es de la lista no entra en la decisión. */
function cleanUsage(u: ModelUsage | null | undefined, task: ModelUsage["task"]): ModelUsage | null {
  if (!u || typeof u !== "object") return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  return { task, model: typeof u.model === "string" ? u.model.slice(0, 80) : "", inputTokens: n(u.inputTokens), outputTokens: n(u.outputTokens), ms: n(u.ms) };
}

const normalizeWord = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** Si el texto trae alguna palabra del nombre del contacto (de tres letras o más). */
function mentionsContact(text: string, contactNames: readonly string[]): boolean {
  const words = new Set(normalizeWord(text).split(/[^\p{L}]+/u));
  return contactNames.some((name) => normalizeWord(name).split(/[^\p{L}]+/u).some((w) => w.length >= 3 && words.has(w)));
}

export async function decide(s: ConversationSnapshot, deps: DecideDeps): Promise<Decision> {
  // Lo que se lee de la foto se lee una sola vez, acá: si quien llama la cambia mientras el
  // modelo trabaja, la decisión sigue siendo de una sola sucursal y una sola hora.
  const branchId = s.branchId ?? null;
  const now = new Date(s.now);
  const contactNames = [...(s.contactNames ?? [])];
  const knowledgeOrNull = deps.knowledge;

  const base: Decision = {
    action: "silent", reason: "MODE_OFF", gate: null, needsHuman: false, topic: null, intent: null, text: null, template: null, orderSummary: null,
    orderSummaryAllowed: false, claim: null, usedKeys: [], knowledgeVersion: knowledgeOrNull?.version ?? null,
    verification: { failedRule: null, secondReading: "not_run" }, modelUsage: [], replaced: null, leakCodes: [],
    branchId, metricsConfigVersion: s.metricsConfigVersion ?? null, decidedAt: now, lastCustomerMessageId: lastCustomerMessageId(s),
  };
  const derive = (reason: DecisionReason, extra: Partial<Decision> = {}): Decision => ({ ...base, action: "derive", reason, needsHuman: true, ...extra });

  // 1. Compuertas en código.
  const gate = runGates(s);
  if (gate.action === "silent") return { ...base, action: "silent", reason: gate.reason, gate: gate.gate, needsHuman: gate.needsHuman };
  if (gate.action === "order_summary") {
    return { ...base, action: "silent", reason: gate.reason, gate: gate.gate, orderSummary: { closingMessageId: gate.closingMessageId }, orderSummaryAllowed: true };
  }
  if (gate.action === "derive") {
    return derive(gate.reason, {
      gate: gate.gate,
      claim: "claim" in gate ? gate.claim : null,
      // La 14 no frena el resumen interno. Si hay un pedido que resumir lo decide el 7b; sin tramo conocido no hay resumen.
      orderSummaryAllowed: "orderSummaryAllowed" in gate && s.segmentStartAt !== null,
    });
  }

  // 2. Filtro. Un error de configuración no deja pasar nada: se deriva.
  const filterConfig: PiiFilterConfig = {
    ...DEFAULT_PII_FILTER_CONFIG,
    prescriptionDomains: s.config.prescriptionDomains,
    insurers: knowledgeOrNull?.insurers ?? [],
    contactNames,
  };
  const invalid: Decision = { ...base, action: "silent", reason: "INVALID_SNAPSHOT", gate: 0, needsHuman: true };
  let filtered;
  try { filtered = filterConversation(s.messages, filterConfig); } catch { return invalid; }
  base.replaced = filtered.counts;

  // 3. Compuerta 15. Sin conocimiento no hay lista: no se puede decir ni que está ni que no está.
  if (filtered.unlistedInsurer && !knowledgeOrNull) return derive("INSURER_NO_DATA", { gate: 15, topic: "obras_sociales" });
  if (filtered.unlistedInsurer) return derive("INSURER_NOT_LISTED", { gate: 15, topic: "obras_sociales", template: "INSURER_UNDER_REVIEW" });
  if (filtered.insurerIds.length > 0) {
    if (!knowledgeOrNull || branchId === null) return derive("INSURER_NO_DATA", { gate: 15, topic: "obras_sociales" });
    for (const id of filtered.insurerIds) {
      const insurer = knowledgeOrNull.insurers.find((i) => i.id === id);
      const here = knowledgeOrNull.insurerAtBranch(id, branchId);
      if (!insurer || here === "sin_dato") return derive("INSURER_NO_DATA", { gate: 15, topic: "obras_sociales" });
      // La suspendida manda sobre la sucursal. Que no se trabaja no lo dice el agente: lo dice una persona.
      if (insurer.status !== "se_trabaja" || here !== "se_trabaja") return derive("INSURER_NOT_ACCEPTED", { gate: 15, topic: "obras_sociales" });
    }
  }
  if (!knowledgeOrNull) return derive("KNOWLEDGE_NOT_LOADED");
  const knowledge = knowledgeOrNull;

  // 4. Lo que se manda: los últimos mensajes públicos del tramo. Control final antes de la primera llamada.
  const start = s.segmentStartAt;
  const inSegment = filtered.messages.filter((m) => start === null || m.at >= start).slice(-MAX_MODEL_MESSAGES);
  const messages: ModelMessage[] = inSegment.map((m, i) => ({ n: i + 1, author: AUTHOR[m.author], text: m.text }));
  const check = finalCheck(messages.map((m) => m.text));
  if (!check.ok) return { ...base, action: "silent", reason: "FINAL_CHECK", needsHuman: true, leakCodes: check.codes };

  const usage: ModelUsage[] = [];
  /** El modelo es código de afuera: si tira o devuelve cualquier cosa, es un error más. */
  const call = async <T>(task: ModelUsage["task"], run: () => Promise<ModelResult<T>>): Promise<{ ok: true; value: T } | { ok: false; failure: ModelFailure }> => {
    let r: ModelResult<T>;
    try { r = await run(); } catch { return { ok: false, failure: "error" }; }
    if (!r || typeof r !== "object" || typeof r.ok !== "boolean") return { ok: false, failure: "error" };
    const u = cleanUsage(r.usage, task);
    if (u) usage.push(u);
    if (r.ok) return { ok: true, value: r.value };
    return { ok: false, failure: r.failure in FAILURE_REASON ? r.failure : "error" };
  };

  // 5. Clasificar.
  const classified = await call("classify", () => deps.model.classify({ messages, topics: TOPICS }));
  if (!classified.ok) return derive(FAILURE_REASON[classified.failure], { modelUsage: usage });
  const c = classified.value;
  const intent = (INTENTS as readonly string[]).includes(c?.intent) ? (c.intent as Intent) : null;
  const topic = c?.topic === null ? null : (TOPICS as readonly string[]).includes(c?.topic as string) ? (c.topic as Topic) : undefined;
  if (intent === null || topic === undefined || typeof c.clear !== "boolean") return derive("MODEL_INVALID_OUTPUT", { modelUsage: usage });
  const known = { topic, intent, modelUsage: usage };
  if (!c.clear || topic === null) return derive("NO_CLEAR_TOPIC", known);
  if (intent !== "consulta") return derive("INTENT_NOT_HANDLED", known);

  const action = effectiveAction(s.config.mode, topic, s.config.enabledTopics);
  if (action === null) return { ...base, ...known, action: "silent", reason: "MODE_OFF", gate: 1 };

  // Obras sociales: responde el código, y solo si lo que está sin contestar es UN mensaje del
  // cliente que nombra UNA obra social de la lista. Una nombrada antes no respalda la de ahora.
  if (topic === "obras_sociales") {
    const lastReply = lastIndex(s.messages, (m) => (m.author === "operator" || m.author === "agent" || m.author === "bot") && !m.isInternalNote);
    const unanswered = s.messages.slice(lastReply + 1).filter((m) => m.author === "customer" && !m.isInternalNote);
    if (unanswered.length !== 1) return derive("TOPIC_NOT_DRAFTED", known);
    let asked;
    try { asked = filterConversation(unanswered, filterConfig); } catch { return invalid; }
    if (asked.unlistedInsurer || asked.insurerIds.length !== 1) return derive("TOPIC_NOT_DRAFTED", known);
    return { ...base, ...known, action, reason: "INSURER_ACCEPTED", template: "INSURER_ACCEPTED" };
  }

  // 6. El conocimiento de ese tema, para esa sucursal y esa fecha.
  // "Hoy" es el día en que escribió el cliente: si ya es otro día, no se sabe a cuál se refiere.
  const lastCustomer = [...s.messages].reverse().find((m) => m.author === "customer" && !m.isInternalNote);
  if (topic === "horarios" && lastCustomer && arDay(lastCustomer.at) !== arDay(now)) return derive("DAY_CHANGED", known);
  const selected = knowledge.select(topic, branchId, now);
  if (!selected.ok) return derive(selected.reason, known);
  if (selected.entries.length === 0) return derive("NO_ENTRY", known);
  // Al modelo no le llega la clave de la entrada, que la escribe quien carga: le llega un número de orden.
  const entries: ModelEntry[] = [];
  const realKey = new Map<string, string>();
  const noData = new Set<string>();
  for (const raw of selected.entries) {
    const fields: Record<string, SafeText> = {};
    let dropped = false;
    for (const [name, value] of Object.entries(raw.fields)) {
      if (value === null) continue;
      const r = filterKnowledgeText(value, filterConfig);
      if (r.ok) { fields[name] = r.text; continue; }
      // Un campo opcional se oculta solo si lo único que tiene es el nombre de una obra social
      // (las condiciones de una promoción). Con cualquier otro dato, la entrada no se ofrece.
      if (raw.optional.includes(name) && r.kinds.every((kind) => kind === "OBRA_SOCIAL")) continue;
      if (raw.optional.includes(name)) { dropped = true; break; }
      return derive("KNOWLEDGE_ENTRY_REJECTED", known);
    }
    if (dropped) continue;
    const alias = `e${entries.length + 1}`;
    realKey.set(alias, raw.key);
    if (raw.noData) noData.add(alias);
    entries.push({ key: alias, fields });
  }
  if (entries.length === 0) return derive("KNOWLEDGE_ENTRY_REJECTED", known);
  const entriesCheck = finalCheck(entries.flatMap((e) => Object.values(e.fields)));
  if (!entriesCheck.ok) return { ...base, ...known, action: "silent", reason: "FINAL_CHECK", needsHuman: true, leakCodes: entriesCheck.codes };
  const sentKeys = entries.map((e) => e.key);

  // 7. Redactar, y las reglas sobre el texto.
  const drafted = await call("draft", () => deps.model.draft({ messages, topic, entries }));
  if (!drafted.ok) return derive(FAILURE_REASON[drafted.failure], known);
  const rejected = (failedRule: PostRule, extra: Partial<Decision> = {}) => derive("DRAFT_REJECTED", { ...known, verification: { failedRule, secondReading: "not_run" }, ...extra });
  // Se copia lo que devolvió el modelo: si después lo cambia, la decisión no cambia con él.
  const value = drafted.value as { text?: unknown; citations?: unknown } | null;
  if (!value || typeof value !== "object" || typeof value.text !== "string" || !Array.isArray(value.citations) || value.citations.some((k) => typeof k !== "string")) {
    return derive("MODEL_INVALID_OUTPUT", known);
  }
  const draft = { text: value.text, citations: [...new Set(value.citations as string[])] };
  // El modelo citó un día del que no hay dato: la consulta es sobre ese día.
  if (draft.citations.some((key) => noData.has(key))) return derive("NO_ENTRY", known);

  // Una promoción la escribe el código: del modelo solo se toma qué entradas eligió.
  if (selected.writtenByCode) {
    const chosen = draft.citations;
    if (chosen.length === 0) return rejected("NO_CITATION");
    if (chosen.some((key) => !sentKeys.includes(key))) return rejected("UNKNOWN_CITATION");
    if (chosen.length > MAX_CODE_ENTRIES) return rejected("TOO_LONG");
    const keys = chosen.map((key) => realKey.get(key) as string);
    const texts = keys.map((key) => knowledge.approvedText(key, now));
    if (texts.some((t) => t === null)) return derive("NO_ENTRY", known);
    const text = texts.join("\n\n");
    // El texto aprobado va entero o no va. Lo carga una persona: se le mira la forma de dato igual.
    if (text.length > MAX_REPLY_CHARS) return rejected("TOO_LONG");
    const shapes = leakCodes(text);
    if (shapes.length > 0) return rejected("PERSONAL_DATA_SHAPE", { leakCodes: shapes });
    return { ...base, ...known, action, reason: "ANSWERED_BY_CODE", text, usedKeys: keys };
  }

  const rule = checkDraft(draft, sentKeys);
  if (rule !== null) return rejected(rule, { leakCodes: rule === "PERSONAL_DATA_SHAPE" ? leakCodes(draft.text) : [] });
  if (mentionsContact(draft.text, contactNames)) return rejected("PERSONAL_DATA_SHAPE");
  // El texto vuelve a entrar al modelo para la segunda lectura: pasa por el filtro y por el control final, como todo lo que sale.
  const safeDraft = filterKnowledgeText(draft.text, filterConfig);
  if (!safeDraft.ok) return rejected("PERSONAL_DATA_SHAPE");
  const cited = entries.filter((e) => draft.citations.includes(e.key));
  const verifyCheck = finalCheck([safeDraft.text, ...cited.flatMap((e) => Object.values(e.fields))]);
  if (!verifyCheck.ok) return rejected("PERSONAL_DATA_SHAPE", { leakCodes: verifyCheck.codes });

  // 8. Segunda lectura: solo el texto y las entradas citadas.
  const verified = await call("verify", () => deps.model.verify({ text: safeDraft.text, entries: cited }));
  if (!verified.ok) return derive(FAILURE_REASON[verified.failure], { ...known, verification: { failedRule: null, secondReading: "failed" } });
  if (verified.value?.supported !== true) return derive("NOT_SUPPORTED", { ...known, verification: { failedRule: null, secondReading: "unsupported" } });

  // 9. Lo que el modo deja hacer. El texto es el que se verificó.
  return {
    ...base, ...known, action, reason: "ANSWERED", text: draft.text, usedKeys: cited.map((e) => realKey.get(e.key) as string),
    verification: { failedRule: null, secondReading: "supported" },
  };
}

function lastIndex<T>(items: readonly T[], test: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) if (test(items[i])) return i;
  return -1;
}
