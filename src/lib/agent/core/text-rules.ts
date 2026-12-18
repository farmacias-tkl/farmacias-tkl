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
 * Igual que en el tablero, solo la respuesta pública de un OPERATOR corta el bloque sin
 * responder. Una respuesta del agente no: un cliente que dijo "urgente" y recibió un "te paso
 * con una persona" sigue esperando a esa persona.
 *
 * PURO. Devuelve códigos de una lista cerrada, nunca texto del cliente.
 */
import {
  BOARD_CLAIM_MOTIVES, BOARD_CLAIM_PATTERNS, HOME_DELIVERY_OPTION, INSISTING, LEGACY_CLAIM_MOTIVES, LEGACY_CLAIM_PATTERNS,
  MENU_CLOSING_PREFIX, MENU_ORDER_FLOW_FRAGMENT, MENU_ORDER_OPTION, NOTHING_ARRIVED, URGENT_REGEX,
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

/** La hora de la última respuesta pública de un operador; `null` si no hubo. */
export function lastPublicReplyAt(messages: readonly SnapshotMessage[]): Date | null {
  let last: Date | null = null;
  for (const m of messages) {
    if (m.author === "operator" && !m.isInternalNote && (last === null || m.at > last)) last = m.at;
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

/**
 * El cliente pide un producto escribiendo suelto, fuera del menú: "quiero / necesito / pedir /
 * me mandás" seguido de algo que no es una consulta ("quiero saber", "necesito hablar con alguien").
 * Solo abre la puerta al resumen: si de verdad hay un producto lo comprueba el resumen, tramo por tramo.
 */
const WANTS = "quiero|quisiera|necesito|necesitar[ií]a|pedir|pido|pedirte|pedirles|encargar|comprar|me mand[aá]s|mandame|m[aá]ndame|me env[ií]as|env[ií]ame"
  + "|guardame|gu[aá]rdame|me guard[aá]s|reservame|res[eé]rvame|me reserv[aá]s|separame|sep[aá]rame";
const NOT_A_PRODUCT = "saber|hablar|consultar|consultarte|consultarles|preguntar|preguntarte|hacer|ayuda|informaci[oó]n|info|que|si|ver|conocer|averiguar|cancelar|devolver|reclamar|quejarme|comunicarme|contactar|contactarme"
  + "|un precio|el precio|los precios|precios?|un presupuesto|el presupuesto|presupuesto|una cotizaci[oó]n|la cotizaci[oó]n|cotizaci[oó]n"
  + "|un turno|una consulta|una pregunta|un reclamo|una queja|un operador|una persona|un asesor|una asesora|el horario|los horarios|la direcci[oó]n|el tel[eé]fono|atenci[oó]n|disculpas|perd[oó]n";
const PRODUCT_REQUEST = new RegExp(`(?<!\\p{L})(?:${WANTS})\\s+(?!(?:${NOT_A_PRODUCT})(?!\\p{L}))[\\p{L}\\p{Nd}]`, "iu");
/**
 * Lo que deja el mensaje afuera aunque nombre un producto: una consulta ("quiero saber si puedo
 * comprar crema"), una negativa ("no quiero crema") o una pregunta por cómo se pide ("¿se puede
 * pedir por acá?"). Rechaza de más a propósito: ese mensaje sigue su camino normal, sin resumen.
 */
const NOT_A_REQUEST = new RegExp(
  `(?<!\\p{L})(?:${WANTS})\\s+(?:${NOT_A_PRODUCT})(?!\\p{L})`
  + `|(?<!\\p{L})no\\s+(?:(?:te|les|lo|la|los|las|me)\\s+)?(?:${WANTS})(?!\\p{L})`
  + `|(?<!\\p{L})(?:puedo|puede|pueden|podemos|podr[ií]a|podr[ií]an|c[oó]mo|d[oó]nde|para|hago|hacen|se)\\s+(?:\\p{L}+\\s+){0,2}(?:pedir|comprar|encargar)(?!\\p{L})`, "iu");

export function asksForProduct(messages: readonly SnapshotMessage[], segmentStart: Date | null): boolean {
  // Solo este tramo: lo anterior a una reapertura es otra conversación.
  const visible = messages.filter((m) => !m.isInternalNote && (segmentStart === null || m.at >= segmentStart));
  // Si entró al pedido por el menú y el menú todavía no cerró, el pedido es del menú: su resumen
  // sale cuando cierra, una sola vez.
  let afterClosing = 0;
  visible.forEach((m, i) => { if (isMenuClosing(m)) afterClosing = i + 1; });
  const inMenuOrder = visible.slice(afterClosing).some((m) => m.text !== null
    && ((m.author === "customer" && m.text.trim() === MENU_ORDER_OPTION) || (m.author === "bot" && m.text.includes(MENU_ORDER_FLOW_FRAGMENT))));
  if (inMenuOrder) return false;
  // Solo lo que está sin contestar: un pedido ya contestado tuvo su resumen.
  let from = 0;
  visible.forEach((m, i) => { if (m.author !== "customer") from = i + 1; });
  return visible.slice(from).some((m) => m.text !== null && !NOT_A_REQUEST.test(m.text) && PRODUCT_REQUEST.test(m.text));
}

/**
 * El cliente pidió un producto en algún mensaje de este tramo, esté o no contestado. Sirve para
 * saber que hay un pedido en marcha ("Quiero una crema" — "¿Cuál?" — "La hidratante"), no para
 * armar su resumen.
 */
export function orderedInSegment(messages: readonly SnapshotMessage[], segmentStart: Date | null): boolean {
  return messages.some((m) => m.author === "customer" && !m.isInternalNote && m.text !== null && (segmentStart === null || m.at >= segmentStart)
    && !NOT_A_REQUEST.test(m.text) && PRODUCT_REQUEST.test(m.text));
}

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
