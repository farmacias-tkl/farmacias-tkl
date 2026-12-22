/**
 * El turno del barrido (21/12): quién barre ahora, y cada cuánto.
 *
 * El barrido lo piden dos: los propios eventos de Emozion y la tarea de GitHub, que no es puntual.
 * Entre los dos, como máximo uno cada SWEEP_SECONDS. Cada pedido puede caer en un proceso distinto, así que el
 * turno se toma en la base y en una sola sentencia: de los que llegan a la vez, gana uno.
 *
 * El turno es UNA fila de "SyncLog", siempre la misma (SWEEP_ROW): no crece y no hace falta cambiar
 * la base. Deja a la vista cuándo empezó el último barrido, cuánto tardó y qué encontró, en
 * cantidades. Un barrido que se cortó por la mitad queda en PARTIAL y sin duración; el turno siguiente
 * se puede tomar igual, porque lo que cuenta es cuándo empezó.
 *
 * El turno evita barridos de más. Que dos barridos no decidan ni gasten dos veces no depende de él:
 * lo garantiza el permiso de cada conversación (store.ts, claim).
 */
import { randomUUID } from "node:crypto";
import type { RuntimeDb } from "./store";

export const SWEEP_ROW = "agent-runtime-sweep";
/** Cada cuánto, como mucho, hay un barrido, lo pida quien lo pida. Es más que lo que puede durar uno (la función se corta a los 60 segundos). */
export const SWEEP_SECONDS = 5 * 60;

const NOW = "timezone('utc', now())";

/** Toma el turno (`by`: quién lo pide, la tarea o un evento) si el último barrido empezó hace `gapSeconds` o más. Devuelve la marca de ese turno, o `null` si no toca. */
export async function claimSweep(db: RuntimeDb, by: "CRON" | "WEBHOOK", gapSeconds: number = SWEEP_SECONDS): Promise<string | null> {
  const turn = randomUUID();
  const rows = await db.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "SyncLog" AS s (id, source, status, message, "syncDate", "triggeredBy", "createdAt")
     VALUES ('${SWEEP_ROW}', 'EMOZION', 'PARTIAL', $1, ${NOW}::date, $3::"SyncTrigger", ${NOW})
     ON CONFLICT (id) DO UPDATE SET status = 'PARTIAL', message = $1, "rowsProcessed" = NULL,
       -- Una falla de la recuperación que la tarea programada todavía no informó se conserva hasta que la lea.
       warnings = CASE WHEN s.warnings->>'recoveryFailed' = '1' OR s.warnings->>'alertPending' = '1' THEN '{"alertPending":1}'::jsonb END, "durationMs" = NULL, "syncDate" = EXCLUDED."syncDate", "triggeredBy" = EXCLUDED."triggeredBy", "createdAt" = EXCLUDED."createdAt"
     WHERE s."createdAt" <= ${NOW} - ($2::int * interval '1 second')
     RETURNING s.id`, turn, gapSeconds, by);
  return rows.length === 0 ? null : turn;
}

/**
 * Cómo terminó ese turno: solo cantidades. `null`: falló. `PARTIAL`: había conversaciones pendientes y
 * no llegó a decidir ninguna; quedan para el turno siguiente. La hora del turno no se toca. Si otro barrido ya tomó el turno siguiente, no toca nada.
 */
export async function finishSweep(db: RuntimeDb, turn: string, counts: Readonly<Record<string, number>> | null, unfinished = false, alertRead = false): Promise<void> {
  // El aviso pendiente de una falla anterior se conserva, salvo que este turno ya lo haya informado (`alertRead`).
  await db.$executeRawUnsafe(
    `UPDATE "SyncLog" SET status = $2::"SyncStatus", "rowsProcessed" = $3::int,
       warnings = CASE WHEN $4::jsonb IS NULL THEN warnings WHEN $5::boolean OR warnings IS NULL OR warnings->>'alertPending' IS NULL THEN $4::jsonb ELSE $4::jsonb || '{"alertPending":1}'::jsonb END, "durationMs" = GREATEST(0, (extract(epoch FROM ${NOW} - "createdAt") * 1000)::int)
     WHERE id = '${SWEEP_ROW}' AND message = $1`,
    turn, counts === null ? "ERROR" : unfinished ? "PARTIAL" : "SUCCESS", counts?.turns ?? null, counts === null ? null : JSON.stringify(counts), alertRead);
}

/** ¿Hay una falla de la recuperación, de un turno anterior, que la tarea programada todavía no informó? */
export async function pendingAlert(db: RuntimeDb, turn: string): Promise<boolean> {
  const rows = await db.$queryRawUnsafe<Array<{ a: boolean }>>(`SELECT (warnings->>'alertPending' = '1') AS a FROM "SyncLog" WHERE id = '${SWEEP_ROW}' AND message = $1`, turn);
  return rows[0]?.a === true;
}
