/**
 * La base del agente conectado a la operación (19/12): el estado de cada conversación, su cola de
 * trabajo y el registro de cada decisión. SQL directo sobre las tres tablas del gate
 * prisma/gates/2026-12-19-agente-ia-conexion.sql.
 *
 * La cola es por conversación y tiene dos contadores: `dirtySeq` sube con cada aviso de un mensaje
 * del cliente y `doneSeq` dice hasta cuál se decidió. Hay trabajo si el primero es mayor. Quien decide
 * toma un permiso (`leaseToken`) que vence solo: nunca hay dos decidiendo la misma conversación, y
 * si uno se cae, otro la retoma cuando vence.
 *
 * Los intentos se cuentan por mensaje (`failures`, sobre `attemptMessageId`), y se cuentan ANTES de
 * llamar al modelo: un proceso que muere después de una llamada paga ya dejó contado su intento.
 * Con MAX_FAILURES intentos sin terminar sobre el mismo mensaje, el trabajo se cierra y queda
 * registrado; el mismo evento reenviado no abre otra tanda. Un mensaje nuevo empieza de cero.
 *
 * El permiso es de quien tiene el `leaseToken`. Vencido, sigue siendo suyo hasta que otro lo tome:
 * si llega a terminar antes, su decisión se guarda (ya está paga) y nadie decide de nuevo. Si otro
 * lo tomó, no escribe nada (LeaseLost). Las dos cosas las ordena la fila, que se escribe de a uno.
 *
 * Todo lo que se escribe al terminar un turno va en una transacción y lleva el permiso: quien lo
 * perdió no escribe nada.
 *
 * Las columnas de fecha son "timestamp" sin zona y guardan UTC: la hora sale siempre del reloj de
 * la base, pasada a UTC.
 */
import { utcTimestampParam } from "../../call-center/metrics/business-time";
import { PAUSE_LABEL } from "../core/gate-patterns";
import { assigneeOf, type RuntimeConversation, type RuntimeMessage } from "./snapshot";

/** ¿La lista de etiquetas trae la de pausa? Igual que la compuerta del motor: sin mirar mayúsculas ni espacios. */
export const hasPause = (labels: readonly string[] | null | undefined): boolean => (labels ?? []).some((l) => typeof l === "string" && l.trim().toLowerCase() === PAUSE_LABEL);

/** Lo que este archivo usa de Prisma. */
export interface RuntimeDb {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}
export interface RuntimeRoot extends RuntimeDb {
  $transaction<T>(fn: (tx: RuntimeDb) => Promise<T>): Promise<T>;
}

/** Cuántos intentos sin terminar se le dan a un mismo mensaje. Después el trabajo se cierra, hasta el próximo mensaje. */
export const MAX_FAILURES = 3;
/** Una conversación con más mensajes que esto no se decide (el mismo tope de la evaluación). */
export const MAX_CONVERSATION_MESSAGES = 1000;

const NOW = "timezone('utc', now())";
const stamp = (d: Date | null) => (d === null ? null : utcTimestampParam(d));

/** Otro tomó el permiso mientras se decidía: lo que se iba a escribir ya no vale. */
export class LeaseLost extends Error { constructor() { super("LEASE_LOST"); this.name = "LeaseLost"; } }

/**
 * ¿El error es que las tablas del agente no existen? Pasa si el código llega a producción antes de
 * que se aplique el gate: quien llama lo toma como "todavía no hay nada que hacer", no como una falla.
 */
export function isMissingAgentTables(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const { code, meta, message } = e as { code?: unknown; meta?: { code?: unknown; message?: unknown }; message?: unknown };
  if (code === "P2010" && meta?.code === "42P01") return true;
  return typeof message === "string" && /42P01/.test(message) && /Agent(ConversationState|Turn|Action|RuntimeConfig)/.test(message);
}

/**
 * Lo mismo que `markDirty`, con el id de la conversación en Emozion. Devuelve si quedó anotado:
 * `false` si esa conversación todavía no está en la base.
 */
export async function markDirtyByExternalId(db: RuntimeDb, externalConversationId: string, inboxId: string | null): Promise<boolean> {
  const changed = await db.$executeRawUnsafe(
    `INSERT INTO "AgentConversationState" ("conversationId", "inboxId", "dirtySeq", "updatedAt")
     SELECT c.id, $2, 1, ${NOW} FROM "Conversation" c WHERE c."externalConversationId" = $1
     ON CONFLICT ("conversationId") DO UPDATE SET "dirtySeq" = "AgentConversationState"."dirtySeq" + 1,
       "inboxId" = COALESCE(EXCLUDED."inboxId", "AgentConversationState"."inboxId"), "updatedAt" = ${NOW}`,
    externalConversationId, inboxId,
  );
  return changed > 0;
}

/** Un mensaje con algo adentro (texto o adjunto): lo que la foto toma como disparador (snapshot.ts). */
const HAS_CONTENT = `(m.body ~ '\\S' OR m."mediaType" IS NOT NULL OR m."mediaUrl" IS NOT NULL OR EXISTS (SELECT 1 FROM "ConversationAttachment" f WHERE f."messageId" = m.id))`;
const LAST_CUSTOMER = `m.author = 'CUSTOMER' AND NOT m."isPrivate" ORDER BY m."sentAt" DESC, m."createdAt" DESC, m.id DESC LIMIT 1`;

/**
 * Anota el trabajo de un mensaje cuyo evento traía la pausa del operador o una persona asignada.
 * La ingesta no toma eso de un mensaje, y la base puede no tenerlo todavía: si la corrida inmediata
 * (que sí recibe lo que traía el evento) no llega a decidir, el barrido retomaría el trabajo sin
 * saberlo. Por eso el aviso mismo, en una sola sentencia, deja ese mensaje como ya visto: quien
 * tome el trabajo sin lo que traía el evento no tiene nada que decidir. Y le saca el permiso a quien
 * estuviera decidiendo esa conversación con lo de antes: su próxima salida no sale (heldBack) y no
 * guarda nada.
 *
 * Vale solo si ese mensaje sigue siendo el último del cliente: una pausa que vino con un mensaje
 * anterior no deja visto el que entró después (ese trae la suya). Si no, es un aviso común.
 */
export async function markHeldByExternalId(db: RuntimeDb, externalConversationId: string, inboxId: string | null, externalMessageId: string | null): Promise<boolean> {
  const changed = await db.$executeRawUnsafe(
    `WITH conv AS (SELECT c.id FROM "Conversation" c WHERE c."externalConversationId" = $1),
       last_any AS (SELECT m."externalMessageId" AS ext FROM "ConversationMessage" m JOIN conv ON m."conversationId" = conv.id WHERE ${LAST_CUSTOMER}),
       last_content AS (SELECT m.id FROM "ConversationMessage" m JOIN conv ON m."conversationId" = conv.id WHERE ${HAS_CONTENT} AND ${LAST_CUSTOMER}),
       seen AS (SELECT lc.id FROM last_content lc WHERE (SELECT ext FROM last_any) = $3::text)
     INSERT INTO "AgentConversationState" ("conversationId", "inboxId", "dirtySeq", "lastTriggerMessageId", "updatedAt")
     SELECT conv.id, $2, 1, (SELECT id FROM seen), ${NOW} FROM conv
     ON CONFLICT ("conversationId") DO UPDATE SET "dirtySeq" = "AgentConversationState"."dirtySeq" + 1,
       "inboxId" = COALESCE(EXCLUDED."inboxId", "AgentConversationState"."inboxId"),
       "lastTriggerMessageId" = COALESCE(EXCLUDED."lastTriggerMessageId", "AgentConversationState"."lastTriggerMessageId"),
       "leaseToken" = CASE WHEN EXCLUDED."lastTriggerMessageId" IS NULL THEN "AgentConversationState"."leaseToken" END,
       "leaseUntil" = CASE WHEN EXCLUDED."lastTriggerMessageId" IS NULL THEN "AgentConversationState"."leaseUntil" END,
       "updatedAt" = ${NOW}`,
    externalConversationId, inboxId, externalMessageId,
  );
  return changed > 0;
}

/**
 * La conversación se abrió: vuelve a la cola, solo si el agente ya la conocía. No crea nada.
 * Devuelve si quedó anotado.
 */
export async function markDirtyKnownByExternalId(db: RuntimeDb, externalConversationId: string): Promise<boolean> {
  const changed = await db.$executeRawUnsafe(
    `UPDATE "AgentConversationState" SET "dirtySeq" = "dirtySeq" + 1, "updatedAt" = ${NOW}
     WHERE "conversationId" = (SELECT c.id FROM "Conversation" c WHERE c."externalConversationId" = $1)`,
    externalConversationId,
  );
  return changed > 0;
}

/**
 * Mensajes públicos del cliente que entraron y nadie anotó (el aviso se perdió entre la ingesta y
 * la cola): vuelve a poner en la cola esas conversaciones. Mira el último mensaje público del
 * cliente de cada conversación que el agente conoce: si entró hace menos de `maxAgeMinutes`, no es
 * el último decidido y no agotó sus intentos, hay trabajo. Devuelve cuántas anotó.
 * Una conversación cuyo primer aviso se perdió no tiene fila acá y no se encuentra: entra con el
 * mensaje siguiente.
 */
export async function requeueUnnoted(db: RuntimeDb, maxAgeMinutes: number): Promise<number> {
  return db.$executeRawUnsafe(
    `UPDATE "AgentConversationState" s SET "dirtySeq" = s."dirtySeq" + 1, "updatedAt" = ${NOW}
     WHERE s."dirtySeq" = s."doneSeq" AND (s."leaseUntil" IS NULL OR s."leaseUntil" < ${NOW})
       AND EXISTS (
         SELECT 1 FROM (
           SELECT m.id, m."createdAt" FROM "ConversationMessage" m
           WHERE m."conversationId" = s."conversationId" AND m."author" = 'CUSTOMER' AND NOT m."isPrivate"
           ORDER BY m."sentAt" DESC, m."createdAt" DESC, m.id DESC LIMIT 1
         ) last
         WHERE last."createdAt" > ${NOW} - ($1::int * interval '1 minute')
           AND last.id IS DISTINCT FROM s."lastTriggerMessageId"
           AND NOT (last.id IS NOT DISTINCT FROM s."attemptMessageId" AND s."failures" >= ${MAX_FAILURES})
       )`,
    maxAgeMinutes,
  );
}

/**
 * ¿Algo frena ahora las salidas de esa conversación? `PAUSED`: tiene la etiqueta de pausa.
 * `HUMAN_ASSIGNED`: la tiene una persona. `GONE`: ya no está, o (si se pasa el permiso de quien
 * pregunta) el permiso ya no es suyo: otro tomó la conversación, o un mensaje que llegó con la
 * pausa se lo sacó. Lee una sola fila, por su clave: se pregunta antes de cada salida al modelo o
 * al mapa.
 */
export async function heldBack(db: RuntimeDb, conversationId: string, agentSenderId: string | null, token?: string | null): Promise<"PAUSED" | "HUMAN_ASSIGNED" | "GONE" | null> {
  const rows = await db.$queryRawUnsafe<Array<Pick<RuntimeConversation, "status" | "externalAssigneeId" | "externalAssigneeType" | "assignedToUserId" | "externalLabels"> & { leaseToken: string | null }>>(
    `SELECT c.status::text AS status, c."externalAssigneeId", c."externalAssigneeType", c."assignedToUserId", c."externalLabels", st."leaseToken"
     FROM "Conversation" c LEFT JOIN "AgentConversationState" st ON st."conversationId" = c.id WHERE c.id = $1`, conversationId);
  const row = rows[0];
  if (row === undefined) return "GONE";
  if (token != null && row.leaseToken !== token) return "GONE";
  if (hasPause(row.externalLabels)) return "PAUSED";
  return assigneeOf(row, agentSenderId).kind === "human" ? "HUMAN_ASSIGNED" : null;
}

/** ¿Ese mensaje se decidió cuando la conversación figuraba resuelta? El mensaje que reabre puede llegar antes que el cambio de estado. */
export async function decidedAsResolved(db: RuntimeDb, conversationId: string, messageId: string): Promise<boolean> {
  const rows = await db.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "AgentTurn" WHERE "conversationId" = $1 AND "triggerMessageId" = $2 AND "reason" = 'RESOLVED' LIMIT 1`, conversationId, messageId);
  return rows.length > 0;
}

/**
 * Llegó un aviso de un mensaje del cliente: puede haber trabajo para el agente en esa conversación.
 * No toca la cuenta de intentos: el mismo evento puede llegar más de una vez.
 */
export async function markDirty(db: RuntimeDb, conversationId: string, inboxId: string | null): Promise<void> {
  await db.$executeRawUnsafe(
    `INSERT INTO "AgentConversationState" ("conversationId", "inboxId", "dirtySeq", "updatedAt") VALUES ($1, $2, 1, ${NOW})
     ON CONFLICT ("conversationId") DO UPDATE SET "dirtySeq" = "AgentConversationState"."dirtySeq" + 1,
       "inboxId" = COALESCE(EXCLUDED."inboxId", "AgentConversationState"."inboxId"), "updatedAt" = ${NOW}`,
    conversationId, inboxId,
  );
}

export interface Claimed {
  dirtySeq: number;
  stored: unknown;
  segmentStartAt: Date | null;
  lastTriggerMessageId: string | null;
  inboxId: string | null;
}

/** Toma el permiso de una conversación con trabajo pendiente. `null`: no hay trabajo, o lo tiene otro. */
export async function claim(db: RuntimeDb, conversationId: string, token: string, leaseMs: number): Promise<Claimed | null> {
  const rows = await db.$queryRawUnsafe<Claimed[]>(
    `UPDATE "AgentConversationState" SET "leaseToken" = $2, "leaseUntil" = ${NOW} + ($3::int * interval '1 millisecond'), "updatedAt" = ${NOW}
     WHERE "conversationId" = $1 AND "dirtySeq" > "doneSeq" AND ("leaseUntil" IS NULL OR "leaseUntil" < ${NOW})
     RETURNING "dirtySeq", "stored", "segmentStartAt", "lastTriggerMessageId", "inboxId"`,
    conversationId, token, leaseMs,
  );
  return rows[0] ?? null;
}

/** Suma un intento sobre ese mensaje. Si el mensaje es otro, la cuenta empieza de nuevo. */
const COUNT_ATTEMPT = `"failures" = CASE WHEN "attemptMessageId" IS NOT DISTINCT FROM $3 THEN "failures" + 1 ELSE 1 END, "attemptMessageId" = $3`;

/**
 * Deja contado un intento sobre ese mensaje ANTES de llamar al modelo, y devuelve cuántos van. Si
 * pasa de MAX_FAILURES, quien llama no decide: cierra el trabajo y lo deja registrado.
 */
export async function beginAttempt(db: RuntimeDb, conversationId: string, token: string, messageId: string | null): Promise<number> {
  const rows = await db.$queryRawUnsafe<Array<{ failures: number }>>(
    `UPDATE "AgentConversationState" SET ${COUNT_ATTEMPT}, "updatedAt" = ${NOW} WHERE "conversationId" = $1 AND "leaseToken" = $2 RETURNING "failures"`,
    conversationId, token, messageId,
  );
  if (rows.length === 0) throw new LeaseLost();
  return Number(rows[0].failures);
}

/** Extiende el permiso y vuelve a leer la cola y lo guardado. `null`: el permiso ya no es de quien llama. */
export async function renew(db: RuntimeDb, conversationId: string, token: string, leaseMs: number): Promise<Claimed | null> {
  const rows = await db.$queryRawUnsafe<Claimed[]>(
    `UPDATE "AgentConversationState" SET "leaseUntil" = ${NOW} + ($3::int * interval '1 millisecond')
     WHERE "conversationId" = $1 AND "leaseToken" = $2
     RETURNING "dirtySeq", "stored", "segmentStartAt", "lastTriggerMessageId", "inboxId"`,
    conversationId, token, leaseMs,
  );
  return rows[0] ?? null;
}

export async function release(db: RuntimeDb, conversationId: string, token: string): Promise<void> {
  await db.$executeRawUnsafe(`UPDATE "AgentConversationState" SET "leaseToken" = NULL, "leaseUntil" = NULL WHERE "conversationId" = $1 AND "leaseToken" = $2`, conversationId, token);
}

/** La conversación como está ahora en la base. Solo lee. `null`: no existe, o tiene demasiados mensajes. */
export async function loadConversation(db: RuntimeDb, conversationId: string): Promise<{ conversation: RuntimeConversation; messages: RuntimeMessage[] } | null> {
  const found = await db.$queryRawUnsafe<Array<Omit<RuntimeConversation, "unconfirmedSend"> & { unconfirmed: boolean; total: number }>>(
    `SELECT c.id, c.status::text AS status, c."externalAssigneeId", c."externalAssigneeType", c."externalLabels", c."assignedToUserId", cu."displayName", c."createdAt", st."inboxId",
       re.at AS "reopenedAt",
       (SELECT max(h."changedAt") FROM "ConversationStateHistory" h WHERE h."conversationId" = c.id AND h."toStatus" = 'RESUELTA' AND h."changedAt" <= re.at) AS "closedBeforeReopenAt",
       EXISTS (SELECT 1 FROM "AgentAction" a WHERE a."conversationId" = c.id AND a.kind = 'respuesta' AND a.status IN ('prepared', 'uncertain')) AS unconfirmed,
       (SELECT count(*)::int FROM "ConversationMessage" m WHERE m."conversationId" = c.id) AS total
     FROM "Conversation" c
     JOIN "Customer" cu ON cu.id = c."customerId"
     LEFT JOIN "AgentConversationState" st ON st."conversationId" = c.id
     LEFT JOIN LATERAL (SELECT max(h."changedAt") AS at FROM "ConversationStateHistory" h WHERE h."conversationId" = c.id AND h."fromStatus" = 'RESUELTA' AND h."toStatus" <> 'RESUELTA') re ON true
     WHERE c.id = $1`,
    conversationId,
  );
  const row = found[0];
  if (row === undefined || row.total > MAX_CONVERSATION_MESSAGES) return null;
  const messages = await db.$queryRawUnsafe<RuntimeMessage[]>(
    `SELECT m.id, m.author::text AS author, m."isPrivate", m.body, m."sentAt", m."createdAt", m."externalSenderId",
       COALESCE(m."mediaType", (SELECT f."mediaType" FROM "ConversationAttachment" f WHERE f."messageId" = m.id ORDER BY f.id LIMIT 1),
         CASE WHEN m."mediaUrl" IS NOT NULL OR EXISTS (SELECT 1 FROM "ConversationAttachment" f WHERE f."messageId" = m.id) THEN '' END) AS "attachmentType"
     FROM "ConversationMessage" m WHERE m."conversationId" = $1 ORDER BY m."sentAt", m."createdAt", m.id LIMIT ${MAX_CONVERSATION_MESSAGES + 1}`,
    conversationId,
  );
  // Entre la cuenta y esta lectura pudo entrar un mensaje más: el tope vale para lo que se leyó.
  if (messages.length > MAX_CONVERSATION_MESSAGES) return null;
  const { unconfirmed, total: _total, ...conversation } = row;
  return { conversation: { ...conversation, unconfirmedSend: unconfirmed }, messages };
}

export type TurnMode = "sombra" | "sugerencias" | "respuestas";
export type TurnStatus = "DECIDIDO" | "REEMPLAZADO" | "DESCARTADO" | "FALLO";

export interface TurnRecord {
  id: string;
  triggerMessageId: string;
  segmentStartAt: Date | null;
  mode: TurnMode;
  status: TurnStatus;
  action: string | null;
  reason: string | null;
  gate: number | null;
  topic: string | null;
  template: string | null;
  needsHuman: boolean;
  priority: boolean;
  text: string | null;
  note: string | null;
  decision: unknown;
  checkAction: string | null;
  checkReason: string | null;
  redecided: string | null;
  agentVersion: string | null;
  knowledgeVersion: number | null;
  config: unknown;
  failure: string | null;
  ms: number;
  /** Llamadas al modelo de esta decisión que salieron y no se pudieron anotar en el registro de consumo. */
  unrecordedCalls?: number;
}

const json = (value: unknown) => (value === null || value === undefined ? null : JSON.stringify(value));

/** Devuelve el id de la fila que quedó (la de un fallo conserva el suyo). `null`: ese mensaje ya tenía su decisión, y no se tocó. */
async function writeTurn(tx: RuntimeDb, conversationId: string, t: TurnRecord): Promise<string | null> {
  // El mismo mensaje se decide una vez. Se reemplaza solo un fallo (por el intento siguiente) o el silencio de una
  // conversación que figuraba resuelta (por la decisión con la conversación ya abierta).
  const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "AgentTurn" ("id", "conversationId", "triggerMessageId", "segmentStartAt", "mode", "status", "action", "reason", "gate", "topic", "template", "needsHuman", "priority",
       "text", "note", "decision", "checkAction", "checkReason", "redecided", "agentVersion", "knowledgeVersion", "config", "failure", "ms", "unrecordedCalls", "createdAt")
     VALUES ($1, $2, $3, $4::timestamp, $5, $6, $7, $8, $9::int, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, $18, $19, $20, $21::int, $22::jsonb, $23, $24::int, $25::int, ${NOW})
     ON CONFLICT ("conversationId", "triggerMessageId") DO UPDATE SET
       "segmentStartAt" = EXCLUDED."segmentStartAt", "mode" = EXCLUDED."mode", "status" = EXCLUDED."status", "action" = EXCLUDED."action", "reason" = EXCLUDED."reason", "gate" = EXCLUDED."gate",
       "topic" = EXCLUDED."topic", "template" = EXCLUDED."template", "needsHuman" = EXCLUDED."needsHuman", "priority" = EXCLUDED."priority", "text" = EXCLUDED."text", "note" = EXCLUDED."note",
       "decision" = EXCLUDED."decision", "checkAction" = EXCLUDED."checkAction", "checkReason" = EXCLUDED."checkReason", "redecided" = EXCLUDED."redecided", "agentVersion" = EXCLUDED."agentVersion",
       "knowledgeVersion" = EXCLUDED."knowledgeVersion", "config" = EXCLUDED."config", "failure" = EXCLUDED."failure", "ms" = EXCLUDED."ms", "createdAt" = EXCLUDED."createdAt",
       "unrecordedCalls" = "AgentTurn"."unrecordedCalls" + EXCLUDED."unrecordedCalls"
     WHERE "AgentTurn"."status" = 'FALLO' OR ("AgentTurn"."reason" = 'RESOLVED' AND EXCLUDED."reason" IS DISTINCT FROM 'RESOLVED')
     RETURNING "id"`,
    t.id, conversationId, t.triggerMessageId, stamp(t.segmentStartAt), t.mode, t.status, t.action, t.reason, t.gate, t.topic, t.template, t.needsHuman, t.priority,
    t.text, t.note, json(t.decision), t.checkAction, t.checkReason, t.redecided, t.agentVersion, t.knowledgeVersion, json(t.config), t.failure, t.ms, t.unrecordedCalls ?? 0,
  );
  return rows[0]?.id ?? null;
}

/**
 * Cierra un turno: guarda el estado para el siguiente, marca la cola hasta `seq` y registra la
 * decisión, todo junto. `behind`: mientras se decidía llegó otro mensaje, y hay que mirar de nuevo.
 * Con `turn: null` no había nada que decidir (un evento repetido): solo avanza la cola.
 */
export async function finishTurn(db: RuntimeRoot, input: {
  conversationId: string; token: string; seq: number; stored: unknown; segmentStartAt: Date | null; turn: TurnRecord | null;
  /** La decisión anterior de esta corrida, si esta la reemplaza. */
  supersedes?: string | null;
}): Promise<{ behind: boolean; turnId: string | null }> {
  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRawUnsafe<Array<{ dirtySeq: number }>>(
      input.turn === null
        ? `UPDATE "AgentConversationState" SET "doneSeq" = GREATEST("doneSeq", $3::int), "updatedAt" = ${NOW} WHERE "conversationId" = $1 AND "leaseToken" = $2 RETURNING "dirtySeq"`
        : `UPDATE "AgentConversationState" SET "doneSeq" = GREATEST("doneSeq", $3::int), "stored" = $4::jsonb, "segmentStartAt" = $5::timestamp, "lastTriggerMessageId" = $6, "failures" = 0, "updatedAt" = ${NOW}
           WHERE "conversationId" = $1 AND "leaseToken" = $2 RETURNING "dirtySeq"`,
      ...(input.turn === null ? [input.conversationId, input.token, input.seq] : [input.conversationId, input.token, input.seq, json(input.stored), stamp(input.segmentStartAt), input.turn.triggerMessageId]),
    );
    if (rows.length === 0) throw new LeaseLost();
    let turnId: string | null = null;
    if (input.turn !== null) {
      // La decisión anterior de esta misma corrida quedó vieja: llegó otro mensaje y se decidió de nuevo con todo.
      if (input.supersedes != null) await tx.$executeRawUnsafe(`UPDATE "AgentTurn" SET "status" = 'REEMPLAZADO' WHERE "id" = $1 AND "status" = 'DECIDIDO'`, input.supersedes);
      turnId = await writeTurn(tx, input.conversationId, input.turn);
    }
    return { behind: rows[0].dirtySeq > input.seq, turnId };
  });
}

/**
 * Un fallo técnico: queda registrado con un código fijo y la conversación sigue pendiente, para
 * reintentarla. El estado guardado no cambia. Si el intento no se había contado todavía (falló
 * antes de llegar al modelo) se cuenta acá. Con MAX_FAILURES sobre el mismo mensaje el trabajo se
 * cierra hasta `seq`: queda el fallo como registro y no se reintenta más.
 */
export async function failTurn(db: RuntimeRoot, input: { conversationId: string; token: string; seq: number; messageId: string | null; counted: boolean; turn: TurnRecord | null }): Promise<void> {
  await db.$transaction(async (tx) => {
    const rows = await tx.$queryRawUnsafe<Array<{ failures: number }>>(
      input.counted
        ? `UPDATE "AgentConversationState" SET "updatedAt" = ${NOW} WHERE "conversationId" = $1 AND "leaseToken" = $2 RETURNING "failures"`
        : `UPDATE "AgentConversationState" SET ${COUNT_ATTEMPT}, "updatedAt" = ${NOW} WHERE "conversationId" = $1 AND "leaseToken" = $2 RETURNING "failures"`,
      ...(input.counted ? [input.conversationId, input.token] : [input.conversationId, input.token, input.messageId]),
    );
    if (rows.length === 0) throw new LeaseLost();
    if (Number(rows[0].failures) >= MAX_FAILURES) {
      await tx.$executeRawUnsafe(`UPDATE "AgentConversationState" SET "doneSeq" = GREATEST("doneSeq", $3::int) WHERE "conversationId" = $1 AND "leaseToken" = $2`, input.conversationId, input.token, input.seq);
    }
    if (input.turn !== null) await writeTurn(tx, input.conversationId, input.turn);
  });
}

/** Las conversaciones con trabajo pendiente que nadie está decidiendo: las que quedaron por una caída. De la más vieja a la más nueva. */
export async function pendingConversations(db: RuntimeDb, limit: number): Promise<string[]> {
  const rows = await db.$queryRawUnsafe<Array<{ conversationId: string }>>(
    `SELECT "conversationId" FROM "AgentConversationState"
     WHERE "dirtySeq" > "doneSeq" AND ("leaseUntil" IS NULL OR "leaseUntil" < ${NOW})
     ORDER BY "updatedAt", "conversationId" LIMIT $1::int`,
    limit,
  );
  return rows.map((r) => r.conversationId);
}

export const DELIVERY_STATUSES = ["sent", "delivered", "read", "failed"] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];
/** Un estado de entrega no vuelve atrás: "entregado" no pisa a "leído", y nada pisa a un fallo ya sabido. */
const RANK: Readonly<Record<string, number>> = { prepared: 0, uncertain: 0, sent: 1, delivered: 2, read: 3, failed: 4 };

/**
 * El proveedor avisó cómo quedó un mensaje. Solo toca los mensajes que publicó el agente
 * (AgentAction); de cualquier otro no hay nada que actualizar. Devuelve cuántas filas cambió.
 */
export async function applyDelivery(db: RuntimeDb, providerMessageId: string, status: DeliveryStatus): Promise<number> {
  const lower = Object.entries(RANK).filter(([, rank]) => rank < RANK[status]).map(([name]) => name);
  return db.$executeRawUnsafe(
    `UPDATE "AgentAction" SET "status" = $2, "updatedAt" = ${NOW} WHERE "providerMessageId" = $1 AND "status" = ANY($3::text[])`,
    providerMessageId, status, lower,
  );
}
