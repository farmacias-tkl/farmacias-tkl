/**
 * Los avisos de que le responde una persona (Dirección, 17/12). En horario, cuando el agente pasa una
 * consulta al equipo sin escribirle nada al cliente, se lo dice, una vez por día. Un reclamo lleva su
 * propio texto, en horario y fuera de horario.
 *
 * Estos avisos no contestan nada: para leer la conversación (la pregunta pendiente del pedido, lo que el
 * cliente todavía no tiene contestado, el filtro, la insistencia) es como si no estuvieran. Solo se
 * miran para no repetirlos. PURO.
 */
import { claimSignals } from "./text-rules";
import type { ConversationSnapshot, SnapshotMessage } from "./types";

export const HANDOFF_TEXT = "Un compañero del equipo te responde en breve.";
/** Con ese aviso ya dicho (18/12): una consulta nueva que también pasa a una persona no queda sin texto. */
export const HANDOFF_AGAIN_TEXT = "Ya se lo pasé al equipo, te responden en breve.";

const CLAIM_START = "Lamentamos el inconveniente. Ya";
export const CLAIM_TEXT = `${CLAIM_START} le pasamos tu caso a un compañero del equipo, que te responde en breve.`;
export const claimClosedText = (resumes: string): string => `${CLAIM_START} quedó registrado y te respondemos apenas retomemos, ${resumes}.`;

const fromAgent = (m: SnapshotMessage): boolean => m !== null && typeof m === "object" && m.author === "agent" && !m.isInternalNote && typeof m.text === "string";
const isClaimNotice = (m: SnapshotMessage): boolean => fromAgent(m) && (m.text as string).trim().startsWith(CLAIM_START);
const isHandoff = (m: SnapshotMessage): boolean => fromAgent(m) && ((m.text as string).trim() === HANDOFF_TEXT || (m.text as string).trim() === HANDOFF_AGAIN_TEXT || isClaimNotice(m));

/** La misma foto sin esos avisos. */
export function withoutHandoff(s: ConversationSnapshot): ConversationSnapshot {
  if (!Array.isArray(s.messages) || !s.messages.some(isHandoff)) return s;
  const messages = (s.messages as readonly SnapshotMessage[]).filter((m) => !isHandoff(m));
  const trigger = messages.some((m) => m?.id === s.triggerMessageId) || !s.messages.some((m) => m?.id === s.triggerMessageId) ? s.triggerMessageId : messages[messages.length - 1]?.id ?? s.triggerMessageId;
  return { ...s, messages, triggerMessageId: trigger };
}

const arDate = (at: Date) => new Date(new Date(at).getTime() - 3 * 3_600_000).toISOString().slice(0, 10);

/**
 * ¿El cliente está reclamando ahora? La compuerta 9 mira la conversación entera y es amplia a
 * propósito: también frena "¿cuánto tarda el envío?" o un reclamo que ya atendió una persona. El
 * "lamentamos" va solo con un reclamo de este tramo, sin atender, de los que cuenta el tablero.
 */
export function isClaimingNow(s: ConversationSnapshot): boolean {
  let from = 0;
  s.messages.forEach((m, i) => { if (m.author === "operator" && !m.isInternalNote) from = i + 1; });
  return claimSignals(s.messages.slice(from).filter((m) => s.segmentStartAt === null || m.at >= s.segmentStartAt)).board.length > 0;
}

/** ¿Ya se le dijo hoy ese aviso, y todavía no le escribió una persona? Aunque la conversación se haya reabierto: es una vez por día. El de un reclamo vale también como el común. */
export const handoffSaid = (s: ConversationSnapshot): boolean => saidToday(s, isHandoff);
export const claimSaid = (s: ConversationSnapshot): boolean => saidToday(s, isClaimNotice);

function saidToday(s: ConversationSnapshot, isNotice: (m: SnapshotMessage) => boolean): boolean {
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const m = s.messages[i];
    if (m.isInternalNote) continue;
    if (m.author === "operator" || arDate(m.at) !== arDate(s.now)) return false;
    if (isNotice(m)) return true;
  }
  return false;
}
