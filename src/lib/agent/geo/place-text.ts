/**
 * Qué parte de un mensaje del cliente nombra un lugar (15/12). PURO.
 *
 * Es lo único que sale hacia el servicio de mapas: la calle y la altura, una esquina, un barrio
 * o un punto de referencia. El nombre, el teléfono, el documento, el número de afiliado, el
 * piso y el departamento no salen. Si no se puede separar el lugar de lo demás, no sale nada.
 *
 * No usa el detector de direcciones del filtro de datos personales: es otro módulo, y el
 * filtro (y la huella de la prueba de fuga) no cambian con este.
 */

export interface PlaceText {
  text: string;
  /** `address`: calle y altura, o una esquina. `area`: un barrio, una localidad o un punto de referencia. */
  kind: "address" | "area";
}

/** Más largo que esto, el mensaje dice más que un lugar. */
export const PLACE_MESSAGE_MAX_CHARS = 200;
/** Lo que sale, como mucho. */
export const PLACE_MAX_CHARS = 80;

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** Un tramo que habla de la persona y no del lugar. */
const PERSONAL = /(?<![a-z])(?:me llamo|mi nombre|a nombre de|nombre|apellido|tel|telefono|cel|celular|whatsapp|wsp|dni|documento|cuit|cuil|afiliad[oa]|credencial|carnet|socio|mail|email|correo|timbre|piso|depto|dpto|dto|departamento)(?![a-z])/;
const STARTS_PERSONAL = /^(?:soy(?! de )|habla|te escribe)(?![a-z])/;
/** Lo que viene antes del lugar y no es parte de él. Se saca del principio, las veces que haga falta. */
const LEAD = /^(?:hola|buenas(?: tardes| noches)?|buen dia|buenos dias|si|dale|ok|bueno|yo|vivo|estoy|trabajo|ando|paro|queda|quedo|me queda|mi direccion es|la direccion es|direccion|domicilio|mi casa es|es|seria|mandalo|mandamelo|mandarlo|envialo|enviamelo|envio|a domicilio|soy de|cerca|frente|a la vuelta|la esquina|esquina|la zona|zona|el barrio|barrio(?= de )|en|a|al|de|del|por|la|el|los|las)(?:\s+|$)/;
/** Con una de estas palabras, lo que queda no es el nombre de un lugar. */
const NOT_A_PLACE = new Set(("me te se le lo nos mi tu su un una que como cuando cuanto donde porque para con sin pero si no ni ya hoy manana ahora nada todo algo mucho poco bien mal igual gracias dale ok listo bueno claro perfecto "
  + "quiero necesito puedo tengo tiene tienen hay cobraron pague pago doble duele urgente reclamo problema pedido receta envio turno vacuna vacunas inyeccion inyecciones presion cualquiera se ahi aca esa ese eso esta este").split(" "));

const STREET_NUMBER = /^((?:[\p{L}\d.°º]+\s+){0,5}?[\p{L}.]{3,}(?:\s+[\p{L}.]+){0,4})\s+(?:n(?:ro|°|º)?\.?\s*)?(\d{1,5})(?!\d)/u;
const CORNER = /^([\p{L}.]+(?:\s+[\p{L}\d.]+){0,3})\s+(?:y|esquina|esq\.?)\s+([\p{L}.]+(?:\s+[\p{L}\d.]+){0,3})$/u;
const WORDS_ONLY = /^[\p{L}.]+(?:\s+[\p{L}.]+){0,3}$/u;

/** El tramo sin lo que lo introduce ("vivo en", "mandalo a"). Dice además si traía una de esas entradas. */
function withoutLead(segment: string): { rest: string; led: boolean } {
  let rest = segment.trim().replace(/^[\s,.:;!¡-]+/, "");
  let led = false;
  for (let i = 0; i < 8; i++) {
    const m = LEAD.exec(fold(rest));
    if (!m || m[0].length >= rest.length + 1) break;
    const cut = rest.slice(m[0].length).replace(/^[\s,.:;!¡-]+/, "");
    if (cut === "") break;
    rest = cut;
    led = true;
  }
  return { rest, led };
}
const wordsOf = (text: string) => fold(text).split(/[^a-z0-9]+/).filter((w) => w !== "");
const isName = (text: string) => WORDS_ONLY.test(text) && wordsOf(text).every((w) => w.length >= 2 && !NOT_A_PLACE.has(w)) && wordsOf(text).some((w) => w.length >= 4);
const digitsOf = (text: string) => text.replace(/[\s.\-/()]/g, "");

/** El lugar que nombra ese mensaje, listo para geolocalizar. `null`: no hay un lugar que se pueda separar de lo demás. */
export function placeText(message: string): PlaceText | null {
  if (typeof message !== "string") return null;
  const whole = message.trim();
  if (whole === "" || whole.length > PLACE_MESSAGE_MAX_CHARS || /[?¿]/.test(whole)) return null;
  const segments = whole.split(/[\n;,]+/).map((s) => s.trim()).filter((s) => s !== "");
  /** Habla de la persona, o trae un número largo o un correo: ese tramo no sale. */
  const personal = (s: string) => s.includes("@") || STARTS_PERSONAL.test(fold(s)) || /\d{6,}/.test(digitsOf(s));
  let found: PlaceText | null = null;
  for (let i = 0; i < segments.length && found === null; i++) {
    const segment = segments[i];
    const { rest, led } = withoutLead(segment);
    const street = STREET_NUMBER.exec(rest);
    // Calle y altura: lo que sigue a la altura (piso, departamento, un teléfono) se corta.
    if (street && !PERSONAL.test(fold(street[1])) && !STARTS_PERSONAL.test(fold(segment)) && isStreet(street[1])) {
      let text = `${street[1].trim()} ${street[2]}`;
      // La localidad, si viene enseguida, separada por una coma.
      const next = segments[i + 1];
      if (next !== undefined && !personal(next) && !PERSONAL.test(fold(next)) && isName(next)) text = `${text}, ${next}`;
      found = { text, kind: "address" };
      break;
    }
    if (personal(segment) || PERSONAL.test(fold(segment))) continue;
    const corner = CORNER.exec(rest);
    if (corner && isName(corner[1]) && isName(corner[2])) { found = { text: `${corner[1].trim()} y ${corner[2].trim()}`, kind: "address" }; break; }
    // Un barrio o una referencia: dice dónde ("vivo en…"), o es lo único que trae el mensaje.
    if (isName(rest) && (led || segments.length === 1)) found = { text: rest.trim(), kind: "area" };
  }
  if (found === null) return null;
  const text = found.text.replace(/\s+/g, " ").trim();
  // Lo que sale nunca lleva un número largo ni un correo.
  if (text.length > PLACE_MAX_CHARS || text.includes("@") || /\d{6,}/.test(digitsOf(text))) return null;
  return { text, kind: found.kind };
}

function isStreet(name: string): boolean {
  const words = wordsOf(name);
  return words.length > 0 && words.some((w) => /^[a-z]{3,}$/.test(w)) && !words.some((w) => NOT_A_PLACE.has(w) && w.length > 2);
}
