/**
 * POST /api/call-center/agent/leak-test/items/<conversación de la corrida> — la revisión.
 *
 * Cuerpo, según la acción:
 *  - { "action": "review", "verdict": "CLEAN" }
 *  - { "action": "review", "verdict": "LEAK", "flags": [{ "i": <mensaje>, "kind": <tipo> }] }
 *  - { "action": "undo" }                          deshace la revisión propia, si nadie la confirmó
 *  - { "action": "confirm", "seen": [{ "i", "kind" }, …], "confirmed": [<mensaje>, …] }
 *                                                  la segunda persona: las marcas que tiene en
 *                                                  pantalla y con cuáles está de acuerdo (vacío = ninguna)
 *  - { "action": "undoConfirm" }                   deshace la confirmación propia
 *
 * No hay ningún campo de texto: una marca es la posición de un mensaje y un tipo de una lista
 * cerrada. Cualquier campo de más invalida el pedido.
 *
 * Supervisión, Administrador y Dirección; el usuario se vuelve a leer de la base. La primera
 * revisión ("review") es solo de Supervisión. Solo desde producción (o contra una base local).
 */
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { authorizeLeakTest, failure, internalError, readJsonBody, respond, writesBlocked } from "@/lib/agent/leak-test/http";
import { confirmLeakTestItem, reviewLeakTestItem, undoLeakTestConfirmation, undoLeakTestReview, type ReviewResult } from "@/lib/agent/leak-test/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ID = /^[a-z0-9]{10,40}$/;
const ACTIONS = ["review", "undo", "confirm", "undoConfirm"] as const;
type Action = (typeof ACTIONS)[number];

export async function POST(req: NextRequest, { params }: { params: { itemId: string } }) {
  const a = await authorizeLeakTest();
  if ("error" in a) return a.error;
  const blocked = writesBlocked();
  if (blocked) return blocked;
  if (!ID.test(params.itemId)) return respond({ error: "Pedido inválido" }, 400);
  const body = await readJsonBody(req);
  if (typeof body !== "object" || body === null || Array.isArray(body)) return respond({ error: "Pedido inválido" }, 400);
  const { action, ...rest } = body as Record<string, unknown>;
  if (typeof action !== "string" || !(ACTIONS as readonly string[]).includes(action)) return respond({ error: "Pedido inválido" }, 400);
  if ((action === "undo" || action === "undoConfirm") && Object.keys(rest).length > 0) return respond({ error: "Pedido inválido" }, 400);
  if (action === "review" && !a.firstReview) return respond({ error: "La primera revisión de cada conversación la hace Supervisión.", code: "not_supervision" }, 403);

  const input = { itemId: params.itemId, actorUserId: a.userId };
  try {
    let r: ReviewResult;
    switch (action as Action) {
      case "review": r = await reviewLeakTestItem(prisma, { ...input, body: rest, now: new Date() }); break;
      case "undo": r = await undoLeakTestReview(prisma, input); break;
      case "confirm": r = await confirmLeakTestItem(prisma, { ...input, body: rest, now: new Date() }); break;
      case "undoConfirm": r = await undoLeakTestConfirmation(prisma, input); break;
    }
    if (r.ok) return respond({ data: { ok: true } });
    const f = failure(r.code);
    return respond({ error: f.error, code: r.code }, f.status);
  } catch (e) {
    return internalError(`items/${action}`, e);
  }
}
