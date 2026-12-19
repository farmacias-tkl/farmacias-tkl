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

/**
 * El barrio o la localidad que nombra ese mensaje del cliente para el envío. `elsewhere`: dijo que
 * el envío va a otro lado que donde está; si ese lado no se reconoce, `area` es `null` y lo que
 * había dicho antes deja de valer.
 */
export function areaSaid(text: string, known: readonly string[] = []): { area: string | null; elsewhere: boolean } {
  let area: string | null = null;
  for (const line of text.split(/\n+/).map((part) => part.trim()).filter((part) => part !== "")) {
    const other = ELSEWHERE.exec(line);
    if (other !== null && /(?<!\p{L})(?:pero|aunque|env[ií]o|pedido)(?!\p{L})/iu.test(line.slice(0, other.index + other[0].length - other[1].length))) {
      return { area: areaOf(placeText(other[1].trim(), known), known), elsewhere: true };
    }
    const again = AGAIN.exec(line);
    area = areaOf(shippingPlace(line, known), known) ?? (again === null ? null : areaOf(placeText(again[1], known), known)) ?? area;
  }
  return { area, elsewhere: false };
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
