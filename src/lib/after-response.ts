/**
 * Trabajo que sigue después de contestar el pedido.
 *
 * En Vercel la función se mantiene viva hasta que la promesa termina (el `waitUntil` del contexto
 * del pedido; es lo que hace el paquete @vercel/functions, sin sumar la dependencia). Fuera de
 * Vercel la promesa corre igual: el proceso sigue vivo.
 *
 * La promesa no puede tirar: quien la pasa atrapa sus errores.
 */
type RequestContext = { waitUntil?: (promise: Promise<unknown>) => void };

export function afterResponse(work: Promise<unknown>): void {
  const safe = work.catch(() => {});
  const store = (globalThis as Record<symbol, unknown>)[Symbol.for("@vercel/request-context")] as { get?: () => RequestContext | undefined } | undefined;
  try { store?.get?.()?.waitUntil?.(safe); } catch { /* corre igual */ }
}
