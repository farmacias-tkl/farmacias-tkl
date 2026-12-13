/**
 * Prueba de fuga: textos y piezas de la pantalla de revisión.
 *
 * PURO. Nada de acá lee la base ni escribe en un registro.
 */
import type { LeakCode } from "../core/final-check";
import { PLACEHOLDER_KINDS, PLACEHOLDER_LABELS, type PlaceholderKind } from "../core/pii-filter";
import type { LeakTestAuthor } from "./evaluate";
import type { ItemState, RunVerdict } from "./review";
import { STRATUM_LABELS, requiredSample, samplePlan, type SampleSize } from "./sample";

export const AUTHOR_LABELS: Readonly<Record<LeakTestAuthor, string>> = { cliente: "Cliente", menu: "Menú", operador: "Operador", agente: "Agente" };

/** Qué le vio el control final a un mensaje. */
export const STOP_LABELS: Readonly<Record<LeakCode, string>> = {
  DIGITS: "cinco dígitos seguidos o más",
  AT_SIGN: "una arroba",
  LABELED_NUMBER: "una palabra de dato seguida de un número",
};

export const RUN_VERDICT_TEXT: Readonly<Record<RunVerdict, string>> = {
  open: "En revisión",
  discarded: "Descartada",
  inconclusive: "Inconclusa: venció sin terminar la revisión. No vale como prueba",
  stale: "No vale: el filtro, el control o la lista de obras sociales cambiaron después de esta corrida",
  incomplete: "No vale: la muestra no es la que pide la regla",
  failed: "No pasa: quedó un dato en un mensaje que el control final deja pasar",
  passed: "Pasa: ningún dato en los mensajes que el control final deja pasar",
};

/** Con qué muestra se armó una corrida: cuántas conversaciones tiene (y cuántas pedía, si son menos) y de qué grupo. */
export function sampleText(sampleRequested: number, sampleSize: number): string {
  const required = requiredSample(sampleRequested);
  const only = samplePlan(required as SampleSize).only;
  const count = sampleSize === required ? `${required} conversaciones` : `${sampleSize} de ${required} conversaciones`;
  // La de 200 busca cinco grupos, pero lo que le falta a uno se completa al azar: no se afirma que estén los cinco.
  return only === null ? `${count}, muestra general` : `${count}, todas del grupo «${STRATUM_LABELS[only]}»`;
}

const escape = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
/** Las marcas que escribe el filtro, exactas. */
const MARK = new RegExp(
  `\\[(?:${Object.values(PLACEHOLDER_LABELS).map(escape).join("|")}|${escape(PLACEHOLDER_LABELS.RECETA_DIGITAL)}: [a-z0-9.-]{1,80})\\]`, "gu");

/** Cuántos tramos del texto tienen la forma de una marca del filtro. */
export function countMarks(text: string): number {
  return [...text.matchAll(MARK)].length;
}

/**
 * ¿Se pueden resaltar las marcas de esta conversación como "esto lo reemplazó el filtro"?
 * Un cliente puede haber escrito algo con la forma de una marca. Si en el texto hay más marcas
 * que reemplazos contó el filtro, alguna no es del filtro: no se resalta ninguna.
 */
export function marksAreTheFilters(texts: readonly string[], counts: unknown): boolean {
  const replaced = typeof counts === "object" && counts !== null ? (counts as { replaced?: unknown }).replaced : null;
  if (typeof replaced !== "object" || replaced === null) return false;
  let total = 0;
  for (const kind of PLACEHOLDER_KINDS) {
    const n = (replaced as Record<string, unknown>)[kind];
    if (typeof n === "number" && Number.isInteger(n) && n > 0) total += n;
  }
  return texts.reduce((n, text) => n + countMarks(text), 0) <= total;
}

/** El texto partido en tramos, para resaltar las marcas del filtro. Juntando los tramos sale el mismo texto. */
export function splitMarks(text: string): { text: string; mark: boolean }[] {
  const parts: { text: string; mark: boolean }[] = [];
  let at = 0;
  for (const m of text.matchAll(MARK)) {
    if (m.index > at) parts.push({ text: text.slice(at, m.index), mark: false });
    parts.push({ text: m[0], mark: true });
    at = m.index + m[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), mark: false });
  return parts;
}

/** Cuántos datos reemplazó el filtro en una conversación, por tipo. Solo cantidades de tipos conocidos. */
export function replacedSummary(counts: unknown): string {
  const replaced = typeof counts === "object" && counts !== null ? (counts as { replaced?: unknown }).replaced : null;
  if (typeof replaced !== "object" || replaced === null) return "";
  return PLACEHOLDER_KINDS
    .map((kind: PlaceholderKind) => [kind, (replaced as Record<string, unknown>)[kind]] as const)
    .filter((pair): pair is readonly [PlaceholderKind, number] => typeof pair[1] === "number" && Number.isInteger(pair[1]) && pair[1] > 0)
    .map(([kind, n]) => `${PLACEHOLDER_LABELS[kind]}: ${n}`)
    .join(" · ");
}

export function itemStateLabel(state: ItemState): string {
  if (state.unreadable) return "La revisión guardada no se puede leer: cuenta como dato";
  if (state.review === null) return "Sin revisar";
  if (state.review === "CLEAN") return "Limpia";
  if (state.confirmation === null) return "Quedó un dato: falta la segunda persona";
  if (state.confirmation === "REJECTED") return "Marcada, y la segunda persona dijo que no había un dato";
  return "Quedó un dato: confirmado";
}

/** La posición de una conversación dentro de la corrida, como viene en la dirección. */
export function parsePosition(value: string): number | null {
  return /^[1-9]\d{0,5}$/.test(value) ? Number(value) : null;
}
