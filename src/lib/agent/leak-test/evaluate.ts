/**
 * Prueba de fuga: qué se guarda de una conversación real para que una persona lo revise.
 *
 * No hay una segunda versión del filtro. Acá se llama a `filterConversation` y a `finalCheck`,
 * los mismos que usan la decisión y el resumen de pedido del núcleo, con la configuración
 * armada igual: las reglas por defecto, las obras sociales del conocimiento vigente y el nombre
 * del contacto. Una prueba compara lo que sale de acá con lo que recibe el modelo.
 *
 * El texto de un mensaje depende de los mensajes anteriores y no de los que llegan después.
 * Por eso alcanza con filtrar la conversación entera una vez: es el texto que el modelo habría
 * recibido en cualquier momento en que se lo llamara.
 *
 * EL CONTROL FINAL SE MIRA POR MENSAJE. El agente llama al modelo varias veces por
 * conversación, con ventanas distintas (los últimos mensajes del tramo, o solo los del cliente
 * de un pedido), y el control frena la llamada si un solo texto de la ventana tiene forma de
 * dato. Un mensaje que el control frena por sí solo no llega nunca al modelo: toda ventana que
 * lo incluye se frena. De un mensaje que no frena no se puede decir lo mismo, aunque otro de
 * la conversación sí frene: se cuenta como que llega.
 *
 * Si el agente pasa a leer los dominios de receta de su propia configuración, esto tiene que
 * leer los mismos.
 *
 * PURO. No escribe en ningún registro y ningún resultado de error lleva texto.
 */
import { crossMessageCodes, finalCheck, LEAK_CODES, type LeakCode } from "../core/final-check";
import { DEFAULT_PRESCRIPTION_DOMAINS } from "../core/gate-patterns";
import {
  DEFAULT_PII_FILTER_CONFIG, filterConversation, readSafeText, type FilteredMessage, type PiiCounts, type PiiFilterConfig, type PiiFilterInsurer,
} from "../core/pii-filter";
import type { SnapshotMessage } from "../core/types";

export const LEAK_TEST_AUTHORS = ["cliente", "menu", "operador", "agente"] as const;
export type LeakTestAuthor = (typeof LEAK_TEST_AUTHORS)[number];

const AUTHOR: Record<FilteredMessage["author"], LeakTestAuthor> = { customer: "cliente", bot: "menu", operator: "operador", agent: "agente" };

export interface LeakTestMessage {
  author: LeakTestAuthor;
  /** El texto ya filtrado: lo que le llegaría al modelo. */
  text: string;
  /** Qué formas de dato le ve el control final a este mensaje. Vacío: no lo frena. */
  stopped: LeakCode[];
}

export type Evaluation =
  | {
      ok: true;
      messages: LeakTestMessage[];
      /** Cuántos datos reemplazó el filtro, por tipo. */
      replaced: PiiCounts;
      omitted: { internalNotes: number; withoutText: number; unknownAuthor: number };
      /** Cuántos mensajes frena el control final. */
      stoppedCount: number;
    }
  /** El filtro no se pudo armar. El agente, en ese caso, no le manda nada al modelo. */
  | { ok: false };

/** La configuración del filtro, armada como la arma el agente. */
export function leakTestFilterConfig(insurers: readonly PiiFilterInsurer[], contactNames: readonly string[]): PiiFilterConfig {
  return { ...DEFAULT_PII_FILTER_CONFIG, prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS, insurers, contactNames: [...contactNames] };
}

export function evaluateConversation(messages: readonly SnapshotMessage[], config: PiiFilterConfig): Evaluation {
  let filtered;
  try { filtered = filterConversation(messages, config); } catch { return { ok: false }; }
  // Cada mensaje solo, y los mensajes seguidos del cliente juntos, como en el agente.
  const cross = crossMessageCodes(filtered.messages);
  const out = filtered.messages.map((m, i): LeakTestMessage => {
    const check = finalCheck([m.text]);
    const codes = new Set<LeakCode>([...(check.ok ? [] : check.codes), ...cross[i]]);
    return { author: AUTHOR[m.author], text: readSafeText(m.text), stopped: LEAK_CODES.filter((code) => codes.has(code)) };
  });
  return {
    ok: true, messages: out, replaced: filtered.counts, omitted: filtered.omitted,
    stoppedCount: out.filter((m) => m.stopped.length > 0).length,
  };
}
