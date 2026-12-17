/**
 * Reglas sobre lo que redactó el modelo, antes de la segunda lectura (plan 6.4, capas 3 y 4).
 *
 * Sin cita no se envía. Se rechaza un importe, una dosis, una indicación, una promesa de
 * entrega o de cobertura, un texto demasiado largo, una marca del filtro repetida por el
 * modelo, y cualquier cosa con forma de dato personal. Al final, el tono (tone-rules.ts): una
 * frase que no va, decir que es una persona, o más de una pregunta, de un emoji o de un signo
 * de exclamación.
 *
 * Son reglas gruesas: rechazan de más. Un rechazo deriva a una persona; no se reintenta.
 * Devuelven el código de la regla, nunca el texto.
 *
 * PURO.
 */
import { leakCodes } from "./final-check";
import type { DraftOutput } from "./model";
import { TONE_RULES, toneViolation } from "./tone-rules";

export const POST_RULES = [
  "EMPTY", "TOO_LONG", "NO_CITATION", "UNKNOWN_CITATION", "PLACEHOLDER", "PERSONAL_DATA_SHAPE", "AMOUNT", "DOSE", "INDICATION", "DELIVERY_PROMISE", "PAYMENT_CONFIRMATION",
  "COVERAGE_PROMISE", "INSURER_CLAIM", ...TONE_RULES,
] as const;
export type PostRule = (typeof POST_RULES)[number];

/** Largo máximo de una respuesta al cliente, en caracteres. Vale para los textos que arma el código. */
export const MAX_REPLY_CHARS = 600;
/** Largo máximo de lo que redacta el modelo. Definido por Dirección y Supervisión (11/12). */
export const MAX_DRAFT_CHARS = 300;

const L = "\\p{L}";
const word = (source: string) => new RegExp(`(?<![${L}])(?:${source})(?![${L}])`, "iu");

/** Decir que una obra social no se trabaja. Tampoco lo dice un texto que arma el código. */
export const INSURER_DENIAL = word("no (?:la |lo |las |los )?(?:trabajamos|aceptamos|atendemos)|no se trabaja|no tenemos convenio");

const PATTERNS: [PostRule, RegExp][] = [
  // Una marca del filtro ("[DNI]") copiada a la respuesta.
  ["PLACEHOLDER", /\[[\p{Lu} ]{3,}/u],
  ["AMOUNT", new RegExp(`\\$|\\p{Nd}\\s*%|(?<![${L}])(?:pesos|ars|usd|d[oó]lares)(?![${L}])`, "iu")],
  ["DOSE", new RegExp(
    `\\p{Nd}\\s*(?:mg|mcg|ml|ui|g|gr|gotas|comprimidos?|c[aá]psulas?|pastillas?)(?![${L}])|cada\\s+\\p{Nd}+\\s*(?:hs?|horas)(?![${L}])|veces\\s+(?:al|por)\\s+d[ií]a`, "iu")],
  // "Tomá", no "la toma de presión": solo las formas que le hablan al cliente.
  ["INDICATION", word("tomá|tomate|tomalo|tomala|tome|pod[eé]s tomar|ten[eé]s que tomar|te recomiendo|recomendamos|te sugiero|deber[ií]as|aplicá|aplicate|ingerí|ingerir|ingiera|colocate|usalo|usala|es bueno para|sirve para|indicado para")],
  ["DELIVERY_PROMISE", word(
    "(?:te|se) (?:lo|la|los|las) (?:llevamos|enviamos|mandamos|entregamos)|llega (?:hoy|ma[nñ]ana|en)|en \\p{Nd}+ (?:minutos|horas|d[ií]as)|entrega (?:inmediata|en el d[ií]a|garantizada)")],
  // Un pago lo confirma el operador (12/12). El agente nunca dice que un pago llegó, se acreditó o quedó registrado.
  ["PAYMENT_CONFIRMATION", word(
    "pago (?:est[aá] |fue |qued[oó] |ya est[aá] |ya fue )?(?:acreditado|recibido|confirmado|aprobado|registrado)|(?:recibimos|registramos|acreditamos|confirmamos|ya tenemos|nos lleg[oó]) (?:tu|el|su) (?:pago|transferencia)"
    + "|se acredit[oó]|(?:qued[oó]|est[aá]) (?:registrad[oa]|acreditad[oa]|confirmad[oa]) (?:el|tu|la) (?:pago|transferencia)|transferencia (?:est[aá] |fue |qued[oó] )?(?:acreditada|recibida|confirmada)")],
  ["COVERAGE_PROMISE", word("(?:te|lo|la|se) cubren?|cubre el|cobertura del|descuento del|cubiert[oa]s?|sin cargo|gratis")],
  // Lo que se dice de una obra social lo arma el código. El modelo no la nombra, ni para decir que no se trabaja.
  ["INSURER_CLAIM", word("obras? social(?:es)?|prepagas?|mutual(?:es)?|no (?:la |lo |las |los )?(?:trabajamos|aceptamos|atendemos)|no se trabaja|no tenemos convenio")],
];

/**
 * Las reglas sobre lo que el texto afirma, sin la de nombrar una obra social: en el modo redactado
 * (facts.ts) la puede nombrar, con el dato que le pasó el código. La negativa la mira quien llama.
 */
export const textRule = (text: string): PostRule | null => PATTERNS.find(([rule, rx]) => rule !== "INSURER_CLAIM" && rx.test(text))?.[0] ?? null;

/** La primera regla que no cumple, o `null`. `sentKeys`: las claves de las entradas que se le mandaron al modelo. */
export function checkDraft(draft: DraftOutput, sentKeys: readonly string[]): PostRule | null {
  if (typeof draft.text !== "string" || draft.text.trim() === "") return "EMPTY";
  // Caracteres, no unidades: un emoji cuenta uno.
  if ([...draft.text].length > MAX_DRAFT_CHARS) return "TOO_LONG";
  if (!Array.isArray(draft.citations) || draft.citations.length === 0) return "NO_CITATION";
  if (draft.citations.some((key) => typeof key !== "string" || !sentKeys.includes(key))) return "UNKNOWN_CITATION";
  for (const [rule, rx] of PATTERNS.slice(0, 1)) if (rx.test(draft.text)) return rule;
  if (leakCodes(draft.text).length > 0) return "PERSONAL_DATA_SHAPE";
  for (const [rule, rx] of PATTERNS.slice(1)) if (rx.test(draft.text)) return rule;
  // El tono va último: primero lo que el texto afirma, después cómo lo dice.
  return toneViolation(draft.text);
}
