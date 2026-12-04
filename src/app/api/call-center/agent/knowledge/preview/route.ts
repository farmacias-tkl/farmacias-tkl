/**
 * POST /api/call-center/agent/knowledge/preview — vista previa de una planilla.
 *
 * El cuerpo es el archivo .xlsx tal cual. Lee, valida y compara con la versión vigente.
 * NO guarda nada, ni el archivo ni el resultado.
 *
 * Supervisión, Administrador y Dirección; el usuario se vuelve a leer de la base.
 */
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { authorizeKnowledge, internalError, readUpload, respond } from "@/lib/agent/knowledge/http";
import { previewKnowledgeImport } from "@/lib/agent/knowledge/import-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const a = await authorizeKnowledge();
  if ("error" in a) return a.error;
  const upload = await readUpload(req);
  if ("error" in upload) return upload.error;
  // Recibir el archivo lleva tiempo y la respuesta muestra el contenido vigente: el permiso se vuelve a mirar.
  const again = await authorizeKnowledge();
  if ("error" in again) return again.error;
  try {
    return respond({ data: await previewKnowledgeImport(prisma, upload.file, new Date()) });
  } catch (e) {
    return internalError("preview", e);
  }
}
