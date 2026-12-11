/**
 * Prueba de fuga: la foto de una conversación guardada, con lo que mira el filtro: los mensajes
 * en orden, quién escribió cada uno, si es una nota interna, y el nombre del contacto.
 *
 * Cuando exista el armado de la foto para el agente real, tiene que salir de acá o esto de
 * allá: lo que el filtro recibe en la prueba y en el agente tiene que ser lo mismo.
 *
 * PURO: recibe filas ya leídas; no lee la base.
 */
import type { MessageAuthor, SnapshotMessage } from "../core/types";

/** Un mensaje como está guardado (ConversationMessage). */
export interface StoredMessage {
  id: string;
  /** CUSTOMER, BOT u OPERATOR. */
  author: string;
  isPrivate: boolean;
  body: string | null;
  sentAt: Date;
  createdAt: Date;
}

const AUTHOR: Readonly<Record<string, MessageAuthor>> = { CUSTOMER: "customer", BOT: "bot", OPERATOR: "operator" };

export function toSnapshotMessages(rows: readonly StoredMessage[]): SnapshotMessage[] {
  return [...rows]
    .sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime() || a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((r) => ({
      id: r.id,
      author: Object.hasOwn(AUTHOR, r.author) ? AUTHOR[r.author] : "unknown",
      isInternalNote: r.isPrivate,
      at: r.sentAt,
      text: r.body,
      // El filtro no mira el adjunto.
      attachment: null,
    }));
}

/** El nombre del contacto según el canal. El filtro lo reemplaza donde aparezca. */
export function contactNamesOf(displayName: string | null | undefined): string[] {
  const name = (displayName ?? "").trim();
  return name === "" ? [] : [name];
}
