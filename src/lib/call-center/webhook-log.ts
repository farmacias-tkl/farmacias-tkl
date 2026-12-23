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
  /** Si llegó la firma de Chatwoot (signatureSeen): solo si estaba y con qué forma, nunca su valor. */
  signed: SignatureSeen;
}

/**
 * La firma de Chatwoot (23/12), SOLO INFORMATIVA: dice si el evento la trae, para saber si Emozion firma los envíos.
 * No se verifica, no se rechaza nada por ella y no se guarda: va solo a la línea del registro.
 *
 * Chatwoot manda `X-Chatwoot-Signature` ("sha256=" y 64 hexadecimales) y `X-Chatwoot-Timestamp` (la hora en segundos).
 * De cada uno se registra "presente" (con esa forma), "otro formato" (llegó con otra cosa) o "ausente". Nunca el
 * valor, ni la hora. Un encabezado que no se puede leer cuenta como ausente: esto nunca corta la ingesta.
 */
export type Presence = "presente" | "otro formato" | "ausente";
export interface SignatureSeen { signature: Presence; signatureTime: Presence }

const SIGNATURE_FORM = /^sha256=[0-9a-f]{64}$/i;
const TIME_FORM = /^[0-9]{9,11}$/;

export function signatureSeen(headers: { get(name: string): string | null }): SignatureSeen {
  const presence = (name: string, form: RegExp): Presence => {
    try {
      const v = headers.get(name);
      return v === null ? "ausente" : form.test(v.trim()) ? "presente" : "otro formato";
    } catch { return "ausente"; }
  };
  return { signature: presence("x-chatwoot-signature", SIGNATURE_FORM), signatureTime: presence("x-chatwoot-timestamp", TIME_FORM) };
}

export function receivedLogLine(e: ReceivedEvent, knownTypes: readonly string[]): string {
  return JSON.stringify({
    eventId: e.eventId,
    eventType: knownTypes.includes(e.eventType) ? e.eventType : "unknown",
    hasMessageId: e.externalMessageId !== null,
    status: e.status,
    key: e.key,
    signature: e.signed.signature,
    signatureTime: e.signed.signatureTime,
  });
}
