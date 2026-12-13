/**
 * El nombre de un error que puede ir a la consola o al registro (revisión del 13/12, B3).
 *
 * El nombre de un error lo puede armar quien lo tira, con cualquier texto. Por eso no se
 * escribe el nombre: se escribe un código de esta lista, y lo que no está sale como
 * "desconocido". El mensaje, la causa y la pila no se escriben nunca.
 *
 * PURO.
 */
export const ERROR_CODES: readonly string[] = Object.freeze([
  // JavaScript
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "AggregateError", "AbortError", "TimeoutError",
  // Prisma
  "PrismaClientKnownRequestError", "PrismaClientUnknownRequestError", "PrismaClientValidationError", "PrismaClientInitializationError", "PrismaClientRustPanicError",
  // El SDK del modelo y la validación
  "APIError", "APIConnectionError", "APIConnectionTimeoutError", "APIUserAbortError", "ZodError",
  // Del agente
  "KnowledgeInvalidError", "RequestNotSentError",
]);

export const UNKNOWN_ERROR_CODE = "desconocido";

export function errorCode(e: unknown): string {
  if (!(e instanceof Error)) return UNKNOWN_ERROR_CODE;
  const name: unknown = e.name;
  return typeof name === "string" && ERROR_CODES.includes(name) ? name : UNKNOWN_ERROR_CODE;
}
