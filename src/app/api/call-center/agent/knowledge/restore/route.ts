/**
 * POST /api/call-center/agent/knowledge/restore — vuelve a una versión anterior.
 *
 *   { fromNumber, baseNumber, expectedHash }
 *
 * Crea una versión NUEVA con el contenido de `fromNumber`; el historial no se pierde.
 * `baseNumber` es la versión vigente que se veía en pantalla y `expectedHash` la huella de la
 * versión elegida: si algo cambió desde entonces, no se guarda.
 *
 * Supervisión, Administrador y Dirección; el usuario se vuelve a leer de la base. Solo guarda
 * desde producción (o contra una base local).
 */
import { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { authorizeKnowledge, confirmFailure, internalError, respond, writesBlocked } from "@/lib/agent/knowledge/http";
import { KnowledgeInvalidError, restoreKnowledgeVersion } from "@/lib/agent/knowledge/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const body = z.object({
  fromNumber: z.number().int().min(1),
  baseNumber: z.number().int().min(1),
  expectedHash: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

export async function POST(req: NextRequest) {
  const a = await authorizeKnowledge();
  if ("error" in a) return a.error;
  const blocked = writesBlocked();
  if (blocked) return blocked;

  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return respond({ error: "Pedido inválido" }, 400);
  // El permiso se vuelve a mirar justo antes de guardar.
  const again = await authorizeKnowledge();
  if ("error" in again) return again.error;
  try {
    const r = await restoreKnowledgeVersion(prisma, { actorUserId: again.userId, ...parsed.data });
    if (r.ok) return respond({ data: { number: r.number, created: r.created } }, r.created ? 201 : 200);
    if (r.code === "hash_mismatch") return respond({ error: "Esa versión cambió desde que se cargó la pantalla. Actualizá y volvé a intentar.", code: r.code }, 409);
    const f = confirmFailure(r.code, r.code === "conflict" ? r.currentNumber : null);
    return respond({ error: f.error, code: r.code }, f.status);
  } catch (e) {
    if (e instanceof KnowledgeInvalidError) return respond({ error: "Esa versión no se puede leer y no se puede restaurar." }, 409);
    return internalError("restore", e);
  }
}
