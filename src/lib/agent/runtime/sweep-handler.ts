/**
 * El barrido periódico del agente, pedido por una tarea programada (20/12).
 *
 * Es el núcleo de POST /api/sync/agent-runtime-sweep. Lo llama cada pocos minutos una tarea de
 * GitHub Actions (.github/workflows/agent-runtime-sweep.yml), sin sesión: se autoriza con un
 * secreto propio, AGENT_RUNTIME_SWEEP_SECRET, que no se comparte con ninguna otra tarea.
 *
 *  1. Secreto sin cargar, corto o que no viaja entero en un encabezado → 503, sin tocar la base.
 *  2. Authorization: Bearer <secreto>, comparado en tiempo constante → si no coincide, 401 sin cuerpo.
 *  3. Fuera de producción, o antes del cambio de base → 200 "off", sin tocar nada.
 *  4. Vacía el texto vencido, también con el agente apagado (por la variable del servidor o por la
 *     configuración: → 200 "off" con lo vaciado), y decide lo pendiente si está prendido → 200 con
 *     cantidades (production.ts).
 *     Si hubo un barrido hace menos de cinco minutos, o al pedido no le queda tiempo → 200 "busy", sin hacer nada.
 *  5. Si algo falla → 500 sin detalle. Al registro va solo el tipo de error.
 *  6. Cada respuesta 200, también "busy", lleva `alert`: el aviso de una falla pendiente de confirmación
 *     ("identificador.número", sweep-alert.ts) o "". La tarea lo confirma con un segundo pedido (handleAck).
 *
 * La respuesta lleva solo el estado, cantidades y el aviso opaco: nunca un dato de una conversación, un texto
 * ni un mensaje de error.
 *
 * La confirmación (POST /api/sync/agent-runtime-sweep/ack, handleAck) usa el mismo secreto y hace una sola cosa:
 * retirar el aviso si coinciden el identificador y el número. No barre ni lee otra cosa.
 */
import { isUsableSecret, verifyBearer } from "../../sync/bearer-auth";
import { failureCode } from "./failure-code";
import { ALERT_TOKEN } from "./sweep-alert";
import type { SweepResult } from "./production";

export const SWEEP_SECRET_ENV = "AGENT_RUNTIME_SWEEP_SECRET";
/** Cuántas conversaciones toma un barrido, como mucho. El resto queda para el siguiente. */
export const SWEEP_LIMIT = 20;

const ONE_HEADER_VALUE = /^[\x21-\x7E]+$/;

export interface SweepResponse { status: number; body: Record<string, string | number> | null }

/** ¿El secreto está cargado y sirve? Sin eso, ni el barrido ni la confirmación tocan la base. */
function authorize(authorization: string | null, env: Record<string, string | undefined>): SweepResponse | null {
  const secret = env[SWEEP_SECRET_ENV];
  if (!isUsableSecret(secret) || !ONE_HEADER_VALUE.test(secret)) return { status: 503, body: { status: "unavailable" } };
  if (!verifyBearer(authorization, secret)) return { status: 401, body: null };
  return null;
}

export async function handleSweep(req: { authorization: string | null }, deps: { env: Record<string, string | undefined>; sweep: (limit: number) => Promise<SweepResult | "busy">; alert: () => Promise<string | null> }): Promise<SweepResponse> {
  const denied = authorize(req.authorization, deps.env);
  if (denied !== null) return denied;
  try {
    const r = await deps.sweep(SWEEP_LIMIT);
    // Después del barrido: así lleva también la falla que acaba de dejar. Lo que no tiene la forma de un aviso no sale.
    const found = await deps.alert();
    const alert = found !== null && ALERT_TOKEN.test(found) ? found : "";
    if (r === "busy") return { status: 200, body: { status: "busy", alert } };
    return { status: 200, body: { status: r.mode === "apagado" ? "off" : "ok", pending: r.pending, ran: r.ran, turns: r.turns, failed: r.failed, purged: r.purged, recovered: r.recovered, behind: r.behind, lostNotesFailed: r.recoveryFailed ? 1 : 0, alert } };
  } catch (e) {
    const code = failureCode(e);
    console.error("[sync/agent-runtime-sweep]", code);
    return { status: 500, body: { status: "error" } };
  }
}

/** Lo que puede pesar el cuerpo de la confirmación. */
const ACK_MAX_BYTES = 64;
const ACK_BODY = /^\{"alert":"([0-9a-f]{16}\.[1-9][0-9]{0,5})"\}$/;

/**
 * La confirmación de recepción del aviso: cuerpo exacto {"alert":"identificador.número"}. 200 "acked" si lo retiró,
 * 200 "stale" si ya no estaba pendiente o hay una falla posterior (no toca nada: repetirla es inocua), 400 si el
 * cuerpo no tiene esa forma. Los mismos 503 y 401 que el barrido, sin tocar la base.
 */
export async function handleAck(req: { authorization: string | null; body: string }, deps: { env: Record<string, string | undefined>; ack: (token: string) => Promise<"acked" | "stale"> }): Promise<SweepResponse> {
  const denied = authorize(req.authorization, deps.env);
  if (denied !== null) return denied;
  const m = req.body.length <= ACK_MAX_BYTES ? ACK_BODY.exec(req.body) : null;
  if (m === null) return { status: 400, body: { status: "invalid" } };
  try {
    return { status: 200, body: { status: await deps.ack(m[1]) } };
  } catch (e) {
    // Solo el código fijo, como en el barrido: el error no se imprime (src/lib/no-raw-error-log.test.ts).
    const code = failureCode(e);
    console.error("[sync/agent-runtime-sweep/ack]", code);
    return { status: 500, body: { status: "error" } };
  }
}
