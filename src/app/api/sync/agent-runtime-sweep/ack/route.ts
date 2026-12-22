/**
 * POST /api/sync/agent-runtime-sweep/ack — la tarea programada confirma que recibió el aviso de una falla.
 *
 * Mismo secreto que el barrido (Authorization: Bearer <AGENT_RUNTIME_SWEEP_SECRET>), sin sesión. Hace una sola
 * cosa: retira el aviso si el cuerpo {"alert":"identificador.número"} coincide exactamente con el pendiente
 * (lib/agent/runtime/sweep-alert.ts). No barre, no decide y no lee nada más.
 *
 * Respuestas:
 *  - 503 { status: "unavailable" }   el secreto no está cargado o no sirve (no toca la base)
 *  - 401 (sin cuerpo)                el secreto no coincide (no toca la base)
 *  - 400 { status: "invalid" }       el cuerpo no tiene la forma esperada (no toca la base)
 *  - 200 { status: "acked" }         era el aviso pendiente: quedó retirado
 *  - 200 { status: "stale" }         ya no estaba pendiente, o hay una falla posterior: no se tocó nada
 *  - 500 { status: "error" }         el tipo de error queda en el registro
 */
import { NextRequest, NextResponse } from "next/server";
import { handleAck } from "@/lib/agent/runtime/sweep-handler";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const enteredAt = new Date();
  const body = await request.text().catch(() => "");
  const res = await handleAck(
    { authorization: request.headers.get("authorization"), body },
    {
      env: process.env,
      ack: async (token) => {
        const [{ prisma }, { confirmSweepAlert }] = await Promise.all([import("@/lib/prisma"), import("@/lib/call-center/agent-runtime")]);
        return confirmSweepAlert(prisma, enteredAt, token);
      },
    },
  );
  return res.body === null ? new NextResponse(null, { status: res.status }) : NextResponse.json(res.body, { status: res.status });
}

export async function GET() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
