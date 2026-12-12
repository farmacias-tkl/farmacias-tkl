/**
 * Evaluación offline: con qué modelos corre, y la huella de esa configuración.
 *
 * La decisión de cada caso se arma con la configuración base (la del agente). Para tres tareas
 * se prueba además el otro modelo, con LA MISMA entrada que recibió el de base en esa tarea:
 * así la comparación es tarea por tarea, sin que un error de arriba contamine lo de abajo.
 *
 * Una corrida vale para las instrucciones y los modelos con los que se armó. Si cambian, la
 * huella cambia y la corrida se detiene: no mezcla dos versiones.
 */
import { createHash } from "node:crypto";
import type { ModelTask } from "../core/model";
import { DEFAULT_TASKS, SYSTEM_PROMPTS } from "../model/anthropic";

/** El otro modelo que se prueba en cada tarea. Verificar no se compara. */
export const ALTERNATIVE_MODELS: Readonly<Partial<Record<ModelTask, string>>> = {
  classify: "claude-sonnet-5-5",
  draft: "claude-haiku-5-5",
  extract: "claude-haiku-5-5",
};

export function modelFingerprint(): string {
  const tasks = (Object.keys(DEFAULT_TASKS) as ModelTask[]).sort();
  const data = tasks.map((task) => ({ task, prompt: SYSTEM_PROMPTS[task], ...DEFAULT_TASKS[task], alternative: ALTERNATIVE_MODELS[task] ?? null }));
  return createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 12);
}
