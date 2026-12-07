/**
 * GET /api/call-center/agent/knowledge/template — planilla modelo del conocimiento del agente,
 * con las sucursales activas, los feriados que vienen y la propuesta de obras sociales por
 * sucursal desde las ventas de los últimos 90 días. Solo lee: no guarda nada.
 *
 * Supervisión, Administrador y Dirección; el usuario se vuelve a leer de la base.
 */
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { NO_STORE, authorizeKnowledge, internalError } from "@/lib/agent/knowledge/http";
import { templateWorkbook } from "@/lib/agent/knowledge/import-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const a = await authorizeKnowledge();
  if ("error" in a) return a.error;
  try {
    const file = await templateWorkbook(prisma, new Date());
    return new NextResponse(new Uint8Array(file), {
      headers: {
        ...NO_STORE,
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": 'attachment; filename="conocimiento-agente-modelo.xlsx"',
      },
    });
  } catch (e) {
    return internalError("template", e);
  }
}
