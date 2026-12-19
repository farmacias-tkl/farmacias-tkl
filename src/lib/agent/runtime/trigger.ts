/**
 * El disparo del agente desde los eventos de Emozion, y el modo en que corre (19/12).
 *
 * APAGADO POR DEFECTO. Sin la variable AGENT_RUNTIME_MODE, o con cualquier valor que no sea
 * exactamente "sombra", este archivo no toca la base: el código puede estar en producción antes de
 * que se aplique el gate sin cambiar nada.
 *
 * En sombra, un mensaje público del cliente deja trabajo anotado para su conversación. Decidirlo es
 * de worker.ts, y ninguno de los dos publica nada. Los modos que publican (sugerencias internas y
 * respuestas) todavía no existen: pedirlos por la variable es quedar apagado.
 */
import { isMissingAgentTables, markDirtyByExternalId, pendingConversations, type RuntimeDb } from "./store";
import { runConversation, type WorkerDeps, type WorkerOutcome } from "./worker";

export type RuntimeMode = "apagado" | "sombra";

export function runtimeMode(env: Readonly<Record<string, string | undefined>>): RuntimeMode {
  return env.AGENT_RUNTIME_MODE === "sombra" ? "sombra" : "apagado";
}

/**
 * Llegó un mensaje público del cliente y ya está en la base. Devuelve si quedó trabajo anotado.
 * Con el gate sin aplicar no hay dónde anotar, y no es un error.
 */
export async function noteCustomerMessage(db: RuntimeDb, input: { mode: RuntimeMode; externalConversationId: string; inboxId: string | null }): Promise<boolean> {
  if (input.mode !== "sombra") return false;
  try { return await markDirtyByExternalId(db, input.externalConversationId, input.inboxId); }
  catch (e) { if (isMissingAgentTables(e)) return false; throw e; }
}

/**
 * Decide lo que quedó pendiente: las conversaciones con trabajo que nadie está decidiendo, de la más
 * vieja a la más nueva, hasta `limit` o hasta que se termine el tiempo. Sirve para el mensaje que
 * acaba de llegar y para retomar lo que dejó un proceso que se cayó.
 */
export async function runPending(w: WorkerDeps, options: { limit: number; deadline?: Date }): Promise<{ conversations: number; outcomes: WorkerOutcome[] }> {
  const ids = await pendingConversations(w.db, options.limit);
  const outcomes: WorkerOutcome[] = [];
  for (const id of ids) {
    if (options.deadline !== undefined && w.now().getTime() >= options.deadline.getTime()) break;
    outcomes.push(await runConversation(id, w));
  }
  return { conversations: ids.length, outcomes };
}
