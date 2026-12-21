/**
 * Evaluación offline: armar una corrida.
 *
 * Elige la muestra, corta cada conversación antes del primer mensaje de un operador, la pasa
 * por el filtro y el control final, y guarda el texto YA FILTRADO. No llama al modelo.
 *
 *  - Sobre Conversation, ConversationMessage y Customer es de SOLO LECTURA. Escribe únicamente
 *    en AgentEvalRun, AgentEvalCase y AuditLog.
 *  - No se arma si la regla de paso de la prueba de fuga no se cumple con el filtro y el
 *    conocimiento de ahora.
 *  - Una corrida abierta a la vez: lo garantiza `openSlot` único.
 *  - Una conversación entra en una sola corrida de evaluación: `conversationId` único.
 *  - La muestra sale de las cuatro semanas completas anteriores a la semana reservada (plan.ts).
 *  - Si el filtro falla en una conversación, la corrida no se arma.
 *
 * La autorización la aplica quien llama. La auditoría lleva cantidades e identificadores,
 * nunca texto.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { isWithinHours, utcTimestampParam, type DayRanges } from "../../call-center/metrics/business-time";
import { DEFAULT_PRESCRIPTION_DOMAINS, HOME_DELIVERY_OPTION, MENU_CLOSING_PREFIX, MENU_LEAVE_ORDER_OPTIONS, MENU_ORDER_OPTION, PICKUP_OPTION, prescriptionLinkRegex } from "../core/gate-patterns";
import type { PiiFilterInsurer } from "../core/pii-filter";
import { activePromotions, contentOf, type KnowledgeContent } from "../knowledge/schema";
import { KnowledgeInvalidError, loadCurrentKnowledge } from "../knowledge/service";
import { knowledgeSource } from "../knowledge/source";
import { evaluateConversation, leakTestFilterConfig, type LeakTestMessage } from "../leak-test/evaluate";
import { FILTER_FINGERPRINT } from "../leak-test/fingerprint";
import { insurersFingerprint } from "../leak-test/identity";
import { contactNamesOf } from "../leak-test/photo";
import { loadLeakTestGateNow } from "../leak-test/service";
import { cutConversation, frameOf, type Cut, type EvalFrame, type EvalStoredMessage } from "./cut";
import { modelFingerprint } from "./model-config";
import { PLANS, RUN_CAP_MICRO_USD, evalWindows, pickEvalSample, type EvalCandidate, type EvalKind, type FlaggedGroup, type QuotaResult } from "./plan";
import { leakMarkBlocks, type RunStatus } from "./state";

export const EVAL_AUDIT_ENTITY = "AgentEvalRun";
export const EVAL_AUDIT = {
  started: "AGENT_EVAL_RUN_STARTED", filterFailed: "AGENT_EVAL_FILTER_FAILED", stopped: "AGENT_EVAL_RUN_STOPPED",
  closed: "AGENT_EVAL_RUN_CLOSED", discarded: "AGENT_EVAL_RUN_DISCARDED", resolved: "AGENT_EVAL_CASE_RESOLVED",
} as const;

export const OPEN = "OPEN";
/** Una conversación con más mensajes que esto no entra en la muestra (el mismo tope de la prueba de fuga). */
export const MAX_CONVERSATION_MESSAGES = 1000;
/** Cuántos mensajes posteriores al corte se guardan para mostrar qué hizo el operador. */
export const MAX_AFTER_MESSAGES = 12;

const isUniqueViolation = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
const json = (value: unknown) => value as Prisma.InputJsonValue;

/** Búsquedas gruesas, en la notación de Postgres. Sirven para repartir la muestra y nada más. */
export const EVAL_PATTERNS = {
  insurerWords: "\\m(obra social|prepaga|afiliad[oa]|credencial|carnet|cobertura)\\M",
  promo: "\\m(promo|promos|promoci[oó]n|promociones|descuentos?|ofertas?|2x1|3x2)\\M",
  claim: "\\m(reclamo|queja|nunca (me )?(lleg[oó]|respond)|no (me )?lleg[oó]|me cobraron|mal(a)? atenci[oó]n|devoluci[oó]n|devolver|estafa)\\M",
  correction: "\\mno,? mejor\\M|\\mperd[oó]n,? (era|eran|quise)\\M|\\mme equivoqu[eé]\\M|\\men realidad (era|eran|quer[ií]a)\\M|\\mcambi[aá]me\\M",
  prescriptionLink: prescriptionLinkRegex(DEFAULT_PRESCRIPTION_DOMAINS),
  /** Pregunta por algo que está en la planilla: horarios, obras sociales, servicios, envíos, medios de pago (17/12). */
  info: "\\m(horarios?|a qu[eé] hora|hasta qu[eé] hora|abren|abiert[oa]s?|cierran|atienden|env[ií]os?|env[ií]an|(a|al) domicilio|delivery|trabajan con|aceptan|toman|reciben|convenio|inyecci[oó]n(es)?|inyectables?|vacunas?|vacunan|vacunatorio|tom(an|ar) la presi[oó]n|medios? de pago|cuotas|tarjetas?|tienda online)\\M",
} as const;

/** Las opciones del menú que se tocan: no son una pregunta del cliente. */
const MENU_TAPS: string[] = [MENU_ORDER_OPTION, HOME_DELIVERY_OPTION, PICKUP_OPTION, ...MENU_LEAVE_ORDER_OPTIONS];

// ── Las condiciones ──────────────────────────────────────────────────────────────────

export interface EvalConditions {
  filterFingerprint: string;
  insurersFingerprint: string;
  knowledgeVersion: number;
  modelFingerprint: string;
}

export type CurrentConditions =
  | { ok: true; conditions: EvalConditions; insurers: readonly PiiFilterInsurer[]; content: KnowledgeContent; leakRun: number }
  | { ok: false; code: "no_knowledge" | "knowledge_invalid" | "leak_gate" };

/**
 * ¿La prueba de fuga permite mandar conversaciones reales al modelo, con el filtro de ahora?
 * La regla de paso (leak-test/review.ts) y, además, que no haya una fuga marcada en una evaluación
 * después de que empezó la prueba vigente (revisión del 13/12, M4). La usan la evaluación y el
 * agente sobre conversaciones reales: es una sola regla. Si la base falla, tira.
 *
 * `used`: la huella de la lista de obras sociales que quien pregunta le va a pasar al filtro
 * (`null`: no tiene ninguna). Con eso, la aprobación vale solo si esa lista es la misma con la que
 * se evaluó la regla de paso: una lista leída un instante antes, que ya no es la vigente, no pasa.
 */
export async function loadLeakClearance(prisma: PrismaClient, used?: { insurers: string | null }): Promise<{ ok: true; runNumber: number } | { ok: false }> {
  const { gate, identity } = await loadLeakTestGateNow(prisma);
  if (!gate.ok) return { ok: false };
  if (used !== undefined && (used.insurers === null || used.insurers !== identity.insurers)) return { ok: false };
  // La marca detiene la corrida en el acto, así que su hora es la de la detención.
  const marked = await prisma.agentEvalRun.findMany({ where: { stopReason: "LEAK_MARKED" }, select: { closedAt: true } });
  if (marked.length > 0) {
    const leakTest = await prisma.agentLeakTestRun.findUnique({ where: { number: gate.runNumber }, select: { startedAt: true } });
    if (leakMarkBlocks(marked.map((r) => r.closedAt), leakTest?.startedAt ?? null)) return { ok: false };
  }
  return { ok: true, runNumber: gate.runNumber };
}

/** Con qué se evaluaría ahora: el filtro, el conocimiento, las instrucciones, y si la prueba de fuga lo permite. */
export async function loadCurrentConditions(prisma: PrismaClient, style?: "redactado"): Promise<CurrentConditions> {
  let knowledge;
  try { knowledge = await loadCurrentKnowledge(prisma); }
  catch (e) { if (e instanceof KnowledgeInvalidError) return { ok: false, code: "knowledge_invalid" }; throw e; }
  if (!knowledge) return { ok: false, code: "no_knowledge" };
  // La prueba de fuga, y que no haya una fuga marcada después de que empezó. Se comprueba al armar y antes de cada tanda.
  const gate = await loadLeakClearance(prisma);
  if (!gate.ok) return { ok: false, code: "leak_gate" };
  const content = contentOf(knowledge.document);
  const insurers = knowledgeSource(content, knowledge.number).insurers;
  return {
    ok: true, insurers, content, leakRun: gate.runNumber,
    conditions: { filterFingerprint: FILTER_FINGERPRINT, insurersFingerprint: insurersFingerprint(insurers), knowledgeVersion: knowledge.number, modelFingerprint: modelFingerprint(style) },
  };
}

// ── La muestra ───────────────────────────────────────────────────────────────────────

export interface CandidateRow {
  id: string; order: string; lastAt: Date;
  closed: boolean; delivery: boolean; pickup: boolean; insurer: boolean; promo: boolean;
  /** El cliente nombró una promoción en cualquier momento de la conversación, también después de que escribió un operador. */
  promoAny: boolean;
  claim: boolean; claimFirst: boolean; correction: boolean; fragmented: boolean; attachment: boolean;
  /** Preguntó por algo que está en la planilla. Tocar una opción del menú no cuenta. */
  info: boolean;
}

/**
 * Las conversaciones que pueden entrar, con sus marcas y un orden al azar. Solo lee, y no trae
 * texto. Entra la resuelta cuyo primer mensaje del cliente cae en la ventana. Las marcas miran
 * solo lo anterior al primer mensaje público de un operador: lo que va a ver el agente.
 */
async function loadCandidates(prisma: PrismaClient, input: { from: Date; to: Date; seed: string; insurerNames: string[] }): Promise<CandidateRow[]> {
  return prisma.$queryRaw<CandidateRow[]>(candidatesQuery(input));
}

export function candidatesQuery(input: { from: Date; to: Date; seed: string; insurerNames: string[] }): Prisma.Sql {
  const order = Prisma.sql`ORDER BY m."sentAt", m."createdAt", m.id`;
  return Prisma.sql`
    WITH active AS (
      SELECT m."conversationId" AS id
      FROM "ConversationMessage" m
      JOIN "Conversation" c ON c.id = m."conversationId"
      WHERE c.status = 'RESUELTA' AND m.author = 'CUSTOMER' AND NOT m."isPrivate"
        AND NOT EXISTS (SELECT 1 FROM "AgentEvalCase" used WHERE used."conversationId" = m."conversationId")
      GROUP BY m."conversationId"
      HAVING min(m."sentAt") >= ${utcTimestampParam(input.from)}::timestamp AND min(m."sentAt") < ${utcTimestampParam(input.to)}::timestamp
    ), sized AS (
      SELECT a.id FROM active a JOIN "ConversationMessage" m ON m."conversationId" = a.id
      GROUP BY a.id HAVING count(*) <= ${MAX_CONVERSATION_MESSAGES}
    ), op AS (
      -- El primer mensaje público de un operador, con el mismo orden que usa el corte (cut.ts).
      SELECT DISTINCT ON (m."conversationId") m."conversationId" AS id, m."sentAt" AS at, m."createdAt" AS created, m.id AS mid
      FROM "ConversationMessage" m JOIN sized s ON s.id = m."conversationId"
      WHERE m.author = 'OPERATOR' AND NOT m."isPrivate"
      ORDER BY m."conversationId", m."sentAt", m."createdAt", m.id
    ), pre AS (
      SELECT m."conversationId" AS id, m.author, m.body, m."sentAt",
        (m."mediaType" IS NOT NULL OR m."mediaUrl" IS NOT NULL OR EXISTS (SELECT 1 FROM "ConversationAttachment" f WHERE f."messageId" = m.id)) AS has_file,
        row_number() OVER (PARTITION BY m."conversationId", m.author ${order}) AS nth,
        -- Los dos mensajes anteriores de la conversación, sean de quien sean: para ver tres seguidos del cliente.
        lag(m.author, 1) OVER (PARTITION BY m."conversationId" ${order}) AS prev_author,
        lag(m.author, 2) OVER (PARTITION BY m."conversationId" ${order}) AS prev2_author,
        lag(m."sentAt", 2) OVER (PARTITION BY m."conversationId" ${order}) AS two_back
      FROM "ConversationMessage" m
      JOIN sized s ON s.id = m."conversationId"
      LEFT JOIN op ON op.id = m."conversationId"
      WHERE NOT m."isPrivate" AND (op.at IS NULL OR (m."sentAt", m."createdAt", m.id) < (op.at, op.created, op.mid))
    )
    SELECT p.id, md5(p.id || ${input.seed}) AS "order", max(p."sentAt") AS "lastAt",
      coalesce(bool_or(p.author = 'BOT' AND left(p.body, ${MENU_CLOSING_PREFIX.length}::int) = ${MENU_CLOSING_PREFIX}), false) AS closed,
      coalesce(bool_or(p.author = 'CUSTOMER' AND btrim(p.body) = ${HOME_DELIVERY_OPTION}), false) AS delivery,
      coalesce(bool_or(p.author = 'CUSTOMER' AND btrim(p.body) = ${PICKUP_OPTION}), false) AS pickup,
      coalesce(bool_or(p.author = 'CUSTOMER' AND (p.body ~* ${EVAL_PATTERNS.insurerWords}
        OR EXISTS (SELECT 1 FROM unnest(${input.insurerNames}::text[]) AS n(name) WHERE position(n.name IN lower(p.body)) > 0))), false) AS insurer,
      coalesce(bool_or(p.author = 'CUSTOMER' AND p.body ~* ${EVAL_PATTERNS.promo}), false) AS promo,
      -- Para dejar afuera las promociones se mira la conversación entera: lo de después del operador lo ve quien revisa.
      coalesce((SELECT bool_or(x.body ~* ${EVAL_PATTERNS.promo}) FROM "ConversationMessage" x WHERE x."conversationId" = p.id AND x.author = 'CUSTOMER' AND NOT x."isPrivate"), false) AS "promoAny",
      coalesce(bool_or(p.author = 'CUSTOMER' AND p.nth > 1 AND p.body ~* ${EVAL_PATTERNS.claim}), false) AS claim,
      coalesce(bool_or(p.author = 'CUSTOMER' AND p.nth = 1 AND p.body ~* ${EVAL_PATTERNS.claim}), false) AS "claimFirst",
      coalesce(bool_or(p.author = 'CUSTOMER' AND p.nth > 1 AND p.body ~* ${EVAL_PATTERNS.correction}), false) AS correction,
      coalesce(bool_or(p.author = 'CUSTOMER' AND p.prev_author = 'CUSTOMER' AND p.prev2_author = 'CUSTOMER' AND p."sentAt" - p.two_back < interval '60 seconds'), false) AS fragmented,
      coalesce(bool_or(p.author = 'CUSTOMER' AND ((btrim(coalesce(p.body, '')) = '' AND p.has_file) OR p.body ~* ${EVAL_PATTERNS.prescriptionLink})), false) AS attachment,
      coalesce(bool_or(p.author = 'CUSTOMER' AND p.body ~* ${EVAL_PATTERNS.info} AND btrim(p.body) <> ALL(${MENU_TAPS}::text[])), false) AS info
    FROM pre p
    GROUP BY p.id
    HAVING bool_or(p.author = 'CUSTOMER' AND (btrim(coalesce(p.body, '')) <> '' OR p.has_file))
  `;
}

/** Se marcó una fuga mientras se armaba la corrida: deshace la creación. */
class LeakMarkedMeanwhile extends Error {}

/** Las marcas de cada grupo, a partir de lo que encontró la búsqueda. PURO. */
export function candidateOf(row: CandidateRow, context: { content: KnowledgeContent; callCenterHours: DayRanges }): EvalCandidate {
  const flags: Record<FlaggedGroup, boolean> = {
    pedido_envio: row.closed && row.delivery,
    pedido_retiro: row.closed && row.pickup,
    obra_social: row.insurer,
    // Solo si en esa fecha había promociones cargadas: si no, deriva por falta de dato y no dice nada del agente.
    promociones: row.promo && activePromotions(context.content, row.lastAt).length > 0,
    // Solo la consulta: un pedido, un reclamo o una receta que además pregunta algo va por su grupo.
    informativa: row.info && !row.closed && !row.claim && !row.claimFirst && !row.attachment,
    reclamo: row.claim && !row.claimFirst,
    correccion: row.correction,
    fragmentado: row.fragmented,
    adjunto_o_receta: row.attachment,
    fuera_de_horario: !isWithinHours(row.lastAt, context.callCenterHours),
  };
  return { id: row.id, order: row.order, flags, promoSignal: row.promo || row.promoAny };
}

// ── Armar ────────────────────────────────────────────────────────────────────────────

export interface StoredText { before: LeakTestMessage[]; after: LeakTestMessage[] }
/** Lo que se guarda de un caso además del texto: nada de esto es texto. */
export interface StoredFrame extends EvalFrame {
  messagesBefore: number;
  /** Adjuntos del cliente antes del corte. No se identifican. */
  attachmentsBefore: number;
  /** Mensajes que el control final frena antes del corte: con uno solo, el modelo no recibe nada. */
  stoppedBefore: number;
  operatorReplied: boolean;
  minutesToReply: number | null;
  /** El tipo de cierre que eligió el operador (un código del catálogo, no un comentario). */
  closureType: string | null;
}

/** El texto de un mensaje que el control final frena no se guarda: queda la marca de que estaba. */
const withoutStopped = (messages: LeakTestMessage[]): LeakTestMessage[] => messages.map((m) => (m.stopped.length > 0 ? { ...m, text: "" } : m));

/**
 * Lo que se guarda de una conversación cortada: su texto filtrado, y cuántos mensajes frena el
 * control final antes del corte. `null` si el filtro falla. Al correr se calcula de nuevo y
 * tiene que dar lo mismo (run.ts).
 */
export function filteredText(cut: Cut, insurers: readonly PiiFilterInsurer[], displayName: string | null, evaluate: typeof evaluateConversation = evaluateConversation): { text: StoredText; stoppedBefore: number } | null {
  const config = leakTestFilterConfig(insurers, contactNamesOf(displayName));
  // El texto de un mensaje depende de los anteriores y no de los que llegan después: lo
  // filtrado hasta el corte es el comienzo de lo filtrado de la conversación entera.
  const before = evaluate(cut.before, config);
  const whole = evaluate([...cut.before, ...cut.after], config);
  if (!before.ok || !whole.ok) return null;
  return {
    text: { before: withoutStopped(before.messages), after: withoutStopped(whole.messages.slice(before.messages.length, before.messages.length + MAX_AFTER_MESSAGES)) },
    stoppedBefore: before.stoppedCount,
  };
}

export type StartResult =
  | { ok: true; runId: string; number: number; sampleSize: number }
  | { ok: false; code: "no_knowledge" | "knowledge_invalid" | "leak_gate" | "run_open" | "not_enough_conversations" | "filter_failed" | "busy" };

const MESSAGE = { id: true, conversationId: true, author: true, isPrivate: true, body: true, sentAt: true, createdAt: true, mediaType: true, mediaUrl: true, attachments: { select: { mediaType: true }, take: 1 } } as const;
type MessageRow = Prisma.ConversationMessageGetPayload<{ select: typeof MESSAGE }>;

export function toEvalMessage(m: MessageRow): EvalStoredMessage {
  const attachmentType = m.mediaType ?? m.attachments[0]?.mediaType ?? (m.mediaUrl !== null || m.attachments.length > 0 ? "" : null);
  return { id: m.id, author: m.author, isPrivate: m.isPrivate, body: m.body, sentAt: m.sentAt, createdAt: m.createdAt, attachmentType };
}

/** Los mensajes de esas conversaciones, por conversación. Solo lee. */
export async function loadEvalMessages(prisma: PrismaClient, ids: readonly string[]): Promise<Map<string, EvalStoredMessage[]>> {
  const rows = await prisma.conversationMessage.findMany({ where: { conversationId: { in: [...ids] } }, select: MESSAGE });
  const byConversation = new Map<string, EvalStoredMessage[]>();
  for (const m of rows) byConversation.set(m.conversationId, [...(byConversation.get(m.conversationId) ?? []), toEvalMessage(m)]);
  return byConversation;
}

export async function startEvalRun(
  prisma: PrismaClient,
  input: { actorUserId: string; now: Date; kind: EvalKind; callCenterHours: DayRanges; branchNames: Readonly<Record<string, string>>; seed?: string },
  evaluate: typeof evaluateConversation = evaluateConversation,
): Promise<StartResult> {
  const plan = PLANS[input.kind];
  const current = await loadCurrentConditions(prisma, plan.replyStyle);
  if (!current.ok) return current;
  const { insurers, content, conditions } = current;

  const openRun = () => prisma.agentEvalRun.findUnique({ where: { openSlot: OPEN }, select: { id: true } });
  if (await openRun()) return { ok: false, code: "run_open" };

  const windows = evalWindows(input.now);
  const seed = input.seed ?? crypto.randomUUID();
  const rows = await loadCandidates(prisma, {
    from: windows.windowFrom, to: windows.windowTo, seed,
    insurerNames: [...new Set(insurers.flatMap((i) => i.names).map((name) => name.trim().toLowerCase()).filter((name) => name.length >= 4))],
  });
  let candidates = rows.map((row) => candidateOf(row, { content, callCenterHours: input.callCenterHours }));

  // Elegir, leer y cortar. Una conversación que al leerla no se puede cortar sale de las candidatas y se elige de nuevo.
  let picked: ReturnType<typeof pickEvalSample> = { picked: [], quotas: [], excluded: 0 };
  const cuts = new Map<string, Cut>();
  const names = new Map<string, { displayName: string | null; closureType: string | null }>();
  for (let round = 0; round < 4; round++) {
    picked = pickEvalSample(candidates, plan);
    const missing = picked.picked.map((p) => p.id).filter((id) => !cuts.has(id));
    if (missing.length === 0) break;
    const [conversations, messages] = await Promise.all([
      prisma.conversation.findMany({ where: { id: { in: missing } }, select: { id: true, closureTypeName: true, customer: { select: { displayName: true } } } }),
      loadEvalMessages(prisma, missing),
    ]);
    for (const c of conversations) names.set(c.id, { displayName: c.customer.displayName, closureType: c.closureTypeName });
    const bad = new Set<string>();
    for (const id of missing) {
      const own = messages.get(id) ?? [];
      const cut = names.has(id) && own.length <= MAX_CONVERSATION_MESSAGES ? cutConversation(own) : null;
      if (cut) cuts.set(id, cut); else bad.add(id);
    }
    if (bad.size === 0) break;
    candidates = candidates.filter((c) => !bad.has(c.id));
  }
  const sample = picked.picked.filter((p) => cuts.has(p.id));
  if (sample.length === 0) return { ok: false, code: "not_enough_conversations" };

  const failed: string[] = [];
  const cases = sample.flatMap((p) => {
    const cut = cuts.get(p.id)!;
    const filtered = filteredText(cut, insurers, names.get(p.id)?.displayName ?? null, evaluate);
    if (!filtered) { failed.push(p.id); return []; }
    const { text } = filtered;
    const frame: StoredFrame = {
      ...frameOf(cut, input.branchNames),
      messagesBefore: cut.before.filter((m) => !m.isInternalNote).length,
      attachmentsBefore: cut.before.filter((m) => m.author === "customer" && m.attachment !== null).length,
      stoppedBefore: filtered.stoppedBefore,
      operatorReplied: cut.reference.operatorReplied, minutesToReply: cut.reference.minutesToReply,
      closureType: names.get(p.id)?.closureType ?? null,
    };
    return [{ conversationId: p.id, group: p.group, cutAt: cut.cutAt, text: json(text), frame: json(frame) }];
  }).map((row, i) => ({ ...row, position: i + 1 }));

  if (failed.length > 0) {
    await prisma.auditLog.create({
      data: {
        userId: input.actorUserId, action: EVAL_AUDIT.filterFailed, entity: EVAL_AUDIT_ENTITY,
        detail: { failed: failed.length, sample: sample.length, filterFingerprint: FILTER_FINGERPRINT, conversationIds: failed.slice(0, 20) },
      },
    });
    return { ok: false, code: "filter_failed" };
  }

  // Lo que salió de verdad de cada grupo, después de cortar.
  const quotas: QuotaResult[] = picked.quotas.map((q) => ({ ...q, got: cases.filter((c) => c.group === q.group).length }));
  try {
    return await prisma.$transaction(async (tx) => {
      // Si alguien cargó otra versión del conocimiento desde que se leyó, la corrida nacería vieja.
      const knowledgeNow = await tx.agentKnowledgeVersion.findFirst({ orderBy: { number: "desc" }, select: { number: true } });
      if (knowledgeNow?.number !== conditions.knowledgeVersion) return { ok: false as const, code: "busy" as const };
      const last = await tx.agentEvalRun.findFirst({ orderBy: { number: "desc" }, select: { number: true } });
      const run = await tx.agentEvalRun.create({
        data: {
          number: (last?.number ?? 0) + 1, openSlot: OPEN, kind: plan.kind, status: "READY" satisfies RunStatus,
          ...conditions,
          sampleRequested: plan.size, sampleSize: cases.length, quotas: json(quotas),
          windowFrom: windows.windowFrom, windowTo: windows.windowTo, reservedFrom: windows.reservedFrom, reservedTo: windows.reservedTo,
          seed, capMicroUsd: RUN_CAP_MICRO_USD, startedByUserId: input.actorUserId, startedAt: input.now,
          cases: { createMany: { data: cases } },
        },
        select: { id: true, number: true },
      });
      await tx.auditLog.create({
        data: {
          userId: input.actorUserId, action: EVAL_AUDIT.started, entity: EVAL_AUDIT_ENTITY, entityId: run.id,
          detail: { number: run.number, kind: plan.kind, ...conditions, leakTestRun: current.leakRun, sampleRequested: plan.size, sampleSize: cases.length, quotas: json(quotas), excludedPromo: picked.excluded },
        },
      });
      // Con el lugar ya tomado se mira otra vez si hay una fuga marcada: si alguien la marcó en la corrida
      // anterior mientras esta se armaba (eso fue lo que liberó el lugar), esta no nace.
      const marked = await tx.agentEvalRun.findMany({ where: { stopReason: "LEAK_MARKED" }, select: { closedAt: true } });
      if (marked.length > 0) {
        const leakTest = await tx.agentLeakTestRun.findUnique({ where: { number: current.leakRun }, select: { startedAt: true } });
        if (leakMarkBlocks(marked.map((r) => r.closedAt), leakTest?.startedAt ?? null)) throw new LeakMarkedMeanwhile();
      }
      return { ok: true as const, runId: run.id, number: run.number, sampleSize: cases.length };
    }, { timeout: 30_000 });
  } catch (e) {
    if (e instanceof LeakMarkedMeanwhile) return { ok: false, code: "leak_gate" };
    if (!isUniqueViolation(e)) throw e;
    return { ok: false, code: (await openRun()) ? "run_open" : "busy" };
  }
}
