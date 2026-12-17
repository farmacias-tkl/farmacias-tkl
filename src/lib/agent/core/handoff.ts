/**
 * El aviso de que le responde una persona (Dirección, 17/12). En horario, cuando el agente pasa una
 * consulta al equipo sin escribirle nada al cliente, le dice esto, una vez.
 *
 * El aviso no contesta nada: para leer la conversación (la pregunta pendiente del pedido, lo que el
 * cliente todavía no tiene contestado, el filtro, la insistencia) es como si no estuviera. Solo se
 * mira para no repetirlo. PURO.
 */
import type { ConversationSnapshot, SnapshotMessage } from "./types";

export const HANDOFF_TEXT = "Un compañero del equipo te responde en breve.";

const isHandoff = (m: SnapshotMessage): boolean => m !== null && typeof m === "object" && m.author === "agent" && !m.isInternalNote && typeof m.text === "string" && m.text.trim() === HANDOFF_TEXT;

/** La misma foto sin esos avisos. */
export function withoutHandoff(s: ConversationSnapshot): ConversationSnapshot {
  if (!Array.isArray(s.messages) || !s.messages.some(isHandoff)) return s;
  const messages = (s.messages as readonly SnapshotMessage[]).filter((m) => !isHandoff(m));
  const trigger = messages.some((m) => m?.id === s.triggerMessageId) || !s.messages.some((m) => m?.id === s.triggerMessageId) ? s.triggerMessageId : messages[messages.length - 1]?.id ?? s.triggerMessageId;
  return { ...s, messages, triggerMessageId: trigger };
}

const arDate = (at: Date) => new Date(new Date(at).getTime() - 3 * 3_600_000).toISOString().slice(0, 10);

/** ¿Ya se lo dijo hoy, en este tramo, y todavía no le escribió una persona? */
export function handoffSaid(s: ConversationSnapshot): boolean {
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const m = s.messages[i];
    if (m.isInternalNote) continue;
    if (m.author === "operator" || (s.segmentStartAt !== null && m.at < s.segmentStartAt) || arDate(m.at) !== arDate(s.now)) return false;
    if (isHandoff(m)) return true;
  }
  return false;
}
