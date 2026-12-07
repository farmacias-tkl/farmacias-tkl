import { NextResponse } from "next/server";
import { safeErrorCode } from "./safe-error";

/**
 * Error con status HTTP, pensado para lanzarse DENTRO de un `prisma.$transaction`
 * (aborta y revierte la tx) y mapearse a una respuesta en el catch de afuera. Esto
 * permite leer y validar el estado real de la conversación dentro de la transacción
 * (seguridad ante carreras) sin perder códigos HTTP limpios.
 */
export class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "HttpError";
  }
}

/** Traduce un error a NextResponse: HttpError → su status; cualquier otro → 500. */
export function errorToResponse(e: unknown): NextResponse {
  if (e instanceof HttpError) {
    return NextResponse.json({ error: e.message }, { status: e.status });
  }
  // El mensaje de un error de Prisma trae los argumentos de la consulta: fuera de desarrollo
  // se registra solo el código seguro (etapa, nombre, código y campo), nunca el error entero.
  if (process.env.NODE_ENV === "development") console.error("[call-center] error inesperado:", e);
  else console.error("[call-center] error inesperado:", safeErrorCode(e, "call_center.route"));
  return NextResponse.json({ error: "Error interno" }, { status: 500 });
}
