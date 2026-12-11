/**
 * POST /api/call-center/agent/leak-test/runs — arma una corrida de la prueba de fuga.
 *
 * Toma la muestra, pasa cada conversación por el filtro y el control final y guarda el texto
 * filtrado. No llama a ningún modelo y no manda nada afuera. Sin cuerpo.
 *
 * Supervisión, Administrador y Dirección; el usuario se vuelve a leer de la base. Solo desde
 * producción (o contra una base local). La respuesta lleva el número de corrida y cuántas
 * conversaciones entraron: nunca texto.
 */
import { prisma } from "@/lib/prisma";
import { authorizeLeakTest, failure, internalError, respond, writesBlocked } from "@/lib/agent/leak-test/http";
import { startLeakTestRun } from "@/lib/agent/leak-test/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST() {
  const a = await authorizeLeakTest();
  if ("error" in a) return a.error;
  const blocked = writesBlocked();
  if (blocked) return blocked;
  try {
    const r = await startLeakTestRun(prisma, { actorUserId: a.userId, now: new Date() });
    if (r.ok) return respond({ data: { runId: r.runId, number: r.number, sampleSize: r.sampleSize } }, 201);
    const f = failure(r.code);
    return respond({ error: f.error, code: r.code }, f.status);
  } catch (e) {
    return internalError("runs", e);
  }
}
