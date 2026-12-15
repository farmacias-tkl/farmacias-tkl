/**
 * "Trabado en el bot": el cliente da vueltas en el menú del bot sin acertar la opción. PURO.
 *
 * Señal: la conversación sigue abierta, ningún operador respondió todavía y el bot ya mandó
 * BOT_STUCK_MIN_REPEATS veces o más su mensaje de opción inválida. Es para que un operador
 * pueda tomar la conversación por iniciativa, sin esperar a que el bot la derive.
 *
 * El mensaje se reconoce por su texto, sin los emojis que lo rodean (Emozion los puede
 * cambiar) y sin mirar mayúsculas ni tildes. Es una plantilla fija del bot, no un dato de
 * clientes: solo se cuentan mensajes cuyo autor es el bot.
 *
 * La bandeja lo calcula en SQL (inbox-list.ts) con BOT_INVALID_OPTION_LIKE; las funciones de
 * acá son la misma regla sobre datos ya leídos. inbox-list.smoke.ts comprueba que coincidan.
 */

/** Cuántas veces tiene que repetirse el mensaje de opción inválida para marcar la conversación. */
export const BOT_STUCK_MIN_REPEATS = 2;

/**
 * Texto del mensaje de opción inválida, en minúsculas y hasta antes de la tilde de "opción".
 * Relevado en producción (30 días): una sola variante, "🙋🏻‍♂️ Por favor ingresa nuevamente la opción 🤗".
 */
export const BOT_INVALID_OPTION_FRAGMENT = "por favor ingresa nuevamente la opci";

/** El mismo texto como patrón de ILIKE: en cualquier parte del mensaje. */
export const BOT_INVALID_OPTION_LIKE = `%${BOT_INVALID_OPTION_FRAGMENT}%`;

/** ¿El texto de un mensaje del bot es el de opción inválida? */
export function isInvalidOptionMessage(body: string | null | undefined): boolean {
  return (body ?? "").toLowerCase().includes(BOT_INVALID_OPTION_FRAGMENT);
}

export interface BotStuckInput {
  /** La conversación está resuelta. */
  resolved: boolean;
  /** Algún operador respondió con un mensaje público (una nota interna no cuenta). */
  hasHumanResponse: boolean;
  /** Mensajes de opción inválida que mandó el bot. */
  invalidOptionCount: number;
  /** Primer mensaje del cliente; null si no hay ninguno con hora. */
  firstCustomerAt: Date | null;
}

export interface BotStuck {
  /** Minutos reales desde el primer mensaje del cliente; null si no se conoce su hora. */
  minutes: number | null;
  repeats: number;
}

/** Señal de "trabado en el bot" de una conversación al momento `now`; null si no está trabada. */
export function botStuck(d: BotStuckInput, now: Date): BotStuck | null {
  if (d.resolved || d.hasHumanResponse || d.invalidOptionCount < BOT_STUCK_MIN_REPEATS) return null;
  return {
    minutes: d.firstCustomerAt ? Math.max(0, Math.round((now.getTime() - d.firstCustomerAt.getTime()) / 60_000)) : null,
    repeats: d.invalidOptionCount,
  };
}

/** Naranja, siempre con su texto. */
export const BOT_STUCK_META = { label: "Trabado en el bot", bg: "#FFEDD5", fg: "#9A3412", border: "#FDBA74" } as const;
