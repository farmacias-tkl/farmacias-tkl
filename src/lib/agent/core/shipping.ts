/**
 * Las consultas de envío (Dirección, 17/12).
 *
 * Una consulta general (si hacen envíos, a dónde, cuánto sale), sin un pedido en curso, la contesta
 * el código: dice las zonas y pide la dirección. Nunca dice el costo. Cuando el cliente pasa la
 * dirección, la conversación pasa a una persona con el motivo "consulta de costo de envío".
 *
 * Lo demás de un envío sigue pasando a una persona sin texto: cuándo llega un pedido ya hecho
 * ("envío en curso"), y lo que el texto no contesta (un día, el interior, otra pregunta en el mismo
 * mensaje). Ante la duda no se dice que sí.
 *
 * Las expresiones de la compuerta 14 son las de gate-patterns.ts; estas deciden qué clase de
 * consulta es. PURO.
 */
import { SHIPPING_QUERY_PATTERNS } from "./gate-patterns";
import { withoutDates, withoutDays } from "./asked-day";
import { isClosingOnly } from "./closing";
import { placeText } from "./geo-place";
import { isGreetingOnly } from "./greeting";
import { asksNearness } from "./nearness";
import { planShippingText } from "./plans";
import { PRICE_ASK_TEXT, readPriceTurn } from "./price-inquiry";
import { asksFarePlace, saysFare, SHIPPING_ASK_STREET } from "./shipping-fare";
import { asksClinical, insistsInText, matterInText } from "./operator-matters";
import { asksForProduct, compiled } from "./text-rules";
import type { ConversationSnapshot, SnapshotMessage } from "./types";

/** Con esto termina la respuesta: sirve para saber que ya se le pidió la dirección. */
export const SHIPPING_ASK_ADDRESS_START = "Pasame tu dirección";
export const SHIPPING_ASK_ADDRESS = `${SHIPPING_ASK_ADDRESS_START} y un compañero te confirma el costo en breve.`;
export const NO_SHIPPING_DAYS_TEXT = "Domingos y feriados no hay envíos.";
/** Las zonas mientras la hoja "Zonas de envío" no esté cargada. */
export const DEFAULT_SHIPPING_ZONES: readonly string[] = ["CABA", "Munro", "San Miguel"];
/** `plan`: con qué plan de envío sin cargo consulta, si es uno. */
/** Con esto empieza la respuesta que dice el alcance: sirve para saber que ya se le dijo. */
export const SHIPPING_COVERAGE_START = "hacemos envíos a";
/** `to`: el barrio o la localidad que nombró, si ahí hay envíos con seguridad (19/12): se le contesta por ese lugar, sin la lista entera. */
const coverageText = (zones: readonly string[], to: string | null): string => (to !== null ? `Sí, ${SHIPPING_COVERAGE_START} ${to}.`
  : `Sí, ${SHIPPING_COVERAGE_START} domicilio en ${zones.length === 1 ? zones[0] : `${zones.slice(0, -1).join(", ")} y ${zones[zones.length - 1]}`}.`);
export const shippingInfoText = (zones: readonly string[], plan: string | null = null, byCode = false, to: string | null = null): string => byCode
  // Con el costo calculado por el código (18/12): se le pide la calle y la altura, y el costo se lo dice el agente.
  ? `${plan === null ? `${coverageText(zones, to)} ${SHIPPING_ASK_STREET}` : planStreetText(plan)}`
  :
  `${coverageText(zones, plan === null ? to : null)} ${plan === null ? SHIPPING_ASK_ADDRESS : `${planAddressText(plan)}${SHIPPING_ASK_ADDRESS.slice(SHIPPING_ASK_ADDRESS_START.length)}`}`;

/** Con el plan y el costo calculado por el código: el beneficio en CABA y, para afuera, la calle y la altura. Sin prometer a nadie por el costo. */
export function planStreetText(plan: string): string { return `${planShippingText(plan)} Si es fuera de CABA, ${SHIPPING_ASK_STREET.charAt(0).toLowerCase()}${SHIPPING_ASK_STREET.slice(1)}`; }
/** Con el plan anticonceptivos (17/12): dentro de CABA no hay costo que confirmar; afuera, como cualquier envío. */
export const planAddressText = (plan: string): string => `${planShippingText(plan)} Si es fuera de CABA, ${SHIPPING_ASK_ADDRESS_START.charAt(0).toLowerCase()}${SHIPPING_ASK_ADDRESS_START.slice(1)}`;
/** En un pedido: la dirección se le pide aparte. */
export const planOrderShippingText = (plan: string): string => `${planShippingText(plan)} Si es fuera de CABA, un compañero te confirma el costo.`;

export type ShippingReason = "SHIPPING_COST" | "SHIPPING_IN_PROGRESS" | "SHIPPING_QUERY";

const L = "\\p{L}";
const word = (source: string) => new RegExp(`(?<![${L}\\p{Nd}])(?:${source})(?![${L}\\p{Nd}])`, "iu");
const SHIPPING = "(?:env[ií]os?|delivery)";
const PRICE_VERB = "(?:sale|salen|saldr[ií]a|cuestan?|costar[ií]a|valen?|cobran|est[aá]n?|es|ser[ií]a)";

/** El costo del envío, dicho pegado al envío: "¿cuánto sale el ibuprofeno con envío?" no lo es. */
const SHIPPING_COST = word(
  `cu[aá]nto (?:me |nos )?${PRICE_VERB} (?:(?:el|los|un|hacer|por|de|mandar|con) ){0,2}${SHIPPING}(?: a domicilio)?`
  + `|(?:costo|precio|valor|tarifa)s? (?:(?:tiene|tienen|es|para|por) )?(?:del?|de los|el|los) ${SHIPPING}(?: a domicilio)?`
  + `|${SHIPPING}(?: a domicilio)?,? (?:cu[aá]nto ${PRICE_VERB}|qu[eé] (?:costo|precio|valor) tienen?)`
  + `|cobran (?:el |los |por el |por los )?${SHIPPING}`);
/** ¿Pregunta cuánto sale el envío, con esas palabras? */
export const asksShippingCost = (text: string): boolean => SHIPPING_COST.test(text);
/** ¿Es esa pregunta y nada más? "¿Cuánto sale el envío y puedo pagar con tarjeta?" trae otra pegada. */
export const asksOnlyShippingCost = (text: string): boolean => SHIPPING_COST.test(text)
  && text.replace(SHIPPING_COST, " ").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().split(/[^a-z0-9]+/).every((w) => w === "" || FILLER.has(w));
/** "¿Y cuánto sale?", sin decir qué: es el del envío solo si se venía hablando del envío. */
const ONLY_PRICE = new RegExp(`^\\s*(?:y\\s+)?(?:(?:a\\s+)?cu[aá]n?to\\s+(?:me\\s+|nos\\s+)?${PRICE_VERB}|(?:q|qu[eé])\\s+(?:sale|salen|valen?|cuestan?|cobran|(?:costo|precio|valor)\\s+tienen?))\\s*$`, "iu");
/** Si hacen envíos y a dónde. */
const SHIPPING_REACH = word(
  `(?:hacen|tienen|hay|realizan|hac[eé]s|ten[eé]s) (?:el |un )?(?:${SHIPPING}|repartos?|entregas)(?: a domicilio)?`
  + "|(?:hacen |pueden )?(?:llegan|env[ií]an|mandan|llevan|reparten|entregan|llegar|enviar|mandar|entregar) (?:a|hasta|en) "
  + "(?!(?:el d[ií]a|cu[aá]nt[oa]|qu[eé]|hacer|alguien|una? |buscar|retirar|tiempo|horario|las? \\d|mi (?!casa|domicilio|zona|barrio|localidad|direcci[oó]n)))[\\p{L}\\p{Nd}]+"
  + "|zonas? de (?:env[ií]os?|entrega|reparto)"
  + `|(?:hasta|a|en) (?:d[oó]nde|qu[eé] (?:zonas?|barrios?|lugares|localidades)) (?:hacen |tienen |realizan )?(?:${SHIPPING}|llegan|env[ií]an|mandan|reparten|entregan|llevan)(?: a domicilio)?`);

/** Con una de estas palabras la pregunta tiene algo que el texto no contesta: un día, el interior, otro tema. */
const BEYOND = word(
  // "¿Es gratis?": la respuesta empieza con "Sí", y se leería como que lo es.
  "gratis|gratuit[oa]s?|sin cargo|bonificad[oa]s?|tienen? (?:alg[uú]n )?(?:costo|cargo)|hoy|ahora|ma[nñ]ana|tarde|noche|d[ií]as?|horas?|horarios?|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bados?|domingos?|feriados?|cu[aá]ndo|demoran?|tardan?|r[aá]pido|urgente|express"
  + "|interior|exterior|pa[ií]s|provincias?|internacional(?:es)?|correo|encomiendas?"
  + "|abren|abierto|cierran|atienden|obras? sociales|obra social|prepaga|descuentos?|promos?|promoci[oó]n(?:es)?|stock|retiro|retir[a-záéíóú]+|turnos?|recetas?|psicotr[oó]picos?|heladera|fr[ií]o"
  + "|vacun[a-záéíóú]+|inyec[a-záéíóú]+|inyectables?|presi[oó]n|laboratorio|an[aá]lisis|mi pedido|el pedido|mi compra|m[ií]nimo|monto|pagar|pago|tarjeta|efectivo|seguimiento|factura|ticket|e-?mail|mail|whatsapp|sucursal(?:es)?|no");
/** "Envíos de…" algo en particular. */
const OF_SOMETHING = new RegExp(`${SHIPPING} de (?!(?:los |las )?(?:medicamentos?|remedios?|productos?)(?![${L}]))`, "iu");
/** Lo que puede acompañar a la consulta sin cambiarla: un saludo, "quería saber si", "soy de Palermo". */
const FILLER = new Set(("hola buenas buenos buen dia dias tarde tardes noche noches como estas estan va andas andan todo bien que tal queria quisiera quiero consultar consultarte consultarles preguntar preguntarte "
  + "saber si el los la las cual es cuales son ustedes uds vos disculpa disculpen disculpame perdon una un consulta consultita pregunta por favor porfa y o me podrias podrian decir decirme dirias dirian necesito necesitaria gracias muchas te les hago para a ver "
  + "tambien ademas farmacia tkl ok dale ah bueno genial").split(" "));
const LIVES = /(?<!\p{L})(?:soy de|vivo en|estoy en|estamos en|somos de|es para|ser[ií]a para)(?:\s+[\p{L}.]+){1,5}[\s,]*$/iu;
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const isFiller = (text: string): boolean => {
  const t = text.trim();
  const only = (part: string) => fold(part).split(/[^a-z0-9]+/).every((w) => w === "" || FILLER.has(w));
  const lives = LIVES.exec(t);
  return only(t) || isGreetingOnly(t) || isClosingOnly(t) || (lives !== null && only(t.slice(0, lives.index)) && !BEYOND.test(t));
};

/** Dónde está y a dónde va el envío, dicho junto con la consulta. */
const ELSEWHERE = /(?<!\p{L})(?:estoy|estamos|vivo|soy|somos)\s+(?:en|de)\s+(?:[\p{L}.]+\s+){1,4}?(?:pero|aunque)\s+(?:(?:el|lo\s+del)\s+(?:env[ií]o|pedido)\s+)?(?:es|ser[ií]a|va|ir[ií]a)\s+(?:para|a)\s+[\p{L}.]+(?:\s+[\p{L}.]+){0,3}?\s*(?=,|$)/iu;
const SENTENCES = /[.;?!¿¡\n]+/;
const patterns = { cost: SHIPPING_QUERY_PATTERNS.COSTO.map(compiled), reach: SHIPPING_QUERY_PATTERNS.ALCANCE.map(compiled), when: SHIPPING_QUERY_PATTERNS.PLAZO.map(compiled) };
const some = (rx: readonly RegExp[], text: string) => rx.some((r) => r.test(text));
/** Lo que sigue a la consulta: un lugar, algo de relleno o "y cuánto sale". Con otra pregunta detrás ("¿y qué dosis…?"), no es solo la consulta. */
const ANOTHER = word("qu[eé]|cu[aá]l(?:es)?|cu[aá]nt[oa]s?|d[oó]nde|c[oó]mo|qui[eé]n|si|tengo|tienen|ten[eé]s|hay|hacen|puedo|pueden|venden|aceptan|trabajan|necesito|quiero|busco");
const isPlaceOrFiller = (text: string): boolean => text.split(/,|\s+[yo]\s+/u).every((part) => {
  const t = part.trim().replace(/^y\s+/iu, "");
  return t === "" || ONLY_PRICE.test(t) || isFiller(t) || (t.split(/\s+/).length <= 5 && !ANOTHER.test(t) && !asksClinical(t) && matterInText(t) === null && !insistsInText(t));
});

/** Una consulta general, entera: lo que la rodea no agrega nada que haya que contestar. */
function isGeneralSentence(written: string, talkingOfShipping: boolean, daysAnswered?: (sentence: string) => boolean): boolean {
  // El día por el que pregunta, si es uno de los que el código sabe contestar, no saca la consulta de acá. "¿Hasta qué hora…?" de ese día, tampoco.
  const whole = daysAnswered?.(written) === true ? withoutDays(written).replace(/(?<!\p{L})(?:hasta|a|en)\s+qu[eé]\s+hora(?:rio)?s?(?!\p{L})/giu, " ").replace(/\s+/g, " ") : written;
  // "Estoy en Belgrano pero el envío es para Villa Ficticia": dice a dónde va, no pregunta otra cosa (19/12).
  const sentence = whole.replace(ELSEWHERE, " ");
  if (BEYOND.test(sentence) || OF_SOMETHING.test(sentence) || some(patterns.when, sentence)) return false;
  if (ONLY_PRICE.test(sentence)) return talkingOfShipping;
  const found = [SHIPPING_REACH.exec(sentence), SHIPPING_COST.exec(sentence)].filter((m) => m !== null).sort((a, b) => a.index - b.index);
  if (found.length === 0 || !isFiller(sentence.slice(0, found[0].index))) return false;
  const end = Math.max(...found.map((m) => m.index + m[0].length));
  return isPlaceOrFiller(sentence.slice(found[0].index + found[0][0].length, found[found.length - 1].index)) && isPlaceOrFiller(sentence.slice(end));
}
const asksReach = (sentence: string) => SHIPPING_REACH.test(sentence) || some(patterns.reach, sentence);

/** ¿Ese texto pregunta por un envío? Las palabras de la compuerta 14, y el costo dicho de otra forma ("¿cuánto valen los envíos?"). */
export const asksShipping = (text: string): boolean => some([...patterns.cost, ...patterns.reach, ...patterns.when], text)
  || text.split(SENTENCES).some((sentence) => isGeneralSentence(sentence, false));

const SAYS_PRICE = new RegExp(`cu[aá]nto\\s+(?:me\\s+|nos\\s+)?${PRICE_VERB}(?!${L})|(?<!${L})(?:costo|precio|valor|gratis|sin cargo|bonificado)(?!${L})`, "iu");
const SAYS_SHIPPING = new RegExp(`(?<!${L})(?:${SHIPPING}|cadete|moto|reparto)(?!${L})`, "iu");
const ONLY_PRICE_TO = new RegExp(`^\\s*(?:y\\s+)?cu[aá]nto\\s+(?:me\\s+|nos\\s+)?${PRICE_VERB}(?:\\s+(?:a|hasta)\\s.*)?\\s*$`, "iu");
/** "Cuánto tarda el envío", "¿en cuánto entregan?": pregunta en general, no por un pedido que ya hizo. */
const GENERIC_WHEN = new RegExp(`(?<!${L})(?:el|los|un|cada|por) ${SHIPPING}|${SHIPPING}s? (?:tarda|demora)|(?<!${L})entregan(?!${L})`, "iu");
const OWN_ORDER = word(`(?:mi|el|nuestro|un) pedido|(?:mi|la) compra|mi ${SHIPPING}|lo que (?:ped[ií]|compr[eé])|(?:ya )?(?:ped[ií]|compr[eé]|encargu[eé])`);

/** "Si lo compro mañana, ¿cuándo llega?": todavía no lo pidió. */
const IF_BOUGHT = word("si (?:(?:yo|lo|la|los|las|te|les|hoy|ahora|ma[nñ]ana) )*(?:compro|pido|encargo|compr[aá]ramos|hago (?:el|un) pedido|hago la compra|pago)");

/**
 * El motivo con que ve el operador una consulta de envío. Se lee oración por oración y vale la
 * última: el precio de un producto al lado de "¿hacen envíos?" no es el del envío, y "¿y cuánto
 * sale?", sin decir qué, después de hablar del envío, sí. La consulta general (si hacen, a dónde)
 * es también una consulta de costo: es lo que le va a confirmar una persona.
 */
export function shippingReason(texts: readonly string[]): ShippingReason {
  let reason: ShippingReason = "SHIPPING_QUERY";
  for (const { sentence, notYet } of texts.flatMap((t) => t.split(/[.,;?!¿¡\n]+/).map((sentence) => ({ sentence, notYet: IF_BOUGHT.test(t) })))) {
    if (some(patterns.when, sentence)) reason = notYet ? "SHIPPING_QUERY" : GENERIC_WHEN.test(sentence) && !OWN_ORDER.test(sentence) ? "SHIPPING_QUERY" : "SHIPPING_IN_PROGRESS";
    else if (ONLY_PRICE_TO.test(sentence) || (SAYS_PRICE.test(sentence) && SAYS_SHIPPING.test(sentence))) reason = "SHIPPING_COST";
    else if (SHIPPING_REACH.test(sentence)) reason = "SHIPPING_COST";
    else if (asksReach(sentence)) reason = "SHIPPING_QUERY";
  }
  return reason;
}

/** ¿Alguna de las cosas que preguntó es de un envío en curso? `shippingReason` se queda con la última; acá alcanza con una. */
export const saysInProgress = (texts: readonly string[]): boolean => texts.some((t) => !IF_BOUGHT.test(t) && t.split(/[.,;?!¿¡\n]+/).some((sentence) => shippingReason([sentence]) === "SHIPPING_IN_PROGRESS"));

/** Lo que el cliente escribió en este tramo, con su posición. */
const customerSaid = (s: ConversationSnapshot) => s.messages.flatMap((m, index) =>
  (m.author === "customer" && !m.isInternalNote && m.text !== null && (s.segmentStartAt === null || m.at >= s.segmentStartAt) ? [{ index, text: m.text }] : []));
/** La posición de la respuesta del agente que pidió la dirección, en este tramo; -1 si no la hubo. */
function askedAddressAt(s: ConversationSnapshot): number {
  for (let i = s.messages.length - 1; i >= 0 && (s.segmentStartAt === null || s.messages[i].at >= s.segmentStartAt); i--) if (asksShippingAddress(s.messages[i])) return i;
  return -1;
}
/** El pedido de la dirección como lo escribe el código: el de siempre, y los dos cierres del modo redactado (redacted-closing.ts). */
const ASKED_ADDRESS = new RegExp(`${SHIPPING_ASK_ADDRESS_START} y (?:un compañero te confirma el costo|te confirma también el costo del envío)(?: en breve| apenas retomemos|\\.)`, "i");
export const asksShippingAddress = (m: SnapshotMessage): boolean => m.author === "agent" && !m.isInternalNote && m.text !== null && (ASKED_ADDRESS.test(m.text) || asksFarePlace(m.text));

const ASKS = /[?¿]|^\s*(?:(?:hola|buenas|gracias|y|ok|dale)[\s,.!]+)*(?:(?:a|hasta|desde|en|de|con|por)\s+)?(?:qu[eé]|cu[aá]l(?:es)?|cu[aá]ndo|cu[aá]nt[oa]s?|d[oó]nde|c[oó]mo|qui[eé]n|tienen|hacen|aceptan|trabajan|atienden|abren|cierran|hay)(?!\p{L})/iu;
const NOT_YET = word("todav[ií]a no|no (?:la |lo |te )?(?:s[eé]|tengo|paso|digo|quiero|hace falta)|despu[eé]s te (?:la |lo )?(?:paso|digo|mando)|ahora te (?:la |lo )?(?:paso|digo|mando)|lo (?:pienso|veo)|nada");
/** ¿Ese texto trae una dirección? Una calle con altura, o una esquina. */
export const bringsAddress = (written: string): boolean => { const text = withoutDates(written); return placeText(text)?.kind === "address" || /\p{L}{3,}[^\d?]{0,12}\s\d{2,5}(?!\d)/u.test(text); };

/** Después de que el agente le pidió la dirección para el envío: ¿la pasó, o contestó con un lugar? */
export function answersShippingAddress(s: ConversationSnapshot): boolean {
  const asked = askedAddressAt(s);
  if (asked === -1) return false;
  const run = customerSaid(s).filter((m) => m.index > asked);
  // Lo que contestó enseguida: todo lo que no sea una pregunta, un cierre, un asunto para una persona o un pedido.
  const next = s.messages.findIndex((m, i) => i > asked && m.author !== "customer" && !m.isInternalNote);
  return run.some(({ index, text }) => {
    if (asksForProduct([s.messages[index]], null) || matterInText(text) !== null || insistsInText(text)) return false;
    // Una pregunta nueva por la sucursal más cercana no contesta la dirección del envío, aunque traiga una calle (segunda pasada, 22/12).
    if (asksNearness(text) && !asksShipping(text)) return false;
    if (bringsAddress(text)) return true;
    return (next === -1 || index < next) && text.trim() !== "" && !ASKS.test(text) && !NOT_YET.test(text) && !isGreetingOnly(text) && !isClosingOnly(text);
  });
}

/** Lo que preguntó de un envío y sigue pendiente: todo lo del tramo, o lo de después de la respuesta que le pidió la dirección. */
export const shippingSaid = (s: ConversationSnapshot): string[] => { const asked = askedAddressAt(s); return customerSaid(s).filter((m) => m.index > asked).map((m) => m.text); };

/**
 * ¿Lo que está sin contestar es una consulta general de envío, y nada más? Es lo que contesta el
 * código. Con una dirección en la misma consulta, con otra pregunta, o si ya se le contestó, no.
 * `daysAnswered`: si los días que nombra esa oración son de los que el código sabe contestar.
 */
export function isGeneralShippingTurn(s: ConversationSnapshot, daysAnswered?: (sentence: string) => boolean): boolean {
  if (askedAddressAt(s) !== -1) return false;
  let from = s.messages.length;
  while (from > 0 && (s.messages[from - 1].author === "customer" || s.messages[from - 1].isInternalNote)) from--;
  const turn = s.messages.slice(from).filter((m) => !m.isInternalNote);
  if (turn.length === 0 || turn.some((m) => m.text === null || m.attachment !== null)) return false;
  // Algo del envío que quedó de antes en este tramo, y no es esta consulta, sigue siendo de una persona.
  if (customerSaid(s).some((m) => m.index < from && asksShipping(m.text))) return false;
  let general = false;
  for (const sentence of turn.flatMap((m) => (m.text as string).split(SENTENCES))) {
    if (isGeneralSentence(sentence, general, daysAnswered)) general = true;
    else if (!isFiller(sentence)) return false;
  }
  return general && !turn.some((m) => bringsAddress(m.text as string));
}

/** Lo último que escribió el cliente sin que nadie le conteste, y lo público de antes: todo de este tramo. Lo de un tramo que cerró no cuenta. */
function lastRun(s: ConversationSnapshot): { turn: SnapshotMessage[]; before: SnapshotMessage[] } {
  const visible = s.messages.filter((m) => !m.isInternalNote && (s.segmentStartAt === null || m.at >= s.segmentStartAt));
  let from = visible.length;
  while (from > 0 && visible[from - 1].author === "customer") from--;
  return { turn: visible.slice(from), before: visible.slice(0, from) };
}

/**
 * Ya se le dijo a dónde hay envíos, y ahora pregunta el costo y nada más ("¿y cuánto sale?", "Costo
 * del envío", "q valen?") (19/12): es la misma consulta que sigue, no una nueva. Con el costo
 * calculado por el código se le pide la dirección, sin repetir el alcance.
 */
export function isShippingCostFollowUp(s: ConversationSnapshot): boolean {
  const { turn, before } = lastRun(s);
  if (turn.length === 0 || turn.some((m) => m.text === null || m.attachment !== null || bringsAddress(m.text))) return false;
  // Tiene que ser lo último que se le contestó: si después se habló de otra cosa (un precio, el importe ya dicho), «¿y cuánto sale?» ya no es esto.
  const previous = before[before.length - 1];
  if (previous === undefined || previous.author !== "agent" || previous.text === null || !previous.text.includes(SHIPPING_COVERAGE_START)) return false;
  let cost = false;
  for (const sentence of turn.flatMap((m) => (m.text as string).split(SENTENCES))) {
    if (!SHIPPING_REACH.test(sentence) && isGeneralSentence(sentence, true)) cost = true;
    else if (!isFiller(sentence)) return false;
  }
  return cost;
}

/**
 * «hacen envíos? cuando cobran?» (Dirección, 20/12): «cuando cobran» puede ser cuánto o cuándo. Se le
 * pregunta qué quiso decir, una vez, con el texto aprobado; y lo que contesta después, aunque sea
 * corto («el costo», «lo segundo»), se lee con esa pregunta. Todo sale de la conversación: el mensaje
 * del agente con la pregunta y lo que el cliente escribió después. «cuánto cobran», «cuánto sale» o
 * «qué costo tiene» son la pregunta por el costo y no pasan por acá.
 */
export const SHIPPING_WHEN_OR_COST_ASK = "¿Querés saber cuánto cuesta el envío o en qué momento se paga?";
export const SHIPPING_WHEN_OR_COST_TEXT = `Sí, hacemos envíos a domicilio. ${SHIPPING_WHEN_OR_COST_ASK}`;
export const SHIPPING_WHEN_OR_COST_GREETING = "¡Hola!";
const AMBIGUOUS_WHEN = new RegExp(`^\\s*(?:y\\s+)?cu[aá]ndo\\s+(?:me\\s+|nos\\s+|lo\\s+|se\\s+)?cobr(?:an|a|[aá]s)(?:\\s+(?:el|los|por\\s+el|por\\s+los)\\s+${SHIPPING})?\\s*$`, "iu");
/** Lo que puede rodear a la respuesta sin cambiarla: "quería saber", "por favor", "gracias". */
const ANSWER_FILLER = new Set("hola buenas si eso ok dale bueno gracias muchas por favor porfa queria quiero quisiera saber necesito consultar preguntar es era seria perdon disculpa ah".split(" "));
const SHIPPING_WORD = "(?:envio|envios|delivery)";
/** La respuesta entera, ya sin relleno, sin tildes ni signos: "el costo", "cuanto sale el envio", "lo primero". Con algo más ("el costo de la crema") no es esto. */
const COST_ANSWER = new RegExp(`^(?:(?:(?:el|del|lo del|lo de) )?(?:costos?|precio|valor|importe|tarifa)(?: (?:del?|de los|por el) ${SHIPPING_WORD})?`
  + `|cuanto (?:me |nos )?(?:sale|salen|saldria|cuesta|cuestan|costaria|vale|valen|cobran|es|seria|esta)(?: (?:el|los|un) ${SHIPPING_WORD})?`
  + `|que (?:costo|precio|valor) tienen?(?: (?:el|los) ${SHIPPING_WORD})?|(?:lo |el |la )?primer[oa](?: opcion)?|(?:la )?opcion (?:1|uno))$`);
const PAYMENT_ANSWER = new RegExp("^(?:(?:(?:el|del|lo del|lo de) )?(?:momento (?:del|de) )?pagos?|(?:el )?momento(?: en que se paga)?"
  + "|(?:en que momento|cuando) (?:se |lo |la |hay que |tengo que |debo )?(?:paga|pago|pagar|pagan|abona|abonar|abono)|(?:lo |el |la )?segund[oa](?: opcion)?|(?:la )?opcion (?:2|dos))$");
const GREETS = /^[\s¡!]*(?:hola+|holis|buenas|buen(?:os)?\s+d[ií]as?)(?!\p{L})/iu;
/** Una respuesta a esa pregunta es corta: con más que esto es otra consulta. */
const WHEN_OR_COST_ANSWER_MAX_WORDS = 14;
/** Esa parte del mensaje, sin tildes, signos ni relleno en las puntas. */
function answerCore(part: string): string {
  const words = fold(part).split(/[^a-z0-9]+/).filter((w) => w !== "");
  while (words.length > 0 && ANSWER_FILLER.has(words[0])) words.shift();
  while (words.length > 0 && ANSWER_FILLER.has(words[words.length - 1])) words.pop();
  return words.join(" ");
}

/**
 * Lo que contestó a la pregunta, parte por parte: la opción, la dirección (lo que queda de esa oración sin la opción) o relleno.
 * `null`: trae otra cosa, y no se adivina.
 */
function readAnswer(text: string): { cost: boolean; payment: boolean; address: string | null } | null {
  let cost = false, payment = false;
  const address: string[] = [];
  const option = (part: string): boolean => {
    const core = answerCore(part);
    if (COST_ANSWER.test(core)) cost = true;
    else if (PAYMENT_ANSWER.test(core)) payment = true;
    else return core === "";
    return true;
  };
  for (const sentence of text.split(SENTENCES)) {
    if (bringsAddress(sentence)) {
      // "El costo, es Calle Inventada 1234": la opción puede venir adelante de la dirección, separada por una coma. Al mapa va solo la dirección.
      const comma = sentence.indexOf(",");
      const head = comma === -1 ? "" : sentence.slice(0, comma);
      const own = head !== "" && !bringsAddress(head) && answerCore(head) !== "" && option(head);
      address.push((own ? sentence.slice(comma + 1) : sentence).trim().replace(/^(?:es|ser[ií]a|queda)\s+(?:en\s+)?/iu, ""));
      continue;
    }
    for (const part of sentence.split(",")) if (!option(part)) return null;
  }
  return { cost, payment, address: address.length > 0 ? address.join("\n") : null };
}
/** La dirección que pasó junto con «el costo», como la escribió y sin la opción: es lo único de ese mensaje que puede salir al servicio de mapas. */
export const costAnswerAddress = (s: ConversationSnapshot): string | null => (whenOrCostTurn(s)?.kind === "cost" ? readAnswer(lastRun(s).turn.map((m) => m.text as string).join("\n"))?.address ?? null : null);

/**
 * Ya se le dijo cuánto sale el envío a su dirección y pregunta otra vez cuánto sale, sin decir de qué
 * (precisión de Dirección): puede ser el envío o un producto. Se le pregunta, una vez por tramo, antes de
 * pasar a una persona. Lo que contesta enseguida se lee con esa pregunta: si era un producto, sigue como
 * una consulta de precio. Si era el envío, si repite la pregunta o si contesta otra cosa, no se adivina:
 * lo ve una persona. Todo sale de la conversación: lo que dijo el agente y lo que el cliente escribió después.
 */
export const COST_OF_WHAT_ASK = "¿Querés saber el precio de un producto o el costo del envío?";
const BARE_COST_NOUN = /^\s*(?:y\s+)?(?:(?:el|su)\s+)?(?:precio|costo|valor|importe)\s*$/iu;
/** «¿Cuánto sale?», «y cuánto es», «el precio»: pregunta un importe y no dice de qué. Lo que lo rodea es relleno. */
function isBareCost(text: string): boolean {
  const parts = text.split(SENTENCES).flatMap((sentence) => sentence.split(",")).filter((part) => !isFiller(part));
  return parts.length > 0 && parts.every((part) => ONLY_PRICE.test(part) || BARE_COST_NOUN.test(part));
}
/** La respuesta a esa pregunta es corta: con más que esto es otra consulta. */
const COST_OF_WHAT_ANSWER_MAX_WORDS = 12;
/** «el producto», «de un producto», «lo primero»: era un producto, y no dice cuál. */
const PRODUCT_ANSWER = /^(?:(?:el|del|de|un|de un|lo del|lo de|por el|por un|el de un|el del) )?(?:precio (?:del?|de un|de los) )?(?:productos?|remedios?|medicamentos?|articulos?)$|^(?:lo |el |la )?primer[oa](?: opcion)?$|^(?:la )?opcion (?:1|uno)$/;
const SECOND_ANSWER = /^(?:lo |el |la )?segund[oa](?: opcion)?$|^(?:la )?opcion (?:2|dos)$/;
/** «no», «nada», «ninguno», «gracias»: no eligió ninguna de las dos. */
const NO_ANSWER = /^(?:no|nada|ningun[oa]?|tampoco|ya esta|listo|ok|dale|gracias)(?: |$)/;

export type CostOfWhat =
  /** Hay que preguntarle de qué quiere saber el importe. */
  | { kind: "ask" }
  /** Era un producto. `generic`: no dijo cuál. */
  | { kind: "product"; generic: boolean }
  /** Era el envío: el importe ya se le dijo. */
  | { kind: "shipping" };

export function costOfWhatTurn(s: ConversationSnapshot): CostOfWhat | null {
  const { turn, before } = lastRun(s);
  if (turn.length === 0 || turn.some((m) => m.text === null || m.attachment !== null)) return null;
  const text = turn.map((m) => m.text as string).join("\n");
  // Una dirección nueva, una consulta clínica, un reclamo o un asunto para una persona no son esto.
  if (bringsAddress(text) || asksClinical(text) || matterInText(text) !== null || insistsInText(text)) return null;
  const previous = before[before.length - 1];
  if (previous === undefined || previous.author !== "agent" || previous.text === null) return null;
  const bare = isBareCost(text);
  const asked = before.some((m) => m.author === "agent" && m.text !== null && m.text.includes(COST_OF_WHAT_ASK));
  // El importe es lo último que se le dijo, y en este tramo todavía no se le preguntó.
  if (!asked) return bare && saysFare(previous.text) ? { kind: "ask" } : null;
  if (text.trim().split(/\s+/).length > COST_OF_WHAT_ANSWER_MAX_WORDS) return null;
  const named = (): boolean => {
    const read = readPriceTurn(text, text, true);
    return read !== null && !read.bare && !NO_ANSWER.test(answerCore(text)) && !isClosingOnly(text) && !isGreetingOnly(text);
  };
  // Dijo que era un producto, se le preguntó cuál, y lo nombra.
  if (previous.text.includes(PRICE_ASK_TEXT)) {
    const said = before.filter((m) => m.author !== "customer");
    const earlier = said[said.length - 2];
    return earlier !== undefined && earlier.author === "agent" && earlier.text !== null && earlier.text.includes(COST_OF_WHAT_ASK) && !bare && named() ? { kind: "product", generic: false } : null;
  }
  // Vale para lo que contesta enseguida: con otra cosa en el medio ya no es la respuesta a esa pregunta. Y si repite la pregunta, sigue sin saberse.
  if (!previous.text.includes(COST_OF_WHAT_ASK) || bare) return null;
  const core = answerCore(text);
  if (SAYS_SHIPPING.test(text) || SECOND_ANSWER.test(core)) return { kind: "shipping" };
  if (PRODUCT_ANSWER.test(core)) return { kind: "product", generic: true };
  return named() ? { kind: "product", generic: false } : null;
}

export type WhenOrCost =
  /** Hay que preguntarle qué quiso decir. `told`: ya se le dijo que hay envíos, va la pregunta sola. `greets`: saludó, y es lo primero que se le contesta. */
  | { kind: "ask"; told: boolean; greets: boolean }
  /** Contestó a la pregunta: era el costo, o el momento del pago. */
  | { kind: "cost" } | { kind: "payment" };

export function whenOrCostTurn(s: ConversationSnapshot): WhenOrCost | null {
  const { turn, before } = lastRun(s);
  if (turn.length === 0 || turn.some((m) => m.text === null || m.attachment !== null)) return null;
  const text = turn.map((m) => m.text as string).join("\n");
  // Una consulta clínica, un reclamo o un asunto para una persona van antes: no se toman como la respuesta ni como esta consulta.
  if (asksClinical(text) || matterInText(text) !== null || insistsInText(text)) return null;
  const asked = before.some((m) => m.author === "agent" && m.text !== null && m.text.includes(SHIPPING_WHEN_OR_COST_ASK));
  if (asked) {
    // Vale para lo que contesta enseguida: con otra cosa en el medio ya no es la respuesta a esa pregunta.
    const previous = before[before.length - 1];
    if (previous.author !== "agent" || previous.text === null || !previous.text.includes(SHIPPING_WHEN_OR_COST_ASK)) return null;
    if (text.trim().split(/\s+/).length > WHEN_OR_COST_ANSWER_MAX_WORDS) return null;
    // La respuesta tiene que explicar el mensaje entero: cada parte es la opción, la dirección (si era el costo) o relleno. Con cualquier otra cosa, no se adivina.
    const read = readAnswer(text);
    return read === null || read.cost === read.payment || (read.payment && read.address !== null) ? null : read.cost ? { kind: "cost" } : { kind: "payment" };
  }
  if (turn.some((m) => bringsAddress(m.text as string))) return null;
  let ambiguous = false, reach = false;
  // "hacen envíos y cuando cobran?": las dos preguntas en una oración.
  for (const sentence of text.split(SENTENCES).flatMap((part) => part.split(/,|\s+y\s+(?=cu[aá]ndo\s)/iu))) {
    if (AMBIGUOUS_WHEN.test(sentence)) ambiguous = true;
    else if (SHIPPING_REACH.test(sentence) && isGeneralSentence(sentence, false)) reach = true;
    else if (!isFiller(sentence)) return null;
  }
  const told = before.some((m) => m.author === "agent" && m.text !== null && m.text.includes(SHIPPING_COVERAGE_START));
  if (!ambiguous || (!reach && !told)) return null;
  // El «¡Hola!» va una sola vez, al inicio de la conversación (precisión de Dirección), y eso sale de la foto, no de una ficha guardada:
  // si el agente o una persona del equipo ya le dijo algo, en este tramo o en uno anterior, o si la conversación viene de un tramo
  // anterior, no es el inicio. Una nota interna y el menú automático no son una respuesta del equipo; ante un mensaje que no se sabe de quién es, no se saluda.
  const started = s.messages.some((m) => !m.isInternalNote && ((m.author !== "customer" && m.author !== "bot") || (s.segmentStartAt !== null && m.at < s.segmentStartAt)));
  return { kind: "ask", told: told && !reach, greets: GREETS.test(text) && !started };
}
/** El texto de esa pregunta: el aprobado; con el saludo si saludó y es lo primero que se le contesta; y sin repetir que hay envíos si ya se le dijo. */
export const whenOrCostText = (ask: { told: boolean; greets: boolean }): string => (ask.told ? SHIPPING_WHEN_OR_COST_ASK : `${ask.greets ? `${SHIPPING_WHEN_OR_COST_GREETING} ` : ""}${SHIPPING_WHEN_OR_COST_TEXT}`);
