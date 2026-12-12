/**
 * POST /api/call-center/agent/eval/runs — arma una corrida de evaluación del agente.
 *
 * Elige la muestra, corta cada conversación, la filtra y guarda el texto ya filtrado. No llama
 * al modelo. Sobre las conversaciones es de solo lectura. Supervisión, Administrador y
 * Dirección; solo desde producción. La respuesta lleva el identificador y cantidades.
 */
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { startEvalRun } from "@/lib/agent/eval/assemble";
import { evalStart } from "@/lib/agent/eval/handler";
import { common, send } from "@/lib/agent/eval/http";
import { loadConfigVersions } from "@/lib/call-center/metrics/config";
import { operatorHours } from "@/lib/call-center/metrics/schedule";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  return send(await evalStart({
    ...(await common(req, "runs")),
    start: async (kind, userId) => {
      const [{ versions }, branches] = await Promise.all([loadConfigVersions(), prisma.branch.findMany({ where: { active: true }, select: { id: true, name: true } })]);
      return startEvalRun(prisma, { actorUserId: userId, now: new Date(), kind, callCenterHours: operatorHours(versions), branchNames: Object.fromEntries(branches.map((b) => [b.id, b.name])) });
    },
  }));
}
