/**
 * POST /api/call-center/agent/eval/cases/[caseId] — guarda un paso de la lectura de un caso.
 * Cuerpo: { step: "expected" | "judgement" | "resolution", mark }.
 *
 * Las marcas son valores de listas cerradas: no hay texto libre, y un campo de más invalida el
 * pedido. La respuesta no lleva nada de lo que marcó otra persona.
 */
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { evalMark } from "@/lib/agent/eval/handler";
import { route } from "@/lib/agent/eval/http";
import { saveExpected, saveJudgement, saveLeak, saveResolution } from "@/lib/agent/eval/review-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: { caseId: string } }) {
  return route("cases/[caseId]", req, (c) => evalMark({
    ...c,
    save: (step, mark, userId) => {
      const input = { caseId: params.caseId, userId, body: mark, now: new Date() };
      return step === "expected" ? saveExpected(prisma, input) : step === "judgement" ? saveJudgement(prisma, input) : step === "leak" ? saveLeak(prisma, input) : saveResolution(prisma, input);
    },
  }));
}
