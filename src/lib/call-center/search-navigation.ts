/**
 * El buscador de la bandeja, del lado del navegador. PURO: no toca la página.
 *
 * Antes de navegar hay que pedirle al servidor que cierre el texto (inbox-search.ts). Ese pedido tarda
 * algo, y mientras tanto la persona puede seguir escribiendo, elegir un filtro, volver atrás o abrir una
 * conversación.
 */

/** Pide el texto cerrado. El texto va en el cuerpo del pedido, que no queda en ningún registro. Tira si no se pudo. */
export async function requestSeal(q: string, send: typeof fetch = fetch): Promise<string> {
  const r = await send("/api/call-center/search", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ q }) });
  if (!r.ok) throw new Error("no se pudo buscar");
  const { b } = (await r.json()) as { b?: unknown };
  if (typeof b !== "string") throw new Error("no se pudo buscar");
  return b;
}

/** De varios trabajos pedidos seguidos, solo cuenta el último: los demás dan `null`, contesten o fallen cuando sea. */
export function latestOnly() {
  let current = 0;
  return {
    cancel() { current++; },
    async run<T>(work: () => Promise<T>): Promise<{ value: T } | null> {
      const mine = ++current;
      try { const value = await work(); return mine === current ? { value } : null; }
      catch (e) { if (mine !== current) return null; throw e; }
    },
  };
}
