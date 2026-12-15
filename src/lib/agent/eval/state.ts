/**
 * Evaluación offline: los estados de una corrida y de un caso, y por qué se detiene una corrida.
 * Listas cerradas. PURO.
 */

/**
 *   READY      armada: se puede correr (pedirle al agente que decida cada caso).
 *   REVIEW     todos los casos tienen resultado: la revisan las personas.
 *   CLOSED     cerrada: con su informe.
 *   DISCARDED  descartada antes de cerrarla. Su texto se vacía en el momento.
 *   STOPPED    detenida por una condición (STOP_REASONS). No se reanuda.
 */
export const RUN_STATUSES = ["READY", "REVIEW", "CLOSED", "DISCARDED", "STOPPED"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
/** Mientras está en uno de estos, la corrida ocupa el único lugar de "corrida abierta". */
export const OPEN_STATUSES: readonly RunStatus[] = ["READY", "REVIEW"];

export const STOP_REASONS = ["LEAK_GATE", "FILTER_CHANGED", "KNOWLEDGE_CHANGED", "MODEL_CHANGED", "LEAK_MARKED", "CAP_REACHED"] as const;
export type StopReason = (typeof STOP_REASONS)[number];
export const STOP_LABELS: Readonly<Record<StopReason, string>> = {
  LEAK_GATE: "La prueba de fuga dejó de cumplirse",
  FILTER_CHANGED: "Cambió el filtro de datos o la lista de obras sociales desde que se armó",
  KNOWLEDGE_CHANGED: "Se cargó otra versión del conocimiento desde que se armó",
  MODEL_CHANGED: "Cambiaron las instrucciones del modelo o qué modelo hace cada tarea",
  LEAK_MARKED: "Una persona marcó que quedó un dato en una conversación",
  CAP_REACHED: "Se llegó al tope de gasto de la corrida",
};

export const CASE_STATUSES = ["PENDING", "RUNNING", "DONE", "FAILED"] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

export const READINGS = ["FIRST", "SECOND", "RESOLUTION"] as const;
export type Reading = (typeof READINGS)[number];

/**
 * ¿Una fuga marcada en una evaluación sigue bloqueando? Sí, hasta que la prueba de fuga vigente
 * sea una que empezó después de la marca: una prueba armada antes de conocer el hallazgo no lo
 * cubre, aunque se haya aprobado después y tenga un número más alto. `markedAt` es cuándo se
 * marcó cada una. Si falta un dato para comparar, bloquea.
 */
export function leakMarkBlocks(markedAt: ReadonlyArray<Date | null>, leakTestStartedAt: Date | null): boolean {
  if (markedAt.length === 0) return false;
  if (leakTestStartedAt === null) return true;
  return markedAt.some((at) => at === null || at.getTime() >= leakTestStartedAt.getTime());
}
