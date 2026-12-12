/**
 * Evaluación offline: lo que comparten sus rutas. Quién entra (el usuario se vuelve a leer de la
 * base en cada pedido) y desde dónde se puede escribir (en Vercel, solo producción).
 */
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { leakTestWritesAllowed } from "../leak-test/access";
import { readJsonBody } from "../leak-test/http";
import { tryAccess } from "../try/access";
import type { EvalAccess, EvalHttp } from "./handler";

/** Supervisión, Administrador y Dirección: los mismos que usan el chat de prueba. */
export async function evalAccess(): Promise<EvalAccess> {
  const session = await auth();
  return tryAccess(prisma, session?.user?.id);
}
export const evalWritesAllowed = () => leakTestWritesAllowed({ VERCEL_ENV: process.env.VERCEL_ENV, DATABASE_URL: process.env.DATABASE_URL });

export async function common(req: NextRequest, route: string) {
  const access = await evalAccess();
  return {
    access, writesAllowed: evalWritesAllowed(),
    body: access.status === 200 ? await readJsonBody(req) : null,
    log: (errorName: string) => console.error(`[call-center/agent/eval/${route}]`, errorName),
  };
}
export const send = ({ status, body }: EvalHttp) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
