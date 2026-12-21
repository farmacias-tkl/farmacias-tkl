/**
 * Qué parte de un mensaje del cliente nombra un lugar (15/12). PURO.
 *
 * Es lo único que sale hacia el servicio de mapas: la calle y la altura, una esquina, un barrio
 * o un punto de referencia. El nombre, el teléfono, el documento, el número de afiliado, el
 * piso y el departamento no salen. Si no se puede separar el lugar de lo demás, no sale nada.
 *
 * Quien lo recibe no es el lugar (Dirección, 21/12). La calle empieza donde empieza: después de la
 * oración anterior, en "calle" o "avenida", o después de "en". Lo que hay antes ("Lo recibe mi
 * hermana en…") no sale; y si no hay por dónde separarlo y nombra a alguien, no sale nada.
 *
 * No usa el detector de direcciones del filtro de datos personales: es otro módulo, y el
 * filtro (y la huella de la prueba de fuga) no cambian con este.
 */
import { areaKey, isCityLocality, isPublicPlace, searchArea } from "./geo-areas";

export interface PlaceText {
  text: string;
  /** `address`: calle y altura, o una esquina. `area`: un barrio, una localidad o un punto de referencia. */
  kind: "address" | "area";
  /** La localidad o el barrio que dijo junto con la dirección: está al final de `text`, después de una coma. */
  locality?: string;
  /** Después de la dirección escribió algo que puede ser una localidad, y no se reconoce cuál. No está en `text`. */
  unsure?: true;
}
/** La dirección sin la localidad. */
export const streetOf = (place: PlaceText): string => (place.locality === undefined ? place.text : place.text.slice(0, place.text.length - place.locality.length - 2));

/** Más largo que esto, el mensaje dice más que un lugar. */
export const PLACE_MESSAGE_MAX_CHARS = 200;
/** Lo que sale, como mucho. */
export const PLACE_MAX_CHARS = 80;

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** Un tramo que habla de la persona y no del lugar. */
const PERSONAL = /(?<![a-z])(?:me llamo|mi nombre|a nombre de|nombre|apellido|tel|telefono|cel|celular|whatsapp|wsp|dni|documento|cuit|cuil|afiliad[oa]|credencial|carnet|socio|mail|email|correo|timbre|piso|depto|dpto|dto|departamento|planta baja|pb|torre|oficina)(?![a-z])/;
const STARTS_PERSONAL = /^(?:soy(?! de )|habla|te escribe)(?![a-z])/;
/** Habla de quien lo recibe: un parentesco con su artículo ("mi hermana", "la señora"), "se llama", "vive", "lo recibe", "ella", "él". */
const KIN = "herman[oa]s?|mama|madre|papa|padre|hij[oa]s?|abuel[oa]s?|ti[oa]s?|espos[oa]|marido|mujer|novi[oa]|pareja|suegr[oa]|amig[oa]s?|vecin[oa]s?|prim[oa]s?|jef[ae]|sobrin[oa]s?|niet[oa]s?|cunad[oa]|companer[oa]|senora?|familiar|conocid[oa]";
const RECIPIENT = new RegExp(`(?<![a-z])(?:(?:mi|mis|una?|sus?|la|el|lo de) (?:${KIN})|se llama|viven?|recib(?:e|en|ira|iran)|ella)(?![a-z])`);
/**
 * ¿Ese texto nombra a una persona que recibe, y no (solo) un lugar? Es el único control de "destinatario o ubicación": lo usan
 * este módulo, para lo que sale al servicio de mapas, y la memoria del destino del envío (shipping-destination.ts).
 */
export const namesRecipient = (text: string): boolean => RECIPIENT.test(fold(text).replace(/\s+/g, " ")) || /(?<!\p{L})él(?!\p{L})/iu.test(text);
/** "Casa de Pilar", "lo de Pilar": la casa de alguien, no una referencia que se pueda ubicar. */
const HOME_OF = /^(?:la )?(?:casa|lo) de(?![a-z])/;
/** Un tipo de lugar: con una de estas palabras, lo que se nombra es una referencia y no una persona. */
const PLACE_WORDS = "hospital|clinica|sanatorio|plaza|plazoleta|estacion|barrio|villa|parque|shopping|terminal|universidad|facultad|club|cancha|estadio|puente|rotonda|cementerio|municipalidad|iglesia|parroquia|escuela|colegio|mercado|supermercado|centro|aeropuerto|puerto|obelisco|peaje";
const HAS_PLACE_WORD = new RegExp(`(?<![a-z])(?:${PLACE_WORDS})(?![a-z])`);
/** "Barrio X", "Villa X". En el medio puede ser un apellido. */
const STARTS_PLACE_WORD = new RegExp(`^(?:${PLACE_WORDS})(?![a-z])`);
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
const STREET_TYPE = /^(?:calle|avenida|avda?|av|pasaje|pje|boulevard|bulevar|bv|diagonal|diag)\.?$/;
/** Dónde puede empezar una calle dentro de un tramo: después de una oración que termina, en "calle", "avenida"…, o después de "en". */
function streetStarts(rest: string): number[] {
  const tokens = [...rest.matchAll(/\S+/g)], out: number[] = [];
  for (let i = 1; i < tokens.length; i++) {
    const before = fold(tokens[i - 1][0]);
    // "Gral.", "Sta.", "Av." son abreviaturas: el punto no termina la oración.
    if (/^[a-z]{5,}\.$/.test(before) || /[!¡)]$/.test(before) || before === "en" || STREET_TYPE.test(fold(tokens[i][0]))) out.push(tokens[i].index as number);
  }
  return out;
}
/** La calle y la altura de ese tramo, desde donde empieza la calle. `end`: hasta dónde llega en el tramo. */
function streetIn(rest: string): { name: string; number: string; end: number } | null {
  const starts = [0, ...streetStarts(rest)];
  let found: { at: number; m: RegExpExecArray } | null = null;
  for (const at of starts) { const m = STREET_NUMBER.exec(rest.slice(at)); if (m) { found = { at, m }; break; } }
  if (found === null) return null;
  const end = found.at + found.m[0].length;
  // De los comienzos posibles que llegan a esa misma altura, el último: lo de antes no es parte de la calle.
  for (const at of starts) {
    if (at <= found.at || at >= end) continue;
    const m = STREET_NUMBER.exec(rest.slice(at));
    if (m && at + m[0].length === end) found = { at, m };
  }
  return { name: found.m[1], number: found.m[2], end };
}

/** Lo que en el nombre de una calle no es un nombre propio: el tipo de calle, un grado o un título, un conector, un punto cardinal. */
const STREET_FREE = /^(?:calle|avenida|avda?|av|pasaje|pje|boulevard|bulevar|bv|diagonal|diag|ruta|camino|autopista|general|gral|coronel|cnel|teniente|tte|capitan|sargento|sgto|almirante|alte|brigadier|comodoro|mariscal|comandante|cte|mayor|doctor|doctora|dr|dra|ingeniero|ing|presidente|pte|intendente|gobernador|gdor|senador|diputado|virrey|profesor|prof|maestro|fray|padre|monsenor|obispo|cardenal|san|santa|santo|don|dona|de|del|la|las|los|el|y|e|norte|sur|este|oeste|bis)$/;
/**
 * ¿Ese nombre es el de una calle sola? El nombre de una calle y el de una persona se escriben igual, y delante de la calle puede venir
 * quien recibe con cualquier verbo («Atiende Fulana Corrientes»): no hay una lista de verbos que alcance. Lo que se mira es la forma:
 * hasta dos nombres propios es una calle; con más, solo si empieza diciendo que es una calle («Avenida…», «General…»). Si no, no se
 * puede separar a la persona de la calle y no sale nada: se le pide la calle sola.
 */
function streetAlone(name: string): boolean {
  const words = wordsOf(name);
  const own = words.filter((w) => w.length > 1 && !/^\d+$/.test(w) && !STREET_FREE.test(w));
  return own.length <= 2 || (own.length <= 4 && words.length > 0 && STREET_FREE.test(words[0]) && !/^(?:de|del|la|las|los|el|y|e)$/.test(words[0]));
}
const NAMES_PERSON = (text: string): boolean => namesRecipient(text) || PERSONAL.test(fold(text)) || STARTS_PERSONAL.test(fold(text)) || HOME_OF.test(fold(text)) || text.includes("@") || /\d{6,}/.test(digitsOf(text));
/**
 * ¿Eso es solo un lugar? Es el control de lo que sale al servicio de mapas (segunda pasada, 22/12), sobre el lugar entero y lo haya
 * armado quien lo haya armado: ni la calle, ni la entrecalle, ni la localidad nombran a una persona, y cada calle es una calle sola.
 * Lo usa la única salida al servicio de mapas (`locateMessage`), y también este módulo antes de devolver un lugar.
 */
export function onlyPlace(place: PlaceText): boolean {
  if (place.locality !== undefined && NAMES_PERSON(place.locality)) return false;
  const street = streetOf(place);
  if (place.kind !== "address") return !NAMES_PERSON(street);
  return street.split(/\s+(?:y|e|esquina|esq\.?)\s+/i).every((side) => !NAMES_PERSON(side) && streetAlone(side.replace(/\s+(?:n(?:ro|°|º)?\.?\s*)?\d{1,5}$/i, "")));
}

/** Con lo que arranca una corrección, con o sin un "no" adelante ("no, perdón, es en…", "mejor en…"): lo que sigue se afirma. */
const CORRECTS_FIRST = /^[\s,.:;!¡-]*(?:(?:no|ah|uy|bueno)[\s,.:;!-]+)*(?:perdon\p{L}*|disculp\p{L}*|mejor(?: dicho)?|al final|en realidad|digo|quise decir|me equivoque|corrijo)(?!\p{L})/u;
/** Lo mismo sobre el texto como vino (con tildes), para sacarlo de adelante: «en realidad es en Munro» → «es en Munro». */
const CORRECTION_LEAD = /^[\s,.:;!¡-]*(?:(?:no|ah|uy|bueno)[\s,.:;!-]+)*(?:perd[oó]n\p{L}*|disculp\p{L}*|mejor(?: dicho)?|al final|en realidad|digo|quise decir|me equivoqu[eé]|corrijo)(?!\p{L})[\s,.:;!-]*/iu;
const NEGATION = /(?<!\p{L})(?:no|ni|nunca|tampoco|jamas)(?!\p{L})/u;
/**
 * ¿Esa cláusula NIEGA lo que nombra? (segunda pasada, 22/12). «No vive en Recoleta», «ya no es en…», «ni en…»: el lugar que nombra no es
 * donde está ni a dónde va. Es el control común de todas las lecturas de un lugar (la localidad de una dirección, el destino de un envío,
 * las sucursales de una localidad). Un "no" que abre una corrección («no, perdón, es en Munro») no niega lo que sigue.
 */
export const denies = (clause: string): boolean => NEGATION.test(fold(clause).replace(CORRECTS_FIRST, ""));
/** El texto partido en cláusulas (hasta una coma, un punto o un "pero", "sino", "aunque"), cada una con su separador. */
export const clausesOf = (text: string): string[] => text.match(/(?:(?!\s+(?:pero|sino|aunque)\s)[^,.;:!\n])+(?:[,.;:!\n]+|\s+(?=(?:pero|sino|aunque)\s)|$)\s*/giu)?.filter((clause) => clause.trim() !== "") ?? [];
/** Lo que el texto afirma: sin las cláusulas que niegan. */
export const affirmed = (text: string): string => clausesOf(text).filter((clause) => !denies(clause)).join("");

/** ¿Ese nombre es el área entera (la ciudad, un partido) donde está el otro? "Recoleta, CABA" no cambia Recoleta por la ciudad. */
function contains(whole: string, part: string): boolean {
  const outer = searchArea(whole), inner = searchArea(part);
  if (!outer.whole || outer.province !== inner.province) return false;
  return outer.partido === null ? inner.province === "02" : inner.partido === outer.partido;
}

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
/** Un lado de una esquina: el nombre de una calle, o una calle con número ("Calle 12", "9 de Julio", "60"). Una altura (tres cifras o más) no. */
function cornerSide(text: string): { ok: boolean; named: boolean } {
  const tokens = text.trim().split(/\s+/);
  const ok = tokens.length >= 1 && tokens.length <= 4 && tokens.every((t) => /^\d{1,2}$/.test(t) || (/^[\p{L}.]+$/u.test(t) && !(NOT_A_PLACE.has(fold(t)) && fold(t).length > 2)));
  return { ok, named: tokens.some((t) => /^[\p{L}.]{4,}$/u.test(t)) };
}

const POSTAL_CODE = /^\(?[a-z]?\d{4}\)?\s+(?=\p{L})/iu;
/** "Entre X y Z", "casi Z", "y Z": sigue hablando de la calle. */
const STILL_STREET = /^(?:entre|casi|esquina|esq|y|e)(?![a-z])/;
const THEN_CITY = /^(.+?)[\s-]+(?:c\.?a\.?b\.?a\.?|capital federal|capital)$/iu;
/** La localidad que dice ese tramo, si es una conocida. "Palermo CABA" es Palermo. */
function localityIn(segment: string, isKnown: (name: string) => boolean): { name: string } | "unsure" | null {
  // "Barrio Norte": con lo que lo introduce es el nombre entero.
  const whole = segment.trim().replace(/[\s.]+$/, "").replace(/\s+/g, " ");
  if (whole !== "" && isKnown(whole)) return { name: whole };
  const { rest } = withoutLead(segment);
  const name = rest.replace(POSTAL_CODE, "").replace(/[\s.]+$/, "").replace(/\s+/g, " ").trim();
  if (name === "" || STILL_STREET.test(fold(name))) return null;
  if (isKnown(name)) return { name };
  // La localidad y, después de un punto, otra cosa («Belgrano. Qué sucursal tengo cerca»): es la localidad.
  const sentence = name.split(/[.!]\s+/)[0].trim();
  if (sentence !== name && sentence !== "" && isKnown(sentence)) return { name: sentence };
  const city = THEN_CITY.exec(name);
  if (city) return { name: isKnown(city[1]) ? city[1].trim() : "CABA" };
  return isName(name) ? "unsure" : null;
}

/**
 * El lugar que nombra ese mensaje, listo para geolocalizar. `null`: no hay un lugar que se pueda
 * separar de lo demás. `known`: las localidades y los barrios de la planilla; con ellos, y con los
 * nombres públicos del área (geo-areas.ts), se reconoce una localidad después de la dirección, o
 * un barrio escrito solo. `recipientSaid`: en el mismo turno, fuera de este texto, nombró a quien lo recibe (quien llama lee oración por oración).
 */
export function placeText(message: string, known: readonly string[] = [], recipientSaid = false): PlaceText | null {
  if (typeof message !== "string") return null;
  const whole = message.trim();
  if (whole === "" || whole.length > PLACE_MESSAGE_MAX_CHARS || /[?¿]/.test(whole)) return null;
  const knownKeys = new Set(known.map(areaKey).filter((k) => k !== ""));
  const isKnown = (name: string) => knownKeys.has(areaKey(name)) || isPublicPlace(name);
  const segments = whole.split(/[\n;,]+/).map((s) => s.trim()).filter((s) => s !== "");
  /** Habla de la persona, o trae un número largo o un correo: ese tramo no sale. */
  const personal = (s: string) => s.includes("@") || STARTS_PERSONAL.test(fold(s)) || /\d{6,}/.test(digitsOf(s)) || PERSONAL.test(fold(s));
  /** La dirección con la localidad que sigue: en el mismo tramo, o en alguno de los dos que vienen. */
  // El mensaje nombra a quien recibe («…, Pilar, mi hermana»): un nombre suelto después de la calle puede ser esa persona, aunque también
  // sea el nombre de una localidad. No queda como la localidad, salvo que diga que es ahí («en Pilar»): se le pregunta.
  const recipient = recipientSaid || namesRecipient(whole);
  // Vale la última que afirmó (segunda pasada, 22/12): «…, Recoleta, perdón, mejor en Villa Ficticia» es Villa Ficticia, y una que niega
  // («…, no es en Recoleta») no cuenta. Más allá de los dos tramos que siguen a la calle solo corrige una localidad conocida.
  // La localidad de la dirección se conserva (tercera pasada, 23/12): otra que nombra después («…, Pueblo Inventado; yo trabajo en Villa
  // Ficticia») habla de otra cosa. La cambia solo una corrección con todas las letras: la abre una palabra de corrección («perdón»,
  // «mejor», «digo»), un «no» suelto, o negar la que había dicho. Y la precisa una que está adentro («CABA, Recoleta»).
  const withLocality = (street: string, tail: string, next: number): PlaceText => {
    let unsure = false, chosen: string | null = null, corrects = false;
    const read = (whole: string, at: number): void => {
      if (whole.trim() === "" || personal(whole)) return;
      const part = corrects && !denies(whole) ? whole.replace(CORRECTION_LEAD, "") : whole;
      if (denies(part)) {
        if (chosen !== null && (wordsOf(part).length === 1 || areaKey(part).includes(areaKey(chosen)))) corrects = true;
        return;
      }
      const said = localityIn(part.replace(/^[\s,.:;!¡-]*(?:mejor|digo|perd[oó]n|es|queda|ser[ií]a)\s+(?=(?:es\s+)?(?:en|por)\s)/iu, ""), (name) => isKnown(name) || isCityLocality(name));
      if (said === null) return;
      if (said === "unsure") { if (at <= 2 && chosen === null) unsure = true; return; }
      if (recipient && !withoutLead(part).where) { if (at <= 2 && chosen === null) unsure = true; return; }
      if (chosen !== null && contains(said.name, chosen)) return;
      if (chosen !== null && !corrects && !contains(chosen, said.name)) return;
      chosen = said.name; unsure = false; corrects = false;
    };
    [tail, ...segments.slice(next)].forEach((part, at) => {
      // La palabra de corrección abre una oración: al empezar el tramo vale para ese tramo; después de un punto («Recoleta. Perdón»), para lo que sigue.
      const opens = part.split(/[.!]+\s*/).filter((sentence) => sentence.trim() !== "").map((sentence) => CORRECTS_FIRST.test(fold(sentence)));
      if (opens[0]) corrects = true;
      read(part, at);
      if (opens.slice(1).some(Boolean)) corrects = true;
    });
    if (chosen !== null) return { text: `${street}, ${chosen}`, kind: "address", locality: chosen };
    return { text: street, kind: "address", ...(unsure ? { unsure: true as const } : {}) };
  };
  let found: PlaceText | null = null;
  // El barrio o la referencia que dijo antes de la calle (Dirección, 21/12): no corta la búsqueda. Si después viene una calle, el lugar es
  // la calle; y si eso de antes es una localidad conocida y la calle no trae la suya, es la de esa calle ("Villa Ficticia" y, en otro mensaje, la calle).
  let area: PlaceText | null = null, before: string | null = null;
  for (let i = 0; i < segments.length && found === null; i++) {
    const segment = segments[i];
    const { rest, where } = withoutLead(segment);
    // Una esquina: dos calles, con nombre o con número.
    const corner = personal(segment) ? null : CORNER.exec(rest);
    if (corner) {
      const city = THEN_CITY.exec(corner[2]);
      const second = (city ? city[1] : corner[2]).trim();
      // La primera calle, desde donde empieza: lo de antes ("lo recibe mi hermana en…") no sale.
      const first = corner[1].slice(streetStarts(corner[1]).pop() ?? 0).trim();
      const left = cornerSide(first), right = cornerSide(second);
      if (left.ok && right.ok && !namesRecipient(first) && !namesRecipient(second) && (left.named || right.named || /^calle(?![a-z])/.test(fold(first)))) { found = withLocality(`${first} y ${second}`.replace(/\s+/g, " "), city ? "CABA" : "", i + 1); break; }
    }
    const street = streetIn(rest);
    // Calle y altura: lo que sigue a la altura (piso, departamento, un teléfono) se corta.
    if (street && !PERSONAL.test(fold(street.name)) && !STARTS_PERSONAL.test(fold(segment)) && isStreet(street.name)) {
      const tail = rest.slice(street.end);
      const after = fold(tail);
      // "600 mg" o "x 40": es un producto.
      if (UNIT_AFTER.test(after) || UNIT_WORD.test(wordsOf(street.name).pop() ?? "")) continue;
      // Nombra a alguien y no hay por dónde separar la calle: no sale.
      if (namesRecipient(street.name)) return null;
      // Una altura y enseguida otra calle con número: no se sabe si es una esquina o una dirección.
      if (/^\s+(?:y|esquina|esq\.?)\s+\d/.test(after)) return null;
      // La localidad, si viene enseguida y es una de las conocidas.
      found = withLocality(`${street.name.trim()} ${street.number}`.replace(/\s+/g, " "), tail, i + 1);
      break;
    }
    if (personal(segment)) continue;
    // Un barrio o una referencia. Un nombre suelto puede ser el de una persona: sale solo si la planilla
    // lo conoce, si dice dónde ("vivo en…", "cerca de…") o si nombra un tipo de lugar ("Hospital…"). La casa de alguien no.
    // Una cláusula que niega («no es en Recoleta») no dice dónde queda.
    if (denies(segment)) continue;
    if (isName(rest) && (isKnown(rest) || ((where || HAS_PLACE_WORD.test(fold(rest))) && !namesRecipient(rest) && !HOME_OF.test(fold(rest))))) {
      if (area === null) area = { text: rest.trim(), kind: "area" };
      // Para la calle que viene después vale el último barrio que dijo, no el primero (segunda pasada, 22/12).
      if (isKnown(rest)) before = rest.trim();
    }
  }
  if (found === null) found = area;
  else if (found.kind === "address" && found.locality === undefined && found.unsure !== true && before !== null) found = { text: `${found.text}, ${before}`, kind: "address", locality: before };
  if (found === null) return null;
  const text = found.text.replace(/\s+/g, " ").trim();
  // Lo que sale nunca lleva un número largo ni un correo.
  if (text.length > PLACE_MAX_CHARS || text.includes("@") || /\d{6,}/.test(digitsOf(text))) return null;
  // Y es solo un lugar: si no se puede separar de una persona, no hay lugar.
  return onlyPlace({ ...found, text }) ? { ...found, text } : null;
}

/** Lo que se dice antes de corregir, y no es un lugar. */
const SORRY = /^(?:perdon|perdona|perdoname|disculpa|disculpame|disculpas|digo|mejor dicho|corrijo|no|ah)$/;

/** Las dos preguntas por el lugar (17/12): cuando hay más de uno igual, y cuando la referencia no se pudo ubicar. Una vez cada una. */
export type PlaceAsk = "locality" | "street";
export const PLACE_ASKS: Readonly<Record<PlaceAsk, string>> = { locality: "¿En qué barrio o localidad queda?", street: "¿Me pasás la calle y la altura?" };
export const asksPlace = (text: string | null, which?: PlaceAsk): boolean =>
  text !== null && (which === undefined ? Object.values(PLACE_ASKS).some((ask) => text.includes(ask)) : text.includes(PLACE_ASKS[which]));

/**
 * El lugar, cuando el cliente contesta en qué barrio o localidad queda: la dirección que había
 * escrito antes de la pregunta, con esa localidad. Si contestó con una dirección entera, es esa.
 */
export function answeredPlace(answer: string, before: string, known: readonly string[] = []): PlaceText | null {
  const own = placeText(answer, known);
  if (own?.kind === "address") return own;
  // Lo primero que dice un lugar: «perdón, es en Palermo» contesta Palermo.
  const first = answer.trim().split(/[\n;,]+/).map((part) => part.trim()).find((part) => part !== "" && !SORRY.test(fold(part).replace(/[\s.!]+$/, ""))) ?? "";
  const { rest, where } = withoutLead(first);
  const name = rest.replace(POSTAL_CODE, "").replace(/[\s.]+$/, "").replace(/\s+/g, " ").trim();
  const city = THEN_CITY.exec(name);
  const locality = city ? city[1].trim() : name;
  if (answer.length > PLACE_MESSAGE_MAX_CHARS || /[?¿@]/.test(answer) || PERSONAL.test(fold(first)) || STARTS_PERSONAL.test(fold(first)) || !(isPublicPlace(locality) || isName(locality))) return own;
  const prior = placeText(before, known);
  // Un nombre que no se reconoce y no dice que sea un lugar puede ser el de una persona: no sale.
  // "Retiro", "Once": el barrio solo si es todo lo que dijo o dice dónde ("en Retiro"). "Yo retiro" es otra cosa.
  const isPlace = isPublicPlace(locality) || (isCityLocality(locality) && (where || fold(first.trim().replace(/[\s.]+$/, "")) === fold(locality))) || known.some((k) => areaKey(k) === areaKey(locality))
    || ((where || STARTS_PLACE_WORD.test(fold(locality))) && !namesRecipient(locality) && !HOME_OF.test(fold(locality)));
  if (!isPlace) return prior?.kind === "address" ? { text: streetOf(prior), kind: "address", unsure: true } : own;
  return prior?.kind === "address" ? { text: `${streetOf(prior)}, ${locality}`, kind: "address", locality } : { text: locality, kind: "area" };
}

/**
 * Lo que contesta a "¿entre qué calles queda?" (18/12): la esquina de la calle que ya había dicho con cada calle que nombra,
 * en la misma localidad. Como mucho dos. Si contestó con una dirección entera, es esa. Vacío: no nombró una calle.
 */
export function crossPlaces(answer: string, prior: PlaceText): PlaceText[] {
  // Lo último que escribió ("perdón, es…"), y de eso lo que está antes de una coma: después viene otra cosa.
  const line = answer.trim().split(/\n+/).map((part) => part.trim()).filter((part) => part !== "").pop() ?? "";
  const first = line.split(/[,;]/).map((part) => withoutLead(part).rest.replace(/[\s.]+$/, "")).find((part) => part !== "" && !SORRY.test(fold(part))) ?? "";
  // Lo de antes era una esquina, o traía una localidad que no se reconoce: otra calle no lo arregla.
  if (prior.unsure || /\s(?:y|e|esquina|esq\.?)\s/i.test(streetOf(prior))) return [];
  if (first === "" || answer.length > PLACE_MESSAGE_MAX_CHARS || /[?¿@]/.test(answer)) return [];
  if (PERSONAL.test(fold(first)) || STARTS_PERSONAL.test(fold(first)) || /\d{6,}/.test(digitsOf(first))) return [];
  const bare = (name: string) => wordsOf(name).filter((w) => !/^(?:calle|av|avda|avenida|pje|pasaje)$/.test(w)).join(" ");
  const street = streetOf(prior).replace(/\s+(?:n(?:ro|°|º)?\.?\s*)?\d{1,5}$/i, "").trim();
  // Una dirección entera: es esa. Si es la misma calle con otra altura, sigue en la localidad que había dicho.
  const own = placeText(line);
  if (own?.kind === "address" && /\s\d{1,5}$/.test(streetOf(own)) && !/\s(?:y|e|esquina|esq\.?)\s/i.test(streetOf(own))) {
    const sameStreet = bare(streetOf(own).replace(/\s+\d{1,5}$/, "")) === bare(street);
    return [own.locality === undefined && !own.unsure && sameStreet && prior.locality !== undefined ? { text: `${own.text}, ${prior.locality}`, kind: "address", locality: prior.locality } : own];
  }
  const rest = first.replace(/^(?:(?:es|queda|esta|está|seria|sería)\s+)?(?:(?:en\s+)?(?:la\s+)?esquina(?:\s+(?:de|con))?|esq\.?|entre|casi|y|e|con)\s+/i, "");
  const crosses = rest.split(/\s+(?:y|e|esquina|esq\.?|casi|con)\s+/i).map((part) => part.trim())
    .filter((part) => { const side = cornerSide(part); return side.ok && side.named && wordsOf(part).every((w) => !NOT_A_PLACE.has(w)) && bare(part) !== "" && bare(part) !== bare(street); });
  return crosses.slice(0, 2).map((cross): PlaceText => ({ text: `${street} y ${cross}${prior.locality === undefined ? "" : `, ${prior.locality}`}`, kind: "address", ...(prior.locality === undefined ? {} : { locality: prior.locality }) }))
    .filter((place) => place.text.length <= PLACE_MAX_CHARS && onlyPlace(place));
}

interface Said { author: string; isInternalNote: boolean; text: string | null }
/** El lugar que dice la tanda del cliente que termina en ese mensaje, leída con la pregunta que contesta. */
export function placeAt(messages: readonly Said[], at: number, known: readonly string[] = []): PlaceText | null {
  /** La tanda que termina ahí, y lo que hay justo antes. */
  const run = (end: number) => {
    const texts: string[] = [];
    let i = end;
    for (; i >= 0 && (messages[i].author === "customer" || messages[i].isInternalNote); i--) if (!messages[i].isInternalNote) texts.unshift(messages[i].text ?? "");
    return { text: texts.join("\n").trim(), previous: i };
  };
  const said = run(at);
  const asked = said.previous >= 0 ? messages[said.previous] : null;
  return asked !== null && asked.author === "agent" && asksPlace(asked.text, "locality") ? answeredPlace(said.text, run(said.previous - 1).text, known) : placeText(said.text, known);
}

function isStreet(name: string): boolean {
  const words = wordsOf(name);
  return words.length > 0 && words.some((w) => /^[a-z]{3,}$/.test(w)) && !words.some((w) => NOT_A_PLACE.has(w) && w.length > 2);
}
