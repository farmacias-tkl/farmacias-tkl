/**
 * El agente sobre conversaciones reales, armado con lo de este servidor (20/12): la base, el
 * modelo, el conocimiento vigente y el servicio de mapas. La lógica está en
 * lib/agent/runtime/production.ts; acá solo se juntan las piezas que salen a la red.
 *
 * NO PUBLICA NADA: no importa ningún adaptador del canal ni llama a Emozion. Lo único que sale es
 * hacia el modelo (el texto ya filtrado, como en la página Probar) y, si la configuración lo
 * prende, hacia Georef. Con el agente apagado no sale nada ni se lee ninguna conversación.
 *
 * Hacia el modelo sale solo con la prueba de fuga aprobada y vigente para el filtro de ahora: la
 * misma regla que frena la evaluación (eval/assemble.ts).
 */
import type { PrismaClient } from "@prisma/client";
import { loadLeakClearance } from "../agent/eval/assemble";
import { georefClient } from "../agent/geo/georef";
import { anthropicModel } from "../agent/model/anthropic";
import { buildAgentClient } from "../agent/model/client";
import { failureCode } from "../agent/runtime/failure-code";
import type { ProductionDeps, SeenInEvent } from "../agent/runtime/production";
import { canStillSweep, runAfterMessage, RUN_BUDGET_MS, sweepOnEvent, sweepOnSchedule } from "../agent/runtime/production";
import { boundedDb } from "../agent/runtime/bounded-db";
import { ackAlert, currentAlert } from "../agent/runtime/sweep-alert";
import type { RuntimeRoot } from "../agent/runtime/store";
import { SWEEP_LIMIT } from "../agent/runtime/sweep-handler";
import { loadTryKnowledge } from "../agent/try/knowledge";
import { modelCallRecorder } from "../agent/usage/record";

/**
 * ¿La prueba de fuga permite mandar conversaciones reales al modelo con esa lista de obras sociales
 * (su huella; `null`: ninguna)? Si la base falla, tira (y entonces no sale nada).
 */
export async function leakClearance(prisma: PrismaClient, insurers: string | null): Promise<{ ok: boolean }> {
  return { ok: (await loadLeakClearance(prisma, { insurers })).ok };
}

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
    leakGate: (insurers) => leakClearance(prisma, insurers),
  };
}

/** Después de guardar un mensaje del cliente: decide esa conversación. Nunca tira: un error del agente no es un error de la ingesta. */
export async function decideAfterMessage(prisma: PrismaClient, externalConversationId: string, enteredAt: Date, seen?: SeenInEvent): Promise<void> {
  try { await runAfterMessage(externalConversationId, productionDeps(prisma, enteredAt), seen); }
  catch (e) {
    const code = failureCode(e);
    console.error("[agent-runtime]", code);
  }
}

export const sweepPending = (prisma: PrismaClient, enteredAt: Date, limit: number) => sweepOnSchedule(productionDeps(prisma, enteredAt), { limit });
/** El aviso de una falla pendiente de confirmación, con el plazo del pedido en la base (sweep-alert.ts). */
export const sweepAlert = (prisma: PrismaClient, enteredAt: Date) => currentAlert(boundedDb(prisma as unknown as RuntimeRoot, enteredAt.getTime() + RUN_BUDGET_MS));
/** La confirmación de recepción de ese aviso: lo retira solo si coinciden el identificador y el número. */
export const confirmSweepAlert = (prisma: PrismaClient, enteredAt: Date, token: string) => ackAlert(boundedDb(prisma as unknown as RuntimeRoot, enteredAt.getTime() + RUN_BUDGET_MS), token);

/** Cada cuánto pregunta este proceso, como mucho, si toca barrer: con decenas de eventos por minuto no hace falta preguntarle a la base en cada uno. */
export const ASK_EVERY_MS = 30_000;
let lastAsked = Number.NEGATIVE_INFINITY;

/** Un evento ya contestado: si toca, recupera lo pendiente de todas las conversaciones. Nunca tira: un error del barrido no es un error de la ingesta. */
export async function sweepAfterEvent(prisma: PrismaClient, enteredAt: Date): Promise<void> {
  const asked = Date.now();
  // A este pedido ya no le queda tiempo para decidir nada (su propia decisión tardó): que pregunte el evento siguiente.
  // El mismo umbral que usa el barrido para tomar el turno: un pedido que ya no podría tomarlo no gasta la espera de este proceso.
  if (!canStillSweep(enteredAt, new Date(asked))) return;
  if (asked - lastAsked < ASK_EVERY_MS) return;
  lastAsked = asked;
  try {
    const r = await sweepOnEvent(productionDeps(prisma, enteredAt), { limit: SWEEP_LIMIT });
    // Queda también en el turno, para la tarea programada (sweep-turn.ts).
    if (r?.recoveryFailed) console.error("[agent-runtime] barrido: no se pudieron recuperar los avisos perdidos");
  }
  catch (e) {
    const code = failureCode(e);
    console.error("[agent-runtime] barrido:", code);
  }
}
