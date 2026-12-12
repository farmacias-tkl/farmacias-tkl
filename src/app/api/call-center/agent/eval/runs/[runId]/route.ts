/**
 * POST /api/call-center/agent/eval/runs/[runId] — corre una tanda de la corrida, la cierra o la
 * descarta. Cuerpo: { action: "batch" | "close" | "discard" }.
 *
 * Una tanda le pide al agente que decida unos pocos casos con el modelo real y devuelve cuánto
 * falta. No hay canal: no le escribe a ningún cliente ni toca Emozion. Cada llamada queda en el
 * registro de consumo, marcada como evaluación. Tope de gasto: US$10 por corrida.
 *
 * Supervisión, Administrador y Dirección; solo desde producción, que es donde está la clave del
 * modelo. Lo que se contesta lo arma eval/handler.ts: nunca la clave ni el mensaje de un error.
 */
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { evalRunAction } from "@/lib/agent/eval/handler";
import { common, send } from "@/lib/agent/eval/http";
import { closeEvalRun, discardEvalRun } from "@/lib/agent/eval/review-service";
import { runEvalBatch } from "@/lib/agent/eval/run";
import { buildAgentClient } from "@/lib/agent/model/client";
import { loadTryKnowledge } from "@/lib/agent/try/knowledge";
import { canRecordModelCalls } from "@/lib/agent/usage/record";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Una tanda trabaja hasta 200 segundos (eval/run.ts) y cada llamada al modelo tarda 12 como mucho.
export const maxDuration = 300;

export async function POST(req: NextRequest, { params }: { params: { runId: string } }) {
  const clock = () => new Date();
  return send(await evalRunAction({
    ...(await common(req, "runs/[runId]")),
    client: buildAgentClient,
    canRecord: () => canRecordModelCalls(prisma, "evaluacion"),
    // La tanda corre sobre la corrida abierta: si el identificador es de otra, no corre nada.
    batch: async (client, userId) => {
      const open = await prisma.agentEvalRun.findFirst({ where: { id: params.runId, openSlot: "OPEN" }, select: { id: true } });
      if (!open) return { ok: false, code: "no_run" };
      return runEvalBatch({ prisma, client, loadKnowledge: () => loadTryKnowledge(prisma), actorUserId: userId, clock });
    },
    close: (userId) => closeEvalRun(prisma, { runId: params.runId, actorUserId: userId, now: clock() }),
    discard: (userId) => discardEvalRun(prisma, { runId: params.runId, actorUserId: userId, now: clock() }),
  }));
}
