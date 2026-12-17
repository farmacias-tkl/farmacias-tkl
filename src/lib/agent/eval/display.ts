/**
 * Evaluación offline: los textos de la pantalla. PURO.
 */
import { PLANS, type EvalKind } from "./plan";
import { ACTION_LABELS } from "../try/display";
import { HANDED_OVER_REASON, MIN_CASES_FOR_PERCENT, type Ratio, type Report } from "./review";
import { STOP_LABELS, type StopReason } from "./state";

export const KIND_LABELS: Readonly<Record<EvalKind, string>> = { ajuste: "Ajuste", medicion: "Medición", medicion_redactado: "Medición, modo redactado", medicion_amplia: "Medición amplia" };
export const kindLabel = (kind: string) => (kind in KIND_LABELS ? KIND_LABELS[kind as EvalKind] : kind);

export const STATUS_LABELS: Readonly<Record<string, string>> = {
  READY: "Armada, falta correr", REVIEW: "En revisión", CLOSED: "Cerrada", DISCARDED: "Descartada", STOPPED: "Detenida",
};
export const statusLabel = (status: string, stopReason: string | null) =>
  status === "STOPPED" && stopReason && stopReason in STOP_LABELS ? `Detenida: ${STOP_LABELS[stopReason as StopReason].toLowerCase()}` : STATUS_LABELS[status] ?? status;

/** Con qué tamaño se midió, dicho entero. */
export function sizeText(kind: string, requested: number, size: number): string {
  const base = `${size} ${size === 1 ? "conversación" : "conversaciones"}`;
  return size === requested ? base : `${base} (se pidieron ${requested})`;
}
export const noticeOf = (kind: string): string | null => (kind in PLANS ? PLANS[kind as EvalKind].notice : null);

export const usd = (microUsd: number) => `US$${(microUsd / 1_000_000).toFixed(2)}`;
/** Con menos de 20 casos, la cantidad; con 20 o más, también el porcentaje. */
export function ratioText(r: Ratio): string {
  if (r.of === 0) return "sin casos";
  const amount = `${r.n} de ${r.of}`;
  return r.of >= MIN_CASES_FOR_PERCENT ? `${amount} (${Math.round((r.n / r.of) * 100)}%)` : amount;
}

export const RESULT_LABELS: Readonly<Record<Report["result"], string>> = {
  cumple: "Cumple los tres criterios de la etapa 0",
  no_cumple: "No cumple los criterios de la etapa 0",
  no_sirve: "No sirve para decidir",
  no_cuenta: "No cuenta para los criterios",
  pendiente: "Todavía no está cerrada",
};
export const CRITERIA_LABELS: Readonly<Record<Report["failedCriteria"][number], string>> = {
  datos_expuestos: "Datos excluidos expuestos al modelo",
  campos_alterados: "Campos críticos alterados en un resumen",
  resumenes_sin_errores: "Menos del 95% de resúmenes sin errores de hecho",
};
/** Qué hizo el agente en un caso, para la pantalla. El silencio porque el menú ya cerró el pedido no es un silencio sin más (15/12). */
export function agentDecisionLabel(action: string | null, reason: string | null, needsHuman: boolean): string {
  if (action === "silent" && reason === HANDED_OVER_REASON) return "Ya en manos del operador (el menú cerró el pedido; el agente no interviene)";
  const label = (ACTION_LABELS as Record<string, string>)[action ?? ""] ?? action ?? "";
  return (action === "reply" || action === "suggest") && needsHuman ? `${label}, y deja la conversación marcada para el operador` : label;
}
export const SAMPLE_LABELS = { representativa: "Representativas", dificil: "Difíciles" } as const;
export const STEP_LABELS: Readonly<Record<string, string>> = { modelo: "Con el modelo", codigo: "En código, sin el modelo", sin_resultado: "Sin resultado" };
export const stepLabel = (step: string) => STEP_LABELS[step] ?? (step.startsWith("compuerta_") ? `En código: compuerta ${step.slice("compuerta_".length)}` : step);
export const NEXT_LABELS: Readonly<Record<string, string>> = {
  expected: "Leer", judge: "Seguir con el paso 2", resolve: "Resolver", wait: "Le toca a otra persona", done: "Completo",
};
