/**
 * El modelo, con los frenos de una decisión sobre una conversación real (20/12). PURO.
 *
 *  - Una llamada de cada tarea por decisión (más el reintento de redacción del modo redactado): es
 *    lo que reserva el tope de gasto (budget.ts). La segunda no sale.
 *  - Una llamada arranca solo si, tardando lo máximo, termina antes del plazo de la función.
 *  - Si una llamada no se pudo registrar en el consumo, no sale ninguna más.
 *  - Antes de CADA llamada se pregunta si sigue autorizada: que el agente siga prendido y que la
 *    prueba de fuga siga aprobada y vigente para el filtro de esta decisión (21/12). La respuesta
 *    de la llamada anterior no vale para la siguiente. Si no se puede comprobar, no sale.
 * Una llamada frenada es, para el motor, una falla del modelo: pasa a una persona. No gastó nada.
 */
import type { AgentModel, ModelTask } from "../core/model";

export interface GuardOptions {
  now(): Date;
  /** Hasta cuándo puede terminar una llamada. */
  deadline: Date;
  /** Lo que puede tardar una llamada, como mucho. */
  callMaxMs: number;
  /** Si alguna llamada no se pudo registrar. */
  recordFailed(): boolean;
  /**
   * ¿Esta llamada puede salir ahora? Se pregunta antes de cada una. Si dice que no, o si tira, no
   * sale. Sin esta opción no se mira.
   */
  allowed?(): Promise<boolean>;
  /** Aviso de una llamada que no salió, con el motivo. */
  onBlocked?(task: ModelTask, why: "repetida" | "sin_tiempo" | "sin_registro" | "no_autorizada"): void;
}

export function guardModel(inner: AgentModel, options: GuardOptions): AgentModel {
  const started = new Set<string>();
  const blocked = { ok: false, failure: "error", usage: null } as const;
  const guarded = <I, O>(task: ModelTask, call: (input: I) => Promise<O>) => async (input: I): Promise<O> => {
    if (options.recordFailed()) { options.onBlocked?.(task, "sin_registro"); return blocked as O; }
    const key = task === "compose" && (input as { rejected?: unknown }).rejected !== undefined ? "compose:reintento" : task;
    if (started.has(key)) { options.onBlocked?.(task, "repetida"); return blocked as O; }
    if (options.allowed !== undefined) {
      let allowed = false;
      try { allowed = (await options.allowed()) === true; } catch { /* sin comprobar no sale */ }
      if (!allowed) { options.onBlocked?.(task, "no_autorizada"); return blocked as O; }
      // Mientras se comprobaba pudo salir otra llamada de la misma tarea.
      if (started.has(key)) { options.onBlocked?.(task, "repetida"); return blocked as O; }
    }
    if (options.now().getTime() + options.callMaxMs > options.deadline.getTime()) { options.onBlocked?.(task, "sin_tiempo"); return blocked as O; }
    started.add(key);
    return call(input);
  };
  return {
    classify: guarded("classify", (i: Parameters<AgentModel["classify"]>[0]) => inner.classify(i)),
    draft: guarded("draft", (i: Parameters<AgentModel["draft"]>[0]) => inner.draft(i)),
    verify: guarded("verify", (i: Parameters<AgentModel["verify"]>[0]) => inner.verify(i)),
    extract: guarded("extract", (i: Parameters<AgentModel["extract"]>[0]) => inner.extract(i)),
    ...(inner.understand ? { understand: guarded("understand", inner.understand.bind(inner)) } : {}),
    ...(inner.compose ? { compose: guarded("compose", inner.compose.bind(inner)) } : {}),
  };
}
