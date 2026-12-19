/**
 * El código de un fallo del agente sobre conversaciones reales, para guardar o para la consola (21/12). PURO.
 *
 * El nombre de un error lo arma quien lo tira, con cualquier texto: no se escribe. Se escribe un
 * código de una lista cerrada (la de agent/error-code.ts más los propios de esta pieza), y lo que
 * no está sale como "desconocido". El mensaje, la causa y la pila no se escriben nunca.
 */
import { ERROR_CODES, UNKNOWN_ERROR_CODE } from "../error-code";

/** Los fallos propios de esta pieza. */
export const RUNTIME_ERROR_CODES: readonly string[] = Object.freeze(["KnowledgeUnavailable", "ModelUnavailable", "LeaseLost"]);

export function failureCode(e: unknown): string {
  if (!(e instanceof Error)) return UNKNOWN_ERROR_CODE;
  const name: unknown = e.name;
  return typeof name === "string" && (RUNTIME_ERROR_CODES.includes(name) || ERROR_CODES.includes(name)) ? name : UNKNOWN_ERROR_CODE;
}
