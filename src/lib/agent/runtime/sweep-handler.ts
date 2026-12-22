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
 *
 * La respuesta lleva solo el estado y cantidades: nunca un identificador, un texto ni un mensaje de error.
 */
import { isUsableSecret, verifyBearer } from "../../sync/bearer-auth";
import { failureCode } from "./failure-code";
import type { SweepResult } from "./production";

export const SWEEP_SECRET_ENV = "AGENT_RUNTIME_SWEEP_SECRET";
/** Cuántas conversaciones toma un barrido, como mucho. El resto queda para el siguiente. */
export const SWEEP_LIMIT = 20;

const ONE_HEADER_VALUE = /^[\x21-\x7E]+$/;

export interface SweepResponse { status: number; body: Record<string, string | number> | null }

export async function handleSweep(req: { authorization: string | null }, deps: { env: Record<string, string | undefined>; sweep: (limit: number) => Promise<SweepResult | "busy"> }): Promise<SweepResponse> {
  const secret = deps.env[SWEEP_SECRET_ENV];
  if (!isUsableSecret(secret) || !ONE_HEADER_VALUE.test(secret)) return { status: 503, body: { status: "unavailable" } };
  if (!verifyBearer(req.authorization, secret)) return { status: 401, body: null };
  try {
    const r = await deps.sweep(SWEEP_LIMIT);
    if (r === "busy") return { status: 200, body: { status: "busy" } };
    return { status: 200, body: { status: r.mode === "apagado" ? "off" : "ok", pending: r.pending, ran: r.ran, turns: r.turns, failed: r.failed, purged: r.purged, recovered: r.recovered, behind: r.behind, lostNotesFailed: r.recoveryFailed ? 1 : 0 } };
  } catch (e) {
    const code = failureCode(e);
    console.error("[sync/agent-runtime-sweep]", code);
    return { status: 500, body: { status: "error" } };
  }
}
