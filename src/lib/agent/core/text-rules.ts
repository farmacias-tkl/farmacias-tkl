/**
 * Reglas de texto de las compuertas: reclamo, urgente e insistiendo.
 *
 * Son las mismas reglas que usa el tablero dentro de sus consultas SQL (detected.ts, queue.ts),
 * aplicadas a los mensajes de la foto. No son una expresión por mensaje: dependen de la
 * conversación entera.
 *
 *  - Reclamo: cualquier mensaje del cliente, de toda la conversación. Además, "no me llegó
 *    nada" cuenta solo si en OTRO mensaje el cliente eligió envío a domicilio.
 *  - Urgente: un mensaje del cliente posterior a la última respuesta pública.
 *  - Insistiendo: 2 mensajes o más del cliente, separados por más de 10 minutos, posteriores
 *    al cierre del menú y a la última respuesta pública.
 *
 * Una diferencia con el tablero, a propósito: para el agente, una respuesta pública del propio
 * agente cuenta como respuesta, igual que la de un operador. En el tablero todavía no hay
 * mensajes del agente.
 *
 * PURO. Devuelve códigos de una lista cerrada, nunca texto del cliente.
 */
import {
  BOARD_CLAIM_MOTIVES, BOARD_CLAIM_PATTERNS, HOME_DELIVERY_OPTION, INSISTING, LEGACY_CLAIM_MOTIVES, LEGACY_CLAIM_PATTERNS,
  MENU_CLOSING_PREFIX, NOTHING_ARRIVED, URGENT_REGEX,
  type BoardClaimMotive, type LegacyClaimMotive, type MessagePattern,
} from "./gate-patterns";
import { pgToRegExp } from "./pg-regex";
import type { SnapshotMessage } from "./types";

type Compiled = { all: RegExp[]; none: RegExp[] };

const cache = new Map<string, RegExp>();
/** Traduce una expresión una sola vez. */
export function compiled(pattern: string): RegExp {
  let rx = cache.get(pattern);
  if (!rx) { rx = pgToRegExp(pattern); cache.set(pattern, rx); }
  return rx;
}

const compile = (patterns: readonly MessagePattern[]): Compiled[] =>
  patterns.map((p) => ({ all: p.all.map(compiled), none: (p.none ?? []).map(compiled) }));

/** ¿El texto cumple alguna de las entradas? Cada entrada: todas las `all` y ninguna `none`. */
export function textMatches(patterns: readonly MessagePattern[], text: string): boolean {
  return compile(patterns).some((p) => p.all.every((rx) => rx.test(text)) && !p.none.some((rx) => rx.test(text)));
}

const customerTexts = (messages: readonly SnapshotMessage[]): string[] =>
  messages.filter((m) => m.author === "customer" && m.text !== null).map((m) => m.text as string);

export interface ClaimSignals {
  /** Motivos de la regla del tablero, con sus reglas combinadas. */
  board: BoardClaimMotive[];
  /** Motivos de la regla vieja de palabras sueltas. */
  legacy: LegacyClaimMotive[];
}

/** Las señales de reclamo de la conversación, en el orden del catálogo. */
export function claimSignals(messages: readonly SnapshotMessage[]): ClaimSignals {
  const texts = customerTexts(messages);
  const any = (patterns: readonly MessagePattern[]) => texts.some((t) => textMatches(patterns, t));
  const raw = new Set<BoardClaimMotive>(BOARD_CLAIM_MOTIVES.filter((m) => any(BOARD_CLAIM_PATTERNS[m])));
  // "No me llegó nada" más la opción de envío a domicilio, en cualquier orden.
  if (any(NOTHING_ARRIVED) && texts.includes(HOME_DELIVERY_OPTION) && !raw.has("WEB_SIN_CONFIRMACION")) raw.add("ENVIO_NO_LLEGO");
  return {
    board: BOARD_CLAIM_MOTIVES.filter((m) => raw.has(m)),
    legacy: LEGACY_CLAIM_MOTIVES.filter((m) => any(LEGACY_CLAIM_PATTERNS[m])),
  };
}

export const hasClaim = (s: ClaimSignals): boolean => s.board.length > 0 || s.legacy.length > 0;

/** La hora de la última respuesta pública de un operador o del agente; `null` si no hubo. */
export function lastPublicReplyAt(messages: readonly SnapshotMessage[]): Date | null {
  let last: Date | null = null;
  for (const m of messages) {
    if ((m.author === "operator" || m.author === "agent") && !m.isInternalNote && (last === null || m.at > last)) last = m.at;
  }
  return last;
}

/** Los mensajes del cliente posteriores a la última respuesta pública: el bloque sin responder. */
function unanswered(messages: readonly SnapshotMessage[]): SnapshotMessage[] {
  const reply = lastPublicReplyAt(messages);
  return messages.filter((m) => m.author === "customer" && (reply === null || m.at > reply));
}

export function isUrgent(messages: readonly SnapshotMessage[]): boolean {
  const urgent = compiled(URGENT_REGEX);
  return unanswered(messages).some((m) => m.text !== null && urgent.test(m.text));
}

/** El mensaje con el que el menú pasa la conversación a una persona. */
export const isMenuClosing = (m: SnapshotMessage): boolean =>
  m.author === "bot" && m.text !== null && m.text.startsWith(MENU_CLOSING_PREFIX);

export function isInsisting(messages: readonly SnapshotMessage[]): boolean {
  // El primer cierre del menú de la conversación, como en la cola del tablero.
  let closingAt: Date | null = null;
  for (const m of messages) if (isMenuClosing(m) && (closingAt === null || m.at < closingAt)) closingAt = m.at;
  if (closingAt === null) return false;
  const after = closingAt;
  const times = unanswered(messages).filter((m) => m.at > after).map((m) => m.at.getTime());
  if (times.length < INSISTING.minMessages) return false;
  return Math.max(...times) - Math.min(...times) > INSISTING.minMinutesApart * 60_000;
}
