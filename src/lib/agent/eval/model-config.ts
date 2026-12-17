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
import type { BaseTask, RedactedTask } from "../core/model";
import { DEFAULT_TASKS, REDACTED_PROMPTS, REDACTED_TASKS, SYSTEM_PROMPTS } from "../model/anthropic";

/** El otro modelo que se prueba en cada tarea. Verificar no se compara. */
export const ALTERNATIVE_MODELS: Readonly<Partial<Record<BaseTask, string>>> = {
  classify: "claude-sonnet-5-5",
  draft: "claude-haiku-5-5",
  extract: "claude-haiku-5-5",
};

/** En modo redactado entran las tareas que corren en ese modo (17/12): las dos suyas, verificar y leer el pedido. Cambiar las de un modo no mueve la huella del otro. */
export function modelFingerprint(style?: "redactado"): string {
  const tasks = (Object.keys(DEFAULT_TASKS) as BaseTask[]).sort();
  const data = tasks.map((task) => ({ task, prompt: SYSTEM_PROMPTS[task], ...DEFAULT_TASKS[task], alternative: ALTERNATIVE_MODELS[task] ?? null }));
  const redacted = (Object.keys(REDACTED_TASKS) as RedactedTask[]).sort().map((task) => ({ task, prompt: REDACTED_PROMPTS[task], ...REDACTED_TASKS[task] }));
  return createHash("sha256").update(JSON.stringify(style === "redactado" ? [...data.filter((d) => d.task === "verify" || d.task === "extract"), ...redacted] : data)).digest("hex").slice(0, 12);
}
