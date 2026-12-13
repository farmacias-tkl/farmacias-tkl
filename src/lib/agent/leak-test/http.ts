/**
 * Piezas comunes de las rutas de la prueba de fuga: quién entra, cómo se lee el pedido y qué
 * se le contesta a cada resultado.
 *
 * Ninguna respuesta lleva texto de una conversación: las rutas solo cambian estados y
 * devuelven identificadores y cantidades. Ningún registro lleva contenido: solo el nombre del
 * error.
 */
import { errorCode } from "../error-code";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { leakTestAccess, leakTestWritesAllowed } from "./access";

const NO_STORE = { "Cache-Control": "no-store" } as const;

export function respond(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/** Sesión + relectura del usuario en la base, en cada pedido. */
export async function authorizeLeakTest(): Promise<{ userId: string } | { error: NextResponse }> {
  const session = await auth();
  const access = await leakTestAccess(prisma, session?.user?.id);
  if (access.status === 401) return { error: respond({ error: "No autenticado" }, 401) };
  if (access.status === 403) return { error: respond({ error: "Sin permisos" }, 403) };
  return { userId: access.userId };
}

/** Las rutas que cambian algo responden solo donde se puede (access.ts). */
export function writesBlocked(): NextResponse | null {
  if (leakTestWritesAllowed({ VERCEL_ENV: process.env.VERCEL_ENV, DATABASE_URL: process.env.DATABASE_URL })) return null;
  return respond({ error: "Desde este entorno no se puede usar la prueba de fuga. Hacelo desde producción." }, 409);
}

/** El tope del cuerpo de un pedido: una revisión lleva, como mucho, una marca por mensaje (hasta 1.000). */
const MAX_BODY_BYTES = 96_000;

/** Lee el cuerpo como JSON, cortando al pasar el tope. `null`: vacío, demasiado grande o mal formado. */
export async function readJsonBody(req: NextRequest): Promise<unknown | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  if (!req.body) return null;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  if (size === 0) return null;
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown; } catch { return null; }
}

export function internalError(route: string, e: unknown): NextResponse {
  // Sin el mensaje: Prisma incluye los argumentos (el texto guardado) en sus errores.
  const code = errorCode(e);
  console.error(`[call-center/agent/leak-test/${route}]`, code);
  return respond({ error: "Error interno" }, 500);
}

/** Qué se le contesta a cada resultado que no hizo el cambio. */
export function failure(code: string): { status: number; error: string } {
  switch (code) {
    case "no_knowledge": return { status: 409, error: "Primero cargá el conocimiento del agente: sin la lista de obras sociales la prueba no sirve." };
    case "knowledge_invalid": return { status: 409, error: "La versión vigente del conocimiento no se puede leer. Avisá a soporte." };
    case "run_open": return { status: 409, error: "Ya hay una corrida abierta. Terminá de revisarla o descartala antes de armar otra." };
    case "not_enough_conversations": return { status: 409, error: "No hay conversaciones suficientes de los últimos 30 días que no hayan estado en una corrida anterior: 200 para la corrida de 200, o al menos una del grupo «Pedido de datos» para la de 20. No se armó nada." };
    case "filter_failed": return { status: 409, error: "El filtro falló en alguna conversación de la muestra. No se armó nada. Avisá a soporte: es un error para corregir." };
    case "busy": return { status: 409, error: "Algo cambió mientras se armaba la corrida (otra corrida, el conocimiento o mensajes que entraron). No se armó nada: probá de nuevo." };
    case "pending_marks": return { status: 409, error: "Hay algo marcado que la segunda persona todavía no confirmó. Primero se confirma, o quien lo marcó deshace su revisión." };
    case "ready_to_close": return { status: 409, error: "Esta corrida ya tiene todo revisado: cerrá la revisión." };
    case "not_expired": return { status: 409, error: "El texto de esta corrida todavía se puede leer: se termina de revisar, o se descarta." };
    case "not_found": return { status: 404, error: "No existe." };
    case "run_closed": case "not_open": return { status: 409, error: "La corrida ya se cerró o se descartó." };
    case "not_ready": return { status: 409, error: "Todavía hay conversaciones sin revisar, marcas sin confirmar o una revisión que no se puede leer." };
    case "conflict": return { status: 409, error: "Otra persona cambió esta conversación mientras la mirabas. Actualizá la página." };
    case "same_reviewer": return { status: 409, error: "Lo que marcaste lo tiene que confirmar otra persona." };
    case "not_yours": return { status: 403, error: "Solo lo puede deshacer quien lo hizo." };
    default: return { status: 400, error: "Pedido inválido" };
  }
}
