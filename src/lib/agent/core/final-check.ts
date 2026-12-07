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
 *   LABELED_NUMBER  "DNI", "afiliado", "credencial", "calle", "piso" o "depto" y, enseguida en
 *                   la misma frase, algo con un dígito.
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

export const LEAK_CODES = Object.freeze(["DIGITS", "AT_SIGN", "LABELED_NUMBER"] as const);
export type LeakCode = (typeof LEAK_CODES)[number];

export type FinalCheckResult = { ok: true } | { ok: false; codes: LeakCode[] };

const escape = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

/**
 * Las marcas que escribe el filtro, exactas. Se cambian por una palabra sin dígitos antes de
 * buscar un número rotulado: "[DNI]" no es un DNI. La marca no corta la búsqueda: en
 * "credencial es [AFILIADO] 4382" el número sigue siendo de la credencial. Los dígitos y la
 * arroba se buscan ANTES de cambiar nada, así una marca escrita a mano no esconde un dato.
 */
const PLACEHOLDER = new RegExp(
  `\\[(?:${Object.values(PLACEHOLDER_LABELS).map(escape).join("|")}|${escape(PLACEHOLDER_LABELS.RECETA_DIGITAL)}: [a-z0-9.-]{1,80})\\]`, "gu");
const STAND_IN = " marca ";

const DIGITS = /\p{Nd}{5,}/u;
/** Lo que no se ve y puede partir un número: caracteres de formato (ancho cero), marcas y selectores. */
const INVISIBLE = /[\p{Cf}\p{M}]/gu;
/** La arroba común y sus variantes de ancho completo y pequeña. */
const AT_SIGN = /[@＠﹫]/u;
/** Lo que separa dos palabras sin terminar la frase. Solo una pregunta o una exclamación cortan: un renglón nuevo no. */
const GAP = "[^\\p{L}\\p{Nd}?!]{0,40}";
const LABELED_NUMBER = new RegExp(
  // La palabra puede ir pegada al número ("DNI42").
  "(?<![\\p{L}\\p{Nd}])(?:d\\.?n\\.?i|afiliad[oa]|credencial|calle|piso|depto|dpto|departamento)(?![\\p{L}])" +
  // En el medio, hasta seis palabras de relleno ("es", "el", "número", "siguiente", "n.º", una marca del filtro)...
  `(?:${GAP}(?:es|la|el|mi|nro|n[uú]m|n[uú]mero|no?|o|siguiente|marca)(?![\\p{L}\\p{Nd}])){0,6}` +
  // ...y después una sola palabra que lleve un dígito, con cualquier guion o punto.
  `${GAP}[\\p{L}\\p{Nd}\\p{Pd}/.]{0,20}?\\p{Nd}`, "iu");

/** Qué formas de dato tiene un texto. Para las pruebas y para el control; no devuelve el texto. */
export function leakCodes(text: string): LeakCode[] {
  // NFKC lleva a su forma común los dígitos y las letras de ancho completo, en círculo, etcétera.
  const visible = text.normalize("NFKC").replace(INVISIBLE, "");
  const found: LeakCode[] = [];
  if (DIGITS.test(visible)) found.push("DIGITS");
  if (AT_SIGN.test(text) || AT_SIGN.test(visible)) found.push("AT_SIGN");
  // El número rotulado se busca de tres maneras, y alcanza con una: con las marcas del filtro
  // cambiadas por una palabra; con el texto tal cual, por si la marca la escribió una persona
  // ("[DNI] 42"); y con un espacio donde había un carácter que no se ve, por si separaba la
  // palabra de la anterior.
  const spaced = text.normalize("NFKC").replace(INVISIBLE, " ");
  if ([visible.replace(PLACEHOLDER, STAND_IN), visible, spaced.replace(PLACEHOLDER, STAND_IN), spaced].some((t) => LABELED_NUMBER.test(t))) {
    found.push("LABELED_NUMBER");
  }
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
