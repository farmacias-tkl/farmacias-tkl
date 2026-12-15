/**
 * Consultas de la bandeja: qué conversaciones entran en una página (con filtros, búsqueda y
 * orden) y lo que cada fila muestra de sus mensajes. Solo lectura.
 *
 * Los filtros se arman UNA sola vez, acá, en SQL: la cuenta total y las dos formas de ordenar
 * usan la misma condición. El filtro por operador es el mismo de operatorWhere
 * (operator-display.ts); inbox-list.smoke.ts comprueba que los dos den lo mismo.
 *
 * "Mayor espera" no tiene una columna guardada: se calcula sobre los mensajes de las
 * conversaciones abiertas que pasan el filtro, con el índice por conversación.
 *
 * "Trabado en el bot" (bot-stuck.ts) tampoco: abierta, sin respuesta pública de un operador y
 * con el mensaje de opción inválida del bot repetido. Es un filtro y va primero en "Mayor espera".
 */
import { Prisma, type ConversationStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { accountRef, type LabelAccount } from "./metrics/account-label";
import { arDayISO } from "./metrics/business-time";
import { configForDay, loadConfigVersions } from "./metrics/config";
import type { ConfigAccount } from "./metrics/config-schema";
import { waitContext } from "./metrics/now";
import type { WaitContext } from "./metrics/wait-level";
import { BOT_INVALID_OPTION_LIKE, BOT_STUCK_MIN_REPEATS } from "./bot-stuck";
import { queryDigits, type InboxSort } from "./inbox-pagination";
import type { OperatorFilter } from "./operator-display";

export interface InboxFilters {
  status: ConversationStatus | null;
  operator: OperatorFilter | null;
  /** Texto buscado: nombre del cliente o, si trae 3 dígitos o más, teléfono. */
  q: string | null;
  /** Solo las trabadas en el bot. */
  stuck?: boolean;
}

/** Mensajes de opción inválida del bot en la conversación `conv` (una expresión SQL con su id). */
const invalidOptionCount = (conv: Prisma.Sql) => Prisma.sql`(SELECT count(*) FROM "ConversationMessage" m
  WHERE m."conversationId" = ${conv} AND m.author = 'BOT' AND m.body ILIKE ${BOT_INVALID_OPTION_LIKE})`;

/** Comodines de LIKE escritos por quien busca: se buscan como texto. */
const likeLiteral = (s: string) => s.replace(/[!%_]/g, "!$&");

/**
 * El nombre se compara sin mayúsculas ni tildes ("dario" encuentra "Darío"), de los dos lados
 * igual. La ñ no se toca: es otra letra. Sin extensiones de la base.
 */
const ACCENTED = "áéíóúüàèìòù";
const PLAIN = "aeiouuaeiou";
const foldSql = (value: Prisma.Sql) => Prisma.sql`translate(lower(${value}), ${ACCENTED}, ${PLAIN})`;
const nameMatches = (pattern: string) => Prisma.sql`${foldSql(Prisma.sql`cu."displayName"`)} LIKE ${foldSql(Prisma.sql`${pattern}`)} ESCAPE '!'`;

/** Condición de la bandeja sobre `c` (Conversation) y `cu` (Customer). */
export function inboxWhereSql(f: InboxFilters, accounts: readonly LabelAccount[]): Prisma.Sql {
  const parts: Prisma.Sql[] = [];
  if (f.status) parts.push(Prisma.sql`c.status = ${f.status}::"ConversationStatus"`);

  const op = f.operator;
  if (op?.kind === "NONE") parts.push(Prisma.sql`c."externalAssigneeId" IS NULL`);
  if (op?.kind === "SYSTEM") {
    // "Sin tomar": las cuentas de sistema de la configuración y cualquier asignado que sea un bot.
    const system = accounts.filter((a) => accountRef(a.externalId, accounts).role === "SISTEMA").map((a) => a.externalId);
    parts.push(system.length > 0
      ? Prisma.sql`(c."externalAssigneeType" = 'AGENT_BOT' OR c."externalAssigneeId" IN (${Prisma.join(system)}))`
      : Prisma.sql`c."externalAssigneeType" = 'AGENT_BOT'`);
  }
  if (op?.kind === "ACCOUNT") {
    // Un bot y una persona pueden tener el mismo número: una cuenta es ese id cuando NO es un bot.
    parts.push(Prisma.sql`(c."externalAssigneeId" = ${op.account} AND (c."externalAssigneeType" IS NULL OR c."externalAssigneeType" <> 'AGENT_BOT'))`);
  }

  if (f.q) {
    const name = `%${likeLiteral(f.q)}%`;
    const digits = queryDigits(f.q);
    if (digits) {
      const phone = `%${digits}%`;
      parts.push(Prisma.sql`(${nameMatches(name)}
        OR regexp_replace(cu.phone, '[^0-9]', '', 'g') LIKE ${phone}
        OR regexp_replace(coalesce(c."customerPhoneSnapshot", ''), '[^0-9]', '', 'g') LIKE ${phone})`);
    } else {
      parts.push(nameMatches(name));
    }
  }
  if (f.stuck) {
    parts.push(Prisma.sql`(c.status <> 'RESUELTA'
      AND NOT EXISTS (SELECT 1 FROM "ConversationMessage" m
        WHERE m."conversationId" = c.id AND m.author = 'OPERATOR' AND NOT m."isPrivate")
      AND ${invalidOptionCount(Prisma.sql`c.id`)} >= ${BOT_STUCK_MIN_REPEATS})`);
  }
  return parts.length > 0 ? Prisma.join(parts, " AND ") : Prisma.sql`TRUE`;
}

const FROM = Prisma.sql`FROM "Conversation" c JOIN "Customer" cu ON cu.id = c."customerId"`;

/**
 * Última actividad de cada conversación: lo más nuevo entre su última actualización y su
 * último mensaje. Hace falta mirar los mensajes porque un mensaje nuevo en una conversación
 * que ya existe NO actualiza la fila de la conversación (processor.ts): solo con updatedAt, un
 * cliente que acaba de escribir podía quedar varias páginas atrás con una fecha vieja.
 * `greatest` ignora los nulos (conversación sin mensajes).
 */
const LAST_MESSAGE_JOIN = Prisma.sql`LEFT JOIN (
    SELECT m."conversationId" AS cid, max(m."sentAt") AS last_msg FROM "ConversationMessage" m GROUP BY 1
  ) lm ON lm.cid = c.id`;
const ACTIVITY = Prisma.sql`greatest(c."updatedAt", lm.last_msg)`;

/**
 * Un mensaje sin hora de Emozion se guarda con la hora cero (emozion-mappers.ts). No es un
 * mensaje de 1970: para la espera se lo trata como "sin hora" y no cuenta.
 */
const KNOWN_TIME = Prisma.sql`TIMESTAMP '1971-01-01'`;

/** Cuántas conversaciones pasan el filtro. */
export async function countInbox(f: InboxFilters, accounts: readonly LabelAccount[]): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ n: number }>>(Prisma.sql`SELECT count(*)::int AS n ${FROM} WHERE ${inboxWhereSql(f, accounts)}`);
  return rows[0]?.n ?? 0;
}

/**
 * Ids de una página, en orden.
 *  - "recent": por última actividad (ACTIVITY), la más reciente primero.
 *  - "wait": primero las trabadas en el bot (entre ellas, por su primer mensaje: el tiempo que
 *    dice su chip); después las que esperan (abiertas, con un mensaje del cliente sin respuesta
 *    pública de un operador después), de la que más espera a la que menos; después el resto,
 *    por última actividad. La espera se ordena desde el MISMO inicio que el número de la
 *    columna (waitClockStart, wait-level.ts): la salida del bot si no respondió ningún
 *    operador y está registrada; si no, el primer mensaje sin responder. Así nunca queda una
 *    fila de menos minutos arriba de una de más.
 * El id desempata: sin él, dos filas iguales podrían repetirse o saltearse entre páginas.
 *
 * Los tres pasos de "wait" van MATERIALIZED a propósito. Sin eso, con una búsqueda por nombre
 * el planificador estima que el filtro deja una sola fila y recalcula la espera de todas las
 * abiertas por cada fila del resultado: medido con 23.000 conversaciones, 10 segundos (95 con
 * todas abiertas) contra menos de medio segundo.
 */
export async function loadInboxPageIds(
  f: InboxFilters, accounts: readonly LabelAccount[], sort: InboxSort, page: { skip: number; take: number },
): Promise<string[]> {
  const where = inboxWhereSql(f, accounts);
  const rows = sort === "wait"
    ? await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        WITH f AS MATERIALIZED (
          SELECT c.id, c.status, ${ACTIVITY} AS activity ${FROM} ${LAST_MESSAGE_JOIN} WHERE ${where}
        ), o AS MATERIALIZED (
          SELECT f.id,
            (SELECT max(m."sentAt") FROM "ConversationMessage" m
              WHERE m."conversationId" = f.id AND m.author = 'OPERATOR' AND NOT m."isPrivate") AS last_op
          FROM f WHERE f.status <> 'RESUELTA'
        ), w AS MATERIALIZED (
          SELECT o.id,
            (SELECT min(m."sentAt") FROM "ConversationMessage" m
              WHERE m."conversationId" = o.id AND m.author = 'CUSTOMER' AND m."sentAt" > ${KNOWN_TIME}
                AND (o.last_op IS NULL OR m."sentAt" > o.last_op)) AS wait_start,
            (o.last_op IS NULL AND ${invalidOptionCount(Prisma.sql`o.id`)} >= ${BOT_STUCK_MIN_REPEATS}) AS stuck,
            CASE WHEN o.last_op IS NULL THEN
              (SELECT min(h."changedAt") FROM "ConversationStateHistory" h
                WHERE h."conversationId" = o.id AND h."fromStatus" = 'PENDIENTE'
                  AND h."toStatus" IN ('SIN_ASIGNAR', 'ASIGNADA'))
            END AS bot_exit
          FROM o
        )
        SELECT f.id FROM f LEFT JOIN w ON w.id = f.id
        ORDER BY coalesce(w.stuck, FALSE) DESC,
          CASE WHEN w.stuck THEN w.wait_start
               WHEN w.wait_start IS NULL THEN NULL
               ELSE coalesce(w.bot_exit, w.wait_start) END ASC NULLS LAST,
          f.activity DESC, f.id DESC
        LIMIT ${page.take} OFFSET ${page.skip}`)
    : await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT c.id ${FROM} ${LAST_MESSAGE_JOIN} WHERE ${where}
        ORDER BY ${ACTIVITY} DESC, c.id DESC
        LIMIT ${page.take} OFFSET ${page.skip}`);
  return rows.map((r) => r.id);
}

/** Lo que una fila muestra de sus mensajes. */
export interface InboxRowDetail {
  /** Último mensaje público (no una nota interna); null si no hay ninguno. El texto llega cortado. */
  last: { author: string; body: string | null } | null;
  /** Primer mensaje del cliente sin responder; null si no espera o está resuelta. */
  waitStart: Date | null;
  lastCustomerAt: Date | null;
  hasHumanResponse: boolean;
  botExitAt: Date | null;
  /** Primer mensaje del cliente con hora; null si no hay. */
  firstCustomerAt: Date | null;
  /** Mensajes de opción inválida que mandó el bot (bot-stuck.ts). */
  invalidOptionCount: number;
  /** Último mensaje de cualquier tipo; null si no hay. Con la última actualización da la última actividad. */
  lastMessageAt: Date | null;
}

/** Última actividad de una fila: lo más nuevo entre la actualización de la conversación y su último mensaje. */
export function lastActivity(updatedAt: Date, lastMessageAt: Date | null | undefined): Date {
  return lastMessageAt && lastMessageAt.getTime() > updatedAt.getTime() ? lastMessageAt : updatedAt;
}

/** Caracteres del último mensaje que salen de la base: algo más que la vista previa, nunca el mensaje entero. */
const PREVIEW_FETCH_CHARS = 200;

/**
 * Vista previa y datos de la espera de las conversaciones de una página. Nunca tira: sin este
 * dato las filas se muestran sin vista previa ni espera y la bandeja sigue funcionando.
 */
export async function loadInboxRowDetails(conversationIds: readonly string[]): Promise<Map<string, InboxRowDetail>> {
  const out = new Map<string, InboxRowDetail>();
  if (conversationIds.length === 0) return out;
  try {
    const rows = await prisma.$queryRaw<Array<{
      id: string; lastAuthor: string | null; lastBody: string | null; hasLast: boolean;
      waitStart: Date | null; lastCustomerAt: Date | null; hasHuman: boolean; botExitAt: Date | null; lastMessageAt: Date | null;
      firstCustomerAt: Date | null; invalidOptions: number;
    }>>(Prisma.sql`
      SELECT c.id,
        lp.author AS "lastAuthor", lp.body AS "lastBody", (lp.author IS NOT NULL) AS "hasLast",
        CASE WHEN c.status <> 'RESUELTA' THEN
          (SELECT min(m."sentAt") FROM "ConversationMessage" m
            WHERE m."conversationId" = c.id AND m.author = 'CUSTOMER' AND m."sentAt" > ${KNOWN_TIME}
              AND (a.last_op IS NULL OR m."sentAt" > a.last_op))
        END AS "waitStart",
        a.last_cust AS "lastCustomerAt",
        a.last_msg AS "lastMessageAt",
        a.first_cust AS "firstCustomerAt",
        a.invalid_options AS "invalidOptions",
        (a.last_op IS NOT NULL) AS "hasHuman",
        (SELECT min(h."changedAt") FROM "ConversationStateHistory" h
          WHERE h."conversationId" = c.id AND h."fromStatus" = 'PENDIENTE'
            AND h."toStatus" IN ('SIN_ASIGNAR', 'ASIGNADA')) AS "botExitAt"
      FROM "Conversation" c
      LEFT JOIN LATERAL (
        SELECT m.author::text AS author, left(m.body, ${PREVIEW_FETCH_CHARS}::int) AS body
        FROM "ConversationMessage" m
        WHERE m."conversationId" = c.id AND NOT m."isPrivate"
        ORDER BY m."sentAt" DESC, m.id DESC LIMIT 1
      ) lp ON TRUE
      LEFT JOIN LATERAL (
        SELECT max(m."sentAt") FILTER (WHERE m.author = 'OPERATOR' AND NOT m."isPrivate") AS last_op,
               max(m."sentAt") FILTER (WHERE m.author = 'CUSTOMER' AND m."sentAt" > ${KNOWN_TIME}) AS last_cust,
               min(m."sentAt") FILTER (WHERE m.author = 'CUSTOMER' AND m."sentAt" > ${KNOWN_TIME}) AS first_cust,
               (count(*) FILTER (WHERE m.author = 'BOT' AND m.body ILIKE ${BOT_INVALID_OPTION_LIKE}))::int AS invalid_options,
               max(m."sentAt") AS last_msg
        FROM "ConversationMessage" m WHERE m."conversationId" = c.id
      ) a ON TRUE
      WHERE c.id IN (${Prisma.join(conversationIds)})`);
    for (const r of rows) {
      out.set(r.id, {
        last: r.hasLast && r.lastAuthor ? { author: r.lastAuthor, body: r.lastBody } : null,
        waitStart: r.waitStart, lastCustomerAt: r.lastCustomerAt, hasHumanResponse: r.hasHuman, botExitAt: r.botExitAt,
        lastMessageAt: r.lastMessageAt, firstCustomerAt: r.firstCustomerAt, invalidOptionCount: r.invalidOptions ?? 0,
      });
    }
  } catch {
    console.error("[call-center] no se pudieron leer la vista previa y la espera de la bandeja");
  }
  return out;
}

/**
 * Cuentas (para nombrar operadores) y horario con umbrales (para el semáforo de espera) de la
 * configuración de métricas vigente hoy. Nunca tira: sin configuración las cuentas se muestran
 * por número y la espera sin semáforo.
 */
export async function loadInboxConfig(now: Date): Promise<{ accounts: readonly ConfigAccount[]; wait: WaitContext | null }> {
  try {
    const { versions } = await loadConfigVersions();
    return { accounts: configForDay(versions, arDayISO(now))?.data.accounts ?? [], wait: waitContext(versions, now) };
  } catch {
    return { accounts: [], wait: null };
  }
}
