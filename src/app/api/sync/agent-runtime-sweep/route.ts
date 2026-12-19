/**
 * POST /api/sync/agent-runtime-sweep — el barrido periódico del agente sobre conversaciones reales.
 *
 * Lo llama una tarea programada de GitHub Actions. No usa sesión: el prefijo /api/sync queda
 * afuera de NextAuth en el middleware, y la autorización es
 * Authorization: Bearer <AGENT_RUNTIME_SWEEP_SECRET>. No lee el cuerpo del pedido.
 *
 * Respuestas:
 *  - 503 { status: "unavailable" }   el secreto no está cargado o no sirve (no toca la base)
 *  - 401 (sin cuerpo)                el secreto no coincide (no toca la base)
 *  - 200 { status: "off", ... }      el agente está apagado: no decidió nada
 *  - 200 { status: "ok", pending, ran, turns, failed, purged }
 *  - 500 { status: "error" }         el tipo de error queda en el registro
 * Solo cantidades. No publica nada en Emozion: decide y registra (lib/agent/runtime/production.ts).
 */
import { NextRequest, NextResponse } from "next/server";
import { handleSweep } from "@/lib/agent/runtime/sweep-handler";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const enteredAt = new Date();
  const res = await handleSweep(
    { authorization: request.headers.get("authorization") },
    {
      env: process.env,
      sweep: async (limit) => {
        const [{ prisma }, { sweepPending }] = await Promise.all([import("@/lib/prisma"), import("@/lib/call-center/agent-runtime")]);
        return sweepPending(prisma, enteredAt, limit);
      },
    },
  );
  return res.body === null ? new NextResponse(null, { status: res.status }) : NextResponse.json(res.body, { status: res.status });
}

export async function GET() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
