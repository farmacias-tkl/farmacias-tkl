/**
 * El agente sobre conversaciones reales, armado con lo de este servidor (20/12): la base, el
 * modelo, el conocimiento vigente y el servicio de mapas. La lógica está en
 * lib/agent/runtime/production.ts; acá solo se juntan las piezas que salen a la red.
 *
 * NO PUBLICA NADA: no importa ningún adaptador del canal ni llama a Emozion. Lo único que sale es
 * hacia el modelo (el texto ya filtrado, como en la página Probar) y, si la configuración lo
 * prende, hacia Georef. Con el agente apagado no sale nada ni se lee ninguna conversación.
 */
import type { PrismaClient } from "@prisma/client";
import { georefClient } from "../agent/geo/georef";
import { anthropicModel } from "../agent/model/anthropic";
import { buildAgentClient } from "../agent/model/client";
import type { ProductionDeps } from "../agent/runtime/production";
import { runAfterMessage, sweep } from "../agent/runtime/production";
import type { RuntimeRoot } from "../agent/runtime/store";
import { loadTryKnowledge } from "../agent/try/knowledge";
import { modelCallRecorder } from "../agent/usage/record";

export function productionDeps(prisma: PrismaClient, enteredAt: Date): ProductionDeps {
  return {
    db: prisma as unknown as RuntimeRoot,
    env: process.env,
    now: () => new Date(),
    enteredAt,
    model: (conversationId, record) => {
      const built = buildAgentClient();
      return built.ok ? anthropicModel({ client: built.client, conversationId, record }) : null;
    },
    recorder: (source) => modelCallRecorder(prisma, source),
    knowledge: async () => {
      try { const loaded = await loadTryKnowledge(prisma); return loaded.ok ? loaded.knowledge : null; }
      catch { return null; }
    },
    geo: () => georefClient(),
  };
}

/** Después de guardar un mensaje del cliente: decide esa conversación. Nunca tira: un error del agente no es un error de la ingesta. */
export async function decideAfterMessage(prisma: PrismaClient, externalConversationId: string, enteredAt: Date): Promise<void> {
  try { await runAfterMessage(externalConversationId, productionDeps(prisma, enteredAt)); }
  catch (e) { console.error("[agent-runtime]", e instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(e.name) ? e.name : "Error"); }
}

export const sweepPending = (prisma: PrismaClient, enteredAt: Date, limit: number) => sweep(productionDeps(prisma, enteredAt), { limit });
