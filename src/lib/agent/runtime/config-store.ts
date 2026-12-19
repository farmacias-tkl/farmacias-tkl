/**
 * La configuración del agente y el texto de sus decisiones, en la base (20/12).
 *
 * Cada cambio de configuración es una fila nueva; vale la de número más alto. Si esa fila no tiene
 * la forma esperada el agente queda apagado: no se busca una anterior que sí valga.
 *
 * El texto que generó el agente (AgentTurn.text, note y decision) se guarda `retentionDays` días y
 * después se vacía. La fila queda, con sus códigos: sirve para contar.
 */
import type { UserRole } from "@prisma/client";
import { utcTimestampParam } from "../../call-center/metrics/business-time";
import { canConfigureAgentRuntime } from "../../permissions";
import { parseRuntimeConfig, type RuntimeConfig } from "./config";
import { isMissingAgentTables, type RuntimeDb } from "./store";

export interface CurrentConfig {
  number: number;
  createdAt: Date;
  createdById: string | null;
  /** `null`: la última fila no tiene la forma esperada. El agente queda apagado. */
  config: RuntimeConfig | null;
}

/** La configuración vigente. `null`: no hay ninguna, o el gate todavía no se aplicó. */
export async function loadCurrentConfig(db: RuntimeDb): Promise<CurrentConfig | null> {
  let rows: Array<{ number: number; createdAt: Date; createdById: string | null; document: unknown }>;
  try {
    rows = await db.$queryRawUnsafe(`SELECT "number", "createdAt", "createdById", "document" FROM "AgentRuntimeConfig" ORDER BY "number" DESC LIMIT 1`);
  } catch (e) { if (isMissingAgentTables(e)) return null; throw e; }
  const row = rows[0];
  if (row === undefined) return null;
  return { number: Number(row.number), createdAt: row.createdAt, createdById: row.createdById, config: parseRuntimeConfig(row.document) };
}

/** Guarda una versión nueva. Lo que no tiene la forma exacta no se guarda. Devuelve su número. */
export async function saveConfig(db: RuntimeDb, document: unknown, userId: string): Promise<number | null> {
  const config = parseRuntimeConfig(document);
  if (config === null) return null;
  const rows = await db.$queryRawUnsafe<Array<{ number: number }>>(
    // La hora, en UTC como el resto de estas tablas: desde ese momento vale esta versión (worker.ts, notBefore).
    `INSERT INTO "AgentRuntimeConfig" ("createdById", "document", "createdAt") VALUES ($1, $2::jsonb, timezone('utc', now())) RETURNING "number"`, userId, JSON.stringify(config),
  );
  return Number(rows[0].number);
}

export type LockedSave = { ok: true; number: number; previousMode: string | null } | { ok: false; code: "forbidden" | "invalid" };

/**
 * Guarda una versión nueva, para llamar DENTRO de una transacción. Vuelve a leer al usuario con su
 * fila bloqueada: tiene que existir, estar activo y ser de Dirección en ese momento. Y pone en fila
 * a los que guardan a la vez: el modo anterior que devuelve es el de la versión inmediatamente
 * anterior a esta, no el que había cuando empezó el pedido.
 */
export async function saveConfigLocked(tx: RuntimeDb, userId: string, document: unknown): Promise<LockedSave> {
  const config = parseRuntimeConfig(document);
  if (config === null) return { ok: false, code: "invalid" };
  const users = await tx.$queryRawUnsafe<Array<{ active: boolean; role: string }>>(`SELECT "active", "role"::text AS role FROM "User" WHERE "id" = $1 FOR UPDATE`, userId);
  if (users[0] === undefined || users[0].active !== true || !canConfigureAgentRuntime({ role: users[0].role as UserRole })) return { ok: false, code: "forbidden" };
  // De a uno: el que llega segundo espera acá hasta que el primero termina su transacción.
  await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('AgentRuntimeConfig'))`);
  const previous = await tx.$queryRawUnsafe<Array<{ document: unknown }>>(`SELECT "document" FROM "AgentRuntimeConfig" ORDER BY "number" DESC LIMIT 1`);
  const number = await saveConfig(tx, config, userId);
  if (number === null) return { ok: false, code: "invalid" };
  return { ok: true, number, previousMode: previous[0] === undefined ? null : parseRuntimeConfig(previous[0].document)?.mode ?? null };
}

export const DEFAULT_RETENTION_DAYS = 7;

/** Vacía el texto de las decisiones más viejas que `retentionDays`. Devuelve cuántas filas vació. */
export async function purgeTurnText(db: RuntimeDb, retentionDays: number, now: Date): Promise<number> {
  const days = Number.isInteger(retentionDays) && retentionDays >= 1 ? retentionDays : DEFAULT_RETENTION_DAYS;
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  try {
    return await db.$executeRawUnsafe(
      `UPDATE "AgentTurn" SET "text" = NULL, "note" = NULL, "decision" = NULL
       WHERE "createdAt" < $1::timestamp AND ("text" IS NOT NULL OR "note" IS NOT NULL OR "decision" IS NOT NULL)`,
      utcTimestampParam(cutoff),
    );
  } catch (e) { if (isMissingAgentTables(e)) return 0; throw e; }
}

/** Cuántas decisiones vencidas siguen con texto. Tiene que dar 0 después de vaciar. */
export async function expiredTurnsWithText(db: RuntimeDb, retentionDays: number, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  const rows = await db.$queryRawUnsafe<Array<{ n: bigint }>>(
    `SELECT count(*) AS n FROM "AgentTurn" WHERE "createdAt" < $1::timestamp AND ("text" IS NOT NULL OR "note" IS NOT NULL OR "decision" IS NOT NULL)`, utcTimestampParam(cutoff),
  );
  return Number(rows[0].n);
}

export interface TurnRow {
  id: string; conversationId: string; createdAt: Date; mode: string; status: string; action: string | null; reason: string | null; topic: string | null;
  needsHuman: boolean; checkAction: string | null; checkReason: string | null; failure: string | null; ms: number | null; knowledgeVersion: number | null; agentVersion: string | null;
  /** Lo que el agente habría contestado. `null` si no contestaba, o si ya venció el plazo de conservación. */
  text: string | null;
  note: string | null;
}

/** Las últimas decisiones, de la más nueva a la más vieja. El texto vencido no sale aunque todavía no se haya vaciado. */
export async function recentTurns(db: RuntimeDb, options: { limit: number; retentionDays: number; now: Date }): Promise<TurnRow[]> {
  const cutoff = new Date(options.now.getTime() - options.retentionDays * 24 * 60 * 60 * 1000);
  return db.$queryRawUnsafe<TurnRow[]>(
    `SELECT id, "conversationId", "createdAt", mode, status, action, reason, topic, "needsHuman", "checkAction", "checkReason", failure, ms, "knowledgeVersion", "agentVersion",
            CASE WHEN "createdAt" >= $2::timestamp THEN "text" END AS "text", CASE WHEN "createdAt" >= $2::timestamp THEN "note" END AS "note"
     FROM "AgentTurn" ORDER BY "createdAt" DESC, id LIMIT $1::int`,
    options.limit, utcTimestampParam(cutoff),
  );
}

/** Cuántas decisiones hubo desde `since`, por modo, estado, acción y tema. Sin texto. */
export async function turnTotals(db: RuntimeDb, since: Date): Promise<Array<{ mode: string; status: string; action: string | null; topic: string | null; n: number }>> {
  const rows = await db.$queryRawUnsafe<Array<{ mode: string; status: string; action: string | null; topic: string | null; n: bigint }>>(
    `SELECT mode, status, action, topic, count(*) AS n FROM "AgentTurn" WHERE "createdAt" >= $1::timestamp GROUP BY 1, 2, 3, 4 ORDER BY n DESC`, utcTimestampParam(since),
  );
  return rows.map((r) => ({ ...r, n: Number(r.n) }));
}
