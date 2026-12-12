/**
 * Evaluación offline: lo que contestan las rutas.
 *
 * Recibe todo desde afuera (quién entra, el cliente del modelo, las operaciones sobre la base) y
 * devuelve el estado y el cuerpo de la respuesta. Las rutas solo leen la sesión y el pedido. Así
 * las respuestas enteras se pueden probar sin red.
 *
 * El cuerpo lleva identificadores, cantidades y textos fijos. Nunca la clave, el texto de una
 * conversación ni el mensaje de un error: de un error se informa solo su nombre, por `log`.
 */
import type { AgentClientFailure, AgentClientResult } from "../model/client";
import type { ParseClient } from "../model/anthropic";
import type { StartResult } from "./assemble";
import { parseStartBody, type EvalKind } from "./plan";
import { errorKind, isGateMissing } from "./purge";
import type { CloseResult, MarkResult } from "./review-service";
import type { BatchResult } from "./run";
import { STOP_LABELS } from "./state";

export interface EvalHttp { status: number; body: Record<string, unknown> }
export type EvalAccess = { status: 200; userId: string } | { status: 401 } | { status: 403 };

interface Common {
  access: EvalAccess;
  /** ¿Desde este despliegue se puede escribir? En Vercel, solo producción. */
  writesAllowed: boolean;
  /** El cuerpo del pedido, ya leído como JSON. */
  body: unknown;
  log: (errorName: string) => void;
}

const GATE_MISSING: EvalHttp = { status: 409, body: { error: "Falta aplicar el cambio de base de la evaluación. Avisá a soporte.", code: "gate_missing" } };
const NOT_HERE: EvalHttp = { status: 409, body: { error: "Desde este entorno no se puede usar la evaluación. Hacelo desde producción.", code: "not_production" } };
export const CLIENT_ERRORS: Record<AgentClientFailure, string> = {
  not_production: "La evaluación solo corre en producción, que es donde está la clave del modelo.",
  no_key: "Falta cargar la clave del modelo en el servidor.",
  sdk_log_enabled: "El servidor tiene activado el registro del SDK del modelo (ANTHROPIC_LOG). Hay que quitarlo antes de correr la evaluación.",
};
const START_ERRORS: Record<Exclude<StartResult, { ok: true }>["code"], string> = {
  no_knowledge: "Primero cargá el conocimiento del agente.",
  knowledge_invalid: "La versión vigente del conocimiento no se puede leer. Avisá a soporte.",
  leak_gate: "La prueba de fuga no está aprobada con el filtro y el conocimiento de ahora. Sin eso no se arma una evaluación.",
  run_open: "Ya hay una corrida abierta. Cerrala o descartala antes de armar otra.",
  not_enough_conversations: "No hay conversaciones resueltas en las cuatro semanas de la muestra que no hayan estado en otra corrida.",
  filter_failed: "El filtro falló en alguna conversación de la muestra. No se armó nada. Avisá a soporte: es un error para corregir.",
  busy: "Algo cambió mientras se armaba la corrida. No se armó nada: probá de nuevo.",
};
const MARK_ERRORS: Record<Exclude<MarkResult, { ok: true }>["code"], { status: number; error: string }> = {
  not_found: { status: 404, error: "No existe." },
  not_open: { status: 409, error: "La corrida no está en revisión." },
  invalid: { status: 400, error: "Pedido inválido" },
  not_your_turn: { status: 409, error: "Este paso no te toca a vos, o ya está hecho. Actualizá la página." },
  conflict: { status: 409, error: "Otra persona marcó este caso mientras lo mirabas. Actualizá la página." },
};
const CLOSE_ERRORS: Record<Exclude<CloseResult, { ok: true }>["code"], { status: number; error: string }> = {
  not_found: { status: 404, error: "No existe." },
  not_open: { status: 409, error: "La corrida ya se cerró, se descartó o se detuvo." },
  not_ready: { status: 409, error: "Todavía hay casos sin leer, segundas lecturas pendientes o casos para resolver." },
};

function denied(c: Common): EvalHttp | null {
  if (c.access.status === 401) return { status: 401, body: { error: "No autenticado" } };
  if (c.access.status === 403) return { status: 403, body: { error: "Sin permisos" } };
  return c.writesAllowed ? null : NOT_HERE;
}
async function guarded(c: Common, run: (userId: string) => Promise<EvalHttp>): Promise<EvalHttp> {
  const no = denied(c);
  if (no) return no;
  try { return await run((c.access as { userId: string }).userId); }
  catch (e) {
    if (isGateMissing(e)) return GATE_MISSING;
    c.log(errorKind(e));
    return { status: 500, body: { error: "Error interno" } };
  }
}
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Armar una corrida. */
export function evalStart(deps: Common & { start: (kind: EvalKind, userId: string) => Promise<StartResult> }): Promise<EvalHttp> {
  return guarded(deps, async (userId) => {
    const parsed = parseStartBody(deps.body);
    if (!parsed) return { status: 400, body: { error: "Pedido inválido" } };
    const result = await deps.start(parsed.kind, userId);
    if (result.ok) return { status: 201, body: { data: { runId: result.runId, number: result.number, sampleSize: result.sampleSize } } };
    return { status: 409, body: { error: START_ERRORS[result.code], code: result.code } };
  });
}

export const RUN_ACTIONS = ["batch", "close", "discard"] as const;

/** Correr una tanda, cerrar o descartar. */
export function evalRunAction(deps: Common & {
  /** Se pide recién al correr una tanda. */
  client: () => AgentClientResult;
  canRecord: () => Promise<boolean>;
  batch: (client: ParseClient, userId: string) => Promise<BatchResult>;
  close: (userId: string) => Promise<CloseResult>;
  discard: (userId: string) => Promise<CloseResult>;
}): Promise<EvalHttp> {
  return guarded(deps, async (userId) => {
    const body = deps.body;
    if (!isRecord(body) || Object.keys(body).length !== 1 || !(RUN_ACTIONS as readonly unknown[]).includes(body.action)) return { status: 400, body: { error: "Pedido inválido" } };
    if (body.action !== "batch") {
      const result = await (body.action === "close" ? deps.close(userId) : deps.discard(userId));
      return result.ok ? { status: 200, body: { data: { ok: true } } } : { status: CLOSE_ERRORS[result.code].status, body: { error: CLOSE_ERRORS[result.code].error, code: result.code } };
    }
    const built = deps.client();
    if (!built.ok) return { status: 409, body: { error: CLIENT_ERRORS[built.code], code: built.code } };
    // Si no se va a poder dejar anotada cada llamada, no se llama al modelo.
    if (!(await deps.canRecord())) return { status: 503, body: { error: "No se puede registrar el consumo del modelo. No se corrió nada.", code: "record_failed" } };
    const result = await deps.batch(built.client, userId);
    if (result.ok) return { status: 200, body: { data: { status: result.status, progress: result.progress } } };
    switch (result.code) {
      case "stopped": return { status: 409, body: { error: `La corrida se detuvo: ${STOP_LABELS[result.reason].toLowerCase()}.`, code: "stopped", reason: result.reason } };
      case "busy": return { status: 409, body: { error: "Ya hay una tanda corriendo. Esperá a que termine.", code: "busy" } };
      case "record_failed": return { status: 503, body: { error: "No se pudo registrar el consumo del modelo, y la tanda se frenó para no gastar sin registro. Avisá a soporte.", code: "record_failed" } };
      default: return { status: 409, body: { error: "No hay una corrida para correr.", code: "no_run" } };
    }
  });
}

/** "leak": en el paso 2, quien lee marca que quedó un dato. No lleva marca. */
export const MARK_STEPS = ["expected", "judgement", "resolution", "leak"] as const;
export type MarkStep = (typeof MARK_STEPS)[number];

/** Guardar un paso de la lectura de un caso. */
export function evalMark(deps: Common & { save: (step: MarkStep, mark: unknown, userId: string) => Promise<MarkResult> }): Promise<EvalHttp> {
  return guarded(deps, async (userId) => {
    const body = deps.body;
    if (!isRecord(body) || Object.keys(body).some((k) => k !== "step" && k !== "mark") || !(MARK_STEPS as readonly unknown[]).includes(body.step)) return { status: 400, body: { error: "Pedido inválido" } };
    const result = await deps.save(body.step as MarkStep, body.mark, userId);
    if (result.ok) return { status: 200, body: { data: { stopped: result.stopped } } };
    return { status: MARK_ERRORS[result.code].status, body: { error: MARK_ERRORS[result.code].error, code: result.code } };
  });
}
