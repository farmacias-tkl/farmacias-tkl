/**
 * Control final: lo último que se mira antes de llamar al modelo.
 *
 * El filtro (pii-filter.ts) trabaja por patrones y tres revisiones seguidas le encontraron
 * fugas. Este control no intenta adivinar qué es cada cosa ni corregir nada. Mira el texto YA
 * filtrado y, si queda algo con forma de dato, no se llama al modelo: el agente calla y la
 * conversación se marca para una persona.
 *
 * Tres formas, a propósito pocas y gruesas:
 *   DIGITS          cinco dígitos seguidos o más;
 *   AT_SIGN         una arroba;
 *   LABELED_NUMBER  "DNI", "afiliado", "credencial", "calle", "piso" o "depto" y, enseguida,
 *                   algo con un dígito.
 *
 * Frena de más y está bien que así sea: una concentración de cinco cifras ("100000 UI"), que
 * el filtro conserva, acá se frena. No ve lo que no tiene forma: un nombre, una credencial
 * sin número, una dirección sin "calle". Eso lo cubre la revisión con conversaciones reales.
 *
 * El resultado lleva códigos de una lista cerrada, nunca el texto ni dónde estaba.
 *
 * PURO.
 */
import { PLACEHOLDER_LABELS, readSafeText, type SafeText } from "./pii-filter";

export const LEAK_CODES = ["DIGITS", "AT_SIGN", "LABELED_NUMBER"] as const;
export type LeakCode = (typeof LEAK_CODES)[number];

export type FinalCheckResult = { ok: true } | { ok: false; codes: LeakCode[] };

const escape = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

/**
 * Las marcas que escribe el filtro, exactas. Se cambian por una palabra sin dígitos antes de
 * mirar: "[DNI]" no es un DNI, y "afiliado [AFILIADO] 500 mg" no es un afiliado seguido de un
 * número. Una marca escrita a mano con otra cosa adentro no coincide y se mira como texto.
 */
const PLACEHOLDER = new RegExp(
  `\\[(?:${Object.values(PLACEHOLDER_LABELS).map(escape).join("|")}|${escape(PLACEHOLDER_LABELS.RECETA_DIGITAL)}: [a-z0-9.-]{1,80})\\]`, "gu");
const STAND_IN = " marca ";

const DIGITS = /\p{Nd}{5,}/u;
/** La arroba común y sus variantes de ancho completo y pequeña. */
const AT_SIGN = /[@＠﹫]/u;
const LABELED_NUMBER = new RegExp(
  "(?<![\\p{L}\\p{Nd}])(?:d\\.?n\\.?i|afiliad[oa]|credencial|calle|piso|depto|dpto|departamento)(?![\\p{L}\\p{Nd}])" +
  // Hasta un "es", un "nro" o un "n°" en el medio, y después una sola palabra que lleve un dígito.
  "[^\\p{L}\\p{Nd}]{0,5}(?:(?:es|nro|n[uú]mero|n)[^\\p{L}\\p{Nd}]{0,5})?[\\p{L}\\p{Nd}/-]{0,20}?\\p{Nd}", "iu");

/** Qué formas de dato tiene un texto. Para las pruebas y para el control; no devuelve el texto. */
export function leakCodes(text: string): LeakCode[] {
  const plain = text.normalize("NFKC").replace(PLACEHOLDER, STAND_IN);
  const found: LeakCode[] = [];
  if (DIGITS.test(plain)) found.push("DIGITS");
  if (AT_SIGN.test(text) || AT_SIGN.test(plain)) found.push("AT_SIGN");
  if (LABELED_NUMBER.test(plain)) found.push("LABELED_NUMBER");
  return found;
}

/**
 * Todos los textos que irían en un pedido al modelo. Si uno solo tiene forma de dato, el
 * pedido entero no sale. Tira si alguno no salió del filtro.
 */
export function finalCheck(texts: readonly SafeText[]): FinalCheckResult {
  const found = new Set<LeakCode>();
  for (const t of texts) for (const code of leakCodes(readSafeText(t))) found.add(code);
  return found.size === 0 ? { ok: true } : { ok: false, codes: LEAK_CODES.filter((c) => found.has(c)) };
}
