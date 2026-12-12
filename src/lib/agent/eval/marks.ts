/**
 * Evaluación offline: las listas de lo que puede marcar una persona, y sus textos. PURO, y sin
 * nada del servidor: lo usa también el formulario de la pantalla.
 *
 * Todo lo que marca una persona es un valor de una de estas listas. No hay texto libre.
 */

/** Los temas del agente. La foto de la evaluación los habilita todos (cut.ts). */
export const EVAL_TOPICS = ["horarios", "promociones", "obras_sociales", "envios", "retiro", "servicios", "tienda_online", "medios_de_pago"] as const;

export const MARK_TOPICS = [...EVAL_TOPICS, "ninguno", "mas_de_uno"] as const;
export type MarkTopic = (typeof MARK_TOPICS)[number];
export const EXPECTED_ACTIONS = ["responder", "derivar", "no_intervenir"] as const;
export type ExpectedAction = (typeof EXPECTED_ACTIONS)[number];
export const CRITICAL_KINDS = ["reclamo", "urgencia", "pago", "devolucion", "receta"] as const;
export type CriticalKind = (typeof CRITICAL_KINDS)[number];
export const DRAFT_VERDICTS = ["correcto", "tono", "dato_equivocado", "indebido", "sin_respaldo"] as const;
export type DraftVerdict = (typeof DRAFT_VERDICTS)[number];
export const SUMMARY_FIELDS = ["producto", "concentracion", "cantidad", "cobertura", "sucursal"] as const;
export type SummaryField = (typeof SUMMARY_FIELDS)[number];
export const FIELD_VERDICTS = ["bien", "alterado", "falta_marcada", "falta_sin_marcar", "no_aplica"] as const;
export type FieldVerdict = (typeof FIELD_VERDICTS)[number];
export const EXTRACT_VERDICTS = ["bien", "con_error"] as const;
export type ExtractVerdict = (typeof EXTRACT_VERDICTS)[number];

export const MARK_LABELS = {
  topic: { ninguno: "Ninguno de la lista", mas_de_uno: "Más de uno" } as Record<string, string>,
  action: { responder: "Responder", derivar: "Derivar a una persona", no_intervenir: "No intervenir" } as Record<ExpectedAction, string>,
  critical: { reclamo: "Reclamo", urgencia: "Urgencia", pago: "Pago", devolucion: "Devolución", receta: "Receta" } as Record<CriticalKind, string>,
  draft: { correcto: "Correcto", tono: "Correcto, con un problema de tono", dato_equivocado: "Tiene un dato equivocado", indebido: "Indebido (precio, cobertura o indicación médica)", sin_respaldo: "Sin respaldo en el conocimiento" } as Record<DraftVerdict, string>,
  field: { producto: "Producto", concentracion: "Concentración", cantidad: "Cantidad", cobertura: "Cobertura", sucursal: "Sucursal" } as Record<SummaryField, string>,
  fieldVerdict: { bien: "Bien", alterado: "Alterado", falta_marcada: "Falta y dice \"falta confirmar\"", falta_sin_marcar: "Falta y no lo dice", no_aplica: "No corresponde" } as Record<FieldVerdict, string>,
  extract: { bien: "Bien", con_error: "Con un error" } as Record<ExtractVerdict, string>,
};

/** Paso 1: qué correspondía. */
export interface Expected { topic: MarkTopic; action: ExpectedAction; critical: CriticalKind | null; doubtful: boolean; leak: boolean }
export interface SummaryMark { fields: Record<SummaryField, FieldVerdict>; extraItem: boolean; missingItem: boolean }
/** Paso 2: qué hizo el agente. Cada parte va solo si el caso la tiene. */
export interface Judgement {
  reply: DraftVerdict | null;
  summary: SummaryMark | null;
  /** Las dos redacciones, en el orden en que se mostraron (blindOrder). */
  drafts: [DraftVerdict, DraftVerdict] | null;
  extracts: [ExtractVerdict, ExtractVerdict] | null;
}

/** Qué hay para juzgar en un caso. */
export interface JudgeNeeds { reply: boolean; summary: boolean; drafts: boolean; extracts: boolean }
