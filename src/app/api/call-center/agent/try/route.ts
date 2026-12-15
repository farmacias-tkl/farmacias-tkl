/**
 * POST /api/call-center/agent/try — procesa un mensaje del chat de prueba del agente.
 *
 * La pantalla manda la situación de partida y todos los mensajes de la prueba; se arma la
 * conversación, se corre el agente con el modelo real y se devuelve qué decidió. Nada de lo que
 * se escribe queda guardado: en la base queda solo el registro de cada llamada al modelo, sin
 * texto y marcado como prueba. No toca Emozion ni le escribe a ningún cliente.
 *
 * Supervisión, Administrador y Dirección; el usuario se vuelve a leer de la base. Solo en
 * producción, que es donde está la clave del modelo. Tope de gasto: US$2 por día.
 *
 * Lo que se contesta lo arma try/handler.ts. Nunca la clave ni el mensaje de un error.
 */
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { readJsonBody } from "@/lib/agent/leak-test/http";
import { buildGoogleGeoClient } from "@/lib/agent/geo/google";
import { buildAgentClient } from "@/lib/agent/model/client";
import { tryAccess } from "@/lib/agent/try/access";
import { tryPost } from "@/lib/agent/try/handler";
import { loadTryKnowledge } from "@/lib/agent/try/knowledge";
import { canRecordModelCalls } from "@/lib/agent/usage/record";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Cada llamada al modelo tarda 12 segundos como mucho (model/client.ts) y el mensaje entero tiene un
// plazo de 45 (try/service.ts): una llamada que no entra no arranca. El resto es margen para la base.
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  // El plazo del mensaje cuenta desde acá: la sesión, los permisos y la lectura del pedido también gastan tiempo.
  const enteredAt = new Date();
  const session = await auth();
  const access = await tryAccess(prisma, session?.user?.id);
  const { status, body } = await tryPost({
    access,
    client: buildAgentClient(),
    // Con la clave cargada y la casilla de la prueba prendida. Sin alguna de las dos, no sale nada al servicio de mapas.
    geo: buildGoogleGeoClient(),
    body: access.status === 200 ? await readJsonBody(req) : null,
    loadKnowledge: () => loadTryKnowledge(prisma),
    store: prisma,
    canRecord: () => canRecordModelCalls(prisma, "probar"),
    clock: () => new Date(),
    enteredAt,
    log: (errorName) => console.error("[call-center/agent/try]", errorName),
  });
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
