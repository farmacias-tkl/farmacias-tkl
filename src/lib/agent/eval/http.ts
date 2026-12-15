/**
 * Evaluación offline: lo que comparten sus rutas. Quién entra (el usuario se vuelve a leer de la
 * base en cada pedido) y desde dónde se puede escribir (solo producción).
 */
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { readJsonBody } from "../leak-test/http";
import { tryAccess } from "../try/access";
import type { EvalAccess, EvalHttp } from "./handler";
import { errorKind } from "./purge";

/** Supervisión, Administrador y Dirección: los mismos que usan el chat de prueba. */
export async function evalAccess(): Promise<EvalAccess> {
  const session = await auth();
  return tryAccess(prisma, session?.user?.id);
}
/** La evaluación trabaja sobre conversaciones reales y con el modelo real: se usa solo desde producción. */
export const writesAllowedIn = (env: { VERCEL_ENV?: string }) => env.VERCEL_ENV === "production";
export const evalWritesAllowed = () => writesAllowedIn({ VERCEL_ENV: process.env.VERCEL_ENV });

export async function common(req: NextRequest, route: string) {
  const access = await evalAccess();
  return {
    access, writesAllowed: evalWritesAllowed(),
    body: access.status === 200 ? await readJsonBody(req) : null,
    log: (errorName: string) => console.error(`[call-center/agent/eval/${route}]`, errorName),
  };
}
export const send = ({ status, body }: EvalHttp) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** La ruta entera: si falla leer la sesión o el pedido, contesta una línea fija y anota solo el tipo de error. */
export async function route(name: string, req: NextRequest, handle: (c: Awaited<ReturnType<typeof common>>) => Promise<EvalHttp>) {
  try { return send(await handle(await common(req, name))); }
  catch (e) {
    const kind = errorKind(e);
    console.error(`[call-center/agent/eval/${name}]`, kind);
    return send({ status: 500, body: { error: "Error interno" } });
  }
}
