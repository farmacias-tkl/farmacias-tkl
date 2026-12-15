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
const PERSONAL = /(?<![a-z])(?:me llamo|mi nombre|a nombre de|nombre|apellido|tel|telefono|cel|celular|whatsapp|wsp|dni|documento|cuit|cuil|afiliad[oa]|credencial|carnet|socio|mail|email|correo|timbre|piso|depto|dpto|dto|departamento|planta baja|pb|torre|oficina)(?![a-z])/;
const STARTS_PERSONAL = /^(?:soy(?! de )|habla|te escribe)(?![a-z])/;
/** Un tipo de lugar: con una de estas palabras, lo que se nombra es una referencia y no una persona. */
const PLACE_WORDS = "hospital|clinica|sanatorio|plaza|plazoleta|estacion|barrio|villa|parque|shopping|terminal|universidad|facultad|club|cancha|estadio|puente|rotonda|cementerio|municipalidad|iglesia|parroquia|escuela|colegio|mercado|supermercado|centro|aeropuerto|puerto|obelisco|peaje";
const HAS_PLACE_WORD = new RegExp(`(?<![a-z])(?:${PLACE_WORDS})(?![a-z])`);
/**
 * Lo que viene antes del lugar y no es parte de él. Se saca del principio, las veces que haga
 * falta. Un artículo se saca solo delante de un tipo de lugar ("la plaza…"): en "La Loma" es parte del nombre.
 */
const LEAD = new RegExp(`^(?:hola|buenas(?: tardes| noches)?|buen dia|buenos dias|si|dale|ok|bueno|yo|vivo|estoy|trabajo|ando|paro|queda|quedo|me queda|mi direccion es|la direccion es|direccion|domicilio|mi casa es|es|seria|mandalo|mandamelo|mandarlo|envialo|enviamelo|envio|a domicilio|soy de|cerca|frente|a la vuelta|la esquina|esquina|la zona|zona|el barrio|barrio(?= de )|en|a|al|de|del|por|(?:la|el|los|las)(?= (?:${PLACE_WORDS})(?![a-z])))(?:\\s+|$)`);
/** De esas entradas, las que dicen que lo que sigue es un lugar ("vivo en", "cerca de", "por"). Un saludo o un "sí" no lo dicen. */
const WHERE = /^(?:vivo|estoy|trabajo|ando|paro|queda|quedo|me queda|mi direccion es|la direccion es|direccion|domicilio|mi casa es|soy de|cerca|frente|a la vuelta|la esquina|esquina|la zona|zona|el barrio|barrio|en|por)$/;
/** Con una de estas palabras, lo que queda no es el nombre de un lugar. */
const NOT_A_PLACE = new Set(("me te se le lo nos mi tu su un una que como cuando cuanto donde porque para con sin pero si no ni ya hoy manana ahora nada todo algo mucho poco bien mal igual gracias dale ok listo bueno claro perfecto "
  + "quiero necesito puedo tengo tiene tienen hay cobraron pague pago doble duele urgente reclamo problema pedido receta envio turno vacuna vacunas inyeccion inyecciones presion cualquiera se ahi aca esa ese eso esta este").split(" "));
/** Una dosis o una cantidad: "600 mg" es de un producto, no la altura de una calle. */
const UNITS = "mg|mcg|ml|cc|g|gr|grs|kg|ui|u|x|comp|comprimidos?|capsulas?|caps|unidades|sobres|ampollas|gotas";
const UNIT_AFTER = new RegExp(`^\\s*(?:%|(?:${UNITS})(?![a-z]))`);
const UNIT_WORD = new RegExp(`^(?:${UNITS})$`);

const STREET_NUMBER = /^((?:[\p{L}\d.°º]+\s+){0,5}?[\p{L}.]{3,}(?:\s+[\p{L}.]+){0,4})\s+(?:n(?:ro|°|º)?\.?\s*)?(\d{1,5})(?!\d)/u;
const CORNER = /^(.+?)\s+(?:y|esquina|esq\.?)\s+(.+)$/u;
const WORDS_ONLY = /^[\p{L}.]+(?:\s+[\p{L}.]+){0,3}$/u;

/** El tramo sin lo que lo introduce ("vivo en", "mandalo a"). Dice además si alguna de esas entradas habla de un lugar. */
function withoutLead(segment: string): { rest: string; where: boolean } {
  let rest = segment.trim().replace(/^[\s,.:;!¡-]+/, "");
  let where = false;
  for (let i = 0; i < 8; i++) {
    const m = LEAD.exec(fold(rest));
    if (!m || m[0].length >= rest.length + 1) break;
    const cut = rest.slice(m[0].length).replace(/^[\s,.:;!¡-]+/, "");
    if (cut === "") break;
    rest = cut;
    where = where || WHERE.test(m[0].trim());
  }
  return { rest, where };
}
const wordsOf = (text: string) => fold(text).split(/[^a-z0-9]+/).filter((w) => w !== "");
const isName = (text: string) => WORDS_ONLY.test(text) && wordsOf(text).every((w) => w.length >= 2 && !NOT_A_PLACE.has(w)) && wordsOf(text).some((w) => w.length >= 4);
const digitsOf = (text: string) => text.replace(/[\s.\-/()]/g, "");
const keyOf = (text: string) => wordsOf(text).join(" ");
/** Un lado de una esquina: el nombre de una calle, o una calle con número ("Calle 12", "9 de Julio", "60"). Una altura (tres cifras o más) no. */
function cornerSide(text: string): { ok: boolean; named: boolean } {
  const tokens = text.trim().split(/\s+/);
  const ok = tokens.length >= 1 && tokens.length <= 4 && tokens.every((t) => /^\d{1,2}$/.test(t) || (/^[\p{L}.]+$/u.test(t) && !(NOT_A_PLACE.has(fold(t)) && fold(t).length > 2)));
  return { ok, named: tokens.some((t) => /^[\p{L}.]{4,}$/u.test(t)) };
}

/**
 * El lugar que nombra ese mensaje, listo para geolocalizar. `null`: no hay un lugar que se pueda
 * separar de lo demás. `known`: las localidades y los barrios de la planilla; con ellos se
 * reconoce una localidad después de la dirección, o un barrio escrito solo.
 */
export function placeText(message: string, known: readonly string[] = []): PlaceText | null {
  if (typeof message !== "string") return null;
  const whole = message.trim();
  if (whole === "" || whole.length > PLACE_MESSAGE_MAX_CHARS || /[?¿]/.test(whole)) return null;
  const knownKeys = new Set(known.map(keyOf).filter((k) => k !== ""));
  const segments = whole.split(/[\n;,]+/).map((s) => s.trim()).filter((s) => s !== "");
  /** Habla de la persona, o trae un número largo o un correo: ese tramo no sale. */
  const personal = (s: string) => s.includes("@") || STARTS_PERSONAL.test(fold(s)) || /\d{6,}/.test(digitsOf(s)) || PERSONAL.test(fold(s));
  let found: PlaceText | null = null;
  for (let i = 0; i < segments.length && found === null; i++) {
    const segment = segments[i];
    const { rest, where } = withoutLead(segment);
    // Una esquina: dos calles, con nombre o con número.
    const corner = personal(segment) ? null : CORNER.exec(rest);
    if (corner) {
      const left = cornerSide(corner[1]), right = cornerSide(corner[2]);
      if (left.ok && right.ok && (left.named || right.named || /^calle(?![a-z])/.test(fold(rest)))) { found = { text: `${corner[1].trim()} y ${corner[2].trim()}`, kind: "address" }; break; }
    }
    const street = STREET_NUMBER.exec(rest);
    // Calle y altura: lo que sigue a la altura (piso, departamento, un teléfono) se corta.
    if (street && !PERSONAL.test(fold(street[1])) && !STARTS_PERSONAL.test(fold(segment)) && isStreet(street[1])) {
      const after = fold(rest.slice(street[0].length));
      // "600 mg" o "x 40": es un producto.
      if (UNIT_AFTER.test(after) || UNIT_WORD.test(wordsOf(street[1]).pop() ?? "")) continue;
      // Una altura y enseguida otra calle con número: no se sabe si es una esquina o una dirección.
      if (/^\s+(?:y|esquina|esq\.?)\s+\d/.test(after)) return null;
      let text = `${street[1].trim()} ${street[2]}`;
      // La localidad, si viene enseguida, separada por una coma, y es una de las de la planilla.
      const next = segments[i + 1];
      if (next !== undefined && !personal(next) && isName(next) && knownKeys.has(keyOf(next))) text = `${text}, ${next}`;
      found = { text, kind: "address" };
      break;
    }
    if (personal(segment)) continue;
    // Un barrio o una referencia. Un nombre suelto puede ser el de una persona: sale solo si la planilla
    // lo conoce, si dice dónde ("vivo en…", "cerca de…") o si nombra un tipo de lugar ("Hospital…").
    if (isName(rest) && (knownKeys.has(keyOf(rest)) || where || HAS_PLACE_WORD.test(fold(rest)))) found = { text: rest.trim(), kind: "area" };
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
