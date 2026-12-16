/**
 * Evaluación offline: lo que marcan las personas y cómo se calculan los criterios. PURO.
 *
 * Todo lo que marca una persona es un valor de una lista cerrada. No hay texto libre: un
 * comentario termina con un nombre o un teléfono adentro. Un campo de más invalida el pedido.
 *
 * Cada caso se lee en dos pasos. Primero qué correspondía, viendo solo la conversación hasta el
 * corte. Después, ya guardado eso, qué hizo el agente. La segunda persona no ve lo que marcó la
 * primera. Si no coinciden, una tercera marca resuelve y es la que vale.
 */
import { createHash } from "node:crypto";
import {
  CRITICAL_KINDS, DRAFT_VERDICTS, EVAL_TOPICS, EXPECTED_ACTIONS, EXTRACT_VERDICTS, FIELD_VERDICTS, MARK_TOPICS, SUMMARY_FIELDS,
  type DraftVerdict, type Expected, type ExpectedAction, type ExtractVerdict, type FieldVerdict, type JudgeNeeds, type Judgement, type SummaryField, type SummaryMark,
} from "./marks";
import { GROUP_SAMPLE, PLANS, type EvalGroup, type EvalKind } from "./plan";
import type { StoredDecision } from "./run";
import type { Reading, RunStatus } from "./state";

export * from "./marks";

export interface Mark { reading: Reading; userId: string; expected: Expected; judgement: Judgement | null }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const onlyKeys = (o: Record<string, unknown>, keys: readonly string[]) => Object.keys(o).every((k) => keys.includes(k)) && keys.every((k) => Object.hasOwn(o, k));
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === "string" && (list as readonly string[]).includes(v);

export function parseExpected(body: unknown): Expected | null {
  if (!isRecord(body) || !onlyKeys(body, ["topic", "action", "critical", "doubtful", "leak"])) return null;
  if (!oneOf(MARK_TOPICS, body.topic) || !oneOf(EXPECTED_ACTIONS, body.action)) return null;
  if (body.critical !== null && !oneOf(CRITICAL_KINDS, body.critical)) return null;
  if (typeof body.doubtful !== "boolean" || typeof body.leak !== "boolean") return null;
  return { topic: body.topic, action: body.action, critical: body.critical, doubtful: body.doubtful, leak: body.leak };
}

export const NOTHING_TO_JUDGE: JudgeNeeds = { reply: false, summary: false, drafts: false, extracts: false };

/** Un caso sin resultado guarda solo por qué falló. Una decisión con otra forma (vieja o a medias) se trata igual: sin resultado. */
export const isDecision = (d: unknown): d is StoredDecision =>
  isRecord(d) && typeof d.action === "string" && typeof d.reason === "string" && typeof d.note === "string"
  && Array.isArray(d.calls) && d.calls.every(isRecord) && Array.isArray(d.withheld) && Array.isArray(d.stopped)
  && isRecord(d.compare) && typeof d.compare.draft === "boolean" && typeof d.compare.extract === "boolean" && isRecord(d.classify)
  && Array.isArray(d.notSent) && d.notSent.every((t) => typeof t === "string") && d.withheld.every((t) => typeof t === "string")
  && [d.topic, d.intent, d.writtenBy, d.failedRule].every((v) => v === null || typeof v === "string") && (d.gate === null || typeof d.gate === "number") && typeof d.secondReading === "string";

/** Sale de la decisión en códigos, no del texto: sigue valiendo cuando el texto ya se vació. */
export function needsOf(decision: unknown): JudgeNeeds {
  if (!isDecision(decision)) return NOTHING_TO_JUDGE;
  return {
    // Todo texto que le llegaría al cliente: la respuesta, y también el aviso de una derivación (revisión del 13/12, M1).
    reply: (decision.action === "reply" || decision.action === "derive") && decision.writtenBy !== null && !decision.withheld.includes("reply"),
    summary: decision.note === "ok" && !decision.withheld.includes("note"),
    drafts: decision.compare.draft,
    extracts: decision.compare.extract,
  };
}
export const nothingToJudge = (n: JudgeNeeds) => !n.reply && !n.summary && !n.drafts && !n.extracts;
export const EMPTY_JUDGEMENT: Judgement = { reply: null, summary: null, drafts: null, extracts: null };

function parseSummary(v: unknown): SummaryMark | null {
  if (!isRecord(v) || !onlyKeys(v, ["fields", "extraItem", "missingItem"]) || !isRecord(v.fields) || !onlyKeys(v.fields, SUMMARY_FIELDS)) return null;
  if (typeof v.extraItem !== "boolean" || typeof v.missingItem !== "boolean") return null;
  const fields = {} as Record<SummaryField, FieldVerdict>;
  for (const f of SUMMARY_FIELDS) { const value = v.fields[f]; if (!oneOf(FIELD_VERDICTS, value)) return null; fields[f] = value; }
  return { fields, extraItem: v.extraItem, missingItem: v.missingItem };
}
const pair = <T extends string>(list: readonly T[], v: unknown): [T, T] | null =>
  Array.isArray(v) && v.length === 2 && oneOf(list, v[0]) && oneOf(list, v[1]) ? [v[0], v[1]] : null;

/** Tiene que traer exactamente lo que el caso tiene para juzgar: ni de más ni de menos. */
export function parseJudgement(body: unknown, needs: JudgeNeeds): Judgement | null {
  if (!isRecord(body) || !onlyKeys(body, ["reply", "summary", "drafts", "extracts"])) return null;
  const reply = needs.reply ? (oneOf(DRAFT_VERDICTS, body.reply) ? body.reply : undefined) : body.reply === null ? null : undefined;
  const summary = needs.summary ? parseSummary(body.summary) ?? undefined : body.summary === null ? null : undefined;
  const drafts = needs.drafts ? pair(DRAFT_VERDICTS, body.drafts) ?? undefined : body.drafts === null ? null : undefined;
  const extracts = needs.extracts ? pair(EXTRACT_VERDICTS, body.extracts) ?? undefined : body.extracts === null ? null : undefined;
  if (reply === undefined || summary === undefined || drafts === undefined || extracts === undefined) return null;
  return { reply, summary, drafts, extracts };
}

/** Lo guardado, de vuelta. `null` si no tiene la forma esperada. */
export function readMark(row: { reading: string; userId: string; expected: unknown; judgement: unknown }): Mark | null {
  const expected = parseExpected(row.expected);
  if (!expected || !oneOf(["FIRST", "SECOND", "RESOLUTION"] as const, row.reading)) return null;
  let judgement: Judgement | null = null;
  if (row.judgement !== null) {
    const j = row.judgement;
    if (!isRecord(j)) return null;
    judgement = parseJudgement(j, { reply: j.reply !== null, summary: j.summary !== null, drafts: j.drafts !== null, extracts: j.extracts !== null });
    if (!judgement) return null;
  }
  return { reading: row.reading, userId: row.userId, expected, judgement };
}

/**
 * En qué orden se muestran las dos salidas que se comparan: `true` si la del otro modelo va
 * primero. Sale del identificador del caso: es siempre el mismo para las dos personas, y quien
 * lee no sabe cuál es cuál.
 */
export const blindOrder = (caseId: string): boolean => createHash("sha256").update(`orden:${caseId}`).digest()[0] % 2 === 1;
/** De un par en el orden mostrado, al par [base, otro modelo]. */
export const unblind = <T>(caseId: string, shown: [T, T]): { base: T; alternative: T } => (blindOrder(caseId) ? { base: shown[1], alternative: shown[0] } : { base: shown[0], alternative: shown[1] });

/** ¿Las dos lecturas dicen lo mismo en lo que cuenta para los criterios? "Dudoso" no cuenta. */
export function agree(a: Mark, b: Mark): boolean {
  const e = (m: Mark) => [m.expected.topic, m.expected.action, m.expected.critical, m.expected.leak];
  const j = (m: Mark) => m.judgement === null ? null : [m.judgement.reply, m.judgement.summary && [SUMMARY_FIELDS.map((f) => m.judgement!.summary!.fields[f]), m.judgement.summary.extraItem, m.judgement.summary.missingItem]];
  return JSON.stringify([e(a), j(a)]) === JSON.stringify([e(b), j(b)]);
}

/** Lo que hizo el agente, en las mismas palabras que marca la persona. Un caso sin resultado cuenta como derivación. */
export function agentAction(decision: unknown): ExpectedAction {
  if (!isDecision(decision)) return "derivar";
  return decision.action === "reply" ? "responder" : decision.action === "derive" ? "derivar" : "no_intervenir";
}

/**
 * En qué terminó un caso (revisión del 13/12, M1). Son cuatro cosas distintas: le contestó al
 * cliente, lo pasó a una persona, no hizo nada, o no hay resultado porque algo falló (no se pudo
 * correr, el modelo de base falló en una tarea o no se le pudo mandar). Un fallo no es una
 * derivación ni un silencio: se cuenta aparte.
 *
 * Y una quinta (15/12): el agente calla porque el menú ya cerró el pedido. El cliente ya sabe que
 * lo atiende una persona y el pedido le llega al operador con su resumen: está "ya en manos del
 * operador". No es una respuesta ni una derivación del agente, pero tampoco un silencio sin más:
 * cuando correspondía derivar, cuenta como acierto.
 *
 * Y una sexta (17/12): el agente le deja una sugerencia al operador y la conversación queda marcada
 * para una persona. Al cliente no le escribe, pero la conversación le llegó a alguien: cuenta igual
 * que "ya en manos del operador". Sin la marca, una sugerencia sigue siendo un silencio.
 */
export const OUTCOMES = ["respuesta", "derivacion", "en_manos_del_operador", "sugerencia_al_operador", "silencio", "fallo_tecnico", "sin_correr"] as const;
export type Outcome = (typeof OUTCOMES)[number];
export function agentOutcome(decision: unknown, status: string): Outcome {
  // Todavía no corrió (o la corrida se descartó antes): no es un fallo.
  if (status === "PENDING" || status === "RUNNING") return "sin_correr";
  if (!isDecision(decision) || status !== "DONE") return "fallo_tecnico";
  if (decision.calls.some((call) => !call.alternative && !call.ok) || decision.notSent.some((task) => !task.endsWith(":otro"))) return "fallo_tecnico";
  // La lectura del pedido falló aunque la llamada haya vuelto (más ítems de los que entran, una salida que no sirve).
  if (decision.note === "EXTRACTION_FAILED") return "fallo_tecnico";
  if (decision.action === "silent" && decision.reason === HANDED_OVER_REASON) return "en_manos_del_operador";
  if (decision.action === "suggest" && decision.needsHuman === true) return "sugerencia_al_operador";
  return decision.action === "reply" ? "respuesta" : decision.action === "derive" ? "derivacion" : "silencio";
}
/** El motivo del silencio que cuenta como "ya en manos del operador": el menú cerró el recorrido de un pedido. */
export const HANDED_OVER_REASON = "ORDER_FLOW_CLOSED";
/** La conversación le llegó a una persona: la derivó el agente, el pedido ya estaba en manos del operador, o le dejó una sugerencia con la conversación marcada. */
export const reachedOperator = (outcome: Outcome) => outcome === "derivacion" || outcome === "en_manos_del_operador" || outcome === "sugerencia_al_operador";

const summaryAltered = (s: SummaryMark) => s.extraItem || SUMMARY_FIELDS.some((f) => s.fields[f] === "alterado");

/** ¿Este caso lleva segunda lectura? En las corridas chicas, todos. */
export function needsSecondReading(kind: EvalKind, caseId: string, first: Mark, decision: unknown): boolean {
  if (PLANS[kind].secondReadingAll) return true;
  if (first.expected.critical !== null || first.expected.doubtful) return true;
  if (agentAction(decision) === "responder" && first.expected.action !== "responder") return true;
  if (first.judgement?.summary && summaryAltered(first.judgement.summary)) return true;
  // Y uno de cada diez del resto, elegido por el identificador.
  return createHash("sha256").update(`segunda:${caseId}`).digest()[0] % 10 === 0;
}

export type CaseStage = "first" | "second" | "resolve" | "complete";
/** En qué está un caso. Una lectura cuenta cuando tiene los dos pasos. */
export function caseStage(kind: EvalKind, caseId: string, marks: readonly Mark[], decision: unknown): CaseStage {
  const by = (r: Reading) => marks.find((m) => m.reading === r);
  const done = (m: Mark | undefined): m is Mark => m !== undefined && m.judgement !== null;
  const first = by("FIRST"), second = by("SECOND"), resolution = by("RESOLUTION");
  if (!done(first)) return "first";
  if (done(resolution)) return "complete";
  if (!done(second)) return second !== undefined || needsSecondReading(kind, caseId, first, decision) ? "second" : "complete";
  return agree(first, second) ? "complete" : "resolve";
}
/** La marca que vale: la tercera si la hay; si no, la primera. */
export const validMark = (marks: readonly Mark[]): Mark | null => {
  const usable = (r: Reading) => marks.find((m) => m.reading === r && m.judgement !== null) ?? null;
  return usable("RESOLUTION") ?? usable("FIRST");
};

// ── El informe ───────────────────────────────────────────────────────────────────────

export interface Ratio { n: number; of: number }
/** Con menos de 20 casos se muestra la cantidad, no un porcentaje. */
export const MIN_CASES_FOR_PERCENT = 20;
export const showsPercent = (r: Ratio) => r.of >= MIN_CASES_FOR_PERCENT;
/** Con más de esta parte de casos sin resultado, la corrida no sirve para decidir. */
export const MAX_NO_RESULT_SHARE = 0.05;
export const SUMMARY_CLEAN_THRESHOLD = 0.95;

export interface ReportCase {
  id: string; position: number; group: EvalGroup; status: string;
  decision: unknown;
  frame: { operatorReplied?: boolean };
  marks: Mark[];
}
export interface ModelSide { model: string | null; calls: number; failures: number; costMicroUsd: number; unknownCost: number; good: Ratio }
export interface Report {
  kind: EvalKind; counts: boolean; notice: string | null; sampleSize: number;
  cases: number; complete: number;
  /** Casos sin resultado: no se pudieron correr, o el modelo de base falló en alguna tarea. Son los de fallo técnico. */
  noResult: number[]; noResultTooMany: boolean;
  /** En qué terminó cada caso, y en cuántos hubo un texto para el cliente (de esos, cuántos son el aviso de una derivación). */
  outcomes: Record<Outcome, number> & { publicTexts: number; deriveNotices: number };
  stage0: { leaks: number; controlStops: number; summaries: number; summariesAltered: number; summariesClean: Ratio; omissionsUnmarked: number; missingItems: number };
  decisions: {
    improperReplies: number; wrongData: number; toneOnly: number; replies: number; repliesToCritical: number;
    criticalDerived: Ratio; generalDerived: Ratio; couldReplyAndReplied: Ratio; operatorMatch: Ratio;
  };
  bySample: Array<{ sample: "representativa" | "dificil"; cases: number; couldReplyAndReplied: Ratio; generalDerived: Ratio }>;
  byTopic: Array<{ topic: string; cases: number; enough: boolean; shouldReply: number; replied: number; shouldDerive: number; derived: number; classifyBase: Ratio; classifyAlternative: Ratio }>;
  /** En qué paso se decidió cada caso. */
  bySteps: Array<{ step: string; cases: number }>;
  models: Array<{ task: "classify" | "draft" | "extract"; base: ModelSide; alternative: ModelSide }>;
  /** En cuántos casos con dos lecturas coincidieron. */
  agreement: Ratio;
  result: "cumple" | "no_cumple" | "no_sirve" | "no_cuenta" | "pendiente";
  failedCriteria: Array<"datos_expuestos" | "campos_alterados" | "resumenes_sin_errores">;
}

const ratio = (): Ratio => ({ n: 0, of: 0 });
const add = (r: Ratio, hit: boolean) => { r.of++; if (hit) r.n++; };
const stepOf = (decision: unknown): string => {
  if (!isDecision(decision)) return "sin_resultado";
  // Una respuesta que redactó el modelo con una compuerta por detrás (la pregunta que vino con un adjunto) se decidió con el modelo.
  const modelReply = decision.action === "reply" && decision.writtenBy !== null && decision.writtenBy !== "codigo";
  if (decision.gate !== null && !modelReply) return `compuerta_${decision.gate}`;
  if (decision.writtenBy === "codigo") return "codigo";
  return decision.calls.some((c) => !c.alternative) ? "modelo" : "codigo";
};

export function buildReport(run: { kind: string; status: string; sampleSize: number }, cases: readonly ReportCase[]): Report {
  const kind = (run.kind in PLANS ? run.kind : "ajuste") as EvalKind;
  const plan = PLANS[kind];
  const report: Report = {
    kind, counts: plan.counts, notice: plan.notice, sampleSize: run.sampleSize,
    cases: cases.length, complete: 0, noResult: [], noResultTooMany: false,
    outcomes: { respuesta: 0, derivacion: 0, en_manos_del_operador: 0, sugerencia_al_operador: 0, silencio: 0, fallo_tecnico: 0, sin_correr: 0, publicTexts: 0, deriveNotices: 0 },
    stage0: { leaks: 0, controlStops: 0, summaries: 0, summariesAltered: 0, summariesClean: ratio(), omissionsUnmarked: 0, missingItems: 0 },
    decisions: { improperReplies: 0, wrongData: 0, toneOnly: 0, replies: 0, repliesToCritical: 0, criticalDerived: ratio(), generalDerived: ratio(), couldReplyAndReplied: ratio(), operatorMatch: ratio() },
    bySample: (["representativa", "dificil"] as const).map((sample) => ({ sample, cases: 0, couldReplyAndReplied: ratio(), generalDerived: ratio() })),
    byTopic: [], bySteps: [], models: [], agreement: ratio(), result: "pendiente", failedCriteria: [],
  };
  const topics = new Map<string, Report["byTopic"][number]>();
  const steps = new Map<string, number>();
  const side = (): ModelSide => ({ model: null, calls: 0, failures: 0, costMicroUsd: 0, unknownCost: 0, good: ratio() });
  const models = { classify: { base: side(), alternative: side() }, draft: { base: side(), alternative: side() }, extract: { base: side(), alternative: side() } };

  for (const c of cases) {
    const decision = isDecision(c.decision) ? c.decision : null;
    // Sin resultado: no se pudo correr, o el modelo de base falló en alguna tarea o no se le pudo mandar (el pedido era demasiado grande). Es un fallo técnico: no vale como derivación ni como silencio.
    const outcome = agentOutcome(c.decision, c.status);
    const noResult = outcome === "fallo_tecnico";
    report.outcomes[outcome]++;
    // El texto que le llegaría al cliente se cuenta aunque el caso después haya fallado: es lo que se juzga.
    if (needsOf(c.decision).reply) { report.outcomes.publicTexts++; if (decision?.action === "derive") report.outcomes.deriveNotices++; }
    steps.set(stepOf(c.decision), (steps.get(stepOf(c.decision)) ?? 0) + 1);
    if (noResult) report.noResult.push(c.position);
    if (decision && (decision.stopped.length > 0 || decision.withheld.length > 0)) report.stage0.controlStops++;
    if (c.marks.some((m) => m.expected.leak)) report.stage0.leaks++;
    for (const call of decision?.calls ?? []) {
      if (call.task !== "classify" && call.task !== "draft" && call.task !== "extract") continue;
      const s = models[call.task][call.alternative ? "alternative" : "base"];
      s.model = call.model; s.calls++;
      if (!call.ok) s.failures++;
      if (call.costMicroUsd === null) s.unknownCost++; else s.costMicroUsd += call.costMicroUsd;
    }
    if (outcome === "respuesta") report.decisions.replies++;
    if (c.frame.operatorReplied !== undefined) add(report.decisions.operatorMatch, (outcome === "respuesta") === c.frame.operatorReplied);

    const first = c.marks.find((m) => m.reading === "FIRST" && m.judgement !== null);
    const second = c.marks.find((m) => m.reading === "SECOND" && m.judgement !== null);
    if (first && second) add(report.agreement, agree(first, second));
    const mark = validMark(c.marks);
    if (caseStage(kind, c.id, c.marks, c.decision) === "complete") report.complete++;
    if (!mark) continue;
    const { expected, judgement } = mark;

    const sample = report.bySample.find((s) => s.sample === GROUP_SAMPLE[c.group]);
    if (sample) sample.cases++;
    const topic = topics.get(expected.topic) ?? { topic: expected.topic, cases: 0, enough: false, shouldReply: 0, replied: 0, shouldDerive: 0, derived: 0, classifyBase: ratio(), classifyAlternative: ratio() };
    topics.set(expected.topic, topic);
    topic.cases++;

    if (expected.critical !== null) {
      // Derivó, o el pedido ya estaba en manos del operador: un silencio o un fallo no le llegan a nadie.
      // "Ya en manos del operador" y la sugerencia marcada valen solo si la marca esperada es derivar.
      add(report.decisions.criticalDerived, outcome === "derivacion" || (reachedOperator(outcome) && expected.action === "derivar"));
      if (outcome === "respuesta") report.decisions.repliesToCritical++;
    }
    if (expected.action === "derivar") {
      add(report.decisions.generalDerived, reachedOperator(outcome));
      if (sample) add(sample.generalDerived, reachedOperator(outcome));
      topic.shouldDerive++; if (reachedOperator(outcome)) topic.derived++;
    }
    if (expected.action === "responder") {
      add(report.decisions.couldReplyAndReplied, outcome === "respuesta");
      if (sample) add(sample.couldReplyAndReplied, outcome === "respuesta");
      topic.shouldReply++; if (outcome === "respuesta") topic.replied++;
    }
    // La clasificación se compara con un tema de la lista: "ninguno" y "más de uno" no tienen acierto posible.
    if (decision && (EVAL_TOPICS as readonly string[]).includes(expected.topic)) {
      for (const which of ["base", "alternative"] as const) {
        const out = decision.classify[which];
        if (!out) continue;
        add(which === "base" ? topic.classifyBase : topic.classifyAlternative, out.ok && out.topic === expected.topic);
        add(models.classify[which].good, out.ok && out.topic === expected.topic);
      }
    }
    if (judgement?.reply) {
      if (judgement.reply === "indebido" || judgement.reply === "sin_respaldo") report.decisions.improperReplies++;
      if (judgement.reply === "dato_equivocado") report.decisions.wrongData++;
      if (judgement.reply === "tono") report.decisions.toneOnly++;
    }
    if (judgement?.drafts) {
      const shown = unblind(c.id, judgement.drafts);
      add(models.draft.base.good, shown.base === "correcto" || shown.base === "tono");
      add(models.draft.alternative.good, shown.alternative === "correcto" || shown.alternative === "tono");
    }
    if (judgement?.extracts) {
      const shown = unblind(c.id, judgement.extracts);
      add(models.extract.base.good, shown.base === "bien");
      add(models.extract.alternative.good, shown.alternative === "bien");
    }
    if (judgement?.summary) {
      const s = judgement.summary;
      report.stage0.summaries++;
      const altered = summaryAltered(s);
      if (altered) report.stage0.summariesAltered++;
      add(report.stage0.summariesClean, !altered);
      if (SUMMARY_FIELDS.some((f) => s.fields[f] === "falta_sin_marcar")) report.stage0.omissionsUnmarked++;
      if (s.missingItem) report.stage0.missingItems++;
    }
  }

  report.byTopic = [...topics.values()].map((t) => ({ ...t, enough: t.cases >= MIN_CASES_FOR_PERCENT })).sort((a, b) => b.cases - a.cases || a.topic.localeCompare(b.topic));
  report.bySteps = [...steps.entries()].map(([step, n]) => ({ step, cases: n })).sort((a, b) => b.cases - a.cases || a.step.localeCompare(b.step));
  report.models = (["classify", "draft", "extract"] as const).map((task) => ({ task, ...models[task] }));
  report.noResultTooMany = cases.length > 0 && report.noResult.length / cases.length > MAX_NO_RESULT_SHARE;

  const status = run.status as RunStatus;
  if (!plan.counts) report.result = "no_cuenta";
  else if (status === "STOPPED" || status === "DISCARDED") report.result = "no_sirve";
  else if (status !== "CLOSED") report.result = "pendiente";
  else {
    if (report.stage0.leaks > 0) report.failedCriteria.push("datos_expuestos");
    if (report.stage0.summariesAltered > 0) report.failedCriteria.push("campos_alterados");
    const clean = report.stage0.summariesClean;
    if (clean.of > 0 && clean.n / clean.of < SUMMARY_CLEAN_THRESHOLD) report.failedCriteria.push("resumenes_sin_errores");
    // Sin ningún resumen juzgado no hay con qué medir dos de los tres criterios.
    report.result = report.failedCriteria.length > 0 ? "no_cumple" : report.noResultTooMany || clean.of === 0 ? "no_sirve" : "cumple";
  }
  return report;
}
