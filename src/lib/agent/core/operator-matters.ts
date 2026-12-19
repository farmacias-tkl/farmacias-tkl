/**
 * Asuntos que resuelve una persona (Dirección/Supervisión, 12/12, análisis de 30 días).
 *
 * El agente no los responde. Para dos de ellos dice un texto fijo del código, una sola vez por
 * conversación, y en todos marca la conversación para el operador:
 *
 *   pago_realizado    pide el comprobante. Nunca confirma un pago: eso lo hace el operador.
 *   magistral         explica que la receta pasa al laboratorio y que se avisa con el presupuesto.
 *   cancelacion       sin texto.
 *   tope_obra_social  sin texto: el agente no informa ni calcula topes.
 *
 * Los textos son los aprobados: no se cambian sin aprobación.
 *
 * PURO.
 */
import type { Matter } from "./model";

export const PAYMENT_RECEIPT_TEXT = "¿Me pasás el comprobante del pago?";
export const COMPOUNDED_TEXT = "La receta del preparado magistral pasa a nuestro laboratorio y te avisamos con el presupuesto.";

/**
 * El permiso de los textos de pago y magistral (Dirección/Supervisión, 13/12): salen solo con el tema "pedidos y pagos" habilitado;
 * como respuesta, o como sugerencia si el agente está en modo sugerir. La marca para el operador va siempre.
 * Con el tema apagado no hay texto, ni siquiera como sugerencia (Dirección, tercera pasada, 23/12): pagos apagado incluye pedir un
 * comprobante. Antes quedaba como sugerencia. Informar los medios de pago aceptados es otro tema (`medios_de_pago`) y no pasa por acá.
 */
export const ORDERS_AND_PAYMENTS_TOPIC = "pedidos_y_pagos";
export function matterAction(mode: "off" | "suggest" | "reply" | string, enabledTopics: readonly string[]): "reply" | "suggest" | null {
  if (mode === "off" || !enabledTopics.includes(ORDERS_AND_PAYMENTS_TOPIC)) return null;
  return mode !== "suggest" ? "reply" : "suggest";
}

/**
 * ¿Corre la toma del pedido? Solo con el tema "pedidos y pagos" dentro del alcance (segunda pasada, 22/12). Antes, con el tema
 * apagado se leían los productos y se armaba la ficha igual, y la pregunta siguiente quedaba como sugerencia.
 */
export const takesOrders = (config: { enabledTopics: readonly string[] }): boolean => config.enabledTopics.includes(ORDERS_AND_PAYMENTS_TOPIC);

export type MatterReason = "PAYMENT_REPORTED" | "CANCELLATION" | "COMPOUNDED" | "INSURER_CAP";
export type MatterTemplate = "ASK_PAYMENT_RECEIPT" | "COMPOUNDED_NOTICE";

/** Qué hace el agente con cada asunto: el motivo de la decisión y, si lo hay, el texto fijo. */
export const MATTER_RULES: Readonly<Record<Matter, { reason: MatterReason; template: MatterTemplate | null; text: string | null }>> = {
  pago_realizado: { reason: "PAYMENT_REPORTED", template: "ASK_PAYMENT_RECEIPT", text: PAYMENT_RECEIPT_TEXT },
  magistral: { reason: "COMPOUNDED", template: "COMPOUNDED_NOTICE", text: COMPOUNDED_TEXT },
  cancelacion: { reason: "CANCELLATION", template: null, text: null },
  tope_obra_social: { reason: "INSURER_CAP", template: null, text: null },
};

const L = "\\p{L}";
const word = (source: string) => new RegExp(`(?<![${L}])(?:${source})(?![${L}])`, "iu");
/** "No pagué", "todavía no transferí": no es decir que pagó. */
const NOT = "(?<!(?<![\\p{L}])(?:no|ni|nunca)\\s+(?:lo\\s+|la\\s+|te\\s+|les\\s+)?)";
/** "¿Podés ver si el pago ya está hecho?": preguntar si está hecho no es decir que lo está. */
const NOT_ASKED = "(?<!(?<![\\p{L}])(?:si|que)\\s+(?:ya\\s+)?(?:el\\s+)?)";

/** "No quiero cancelar", "no lo voy a cancelar": no es pedir la cancelación. */
const NOT_CANCEL = "(?<!(?<![\\p{L}])(?:no|ni|nunca|tampoco)\\s+(?:(?:lo|la|los|las|me|te)\\s+)?(?:(?:quiero|voy a|vamos a|pienso|quise|hace falta|necesito)\\s+)?)";

/**
 * Las palabras de cada asunto, para leerlas sin el modelo. No reemplazan a la clasificación:
 * sirven de resguardo (que un saludo o la respuesta por la sucursal no tapen un pago o una
 * cancelación) y son las que usa el modelo por reglas del simulador. En orden: el primero que coincide gana.
 */
const MATTER_WORDS: [Matter, RegExp][] = [
  // "Pagué" con acento es el pasado; sin acento ("que pague con tarjeta") solo cuenta con "ya" adelante.
  ["pago_realizado", word(`${NOT}(?:pagu[eé](?<=é)|transfer[ií]|abon[eé](?<=é))|ya (?:lo |la )?(?:pague|abone)|${NOT}hice (?:la|el|una|un) (?:transferencia|pago|dep[oó]sito)`
    + `|${NOT_ASKED}(?:(?:el )?pago (?:ya )?est[aá] hecho|ya est[aá] (?:pago|pagado|abonado|transferido))|ya realic[eé] (?:el|la) (?:pago|transferencia)`
    + "|(?:te|les) (?:paso|mando|env[ií]o|adjunto) el comprobante|ac[aá] (?:va|est[aá]) el comprobante")],
  ["cancelacion", word(`${NOT_CANCEL}(?:cancel[oaá]|cancelar|cancelarlo|cancelen|cancel[aá]me|dar de baja el pedido)|ya no lo (?:necesito|quiero)`)],
  ["magistral", word("magistral(?:es)?")],
  ["tope_obra_social", word(
    "tope|cupo (?:de|con|en) (?:la |mi )?(?:obra social|prepaga|cobertura|credencial)|l[ií]mite de (?:cajas|recetas|unidades)"
    + `|cu[aá]ntas (?:cajas|unidades|recetas)[^.?!]*(?:cubr[${L}]*|por a[nñ]o|por mes|al a[nñ]o|al mes|anuales|mensuales)|cajas (?:anuales|por a[nñ]o|al a[nñ]o)`)],
];
/** "¿Y mi pedido?", "¿me atienden?": pregunta por algo que ya pidió o pide que lo atiendan. "¿Me atienden los sábados?" es otra cosa. */
const INSISTS = word("y mi pedido|mi pedido\\s*\\?|me (?:atienden|pueden atender|van a atender|responden|contestan)(?=\\s*[?!.]*\\s*$)|hay alguien|sigo esperando|me env[ií]an el pedido|novedades");

/**
 * Una consulta clínica (revisión del 13/12, A3): qué tomar, cuánto, cada cuánto, con qué se
 * puede mezclar. El agente no la responde ni contesta otra cosa del mismo mensaje: pasa a una
 * persona. Pedir un producto ("necesito un jarabe para la tos") no lo es, ni preguntar con qué
 * se puede pagar (17/12).
 */
const CLINICAL = word(
  "qu[eé] (?:puedo|podr[ií]a|me conviene|debo|deber[ií]a|tengo que|le puedo|le doy|le damos|tomo|me pongo)(?: (?:tomar|dar|darle|aplicar|poner|ponerle))?(?= |\\?|$)(?! el colectivo)(?! (?:(?:pagar|abonar)(?:l[eo]s?|las?|te|se)?|(?:usar|hacer) para (?:pagar|abonar)(?:l[eo]s?|las?|te|se)?)(?![a-záéíóúñ]))"
  + "|qu[eé] cantidad (?:de [a-záéíóúñ ]{1,30})?(?:le doy|le damos|tomo|tomar|se toma|debo|tengo que)"
  + "|qu[eé] (?:me |le |nos )?(?:recomiend[a-zá]*|recomend[a-zá]*|aconsej[a-zá]*|suger[a-zá]*|conviene)"
  + "|(?:se puede|puedo|puede|podr[ií]a) (?:tomar|tomarlo|tomarla|mezclar|combinar|darle)"
  // "Usar", "aplicar" y "dar" solos son de cualquier cosa ("¿puedo usar tarjeta?"): cuentan con un producto o una situación clínica al lado.
  + "|(?:se puede|puedo|puede|podr[ií]a) (?:usar|aplicar|aplicarme|dar|poner|ponerme)[^.?!]{0,50}(?:crema|pomada|jarabe|gotas|pastillas?|comprimidos?|c[aá]psulas?|medicamento|remedio|antibi[oó]tico|inyecci[oó]n|embaraz[a-z]*|lactancia|beb[eé]|nene|nena|ni[nñ][oa]s?)"
  + "|(?:durante|en) (?:el |la )?(?:embarazo|lactancia)|estando embarazada"
  // "Cada cuánto se toma", con las horas o sin ellas. "Cada cuánto reponen" no lo es: cuenta con las horas o los días, o con el verbo de tomarlo o aplicarlo.
  + "|cada cu[aá]nt[oa]s? (?:horas|d[ií]as)|cada cu[aá]nt[oa]s?(?: tiempo)? (?:(?:se|lo|la|los|las|le|les|me|te) ){0,2}(?:(?:hay|tengo|ten[eé]s|tiene) que |debo |puedo )?(?:(?:tom|aplic|pon|coloc|inyect|us)[a-záéíóúñ]*|da|doy|damos|dar|darle)"
  + "|cu[aá]nt[oa]s? (?:gotas|comprimidos|pastillas|ml|mg) (?:tomo|le doy|se toman?|tengo que|debo|por)"
  + "|dosis|efectos? (?:secundarios?|adversos?|colaterales?)|contraindicad[oa]s?|contraindicaci[oó]n(?:es)?|interact[uú]a|(?:sirve|es bueno|es buena|sirven) para");
/**
 * La regla general (segunda pasada, 22/12): la lista de arriba conoce frases, y por eso se le escapaba la misma consulta dicha con otro
 * tiempo del verbo o con una palabra en el medio («¿cada cuánto debería tomar el jarabe?»). Acá se mira la cláusula entera, sin tildes
 * y con un solo espacio: es clínica si pregunta por la dosis, la frecuencia o la forma de administrar algo y, en la misma cláusula, hay
 * un verbo de tomarlo o aplicarlo en cualquier tiempo. «Toman», «aplican» son de la farmacia («¿toman tarjeta?», «¿aplican
 * inyecciones?»): cuentan solo con «se» («¿cada cuánto se toman?»). Y tomar un pedido, un turno o la presión no es tomar un medicamento.
 */
const ENDINGS = "(?:o|as|a|amos|e|es|emos|aba|abas|abamos|aria|arias|ariamos|are|aras|ara|aremos|ar|ando|ado|ada)";
const NOT_A_MEDICINE = "(?! (?:de |(?:el|la|los|las|un|una|unos|unas|mi|tu|su|mis|tus|sus|algun|otro) )?(?:pedidos?|encargos?|turnos?|tarjetas?|presion|colectivo|taxi|subte|tren|nota|datos|orden|ordenes|recetas?|muestras?|efectivo|transferencias?|debito|credito|obras?|prepagas?|vacunas?)(?![a-z]))";
const TAKES = `(?<![a-z])(?:(?:(?:tom|inyect|administr|suministr)${ENDINGS}|aplic(?:o|as|a|amos|aba|abas|aria|arias|are|ara|ar|ando|ado|ada)|apliqu(?:e|es|emos))(?:l[aeo]s?|me|te|se|nos){0,2}|se (?:tom|aplic|inyect|administr|suministr)an)(?![a-z])${NOT_A_MEDICINE}`;
const DOSE_OR_FREQUENCY = "(?<![a-z])(?:cada cuant[oa]s?|cuantas veces|con que frecuencia|cuant[oa]s? (?:gotas|comprimidos|pastillas|capsulas|cucharadas|ml|mg|miligramos|dias|horas|tiempo)|por cuant[oa]s? (?:dias|horas|tiempo)|durante cuant[oa]s? (?:dias|horas|tiempo)|que cantidad|cuanta cantidad|hasta cuando|en ayunas|antes o despues de comer|con (?:la |las )?comidas?)(?![a-z])";
const HOW_OR_WHEN = "(?<![a-z])(?:como|cuando|a que hora)(?: (?:se|lo|la|los|las|le|les|me|te|debo|deberia|debe|tengo que|tendria que|hay que|habria que|puedo|conviene)){0,4} ";
const SHOULD = "(?<![a-z])(?:debo|debe|deberia|deberiamos|tengo que|tiene que|tendria que|hay que|habria que|conviene|convendria|es seguro|sigo|seguir|dejo de|dejar de)(?: (?:se|lo|la|los|las|le|les|me|te|que|yo)){0,2} ";
const TAKING = `(?:tom|aplic|inyect|administr|suministr)(?:ar|ando)(?:l[aeo]s?|me|te|se|nos){0,2}(?![a-z])${NOT_A_MEDICINE}`;
const GENERAL_CLINICAL = [new RegExp(`${HOW_OR_WHEN}${TAKES}`), new RegExp(`${SHOULD}${TAKING}`)];
const [HAS_DOSE, HAS_TAKES] = [new RegExp(DOSE_OR_FREQUENCY), new RegExp(TAKES)];
const plainClause = (text: string): string => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
const clinicalClause = (clause: string): boolean => (HAS_DOSE.test(clause) && HAS_TAKES.test(clause)) || GENERAL_CLINICAL.some((rx) => rx.test(clause));
/** ¿Ese texto hace una consulta clínica, por palabras? Los espacios de más no cambian nada. */
export const asksClinical = (text: string): boolean => CLINICAL.test(text.replace(/\s+/g, " ")) || plainClause(text).split(/[.?!;:]+/).some(clinicalClause);
/** ¿Ese texto pide cancelar, por palabras? Aunque nombre además otro asunto. */
export const saysCancellation = (text: string): boolean => MATTER_WORDS.some(([matter, rx]) => matter === "cancelacion" && rx.test(text));

/** ¿Ese texto pregunta por un tope de la obra social, por palabras? Aunque nombre además otro asunto. */
export const asksCap = (text: string): boolean => MATTER_WORDS.some(([matter, rx]) => matter === "tope_obra_social" && rx.test(text));

/** Lo mismo, dicho de una forma que no deja dudas ("¿cuántas cajas por año me cubren?"): vale sin que nombre una obra social. La palabra "tope" sola, no. */
const CAP_CLEAR = word(`cu[aá]ntas (?:cajas|unidades|recetas)[^.?!]*(?:cubr[${L}]*|por a[nñ]o|por mes|al a[nñ]o|al mes|anuales|mensuales)|cajas (?:anuales|por a[nñ]o|al a[nñ]o)|l[ií]mite de (?:cajas|recetas|unidades)`);
export const asksCapClearly = (text: string): boolean => CAP_CLEAR.test(text);

/** El asunto que nombra ese texto, por palabras; `null` si ninguno. */
export const matterInText = (text: string): Matter | null => MATTER_WORDS.find(([, rx]) => rx.test(text))?.[0] ?? null;
/**
 * ¿Ese texto habla de un pago propio: dice que pagó, o que tuvo un problema para pagar? (17/12)
 * Más ancho que el asunto "pago realizado", que es decir que ya pagó: acá solo se marca la
 * conversación para una persona. Preguntar con qué se puede pagar no es esto.
 */
const PAYMENT_TALK = word(
  "problemas? (?:con|en|para|al) (?:el |la |los |mi |un )?(?:pagos?|pagar|transferencia|tarjeta)"
  + "|(?:pago|tarjeta|transferencia)(?: (?:me|me la|me lo|no|fue|sale|figura|aparece|est[aá]|qued[oó]|todav[ií]a)){0,3} (?:rechazad[oa]|pendiente|acreditad[oa]|rechaz(?:a|[oó]|aron))"
  + "|(?:me |nos )?rechaz(?:a|[oó]|aron) (?:el |la |mi )?(?:pago|tarjeta|transferencia)"
  + "|no (?:me |nos )?(?:deja|dejan|puedo|pude|puede|logro|toma|acepta) (?:el |la |mi |hacer el |realizar el )?(?:pagar|pago|tarjeta)"
  + `|mi pago|${NOT}hice (?:mi|los) pagos?|me (?:lo |la )?(?:cobr[oó]|cobraron|debit[oó]|debitaron)`
  + "|no (?:se |me |les |te )*(?:acredit[oó]|acredita|figura|aparece|impact[oó]|impacta|entr[oó]|tom[oó]) (?:el |la |mi )?(?:pago|transferencia|dep[oó]sito)"
  + "|(?:el|un|mi) comprobante|link de pago");
export const talksPayment = (text: string): boolean => matterInText(text) === "pago_realizado" || PAYMENT_TALK.test(text);
/** ¿Ese texto insiste, por palabras? */
export const insistsInText = (text: string): boolean => INSISTS.test(text);

/** Los motivos que llevan un texto fijo: su permiso es el de los textos sin tema, y no se vencen con el conocimiento. */
export const MATTER_TEXT_REASONS: readonly string[] = ["PAYMENT_REPORTED", "COMPOUNDED"];
