/**
 * Asuntos que resuelve una persona (Dirección/Supervisión, 12/12, análisis de 30 días).
 *
 * El agente no los responde. Para dos de ellos dice un texto fijo del código, una sola vez por
 * conversación, y en todos marca la conversación para el operador:
 *
 *   pago_realizado    pide el comprobante. Nunca confirma un pago: eso lo hace el operador.
 *   magistral         explica que la receta pasa al laboratorio y que se avisa con el presupuesto.
 *   cancelacion       sin texto.
 *   tope_obra_social  sin texto: el agente no informa ni calcula topes.
 *
 * Los textos son los aprobados: no se cambian sin aprobación.
 *
 * PURO.
 */
import type { Matter } from "./model";

export const PAYMENT_RECEIPT_TEXT = "¿Me pasás el comprobante del pago?";
export const COMPOUNDED_TEXT = "La receta del preparado magistral pasa a nuestro laboratorio y te avisamos con el presupuesto.";

export type MatterReason = "PAYMENT_REPORTED" | "CANCELLATION" | "COMPOUNDED" | "INSURER_CAP";
export type MatterTemplate = "ASK_PAYMENT_RECEIPT" | "COMPOUNDED_NOTICE";

/** Qué hace el agente con cada asunto: el motivo de la decisión y, si lo hay, el texto fijo. */
export const MATTER_RULES: Readonly<Record<Matter, { reason: MatterReason; template: MatterTemplate | null; text: string | null }>> = {
  pago_realizado: { reason: "PAYMENT_REPORTED", template: "ASK_PAYMENT_RECEIPT", text: PAYMENT_RECEIPT_TEXT },
  magistral: { reason: "COMPOUNDED", template: "COMPOUNDED_NOTICE", text: COMPOUNDED_TEXT },
  cancelacion: { reason: "CANCELLATION", template: null, text: null },
  tope_obra_social: { reason: "INSURER_CAP", template: null, text: null },
};

/** Los motivos que llevan un texto fijo: su permiso es el de los textos sin tema, y no se vencen con el conocimiento. */
export const MATTER_TEXT_REASONS: readonly string[] = ["PAYMENT_REPORTED", "COMPOUNDED"];
