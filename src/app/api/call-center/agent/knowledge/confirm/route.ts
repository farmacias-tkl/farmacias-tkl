/**
 * POST /api/call-center/agent/knowledge/confirm?hash=<huella>&base=<versión>&day=<día> — confirma una
 * planilla y crea la versión siguiente.
 *
 * El cuerpo es el mismo archivo .xlsx de la vista previa. Se lee y se valida de nuevo: si su
 * huella no es `hash`, o si `base` ya no es la versión vigente, no se guarda. `base` vacío =
 * todavía no había ninguna versión. `day` es el día que devolvió la vista previa (hoy o ayer).
 *
 * Supervisión, Administrador y Dirección; el usuario se vuelve a leer de la base. Solo guarda
 * desde producción (o contra una base local).
 */
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { authorizeKnowledge, confirmFailure, internalError, readUpload, respond, writesBlocked } from "@/lib/agent/knowledge/http";
import { confirmDay, confirmKnowledgeImport } from "@/lib/agent/knowledge/import-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const a = await authorizeKnowledge();
  if ("error" in a) return a.error;
  const blocked = writesBlocked();
  if (blocked) return blocked;

  const hash = req.nextUrl.searchParams.get("hash") ?? "";
  const baseRaw = req.nextUrl.searchParams.get("base") ?? "";
  if (!/^[0-9a-f]{64}$/.test(hash) || !/^\d{0,9}$/.test(baseRaw)) return respond({ error: "Pedido inválido" }, 400);
  const baseNumber = baseRaw === "" ? null : Number(baseRaw);
  const day = confirmDay(req.nextUrl.searchParams.get("day") ?? "", new Date());
  if (!day) return respond({ error: "La vista previa es de otro día. Volvé a subir la planilla.", code: "stale_preview" }, 409);

  const upload = await readUpload(req);
  if ("error" in upload) return upload.error;
  // Recibir el archivo lleva tiempo: el permiso se vuelve a mirar justo antes de guardar.
  const again = await authorizeKnowledge();
  if ("error" in again) return again.error;
  try {
    const r = await confirmKnowledgeImport(prisma, { file: upload.file, actorUserId: again.userId, baseNumber, expectedHash: hash, day });
    if (r.ok) return respond({ data: { number: r.number, created: r.created } }, r.created ? 201 : 200);
    if (r.code === "invalid_file") return respond({ error: "La planilla tiene errores.", errors: r.errors, totalErrors: r.totalErrors }, 400);
    const f = confirmFailure(r.code, r.code === "conflict" ? r.currentNumber : null);
    return respond({ error: f.error, code: r.code }, f.status);
  } catch (e) {
    return internalError("confirm", e);
  }
}
