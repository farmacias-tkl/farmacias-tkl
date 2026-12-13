/**
 * Piezas comunes de las rutas del conocimiento del agente: quién entra y cómo se lee el archivo.
 *
 * Ningún registro de estas rutas lleva contenido: solo el nombre del error.
 */
import { errorCode } from "../error-code";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { knowledgeAccess, knowledgeWritesAllowed } from "./access";
import { XLSX_LIMITS } from "./xlsx-safe";

export const NO_STORE = { "Cache-Control": "no-store" } as const;

const json = (body: unknown, status: number) => NextResponse.json(body, { status, headers: NO_STORE });

/** Sesión + relectura del usuario en la base. Vale para todas las rutas, también las de lectura. */
export async function authorizeKnowledge(): Promise<{ userId: string } | { error: NextResponse }> {
  const session = await auth();
  const access = await knowledgeAccess(prisma, session?.user?.id);
  if (access.status === 401) return { error: json({ error: "No autenticado" }, 401) };
  if (access.status === 403) return { error: json({ error: "Sin permisos" }, 403) };
  return { userId: access.userId };
}

/** Las rutas que guardan responden solo donde se puede guardar (ver access.ts). */
export function writesBlocked(): NextResponse | null {
  if (knowledgeWritesAllowed({ VERCEL_ENV: process.env.VERCEL_ENV, DATABASE_URL: process.env.DATABASE_URL })) return null;
  return json({ error: "Desde este entorno no se puede guardar el conocimiento. Hacelo desde producción." }, 409);
}

/**
 * Lee el archivo del cuerpo del pedido, cortando al pasar el tope: el resto no se lee.
 * `null` = vacío o más grande que el tope.
 */
export async function readUpload(req: NextRequest): Promise<{ file: Uint8Array } | { error: NextResponse }> {
  const tooBig = { error: json({ error: "El archivo supera los 2 MB." }, 413) };
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > XLSX_LIMITS.fileBytes) return tooBig;
  if (!req.body) return { error: json({ error: "Falta el archivo." }, 400) };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > XLSX_LIMITS.fileBytes) {
      await reader.cancel().catch(() => {});
      return tooBig;
    }
    chunks.push(value);
  }
  if (size === 0) return { error: json({ error: "Falta el archivo." }, 400) };
  const file = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { file.set(c, at); at += c.byteLength; }
  return { file };
}

export function respond(body: unknown, status = 200): NextResponse {
  return json(body, status);
}

export function internalError(route: string, e: unknown): NextResponse {
  // Sin el mensaje: Prisma incluye los argumentos (el documento) en sus errores.
  const code = errorCode(e);
  console.error(`[call-center/agent/knowledge/${route}]`, code);
  return json({ error: "Error interno" }, 500);
}

/** Mensaje para cada resultado de una confirmación que no guardó. */
export function confirmFailure(code: string, currentNumber?: number | null): { status: number; error: string } {
  switch (code) {
    case "hash_mismatch": return { status: 409, error: "El archivo no es el mismo que el de la vista previa. Volvé a subirlo y revisala de nuevo." };
    case "conflict": return { status: 409, error: `Alguien guardó otra versión${currentNumber ? ` (la ${currentNumber})` : ""}. Volvé a subir la planilla y revisá la vista previa de nuevo.` };
    case "no_changes": return { status: 409, error: "No hay cambios respecto de la versión vigente." };
    case "not_found": return { status: 404, error: "Esa versión no existe." };
    default: return { status: 400, error: "La planilla no es válida." };
  }
}
