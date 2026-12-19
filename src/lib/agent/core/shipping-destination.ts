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
 */
import { areaKey, publicPlaceName } from "./geo-areas";
import { placeText, type PlaceText } from "./geo-place";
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
/** Quien lo recibe, no un lugar: "…, mi hermana", "que es mi mamá", "mi hermana Pilar". */
const PERSON = /(?<!\p{L})(?:mi|mis|una?|su|la|el|lo de)\s+(?:herman[oa]s?|mam[aá]|madre|pap[aá]|padre|hij[oa]s?|abuel[oa]s?|t[ií][oa]s?|espos[oa]|marido|mujer|novi[oa]|pareja|suegr[oa]|amig[oa]s?|vecin[oa]s?|prim[oa]s?|jef[ae]|sobrin[oa]s?|niet[oa]s?|cu[nñ]ad[oa]|compa[nñ]er[oa]|se[nñ]ora?|familiar|conocid[oa])(?!\p{L})/iu;

/**
 * El barrio o la localidad que nombra ese mensaje del cliente para el envío. `elsewhere`: dijo a
 * dónde va el envío ("pero es para…", "Es para…", "mejor en…"); si ese lado no se reconoce, o es
 * quien lo recibe y no un lugar, `area` es `null` y lo que había dicho antes deja de valer.
 * Se lee línea por línea hasta el final: vale lo último que dijo.
 */
export function areaSaid(text: string, known: readonly string[] = []): { area: string | null; elsewhere: boolean } {
  let said: { area: string | null; elsewhere: boolean } = { area: null, elsewhere: false };
  for (const raw of text.split(/\n+/).map((part) => part.trim()).filter((part) => part !== "")) {
    const corrects = (LEAD.exec(raw)?.[0] ?? "").trim() !== "";
    const line = raw.replace(LEAD, "");
    const other = ELSEWHERE.exec(line) ?? BETTER.exec(line);
    if (other !== null) {
      const name = other[other.length - 1].trim(), rest = line.slice(other.index + other[0].length);
      // Dicho con "pero", "aunque", "el envío" o "el pedido" adelante, o al empezar la línea ("Es para Munro"): dice a dónde va.
      const marked = /(?<!\p{L})(?:pero|aunque|env[ií]o|pedido)(?!\p{L})/iu.test(line.slice(0, other.index + other[0].length - other[other.length - 1].length));
      const starts = other.index === 0;
      if (marked || starts) {
        // "para Pilar, mi hermana", "para mi hermana": es quien lo recibe. No se sabe a dónde va.
        const person = PERSON.test(name) || (/^\s*(?:,|que\s)/u.test(rest) && PERSON.test(rest.slice(0, 40)));
        const area = person ? null : areaOf(placeText(name, known), known);
        // Al empezar la línea, sin nada que lo marque, lo que no se reconoce cuenta como un lugar solo si está escrito como un nombre ("Es para Pueblo Desconocido").
        // "es para hoy", "es para un jarabe de 200 ml" no dicen nada del destino.
        if (area !== null || person || marked || corrects || (/^\p{Lu}/u.test(name) && name.split(/\s+/).length <= 3 && !/\d/.test(name))) { said = { area, elsewhere: true }; continue; }
      }
    }
    const again = AGAIN.exec(line);
    const area = areaOf(shippingPlace(line, known), known) ?? (again === null ? null : areaOf(placeText(again[1], known), known));
    // Una corrección a un lugar que no se reconoce ("perdón, es en Pueblo Desconocido") también deja sin efecto lo anterior.
    if (area !== null) said = { area, elsewhere: false };
    else if (corrects && again !== null && shippingPlace(line, known)?.kind !== "address") said = { area: null, elsewhere: true };
  }
  return said;
}

/** El último barrio o localidad que dijo para el envío, entre esos mensajes del cliente (del más viejo al más nuevo). */
export function destinationArea(texts: readonly string[], known: readonly string[] = []): string | null {
  let area: string | null = null;
  for (const text of texts) {
    const said = areaSaid(text, known);
    if (said.elsewhere || said.area !== null) area = said.area;
  }
  return area;
}

/** La calle sola, con el barrio que ya había dicho. Una dirección que ya trae su localidad, o un barrio, quedan como están. */
export function withArea(place: PlaceText | null, area: string | null): PlaceText | null {
  if (place === null || area === null || place.kind !== "address" || place.locality !== undefined) return place;
  return { text: `${place.text}, ${area}`, kind: "address", locality: area };
}
