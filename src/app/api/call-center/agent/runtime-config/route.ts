/**
 * POST /api/call-center/agent/runtime-config — guarda una versión nueva de la configuración del
 * agente sobre conversaciones reales (modo, temas, mapas, tope de gasto, conservación del texto).
 *
 * Solo Dirección; el usuario se vuelve a leer de la base. Cada cambio queda en el registro de
 * auditoría. Lo que se contesta lo arma lib/agent/runtime/config-handler.ts: nunca el mensaje de
 * un error.
 *
 * Guardar "sombra" acá no alcanza para que el agente corra: además hace falta la variable del
 * servidor AGENT_RUNTIME_MODE. Guardar "apagado" sí alcanza para frenarlo, al instante.
 */
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { readJsonBody } from "@/lib/agent/leak-test/http";
import { configPost } from "@/lib/agent/runtime/config-handler";
import { saveConfigLocked } from "@/lib/agent/runtime/config-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const session = await auth();
  const id = session?.user?.id;
  const found = id ? await prisma.user.findUnique({ where: { id }, select: { id: true, active: true, role: true } }) : null;
  const user = found && found.active ? { id: found.id, role: found.role } : null;
  const { status, body } = await configPost({
    user,
    body: user ? await readJsonBody(req) : null,
    // El usuario se vuelve a leer acá adentro, con su fila bloqueada: leer el cuerpo pudo tardar, y en el medio lo pueden haber dado de baja.
    save: (config) => prisma.$transaction(async (tx) => {
      const userId = (user as { id: string }).id;
      const saved = await saveConfigLocked(tx, userId, config);
      if (!saved.ok) { if (saved.code === "invalid") throw new Error("INVALID"); return { ok: false as const, code: "forbidden" as const }; }
      await tx.auditLog.create({
        data: {
          userId, action: "AGENT_RUNTIME_CONFIG_SAVED", entity: "AgentRuntimeConfig", entityId: String(saved.number),
          detail: JSON.parse(JSON.stringify({ previousMode: saved.previousMode, mode: config.mode, topics: config.topics, replyStyle: config.replyStyle, geo: config.geo, dailyCapMicroUsd: config.dailyCapMicroUsd, retentionDays: config.retentionDays, maxAgeMinutes: config.maxAgeMinutes, scopes: config.scopes })),
        },
      });
      return { ok: true as const, number: saved.number };
    }),
  });
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
