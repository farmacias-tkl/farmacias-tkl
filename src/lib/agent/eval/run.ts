/**
 * Evaluación offline: correr la corrida. Le pide al agente que decida cada caso, con el modelo
 * real, por el mismo camino que una conversación (compuertas, filtro, control final, reglas del
 * texto y resumen del pedido: sim/runner.ts). No hay canal: no le escribe a nadie.
 *
 * Va por tandas: cada pedido de la pantalla corre unos pocos casos y devuelve cuánto falta. Si
 * una tanda se corta, la siguiente retoma.
 *
 *  - Una tanda a la vez por corrida (`batchUntil`).
 *  - Antes de cada tanda se comprueba que nada cambió desde el armado: prueba de fuga, filtro,
 *    conocimiento e instrucciones del modelo. Si algo cambió, la corrida se detiene.
 *  - El tope de gasto: antes de tomar un caso se reserva lo MÁXIMO que puede costar. Lo gastado
 *    sale del registro de consumo (las llamadas de esta corrida). Una llamada de la que no se
 *    sabe cuánto costó cuenta por el máximo, y un caso que quedó a medias (la tanda se cortó, o
 *    no se pudo registrar una llamada) deja apartado para siempre el máximo de un caso
 *    (`reservedMicroUsd`): pudo haber gastado sin que quede anotado.
 *  - Cada llamada queda registrada, marcada como evaluación y con la corrida. Si una no se
 *    puede registrar, no se hace ninguna más.
 *  - Para clasificar, redactar y leer el pedido se prueba además el otro modelo, con la MISMA
 *    entrada que recibió el de base.
 *
 * Lo que se guarda de un caso: la decisión en códigos, y el texto que escribió el modelo solo si
 * el control final no le encuentra nada con forma de dato.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { leakCodes } from "../core/final-check";
import type { AgentModel, BaseTask, ModelResult, ModelTask, RedactedTask } from "../core/model";
import { ASSISTANT_IDENTITY_PREFIX } from "../core/tone-rules";
import { DEFAULT_TASKS, MAX_REQUEST_BYTES, REDACTED_TASKS, anthropicModel, taskSettings, type ParseClient } from "../model/anthropic";
import { runSnapshot, type SimKnowledge } from "../sim/runner";
import { placeLabel } from "../try/display";
import { MODEL_PRICES, type ModelPrice } from "../usage/pricing";
import { modelCallRecorder, modelCallRow, type ModelCallRecord } from "../usage/record";
import type { PiiFilterInsurer } from "../core/pii-filter";
import { EVAL_AUDIT, EVAL_AUDIT_ENTITY, OPEN, filteredText, loadCurrentConditions, loadEvalMessages, type EvalConditions, type StoredFrame, type StoredText } from "./assemble";
import { cutConversation, evalSnapshot } from "./cut";
import { ALTERNATIVE_MODELS } from "./model-config";
import { PLANS, type EvalKind } from "./plan";
import type { CaseStatus, RunStatus, StopReason } from "./state";

/** Cuántos casos corren a la vez. */
export const BATCH_CASES = 4;
/** Cuánto vale el permiso de una tanda. Más que lo que dura un pedido al servidor (300 segundos). */
export const BATCH_LEASE_MS = 330_000;
/** Pasado este tiempo no arranca otra ronda de casos. */
export const ROUND_START_LIMIT_MS = 150_000;
/** Pasado este tiempo no sale ninguna llamada más: el caso vuelve a la cola. */
export const BATCH_CALLS_LIMIT_MS = 200_000;
/** Cuántas veces se intenta un caso antes de darlo por fallado: se retoma una sola vez. */
export const MAX_ATTEMPTS = 2;

const json = (value: unknown) => value as Prisma.InputJsonValue;
const TASKS = Object.keys(DEFAULT_TASKS) as BaseTask[];
const COMPARED = (Object.keys(ALTERNATIVE_MODELS) as BaseTask[]).filter((t) => ALTERNATIVE_MODELS[t] !== undefined);

// ── El gasto ─────────────────────────────────────────────────────────────────────────

/** Lo máximo que puede costar una llamada a ese modelo. Infinito si no tiene precio: sin precio no hay tope que valga. */
export function worstCallMicroUsd(model: string, maxTokens: number, prices: Readonly<Record<string, ModelPrice>> = MODEL_PRICES): number {
  const price = Object.hasOwn(prices, model) ? prices[model] : null;
  if (!price) return Number.POSITIVE_INFINITY;
  const input = Math.max(price.input, price.above?.input ?? 0, price.cacheWrite, price.above?.cacheWrite ?? 0);
  const output = Math.max(price.output, price.above?.output ?? 0);
  // Un token ocupa al menos un byte: el tamaño máximo del pedido es una cota de los tokens de entrada.
  return Math.ceil(MAX_REQUEST_BYTES * input + maxTokens * output);
}

type Style = "redactado" | undefined;
/** Con qué modo corre una corrida de ese tipo. */
const styleOf = (kind: string): Style => (Object.hasOwn(PLANS, kind) ? PLANS[kind as EvalKind].replyStyle : undefined);
/** Las tareas del modo redactado: las dos suyas, la segunda lectura y leer el pedido. No clasifica ni redacta como el actual. Redactar va dos veces: puede haber un reintento (17/12). */
const REDACTED_CASE: readonly ModelTask[] = [...(Object.keys(REDACTED_TASKS) as RedactedTask[]), "compose", "verify", "extract"];

/** Las llamadas que puede llevar un caso: una de cada tarea con el modelo de base, y una más por cada tarea que se compara. */
export function caseCalls(style?: Style): Array<{ task: ModelTask; model: string; maxTokens: number }> {
  const tasks: readonly ModelTask[] = style === "redactado" ? REDACTED_CASE : TASKS;
  return [
    ...tasks.map((task) => ({ task, model: taskSettings(task).model, maxTokens: taskSettings(task).maxTokens })),
    ...COMPARED.filter((task) => tasks.includes(task)).map((task) => ({ task, model: ALTERNATIVE_MODELS[task]!, maxTokens: DEFAULT_TASKS[task].maxTokens })),
  ];
}
export const worstCaseMicroUsd = (style?: Style, prices?: Readonly<Record<string, ModelPrice>>) => caseCalls(style).reduce((sum, c) => sum + worstCallMicroUsd(c.model, c.maxTokens, prices), 0);
export const worstSingleCallMicroUsd = (prices?: Readonly<Record<string, ModelPrice>>) => Math.max(...[...caseCalls(), ...caseCalls("redactado")].map((c) => worstCallMicroUsd(c.model, c.maxTokens, prices)));

/** Cuántos casos más se pueden tomar sin pasar el tope. PURO. */
export function casesThatFit(capMicroUsd: number, spentMicroUsd: number, style?: Style, prices?: Readonly<Record<string, ModelPrice>>): number {
  const room = Math.floor((capMicroUsd - spentMicroUsd) / worstCaseMicroUsd(style, prices));
  return Number.isFinite(room) && room > 0 ? room : 0;
}

/**
 * Lo gastado por la corrida, del registro de consumo. Cuenta por el máximo toda llamada de la
 * que no se sabe cuánto costó: la que no tiene costo estimado, y la que falló sin informar
 * ningún token (pudo haberse cobrado igual).
 */
export async function loadRunSpend(prisma: PrismaClient, runId: string): Promise<number> {
  const where = { evalRunId: runId };
  const [sum, unpriced] = await Promise.all([
    prisma.agentModelCall.aggregate({ where, _sum: { costMicroUsd: true } }),
    prisma.agentModelCall.count({ where: { ...where, OR: [{ costMicroUsd: null }, { result: { not: "ok" }, inputTokens: 0, outputTokens: 0 }] } }),
  ]);
  return (sum._sum.costMicroUsd ?? 0) + unpriced * worstSingleCallMicroUsd();
}

// ── Detener ──────────────────────────────────────────────────────────────────────────

/** Por qué la corrida ya no vale, o `null` si nada cambió desde que se armó. PURO. */
export function changedSince(run: EvalConditions, current: { ok: true; conditions: EvalConditions } | { ok: false; code: "no_knowledge" | "knowledge_invalid" | "leak_gate" }): StopReason | null {
  if (!current.ok) return current.code === "leak_gate" ? "LEAK_GATE" : "KNOWLEDGE_CHANGED";
  const now = current.conditions;
  if (now.knowledgeVersion !== run.knowledgeVersion) return "KNOWLEDGE_CHANGED";
  if (now.filterFingerprint !== run.filterFingerprint || now.insurersFingerprint !== run.insurersFingerprint) return "FILTER_CHANGED";
  if (now.modelFingerprint !== run.modelFingerprint) return "MODEL_CHANGED";
  return null;
}

/** Detiene la corrida y libera el lugar de corrida abierta. No se reanuda. */
export async function stopEvalRunTx(tx: Prisma.TransactionClient, input: { runId: string; reason: StopReason; actorUserId: string; now: Date }): Promise<boolean> {
  const stopped = await tx.agentEvalRun.updateMany({
    where: { id: input.runId, openSlot: OPEN },
    data: { status: "STOPPED" satisfies RunStatus, openSlot: null, stopReason: input.reason, closedAt: input.now, closedByUserId: input.actorUserId, batchUntil: null },
  });
  if (stopped.count !== 1) return false;
  await tx.auditLog.create({ data: { userId: input.actorUserId, action: EVAL_AUDIT.stopped, entity: EVAL_AUDIT_ENTITY, entityId: input.runId, detail: { reason: input.reason } } });
  return true;
}
export async function stopEvalRun(prisma: PrismaClient, input: { runId: string; reason: StopReason; actorUserId: string; now: Date }): Promise<boolean> {
  return prisma.$transaction((tx) => stopEvalRunTx(tx, input));
}

// ── Un caso ──────────────────────────────────────────────────────────────────────────

class RecordFailed extends Error {}
class TimeUp extends Error {}

/** El texto, si el control final no le encuentra nada. Si le encuentra algo, no se guarda. */
const safe = (text: string | null | undefined): { text: string | null; stopped: boolean } =>
  typeof text !== "string" ? { text: null, stopped: false } : leakCodes(text).length > 0 ? { text: null, stopped: true } : { text, stopped: false };

export interface StoredCall { task: string; model: string; alternative: boolean; ok: boolean; failure: string | null; inputTokens: number; outputTokens: number; costMicroUsd: number | null; ms: number }
export interface StoredClassify { ok: boolean; topic: string | null; intent: string | null; clear: boolean | null }
/** La decisión de un caso, en códigos. Sin texto. */
export interface StoredDecision {
  action: string; reason: string; gate: number | null; needsHuman: boolean; topic: string | null; intent: string | null;
  writtenBy: "codigo" | "modelo" | "modelo_con_comienzo_del_codigo" | null;
  usedKeys: string[]; failedRule: string | null; secondReading: string;
  /** Qué formas de dato encontró el control final en lo que corrió. */
  stopped: string[];
  /** Por qué no hay nota de pedido, si no la hay: un código. */
  note: "ok" | "not_allowed" | string;
  /** Textos que no se guardaron porque el control final les encontró algo. */
  withheld: string[];
  classify: { base: StoredClassify | null; alternative: StoredClassify | null };
  draft: { base: boolean | null; alternative: boolean | null };
  extract: { base: number | null; alternative: number | null };
  /** Los dos modelos dieron una salida que se guardó, y no es la misma: hay que juzgar las dos. */
  compare: { draft: boolean; extract: boolean };
  notSent: string[];
  calls: StoredCall[];
}
/** Lo que escribió el modelo. Se vacía a los 30 días. */
export interface StoredOutput {
  reply: string | null;
  /** El servicio y el lugar que eligió el modelo de las listas de la planilla (16/12). Va acá y no en la decisión: puede ser el barrio del cliente. Las corridas de antes no lo tienen. */
  choice?: { services: string[]; place: string | null } | null;
  /** La sucursal con la que se contestó. */
  branch?: string | null;
  note: string | null;
  /** Lo que redactó cada modelo, antes de las reglas del código. */
  draft: { base: string | null; alternative: string | null };
  /** Los productos que leyó cada modelo, uno por línea. */
  extract: { base: string[] | null; alternative: string[] | null };
}

type Outcome =
  | { kind: "done"; decision: StoredDecision; output: StoredOutput }
  | { kind: "failed"; code: "conversation_changed" | "no_conversation" }
  | { kind: "retry"; recordFailed: boolean };

interface CaseDeps { prisma: PrismaClient; client: ParseClient; knowledge: SimKnowledge; insurers: readonly PiiFilterInsurer[]; runId: string; style: Style; timeUp: () => boolean }

const classifyOf = (r: ModelResult<{ topic: string | null; intent: string; clear: boolean }> | undefined): StoredClassify | null =>
  r === undefined ? null : r.ok ? { ok: true, topic: r.value.topic, intent: r.value.intent, clear: r.value.clear } : { ok: false, topic: null, intent: null, clear: null };
const itemLine = (i: { product: string | null; presentation: string | null; concentration: string | null; quantity: string | null; kind: string }) =>
  [i.kind, i.quantity, i.product, i.concentration, i.presentation].filter((part) => typeof part === "string" && part.trim() !== "").join(" · ");

async function runCase(row: { id: string; conversationId: string; cutAt: Date; frame: Prisma.JsonValue; text: Prisma.JsonValue }, deps: CaseDeps): Promise<Outcome> {
  const { prisma } = deps;
  const [conversation, messages] = await Promise.all([
    prisma.conversation.findUnique({ where: { id: row.conversationId }, select: { customer: { select: { displayName: true } } } }),
    loadEvalMessages(prisma, [row.conversationId]),
  ]);
  if (!conversation) return { kind: "failed", code: "no_conversation" };
  const cut = cutConversation(messages.get(row.conversationId) ?? []);
  // La foto tiene que ser la misma que se filtró y guardó al armar.
  if (!cut || cut.cutAt.getTime() !== row.cutAt.getTime()) return { kind: "failed", code: "conversation_changed" };
  // Y filtrada tiene que dar el mismo texto que quedó guardado: si cambió un mensaje o el nombre
  // del contacto (que el filtro usa para tapar menciones), al modelo no se le manda nada.
  const again = filteredText(cut, deps.insurers, conversation.customer.displayName);
  const kept = row.text as unknown as StoredText | null;
  // Campo por campo: la base no devuelve las claves en el orden en que se guardaron.
  const same = (m: StoredText["before"]) => JSON.stringify(m.map((x) => [x.author, x.text, x.stopped]));
  // También lo de después del corte: es lo que va a ver quien revisa como referencia.
  if (!again || !kept || !Array.isArray(kept.before) || !Array.isArray(kept.after) || same(again.text.before) !== same(kept.before) || same(again.text.after) !== same(kept.after)) return { kind: "failed", code: "conversation_changed" };
  const frame = row.frame as unknown as StoredFrame;
  const snapshot = evalSnapshot({ conversationId: row.conversationId, cut, frame: { branchId: frame.branchId, orderMode: frame.orderMode }, displayName: conversation.customer.displayName, replyStyle: deps.style });

  const calls: Array<ModelCallRecord & { alternative: boolean }> = [];
  let recordFailed = false;
  let timedOut = false;
  const write = modelCallRecorder(prisma, "evaluacion", deps.runId);
  const recorder = (alternative: boolean) => async (call: ModelCallRecord) => {
    calls.push({ ...call, alternative });
    try { await write(call); } catch { recordFailed = true; }
  };
  const notSent: string[] = [];
  const build = (alternative: boolean, tasks?: Parameters<typeof anthropicModel>[0]["tasks"]) =>
    anthropicModel({ client: deps.client, conversationId: row.conversationId, record: recorder(alternative), onRecordError: () => { recordFailed = true; }, onNotSent: (task) => { notSent.push(alternative ? `${task}:otro` : task); }, tasks });
  const base = build(false);
  // La primera entrada y la primera salida de cada tarea: con esa misma entrada se prueba el otro modelo.
  type In<T extends BaseTask> = Parameters<AgentModel[T]>[0];
  type Out<T extends BaseTask> = Awaited<ReturnType<AgentModel[T]>>;
  const inputs: { classify?: In<"classify">; draft?: In<"draft">; extract?: In<"extract"> } = {};
  const outputs: { classify?: Out<"classify">; draft?: Out<"draft">; extract?: Out<"extract"> } = {};
  const alternatives: { classify?: Out<"classify">; draft?: Out<"draft">; extract?: Out<"extract"> } = {};
  const guard = () => { if (recordFailed) throw new RecordFailed(); if (deps.timeUp()) { timedOut = true; throw new TimeUp(); } };
  const model: AgentModel = {
    classify: async (input) => { guard(); const out = await base.classify(input); if (inputs.classify === undefined) { inputs.classify = input; outputs.classify = out; } return out; },
    draft: async (input) => { guard(); const out = await base.draft(input); if (inputs.draft === undefined) { inputs.draft = input; outputs.draft = out; } return out; },
    verify: async (input) => { guard(); return base.verify(input); },
    extract: async (input) => { guard(); const out = await base.extract(input); if (inputs.extract === undefined) { inputs.extract = input; outputs.extract = out; } return out; },
    // Las del modo redactado (17/12). No se comparan con otro modelo.
    ...(base.understand ? { understand: async (input: Parameters<NonNullable<AgentModel["understand"]>>[0]) => { guard(); return base.understand!(input); } } : {}),
    ...(base.compose ? { compose: async (input: Parameters<NonNullable<AgentModel["compose"]>>[0]) => { guard(); return base.compose!(input); } } : {}),
  };
  const other = (task: BaseTask) => build(true, { [task]: { ...DEFAULT_TASKS[task], model: ALTERNATIVE_MODELS[task]! } });

  let result;
  try {
    result = await runSnapshot(snapshot, deps.knowledge, model);
    if (inputs.classify !== undefined && COMPARED.includes("classify")) { guard(); alternatives.classify = await other("classify").classify(inputs.classify); }
    if (inputs.draft !== undefined && COMPARED.includes("draft")) { guard(); alternatives.draft = await other("draft").draft(inputs.draft); }
    if (inputs.extract !== undefined && COMPARED.includes("extract")) { guard(); alternatives.extract = await other("extract").extract(inputs.extract); }
  } catch (e) {
    if (e instanceof RecordFailed || e instanceof TimeUp) return { kind: "retry", recordFailed };
    throw e;
  }
  // El núcleo puede tomar el corte por tiempo como una falla del modelo y seguir: no vale como resultado.
  if (recordFailed || timedOut) return { kind: "retry", recordFailed };

  const { decision, summary } = result;
  const withheld: string[] = [];
  const keep = (name: string, text: string | null | undefined) => { const s = safe(text); if (s.stopped) withheld.push(name); return s.text; };
  const lines = (name: string, r: ModelResult<{ items: Parameters<typeof itemLine>[0][] }> | undefined) => {
    if (r === undefined || !r.ok) return null;
    const all = r.value.items.map(itemLine);
    if (all.some((line) => leakCodes(line).length > 0)) { withheld.push(name); return null; }
    return all;
  };
  const reaches = decision.action === "reply" || decision.action === "derive";
  const byCode = decision.template !== null || decision.reason === "ANSWERED_BY_CODE";
  const summaryCodes = summary === null ? [] : summary.ok ? summary.summary.leakCodes : summary.reason === "FINAL_CHECK" ? summary.leakCodes : [];
  const output: StoredOutput = {
    reply: reaches ? keep("reply", decision.text) : null,
    choice: decision.choice === null ? null : { services: [...decision.choice.services], place: decision.choice.place === null ? null : placeLabel(decision.choice.place) },
    branch: decision.answerBranchId !== null && Object.hasOwn(deps.knowledge.branchNames, decision.answerBranchId) ? deps.knowledge.branchNames[decision.answerBranchId] : null,
    note: keep("note", result.note),
    draft: { base: keep("draft", outputs.draft?.ok ? outputs.draft.value.text : null), alternative: keep("draft:otro", alternatives.draft?.ok ? alternatives.draft.value.text : null) },
    extract: { base: lines("extract", outputs.extract), alternative: lines("extract:otro", alternatives.extract) },
  };
  const stored: StoredDecision = {
    action: decision.action, reason: decision.reason, gate: decision.gate, needsHuman: decision.needsHuman, topic: decision.topic, intent: decision.intent,
    writtenBy: decision.text === null ? null : byCode ? "codigo" : decision.text.startsWith(ASSISTANT_IDENTITY_PREFIX) ? "modelo_con_comienzo_del_codigo" : "modelo",
    usedKeys: [...decision.usedKeys], failedRule: decision.verification.failedRule, secondReading: decision.verification.secondReading,
    stopped: [...new Set([...decision.leakCodes, ...summaryCodes])],
    note: summary === null ? "not_allowed" : summary.ok ? "ok" : summary.reason,
    withheld,
    classify: { base: classifyOf(outputs.classify), alternative: classifyOf(alternatives.classify) },
    draft: { base: outputs.draft?.ok ?? null, alternative: alternatives.draft?.ok ?? null },
    extract: { base: outputs.extract?.ok ? outputs.extract.value.items.length : null, alternative: alternatives.extract?.ok ? alternatives.extract.value.items.length : null },
    compare: {
      draft: output.draft.base !== null && output.draft.alternative !== null && output.draft.base !== output.draft.alternative,
      extract: output.extract.base !== null && output.extract.alternative !== null && output.extract.base.join("\n") !== output.extract.alternative.join("\n"),
    },
    notSent,
    calls: calls.map((c) => {
      const r = modelCallRow(c, "evaluacion");
      return { task: r.task, model: r.model, alternative: c.alternative, ok: r.result === "ok", failure: r.failure, inputTokens: r.inputTokens, outputTokens: r.outputTokens, costMicroUsd: r.costMicroUsd, ms: r.ms };
    }),
  };
  return { kind: "done", decision: stored, output };
}

// ── Una tanda ────────────────────────────────────────────────────────────────────────

export interface BatchProgress { pending: number; done: number; failed: number; spentMicroUsd: number; capMicroUsd: number }
export type BatchResult =
  | { ok: true; status: "READY" | "REVIEW"; progress: BatchProgress }
  | { ok: false; code: "no_run" | "busy" | "record_failed" }
  | { ok: false; code: "stopped"; reason: StopReason };

export interface BatchDeps {
  prisma: PrismaClient;
  client: ParseClient;
  /** El conocimiento vigente, como lo lee el agente (try/knowledge.ts). */
  loadKnowledge: () => Promise<{ ok: true; knowledge: SimKnowledge } | { ok: false }>;
  /** La corrida que se pidió correr. Tiene que ser la abierta. */
  runId: string;
  actorUserId: string;
  clock: () => Date;
  /** Para las pruebas: otros límites de tiempo. */
  limits?: { roundStartMs: number; callsMs: number };
}

async function progressOf(prisma: PrismaClient, run: { id: string; capMicroUsd: number }): Promise<BatchProgress> {
  const [groups, spentMicroUsd] = await Promise.all([
    prisma.agentEvalCase.groupBy({ by: ["status"], where: { runId: run.id }, _count: { _all: true } }),
    loadRunSpend(prisma, run.id),
  ]);
  const count = (...statuses: CaseStatus[]) => groups.filter((g) => (statuses as string[]).includes(g.status)).reduce((n, g) => n + g._count._all, 0);
  return { pending: count("PENDING", "RUNNING"), done: count("DONE"), failed: count("FAILED"), spentMicroUsd, capMicroUsd: run.capMicroUsd };
}

export async function runEvalBatch(deps: BatchDeps): Promise<BatchResult> {
  const { prisma } = deps;
  const started = deps.clock();
  // El permiso de esta tanda. Su vencimiento la identifica: solo ella lo devuelve y escribe con él.
  const lease = new Date(started.getTime() + BATCH_LEASE_MS);
  const leased = await prisma.agentEvalRun.updateMany({
    where: { id: deps.runId, openSlot: OPEN, status: "READY", OR: [{ batchUntil: null }, { batchUntil: { lt: started } }] },
    data: { batchUntil: lease },
  });
  if (leased.count !== 1) {
    const other = await prisma.agentEvalRun.findFirst({ where: { id: deps.runId, openSlot: OPEN, status: "READY" }, select: { id: true } });
    return { ok: false, code: other ? "busy" : "no_run" };
  }
  const run = await prisma.agentEvalRun.findUniqueOrThrow({ where: { id: deps.runId } });
  const style = styleOf(run.kind);
  const elapsed = () => deps.clock().getTime() - started.getTime();
  const stop = async (reason: StopReason): Promise<BatchResult> => {
    await stopEvalRun(prisma, { runId: run.id, reason, actorUserId: deps.actorUserId, now: deps.clock() });
    return { ok: false, code: "stopped", reason };
  };
  /** Escribe en un caso solo si la corrida sigue abierta y la tanda sigue siendo esta. Bloquea la fila de la corrida: descartar espera, o va primero y acá ya no se escribe. */
  const stillMine = async (tx: Prisma.TransactionClient, willUpdateRun = false): Promise<boolean> => {
    // Si además va a escribir en la corrida, la toma entera de entrada: dos casos a la vez no se traban entre sí.
    const mine = willUpdateRun
      ? await tx.$queryRaw<Array<{ batchUntil: Date | null }>>`SELECT "batchUntil" FROM "AgentEvalRun" WHERE id = ${run.id} AND "openSlot" = ${OPEN} FOR UPDATE`
      : await tx.$queryRaw<Array<{ batchUntil: Date | null }>>`SELECT "batchUntil" FROM "AgentEvalRun" WHERE id = ${run.id} AND "openSlot" = ${OPEN} FOR SHARE`;
    return mine.length === 1 && mine[0].batchUntil?.getTime() === lease.getTime();
  };
  /** Lo apartado para siempre: casos que pudieron gastar sin que quede anotado. Se aparta en la misma transacción que cambia el estado del caso. */
  let uncertain = run.reservedMicroUsd;
  const setAsideTx = async (tx: Prisma.TransactionClient, cases: number) => {
    const amount = cases * worstCaseMicroUsd(style);
    if (cases === 0 || !Number.isFinite(amount)) return;
    await tx.agentEvalRun.updateMany({ where: { id: run.id }, data: { reservedMicroUsd: { increment: amount } } });
    uncertain += amount;
  };
  const saveCase = (caseId: string, data: Prisma.AgentEvalCaseUpdateManyMutationInput, unrecorded = false): Promise<boolean> => prisma.$transaction(async (tx) => {
    if (!(await stillMine(tx, unrecorded))) return false;
    await tx.agentEvalCase.updateMany({ where: { id: caseId, status: "RUNNING" }, data });
    if (unrecorded) await setAsideTx(tx, 1);
    return true;
  });
  try {
    const current = await loadCurrentConditions(prisma, style);
    const changed = changedSince(run, current);
    if (changed || !current.ok) return await stop(changed ?? "KNOWLEDGE_CHANGED");
    const loaded = await deps.loadKnowledge();
    // El conocimiento con que se corre tiene que ser la versión que se acaba de comprobar.
    if (!loaded.ok || loaded.knowledge.source === null || loaded.knowledge.source.version !== run.knowledgeVersion) return await stop("KNOWLEDGE_CHANGED");

    // Con una tanda a la vez, un caso que quedó "corriendo" es de una tanda que se cortó.
    await prisma.$transaction(async (tx) => {
      await setAsideTx(tx, await tx.agentEvalCase.count({ where: { runId: run.id, status: "RUNNING" } }));
      await tx.agentEvalCase.updateMany({ where: { runId: run.id, status: "RUNNING", attempts: { gte: MAX_ATTEMPTS } }, data: { status: "FAILED" satisfies CaseStatus, decision: json({ error: "attempts" }) } });
      await tx.agentEvalCase.updateMany({ where: { runId: run.id, status: "RUNNING" }, data: { status: "PENDING" satisfies CaseStatus } });
    });

    const limits = deps.limits ?? { roundStartMs: ROUND_START_LIMIT_MS, callsMs: BATCH_CALLS_LIMIT_MS };
    // Al menos una ronda por tanda.
    do {
      const fit = casesThatFit(run.capMicroUsd, (await loadRunSpend(prisma, run.id)) + uncertain, style);
      const cases = await prisma.agentEvalCase.findMany({ where: { runId: run.id, status: "PENDING" }, orderBy: { position: "asc" }, take: BATCH_CASES, select: { id: true, conversationId: true, cutAt: true, frame: true, text: true, attempts: true } });
      if (cases.length === 0) break;
      if (fit === 0) return await stop("CAP_REACHED");
      // Se toman solo si la corrida sigue abierta y la tanda sigue siendo esta: si la descartaron recién, no se llama al modelo.
      const wanted = cases.slice(0, fit);
      const taken = await prisma.$transaction(async (tx) => {
        if (!(await stillMine(tx))) return null;
        const n = await tx.agentEvalCase.updateMany({ where: { id: { in: wanted.map((c) => c.id) }, runId: run.id, status: "PENDING" }, data: { status: "RUNNING" satisfies CaseStatus, takenAt: deps.clock(), attempts: { increment: 1 } } });
        return n.count === wanted.length;
      });
      if (taken === null) return { ok: false, code: "no_run" };
      if (!taken) return { ok: false, code: "record_failed" };
      const round = wanted;
      // Ningún trabajo rechaza: la tanda no devuelve el permiso mientras otro caso sigue llamando al modelo.
      const outcomes = await Promise.all(round.map(async (row): Promise<{ outcome: Outcome; saved: boolean }> => {
        let outcome: Outcome;
        // De un error inesperado no se guarda el mensaje: puede traer texto de la conversación.
        try { outcome = await runCase(row, { prisma, client: deps.client, knowledge: loaded.knowledge, insurers: current.insurers, runId: run.id, style, timeUp: () => elapsed() >= limits.callsMs }); }
        catch { outcome = { kind: "retry", recordFailed: false }; }
        try {
          // Lo que se gastó en un caso cuyo registro falló no quedó anotado: se aparta junto con el cambio de estado.
          const lost = outcome.kind === "retry" && outcome.recordFailed;
          const saved = outcome.kind === "done" ? await saveCase(row.id, { status: "DONE" satisfies CaseStatus, decision: json(outcome.decision), output: json(outcome.output) })
            : outcome.kind === "failed" || row.attempts + 1 >= MAX_ATTEMPTS ? await saveCase(row.id, { status: "FAILED" satisfies CaseStatus, decision: json({ error: outcome.kind === "failed" ? outcome.code : "attempts" }) }, lost)
            : await saveCase(row.id, { status: "PENDING" satisfies CaseStatus }, lost);
          return { outcome, saved };
        } catch { return { outcome, saved: false }; }
      }));
      const unrecorded = outcomes.filter((o) => o.outcome.kind === "retry" && o.outcome.recordFailed).length;
      if (unrecorded > 0) return { ok: false, code: "record_failed" };
      // No se pudo guardar un caso: la descartaron, se detuvo, otra tanda tomó el permiso o falló la base. No sigue.
      if (outcomes.some((o) => !o.saved)) return { ok: false, code: (await prisma.agentEvalRun.findFirst({ where: { id: run.id, openSlot: OPEN }, select: { id: true } })) ? "record_failed" : "no_run" };
    } while (elapsed() < limits.roundStartMs);

    const progress = await progressOf(prisma, run);
    const status: RunStatus = progress.pending === 0 ? "REVIEW" : "READY";
    await prisma.agentEvalRun.updateMany({ where: { id: run.id, openSlot: OPEN, batchUntil: lease }, data: { status, spentMicroUsd: progress.spentMicroUsd } });
    return { ok: true, status, progress };
  } finally {
    // Devuelve el permiso, si sigue siendo el de esta tanda. Si la corrida se detuvo, ya no tiene.
    await prisma.agentEvalRun.updateMany({ where: { id: run.id, batchUntil: lease }, data: { batchUntil: null } }).catch(() => {});
  }
}
