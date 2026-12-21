/**
 * El costo del envío calculado por el código (Dirección, 18/12).
 *
 * Con el servicio de mapas prendido y la hoja "Zonas de envío" cargada, una consulta por el costo de
 * un envío la contesta el código: ubica la dirección, busca la zona y la sucursal de salida, mide la
 * distancia y lee la tarifa de la planilla. El importe lo escribe el código, nunca el modelo. Sin el
 * servicio de mapas todo sigue como antes: se pide la dirección y el costo lo confirma una persona.
 *
 * La distancia, cuando el servicio no da el recorrido en auto, es la línea recta desde la sucursal de
 * salida. El recorrido siempre es igual o más largo, y pocas veces pasa de una vez y media la línea
 * recta. Por eso el importe se dice solo cuando es seguro: hasta el límite dividido por ese factor es
 * el "importe hasta"; desde el límite, el "importe más". En el medio no se sabe de qué lado cae, y lo
 * confirma una persona. Esas consultas quedan con un motivo propio, para poder contarlas.
 *
 * La dirección no sale de acá: ni la respuesta, ni la decisión, ni la nota la repiten. PURO.
 */
import { answersLaterText, outOfHoursText } from "./call-center-hours";
import { areaKey, isCityLocality, isPublicPlace, searchArea } from "./geo-areas";
import { PLACE_ASKS, namesRecipient, placeText, streetOf, type PlaceAsk, type PlaceText } from "./geo-place";
import type { DeliveryZone } from "./geo";
import type { DeliveryInfo } from "./geo-locate";
import type { AnswerWhen } from "./redacted-closing";

/** El recorrido en auto contra la línea recta: pocas veces lo pasa. Con este factor se decide qué es seguro. */
export const STRAIGHT_FACTOR = 1.5;

export const SHIPPING_ASK_STREET = "Pasame tu calle y altura, o una esquina, y te digo el costo.";
/** Contestó con un barrio o un lugar de referencia: se le pide una vez más. */
export const SHIPPING_ASK_STREET_AGAIN = "Para decirte el costo necesito la calle y la altura, o una esquina.";
/** La dirección no se ubica, o hay más de una igual: se le pregunta una vez. */
export const SHIPPING_ASK_LOCALITY = `${PLACE_ASKS.locality} Así te digo el costo.`;
/** Con el barrio o la localidad sigue habiendo más de una: una pregunta más concreta, una vez. Nombra "calle y altura": lo que conteste se reemplaza entero antes de llegar al modelo (pii-filter.ts). */
export const SHIPPING_ASK_CROSS = "Hay más de un lugar con esa calle y altura. ¿Entre qué calles queda?";
export const SHIPPING_FREE_TEXT = "El envío a esa dirección es sin cargo.";
const FARE_START = "El envío a esa dirección sale $";
export const fareText = (fare: number): string => `${FARE_START}${fare.toLocaleString("es-AR")}.`;
/** ¿Ese texto del agente le dice cuánto sale el envío a su dirección (un importe, o que es sin cargo)? */
export const saysFare = (text: string | null): boolean => text !== null && (text.includes(FARE_START) || text.includes(SHIPPING_FREE_TEXT));
/** Con estos empieza lo que el código le dice cuando el costo lo confirma una persona. */
const TO_PERSON = "El costo del envío a esa dirección te lo confirma un compañero.";
const OUTSIDE_TO_PERSON = "A esa dirección el envío te lo confirma un compañero.";
const zoneToPerson = (zone: string): string => `En ${zone} el costo te lo confirma un compañero.`;
/** ¿Ese texto del agente le pide la dirección para decirle el costo? */
export const asksFarePlace = (text: string | null): boolean => text !== null && (text.includes(SHIPPING_ASK_STREET) || text.includes(SHIPPING_ASK_STREET.charAt(0).toLowerCase() + SHIPPING_ASK_STREET.slice(1))
  || text.includes(SHIPPING_ASK_STREET_AGAIN) || text.includes(SHIPPING_ASK_LOCALITY) || text.includes(SHIPPING_ASK_CROSS));
/** ¿Ese texto del agente es una respuesta de este cálculo? Para la revalidación y para no leerlo como otra cosa. */
export const isFareToPerson = (text: string): boolean => text.startsWith(TO_PERSON) || text.startsWith(OUTSIDE_TO_PERSON) || /^En .{1,80} el costo te lo confirma un compañero\./.test(text);

export type PersonWhy = "duda" | "sin_tarifa" | "sin_distancia" | "fuera_de_zona" | "no_ubicada" | "ambigua" | "sin_servicio";
export type FareOutcome =
  | { kind: "fare"; fare: number }
  | { kind: "free" }
  | { kind: "ask"; ask: PlaceAsk | "cross" }
  | { kind: "person"; why: PersonWhy; zone: string | null };

/**
 * Fuera de horario va el aviso completo, una vez; con el aviso ya dicho (`noticeSaid`), cuándo se le responde.
 * `zone`: se nombra solo cuando la zona no tiene tarifa cargada.
 */
export function toPersonText(to: { why: PersonWhy; zone: string | null }, when: AnswerWhen, noticeSaid: boolean): string {
  const text = to.why === "fuera_de_zona" ? OUTSIDE_TO_PERSON : to.why === "sin_tarifa" && to.zone !== null ? zoneToPerson(to.zone) : TO_PERSON;
  return when.kind === "closed" ? `${text} ${noticeSaid ? answersLaterText(when.resumes) : outOfHoursText(when.resumes)}` : text;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
/** La tarifa con la distancia en línea recta. `doubt`: entre lo seguro de un lado y del otro. El redondeo es para mostrar. */
export function straightQuote(straightKm: number, zone: DeliveryZone): { km: number; fare: number | null; doubt: boolean } {
  const km = round1(straightKm);
  if (zone.fare === null) return { km, fare: null, doubt: false };
  if (straightKm >= zone.fare.limitKm) return { km, fare: zone.fare.beyond, doubt: false };
  if (straightKm * STRAIGHT_FACTOR <= zone.fare.limitKm + 1e-9) return { km, fare: zone.fare.upTo, doubt: false };
  return { km, fare: null, doubt: true };
}

/** ¿La zona es toda de CABA? Con el plan anticonceptivos, ahí el envío es sin cargo. */
export const isCityZone = (zone: DeliveryZone | undefined): boolean => zone !== undefined && zone.localities.length > 0
  // "CABA", o un barrio porteño de la lista pública: una zona puede estar cargada por barrios.
  && zone.localities.every((l) => areaKey(l) === "caba" || ((isPublicPlace(l) || isCityLocality(l)) && searchArea(l).province === "02"));

/**
 * Qué se hace con lo que dio el cálculo. `plan`: consulta con el plan de envío sin cargo. `cityZone`: la zona
 * es toda de CABA. `askedLocality`: ya se le preguntó el barrio o la localidad en esta consulta. `hasLocality`: la dijo
 * con la dirección. `askedCross`: ya se le preguntó entre qué calles queda.
 */
export function fareOutcome(info: DeliveryInfo | null, ctx: { plan: boolean; cityZone: boolean; askedLocality: boolean; hasLocality?: boolean; askedCross?: boolean }): FareOutcome {
  if (info === null) return { kind: "person", why: "no_ubicada", zone: null };
  // Más de un lugar con esa dirección: primero el barrio; si con el barrio sigue, entre qué calles; después, una persona.
  if (info.result === "ambigua") return !ctx.askedLocality && ctx.hasLocality !== true ? { kind: "ask", ask: "locality" } : ctx.askedCross !== true ? { kind: "ask", ask: "cross" } : { kind: "person", why: "ambigua", zone: null };
  if (info.result === "no_ubicada") return ctx.askedLocality || ctx.askedCross === true ? { kind: "person", why: info.result, zone: null } : { kind: "ask", ask: "locality" };
  if (info.result === "fuera_de_zona" || info.result === "sin_servicio") return { kind: "person", why: info.result, zone: null };
  // Con el plan, dentro de CABA no hay importe que decir ni que confirmar.
  if (ctx.plan && ctx.cityZone) return { kind: "free" };
  if (info.result === "ok" && info.fare !== null) return { kind: "fare", fare: info.fare };
  return { kind: "person", why: info.result === "ok" ? "sin_tarifa" : info.result, zone: info.zone };
}

/** El punto de una abreviatura ("V. Urquiza", "Cap. Fed.") no termina la oración. */
const SENTENCES = /[?¿!¡\n]+|(?<!(?<![\p{L}\d])(?:v|va|pque|pq|pto|gral|grl|cap|fed|av|avda|sta|sto|dr))\.(?=\s|$)/iu;
/** Lo que sigue a "envío a", "llegan hasta", "vivo en", "vive en" (quien lo recibe): ahí está el lugar. */
const TO = /(?<!\p{L})(?:env[ií]os?|delivery|domicilio|llegan|llegar|env[ií]an|enviar|mandan|mandar|llevan|llevar|entregan|entregar|reparten|estoy|estamos|vivo|vivimos|vive|viven)\s+(?:a|al|hasta|en)\s+(.+)$/iu;
/** "Es para…", "envío para…": puede seguir un producto ("para ibuprofeno 600"). Vale solo si lo que sigue empieza como una calle. */
const FOR = /(?<!\p{L})(?:para|por)\s+((?:la\s+)?(?:calle|avenida|avda?\.?|av\.?|pasaje|pje\.?|boulevard|bulevar|bv\.?|diagonal|diag\.?)\s+.+)$/iu;
/** Una oración que habla de un envío "para" o "de" algo, o que nombra una presentación: lo que trae es un producto, no una dirección. */
const OF_PRODUCT = /(?<!\p{L})(?:(?:env[ií]os?|delivery)\s+(?:para|de|del|por)|es\s+para|ser[ií]a\s+para|son\s+para)\s+(?!(?:la\s+)?(?:calle|avenida|avda?\.?|av\.?|pasaje|pje\.?|boulevard|bulevar|bv\.?|diagonal|diag\.?)(?!\p{L}))/iu;
/**
 * El lugar de una consulta de envío. La pregunta y la dirección pueden venir en el mismo mensaje
 * ("¿cuánto sale el envío a Calle Inventada 1234?"): se busca oración por oración. Una dirección gana a un barrio.
 */
export function shippingPlace(text: string, known: readonly string[] = []): PlaceText | null {
  let area: PlaceText | null = null;
  // Se lee oración por oración, y quien lo recibe puede estar en otra («Es para mi hermana. Calle…, Pilar»): cada lectura lo sabe.
  const recipient = namesRecipient(text);
  // De lo último a lo primero: si corrige la dirección ("perdón, es…"), vale la última.
  const lines = text.split(/\n+/).map((part) => part.trim()).filter((part) => part !== "");
  for (let at = lines.length - 1; at >= 0; at--) {
    const line = lines[at];
    const whole = OF_PRODUCT.test(line) ? null : placeText(line, known, recipient);
    if (whole?.kind === "address") {
      // La localidad puede venir en el mensaje siguiente («Calle…» y, aparte, «Municipio Desconocido»): se lee con lo que escribió después,
      // para que una localidad que no se reconoce no quede como si no la hubiera dicho.
      const later = at < lines.length - 1 && whole.locality === undefined && whole.unsure !== true ? placeText(lines.slice(at).join("\n"), known, recipient) : null;
      return later !== null && later.kind === "address" && streetOf(later) === whole.text ? later : whole;
    }
    if (whole !== null && area === null) area = whole;
    for (const sentence of line.split(SENTENCES).map((part) => part.trim()).filter((part) => part !== "").reverse()) {
      for (const candidate of [TO.exec(sentence)?.[1] ?? null, FOR.exec(sentence)?.[1] ?? null, OF_PRODUCT.test(sentence) ? null : sentence]) {
        const place = candidate === null ? null : placeText(candidate, known, recipient);
        if (place?.kind === "address") return place;
        if (place !== null && area === null) area = place;
      }
    }
  }
  return area;
}
