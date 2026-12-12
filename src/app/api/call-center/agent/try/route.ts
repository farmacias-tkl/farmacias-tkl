/**
 * POST /api/call-center/agent/try — procesa un mensaje del chat de prueba del agente.
 *
 * La pantalla manda la situación de partida y todos los mensajes de la prueba; acá se arma la
 * conversación, se corre el agente con el modelo real y se devuelve qué decidió. Nada de lo que
 * se escribe queda guardado: en la base queda solo el registro de cada llamada al modelo, sin
 * texto y marcado como prueba. No toca Emozion ni le escribe a ningún cliente.
 *
 * Supervisión, Administrador y Dirección; el usuario se vuelve a leer de la base. Solo en
 * producción, que es donde está la clave del modelo. Tope de gasto: US$2 por día.
 *
 * La respuesta lleva la decisión y su detalle. Nunca la clave ni el mensaje de un error.
 */
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { readJsonBody } from "@/lib/agent/leak-test/http";
import { anthropicModel } from "@/lib/agent/model/anthropic";
import { buildAgentClient, type AgentClientFailure } from "@/lib/agent/model/client";
import { tryAccess } from "@/lib/agent/try/access";
import { loadTrySpend } from "@/lib/agent/try/budget";
import { loadTryKnowledge } from "@/lib/agent/try/knowledge";
import { runTryTurn, tryOptionsOf } from "@/lib/agent/try/service";
import { modelCallRecorder } from "@/lib/agent/usage/record";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const respond = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

const CLIENT_ERRORS: Record<AgentClientFailure, string> = {
  not_production: "El chat de prueba solo funciona en producción, que es donde está la clave del modelo.",
  no_key: "Falta cargar la clave del modelo en el servidor.",
  sdk_log_enabled: "El servidor tiene activado el registro del SDK del modelo (ANTHROPIC_LOG). Hay que quitarlo antes de usar el chat de prueba.",
};

/** La columna de la marca de prueba no existe: falta aplicar el cambio de base. */
const isMissingColumn = (e: unknown) => typeof e === "object" && e !== null && ["P2022", "P2021"].includes(String((e as { code?: unknown }).code));

export async function POST(req: NextRequest) {
  const session = await auth();
  const access = await tryAccess(prisma, session?.user?.id);
  if (access.status === 401) return respond({ error: "No autenticado" }, 401);
  if (access.status === 403) return respond({ error: "Sin permisos" }, 403);

  const built = buildAgentClient();
  if (!built.ok) return respond({ error: CLIENT_ERRORS[built.code], code: built.code }, 409);

  const body = await readJsonBody(req);
  try {
    const now = new Date();
    const loaded = await loadTryKnowledge(prisma);
    if (!loaded.ok) return respond({ error: "La versión vigente del conocimiento no se puede leer. Avisá a soporte.", code: loaded.code }, 409);
    // Antes de gastar nada: si no se puede leer lo gastado hoy, no se llama al modelo.
    try { await loadTrySpend(prisma, now); }
    catch (e) {
      if (isMissingColumn(e)) return respond({ error: "Falta aplicar el cambio de base de la página Probar. Avisá a soporte.", code: "gate_missing" }, 409);
      throw e;
    }
    const result = await runTryTurn(body, {
      knowledge: loaded.knowledge,
      options: tryOptionsOf(loaded.knowledge),
      model: (record) => anthropicModel({ client: built.client, conversationId: null, record }),
      record: modelCallRecorder(prisma, "probar"),
      loadSpend: () => loadTrySpend(prisma, now),
      now,
    });
    if (result.ok) return respond({ data: { turn: result.turn, budget: result.budget } });
    switch (result.code) {
      case "budget": return respond({ error: "Se llegó al tope de gasto de hoy para las pruebas. Mañana se puede seguir.", code: "budget", budget: result.budget }, 429);
      case "expired": return respond({ error: "Esta prueba empezó hace más de un día. Empezá una nueva.", code: "expired" }, 409);
      case "too_long": return respond({ error: "Esta prueba ya tiene demasiados mensajes. Empezá una nueva.", code: "too_long" }, 409);
      default: return respond({ error: "Pedido inválido" }, 400);
    }
  } catch (e) {
    // Sin el mensaje: un error puede traer el texto escrito o datos de la base.
    console.error("[call-center/agent/try]", e instanceof Error ? e.name : "error");
    return respond({ error: "Error interno" }, 500);
  }
}
