/**
 * El aviso de una falla del barrido, hasta que la tarea programada confirma que lo recibió (22/12, arreglo 4.3).
 *
 * Antes el aviso se borraba apenas la tarea lo leía: si la respuesta se perdía, o la tarea se cortaba, nadie se
 * enteraba. Ahora queda pendiente hasta una confirmación efectiva:
 *  - Una falla deja el aviso pendiente con un identificador opaco (al azar, sin relación con ninguna
 *    conversación) y un número de falla. Si ya había uno pendiente, conserva el identificador y sube el número:
 *    una falla nueva nunca pisa a otra en silencio.
 *  - La tarea programada recibe "identificador.número" en cada respuesta (también cuando el barrido está ocupado),
 *    hace fallar la corrida para que GitHub avise y después lo confirma con un segundo pedido.
 *  - La confirmación retira el aviso solo si coinciden exactamente el identificador y el número. La de una falla
 *    anterior no retira una nueva, y repetirla no hace nada.
 *  - Sin confirmación (se perdió la respuesta, falló el segundo pedido, se cortó la tarea) el aviso sigue
 *    pendiente para la corrida siguiente.
 *
 * Es UNA fila de "SyncLog", siempre la misma (ALERT_ROW), aparte del turno del barrido: el turno se pisa cada cinco
 * minutos y el aviso no. Pendiente: status PARTIAL, message = identificador, rowsProcessed = número. Confirmado: SUCCESS.
 */
import { randomBytes } from "node:crypto";
import type { RuntimeDb } from "./store";

export const ALERT_ROW = "agent-runtime-alert";
/** El aviso como viaja: identificador de 16 hexadecimales, un punto y el número de falla. */
export const ALERT_TOKEN = /^([0-9a-f]{16})\.([1-9][0-9]{0,5})$/;

const NOW = "timezone('utc', now())";

/** Deja pendiente el aviso de una falla (`by`: quién la vio). Devuelve el aviso que quedó. */
export async function raiseAlert(db: RuntimeDb, by: "CRON" | "WEBHOOK"): Promise<string> {
  const rows = await db.$queryRawUnsafe<Array<{ id: string; seq: number }>>(
    `INSERT INTO "SyncLog" AS s (id, source, status, message, "rowsProcessed", "syncDate", "triggeredBy", "createdAt")
     VALUES ('${ALERT_ROW}', 'EMOZION', 'PARTIAL', $1, 1, ${NOW}::date, $2::"SyncTrigger", ${NOW})
     ON CONFLICT (id) DO UPDATE SET
       message = CASE WHEN s.status = 'PARTIAL' THEN s.message ELSE EXCLUDED.message END,
       "rowsProcessed" = CASE WHEN s.status = 'PARTIAL' THEN LEAST(s."rowsProcessed" + 1, 999999) ELSE 1 END,
       status = 'PARTIAL', "syncDate" = EXCLUDED."syncDate", "triggeredBy" = EXCLUDED."triggeredBy", "createdAt" = EXCLUDED."createdAt"
     RETURNING s.message AS id, s."rowsProcessed" AS seq`, randomBytes(8).toString("hex"), by);
  return `${rows[0].id}.${rows[0].seq}`;
}

/** El aviso pendiente, o `null`. */
export async function currentAlert(db: RuntimeDb): Promise<string | null> {
  const rows = await db.$queryRawUnsafe<Array<{ id: string; seq: number }>>(
    `SELECT message AS id, "rowsProcessed" AS seq FROM "SyncLog" WHERE id = '${ALERT_ROW}' AND status = 'PARTIAL'`);
  const token = rows.length === 0 ? null : `${rows[0].id}.${rows[0].seq}`;
  return token !== null && ALERT_TOKEN.test(token) ? token : null;
}

/**
 * La confirmación de recepción. `acked`: era el aviso pendiente y quedó retirado. `stale`: ya no estaba pendiente,
 * o hay una falla posterior (otro número): no se toca nada. Lo que no tiene la forma de un aviso no llega acá.
 */
export async function ackAlert(db: RuntimeDb, token: string): Promise<"acked" | "stale"> {
  const m = ALERT_TOKEN.exec(token);
  if (m === null) return "stale";
  const n = await db.$executeRawUnsafe(
    `UPDATE "SyncLog" SET status = 'SUCCESS', "createdAt" = ${NOW} WHERE id = '${ALERT_ROW}' AND status = 'PARTIAL' AND message = $1 AND "rowsProcessed" = $2::int`,
    m[1], Number(m[2]));
  return n === 1 ? "acked" : "stale";
}
