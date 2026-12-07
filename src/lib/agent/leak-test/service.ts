/**
 * Prueba de fuga con conversaciones reales: las corridas y su revisión.
 *
 * Una corrida toma una muestra de conversaciones, las pasa por el filtro y el control final
 * (evaluate.ts) y guarda el texto YA FILTRADO para que una persona lo revise. No hay modelo ni
 * red, y nada sale de la base.
 *
 *  - Sobre Conversation, ConversationMessage y Customer es de SOLO LECTURA. Escribe únicamente
 *    en AgentLeakTestRun, AgentLeakTestConversation y AuditLog.
 *  - Una corrida abierta a la vez: lo garantiza `openSlot` único, no este código.
 *  - Cada corrida usa conversaciones que no estuvieron en ninguna corrida anterior.
 *  - Sin conocimiento cargado no arranca: el filtro no tendría la lista de obras sociales, y el
 *    agente, sin conocimiento, tampoco le manda nada al modelo.
 *  - Revisar, confirmar, deshacer, cerrar y descartar bloquean la fila de la corrida: no se
 *    puede cerrar mientras alguien revisa, ni revisar una corrida que se está cerrando.
 *  - El texto filtrado se vacía a los 30 días de cerrada la revisión, y enseguida al descartar.
 *    Pasados los 30 días no se devuelve aunque el borrado todavía no haya corrido.
 *
 * La autorización la aplica quien llama. Acá no se lee la sesión y no se escribe en ningún
 * registro. La auditoría lleva cantidades, nunca texto.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { utcTimestampParam } from "../../call-center/metrics/business-time";
import { contentOf } from "../knowledge/schema";
import { KnowledgeInvalidError, loadCurrentKnowledge } from "../knowledge/service";
import { knowledgeSource } from "../knowledge/source";
import { evaluateConversation, leakTestFilterConfig, type LeakTestMessage } from "./evaluate";
import { FILTER_FINGERPRINT } from "./fingerprint";
import { contactNamesOf, toSnapshotMessages } from "./photo";
import {
  buildFlags, confirmedSubset, leakTestGate, parseConfirmInput, parseReviewInput, parseStoredFlags, parseStoredMessages, runVerdict, summarizeRun,
  type Flag, type ItemState, type LeakTestGate, type RunStatus, type RunSummary, type RunVerdict,
} from "./review";
import {
  LONG_MESSAGE_CHARS, MAX_CONVERSATION_MESSAGES, SAMPLE_PATTERNS, SAMPLE_QUOTAS, SAMPLE_WINDOW_DAYS, STRATA, pickSample, type Candidate, type Stratum,
} from "./sample";

export const LEAK_TEST_AUDIT_ENTITY = "AgentLeakTestRun";
export const LEAK_TEST_AUDIT = {
  started: "AGENT_LEAK_TEST_RUN_STARTED", closed: "AGENT_LEAK_TEST_RUN_CLOSED", discarded: "AGENT_LEAK_TEST_RUN_DISCARDED",
} as const;

/** Cuántos días después de cerrada la revisión se vacía el texto filtrado. */
export const TEXT_RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;
const OPEN = "OPEN";

const isUniqueViolation = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
const json = (value: unknown) => value as Prisma.InputJsonValue;

// ── Armar una corrida ────────────────────────────────────────────────────────────────

export type StartResult =
  | { ok: true; runId: string; number: number; sampleSize: number }
  | { ok: false; code: "no_knowledge" | "knowledge_invalid" | "run_open" | "no_conversations" };

/** Las conversaciones que pueden entrar, con sus marcas y un orden al azar. Solo lee, y no trae texto. */
async function loadCandidates(prisma: PrismaClient, input: { from: Date; to: Date; seed: string; insurerNames: string[] }): Promise<Candidate[]> {
  return prisma.$queryRaw<Candidate[]>(Prisma.sql`
    WITH active AS (
      SELECT DISTINCT m."conversationId" AS id
      FROM "ConversationMessage" m
      WHERE m."sentAt" >= ${utcTimestampParam(input.from)}::timestamp AND m."sentAt" <= ${utcTimestampParam(input.to)}::timestamp
        AND m.author = 'CUSTOMER' AND NOT m."isPrivate" AND m.body IS NOT NULL AND btrim(m.body) <> ''
    )
    SELECT m."conversationId" AS id,
      md5(m."conversationId" || ${input.seed}) AS "order",
      bool_or(m.author <> 'CUSTOMER' AND m.body ~* ${SAMPLE_PATTERNS.menu}) AS menu,
      bool_or(m.author = 'CUSTOMER' AND (m.body ~* ${SAMPLE_PATTERNS.insurerWords}
        OR EXISTS (SELECT 1 FROM unnest(${input.insurerNames}::text[]) AS n(name) WHERE position(n.name IN lower(m.body)) > 0))) AS insurer,
      bool_or(m.author = 'CUSTOMER' AND m.body ~* ${SAMPLE_PATTERNS.prescription}) AS prescription,
      bool_or(m.author = 'CUSTOMER' AND char_length(m.body) > ${LONG_MESSAGE_CHARS}) AS long
    FROM "ConversationMessage" m
    JOIN active a ON a.id = m."conversationId"
    WHERE NOT m."isPrivate" AND m.body IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "AgentLeakTestConversation" used WHERE used."conversationId" = m."conversationId")
    GROUP BY m."conversationId"
    HAVING count(*) <= ${MAX_CONVERSATION_MESSAGES}
  `);
}

export async function startLeakTestRun(
  prisma: PrismaClient,
  input: { actorUserId: string; now: Date; quotas?: Readonly<Record<Stratum, number>>; seed?: string },
): Promise<StartResult> {
  await purgeExpiredLeakTestText(prisma, input.now);

  let knowledge;
  try { knowledge = await loadCurrentKnowledge(prisma); }
  catch (e) { if (e instanceof KnowledgeInvalidError) return { ok: false, code: "knowledge_invalid" }; throw e; }
  if (!knowledge) return { ok: false, code: "no_knowledge" };
  const insurers = knowledgeSource(contentOf(knowledge.document), knowledge.number).insurers;

  if (await prisma.agentLeakTestRun.findUnique({ where: { openSlot: OPEN }, select: { id: true } })) return { ok: false, code: "run_open" };

  const quotas = input.quotas ?? SAMPLE_QUOTAS;
  const requested = STRATA.reduce((n, s) => n + quotas[s], 0);
  const from = new Date(input.now.getTime() - SAMPLE_WINDOW_DAYS * DAY_MS);
  const candidates = await loadCandidates(prisma, {
    from, to: input.now, seed: input.seed ?? crypto.randomUUID(),
    // Para repartir la muestra alcanza con buscar el nombre tal cual, en minúsculas.
    insurerNames: [...new Set(insurers.flatMap((i) => i.names).map((name) => name.trim().toLowerCase()).filter((name) => name.length >= 4))],
  });
  const picked = pickSample(candidates, quotas);
  if (picked.length === 0) return { ok: false, code: "no_conversations" };

  const conversations = await prisma.conversation.findMany({
    where: { id: { in: picked.map((p) => p.id) } },
    select: {
      id: true,
      customer: { select: { displayName: true } },
      messages: { select: { id: true, author: true, isPrivate: true, body: true, sentAt: true, createdAt: true } },
    },
  });
  const byId = new Map(conversations.map((c) => [c.id, c]));

  const rows = picked.flatMap((p) => {
    const c = byId.get(p.id);
    if (!c) return [];
    const evaluation = evaluateConversation(toSnapshotMessages(c.messages), leakTestFilterConfig(insurers, contactNamesOf(c.customer.displayName)));
    return [{
      conversationId: c.id, stratum: p.stratum,
      messages: json(evaluation.ok ? evaluation.messages : []),
      messageCount: evaluation.ok ? evaluation.messages.length : 0,
      stoppedCount: evaluation.ok ? evaluation.stoppedCount : 0,
      filterFailed: !evaluation.ok,
      counts: json(evaluation.ok ? { replaced: evaluation.replaced, omitted: evaluation.omitted } : {}),
    }];
  }).map((row, i) => ({ ...row, position: i + 1 }));
  if (rows.length === 0) return { ok: false, code: "no_conversations" };

  try {
    return await prisma.$transaction(async (tx) => {
      const last = await tx.agentLeakTestRun.findFirst({ orderBy: { number: "desc" }, select: { number: true } });
      const run = await tx.agentLeakTestRun.create({
        data: {
          number: (last?.number ?? 0) + 1, openSlot: OPEN, status: "REVIEW" satisfies RunStatus, filterFingerprint: FILTER_FINGERPRINT,
          knowledgeVersion: knowledge.number, sampleRequested: requested, sampleSize: rows.length, windowFrom: from, windowTo: input.now,
          startedByUserId: input.actorUserId, startedAt: input.now,
          items: { createMany: { data: rows } },
        },
        select: { id: true, number: true },
      });
      await tx.auditLog.create({
        data: {
          userId: input.actorUserId, action: LEAK_TEST_AUDIT.started, entity: LEAK_TEST_AUDIT_ENTITY, entityId: run.id,
          detail: {
            number: run.number, knowledgeVersion: knowledge.number, filterFingerprint: FILTER_FINGERPRINT, sampleRequested: requested, sampleSize: rows.length,
            byStratum: Object.fromEntries(STRATA.map((s) => [s, rows.filter((r) => r.stratum === s).length])),
            filterFailed: rows.filter((r) => r.filterFailed).length,
          },
        },
      });
      return { ok: true as const, runId: run.id, number: run.number, sampleSize: rows.length };
    }, { timeout: 30_000 });
  } catch (e) {
    // Otra persona armó una corrida en el medio: `openSlot` (o el número) ya está tomado.
    if (isUniqueViolation(e)) return { ok: false, code: "run_open" };
    throw e;
  }
}

// ── Revisar ──────────────────────────────────────────────────────────────────────────

export type ReviewResult =
  | { ok: true }
  /** `conflict`: la conversación ya no está como cuando se la miró (otra persona la revisó, la confirmó o la deshizo). */
  | { ok: false; code: "invalid" | "not_found" | "run_closed" | "conflict" | "same_reviewer" | "not_yours" };

type Tx = Prisma.TransactionClient;
const ITEM = {
  id: true, review: true, flags: true, reviewedByUserId: true, reviewedAt: true, confirmation: true, confirmedByUserId: true, messages: true,
} as const;
type ItemRow = Prisma.AgentLeakTestConversationGetPayload<{ select: typeof ITEM }>;

/**
 * Corre un cambio sobre una conversación de una corrida abierta. La fila de la corrida queda
 * bloqueada para compartir mientras dura: cerrar o descartar esperan, y si ya se cerró o se
 * descartó, el cambio no se hace.
 */
async function onOpenRun(prisma: PrismaClient, itemId: string, change: (tx: Tx, item: ItemRow) => Promise<ReviewResult>): Promise<ReviewResult> {
  return prisma.$transaction(async (tx) => {
    const run = await tx.$queryRaw<Array<{ status: string }>>(Prisma.sql`
      SELECT r."status" FROM "AgentLeakTestRun" r
      WHERE r.id = (SELECT i."runId" FROM "AgentLeakTestConversation" i WHERE i.id = ${itemId})
      FOR SHARE
    `);
    if (run.length !== 1) return { ok: false, code: "not_found" };
    if (run[0].status !== "REVIEW") return { ok: false, code: "run_closed" };
    const item = await tx.agentLeakTestConversation.findUnique({ where: { id: itemId }, select: ITEM });
    if (!item) return { ok: false, code: "not_found" };
    return change(tx, item);
  });
}

const done = (count: number): ReviewResult => (count === 1 ? { ok: true } : { ok: false, code: "conflict" });

/** "Limpia" o "quedó un dato" (con sus marcas). Una conversación se revisa una sola vez. */
export async function reviewLeakTestItem(prisma: PrismaClient, input: { itemId: string; actorUserId: string; body: unknown; now: Date }): Promise<ReviewResult> {
  const parsed = parseReviewInput(input.body);
  if (!parsed.ok) return { ok: false, code: "invalid" };
  return onOpenRun(prisma, input.itemId, async (tx, item) => {
    if (item.review !== null) return { ok: false, code: "conflict" };
    let flags: Flag[] | null = null;
    if (parsed.verdict === "LEAK") {
      const messages = parseStoredMessages(item.messages);
      flags = messages ? buildFlags(parsed.flags, messages) : null;
      if (!flags) return { ok: false, code: "invalid" };
    }
    const r = await tx.agentLeakTestConversation.updateMany({
      where: { id: item.id, review: null },
      data: { review: parsed.verdict, flags: flags ? json(flags) : Prisma.DbNull, reviewedByUserId: input.actorUserId, reviewedAt: input.now },
    });
    return done(r.count);
  });
}

/** Deshace una revisión propia, mientras nadie la haya confirmado. */
export async function undoLeakTestReview(prisma: PrismaClient, input: { itemId: string; actorUserId: string }): Promise<ReviewResult> {
  return onOpenRun(prisma, input.itemId, async (tx, item) => {
    if (item.review === null) return { ok: false, code: "conflict" };
    if (item.reviewedByUserId !== input.actorUserId) return { ok: false, code: "not_yours" };
    if (item.confirmation !== null) return { ok: false, code: "conflict" };
    const r = await tx.agentLeakTestConversation.updateMany({
      where: { id: item.id, review: { not: null }, reviewedByUserId: input.actorUserId, confirmation: null },
      data: { review: null, flags: Prisma.DbNull, reviewedByUserId: null, reviewedAt: null },
    });
    return done(r.count);
  });
}

/** La segunda persona dice con cuáles de las marcas está de acuerdo. Con ninguna, la conversación no cuenta como con dato. */
export async function confirmLeakTestItem(prisma: PrismaClient, input: { itemId: string; actorUserId: string; body: unknown; now: Date }): Promise<ReviewResult> {
  const parsed = parseConfirmInput(input.body);
  if (!parsed.ok) return { ok: false, code: "invalid" };
  return onOpenRun(prisma, input.itemId, async (tx, item) => {
    if (item.review !== "LEAK" || item.confirmation !== null) return { ok: false, code: "conflict" };
    if (item.reviewedByUserId === input.actorUserId) return { ok: false, code: "same_reviewer" };
    const confirmed = confirmedSubset(parseStoredFlags(item.flags), parsed.confirmed);
    if (!confirmed) return { ok: false, code: "invalid" };
    const r = await tx.agentLeakTestConversation.updateMany({
      // Las marcas que se confirman son las de esta revisión y no las de otra posterior.
      where: { id: item.id, review: "LEAK", confirmation: null, reviewedByUserId: item.reviewedByUserId, reviewedAt: item.reviewedAt },
      data: { confirmation: confirmed.length > 0 ? "CONFIRMED" : "REJECTED", confirmedFlags: json(confirmed), confirmedByUserId: input.actorUserId, confirmedAt: input.now },
    });
    return done(r.count);
  });
}

/** Deshace una confirmación propia. */
export async function undoLeakTestConfirmation(prisma: PrismaClient, input: { itemId: string; actorUserId: string }): Promise<ReviewResult> {
  return onOpenRun(prisma, input.itemId, async (tx, item) => {
    if (item.confirmation === null) return { ok: false, code: "conflict" };
    if (item.confirmedByUserId !== input.actorUserId) return { ok: false, code: "not_yours" };
    const r = await tx.agentLeakTestConversation.updateMany({
      where: { id: item.id, confirmation: { not: null }, confirmedByUserId: input.actorUserId },
      data: { confirmation: null, confirmedFlags: Prisma.DbNull, confirmedByUserId: null, confirmedAt: null },
    });
    return done(r.count);
  });
}

// ── Cerrar, descartar y borrar ───────────────────────────────────────────────────────

const STATE = { review: true, confirmation: true, confirmedFlags: true, messageCount: true, stoppedCount: true, filterFailed: true } as const;
type StateRow = Prisma.AgentLeakTestConversationGetPayload<{ select: typeof STATE }>;

const toState = (row: StateRow): ItemState => ({
  review: row.review === "CLEAN" || row.review === "LEAK" ? row.review : null,
  confirmation: row.confirmation === "CONFIRMED" || row.confirmation === "REJECTED" ? row.confirmation : null,
  confirmedFlags: row.confirmation === "CONFIRMED" ? parseStoredFlags(row.confirmedFlags) : [],
  messageCount: row.messageCount, stoppedCount: row.stoppedCount, filterFailed: row.filterFailed,
});

/** Bloquea la fila de la corrida para cambiarla. Espera a que terminen las revisiones en curso. */
async function lockRun(tx: Tx, runId: string): Promise<{ status: string; number: number } | null> {
  const rows = await tx.$queryRaw<Array<{ status: string; number: number }>>(Prisma.sql`
    SELECT r."status", r."number" FROM "AgentLeakTestRun" r WHERE r.id = ${runId} FOR UPDATE
  `);
  return rows[0] ?? null;
}

export type CloseResult = { ok: true } | { ok: false; code: "not_found" | "not_open" | "not_ready" };

/** Cierra la revisión. Solo con todas las conversaciones revisadas y todo lo marcado con su segunda persona. */
export async function closeLeakTestRun(prisma: PrismaClient, input: { runId: string; actorUserId: string; now: Date }): Promise<CloseResult> {
  return prisma.$transaction(async (tx) => {
    const run = await lockRun(tx, input.runId);
    if (!run) return { ok: false, code: "not_found" };
    if (run.status !== "REVIEW") return { ok: false, code: "not_open" };
    const summary = summarizeRun((await tx.agentLeakTestConversation.findMany({ where: { runId: input.runId }, select: STATE })).map(toState));
    if (!summary.readyToClose) return { ok: false, code: "not_ready" };
    await tx.agentLeakTestRun.update({
      where: { id: input.runId },
      data: { status: "CLOSED" satisfies RunStatus, openSlot: null, closedByUserId: input.actorUserId, closedAt: input.now },
    });
    await tx.auditLog.create({
      data: {
        userId: input.actorUserId, action: LEAK_TEST_AUDIT.closed, entity: LEAK_TEST_AUDIT_ENTITY, entityId: input.runId,
        detail: { number: run.number, summary: json(summary) },
      },
    });
    return { ok: true };
  });
}

export type DiscardResult = { ok: true } | { ok: false; code: "not_found" | "not_open" };

/** Descarta una corrida abierta: no cuenta para nada y su texto se vacía en el momento. */
export async function discardLeakTestRun(prisma: PrismaClient, input: { runId: string; actorUserId: string; now: Date }): Promise<DiscardResult> {
  return prisma.$transaction(async (tx) => {
    const run = await lockRun(tx, input.runId);
    if (!run) return { ok: false, code: "not_found" };
    if (run.status !== "REVIEW") return { ok: false, code: "not_open" };
    await tx.agentLeakTestConversation.updateMany({ where: { runId: input.runId }, data: { messages: [] } });
    await tx.agentLeakTestRun.update({
      where: { id: input.runId },
      data: { status: "DISCARDED" satisfies RunStatus, openSlot: null, closedByUserId: input.actorUserId, closedAt: input.now, textPurgedAt: input.now },
    });
    await tx.auditLog.create({
      data: { userId: input.actorUserId, action: LEAK_TEST_AUDIT.discarded, entity: LEAK_TEST_AUDIT_ENTITY, entityId: input.runId, detail: { number: run.number } },
    });
    return { ok: true };
  });
}

const retentionCutoff = (now: Date) => new Date(now.getTime() - TEXT_RETENTION_DAYS * DAY_MS);

/**
 * Vacía el texto filtrado de las corridas cerradas hace 30 días o más. Quedan las cantidades,
 * las marcas y el resultado. Devuelve cuántas corridas vació. Se puede llamar las veces que sea.
 */
export async function purgeExpiredLeakTestText(prisma: PrismaClient, now: Date): Promise<number> {
  const expired = await prisma.agentLeakTestRun.findMany({
    where: { textPurgedAt: null, status: "CLOSED", closedAt: { lte: retentionCutoff(now) } },
    select: { id: true },
  });
  let purged = 0;
  for (const run of expired) {
    const [, marked] = await prisma.$transaction([
      prisma.agentLeakTestConversation.updateMany({ where: { runId: run.id }, data: { messages: [] } }),
      prisma.agentLeakTestRun.updateMany({ where: { id: run.id, textPurgedAt: null }, data: { textPurgedAt: now } }),
    ]);
    purged += marked.count;
  }
  return purged;
}

// ── Leer ─────────────────────────────────────────────────────────────────────────────

const RUN = {
  id: true, number: true, status: true, filterFingerprint: true, knowledgeVersion: true, sampleRequested: true, sampleSize: true,
  windowFrom: true, windowTo: true, startedByUserId: true, startedAt: true, closedByUserId: true, closedAt: true, textPurgedAt: true,
} as const;
type RunRow = Prisma.AgentLeakTestRunGetPayload<{ select: typeof RUN }>;

export interface LeakTestRunInfo extends Omit<RunRow, "status"> {
  status: RunStatus;
  summary: RunSummary;
  verdict: RunVerdict;
  /** La corrida se hizo con el código de filtro y de control de ahora. */
  currentCode: boolean;
  /** Cuándo se vacía el texto. `null` si la corrida sigue abierta o ya se vació. */
  textExpiresAt: Date | null;
}

const statusOf = (value: string): RunStatus => (value === "CLOSED" || value === "DISCARDED" ? value : "REVIEW");

function runInfo(row: RunRow, states: readonly ItemState[]): LeakTestRunInfo {
  const status = statusOf(row.status);
  const summary = summarizeRun(states);
  return {
    ...row, status, summary,
    verdict: runVerdict({ status, filterFingerprint: row.filterFingerprint, sampleRequested: row.sampleRequested, sampleSize: row.sampleSize }, summary, FILTER_FINGERPRINT),
    currentCode: row.filterFingerprint === FILTER_FINGERPRINT,
    textExpiresAt: row.textPurgedAt === null && status === "CLOSED" && row.closedAt ? new Date(row.closedAt.getTime() + TEXT_RETENTION_DAYS * DAY_MS) : null,
  };
}

/** Las corridas, de la más nueva a la más vieja, con sus cantidades. Sin texto. */
export async function listLeakTestRuns(prisma: PrismaClient): Promise<LeakTestRunInfo[]> {
  const runs = await prisma.agentLeakTestRun.findMany({ orderBy: { number: "desc" }, select: { ...RUN, items: { select: STATE } } });
  return runs.map(({ items, ...row }) => runInfo(row, items.map(toState)));
}

/** La regla de paso con el código de ahora (review.ts). */
export async function loadLeakTestGate(prisma: PrismaClient): Promise<LeakTestGate> {
  return leakTestGate((await listLeakTestRuns(prisma)).map((r) => ({ number: r.number, verdict: r.verdict })));
}

const LIST_ITEM = {
  id: true, position: true, conversationId: true, stratum: true, reviewedByUserId: true, confirmedByUserId: true, ...STATE,
} as const;

export interface LeakTestItemInfo {
  id: string;
  position: number;
  conversationId: string;
  stratum: string;
  state: ItemState;
  reviewedByUserId: string | null;
  confirmedByUserId: string | null;
}

/** Una corrida con la lista de sus conversaciones. Sin texto. */
export async function loadLeakTestRun(prisma: PrismaClient, runId: string): Promise<(LeakTestRunInfo & { items: LeakTestItemInfo[] }) | null> {
  const run = await prisma.agentLeakTestRun.findUnique({ where: { id: runId }, select: { ...RUN, items: { orderBy: { position: "asc" }, select: LIST_ITEM } } });
  if (!run) return null;
  const { items, ...row } = run;
  const list = items.map((i): LeakTestItemInfo => ({
    id: i.id, position: i.position, conversationId: i.conversationId, stratum: i.stratum, state: toState(i),
    reviewedByUserId: i.reviewedByUserId, confirmedByUserId: i.confirmedByUserId,
  }));
  return { ...runInfo(row, list.map((i) => i.state)), items: list };
}

export interface LeakTestItemDetail extends LeakTestItemInfo {
  run: { id: string; number: number; status: RunStatus; sampleSize: number };
  /** El texto se puede mostrar: la corrida no se descartó y no pasaron los 30 días. */
  textAvailable: boolean;
  /** `null` si el texto no se puede mostrar o lo guardado no se puede leer. */
  messages: LeakTestMessage[] | null;
  flags: Flag[];
  counts: unknown;
  reviewedAt: Date | null;
  confirmedAt: Date | null;
}

/** Una conversación de una corrida, con su texto filtrado si todavía se puede mostrar. */
export async function loadLeakTestItem(prisma: PrismaClient, input: { runId: string; position: number; now: Date }): Promise<LeakTestItemDetail | null> {
  const row = await prisma.agentLeakTestConversation.findUnique({
    where: { runId_position: { runId: input.runId, position: input.position } },
    select: {
      ...LIST_ITEM, messages: true, flags: true, counts: true, reviewedAt: true, confirmedAt: true,
      run: { select: { id: true, number: true, status: true, sampleSize: true, closedAt: true, textPurgedAt: true } },
    },
  });
  if (!row) return null;
  const status = statusOf(row.run.status);
  const expired = row.run.closedAt !== null && row.run.closedAt.getTime() <= retentionCutoff(input.now).getTime();
  const textAvailable = row.run.textPurgedAt === null && status !== "DISCARDED" && !expired;
  return {
    id: row.id, position: row.position, conversationId: row.conversationId, stratum: row.stratum, state: toState(row),
    reviewedByUserId: row.reviewedByUserId, confirmedByUserId: row.confirmedByUserId,
    run: { id: row.run.id, number: row.run.number, status, sampleSize: row.run.sampleSize },
    textAvailable,
    messages: textAvailable ? parseStoredMessages(row.messages) : null,
    flags: parseStoredFlags(row.flags),
    counts: row.counts, reviewedAt: row.reviewedAt, confirmedAt: row.confirmedAt,
  };
}
