/**
 * Cercanía (Probar 17/12, caso 1): qué sucursal queda cerca de un barrio o de una dirección. PURO.
 *
 * El texto lo arma el código. Con un barrio o una localidad de la planilla van las sucursales de
 * ahí, con su dirección, sin tope. Con una calle y altura, la más cercana primero. Sin
 * coincidencia se le pide la calle y la altura: no pasa a una persona por eso.
 */
import { joinNames } from "./branch-list";
import { branchLabel } from "./hours-text";

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Lo que ofrece o pide el agente: con estos textos se reconoce lo que el cliente contesta después. */
export const NEAR_OFFER_TEXT = "Si me pasás una calle y altura, o una esquina, te digo cuál te queda más cerca.";
export const NEAR_ASK_TEXT = "Pasame una calle y altura, o una esquina, y te digo qué sucursal te queda más cerca.";
/** Sin servicio de mapas no se puede medir desde una calle: se pregunta el barrio. */
export const NEAR_ASK_AREA_TEXT = "¿En qué barrio o localidad estás? Así te digo qué sucursales tenés cerca.";
/** Otra sucursal a menos de esto de la dirección también se nombra, después de la más cercana. */
export const ALSO_NEAR_KM = 3;

const NEAR = /(?<![a-z])(?:cerca|serca|cercan[ao]s?|proxim[ao]s?|a mano)(?![a-z])/;
const BRANCH = /(?<![a-z])(?:sucursal(?:es)?|farmacias?|local(?:es)?)(?![a-z])/;
const WHICH = /(?<![a-z])(?:que|qe|cual(?:es)?|alguna|algun|donde)\s+(?:[a-z]+\s+){0,3}?(?:sucursal(?:es)?|farmacias?|local(?:es)?)\s+(?:[a-z]+\s+){0,3}?(?:(?:tengo|queda|quedan)(?![a-z])|(?:tienen|tenes|hay)\s+(?:mas\s+)?(?:cerca|en|por)(?![a-z]))/;
const HAVE = /(?<![a-z])(?:tienen|tenes|hay)\s+(?:alguna?\s+|una\s+)?(?:sucursal(?:es)?|farmacias?|local(?:es)?)\s+(?:[a-z]+\s+){0,3}?(?:en|por)\s/;
/** Otra consulta en el mismo mensaje: no es solo por la cercanía. */
const OTHER = /(?<![a-z])(?:horarios?|hora|abren|abre|cierran|cierra|abiert[ao]s?|turno|guardia|obras? social(?:es)?|prepaga|envios?|delivery|vacunas?|inyecc?ion(?:es)?|inyectables?|presion|precios?|descuentos?|promos?|promocion(?:es)?|recetas?|pedido|stock|pago|telefono|whatsapp)(?![a-z])/;

/** Cuenta algo que pasó en una sucursal, o pide algo de ella: nombra dónde fue, no pregunta cuál le queda cerca (revisión de Codex). */
const STORY = /(?<![a-z])(?:perdieron|perdi|atendieron|atendio|cobraron|dijeron|dieron|vendieron|entregaron|trataron|fui|estuve|compre|deje|retire|pase|mal|problema|reclamo|queja|documento|receta|pedido|ayer|anteayer|no tenian|no habia)(?![a-z])/;
/** Pregunta: tiene el signo, o una palabra de pregunta. */
const ASKS = /(?<![a-z])(?:que|qe|cual|cuales|alguna|algun|hay|tienen|tenes|donde|tengo|queda|quedan|cercana|cercanas|proxima|proximas)(?![a-z])/;

/** ¿Pregunta qué sucursal le queda cerca, y nada más? */
export function asksNearness(text: string): boolean {
  const said = fold(text);
  if (OTHER.test(said) || STORY.test(said)) return false;
  // "Sucursales cerca de Villa Tal", sin más, también es la pregunta.
  const asks = /[?¿]/.test(text) || ASKS.test(said) || said.split(" ").length <= 7;
  return (asks && NEAR.test(said) && (BRANCH.test(said) || /(?<![a-z])(?:queda|quedan|tengo)(?![a-z])/.test(said))) || WHICH.test(said) || HAVE.test(`${said} `);
}

/** Lo que contesta cuando se le pidió la calle habla de él, no de un lugar ("mi glucemia dio 240"): no sale al servicio de mapas (revisión de Codex). */
const NOT_A_STREET = /(?<![a-z])(?:mi|mis|me|tengo|tomo|tome|soy|dio|dieron|medi|mide|salio|peso|pesa|presion|glucemia|glucosa|fiebre|temperatura|dosis|mg|ml|anos|edad|dni|afiliado|receta)(?![a-z])/;
export const looksLikeStreet = (street: string): boolean => !NOT_A_STREET.test(fold(street));

/** Una letra de más, de menos o cambiada, en palabras largas. */
function alike(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 6 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/** El barrio o la localidad de la planilla que nombra ese texto, como está escrito en la planilla. El más largo gana. */
export function knownPlaceIn(text: string, known: readonly string[]): string | null {
  const said = fold(text).split(" ").filter(Boolean);
  let best: string | null = null;
  for (const place of known) {
    const words = fold(place).split(" ").filter(Boolean);
    if (words.length === 0) continue;
    const found = said.some((_, at) => at + words.length <= said.length && words.every((w, k) => alike(said[at + k], w)));
    if (found && (best === null || fold(place).length > fold(best).length)) best = place;
  }
  return best;
}

/**
 * El barrio o la localidad de la planilla que ese texto AFIRMA (segunda pasada, 22/12). Lo que está en una cláusula con una negación
 * («no es en Villa Ficticia», «ni en…», «nunca…») no es donde está: no cuenta. «No es en Recoleta, es en Villa Ficticia» afirma la segunda.
 */
export function affirmedPlaceIn(text: string, known: readonly string[]): string | null {
  const clauses = text.split(/[.,;:!?¿¡\n]+|\s+(?:pero|sino|aunque)\s+/i).filter((clause) => !/(?<![\p{L}])(?:no|ni|nunca|tampoco|jam[aá]s)(?![\p{L}])/iu.test(clause));
  return knownPlaceIn(clauses.join(" . "), known);
}

/** Lo que sigue a "cerca de", "estoy en", "por": donde puede estar una calle y altura. Sin signos de pregunta. */
export function placePartOf(text: string): string {
  const plain = text.replace(/[¿?¡!]/g, " ").replace(/\s+/g, " ").trim();
  const lead = /^.*?(?<![\p{L}])(?:cerca(?:n[ao]s?)?\s+(?:de|a)(?:\s+(?:la|el|mi))?|pr[oó]xim[ao]s?\s+a|estoy\s+en|vivo\s+en|soy\s+de)\s+/iu.exec(plain);
  return lead ? plain.slice(lead[0].length) : plain;
}

export interface NearBranch { name: string; address: string }
const item = (b: NearBranch) => `${branchLabel(b.name)} (${b.address.trim().replace(/[.\s]+$/, "")})`;

/** "Cerca de Villa Tal tenés TKL A (Calle 1) y TKL B (Calle 2)." `offer`: se puede medir desde una calle, y hay más de una. */
export function nearPlaceText(place: string, branches: readonly NearBranch[], offer: boolean): string {
  return `Cerca de ${place} tenés ${joinNames(branches.map(item))}.${offer && branches.length > 1 ? ` ${NEAR_OFFER_TEXT}` : ""}`;
}

/** Así empieza la respuesta que mide desde una dirección: la sucursal la eligió el servicio de mapas. */
export const NEAREST_START = "La sucursal más cercana a esa dirección es";
/** La más cercana primero; las que siguen, si también quedan cerca. */
export function nearestText(branches: readonly NearBranch[]): string {
  const [first, ...rest] = branches;
  return `${NEAREST_START} ${item(first)}.${rest.length > 0 ? ` También tenés cerca ${joinNames(rest.map(item))}.` : ""}`;
}
