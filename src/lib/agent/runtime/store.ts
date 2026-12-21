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
import { randomUUID } from "node:crypto";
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

/**
 * La marca que lleva el evento de un mensaje del cliente hasta que su aviso quedó anotado
 * (lost-notes.ts): el inbox, y si el evento traía la pausa o una persona. Vive en `WebhookEvent.payload`.
 */
export const AGENT_MARKER_KEY = "agentPending";
/** Hasta cuánto para atrás vale una marca. Más allá no puede quedar ninguna si el barrido corre. */
export const MARKER_SCAN_HOURS = 48;
/** Por qué un mensaje no se decide aunque la base todavía no lo sepa: su evento traía la pausa del operador o una persona asignada. */
export type Hold = "PAUSED" | "HUMAN_ASSIGNED";
const holdOf = (marker: unknown): Hold | null => {
  if (typeof marker !== "object" || marker === null) return null;
  const { paused, human } = marker as { paused?: unknown; human?: unknown };
  return paused === true ? "PAUSED" : human === true ? "HUMAN_ASSIGNED" : null;
};
/** Los eventos de mensajes de una conversación que todavía llevan su marca, estén procesados o no. */
const MARKED_EVENTS = (conversation: string) => `e."externalConversationId" = ${conversation} AND e."eventType" = 'message_created'
  AND e.payload -> '${AGENT_MARKER_KEY}' IS NOT NULL AND e."receivedAt" > ${NOW} - interval '${MARKER_SCAN_HOURS} hours'`;
/** De esos, los que traían la pausa o una persona. */
const HELD_MARK = `((e.payload -> '${AGENT_MARKER_KEY}' ->> 'paused') = 'true' OR (e.payload -> '${AGENT_MARKER_KEY}' ->> 'human') = 'true')`;
/**
 * Los eventos de una conversación que ya llegaron y la ingesta todavía no procesó: los que están
 * entrando y los que fallaron (pueden reintentarse durante ese mismo plazo). Mientras haya uno, la
 * base está ATRASADA respecto de lo que ya se recibió: puede faltarle una pausa, una persona
 * asignada, un cierre o un mensaje. Un aviso de entrega no cuenta: no trae nada que cambie una decisión.
 * Tampoco cuenta un evento que la ingesta sí procesó (tiene su hora de procesado: solo se escribe al aplicar su
 * efecto) y que quedó figurando con error porque otra ejecución lo encontró ya sin contenido. Uno que falló sin
 * haberse procesado nunca, o que está entrando, sí cuenta.
 */
const UNPROCESSED_EVENTS = (conversation: string) => `e."externalConversationId" = ${conversation} AND e.status IN ('RECEIVED', 'ERROR')
  AND e."processedAt" IS NULL
  AND e."eventType" <> 'message_updated' AND e."receivedAt" > ${NOW} - interval '${MARKER_SCAN_HOURS} hours'`;
/**
 * La base no está al día con lo que ya se recibió de esa conversación: no se decide ni sale nada
 * hasta que lo esté. No es un motivo para descartar el mensaje: el trabajo queda anotado y se
 * decide después.
 */
export type Behind = "BEHIND";
/** Cuántas veces se vuelve a mirar si la base se puso al día antes de dejar el trabajo para después, y cada cuánto. */
export const BEHIND_TRIES = 4;
export const BEHIND_WAIT_MS = 300;
/**
 * Espera un instante a que la base se ponga al día: lo normal es que la ingesta procese un evento
 * en milisegundos. Si después de eso sigue atrasada, devuelve `BEHIND`.
 */
export async function settled<T>(read: () => Promise<T | Behind>, wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms))): Promise<T | Behind> {
  let state = await read();
  for (let i = 0; i < BEHIND_TRIES && state === "BEHIND"; i++) { await wait(BEHIND_WAIT_MS); state = await read(); }
  return state;
}

/**
 * Como `settled`, para un estado que vale solo junto con OTRA comprobación hecha antes (una
 * autorización, por ejemplo). Si la base estaba atrasada y hubo que esperar, esa comprobación quedó
 * vieja: `before` se hace de nuevo antes de CADA lectura del estado, así entre las dos no queda
 * ninguna espera. Si `before` frena (devuelve algo que no es `null`), devuelve eso.
 */
export async function settledAfter<S, T>(before: () => Promise<S | null>, read: () => Promise<T | Behind>, wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms))): Promise<S | T | Behind> {
  for (let i = 0; ; i++) {
    const stop = await before();
    if (stop !== null) return stop;
    const state = await read();
    if (state !== "BEHIND" || i >= BEHIND_TRIES) return state;
    await wait(BEHIND_WAIT_MS);
  }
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
 * Vale si ese mensaje es el que se decidiría ahora (el último del cliente con algo adentro) o el
 * último que entró, aunque venga vacío: en los dos casos lo que queda visto es el que se decidiría.
 * Una pausa que vino con un mensaje anterior no deja visto el que entró después con algo adentro
 * (ese trae la suya). Si no, es un aviso común.
 *
 * Si ese mensaje ya se había decidido cuando la conversación figuraba resuelta (y entonces la
 * apertura lo decidiría de nuevo), esa decisión queda anulada con el motivo: la apertura no lo
 * decide aunque la corrida inmediata de este evento no llegue.
 *
 * Son dos sentencias, en ese orden. La primera escribe la fila de estado: si alguien está guardando
 * justo la decisión de ese mensaje (finishTurn, que tiene esa fila tomada), espera a que termine. La
 * segunda, que empieza después, ya ve esa decisión guardada y la anula. Al revés (quien guarda llega
 * después) no hay nada que anular: ya no tiene el permiso y no guarda. Si el proceso se corta entre
 * las dos, la marca del evento sigue (se saca recién cuando esto termina) y el barrido lo repite.
 */
export async function markHeldByExternalId(db: RuntimeDb, externalConversationId: string, inboxId: string | null, externalMessageId: string | null, why: Hold): Promise<boolean> {
  const rows = await db.$queryRawUnsafe<Array<{ conversationId: string; seen: string | null }>>(
    `WITH conv AS (SELECT c.id FROM "Conversation" c WHERE c."externalConversationId" = $1),
       last_any AS (SELECT m."externalMessageId" AS ext FROM "ConversationMessage" m JOIN conv ON m."conversationId" = conv.id WHERE ${LAST_CUSTOMER}),
       last_content AS (SELECT m.id, m."externalMessageId" AS ext FROM "ConversationMessage" m JOIN conv ON m."conversationId" = conv.id WHERE ${HAS_CONTENT} AND ${LAST_CUSTOMER}),
       seen AS (SELECT lc.id FROM last_content lc WHERE $3::text IS NOT NULL AND ($3::text = lc.ext OR $3::text = (SELECT ext FROM last_any)))
     INSERT INTO "AgentConversationState" ("conversationId", "inboxId", "dirtySeq", "lastTriggerMessageId", "updatedAt")
     SELECT conv.id, $2, 1, (SELECT id FROM seen), ${NOW} FROM conv
     ON CONFLICT ("conversationId") DO UPDATE SET "dirtySeq" = "AgentConversationState"."dirtySeq" + 1,
       "inboxId" = COALESCE(EXCLUDED."inboxId", "AgentConversationState"."inboxId"),
       "lastTriggerMessageId" = COALESCE(EXCLUDED."lastTriggerMessageId", "AgentConversationState"."lastTriggerMessageId"),
       "leaseToken" = CASE WHEN EXCLUDED."lastTriggerMessageId" IS NULL THEN "AgentConversationState"."leaseToken" END,
       "leaseUntil" = CASE WHEN EXCLUDED."lastTriggerMessageId" IS NULL THEN "AgentConversationState"."leaseUntil" END,
       "updatedAt" = ${NOW}
     RETURNING "conversationId", (SELECT id FROM seen) AS seen`,
    externalConversationId, inboxId, externalMessageId,
  );
  const row = rows[0];
  if (row === undefined) return false;
  if (row.seen !== null) {
    await db.$executeRawUnsafe(
      `UPDATE "AgentTurn" SET "status" = 'DESCARTADO', "action" = NULL, "reason" = NULL, "gate" = NULL, "topic" = NULL, "template" = NULL, "needsHuman" = false, "priority" = false,
         "text" = NULL, "note" = NULL, "decision" = NULL, "checkAction" = 'discard', "checkReason" = $3, "redecided" = NULL
       WHERE "conversationId" = $1 AND "triggerMessageId" = $2 AND "reason" = 'RESOLVED'`,
      row.conversationId, row.seen, why,
    );
  }
  return true;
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
 * pausa se lo sacó. Una sola consulta, por clave: se hace antes de cada salida al modelo o
 * al mapa.
 *
 * Un asignado del que no se sabe el tipo frena igual que una persona: no se supone que es un bot
 * (es lo mismo que entiende la ingesta de un evento, y la compuerta del motor al empezar).
 *
 * Mira además los eventos de esa conversación, que pueden no estar reflejados en la base todavía:
 *  - el último mensaje cuyo aviso todavía no quedó anotado (su evento conserva la marca): si traía
 *    la pausa o una persona, frena igual;
 *  - cualquier otra marca pendiente con la pausa o una persona, o cualquier evento recibido y sin
 *    procesar: la base está atrasada (`BEHIND`) y no sale nada hasta que se ponga al día.
 *
 * EN LA MISMA LECTURA vienen las versiones de la configuración guardadas después de `sinceConfig` (la
 * que usa esta decisión), de la más vieja a la más nueva, tal como están en la base. Leerlas aparte
 * dejaba un instante entre las dos en el que Dirección podía apagar un permiso y la salida pasaba
 * igual. Vienen todas y no solo la última: un permiso que se apagó y se volvió a prender en el medio
 * también se ve.
 */
export async function heldBack(db: RuntimeDb, conversationId: string, agentSenderId: string | null, token: string | null | undefined, sinceConfig: number): Promise<{ held: Hold | "GONE" | Behind | null; newerConfigs: unknown[] }> {
  const rows = await db.$queryRawUnsafe<Array<Pick<RuntimeConversation, "status" | "externalAssigneeId" | "externalAssigneeType" | "assignedToUserId" | "externalLabels"> & { leaseToken: string | null; marker: unknown; held: boolean; behind: boolean; newer?: unknown }>>(
    `SELECT c.status::text AS status, c."externalAssigneeId", c."externalAssigneeType", c."assignedToUserId", c."externalLabels", st."leaseToken",
       (SELECT e.payload -> '${AGENT_MARKER_KEY}' FROM "WebhookEvent" e WHERE ${MARKED_EVENTS(`c."externalConversationId"`)} ORDER BY e."receivedAt" DESC, e.id DESC LIMIT 1) AS marker,
       EXISTS (SELECT 1 FROM "WebhookEvent" e WHERE ${MARKED_EVENTS(`c."externalConversationId"`)} AND ${HELD_MARK}) AS held,
       EXISTS (SELECT 1 FROM "WebhookEvent" e WHERE ${UNPROCESSED_EVENTS(`c."externalConversationId"`)}) AS behind,
       (SELECT jsonb_agg(g."document" ORDER BY g."number") FROM "AgentRuntimeConfig" g WHERE g."number" > $2::int) AS newer
     FROM "Conversation" c LEFT JOIN "AgentConversationState" st ON st."conversationId" = c.id WHERE c.id = $1`, conversationId, sinceConfig);
  const row = rows[0];
  if (row === undefined) return { held: "GONE", newerConfigs: [] };
  const newerConfigs = Array.isArray(row.newer) ? row.newer : [];
  const held = ((): Hold | "GONE" | Behind | null => {
    if (token != null && row.leaseToken !== token) return "GONE";
    if (hasPause(row.externalLabels)) return "PAUSED";
    const assignee = assigneeOf(row, agentSenderId).kind;
    if (assignee === "human" || assignee === "unknown") return "HUMAN_ASSIGNED";
    return holdOf(row.marker) ?? (row.held === true || row.behind === true ? "BEHIND" : null);
  })();
  return { held, newerConfigs };
}

/**
 * Antes de decidir, y antes de guardar lo decidido: ¿lo que ya se recibió de esa conversación frena
 * al mensaje que se está por decidir (`messageExternalIds`), aunque la base todavía no lo refleje?
 * Así tampoco se arma una respuesta que no necesita al modelo.
 *
 *  - La pausa o la persona (`Hold`): el último mensaje que entró cuyo aviso todavía no quedó
 *    anotado la traía, o la traía el evento de alguno de `messageExternalIds`. Ese mensaje no se decide.
 *  - `BEHIND`: hay otra marca pendiente con la pausa o una persona (de otro mensaje: falta que su
 *    aviso quede anotado para saber a cuál le toca), o hay un evento recibido y sin procesar. La
 *    base está atrasada: no se decide ahora, y el trabajo queda anotado.
 *
 * Mira todas las marcas con la pausa o una persona, no las últimas: muchas marcas neutras detrás no
 * tapan la del mensaje que se decide.
 */
export async function pendingHold(db: RuntimeDb, conversationId: string, messageExternalIds: readonly string[]): Promise<Hold | Behind | null> {
  const rows = await db.$queryRawUnsafe<Array<{ newest: unknown; held: Array<{ message: string | null; marker: unknown }> | null; behind: boolean }>>(
    `SELECT
       (SELECT e.payload -> '${AGENT_MARKER_KEY}' FROM "WebhookEvent" e WHERE ${MARKED_EVENTS(`c."externalConversationId"`)} ORDER BY e."receivedAt" DESC, e.id DESC LIMIT 1) AS newest,
       (SELECT jsonb_agg(jsonb_build_object('message', e."externalMessageId", 'marker', e.payload -> '${AGENT_MARKER_KEY}') ORDER BY e."receivedAt" DESC, e.id DESC)
          FROM "WebhookEvent" e WHERE ${MARKED_EVENTS(`c."externalConversationId"`)} AND ${HELD_MARK}) AS held,
       EXISTS (SELECT 1 FROM "WebhookEvent" e WHERE ${UNPROCESSED_EVENTS(`c."externalConversationId"`)}) AS behind
     FROM "Conversation" c WHERE c.id = $1`, conversationId);
  const row = rows[0];
  if (row === undefined) return null;
  const newest = holdOf(row.newest);
  if (newest !== null) return newest;
  const held = row.held ?? [];
  for (const mark of held) {
    const hold = mark.message !== null && messageExternalIds.includes(mark.message) ? holdOf(mark.marker) : null;
    if (hold !== null) return hold;
  }
  return held.length > 0 || row.behind === true ? "BEHIND" : null;
}

/**
 * Cuándo entró ese mensaje a la plataforma: la primera vez que se recibió su evento. La fila del
 * mensaje puede ser posterior (un evento que quedó pendiente y se guardó en un reintento): lo que
 * se compara con el momento desde el que vale la configuración es la recepción, no el guardado.
 * Un evento que se ignoró (de otra cuenta, o fuera de lo que se procesa) no cuenta: no es ese mensaje.
 * `null`: el mensaje no está.
 */
export async function enteredAt(db: RuntimeDb, messageId: string): Promise<Date | null> {
  const rows = await db.$queryRawUnsafe<Array<{ at: Date | null }>>(
    `SELECT LEAST(m."createdAt", (SELECT min(e."receivedAt") FROM "WebhookEvent" e
       WHERE e."externalConversationId" = c."externalConversationId" AND e."externalMessageId" = m."externalMessageId" AND e."eventType" = 'message_created'
         AND e.status <> 'IGNORED')) AS at
     FROM "ConversationMessage" m JOIN "Conversation" c ON c.id = m."conversationId" WHERE m.id = $1`, messageId);
  const at = rows[0]?.at;
  return at == null ? null : new Date(at);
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

/**
 * Devuelve el intento que se había contado sobre ese mensaje: la decisión se postergó porque la base
 * estaba atrasada. Postergar no es fallar: no acerca al mensaje a quedar descartado por intentos.
 */
export async function undoAttempt(db: RuntimeDb, conversationId: string, token: string, messageId: string | null): Promise<void> {
  await db.$executeRawUnsafe(
    `UPDATE "AgentConversationState" SET "failures" = GREATEST("failures" - 1, 0) WHERE "conversationId" = $1 AND "leaseToken" = $2 AND "attemptMessageId" IS NOT DISTINCT FROM $3`,
    conversationId, token, messageId);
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

/**
 * La conversación queda para después (la base estaba atrasada): pasa al final de la cola, para que
 * una que no se puede decidir todavía no le saque el lugar a las demás en cada pasada del barrido.
 * El trabajo sigue anotado.
 */
export async function postpone(db: RuntimeDb, conversationId: string, token: string): Promise<void> {
  await db.$executeRawUnsafe(`UPDATE "AgentConversationState" SET "updatedAt" = ${NOW} WHERE "conversationId" = $1 AND "leaseToken" = $2`, conversationId, token);
}

export async function release(db: RuntimeDb, conversationId: string, token: string): Promise<void> {
  await db.$executeRawUnsafe(`UPDATE "AgentConversationState" SET "leaseToken" = NULL, "leaseUntil" = NULL WHERE "conversationId" = $1 AND "leaseToken" = $2`, conversationId, token);
}

/**
 * ¿La conversación sigue como en esa lectura? Mira lo que cambia la ingesta y pesa en una decisión:
 * el estado, el asignado, las etiquetas (la pausa del operador) y cuántos mensajes tiene. Sirve para
 * no guardar una decisión tomada con una foto que quedó vieja sin que quedara ningún evento pendiente
 * (la ingesta recibió y procesó entero un cambio mientras se armaba la respuesta).
 */
export async function sameAsLoaded(db: RuntimeDb, conversationId: string, loaded: { conversation: RuntimeConversation; messages: readonly RuntimeMessage[] }): Promise<boolean> {
  const rows = await db.$queryRawUnsafe<Array<Pick<RuntimeConversation, "status" | "externalAssigneeId" | "externalAssigneeType" | "assignedToUserId" | "externalLabels"> & { total: number }>>(
    `SELECT c.status::text AS status, c."externalAssigneeId", c."externalAssigneeType", c."assignedToUserId", c."externalLabels",
       (SELECT count(*)::int FROM "ConversationMessage" m WHERE m."conversationId" = c.id) AS total
     FROM "Conversation" c WHERE c.id = $1`, conversationId);
  const row = rows[0];
  if (row === undefined) return false;
  const was = loaded.conversation;
  const labels = (l: readonly string[] | null | undefined) => JSON.stringify([...(l ?? [])]);
  return row.status === was.status && row.externalAssigneeId === was.externalAssigneeId && row.externalAssigneeType === was.externalAssigneeType
    && (row.assignedToUserId ?? null) === (was.assignedToUserId ?? null) && labels(row.externalLabels) === labels(was.externalLabels) && Number(row.total) === loaded.messages.length;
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
    `SELECT m.id, m.author::text AS author, m."isPrivate", m.body, m."sentAt", m."createdAt", m."externalSenderId", m."senderUserId", m."externalMessageId",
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

/** Dirección guardó otra configuración antes de que la decisión quedara guardada: la decisión no vale. */
export class ConfigChanged extends Error { constructor() { super("CONFIG_CHANGED"); this.name = "ConfigChanged"; } }

/**
 * Cierra un turno: guarda el estado para el siguiente, marca la cola hasta `seq` y registra la
 * decisión, todo junto. `behind`: mientras se decidía llegó otro mensaje, y hay que mirar de nuevo.
 * Con `turn: null` no había nada que decidir (un evento repetido): solo avanza la cola.
 *
 * Con `configVersion`, la decisión se guarda solo si esa sigue siendo la última versión guardada:
 * se comprueba en la misma transacción, con el candado de quien guarda una configuración tomado en
 * modo compartido. O la versión nueva ya está (y entonces tira ConfigChanged, sin guardar nada), o
 * espera a que esta decisión quede guardada.
 */
export async function finishTurn(db: RuntimeRoot, input: {
  conversationId: string; token: string; seq: number; stored: unknown; segmentStartAt: Date | null; turn: TurnRecord | null;
  /** La decisión anterior de esta corrida, si esta la reemplaza. */
  supersedes?: string | null;
  configVersion?: number | null;
}): Promise<{ behind: boolean; turnId: string | null }> {
  return db.$transaction(async (tx) => {
    if (input.turn !== null && input.configVersion != null) {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock_shared(hashtext('AgentRuntimeConfig'))`);
      const latest = await tx.$queryRawUnsafe<Array<{ number: number }>>(`SELECT "number" FROM "AgentRuntimeConfig" ORDER BY "number" DESC LIMIT 1`);
      if (latest[0] === undefined || Number(latest[0].number) !== input.configVersion) throw new ConfigChanged();
    }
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

/**
 * A quien decidía le sacaron el permiso (un mensaje que llegó con la pausa, u otro proceso) y no
 * puede guardar su turno; pero una llamada suya al modelo salió y no se pudo anotar en el consumo.
 * Esa cuenta no se pierde: queda sumada en la fila de ese mensaje, sin tocar nada más de ella. Si
 * no había fila, queda una de fallo (la reemplaza la decisión de quien tenga el permiso, que
 * conserva la cuenta).
 */
export async function noteUnrecordedCalls(db: RuntimeDb, input: { conversationId: string; triggerMessageId: string; segmentStartAt: Date | null; mode: TurnMode; agentVersion: string | null; calls: number }): Promise<void> {
  if (input.calls <= 0) return;
  await db.$executeRawUnsafe(
    `INSERT INTO "AgentTurn" ("id", "conversationId", "triggerMessageId", "segmentStartAt", "mode", "status", "failure", "agentVersion", "unrecordedCalls", "createdAt")
     VALUES ($1, $2, $3, $4::timestamp, $5, 'FALLO', 'LeaseLost', $6, $7::int, ${NOW})
     ON CONFLICT ("conversationId", "triggerMessageId") DO UPDATE SET "unrecordedCalls" = "AgentTurn"."unrecordedCalls" + EXCLUDED."unrecordedCalls"`,
    randomUUID(), input.conversationId, input.triggerMessageId, stamp(input.segmentStartAt), input.mode, input.agentVersion, input.calls,
  );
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
