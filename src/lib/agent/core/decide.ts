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
import { finalCheck, type LeakCode } from "./final-check";
import { runGates, type DeriveReason, type SilentReason } from "./gates";
import {
  INTENTS, TOPICS, type AgentModel, type Intent, type KnowledgeSource, type ModelEntry, type ModelFailure, type ModelMessage, type ModelResult,
  type ModelUsage, type SelectFailure, type Topic,
} from "./model";
import {
  DEFAULT_PII_FILTER_CONFIG, filterConversation, filterKnowledgeEntry, filterKnowledgeText, type FilteredMessage, type PiiCounts, type PiiFilterConfig,
  type SafeText,
} from "./pii-filter";
import { checkDraft, type PostRule } from "./post-rules";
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
  | SelectFailure | "KNOWLEDGE_ENTRY_REJECTED"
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
  /**
   * Corresponde armar el resumen interno del pedido (7b). Con `closingMessageId`, el del cierre
   * del menú; con `null`, un pedido escrito fuera del menú cuya respuesta se derivó.
   */
  orderSummary: { closingMessageId: string | null } | null;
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
  labels: string[];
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

export async function decide(s: ConversationSnapshot, deps: DecideDeps): Promise<Decision> {
  const base: Decision = {
    action: "silent", reason: "MODE_OFF", gate: null, needsHuman: false, topic: null, intent: null, text: null, template: null, orderSummary: null,
    claim: null, usedKeys: [], knowledgeVersion: deps.knowledge?.version ?? null,
    verification: { failedRule: null, secondReading: "not_run" }, modelUsage: [], replaced: null, leakCodes: [],
    branchId: s.branchId ?? null, labels: [...s.labels], metricsConfigVersion: s.metricsConfigVersion ?? null, decidedAt: s.now,
    lastCustomerMessageId: lastCustomerMessageId(s),
  };
  const derive = (reason: DecisionReason, extra: Partial<Decision> = {}): Decision => ({ ...base, action: "derive", reason, needsHuman: true, ...extra });

  // 1. Compuertas en código.
  const gate = runGates(s);
  if (gate.action === "silent") return { ...base, action: "silent", reason: gate.reason, gate: gate.gate, needsHuman: gate.needsHuman };
  if (gate.action === "order_summary") {
    return { ...base, action: "silent", reason: gate.reason, gate: gate.gate, orderSummary: { closingMessageId: gate.closingMessageId } };
  }
  if (gate.action === "derive") {
    return derive(gate.reason, {
      gate: gate.gate,
      claim: "claim" in gate ? gate.claim : null,
      orderSummary: "orderSummaryAllowed" in gate ? { closingMessageId: null } : null,
    });
  }

  // 2. Filtro. Un error de configuración no deja pasar nada: se deriva.
  const filterConfig: PiiFilterConfig = {
    ...DEFAULT_PII_FILTER_CONFIG,
    prescriptionDomains: s.config.prescriptionDomains,
    insurers: deps.knowledge?.insurers ?? [],
    contactNames: s.contactNames ?? [],
  };
  let filtered;
  try { filtered = filterConversation(s.messages, filterConfig); } catch { return { ...base, action: "silent", reason: "INVALID_SNAPSHOT", gate: 0, needsHuman: true }; }
  base.replaced = filtered.counts;

  // 3. Compuerta 15. Sin conocimiento no hay lista: no se puede decir ni que está ni que no está.
  if (filtered.unlistedInsurer && !deps.knowledge) return derive("INSURER_NO_DATA", { gate: 15, topic: "obras_sociales" });
  if (filtered.unlistedInsurer) return derive("INSURER_NOT_LISTED", { gate: 15, topic: "obras_sociales", template: "INSURER_UNDER_REVIEW" });
  const named = filtered.insurerIds;
  if (named.length > 0) {
    const knowledge = deps.knowledge;
    const branch = s.branchId ?? null;
    if (!knowledge || branch === null) return derive("INSURER_NO_DATA", { gate: 15, topic: "obras_sociales" });
    for (const id of named) {
      const insurer = knowledge.insurers.find((i) => i.id === id);
      const here = knowledge.insurerAtBranch(id, branch);
      if (!insurer || here === "sin_dato") return derive("INSURER_NO_DATA", { gate: 15, topic: "obras_sociales" });
      // La suspendida manda sobre la sucursal. Que no se trabaja no lo dice el agente: lo dice una persona.
      if (insurer.status !== "se_trabaja" || here !== "se_trabaja") return derive("INSURER_NOT_ACCEPTED", { gate: 15, topic: "obras_sociales" });
    }
  }
  if (!deps.knowledge) return derive("KNOWLEDGE_NOT_LOADED");
  const knowledge = deps.knowledge;

  // 4. Lo que se manda: los últimos mensajes públicos del tramo. Control final antes de la primera llamada.
  const start = s.segmentStartAt;
  const inSegment = filtered.messages.filter((m) => start === null || m.at >= start).slice(-MAX_MODEL_MESSAGES);
  const messages: ModelMessage[] = inSegment.map((m, i) => ({ n: i + 1, author: AUTHOR[m.author], text: m.text }));
  const check = finalCheck(messages.map((m) => m.text));
  if (!check.ok) return { ...base, action: "silent", reason: "FINAL_CHECK", needsHuman: true, leakCodes: check.codes };

  const usage: ModelUsage[] = [];
  const failed = <T>(r: ModelResult<T>, extra: Partial<Decision> = {}): Decision => {
    if (r.usage) usage.push(r.usage);
    return derive(r.ok ? "MODEL_ERROR" : FAILURE_REASON[r.failure], { modelUsage: usage, ...extra });
  };
  /** El modelo es código de afuera: si tira, es un error más. */
  const call = async <T>(run: () => Promise<ModelResult<T>>): Promise<ModelResult<T>> => {
    try { return await run(); } catch { return { ok: false, failure: "error", usage: null }; }
  };

  // 5. Clasificar.
  const classified = await call(() => deps.model.classify({ messages, topics: TOPICS }));
  if (!classified.ok) return failed(classified);
  usage.push(classified.usage);
  const c = classified.value;
  const intent = (INTENTS as readonly string[]).includes(c?.intent) ? (c.intent as Intent) : null;
  const topic = c?.topic === null ? null : (TOPICS as readonly string[]).includes(c?.topic as string) ? (c.topic as Topic) : undefined;
  if (intent === null || topic === undefined || typeof c.clear !== "boolean") return derive("MODEL_INVALID_OUTPUT", { modelUsage: usage });
  const known = { topic, intent, modelUsage: usage };
  if (!c.clear || topic === null) return derive("NO_CLEAR_TOPIC", known);
  if (intent !== "consulta") return derive("INTENT_NOT_HANDLED", known);

  const action = effectiveAction(s.config.mode, topic, s.config.enabledTopics);
  if (action === null) return { ...base, ...known, action: "silent", reason: "MODE_OFF", gate: 1 };

  // Obras sociales: responde el código, y solo si el cliente nombró una y esta sucursal la trabaja.
  if (topic === "obras_sociales") {
    if (named.length === 0) return derive("TOPIC_NOT_DRAFTED", known);
    return { ...base, ...known, action, reason: "INSURER_ACCEPTED", template: "INSURER_ACCEPTED" };
  }

  // 6. El conocimiento de ese tema, para esa sucursal y esa fecha.
  const selected = knowledge.select(topic, s.branchId ?? null, s.now);
  if (!selected.ok) return derive(selected.reason, known);
  if (selected.entries.length === 0) return derive("NO_ENTRY", known);
  const entries: ModelEntry[] = [];
  for (const raw of selected.entries) {
    const r = filterKnowledgeEntry(raw.fields, raw.optional, filterConfig);
    if (!r.ok) return derive("KNOWLEDGE_ENTRY_REJECTED", known);
    const fields: Record<string, SafeText> = {};
    for (const [name, value] of Object.entries(r.fields) as [string, SafeText | null][]) if (value !== null) fields[name] = value;
    entries.push({ key: raw.key, fields });
  }
  const entriesCheck = finalCheck(entries.flatMap((e) => Object.values(e.fields)));
  if (!entriesCheck.ok) return { ...base, ...known, action: "silent", reason: "FINAL_CHECK", needsHuman: true, leakCodes: entriesCheck.codes };
  const sentKeys = entries.map((e) => e.key);

  // 7. Redactar, y las reglas sobre el texto.
  const drafted = await call(() => deps.model.draft({ messages, topic, entries }));
  if (!drafted.ok) return failed(drafted, known);
  usage.push(drafted.usage);
  const draft = drafted.value;

  // Una promoción la escribe el código: del modelo solo se toma qué entradas eligió.
  if (selected.writtenByCode) {
    const chosen = Array.isArray(draft?.citations) ? [...new Set(draft.citations)] : [];
    if (chosen.length === 0 || chosen.length > MAX_CODE_ENTRIES || chosen.some((key) => typeof key !== "string" || !sentKeys.includes(key))) {
      const failedRule: PostRule = chosen.length === 0 ? "NO_CITATION" : chosen.length > MAX_CODE_ENTRIES ? "TOO_LONG" : "UNKNOWN_CITATION";
      return derive("DRAFT_REJECTED", { ...known, verification: { failedRule, secondReading: "not_run" } });
    }
    const texts = chosen.map((key) => knowledge.approvedText(key, s.now));
    if (texts.some((t) => t === null)) return derive("NO_ENTRY", known);
    return { ...base, ...known, action, reason: "ANSWERED_BY_CODE", text: texts.join("\n\n"), usedKeys: chosen };
  }

  const rule = draft && typeof draft === "object" ? checkDraft(draft, sentKeys) : "EMPTY";
  if (rule !== null) return derive("DRAFT_REJECTED", { ...known, verification: { failedRule: rule, secondReading: "not_run" } });
  // El texto vuelve a entrar al modelo para la segunda lectura: pasa por el mismo filtro que un texto del conocimiento.
  const safeDraft = filterKnowledgeText(draft.text, filterConfig);
  if (!safeDraft.ok) return derive("DRAFT_REJECTED", { ...known, verification: { failedRule: "PERSONAL_DATA_SHAPE", secondReading: "not_run" } });
  const cited = entries.filter((e) => draft.citations.includes(e.key));

  // 8. Segunda lectura: solo el texto y las entradas citadas.
  const verified = await call(() => deps.model.verify({ text: safeDraft.text, entries: cited }));
  if (!verified.ok) return failed(verified, { ...known, verification: { failedRule: null, secondReading: "failed" } });
  usage.push(verified.usage);
  if (verified.value?.supported !== true) return derive("NOT_SUPPORTED", { ...known, verification: { failedRule: null, secondReading: "unsupported" } });

  // 9. Lo que el modo deja hacer.
  return {
    ...base, ...known, action, reason: "ANSWERED", text: draft.text, usedKeys: cited.map((e) => e.key),
    verification: { failedRule: null, secondReading: "supported" },
  };
}
