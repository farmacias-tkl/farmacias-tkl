/**
 * POST /api/call-center/agent/leak-test/runs/<corrida> — cierra la revisión o descarta la corrida.
 *
 * Cuerpo: { "action": "close" }, { "action": "discard" } o { "action": "inconclusive" }.
 *  - close: solo con todas las conversaciones revisadas y todo lo marcado con su segunda persona.
 *  - discard: la corrida deja de contar y su texto filtrado se vacía en el momento.
 *  - inconclusive: solo para una corrida que venció abierta (su texto ya no está). No aprueba.
 *
 * Supervisión, Administrador y Dirección; el usuario se vuelve a leer de la base. Solo desde
 * producción (o contra una base local).
 */
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { authorizeLeakTest, failure, internalError, readJsonBody, respond, writesBlocked } from "@/lib/agent/leak-test/http";
import { closeLeakTestRun, closeLeakTestRunInconclusive, discardLeakTestRun } from "@/lib/agent/leak-test/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ID = /^[a-z0-9]{10,40}$/;

export async function POST(req: NextRequest, { params }: { params: { runId: string } }) {
  const a = await authorizeLeakTest();
  if ("error" in a) return a.error;
  const blocked = writesBlocked();
  if (blocked) return blocked;
  if (!ID.test(params.runId)) return respond({ error: "Pedido inválido" }, 400);
  const body = await readJsonBody(req);
  const action = typeof body === "object" && body !== null && Object.keys(body).length === 1 ? (body as { action?: unknown }).action : null;
  if (action !== "close" && action !== "discard" && action !== "inconclusive") return respond({ error: "Pedido inválido" }, 400);
  try {
    const input = { runId: params.runId, actorUserId: a.userId, now: new Date() };
    const r = action === "close" ? await closeLeakTestRun(prisma, input) : action === "discard" ? await discardLeakTestRun(prisma, input) : await closeLeakTestRunInconclusive(prisma, input);
    if (r.ok) return respond({ data: { ok: true } });
    const f = failure(r.code);
    return respond({ error: f.error, code: r.code }, f.status);
  } catch (e) {
    return internalError(`runs/${action}`, e);
  }
}
