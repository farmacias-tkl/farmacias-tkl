/**
 * El disparo del agente desde los eventos de Emozion, y el modo en que corre (19/12).
 *
 * APAGADO POR DEFECTO. Sin la variable AGENT_RUNTIME_MODE, con cualquier valor que no sea
 * exactamente "sombra", o fuera del despliegue de producción, este archivo no toca la base: el
 * código puede estar en producción antes de que se aplique el gate sin cambiar nada, y un
 * despliegue de prueba no anota trabajo aunque comparta la base. Es un solo criterio: lo usan el
 * disparo, el trabajador y la pantalla.
 *
 * En sombra, un mensaje público del cliente deja trabajo anotado para su conversación; también el
 * evento que destrabó mensajes que habían quedado pendientes, y una conversación que se abre (el
 * mensaje que la reabre puede haberse decidido cuando todavía figuraba resuelta). Decidirlo es
 * de worker.ts, y ninguno de los dos publica nada. Los modos que publican (sugerencias internas y
 * respuestas) todavía no existen: pedirlos por la variable es quedar apagado.
 */
import { PAUSE_LABEL } from "../core/gate-patterns";
import { hasPause, isMissingAgentTables, markDirtyByExternalId, markDirtyKnownByExternalId, markHeldByExternalId, type Hold, type RuntimeDb } from "./store";

export type RuntimeMode = "apagado" | "sombra";

/**
 * La única cuenta de Emozion cuyos eventos acepta la ingesta (el webhook descarta el resto). La
 * cuenta de una conversación sale de acá, que es lo que la ingesta comprobó, y no de la
 * configuración: una conversación de esta cuenta no se puede presentar como de otra.
 */
export const EMOZION_ACCOUNT_ID = "22";

export function runtimeMode(env: Readonly<Record<string, string | undefined>>): RuntimeMode {
  return env.AGENT_RUNTIME_MODE === "sombra" && env.VERCEL_ENV === "production" ? "sombra" : "apagado";
}

/**
 * La pausa del operador, si el propio evento la trae. La ingesta no toma las etiquetas de un
 * mensaje (llegan con otro evento, que puede venir después): para que una conversación recién
 * pausada no salga al modelo, el disparo se la pasa al trabajador. Solo la pausa: el resto de las
 * etiquetas sigue saliendo de la base.
 */
export function pauseSeenIn(labels: readonly string[] | null | undefined): string[] {
  return hasPause(labels) ? [PAUSE_LABEL] : [];
}

/** `message`: puede haber un mensaje del cliente sin decidir. `reopening`: la conversación se abrió. */
export type AgentWork = "message" | "reopening" | null;

/** Qué trabajo puede haber dejado para el agente un evento que la ingesta ya procesó. */
export function agentWorkOf(e: { eventType: string; customerMessage: boolean; openStatus: boolean; recovered: number }): AgentWork {
  if (e.eventType === "message_created" && e.customerMessage) return "message";
  // La ingesta procesó recién eventos que habían quedado pendientes (un mensaje que llegó antes que el alta de su conversación): alguno puede ser del cliente.
  if (e.recovered > 0) return "message";
  if (e.eventType === "conversation_status_changed" && e.openStatus) return "reopening";
  return null;
}

/**
 * El evento de ese mensaje traía la pausa del operador o una persona asignada, y la base puede no
 * tenerlo todavía: el aviso deja ese mensaje como ya visto (store.ts, markHeldByExternalId).
 */
export interface HeldInEvent { externalMessageId: string | null; why: Hold }

/**
 * Deja anotado el trabajo. Devuelve si quedó anotado. Una reapertura solo vuelve a poner en la
 * cola una conversación que el agente ya conocía: no crea nada. Con el gate sin aplicar no hay
 * dónde anotar, y no es un error.
 */
export async function noteAgentWork(db: RuntimeDb, input: { mode: RuntimeMode; work: AgentWork; externalConversationId: string; inboxId: string | null; held?: HeldInEvent | null }): Promise<boolean> {
  if (input.mode !== "sombra" || input.work === null) return false;
  try {
    if (input.work === "reopening") return await markDirtyKnownByExternalId(db, input.externalConversationId);
    return input.held != null ? await markHeldByExternalId(db, input.externalConversationId, input.inboxId, input.held.externalMessageId, input.held.why) : await markDirtyByExternalId(db, input.externalConversationId, input.inboxId);
  } catch (e) { if (isMissingAgentTables(e)) return false; throw e; }
}

/** Llegó un mensaje público del cliente y ya está en la base. Devuelve si quedó trabajo anotado. */
export function noteCustomerMessage(db: RuntimeDb, input: { mode: RuntimeMode; externalConversationId: string; inboxId: string | null }): Promise<boolean> {
  return noteAgentWork(db, { ...input, work: "message" });
}
