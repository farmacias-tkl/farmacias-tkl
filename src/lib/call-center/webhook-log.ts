/**
 * Lo que el webhook de Emozion escribe en los registros al recibir un evento (21/12). PURO.
 *
 * Solo lo que se arma acá: el número interno del evento, un tipo de la lista cerrada y el estado. Nunca
 * un número que mande Emozion (en un evento que no se entiende puede ser cualquier cosa), el motivo (`error`) ni el identificador del mensaje: el de WhatsApp
 * trae adentro el teléfono del cliente, y el motivo puede nombrarlo. Lo que manda Emozion y no se
 * reconoce no se copia. Con el `eventId` se llega a todo lo demás en la base.
 */
import type { WebhookKey } from "./webhook-secret";

export interface ReceivedEvent {
  eventId: string;
  eventType: string;
  externalMessageId: string | null;
  status: "RECEIVED" | "IGNORED" | "ERROR";
  /** Con cuál de los secretos llegó (webhook-secret.ts): la palabra, nunca el valor. */
  key: WebhookKey;
}

export function receivedLogLine(e: ReceivedEvent, knownTypes: readonly string[]): string {
  return JSON.stringify({
    eventId: e.eventId,
    eventType: knownTypes.includes(e.eventType) ? e.eventType : "unknown",
    hasMessageId: e.externalMessageId !== null,
    status: e.status,
    key: e.key,
  });
}
