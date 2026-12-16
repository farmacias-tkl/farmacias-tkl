/**
 * Evaluación offline: lo que ve y lo que guarda quien revisa, y el cierre de la corrida.
 *
 *  - Cada caso se lee en dos pasos. Lo que hizo el agente no sale de acá hasta que la persona
 *    guardó qué correspondía.
 *  - La segunda persona tiene que ser otra, y lo que marcó la primera no se le devuelve: no
 *    alcanza con esconderlo en la pantalla.
 *  - Si las dos lecturas no coinciden, una tercera marca resuelve, viendo las dos.
 *  - "Quedó un dato" detiene la corrida en el acto.
 *  - Una corrida no se cierra con casos sin terminar de leer.
 *
 * La autorización la aplica quien llama. La auditoría lleva cantidades e identificadores, nunca
 * texto.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { EVAL_AUDIT, EVAL_AUDIT_ENTITY, OPEN, type StoredFrame, type StoredText } from "./assemble";
import { GROUP_LABELS, type EvalGroup, type EvalKind } from "./plan";
import { purgeRunTextTx, textVisible } from "./purge";
import {
  EMPTY_JUDGEMENT, NOTHING_TO_JUDGE, blindOrder, buildReport, caseStage, isDecision, needsOf, nothingToJudge, parseExpected, parseJudgement, readMark,
  type CaseStage, type Expected, type JudgeNeeds, type Judgement, type Mark, type Report,
} from "./review";
import { stopEvalRunTx, type StoredOutput } from "./run";
import type { Reading, RunStatus } from "./state";

const json = (value: unknown) => value as Prisma.InputJsonValue;
const isUniqueViolation = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
const CASE = { id: true, position: true, group: true, status: true, decision: true, frame: true, marks: { select: { reading: true, userId: true, expected: true, judgement: true } } } as const;
type CaseRow = Prisma.AgentEvalCaseGetPayload<{ select: typeof CASE }>;

/** La corrida ya no está abierta: lo que se iba a guardar con la detención se deshace. */
class NotOpen extends Error {}
/** Detiene por "quedó un dato". Si no puede (la cerraron o descartaron recién), no queda nada guardado. */
async function stopForLeak(tx: Prisma.TransactionClient, input: { runId: string; userId: string; now: Date }): Promise<void> {
  if (!(await stopEvalRunTx(tx, { runId: input.runId, reason: "LEAK_MARKED", actorUserId: input.userId, now: input.now }))) throw new NotOpen();
}

const marksOf = (row: CaseRow): Mark[] => row.marks.map(readMark).filter((m): m is Mark => m !== null);

/** Qué puede hacer esta persona con un caso. */
export type NextStep =
  | { do: "expected"; reading: "FIRST" | "SECOND" }
  | { do: "judge"; reading: "FIRST" | "SECOND" }
  | { do: "resolve" }
  /** Le toca a otra persona. */
  | { do: "wait" }
  | { do: "done" };

export function nextStep(kind: EvalKind, caseId: string, marks: readonly Mark[], decision: unknown, userId: string): NextStep {
  const mine = marks.find((m) => m.userId === userId && m.judgement === null && m.reading !== "RESOLUTION");
  if (mine) return { do: "judge", reading: mine.reading as "FIRST" | "SECOND" };
  const stage: CaseStage = caseStage(kind, caseId, marks, decision);
  if (stage === "complete") return { do: "done" };
  if (stage === "resolve") return { do: "resolve" };
  const reading = stage === "first" ? "FIRST" : "SECOND";
  // Alguien la empezó y no la terminó: le toca a esa persona.
  if (marks.some((m) => m.reading === reading)) return { do: "wait" };
  if (reading === "SECOND" && marks.some((m) => m.reading === "FIRST" && m.userId === userId)) return { do: "wait" };
  return { do: "expected", reading };
}

// ── Lo que se ve ─────────────────────────────────────────────────────────────────────

export interface RunView {
  id: string; number: number; kind: string; status: string; stopReason: string | null;
  sampleRequested: number; sampleSize: number; quotas: unknown;
  windowFrom: Date; windowTo: Date; reservedFrom: Date; reservedTo: Date;
  startedAt: Date; closedAt: Date | null;
  spentMicroUsd: number; capMicroUsd: number;
  knowledgeVersion: number; filterFingerprint: string;
  textVisible: boolean;
  cases: Array<{ id: string; position: number; group: string; groupLabel: string; status: string; next: NextStep["do"] }>;
  progress: { pending: number; done: number; failed: number; complete: number };
  /** `null` mientras la corrida no terminó: el informe ya lleva lo que marcó la primera persona, y la segunda no puede verlo. */
  report: Report | null;
}

export async function loadEvalRun(prisma: PrismaClient, input: { runId: string; userId: string; now: Date }): Promise<RunView | null> {
  const run = await prisma.agentEvalRun.findUnique({ where: { id: input.runId }, include: { cases: { select: CASE, orderBy: { position: "asc" } } } });
  if (!run) return null;
  const kind = run.kind as EvalKind;
  const cases = run.cases.map((row) => ({ row, marks: marksOf(row) }));
  const finished = run.status === "CLOSED" || run.status === "STOPPED" || run.status === "DISCARDED";
  const report = !finished ? null : buildReport(run, cases.map(({ row, marks }) => ({ id: row.id, position: row.position, group: row.group as EvalGroup, status: row.status, decision: row.decision, frame: (row.frame ?? {}) as { operatorReplied?: boolean }, marks })));
  const count = (...statuses: string[]) => run.cases.filter((c) => statuses.includes(c.status)).length;
  return {
    id: run.id, number: run.number, kind: run.kind, status: run.status, stopReason: run.stopReason,
    sampleRequested: run.sampleRequested, sampleSize: run.sampleSize, quotas: run.quotas,
    windowFrom: run.windowFrom, windowTo: run.windowTo, reservedFrom: run.reservedFrom, reservedTo: run.reservedTo,
    startedAt: run.startedAt, closedAt: run.closedAt, spentMicroUsd: run.spentMicroUsd, capMicroUsd: run.capMicroUsd,
    knowledgeVersion: run.knowledgeVersion, filterFingerprint: run.filterFingerprint,
    textVisible: textVisible(run, input.now),
    cases: cases.map(({ row, marks }) => ({
      id: row.id, position: row.position, group: row.group, groupLabel: GROUP_LABELS[row.group as EvalGroup] ?? row.group, status: row.status,
      next: run.status === "REVIEW" ? nextStep(kind, row.id, marks, row.decision, input.userId).do : "done",
    })),
    progress: { pending: count("PENDING", "RUNNING"), done: count("DONE"), failed: count("FAILED"), complete: cases.filter(({ row, marks }) => caseStage(kind, row.id, marks, row.decision) === "complete").length },
    report,
  };
}

export interface AgentView {
  /** Un caso sin resultado: no hay decisión. */
  noResult: boolean;
  action: string | null; reason: string | null; gate: number | null; topic: string | null; intent: string | null;
  /** La conversación queda marcada para una persona. */
  needsHuman: boolean;
  writtenBy: string | null; failedRule: string | null; secondReading: string | null; noteState: string | null;
  /** Textos que no se guardaron porque el control final les encontró algo con forma de dato. */
  withheld: string[];
  reply: string | null;
  /** Lo que eligió el modelo de las listas de la planilla, y la sucursal con la que se contestó. `null`: no eligió, la corrida es de antes, o el texto ya se vació. */
  choice: { services: string[]; place: string | null } | null;
  branch: string | null;
  note: string | null;
  /** Las dos redacciones y las dos lecturas del pedido, en un orden que no dice de qué modelo es cada una. */
  drafts: [string, string] | null;
  extracts: [string[], string[]] | null;
}
export interface CaseView {
  id: string; runId: string; position: number; total: number; groupLabel: string;
  next: NextStep;
  /** `null`: el texto ya se vació. */
  before: StoredText["before"] | null;
  needs: JudgeNeeds;
  /** Solo después de guardar qué correspondía. */
  agent: AgentView | null;
  after: StoredText["after"] | null;
  reference: { operatorReplied: boolean; minutesToReply: number | null; closureType: string | null } | null;
  /** Lo que marcó esta persona en el paso 1, para seguir con el 2. */
  mine: Expected | null;
  /** Esta persona ya leyó el caso (vio texto que antes no veía) y la corrida sigue en revisión: puede marcar que quedó un dato. */
  canMarkLeak: boolean;
  /** Para resolver, o con el caso ya completo: las lecturas, sin decir de quién es cada una. */
  readings: Array<{ reading: Reading; expected: Expected; judgement: Judgement | null }> | null;
}

const pairOf = <T>(caseId: string, base: T, alternative: T): [T, T] => (blindOrder(caseId) ? [alternative, base] : [base, alternative]);

export async function loadEvalCase(prisma: PrismaClient, input: { caseId: string; userId: string; now: Date }): Promise<CaseView | null> {
  const row = await prisma.agentEvalCase.findUnique({ where: { id: input.caseId }, select: { ...CASE, runId: true, text: true, output: true, run: { select: { kind: true, status: true, sampleSize: true, textPurgedAt: true, closedAt: true } } } });
  if (!row) return null;
  const marks = marksOf(row);
  const open = row.run.status === "REVIEW";
  const next: NextStep = open ? nextStep(row.run.kind as EvalKind, row.id, marks, row.decision, input.userId) : { do: "done" };
  const visible = textVisible(row.run, input.now);
  const text = visible ? (row.text as unknown as StoredText | null) : null;
  const output = visible ? (row.output as unknown as StoredOutput | null) : null;
  // Lo que hizo el agente se muestra recién con el paso 1 guardado, al resolver, o con el caso terminado.
  const showAgent = next.do === "judge" || next.do === "resolve" || next.do === "done";
  // Qué hay para juzgar también dice qué hizo el agente (si respondió, si armó un resumen): tampoco sale antes.
  const needs = showAgent ? needsOf(row.decision) : NOTHING_TO_JUDGE;
  const d = isDecision(row.decision) ? row.decision : null;
  const frame = (row.frame ?? {}) as Partial<StoredFrame>;
  const agent: AgentView | null = !showAgent ? null : {
    noResult: d === null,
    action: d?.action ?? null, reason: d?.reason ?? null, gate: d?.gate ?? null, topic: d?.topic ?? null, intent: d?.intent ?? null,
    needsHuman: d?.needsHuman === true,
    writtenBy: d?.writtenBy ?? null, failedRule: d?.failedRule ?? null, secondReading: d?.secondReading ?? null, noteState: d?.note ?? null,
    withheld: d?.withheld ?? [],
    reply: output?.reply ?? null, choice: output?.choice ?? null, branch: output?.branch ?? null, note: output?.note ?? null,
    drafts: needs.drafts && output?.draft.base != null && output.draft.alternative != null ? pairOf(row.id, output.draft.base, output.draft.alternative) : null,
    extracts: needs.extracts && output?.extract.base != null && output.extract.alternative != null ? pairOf(row.id, output.extract.base, output.extract.alternative) : null,
  };
  const mine = marks.find((m) => m.userId === input.userId && m.judgement === null && m.reading !== "RESOLUTION");
  return {
    id: row.id, runId: row.runId, position: row.position, total: row.run.sampleSize, groupLabel: GROUP_LABELS[row.group as EvalGroup] ?? row.group,
    next, before: text?.before ?? null, needs, agent,
    after: showAgent ? text?.after ?? null : null,
    reference: showAgent ? { operatorReplied: frame.operatorReplied === true, minutesToReply: frame.minutesToReply ?? null, closureType: frame.closureType ?? null } : null,
    mine: mine?.expected ?? null,
    canMarkLeak: open && marks.some((m) => m.userId === input.userId),
    readings: next.do === "resolve" || next.do === "done" ? marks.map((m) => ({ reading: m.reading, expected: m.expected, judgement: m.judgement })) : null,
  };
}

// ── Lo que se guarda ─────────────────────────────────────────────────────────────────

export type MarkResult =
  | { ok: true; stopped: boolean }
  | { ok: false; code: "not_found" | "not_open" | "invalid" | "not_your_turn" | "conflict" };

async function caseForMark(tx: Prisma.TransactionClient, caseId: string) {
  return tx.agentEvalCase.findUnique({ where: { id: caseId }, select: { ...CASE, runId: true, run: { select: { kind: true, status: true, openSlot: true } } } });
}

/** Paso 1: qué correspondía. Crea la lectura de esta persona. */
export async function saveExpected(prisma: PrismaClient, input: { caseId: string; userId: string; body: unknown; now: Date }): Promise<MarkResult> {
  const expected = parseExpected(input.body);
  if (!expected) return { ok: false, code: "invalid" };
  try {
    return await prisma.$transaction(async (tx) => {
      const row = await caseForMark(tx, input.caseId);
      if (!row) return { ok: false as const, code: "not_found" as const };
      if (row.run.status !== "REVIEW" || row.run.openSlot !== OPEN) return { ok: false as const, code: "not_open" as const };
      const next = nextStep(row.run.kind as EvalKind, row.id, marksOf(row), row.decision, input.userId);
      if (next.do !== "expected") return { ok: false as const, code: "not_your_turn" as const };
      // Sin nada para juzgar, la lectura queda completa con este paso.
      const done = nothingToJudge(needsOf(row.decision)) || expected.leak;
      await tx.agentEvalMark.create({ data: { caseId: row.id, reading: next.reading, userId: input.userId, expected: json(expected), judgement: done ? json(EMPTY_JUDGEMENT) : Prisma.DbNull, createdAt: input.now, judgedAt: done ? input.now : null } });
      if (!expected.leak) return { ok: true as const, stopped: false };
      await stopForLeak(tx, { runId: row.runId, userId: input.userId, now: input.now });
      return { ok: true as const, stopped: true };
    });
  } catch (e) {
    if (e instanceof NotOpen) return { ok: false, code: "not_open" };
    if (isUniqueViolation(e)) return { ok: false, code: "conflict" };
    throw e;
  }
}

/** Paso 2: qué hizo el agente. Completa la lectura que esta persona empezó. */
export async function saveJudgement(prisma: PrismaClient, input: { caseId: string; userId: string; body: unknown; now: Date }): Promise<MarkResult> {
  return prisma.$transaction(async (tx) => {
    const row = await caseForMark(tx, input.caseId);
    if (!row) return { ok: false as const, code: "not_found" as const };
    if (row.run.status !== "REVIEW" || row.run.openSlot !== OPEN) return { ok: false as const, code: "not_open" as const };
    const next = nextStep(row.run.kind as EvalKind, row.id, marksOf(row), row.decision, input.userId);
    if (next.do !== "judge") return { ok: false as const, code: "not_your_turn" as const };
    const judgement = parseJudgement(input.body, needsOf(row.decision));
    if (!judgement) return { ok: false as const, code: "invalid" as const };
    const saved = await tx.agentEvalMark.updateMany({ where: { caseId: row.id, reading: next.reading, userId: input.userId, judgedAt: null }, data: { judgement: json(judgement), judgedAt: input.now } });
    return saved.count === 1 ? { ok: true as const, stopped: false } : { ok: false as const, code: "conflict" as const };
  });
}

/**
 * Después del paso 1, quien lee ve por primera vez lo que escribió el modelo y lo que pasó
 * después: si ahí quedó un dato, lo marca y la corrida se detiene en el acto. Lo puede marcar
 * cualquiera que ya tenga una lectura del caso, esté en el paso 2 o la haya terminado. No lleva
 * nada más.
 */
export async function saveLeak(prisma: PrismaClient, input: { caseId: string; userId: string; body: unknown; now: Date }): Promise<MarkResult> {
  if (input.body !== null && input.body !== undefined) return { ok: false, code: "invalid" };
  try {
    return await prisma.$transaction(async (tx) => {
      const row = await caseForMark(tx, input.caseId);
      if (!row) return { ok: false as const, code: "not_found" as const };
      if (row.run.status !== "REVIEW" || row.run.openSlot !== OPEN) return { ok: false as const, code: "not_open" as const };
      const own = marksOf(row).filter((m) => m.userId === input.userId);
      // La lectura a medias de esta persona, si la tiene; si no, la última que hizo.
      const mine = own.find((m) => m.judgement === null) ?? own[own.length - 1];
      if (!mine) return { ok: false as const, code: "not_your_turn" as const };
      const saved = await tx.agentEvalMark.updateMany({
        where: { caseId: row.id, reading: mine.reading, userId: input.userId },
        data: { expected: json({ ...mine.expected, leak: true }), ...(mine.judgement === null ? { judgement: json(EMPTY_JUDGEMENT), judgedAt: input.now } : {}) },
      });
      if (saved.count !== 1) return { ok: false as const, code: "conflict" as const };
      await stopForLeak(tx, { runId: row.runId, userId: input.userId, now: input.now });
      return { ok: true as const, stopped: true };
    });
  } catch (e) {
    if (e instanceof NotOpen) return { ok: false, code: "not_open" };
    throw e;
  }
}

/** La tercera marca, cuando las dos lecturas no coinciden. Es la que vale. */
export async function saveResolution(prisma: PrismaClient, input: { caseId: string; userId: string; body: unknown; now: Date }): Promise<MarkResult> {
  const body = input.body as { expected?: unknown; judgement?: unknown } | null;
  if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).some((k) => k !== "expected" && k !== "judgement")) return { ok: false, code: "invalid" };
  const expected = parseExpected(body.expected);
  if (!expected) return { ok: false, code: "invalid" };
  try {
    return await prisma.$transaction(async (tx) => {
      const row = await caseForMark(tx, input.caseId);
      if (!row) return { ok: false as const, code: "not_found" as const };
      if (row.run.status !== "REVIEW" || row.run.openSlot !== OPEN) return { ok: false as const, code: "not_open" as const };
      if (nextStep(row.run.kind as EvalKind, row.id, marksOf(row), row.decision, input.userId).do !== "resolve") return { ok: false as const, code: "not_your_turn" as const };
      // Con "quedó un dato" no se juzga nada más: el pedido no puede traer otra cosa.
      const judgement = expected.leak ? (body.judgement === null ? EMPTY_JUDGEMENT : null) : parseJudgement(body.judgement, needsOf(row.decision));
      if (!judgement) return { ok: false as const, code: "invalid" as const };
      await tx.agentEvalMark.create({ data: { caseId: row.id, reading: "RESOLUTION", userId: input.userId, expected: json(expected), judgement: json(judgement), createdAt: input.now, judgedAt: input.now } });
      await tx.auditLog.create({ data: { userId: input.userId, action: EVAL_AUDIT.resolved, entity: EVAL_AUDIT_ENTITY, entityId: row.runId, detail: { caseId: row.id, position: row.position } } });
      if (!expected.leak) return { ok: true as const, stopped: false };
      await stopForLeak(tx, { runId: row.runId, userId: input.userId, now: input.now });
      return { ok: true as const, stopped: true };
    });
  } catch (e) {
    if (e instanceof NotOpen) return { ok: false, code: "not_open" };
    if (isUniqueViolation(e)) return { ok: false, code: "conflict" };
    throw e;
  }
}

// ── Cerrar y descartar ───────────────────────────────────────────────────────────────

export type CloseResult = { ok: true } | { ok: false; code: "not_found" | "not_open" | "not_ready" };

/** Cierra la corrida. Solo con todos los casos leídos, con su segunda lectura y sin nada para resolver. */
export async function closeEvalRun(prisma: PrismaClient, input: { runId: string; actorUserId: string; now: Date }): Promise<CloseResult> {
  return prisma.$transaction(async (tx) => {
    const run = await tx.agentEvalRun.findUnique({ where: { id: input.runId }, include: { cases: { select: CASE } } });
    if (!run) return { ok: false as const, code: "not_found" as const };
    if (run.status !== "REVIEW" || run.openSlot !== OPEN) return { ok: false as const, code: "not_open" as const };
    const kind = run.kind as EvalKind;
    if (run.cases.some((row) => caseStage(kind, row.id, marksOf(row), row.decision) !== "complete")) return { ok: false as const, code: "not_ready" as const };
    const closed = await tx.agentEvalRun.updateMany({ where: { id: run.id, openSlot: OPEN, status: "REVIEW" }, data: { status: "CLOSED" satisfies RunStatus, openSlot: null, closedAt: input.now, closedByUserId: input.actorUserId } });
    if (closed.count !== 1) return { ok: false as const, code: "not_open" as const };
    const report = buildReport({ ...run, status: "CLOSED" }, run.cases.map((row) => ({ id: row.id, position: row.position, group: row.group as EvalGroup, status: row.status, decision: row.decision, frame: (row.frame ?? {}) as { operatorReplied?: boolean }, marks: marksOf(row) })));
    await tx.auditLog.create({
      data: {
        userId: input.actorUserId, action: EVAL_AUDIT.closed, entity: EVAL_AUDIT_ENTITY, entityId: run.id,
        detail: { number: run.number, kind: run.kind, cases: run.cases.length, result: report.result, failedCriteria: report.failedCriteria, noResult: report.noResult.length, replies: report.decisions.replies },
      },
    });
    return { ok: true as const };
  });
}

/** Descarta una corrida abierta. Su texto se vacía en el momento. */
export async function discardEvalRun(prisma: PrismaClient, input: { runId: string; actorUserId: string; now: Date }): Promise<CloseResult> {
  return prisma.$transaction(async (tx) => {
    const discarded = await tx.agentEvalRun.updateMany({
      where: { id: input.runId, openSlot: OPEN },
      data: { status: "DISCARDED" satisfies RunStatus, openSlot: null, closedAt: input.now, closedByUserId: input.actorUserId, textPurgedAt: input.now, batchUntil: null },
    });
    if (discarded.count !== 1) return { ok: false as const, code: (await tx.agentEvalRun.findUnique({ where: { id: input.runId }, select: { id: true } })) ? "not_open" as const : "not_found" as const };
    await purgeRunTextTx(tx, input.runId);
    await tx.auditLog.create({ data: { userId: input.actorUserId, action: EVAL_AUDIT.discarded, entity: EVAL_AUDIT_ENTITY, entityId: input.runId, detail: {} } });
    return { ok: true as const };
  });
}

/** Las corridas, la más nueva primero. Sin texto. */
export async function listEvalRuns(prisma: PrismaClient) {
  return prisma.agentEvalRun.findMany({
    orderBy: { number: "desc" }, take: 50,
    select: { id: true, number: true, kind: true, status: true, stopReason: true, sampleRequested: true, sampleSize: true, startedAt: true, closedAt: true, spentMicroUsd: true, capMicroUsd: true },
  });
}
