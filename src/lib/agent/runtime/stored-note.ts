import type { Revalidation } from "../core/revalidate";
import type { ConversationSnapshot } from "../core/types";
import { pauseSeenIn } from "./trigger";

/**
 * La nota para el operador, como queda en el registro de decisiones (21/12). PURO.
 *
 * La nota que arma el motor puede traer el enlace al recorrido en el mapa, y ese enlace lleva la
 * dirección que escribió el cliente. Al operador le sirve; en el registro no se guarda. Se saca la
 * línea del recorrido y, por las dudas, cualquier otro enlace. La zona, la distancia y la tarifa
 * quedan: no son la dirección.
 */
export function storedNote(note: string | null): string | null {
  if (note === null) return null;
  return note.split("\n").filter((line) => !/^\s*Recorrido:/i.test(line)).map((line) => line.replace(/https?:\/\/\S+/gi, "[enlace]")).join("\n");
}

/**
 * La nota que se guarda después de revalidar. Vale solo si la decisión se mantuvo y la conversación, tal como estaba al revalidar, no
 * quedó en manos de una persona: asignada, con un asignado que no se sabe quién es, o con la pausa (decisión de Dirección, 20/12). La
 * nota se armó con la foto anterior, y una decisión de callar por otro motivo (la conversación resuelta) se mantiene igual.
 */
export function noteAfterCheck(note: string | null, action: Revalidation["action"], checked: Pick<ConversationSnapshot, "assignee" | "labels"> | null): string | null {
  if (note === null || action !== "keep" || checked === null) return null;
  return checked.assignee.kind === "human" || checked.assignee.kind === "unknown" || pauseSeenIn(checked.labels).length > 0 ? null : note;
}
