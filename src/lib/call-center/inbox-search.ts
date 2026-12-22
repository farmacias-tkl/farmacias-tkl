/**
 * Lo que se busca en la bandeja puede ser el nombre o el teléfono de un cliente (21/12). SOLO SERVIDOR.
 *
 * La dirección de la página queda en los registros de Vercel, en el historial del navegador y en los
 * enlaces que se comparten. Por eso lleva lo buscado CERRADO (parámetro `b`, cifrado): solo este servidor
 * lo abre. El texto viaja en el cuerpo de un pedido, que no se registra. Los demás filtros no dicen nada
 * de nadie y siguen a la vista.
 *
 * - AES-256-GCM con una clave propia, derivada del secreto del inicio de sesión, con la misma prioridad que
 *   next-auth: AUTH_SECRET y, si no está definida, NEXTAUTH_SECRET. No hay una variable nueva que cargar. Lo
 *   alterado no se abre. Si ese secreto cambia, los enlaces guardados con una búsqueda dejan de valer: la
 *   bandeja lo avisa.
 * - Cada vez da un valor distinto, y el largo va de a 32 bytes: en un registro no se ve que dos búsquedas
 *   son la misma ni se distingue un nombre de un teléfono.
 * - El enlace sigue sirviendo para guardarlo o compartirlo: lo abre quien tiene acceso al Call Center.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { parseQuery, parseSealed } from "./inbox-pagination";
import { inboxReturnHref } from "./inbox-return";

type Env = Readonly<Record<string, string | undefined>>;

const BLOCK = 32, IV = 12, TAG = 16;

function keyOf(env: Env): Buffer | null {
  // La misma variable que usa el inicio de sesión (next-auth: AUTH_SECRET ?? NEXTAUTH_SECRET). Vacía: sin clave.
  const secret = env.AUTH_SECRET ?? env.NEXTAUTH_SECRET;
  return secret ? Buffer.from(hkdfSync("sha256", secret, "", "call-center:busqueda:v1", 32)) : null;
}

/** Cierra lo buscado. Sin clave, tira: nunca devuelve el texto en su lugar. */
export function sealSearch(q: string, env: Env = process.env): string {
  const key = keyOf(env);
  if (key === null) throw new Error("falta la clave de la búsqueda");
  const text = Buffer.from(q, "utf8");
  // Largo (2 bytes) + texto + relleno hasta un múltiplo de BLOCK.
  const plain = Buffer.alloc(Math.ceil((2 + text.length) / BLOCK) * BLOCK);
  plain.writeUInt16BE(text.length, 0);
  text.copy(plain, 2);
  const iv = randomBytes(IV);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  return Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString("base64url");
}

/** Lo buscado, o `null` si no lo cerró este servidor o está alterado. */
export function openSearch(sealed: string, env: Env = process.env): string | null {
  const key = keyOf(env);
  if (key === null || parseSealed(sealed) === null) return null;
  const raw = Buffer.from(sealed, "base64url");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV), { authTagLength: TAG });
    decipher.setAuthTag(raw.subarray(raw.length - TAG));
    const plain = Buffer.concat([decipher.update(raw.subarray(IV, raw.length - TAG)), decipher.final()]);
    return parseQuery(plain.subarray(2, 2 + plain.readUInt16BE(0)).toString("utf8"));
  } catch { return null; }
}

/**
 * POST /api/call-center/search, ya comprobado el acceso. Del buscador (JSON) → el texto cerrado. Del
 * formulario común, sin JavaScript → vuelve a la bandeja con sus filtros y la búsqueda cerrada.
 */
export async function handleSearch(req: Request, env: Env = process.env): Promise<Response> {
  const noStore = { "cache-control": "no-store" };
  try {
    if ((req.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) {
      const form = new URLSearchParams(await req.text());
      const one = (k: string) => form.get(k) ?? undefined;
      const q = parseQuery(one("q"));
      const to = inboxReturnHref({ status: one("status"), operator: one("operator"), sort: one("sort"), trabados: one("trabados"), b: q ? sealSearch(q, env) : undefined });
      return new Response(null, { status: 303, headers: { ...noStore, location: to } });
    }
    const body: unknown = await req.json().catch(() => null);
    const given = typeof body === "object" && body !== null ? (body as { q?: unknown }).q : undefined;
    if (typeof given !== "string") return Response.json({ error: "Pedido inválido" }, { status: 400, headers: noStore });
    const q = parseQuery(given);
    return Response.json({ b: q ? sealSearch(q, env) : null }, { headers: noStore });
  } catch {
    // Sin el motivo: podría copiar lo buscado.
    console.error("[call-center/search] no se pudo cerrar la búsqueda");
    return Response.json({ error: "No se pudo buscar" }, { status: 500, headers: noStore });
  }
}

/** La bandeja a la que lleva un enlace viejo, con lo buscado a la vista: la misma, cerrado. */
export function sealedInboxHref(params: Parameters<typeof inboxReturnHref>[0] & { q?: string }, env: Env = process.env): string {
  const q = parseQuery(params.q);
  let b: string | undefined = parseSealed(params.b) ?? undefined;
  if (b === undefined && q) {
    // Si no se puede cerrar, la misma bandeja sin búsqueda: nunca una página de error con lo buscado en la dirección.
    try { b = sealSearch(q, env); }
    catch { console.error("[call-center] no se pudo cerrar la búsqueda de un enlace viejo"); }
  }
  return inboxReturnHref({ ...params, b });
}

