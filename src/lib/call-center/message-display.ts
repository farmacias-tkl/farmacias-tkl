/**
 * Cómo se muestra un mensaje en la conversación. PURO.
 *
 * Una nota interna (isPrivate) la escribe un operador para el equipo: el cliente no la ve.
 * Se muestra distinta de un mensaje enviado: otra etiqueta y otro fondo, y el texto lo dice
 * (no solo el color).
 */

export type MessageAuthor = "CUSTOMER" | "BOT" | "OPERATOR";

const AUTHOR_LABEL: Record<MessageAuthor, string> = { CUSTOMER: "Cliente", BOT: "Bot", OPERATOR: "Operador" };

export const NOTE_LABEL = "Nota interna";

export interface MessageLook {
  /** Etiqueta de quién habla; en una nota, "Nota interna". */
  label: string;
  isNote: boolean;
  /** Del lado del cliente (izquierda) o del lado de la farmacia (derecha). */
  side: "left" | "right";
  bg: string;
  border: string;
  labelColor: string;
}

export function messageLook(author: MessageAuthor, isPrivate: boolean): MessageLook {
  if (isPrivate) return { label: NOTE_LABEL, isNote: true, side: "right", bg: "#FEFCE8", border: "#FDE047", labelColor: "#854D0E" };
  const customer = author === "CUSTOMER";
  return {
    label: AUTHOR_LABEL[author], isNote: false, side: customer ? "left" : "right",
    bg: customer ? "#fff" : "#EFF6FF", border: "#e5e7eb", labelColor: "#6b7280",
  };
}

/** Título de la lista de mensajes: el total y, si hay, cuántos son notas internas. */
export function messagesTitle(total: number, notes: number): string {
  if (notes <= 0) return `Mensajes (${total})`;
  return `Mensajes (${total}) · ${notes === 1 ? "1 es nota interna" : `${notes} son notas internas`}`;
}
