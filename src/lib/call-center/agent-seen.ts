/**
 * Lo que un evento de Emozion trae sobre la pausa del operador y la persona asignada, para el
 * agente (19/12). PURO.
 *
 * La ingesta no toma eso de un mensaje (llega con otro evento, que puede venir después), y la base
 * puede no tenerlo todavía. El receptor lo lee del propio evento, de un solo lugar, y lo usa para
 * tres cosas que tienen que decir lo mismo: la marca del evento, el aviso y la corrida inmediata.
 *
 * - `labels`: solo la etiqueta de pausa, si viene. Se busca en la lista cruda, entera: la ingesta
 *   la recorta a un máximo y la pausa podría quedar afuera. Ninguna otra etiqueta sale de acá.
 * - `human`: tiene una persona asignada, entendida igual que en la ingesta (hasPersonAssignee): un
 *   asignado que no es un bot, aunque el evento no diga de qué tipo es. No se supone que no hay nadie.
 * - `messageId`: el id en Emozion del mensaje de ese evento. Lo que traía vale para ese mensaje.
 */
import { pauseSeenIn } from "../agent/runtime/trigger";
import { hasPersonAssignee } from "./emozion-mappers";
import type { EmozionConversation } from "./emozion-types";

export function seenInEventOf(conv: EmozionConversation | null | undefined, externalMessageId: string | null): { labels: string[]; human: boolean; messageId: string | null } {
  const raw: unknown = conv?.labels;
  return { labels: pauseSeenIn(Array.isArray(raw) ? (raw as string[]) : null), human: hasPersonAssignee(conv), messageId: externalMessageId };
}
