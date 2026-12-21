/**
 * Prueba de fuga con conversaciones reales: las corridas y su revisión.
 *
 * Una corrida toma una muestra de conversaciones, las pasa por el filtro y el control final
 * (evaluate.ts) y guarda el texto YA FILTRADO para que una persona lo revise. No hay modelo ni
 * red: el texto se lee de la base, se filtra en el servidor de la aplicación y lo filtrado
 * vuelve a la base. Nada sale de la plataforma.
 *
 *  - Sobre Conversation, ConversationMessage y Customer es de SOLO LECTURA. Escribe únicamente
 *    en AgentLeakTestRun, AgentLeakTestConversation y AuditLog. De cada conversación lee los
 *    mensajes públicos con texto; las notas internas no se leen.
 *  - Una corrida abierta a la vez: lo garantiza `openSlot` único, no este código.
 *  - Una conversación entra en una sola corrida: lo garantiza `conversationId` único.
 *  - La muestra es de 200 o la corrida no se arma. No hay otra medida.
 *  - Si mientras se arma cambia el conocimiento, o a una conversación le entran mensajes y
 *    pasa el tope, la corrida no se arma: se prueba de nuevo.
 *  - Sin conocimiento cargado no arranca: el filtro no tendría la lista de obras sociales, y el
 *    agente, sin conocimiento, tampoco le manda nada al modelo.
 *  - Si el filtro falla en una sola conversación, la corrida no se arma: es un error a corregir.
 *  - Una corrida vale para el filtro con el que se hizo (identity.ts): el código del filtro y
 *    del control, y la lista de obras sociales.
 *  - Revisar, confirmar, deshacer, cerrar y descartar bloquean la fila de la corrida: no se
 *    puede cerrar mientras alguien revisa, ni revisar una corrida que se está cerrando.
 *  - El texto filtrado se vacía a los 30 días de cerrada la revisión, y enseguida al descartar
 *    (purge.ts). Pasados los 30 días no se devuelve aunque el borrado todavía no haya corrido.
 *
 *  - "Limpia" o "quedó un dato" se aceptan solo si el texto guardado está entero.
 *  - Deshacer un "quedó un dato" o una confirmación queda en auditoría.
 *
 * La autorización la aplica quien llama. Acá no se lee la sesión y no se escribe en ningún
 * registro. La auditoría lleva cantidades e identificadores, nunca texto.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { utcTimestampParam } from "../../call-center/metrics/business-time";
import type { PiiFilterInsurer } from "../core/pii-filter";
import { contentOf } from "../knowledge/schema";
import { KnowledgeInvalidError, loadCurrentKnowledge } from "../knowledge/service";
import { knowledgeSource } from "../knowledge/source";
import { evaluateConversation, leakTestFilterConfig, type LeakTestMessage } from "./evaluate";
import { FILTER_FINGERPRINT } from "./fingerprint";
import { insurersFingerprint, sameIdentity, type FilterIdentity } from "./identity";
import { contactNamesOf, toSnapshotMessages, type StoredMessage } from "./photo";
import { openTextExpiresAt, purgeExpiredLeakTestText, retentionCutoff, textExpiresAt } from "./purge";
import {
  buildFlags, confirmedSubset, gateRun, leakTestGate, parseConfirmInput, parseReviewInput, parseStoredFlags, parseStoredMessages, readItemState,
  sameFlags, summarizeRun, type Flag, type GateRun, type ItemState, type LeakTestGate, type RunStatus, type RunSummary, type RunVerdict,
} from "./review";
import {
  LONG_MESSAGE_CHARS, MAX_CONVERSATION_MESSAGES, SAMPLE_PATTERNS, SAMPLE_SIZE, SAMPLE_WINDOW_DAYS, STRATA, pickSampleFor, requiredSample, samplePlan,
  type Candidate, type SampleSize,
} from "./sample";

export const LEAK_TEST_AUDIT_ENTITY = "AgentLeakTestRun";
export const LEAK_TEST_AUDIT = {
  started: "AGENT_LEAK_TEST_RUN_STARTED", closed: "AGENT_LEAK_TEST_RUN_CLOSED", discarded: "AGENT_LEAK_TEST_RUN_DISCARDED", inconclusive: "AGENT_LEAK_TEST_RUN_INCONCLUSIVE",
  filterFailed: "AGENT_LEAK_TEST_FILTER_FAILED",
  reviewUndone: "AGENT_LEAK_TEST_REVIEW_UNDONE", confirmationUndone: "AGENT_LEAK_TEST_CONFIRMATION_UNDONE",
} as const;

const DAY_MS = 86_400_000;
const OPEN = "OPEN";

const isUniqueViolation = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
const json = (value: unknown) => value as Prisma.InputJsonValue;

// ── El filtro de ahora ───────────────────────────────────────────────────────────────

type CurrentFilter =
  | { ok: true; knowledgeVersion: number; insurers: readonly PiiFilterInsurer[]; identity: FilterIdentity }
  | { ok: false; code: "no_knowledge" | "knowledge_invalid" };

/** El filtro como lo armaría el agente ahora: el código de este despliegue y las obras sociales del conocimiento vigente. */
async function loadCurrentFilter(prisma: PrismaClient): Promise<CurrentFilter> {
  let knowledge;
  try { knowledge = await loadCurrentKnowledge(prisma); }
  catch (e) { if (e instanceof KnowledgeInvalidError) return { ok: false, code: "knowledge_invalid" }; throw e; }
  if (!knowledge) return { ok: false, code: "no_knowledge" };
  const insurers = knowledgeSource(contentOf(knowledge.document), knowledge.number).insurers;
  return { ok: true, knowledgeVersion: knowledge.number, insurers, identity: { code: FILTER_FINGERPRINT, insurers: insurersFingerprint(insurers) } };
}

/** Las dos huellas de ahora. Sin conocimiento vigente no hay lista de obras sociales: ninguna corrida es "de ahora". */
async function currentIdentity(prisma: PrismaClient): Promise<{ code: string; insurers: string | null }> {
  const filter = await loadCurrentFilter(prisma);
  return { code: FILTER_FINGERPRINT, insurers: filter.ok ? filter.identity.insurers : null };
}

// ── Armar una corrida ────────────────────────────────────────────────────────────────

export type StartResult =
  | { ok: true; runId: string; number: number; sampleSize: number }
  /**
   * `not_enough_conversations`: no hay 200 que no hayan estado en otra corrida (o, para la
   * corrida chica, no hay ninguna del grupo de pedido de datos). `filter_failed`:
   * el filtro no se pudo armar para alguna. `busy`: algo cambió mientras se armaba (otra
   * corrida, el conocimiento, mensajes que entraron); no se armó nada y se puede probar de nuevo.
   */
  | { ok: false; code: "no_knowledge" | "knowledge_invalid" | "run_open" | "not_enough_conversations" | "filter_failed" | "busy" };

/**
 * Las conversaciones que pueden entrar, con sus marcas y un orden al azar. Solo lee, y no trae
 * texto. Entra la que tiene un mensaje del cliente dentro de la ventana; las marcas miran todo
 * su historial hasta el final de la ventana, que es lo que después se filtra.
 */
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
    WHERE NOT m."isPrivate" AND m.body IS NOT NULL AND m."sentAt" <= ${utcTimestampParam(input.to)}::timestamp
      AND NOT EXISTS (SELECT 1 FROM "AgentLeakTestConversation" used WHERE used."conversationId" = m."conversationId")
    GROUP BY m."conversationId"
    HAVING count(*) <= ${MAX_CONVERSATION_MESSAGES}
  `);
}

/**
 * Arma una corrida. `evaluate` es el filtro y el control final: siempre los del agente, salvo
 * en la prueba que comprueba qué pasa cuando fallan.
 */
export async function startLeakTestRun(
  prisma: PrismaClient, input: { actorUserId: string; now: Date; seed?: string; sampleSize?: SampleSize },
  evaluate: typeof evaluateConversation = evaluateConversation,
): Promise<StartResult> {
  // El tamaño se elige al armarla (sample.ts): 200 de los cinco grupos, o hasta 20 del grupo de pedido de datos.
  const plan = samplePlan(input.sampleSize ?? SAMPLE_SIZE);
  await purgeExpiredLeakTestText(prisma, input.now);

  const filter = await loadCurrentFilter(prisma);
  if (!filter.ok) return filter;
  const { insurers } = filter;

  const openRun = () => prisma.agentLeakTestRun.findUnique({ where: { openSlot: OPEN }, select: { id: true } });
  if (await openRun()) return { ok: false, code: "run_open" };

  const from = new Date(input.now.getTime() - SAMPLE_WINDOW_DAYS * DAY_MS);
  const candidates = await loadCandidates(prisma, {
    from, to: input.now, seed: input.seed ?? crypto.randomUUID(),
    // Para repartir la muestra alcanza con buscar el nombre tal cual, en minúsculas.
    insurerNames: [...new Set(insurers.flatMap((i) => i.names).map((name) => name.trim().toLowerCase()).filter((name) => name.length >= 4))],
  });
  const picked = pickSampleFor(candidates, plan.size);
  // La de 200 con menos de 200 no podría pasar, y gastaría conversaciones que después hacen falta.
  // La chica se arma con las que haya de su grupo; sin ninguna, no.
  if (picked.length < plan.minimum) return { ok: false, code: "not_enough_conversations" };

  const ids = picked.map((p) => p.id);
  const [conversations, messages] = await Promise.all([
    prisma.conversation.findMany({ where: { id: { in: ids } }, select: { id: true, customer: { select: { displayName: true } } } }),
    // Lo mismo que contó la búsqueda: mensajes públicos con texto, hasta el final de la ventana.
    // Las notas internas no se leen: el filtro las saltea antes de mirar nada (core/pii-filter.ts).
    prisma.conversationMessage.findMany({
      where: { conversationId: { in: ids }, isPrivate: false, body: { not: null }, sentAt: { lte: input.now } },
      select: { id: true, conversationId: true, author: true, isPrivate: true, body: true, sentAt: true, createdAt: true },
    }),
  ]);
  const displayNameOf = new Map(conversations.map((c) => [c.id, c.customer.displayName]));
  const messagesOf = new Map<string, StoredMessage[]>();
  for (const m of messages) messagesOf.set(m.conversationId, [...(messagesOf.get(m.conversationId) ?? []), m]);

  // La búsqueda dejó afuera las que pasan el tope, pero entre la búsqueda y esta lectura pueden
  // haber entrado mensajes. Una revisión admite, como mucho, una marca por mensaje hasta el tope.
  if ([...messagesOf.values()].some((own) => own.length > MAX_CONVERSATION_MESSAGES)) return { ok: false, code: "busy" };

  const failed: string[] = [];
  const rows = picked.flatMap((p) => {
    const own = messagesOf.get(p.id);
    if (!displayNameOf.has(p.id) || !own) return [];
    const evaluation = evaluate(toSnapshotMessages(own), leakTestFilterConfig(insurers, contactNamesOf(displayNameOf.get(p.id) ?? null)));
    if (!evaluation.ok) { failed.push(p.id); return []; }
    if (evaluation.messages.length === 0) return [];
    return [{
      conversationId: p.id, stratum: p.stratum, messages: json(evaluation.messages), messageCount: evaluation.messages.length,
      stoppedCount: evaluation.stoppedCount, counts: json({ replaced: evaluation.replaced, omitted: evaluation.omitted }),
    }];
  }).map((row, i) => ({ ...row, position: i + 1 }));

  if (failed.length > 0) {
    // El agente, en ese caso, no le manda nada al modelo; pero una corrida donde el filtro falla
    // no prueba nada. Quedan anotadas cuáles fueron, para poder corregirlo. Sin texto.
    await prisma.auditLog.create({
      data: {
        userId: input.actorUserId, action: LEAK_TEST_AUDIT.filterFailed, entity: LEAK_TEST_AUDIT_ENTITY,
        detail: { failed: failed.length, sample: picked.length, filterFingerprint: FILTER_FINGERPRINT, conversationIds: failed.slice(0, 20) },
      },
    });
    return { ok: false, code: "filter_failed" };
  }
  // Una conversación que se borró entre la búsqueda y la lectura.
  if (rows.length < plan.minimum) return { ok: false, code: "not_enough_conversations" };

  try {
    return await prisma.$transaction(async (tx) => {
      // Si alguien cargó otra versión del conocimiento desde que se leyó la lista de obras
      // sociales, lo filtrado ya no es "con el filtro de ahora": la corrida nacería vieja.
      const knowledgeNow = await tx.agentKnowledgeVersion.findFirst({ orderBy: { number: "desc" }, select: { number: true } });
      if (knowledgeNow?.number !== filter.knowledgeVersion) return { ok: false as const, code: "busy" as const };
      const last = await tx.agentLeakTestRun.findFirst({ orderBy: { number: "desc" }, select: { number: true } });
      const run = await tx.agentLeakTestRun.create({
        data: {
          number: (last?.number ?? 0) + 1, openSlot: OPEN, status: "REVIEW" satisfies RunStatus,
          filterFingerprint: filter.identity.code, insurersFingerprint: filter.identity.insurers, knowledgeVersion: filter.knowledgeVersion,
          sampleRequested: plan.size, sampleSize: rows.length, windowFrom: from, windowTo: input.now,
          startedByUserId: input.actorUserId, startedAt: input.now,
          items: { createMany: { data: rows } },
        },
        select: { id: true, number: true },
      });
      await tx.auditLog.create({
        data: {
          userId: input.actorUserId, action: LEAK_TEST_AUDIT.started, entity: LEAK_TEST_AUDIT_ENTITY, entityId: run.id,
          detail: {
            number: run.number, knowledgeVersion: filter.knowledgeVersion, filterFingerprint: filter.identity.code,
            insurersFingerprint: filter.identity.insurers, sampleRequested: plan.size, sampleSize: rows.length,
            byStratum: Object.fromEntries(STRATA.map((s) => [s, rows.filter((r) => r.stratum === s).length])),
          },
        },
      });
      return { ok: true as const, runId: run.id, number: run.number, sampleSize: rows.length };
    }, { timeout: 30_000 });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    // Otra persona armó una corrida en el medio. Si sigue abierta, es esa la que hay que
    // revisar; si no, alguna conversación de esta muestra ya quedó en la otra.
    return { ok: false, code: (await openRun()) ? "run_open" : "busy" };
  }
}

// ── Revisar ──────────────────────────────────────────────────────────────────────────

export type ReviewResult =
  | { ok: true }
  /** `conflict`: la conversación ya no está como cuando se la miró (otra persona la revisó, la confirmó o la deshizo). */
  | { ok: false; code: "invalid" | "not_found" | "run_closed" | "conflict" | "same_reviewer" | "not_yours" };

type Tx = Prisma.TransactionClient;
const ITEM = {
  id: true, runId: true, position: true, review: true, flags: true, reviewedByUserId: true, reviewedAt: true, confirmation: true, confirmedFlags: true,
  confirmedByUserId: true, messages: true, messageCount: true, run: { select: { number: true } },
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

/** El texto guardado de una conversación, si está entero: se lee, no está vacío y tiene los mensajes que dice tener. */
export function wholeStoredText(messages: unknown, messageCount: number): LeakTestMessage[] | null {
  const parsed = parseStoredMessages(messages);
  return parsed && parsed.length > 0 && parsed.length === messageCount ? parsed : null;
}
const wholeText = (item: ItemRow) => wholeStoredText(item.messages, item.messageCount);

/** "Limpia" o "quedó un dato" (con sus marcas). Una conversación se revisa una sola vez. */
export async function reviewLeakTestItem(prisma: PrismaClient, input: { itemId: string; actorUserId: string; body: unknown; now: Date }): Promise<ReviewResult> {
  const parsed = parseReviewInput(input.body);
  if (!parsed.ok) return { ok: false, code: "invalid" };
  return onOpenRun(prisma, input.itemId, async (tx, item) => {
    if (item.review !== null) return { ok: false, code: "conflict" };
    // Sin el texto entero no hay qué revisar: ni "limpia" ni "quedó un dato".
    const messages = wholeText(item);
    if (!messages) return { ok: false, code: "invalid" };
    let flags: Flag[] | null = null;
    if (parsed.verdict === "LEAK") {
      flags = buildFlags(parsed.flags, messages);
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
    // Sacar un "quedó un dato" queda anotado. Una "limpia" deshecha no: no había nada marcado.
    if (r.count === 1 && item.review === "LEAK") {
      await tx.auditLog.create({
        data: {
          userId: input.actorUserId, action: LEAK_TEST_AUDIT.reviewUndone, entity: LEAK_TEST_AUDIT_ENTITY, entityId: item.runId,
          detail: { number: item.run.number, position: item.position, was: "LEAK", marks: parseStoredFlags(item.flags)?.length ?? null },
        },
      });
    }
    return done(r.count);
  });
}

/**
 * La segunda persona dice con cuáles de las marcas está de acuerdo. Con ninguna, la conversación
 * no cuenta como con dato. Manda también las marcas que tenía en pantalla: si quien revisó
 * cambió su revisión mientras tanto, no se confirma ni se descarta nada.
 */
export async function confirmLeakTestItem(prisma: PrismaClient, input: { itemId: string; actorUserId: string; body: unknown; now: Date }): Promise<ReviewResult> {
  const parsed = parseConfirmInput(input.body);
  if (!parsed.ok) return { ok: false, code: "invalid" };
  return onOpenRun(prisma, input.itemId, async (tx, item) => {
    if (item.review !== "LEAK" || item.confirmation !== null) return { ok: false, code: "conflict" };
    if (item.reviewedByUserId === input.actorUserId) return { ok: false, code: "same_reviewer" };
    const flags = parseStoredFlags(item.flags);
    if (!flags || flags.length === 0) return { ok: false, code: "invalid" };
    if (!sameFlags(flags, parsed.seen)) return { ok: false, code: "conflict" };
    const confirmed = confirmedSubset(flags, parsed.confirmed);
    if (!confirmed) return { ok: false, code: "invalid" };
    const r = await tx.agentLeakTestConversation.updateMany({
      // Las marcas que se confirman son las de esta revisión y no las de otra posterior.
      where: { id: item.id, review: "LEAK", confirmation: null, reviewedByUserId: item.reviewedByUserId, reviewedAt: item.reviewedAt },
      data: { confirmation: confirmed.length > 0 ? "CONFIRMED" : "REJECTED", confirmedFlags: json(confirmed), confirmedByUserId: input.actorUserId, confirmedAt: input.now },
    });
    return done(r.count);
  });
}

/** Deshace una confirmación propia. La conversación vuelve a quedar marcada y sin confirmar; queda anotado. */
export async function undoLeakTestConfirmation(prisma: PrismaClient, input: { itemId: string; actorUserId: string }): Promise<ReviewResult> {
  return onOpenRun(prisma, input.itemId, async (tx, item) => {
    if (item.confirmation === null) return { ok: false, code: "conflict" };
    if (item.confirmedByUserId !== input.actorUserId) return { ok: false, code: "not_yours" };
    const r = await tx.agentLeakTestConversation.updateMany({
      where: { id: item.id, confirmation: { not: null }, confirmedByUserId: input.actorUserId },
      data: { confirmation: null, confirmedFlags: Prisma.DbNull, confirmedByUserId: null, confirmedAt: null },
    });
    if (r.count === 1) {
      await tx.auditLog.create({
        data: {
          userId: input.actorUserId, action: LEAK_TEST_AUDIT.confirmationUndone, entity: LEAK_TEST_AUDIT_ENTITY, entityId: item.runId,
          detail: { number: item.run.number, position: item.position, was: item.confirmation, marks: parseStoredFlags(item.confirmedFlags)?.length ?? null },
        },
      });
    }
    return done(r.count);
  });
}

// ── Cerrar, descartar y borrar ───────────────────────────────────────────────────────

const STATE = {
  review: true, flags: true, reviewedByUserId: true, confirmation: true, confirmedFlags: true, confirmedByUserId: true, messageCount: true, stoppedCount: true,
} as const;
type StateRow = Prisma.AgentLeakTestConversationGetPayload<{ select: typeof STATE }>;

const toState = (row: StateRow): ItemState => readItemState(row);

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
    // Si ya había vencido estando abierta (30 días desde la captura), cerrarla no le da otros 30 días al
    // texto: se vacía en este mismo paso, con la corrida tomada.
    const started = await tx.agentLeakTestRun.findUnique({ where: { id: input.runId }, select: { startedAt: true, textPurgedAt: true } });
    const expiredOpen = started !== null && started.textPurgedAt === null && started.startedAt.getTime() <= retentionCutoff(input.now).getTime();
    await tx.agentLeakTestRun.update({
      where: { id: input.runId },
      data: { status: "CLOSED" satisfies RunStatus, openSlot: null, closedByUserId: input.actorUserId, closedAt: input.now, ...(expiredOpen ? { textPurgedAt: input.now } : {}) },
    });
    if (expiredOpen) await tx.agentLeakTestConversation.updateMany({ where: { runId: input.runId }, data: { messages: [] } });
    await tx.auditLog.create({
      data: {
        userId: input.actorUserId, action: LEAK_TEST_AUDIT.closed, entity: LEAK_TEST_AUDIT_ENTITY, entityId: input.runId,
        detail: { number: run.number, summary: json(summary) },
      },
    });
    return { ok: true };
  });
}

export type InconclusiveResult = { ok: true } | { ok: false; code: "not_found" | "not_open" | "not_expired" | "ready_to_close" };

/**
 * Cierra como inconclusa una corrida que venció abierta (30 días desde la captura): su texto ya
 * no se puede leer, así que lo que faltaba revisar o confirmar no se puede terminar, y con algo
 * marcado tampoco se puede descartar. Sin esto quedaba ocupando el lugar de la corrida abierta.
 * No aprueba nunca, las marcas quedan guardadas, y si había algo marcado sin confirmar la
 * compuerta pide una corrida posterior (review.ts). Mientras el texto está, no se puede usar.
 */
export async function closeLeakTestRunInconclusive(prisma: PrismaClient, input: { runId: string; actorUserId: string; now: Date }): Promise<InconclusiveResult> {
  return prisma.$transaction(async (tx) => {
    const run = await lockRun(tx, input.runId);
    if (!run) return { ok: false, code: "not_found" };
    if (run.status !== "REVIEW") return { ok: false, code: "not_open" };
    const stored = await tx.agentLeakTestRun.findUnique({ where: { id: input.runId }, select: { startedAt: true, textPurgedAt: true } });
    if (stored === null) return { ok: false, code: "not_found" };
    if (stored.textPurgedAt === null && stored.startedAt.getTime() > retentionCutoff(input.now).getTime()) return { ok: false, code: "not_expired" };
    const summary = summarizeRun((await tx.agentLeakTestConversation.findMany({ where: { runId: input.runId }, select: STATE })).map(toState));
    // Con todo revisado y confirmado no es inconclusa: se cierra con su resultado.
    if (summary.readyToClose) return { ok: false, code: "ready_to_close" };
    await tx.agentLeakTestConversation.updateMany({ where: { runId: input.runId }, data: { messages: [] } });
    await tx.agentLeakTestRun.update({
      where: { id: input.runId },
      data: { status: "INCONCLUSIVE" satisfies RunStatus, openSlot: null, closedByUserId: input.actorUserId, closedAt: input.now, textPurgedAt: stored.textPurgedAt ?? input.now },
    });
    await tx.auditLog.create({
      data: {
        userId: input.actorUserId, action: LEAK_TEST_AUDIT.inconclusive, entity: LEAK_TEST_AUDIT_ENTITY, entityId: input.runId,
        detail: { number: run.number, summary: json(summary) },
      },
    });
    return { ok: true };
  });
}

/** `pending_marks`: hay algo marcado que la segunda persona todavía no confirmó ni descartó. */
export type DiscardResult = { ok: true } | { ok: false; code: "not_found" | "not_open" | "pending_marks" };

/**
 * Descarta una corrida abierta. Su texto se vacía en el momento y sus conversaciones no vuelven
 * a entrar en otra corrida. No sirve para esconder un dato: con algo marcado y sin confirmar no
 * se puede descartar, y un dato ya confirmado sigue contando en contra después (review.ts).
 */
export async function discardLeakTestRun(prisma: PrismaClient, input: { runId: string; actorUserId: string; now: Date }): Promise<DiscardResult> {
  return prisma.$transaction(async (tx) => {
    const run = await lockRun(tx, input.runId);
    if (!run) return { ok: false, code: "not_found" };
    if (run.status !== "REVIEW") return { ok: false, code: "not_open" };
    if (await tx.agentLeakTestConversation.count({ where: { runId: input.runId, review: "LEAK", confirmation: null } }) > 0) return { ok: false, code: "pending_marks" };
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

// ── Leer ─────────────────────────────────────────────────────────────────────────────

const RUN = {
  id: true, number: true, status: true, filterFingerprint: true, insurersFingerprint: true, knowledgeVersion: true, sampleRequested: true, sampleSize: true,
  windowFrom: true, windowTo: true, startedByUserId: true, startedAt: true, closedByUserId: true, closedAt: true, textPurgedAt: true,
} as const;
type RunRow = Prisma.AgentLeakTestRunGetPayload<{ select: typeof RUN }>;

export interface LeakTestRunInfo extends Omit<RunRow, "status"> {
  status: RunStatus;
  summary: RunSummary;
  verdict: RunVerdict;
  /** Lo que la regla de paso mira de esta corrida (review.ts). */
  gate: GateRun;
  /** La corrida se hizo con el filtro de ahora: mismo código de filtro y de control, misma lista de obras sociales. */
  current: boolean;
  /** Cuándo se vacía el texto. `null` si la corrida sigue abierta o ya se vació. */
  textExpiresAt: Date | null;
}

const statusOf = (value: string): RunStatus => (value === "CLOSED" || value === "DISCARDED" || value === "INCONCLUSIVE" ? value : "REVIEW");

function runInfo(row: RunRow, items: ReadonlyArray<{ state: ItemState; stratum: string }>, now: { code: string; insurers: string | null }): LeakTestRunInfo {
  const status = statusOf(row.status);
  const summary = summarizeRun(items.map((i) => i.state));
  const required = requiredSample(row.sampleRequested);
  const only = samplePlan(required as SampleSize).only;
  const offGroup = only === null ? 0 : items.filter((i) => i.stratum !== only).length;
  const current = sameIdentity({ code: row.filterFingerprint, insurers: row.insurersFingerprint }, now);
  // La medida la pone la regla: 20 para una corrida chica, 200 para cualquier otra (sample.ts).
  const gate = gateRun(row.number, { status, current, sampleSize: row.sampleSize, offGroup }, summary, required);
  return {
    ...row, status, summary, current, gate, verdict: gate.verdict,
    textExpiresAt: row.textPurgedAt !== null ? null : status === "CLOSED" && row.closedAt ? textExpiresAt(row.closedAt) : status === "REVIEW" ? openTextExpiresAt(row.startedAt) : null,
  };
}

async function runsFor(prisma: PrismaClient, now: { code: string; insurers: string | null }): Promise<LeakTestRunInfo[]> {
  const runs = await prisma.agentLeakTestRun.findMany({ orderBy: { number: "desc" }, select: { ...RUN, items: { select: { ...STATE, stratum: true } } } });
  return runs.map(({ items, ...row }) => runInfo(row, items.map((i) => ({ state: toState(i), stratum: i.stratum })), now));
}

/** Las corridas, de la más nueva a la más vieja, con sus cantidades. Sin texto. */
export async function listLeakTestRuns(prisma: PrismaClient): Promise<LeakTestRunInfo[]> {
  return runsFor(prisma, await currentIdentity(prisma));
}

/** La regla de paso con el código de ahora (review.ts). */
export async function loadLeakTestGate(prisma: PrismaClient): Promise<LeakTestGate> {
  return (await loadLeakTestGateNow(prisma)).gate;
}

/**
 * La regla de paso, y el filtro para el que se evaluó: el código de ahora y la lista de obras
 * sociales vigente en ESA lectura. Quien va a usar otra lista puede ver que no es la aprobada.
 */
export async function loadLeakTestGateNow(prisma: PrismaClient): Promise<{ gate: LeakTestGate; identity: { code: string; insurers: string | null } }> {
  const identity = await currentIdentity(prisma);
  return { gate: leakTestGate((await runsFor(prisma, identity)).map((r) => r.gate)), identity };
}

const LIST_ITEM = { id: true, position: true, conversationId: true, stratum: true, ...STATE } as const;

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
  return { ...runInfo(row, list, await currentIdentity(prisma)), items: list };
}

export interface LeakTestItemDetail extends LeakTestItemInfo {
  run: { id: string; number: number; status: RunStatus; sampleSize: number };
  /** El texto sigue guardado y vigente: la corrida no se descartó y no pasaron los 30 días. */
  textAvailable: boolean;
  /** `null` si el texto no está vigente, no se pidió, o lo guardado no se puede leer o no está entero. */
  messages: LeakTestMessage[] | null;
  flags: Flag[];
  counts: unknown;
  reviewedAt: Date | null;
  confirmedAt: Date | null;
}

const ITEM_DETAIL = {
  ...LIST_ITEM, counts: true, reviewedAt: true, confirmedAt: true,
  run: { select: { id: true, number: true, status: true, sampleSize: true, startedAt: true, closedAt: true, textPurgedAt: true } },
} as const;

/**
 * Una conversación de una corrida. Con `includeText`, trae su texto filtrado si todavía está
 * vigente; sin eso, el texto no se lee de la base (una versión de prueba no lo muestra).
 */
export async function loadLeakTestItem(
  prisma: PrismaClient, input: { runId: string; position: number; now: Date; includeText: boolean },
): Promise<LeakTestItemDetail | null> {
  const where = { runId_position: { runId: input.runId, position: input.position } };
  const row = await prisma.agentLeakTestConversation.findUnique({ where, select: ITEM_DETAIL });
  if (!row) return null;
  const status = statusOf(row.run.status);
  // Vence a los 30 días de cerrada; si sigue abierta, a los 30 días de capturada (revisión del 13/12).
  const cutoff = retentionCutoff(input.now).getTime();
  const expired = (row.run.closedAt !== null && row.run.closedAt.getTime() <= cutoff) || (status === "REVIEW" && row.run.startedAt.getTime() <= cutoff);
  const textAvailable = row.run.textPurgedAt === null && status !== "DISCARDED" && status !== "INCONCLUSIVE" && !expired;
  const stored = textAvailable && input.includeText
    ? await prisma.agentLeakTestConversation.findUnique({ where, select: { messages: true } })
    : null;
  return {
    id: row.id, position: row.position, conversationId: row.conversationId, stratum: row.stratum, state: toState(row),
    reviewedByUserId: row.reviewedByUserId, confirmedByUserId: row.confirmedByUserId,
    run: { id: row.run.id, number: row.run.number, status, sampleSize: row.run.sampleSize },
    textAvailable,
    messages: stored ? wholeStoredText(stored.messages, row.messageCount) : null,
    flags: parseStoredFlags(row.flags) ?? [],
    counts: row.counts, reviewedAt: row.reviewedAt, confirmedAt: row.confirmedAt,
  };
}
