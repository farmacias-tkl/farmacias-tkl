/**
 * POST /api/sync/leak-test-purge — el borrado diario del texto filtrado de la prueba de fuga.
 *
 * La llama una tarea programada de GitHub Actions, una vez por día. No usa sesión: el prefijo
 * /api/sync queda afuera de NextAuth en el middleware, y la autorización es
 * Authorization: Bearer <AGENT_LEAK_TEST_PURGE_SECRET> (secreto propio, de 32 caracteres o
 * más, comparado en tiempo constante). No lee el cuerpo del pedido.
 *
 * Respuestas:
 *  - 503 { status: "unavailable" }      el secreto no está cargado, es corto o no sirve para un
 *                                        encabezado (no toca la base)
 *  - 401 (sin cuerpo)                    el secreto no coincide (no toca la base)
 *  - 409 { status: "not_production" }    desde este despliegue no se escribe: en Vercel, solo
 *                                        producción (no toca la base)
 *  - 200 { status: "ok", purgedRuns, closedRunsWithText, openRuns, staleOpenRuns }
 *        no queda ninguna corrida vencida con texto. purgedRuns: las que vació este pedido;
 *        closedRunsWithText: cerradas que todavía no cumplieron los 30 días; openRuns: en revisión;
 *        staleOpenRuns: en revisión hace más de 7 días (con una, la tarea diaria queda en rojo)
 *  - 500 { status: "error" }             no se pudo confirmar el borrado; el tipo de error queda
 *                                        en el registro
 * Solo cantidades: nunca identificadores, texto ni mensajes.
 *
 * La lógica está en lib/agent/leak-test/scheduled-purge.ts.
 *
 * Con el mismo pedido, ya autorizado, se vacía también el texto vencido de las corridas de
 * evaluación del agente (lib/agent/eval/purge.ts), haya salido bien o no lo anterior. No agrega
 * nada a la respuesta: si no se puede confirmar, contesta el mismo 500.
 */
import { NextRequest, NextResponse } from "next/server";
import { purgeEvalTextSafely } from "@/lib/agent/eval/purge";
import { handleScheduledPurge } from "@/lib/agent/leak-test/scheduled-purge";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const res = await handleScheduledPurge(
    { authorization: request.headers.get("authorization") },
    { env: process.env, getPrisma: async () => (await import("@/lib/prisma")).prisma },
  );
  // El texto de la evaluación se toca solo desde producción, como todo lo de la evaluación.
  if (process.env.VERCEL_ENV === "production" && (res.status === 200 || res.status === 500) && !(await purgeEvalTextSafely((await import("@/lib/prisma")).prisma, new Date()))) {
    return NextResponse.json({ status: "error" }, { status: 500 });
  }
  return res.body === null ? new NextResponse(null, { status: res.status }) : NextResponse.json(res.body, { status: res.status });
}

export async function GET() {
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
