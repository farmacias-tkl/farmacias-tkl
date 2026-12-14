/**
 * Lo que la bandeja muestra de cada conversación además de sus columnas: la vista previa del
 * último mensaje y la espera. PURO.
 *
 * La espera usa las MISMAS reglas que Métricas › Ahora (wait-level.ts), para que la bandeja y
 * las métricas digan lo mismo del mismo caso:
 *  - espera quien tiene un mensaje del cliente sin una respuesta pública de un operador
 *    después, en una conversación que no está resuelta (una respuesta del bot no la corta);
 *  - el color sale de los minutos HÁBILES del horario público, con la meta de primera
 *    respuesta y la demora crítica de la configuración de métricas vigente hoy;
 *  - fuera del horario público el reloj hábil no corre: el caso conserva su color y se avisa
 *    que el reloj está en pausa;
 *  - con la ventana de WhatsApp cerrada (24 horas desde el último mensaje del cliente) el
 *    caso es crítico, sume lo que sume el reloj hábil.
 * El tiempo que se muestra es el real (de reloj, no hábil) y corre desde el MISMO inicio que
 * el color: la salida del bot si todavía no respondió ningún operador, o el primer mensaje
 * sin responder. Antes contaba desde el primer mensaje del cliente y podía decir "26 min · En
 * plazo" cuando 14 de esos minutos habían sido con el bot.
 */
import { isWithinHours } from "./metrics/business-time";
import type { WaitLevel } from "./metrics/now-types";
import { classifyWait, realWaitMinutes, type WaitContext } from "./metrics/wait-level";
import { windowState } from "./metrics/whatsapp-window";

/** Largo de la vista previa. La consulta ya trae el texto cortado cerca de este largo. */
export const PREVIEW_MAX_CHARS = 160;

const AUTHOR_PREFIX: Record<string, string> = { CUSTOMER: "Cliente", OPERATOR: "Operador", BOT: "Bot" };

/**
 * Vista previa del último mensaje público: una línea, cortada. Un mensaje sin texto es un
 * adjunto. null si la conversación no tiene mensajes públicos.
 */
export function previewText(last: { author: string; body: string | null } | null): { who: string; text: string } | null {
  if (!last) return null;
  const who = AUTHOR_PREFIX[last.author] ?? "Mensaje";
  const flat = (last.body ?? "").replace(/\s+/g, " ").trim();
  if (flat === "") return { who, text: "Adjunto" };
  const chars = Array.from(flat);
  return { who, text: chars.length > PREVIEW_MAX_CHARS ? `${chars.slice(0, PREVIEW_MAX_CHARS).join("").trimEnd()}…` : flat };
}

export interface RowWaitInput {
  /** Primer mensaje del cliente sin responder; null si la conversación no espera. */
  waitStart: Date | null;
  /** Último mensaje del cliente. */
  lastCustomerAt: Date | null;
  hasHumanResponse: boolean;
  /** Salida del bot, si está registrada. */
  botExitAt: Date | null;
}

export interface RowWait {
  /** Minutos reales de espera, desde el mismo inicio que el semáforo (wait-level.ts). */
  minutes: number;
  /** Semáforo; null si no hay configuración de métricas vigente y la ventana sigue abierta. */
  level: WaitLevel | null;
  /** El reloj hábil está en pausa: ahora es fuera del horario público. */
  paused: boolean;
  /** Pasaron 24 horas o más desde el último mensaje del cliente. */
  windowClosed: boolean;
}

/** Espera de una fila al momento `now`; null si no espera. `ctx` null = sin configuración vigente. */
export function rowWait(d: RowWaitInput, now: Date, ctx: WaitContext | null): RowWait | null {
  if (!d.waitStart) return null;
  const clock = { hasHumanResponse: d.hasHumanResponse, botExitAt: d.botExitAt, waitStart: d.waitStart };
  const minutes = realWaitMinutes(clock, now);
  const windowClosed = windowState(d.lastCustomerAt ?? d.waitStart, now, 0) === "CERRADA";
  const byClock = ctx ? classifyWait(clock, now, ctx).level : null;
  return {
    minutes,
    level: windowClosed ? "CRITICO" : byClock,
    paused: ctx ? !isWithinHours(now, ctx.pub) : false,
    windowClosed,
  };
}

/**
 * Colores con significado, siempre junto a un texto: rojo demora crítica, naranja demora,
 * azul normal (en plazo), gris sin dato para clasificar.
 */
export const WAIT_META: Record<WaitLevel | "SIN_DATO", { label: string; bg: string; fg: string; border: string }> = {
  CRITICO: { label: "Demora crítica", bg: "#FEE2E2", fg: "#991B1B", border: "#FCA5A5" },
  DEMORADO: { label: "Demora", bg: "#FFEDD5", fg: "#9A3412", border: "#FDBA74" },
  EN_PLAZO: { label: "En plazo", bg: "#DBEAFE", fg: "#1E40AF", border: "#BFDBFE" },
  SIN_DATO: { label: "Esperando", bg: "#F3F4F6", fg: "#374151", border: "#D1D5DB" },
};
