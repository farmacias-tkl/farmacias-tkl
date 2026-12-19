/**
 * El destino del envío que el cliente ya dijo (19/12).
 *
 * El barrio o la localidad pueden llegar antes que la calle ("estoy en Belgrano, ¿hacen envíos?"),
 * y el cliente no tiene por qué repetirlos. Acá se lee, de lo que escribió el cliente en el tramo,
 * el último barrio o localidad que dijo para el envío. No depende de lo que el agente le haya
 * contestado ni de cómo esté escrita esa respuesta.
 *
 * Solo salen nombres de la lista pública o de la planilla, escritos como están ahí: nunca un texto
 * libre del cliente. PURO.
 *
 * Quien lo recibe no es el destino (Dirección, 21/12). "Es para Pilar" y "sería a Flores" pueden nombrar
 * un lugar o a una persona: valen como lugar solo si en lo que el cliente escribió del envío no nombra
 * a nadie que lo reciba ("es mi hermana", "ella", "lo recibe…"), lo diga antes o después, en la misma
 * oración o en otro mensaje. Dónde está esa persona, dicho como un lugar ("vive en…"), sí es el destino.
 * El control de "nombra a alguien" es uno solo, el de geo-place.ts.
 */
import { areaKey, publicPlaceName } from "./geo-areas";
import { clausesOf, denies, namesRecipient, placeText, type PlaceText } from "./geo-place";
import { shippingPlace } from "./shipping-fare";

/** "…pero es para Villa Ficticia", "el envío sería a Munro": el envío va a otro lado que donde está. */
const ELSEWHERE = /(?<!\p{L})(?:pero|aunque|y)?\s*(?:(?:el|lo del)\s+(?:env[ií]o|pedido)\s+)?(?:es|ser[ií]a|va|ir[ií]a)\s+(?:para|a)\s+([^,.;?!¿¡\n]+)/iu;
/** Lo dice de nuevo: "ya te dije Recoleta", "te dejé Recoleta", "es en Recoleta". */
const AGAIN = /^\s*(?:(?:ya\s+)?(?:te|les|se)\s+(?:lo\s+|la\s+)?(?:dije|dej[eé]|puse|pas[eé]|escrib[ií]|mand[eé]|avis[eé]|coment[eé])(?:\s+que)?|es|era|queda)(?:\s+(?:es|estoy|vivo|queda))?(?:\s+(?:en|por))?\s+(.+?)[\s.!]*$/iu;

/** El nombre como está en la planilla o en la lista pública. `null`: no es un nombre conocido. */
function listed(name: string, known: readonly string[]): string | null {
  const key = areaKey(name);
  return known.find((k) => areaKey(k) === key) ?? publicPlaceName(name);
}
const areaOf = (place: PlaceText | null, known: readonly string[]): string | null => (place !== null && place.kind === "area" ? listed(place.text, known) : null);

/** Con lo que arranca una corrección: "perdón, …", "no, …", "al final …", "mejor …". */
const LEAD = /^\s*(?:(?:perd[oó]n(?:ame|á)?|no|ah|uy|disculp[aáe]n?|bueno|igual|al final|en realidad)[\s,.:]+)*/iu;
/** "Mejor en Villa Ficticia", "mejor a Munro": la corrección dicha sin verbo. */
const BETTER = /^mejor\s+(?:es\s+|ser[ií]a\s+)?(?:en|para|a)\s+([^,.;?!¿¡\n]+)/iu;
/** Dónde está quien lo recibe, dicho como un lugar: "vive en…", "está en…", "queda en…". */
const LIVES = /(?<!\p{L})(?:viven?|est[aá]n?|quedan?)\s+(?:en|por)\s+([^,.;?!¿¡\n]+)/iu;
/** El último lugar donde dice que está, no el primero («estaba en Recoleta, ahora vive en Munro»). Lo que niega ya no llega acá. */
const livesIn = (text: string, known: readonly string[]): string | null => {
  let area: string | null = null;
  for (const m of text.matchAll(new RegExp(LIVES.source, "giu"))) area = areaOf(placeText(m[1], known), known) ?? area;
  return area;
};
const plain = (text: string): string => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[\s.!]+$/, "").trim();

/** Con lo que se corrige en la misma línea, después de una coma o de un punto: "…, perdón, …", "…. Mejor en …". Una negación ("no para…") no lo es. */
const CORRECTION = /^(?:perd[oó]n(?:ame|á)?|disculp[aáe]\p{L}*|mejor|al final|en realidad|digo|quise decir|me equivoqu[eé]|corrijo)(?!\p{L})/iu;
/**
 * Lo que dijo, de a una cosa por vez y en orden (Dirección, 21/12: correcciones sucesivas). Cada línea es una parte; y dentro de una
 * línea empieza otra donde, después de una coma o de un punto, se corrige ("perdón, …", "mejor en…") o vuelve a decir a dónde va
 * ("es para…"). Una línea con una calle y su altura no se parte: ahí las comas separan la dirección. `corrects`: esa parte arranca corrigiendo lo anterior.
 */
function partsOf(text: string, known: readonly string[]): { raw: string; corrects: boolean }[] {
  const out: { raw: string; corrects: boolean }[] = [];
  for (const line of text.split(/\n+/).map((part) => part.trim()).filter((part) => part !== "")) {
    if (shippingPlace(line, known)?.kind === "address") { out.push({ raw: line, corrects: false }); continue; }
    // `corrects`: la parte empieza con una palabra de corrección. Volver a decir a dónde va ("es para…") abre otra parte, y se lee como cualquier otra.
    let current = "", corrects = false;
    for (const piece of line.split(/(?<=[,.;:!])\s+/)) {
      const sorry = CORRECTION.test(piece.trim()), next = piece.replace(LEAD, "");
      if (current !== "" && (sorry || ELSEWHERE.exec(next)?.index === 0 || BETTER.test(next))) { out.push({ raw: current, corrects }); current = piece; corrects = sorry; }
      else current = current === "" ? piece : `${current} ${piece}`;
    }
    if (current.trim() !== "") out.push({ raw: current, corrects });
  }
  return out;
}

/**
 * El barrio o la localidad que nombra ese mensaje del cliente para el envío. `elsewhere`: dijo a
 * dónde va el envío ("pero es para…", "Es para…", "mejor en…"); si ese lado no se reconoce, o es
 * quien lo recibe y no un lugar, `area` es `null` y lo que había dicho antes deja de valer.
 * Se lee parte por parte hasta el final (`partsOf`): vale lo último que dijo, esté en otra línea o en la misma. `recipient`: en otro mensaje del envío nombró a quien lo recibe.
 */
export function areaSaid(text: string, known: readonly string[] = [], recipient = false): { area: string | null; elsewhere: boolean } {
  let said: { area: string | null; elsewhere: boolean } = { area: null, elsewhere: false };
  // Sobre todo lo que escribió, no sobre la oración: "Es para Pilar. Es mi hermana." nombra a una persona.
  const person = recipient || namesRecipient(text);
  for (const { raw: all, corrects: later } of partsOf(text, known)) {
    // Un lugar negado no es el destino (segunda pasada, 22/12): «No vive en Recoleta, vive en Munro» dice Munro. Lo que niega se saca antes de
    // leer; y si lo negado era un destino («no es para Recoleta») y no afirma otro, lo que había dicho antes deja de valer.
    const clauses = clausesOf(all);
    const denied = clauses.filter(denies).map((clause) => clause.replace(/(?<!\p{L})(?:ya\s+)?(?:no|ni|nunca|tampoco|jam[aá]s)(?!\p{L})/giu, " ").trim()).filter((clause) => clause !== "");
    const raw = denied.length === 0 ? all : clauses.filter((clause) => !denies(clause)).join("");
    if (denied.some((clause) => { const was = areaSaid(clause, known, person); return was.area !== null || was.elsewhere; })) said = { area: null, elsewhere: true };
    if (raw.trim() === "") continue;
    const corrects = later || (LEAD.exec(raw)?.[0] ?? "").trim() !== "";
    const line = raw.replace(LEAD, "");
    const other = ELSEWHERE.exec(line) ?? BETTER.exec(line);
    if (other !== null) {
      const name = other[other.length - 1].trim(), rest = line.slice(other.index + other[0].length);
      // Dicho con "pero", "aunque", "el envío" o "el pedido" adelante, o al empezar la línea ("Es para Munro"): dice a dónde va.
      const marked = /(?<!\p{L})(?:pero|aunque|env[ií]o|pedido)(?!\p{L})/iu.test(line.slice(0, other.index + other[0].length - other[other.length - 1].length));
      const starts = other.index === 0;
      if (marked || starts) {
        // "para mi hermana", "para Pilar, mi hermana": es quien lo recibe.
        const own = namesRecipient(name) || (/^\s*(?:,|que\s)/u.test(rest) && namesRecipient(rest.slice(0, 40)));
        // "Mejor en Munro" dice un lugar. "Para Pilar" y "a Pilar" pueden ser un lugar o una persona: con alguien nombrado, no es el lugar.
        const whom = own || (person && !/^mejor\s+(?:es\s+|ser[ií]a\s+)?en\s/iu.test(other[0]));
        // El destino es donde está esa persona, si lo dice como un lugar ("que vive en Munro"); si no, no se sabe a dónde va.
        const area = whom ? livesIn(line.slice(other.index + other[0].length - other[other.length - 1].length), known) : areaOf(placeText(name, known), known);
        // Al empezar la línea, sin nada que lo marque, lo que no se reconoce cuenta como un lugar solo si está escrito como un nombre ("Es para Pueblo Desconocido").
        // "es para hoy", "es para un jarabe de 200 ml" no dicen nada del destino.
        if (area !== null || own || marked || corrects || (/^\p{Lu}/u.test(name) && name.split(/\s+/).length <= 3 && !/\d/.test(name))) { said = { area, elsewhere: true }; continue; }
      }
    }
    const again = AGAIN.exec(line);
    const place = shippingPlace(line, known);
    // Un nombre solo ("Pilar"), con alguien nombrado, puede ser el de esa persona: no dice el destino. Dónde está ("vive en…"), sí.
    const alone = person && place !== null && plain(place.text) === plain(line);
    const area = alone ? null : areaOf(place, known) ?? (again === null ? null : areaOf(placeText(again[1], known), known)) ?? (person ? livesIn(line, known) : null);
    // Una corrección a un lugar que no se reconoce ("perdón, es en Pueblo Desconocido") también deja sin efecto lo anterior.
    if (area !== null) said = { area, elsewhere: false };
    else if (corrects && again !== null && shippingPlace(line, known)?.kind !== "address") said = { area: null, elsewhere: true };
  }
  return said;
}

/** El último barrio o localidad que dijo para el envío, entre esos mensajes del cliente (del más viejo al más nuevo). */
export function destinationArea(texts: readonly string[], known: readonly string[] = []): string | null {
  let area: string | null = null;
  // Si en algún mensaje del envío nombró a quien lo recibe, vale para todos: "es para Pilar" y, después o antes, "es mi hermana".
  const recipient = texts.some(namesRecipient);
  for (const text of texts) {
    const said = areaSaid(text, known, recipient);
    if (said.elsewhere || said.area !== null) area = said.area;
  }
  return area;
}

/** La calle sola, con el barrio que ya había dicho. Una dirección que ya trae su localidad, o un barrio, quedan como están. */
export function withArea(place: PlaceText | null, area: string | null): PlaceText | null {
  if (place === null || area === null || place.kind !== "address" || place.locality !== undefined) return place;
  return { text: `${place.text}, ${area}`, kind: "address", locality: area };
}
