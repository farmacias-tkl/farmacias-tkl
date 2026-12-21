/**
 * Lo que el webhook de Emozion escribe en los registros al recibir un evento (21/12). PURO.
 *
 * Solo lo que se arma acá: el número interno del evento, un tipo de la lista cerrada, el número de la
 * conversación y el estado. Nunca el motivo (`error`) ni el identificador del mensaje: el de WhatsApp
 * trae adentro el teléfono del cliente, y el motivo puede nombrarlo. Lo que manda Emozion y no se
 * reconoce no se copia. Con el `eventId` se llega a todo lo demás en la base.
 */
export interface ReceivedEvent {
  eventId: string;
  eventType: string;
  externalConversationId: string | null;
  externalMessageId: string | null;
  status: "RECEIVED" | "IGNORED" | "ERROR";
}

export function receivedLogLine(e: ReceivedEvent, knownTypes: readonly string[]): string {
  return JSON.stringify({
    eventId: e.eventId,
    eventType: knownTypes.includes(e.eventType) ? e.eventType : "unknown",
    conversation: e.externalConversationId !== null && /^\d{1,18}$/.test(e.externalConversationId) ? e.externalConversationId : null,
    hasMessageId: e.externalMessageId !== null,
    status: e.status,
  });
}
