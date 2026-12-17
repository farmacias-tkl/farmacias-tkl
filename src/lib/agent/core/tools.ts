/**
 * Las herramientas del modo redactado (Dirección, 17/12): lo que el agente va a poder buscar y que no
 * está en la planilla. TODAVÍA NO EXISTE NINGUNA: todas contestan "no disponible", y esa consulta la
 * confirma una persona. Acá queda el lugar y la forma.
 *
 * Reglas para cuando se conecten:
 *  - las pide el modelo (dice qué consulta es), las ejecuta el código, y lo que devuelven entra como un
 *    dato más (facts.ts): el valor lo escribe el código y la oración pasa el mismo control;
 *  - a una herramienta va el producto y nada del cliente;
 *  - `precio_lista` y `condicion_venta` salen del catálogo (SIAF + vademécum); `stock` y `costo_envio`
 *    vienen después. Ningún precio de medicamento ni costo de envío se dice sin la herramienta.
 *
 * PURO.
 */
export const TOOLS = ["buscar_producto", "precio_lista", "condicion_venta", "stock", "costo_envio"] as const;
export type ToolName = (typeof TOOLS)[number];

export type ToolResult<T> = { ok: true; value: T } | { ok: false; reason: "no_disponible" | "sin_resultado" };

export interface ProductMatch { id: string; name: string; presentation: string | null }

export interface AgentTools {
  buscar_producto(query: string): Promise<ToolResult<ProductMatch[]>>;
  precio_lista(productId: string): Promise<ToolResult<{ amount: string; validAt: string }>>;
  condicion_venta(productId: string): Promise<ToolResult<{ condition: string }>>;
  stock(productId: string, branchId: string): Promise<ToolResult<{ available: boolean }>>;
  costo_envio(zone: string): Promise<ToolResult<{ amount: string }>>;
}

const unavailable = async () => ({ ok: false as const, reason: "no_disponible" as const });
/** Las de hoy: ninguna. */
export const NO_TOOLS: AgentTools = { buscar_producto: unavailable, precio_lista: unavailable, condicion_venta: unavailable, stock: unavailable, costo_envio: unavailable };
