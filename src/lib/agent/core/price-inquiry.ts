/**
 * Una consulta de precio (Probar 17/12, caso 4): no es un pedido ni el costo de un envío. PURO.
 *
 * Sin el producto, se le pregunta cuál, una vez. Con el producto, pasa a una persona con un texto
 * que lo dice. El producto se repite solo si es un nombre corto, sin nada que el filtro haya tapado.
 */
import { answersLaterText, outOfHoursText } from "./call-center-hours";
import type { AnswerWhen } from "./redacted-closing";

/** Sin el producto, se le pregunta cuál, una vez. */
export const PRICE_ASK_TEXT = "¿De qué producto querés saber el precio?";

const L = "\\p{L}";
const PRICE = new RegExp(
  `(?<![${L}])(?:precios?|presupuestos?|cotizaci[oó]n|(?:a\\s+)?cu[aá]nto\\s+(?:me\\s+|nos\\s+)?(?:sale|salen|saldr[ií]a|cuesta|cuestan|costar[ií]a|vale|valen|est[aá]|est[aá]n|es|ser[ií]a)|qu[eé]\\s+(?:sale|salen|vale|valen|cuesta|cuestan))(?![${L}])`, "giu");
/** Con una de estas, el precio puede ser el del envío: sigue el camino de los envíos. */
const SHIPPING = new RegExp(`(?<![${L}])(?:env[ií]os?|env[ií]an?|delivery|cadete|moto|reparto|domicilio|mandan|mandar|llevan|llevar)(?![${L}])`, "iu");
/** Otra cosa en la misma consulta: no es solo el precio. */
const OTHER = new RegExp(`(?<![${L}])(?:horarios?|abren|cierran|abierto|obras?\\s+social(?:es)?|prepaga|receta|stock|hay|tienen|ten[eé]s|descuentos?|promos?|promoci[oó]n(?:es)?|sucursal(?:es)?|turnos?|pedido|pago|pagu[eé]|reclamo|factura)(?![${L}])`, "iu");
/** "Al precio publicado", "a ese precio": nombra el precio, no lo pregunta. Es un pedido o una reserva (revisión de Codex). */
const AT_PRICE = new RegExp(`(?<![${L}])(?:al|a\\s+ese|a\\s+este|a\\s+el|mismo)\\s+(?:mismo\\s+)?precio(?![${L}])`, "iu");
/** Un reclamo por lo que le cobraron no es una consulta de precio (revisión de Codex). */
const CLAIM = new RegExp(`(?<![${L}])(?:cobraron|cobrad[oa]s?|cobraste|revisen|revisar|devuelv[ae]n?|devoluci[oó]n|diferencia|equivocad[oa]s?|equivocaron|error|estaba\\s+mal|est[aá]\\s+mal|reclamo|reclamar|queja)(?![${L}])`, "iu");
/** Con una de estas, lo que escribió habla de una persona: no es el nombre de un producto y no se repite (revisión de Codex). */
const PERSONAL = new Set("mi mis me se soy somos llamo llama llaman nombre apellido hija hijo hijos mama papa madre padre esposa esposo marido mujer señora senora señor senor abuela abuelo vivo vive tengo tiene años anos edad dni documento telefono celular afiliado".split(" "));
const FILLER = new Set(("hola buenas buenos buen dia dias tarde tardes noche noches como estas estan todo bien que tal queria quisiera quiero necesito necesitaria consultar consultarte consultarles preguntar preguntarte saber averiguar "
  + "si el la los las lo un una unos unas de del al a me te les nos pasas pasa pasame pasan pasarme podes podrias podrian decir decirme decime dirias tiene solo solamente nomas nada mas por favor porfa gracias muchas disculpa disculpen perdon "
  + "consulta pregunta producto productos y o es son para ok dale ah bueno genial eso ese esa esto este").split(" "));
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const WORD = /^[\p{L}\p{Nd}][\p{L}\p{Nd}.,\-/%+]*$/u;
const MAX_WORDS = 6;

/** El nombre del producto como se le repite: la primera letra en mayúscula. `null` si no es un nombre corto y limpio. */
export function productSaid(written: string): string | null {
  const words = written.trim().split(/\s+/).map((w) => w.replace(/^[¿¡"'(]+|[?!"').,;:]+$/g, "")).filter(Boolean);
  if (words.length === 0 || words.length > MAX_WORDS || words.some((w) => !WORD.test(w)) || /\d{5,}/.test(written) || /[[\]]/.test(written)) return null;
  if (words.some((w) => PERSONAL.has(fold(w)) || PERSONAL.has(fold(w).normalize("NFC")))) return null;
  const name = words.join(" ");
  return name.length > 50 ? null : `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

export interface PriceTurn {
  /** No nombra ningún producto: "necesito un precio". */
  bare: boolean;
  /** El producto, si se puede repetir. */
  product: string | null;
}

/**
 * ¿Lo que escribió es una consulta de precio, y nada más? `safe`: lo mismo, como lo deja el filtro.
 * `answering`: el agente le acaba de preguntar de qué producto, y esto es la respuesta.
 */
export function readPriceTurn(raw: string, safe: string, answering: boolean): PriceTurn | null {
  const says = new RegExp(PRICE.source, "iu").test(raw);
  if ((!says && !answering) || SHIPPING.test(raw) || OTHER.test(raw) || AT_PRICE.test(raw) || CLAIM.test(raw)) return null;
  // La respuesta a "¿de qué producto?" es el producto: otra pregunta no lo es.
  if (!says && (/[?¿]/.test(raw) || raw.trim().split(/\s+/).length > MAX_WORDS + 4)) return null;
  const words = (text: string) => text.split(/\s+/).map((w) => w.replace(/^[¿¡"'(]+|[?!"').,;:]+$/g, "")).filter((w) => w !== "" && !FILLER.has(fold(w)));
  // El producto va de un solo lado de "cuánto sale": con algo más del otro lado, no se sabe cuál es y no se repite nada.
  const sides = raw.split(PRICE).map(words).filter((side) => side.length > 0);
  if (sides.length === 0) return { bare: true, product: null };
  // Lo que el filtro tapó (un documento, un teléfono, una dirección) no se repite.
  const clean = !/\[[^\]]+\]/.test(safe);
  return { bare: false, product: clean && sides.length === 1 ? productSaid(sides[0].join(" ")) : null };
}

/**
 * "Un compañero te confirma el precio de X en breve." Fuera de horario va el aviso completo, una vez; con el aviso ya dicho
 * (`noticeSaid`), cuándo se le responde: "Te respondemos mañana desde las 9."
 */
export function priceToPersonText(product: string | null, when: AnswerWhen, noticeSaid: boolean): string {
  const end = when.kind === "open" ? " en breve." : when.kind === "closed" ? `. ${noticeSaid ? answersLaterText(when.resumes) : outOfHoursText(when.resumes)}` : ".";
  return `Un compañero te confirma el precio${product === null ? "" : ` de ${product}`}${end}`;
}
