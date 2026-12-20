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
 * La regla general (tercera pasada, 23/12). La lista de arriba conoce frases, y la segunda pasada conocía formas conjugadas: por eso se
 * escapaba la misma consulta con otro verbo o con otra persona («¿cada cuánto debería darle el jarabe?»). Acá se mira la estructura de la
 * cláusula, sin tildes y con un solo espacio:
 *
 *  1. Una PREGUNTA de dosis, frecuencia o modo: los interrogativos (cuánto, cada cuánto, cuántas veces, cómo, cuándo, a qué hora…) o un
 *     «debo», «tengo que», «conviene». Los de dosis y frecuencia son fuertes; cómo, cuándo y cuánto solos son de cualquier cosa.
 *  2. Un VERBO de darlo, tomarlo o aplicarlo, reconocido por su RAÍZ con cualquier terminación de la conjugación y con los pronombres
 *     pegados («dárselo», «tomaríamos», «suministrabas»): no hay una lista de formas.
 *  3. Lo que se da, se toma o se aplica: el COMPLEMENTO que sigue al verbo. Si es un medicamento, es clínica. Tomar, inyectar, administrar,
 *     suministrar e ingerir son de un medicamento salvo que el complemento diga otra cosa (un pedido, un turno, la presión). Dar, aplicar,
 *     poner, usar y colocar son de cualquier cosa («¿cómo aplico el descuento?», «¿cómo te doy la receta?»): cuentan con un medicamento
 *     nombrado o, sin complemento, con el pronombre de lo que se da («¿cuánto le doy?», «¿cómo se lo pongo?»).
 *  4. Un producto dicho por su MARCA no está en ninguna lista. Con esos verbos se lo reconoce por cómo está dicho: va sin artículo
 *     («¿cómo se aplica Fulanol?»), o con mayúscula en el medio de la oración («¿cómo uso el Fulanol?»), o la oración dice a quién se le da
 *     («¿cuándo le doy el fulanol?», «¿cómo me pongo la fulanina?», «¿cómo se usa el fulanol?»). Lo que no es un medicamento lo dice la
 *     palabra o lo que la sigue («mi credencial de la obra social»). Ante la duda es clínica.
 *
 * Con una pregunta fuerte, cualquier verbo de esos cuenta salvo que el complemento sea claramente otra cosa: ante la duda es clínica y pasa
 * a una persona. «Toman», «aplican», «dan» sin «se» son de la farmacia («¿toman tarjeta?», «¿cuándo dan turnos?»).
 */
const AR = "(?:o|as|a|amos|an|e|es|emos|en|aba|abas|abamos|aban|aste|aron|are|aras|ara|aremos|aran|aria|arias|ariamos|arian|ase|ases|asen|ar|ando|ado|ada|ados|adas)";
/** Verbos que son de un medicamento, por su raíz. */
const SPECIFIC_VERB = new RegExp(`^(?:(?:tom|inyect|administr|suministr)${AR}|ing(?:ier|er|ir)[a-z]*)$`);
/** Verbos que son de cualquier cosa, por su raíz: aplicar, usar, colocar, dar y poner (estos dos, irregulares). */
const GENERIC_VERB = new RegExp(`^(?:(?:aplic|us|coloc)${AR}|(?:apliqu|coloqu)(?:e|es|emos|en)|doy|das|da|damos|dan|diste|dio|dimos|dieron|daba[a-z]*|dar[a-z]*|dier[a-z]*|dies[a-z]*|dando|dado`
  + "|pongo|pones|pone|ponemos|ponen|ponia[a-z]*|pondr[a-z]*|poner|poniendo|ponga[a-z]*|puse|pusiste|puso|pusimos|pusieron|pusier[a-z]*|puesto|puesta)$");
/** «Dele», «denle», «ponele»: formas que son un verbo solo con el pronombre pegado («de» y «den» sueltos son otra cosa). */
const ONLY_WITH_PRONOUN = /^(?:de|den|demos|pon)$/;
const PRONOUN_END = /^(.{2,}?)(me|te|se|nos|les|le|los|las|lo|la)(los|las|lo|la)?$/;
const PRONOUNS = new Set(["se", "me", "te", "nos", "le", "les", "lo", "la", "los", "las"]);
/** El pronombre de lo que se da o a quién: «le doy», «se lo pongo». «Te doy», «les doy» es a la farmacia. */
const OF_THE_MEDICINE = new Set(["lo", "la", "los", "las", "le"]);
const AUXILIARY = new Set(["debo", "debe", "debes", "deberia", "deberiamos", "tengo", "tiene", "tenes", "tendria", "que", "hay", "habria", "puedo", "puede", "podria", "conviene", "convendria", "voy", "vas", "va", "a", "sigo", "seguir", "necesito", "quiero", "toca"]);
const ARTICLE = new Set(["el", "la", "los", "las", "un", "una", "unos", "unas", "mi", "mis", "tu", "tus", "su", "sus", "este", "esta", "estos", "estas", "ese", "esa", "esos", "esas", "otro", "otra", "algun", "alguna", "cada"]);
/** Lo que sigue al verbo y no es su complemento: una preposición, un adverbio, otra oración. */
const NOT_AN_OBJECT = new Set(["a", "al", "de", "del", "en", "con", "por", "para", "antes", "despues", "durante", "hasta", "desde", "sin", "si", "cuando", "como", "y", "o", "e", "que", "mas", "menos", "hoy", "ya", "tambien", "junto", "todo", "todos", "todas", "siempre", "ahora", "igual", "bien", "mal", "asi", "aca", "ahi", "yo", "nota"]);
/** Un medicamento, dicho por su forma. Un nombre comercial no se puede reconocer: por eso, ante la duda, decide el verbo. */
const MEDICINE = /^(?:jarabes?|gotas?|gotitas?|pastillas?|comprimidos?|capsulas?|cremas?|pomadas?|unguentos?|gel|geles|locion(?:es)?|spray|aerosol(?:es)?|inhalador(?:es)?|puff|parches?|ovulos?|supositorios?|ampollas?|inyeccion(?:es)?|inyectables?|antibioticos?|remedios?|medicamentos?|medicacion|medicinas?|analgesicos?|suspension|tabletas?|grageas?|colirios?|insulinas?|anticonceptiv[oa]s?|antiinflamatorios?|antialergicos?|antifebril(?:es)?|antitermicos?|dosis)$/;
/** Lo que se toma, se da o se aplica y no es un medicamento. */
const NOT_A_MEDICINE = /^(?:pedidos?|encargos?|turnos?|tarjetas?|presion|colectivo|taxi|subte|tren|datos|orden|ordenes|recetas?|muestras?|efectivo|transferencias?|debito|credito|obras?|prepagas?|vacunas?|descuentos?|cupon(?:es)?|promocion(?:es)?|promos?|beneficios?|reintegros?|codigos?|credencial(?:es)?|carnets?|app|aplicacion(?:es)?|cuentas?|direccion(?:es)?|numeros?|puntos|billeteras?|qr|tickets?|facturas?|comprobantes?)$/;
/** «Dé», «den», «demos» sueltos son el verbo dar si van detrás de su pronombre: «le dé», «se lo den». («La de 500», «no sé de qué» no.) */
const BARE_GIVE = /^(?:de|den|demos)$/;
const DATIVE = new Set(["le", "les"]);
const ACCUSATIVE = new Set(["lo", "la", "los", "las"]);
const BEFORE_ACCUSATIVE = new Set(["se", "me", "te", "nos"]);
const FREQUENCY = /(?<![a-z])(?:cada cuant[oa]s?|cuantas veces|con que frecuencia)(?![a-z])/;
const DOSE_OR_FREQUENCY = /(?<![a-z])(?:cada cuant[oa]s?|cuantas veces|con que frecuencia|cuant[oa]s? (?:gotas|gotitas|comprimidos|pastillas|capsulas|cucharadas|cucharaditas|ml|mg|miligramos|mililitros|dias|horas|semanas|meses|tiempo)|por cuant[oa]s?|durante cuant[oa]s?|que (?:cantidad|dosis)|cuanta cantidad|hasta cuando|en ayunas|antes o despues de comer|con (?:la |las )?comidas?)(?![a-z])/;
const HOW_OR_WHEN = /(?<![a-z])(?:como|cuando|cuant[oa]s?|a que hora|en que momento|de que (?:forma|manera)|debo|debe|deberia|deberiamos|tengo que|tiene que|tendria que|hay que|habria que|conviene|convendria|es seguro|sigo|seguir|dejo de|dejar de)(?![a-z])/g;
/** Una cantidad que solo es una dosis: un envase no se cuenta en gotas ni en cucharadas, y «cada cuántas horas» no es de un reparto. */
const ONLY_A_DOSE = /(?<![a-z])(?:cuant[oa]s? (?:gotas|gotitas|cucharadas|cucharaditas|puffs?|disparos)|cada cuantas (?:horas|hs|hrs))(?![a-z])/;
/** La cantidad y a quién: «¿cuántos ml le corresponden?», con cualquier verbo. */
const AMOUNT_TO_SOMEONE = /(?<![a-z])cuant[oa]s? ([a-z]+) (?:le|les)(?![a-z])/;
const UNIT = /^(?:ml|mg|cc|miligramos|mililitros|unidades)$/;
/** Hasta cuántas palabras puede haber entre «cómo» o «cuándo» y el verbo: «¿a qué hora conviene que se lo dé?». Sin una coma en el medio. */
const MAX_BETWEEN = 5;

/** `cased`: la misma cláusula, letra por letra, con las mayúsculas como las escribió el cliente. */
function clinicalClause(clause: string, cased: string = clause): boolean {
  if (ONLY_A_DOSE.test(clause)) return true;
  const amount = AMOUNT_TO_SOMEONE.exec(clause);
  if (amount && (MEDICINE.test(amount[1]) || UNIT.test(amount[1]))) return true;
  const strong = DOSE_OR_FREQUENCY.test(clause);
  const asked = [...clause.matchAll(HOW_OR_WHEN)].map((m) => m.index + m[0].length);
  if (!strong && asked.length === 0) return false;
  const words = [...clause.matchAll(/[a-z0-9]+/g)].map((m) => ({ text: m[0], at: m.index }));
  const medicineSaid = words.some((w) => MEDICINE.test(w.text));
  for (let i = 0; i < words.length; i++) {
    const word = words[i].text, split = PRONOUN_END.exec(word);
    // La palabra entera, o sin los pronombres pegados: «darselo» es «dar» con «se» y «lo».
    // Primero sin los pronombres: «darselas» entera también parece una forma de «dar», y se perdería a quién.
    const forms: Array<{ base: string; pronouns: string[] }> = [...(split ? [{ base: split[1], pronouns: [split[2], ...(split[3] ? [split[3]] : [])] }, ...(split[3] ? [{ base: split[1] + split[2], pronouns: [split[3]] }] : [])] : []), { base: word, pronouns: [] }];
    // «Le dé», «se lo den»: el verbo suelto, con su pronombre adelante.
    const afterPronoun = BARE_GIVE.test(word) && i > 0 && (DATIVE.has(words[i - 1].text) || (ACCUSATIVE.has(words[i - 1].text) && i > 1 && BEFORE_ACCUSATIVE.has(words[i - 2].text)));
    const found = forms.map((f) => ({ ...f, specific: SPECIFIC_VERB.test(f.base), generic: GENERIC_VERB.test(f.base) || (f.pronouns.length > 0 && ONLY_WITH_PRONOUN.test(f.base)) || (f.pronouns.length === 0 && afterPronoun) })).find((f) => f.specific || f.generic);
    if (!found) continue;
    // Los pronombres que lo acompañan: pegados, o antes del verbo y de lo que lo auxilia («se lo debo dar»).
    const pronouns = [...found.pronouns];
    let j = i - 1;
    while (j >= 0 && AUXILIARY.has(words[j].text)) j--;
    for (; j >= 0 && PRONOUNS.has(words[j].text); j--) pronouns.push(words[j].text);
    // El complemento: lo que sigue al verbo, pasando el artículo.
    let k = i + 1, object: string | null = null;
    if (k < words.length && !NOT_AN_OBJECT.has(words[k].text) && !/^\d/.test(words[k].text)) { while (k < words.length && ARTICLE.has(words[k].text)) k++; object = k < words.length && !NOT_AN_OBJECT.has(words[k].text) ? words[k].text : null; }
    if (object !== null && MEDICINE.test(object)) return true;
    // Sin artículo entre el verbo y lo que se da: así se dice una marca («¿cómo uso Fulanol?»).
    const bare = object !== null && k === i + 1;
    // Con mayúscula en el medio de la oración (y no toda en mayúsculas): un nombre.
    const named = object !== null && /^[A-Z][a-z]/.test(cased.slice(words[k].at, words[k].at + 2));
    // Lo que sigue a lo que se da dice de qué es: «mi credencial de la obra social», «los puntos de la tarjeta». Un nombre no se mira así.
    let of = k + 1;
    const about = object !== null && !named && !found.specific && of < words.length && (words[of].text === "de" || words[of].text === "del")
      && (() => { for (of++; of < words.length && ARTICLE.has(words[of].text); of++); return of < words.length && NOT_A_MEDICINE.test(words[of].text); })();
    const other = object !== null && (NOT_A_MEDICINE.test(object) || about);
    // «Toman», «aplican», «dan», «me lo dan»: la farmacia. Cuentan con «se» («¿cómo se toman?») o si dice a quién o qué («¿cuánto le dieron?»).
    if (found.pronouns.length === 0 && /(?:an|en|ron)$/.test(found.base) && !pronouns.includes("se") && (pronouns.length === 0 || pronouns.includes("me") || pronouns.includes("nos"))) continue;
    // Con una pregunta de dosis o de frecuencia en la cláusula, cualquier forma del verbo cuenta. Ante la duda, es clínica.
    if (strong) { if (!other) return true; continue; }
    // «Cómo», «cuándo», «cuánto»: tienen que ser de ese verbo (antes, cerca, y sin una coma en el medio).
    if (!asked.some((end) => end <= words[i].at && !clause.slice(end, words[i].at).includes(",") && (clause.slice(end, words[i].at).match(/[a-z0-9]+/g) ?? []).length <= MAX_BETWEEN)) continue;
    if (found.specific) { if (!other) return true; continue; }
    if (object === null && (medicineSaid || pronouns.some((p) => OF_THE_MEDICINE.has(p)))) return true;
    // Algo que no se sabe qué es, con un verbo de cualquier cosa. «Te doy» es a la farmacia.
    if (object === null || other || pronouns.includes("te")) continue;
    // Lo que hace la farmacia: «usan», «le dan», «das», «me das», «me da».
    const they = found.pronouns.length === 0 && /(?:an|en|ron)$/.test(found.base);
    const you = found.pronouns.length === 0 && /^(?:das|pones|usas|aplicas|colocas)$/.test(found.base);
    const mine = /(?:o|oy|r|ndo)$/.test(found.base);
    // A quién se le da: «se usa», «le doy», «me pongo».
    const receiver = pronouns.includes("se") || (!they && !you && (pronouns.includes("le") || (pronouns.includes("me") && mine)));
    if (receiver || (!they && !you && (bare || named))) return true;
  }
  // «¿Cada cuánto va el jarabe?»: la frecuencia de un medicamento, con cualquier verbo.
  return FREQUENCY.test(clause) && medicineSaid;
}
const plainClause = (text: string): string => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
/** ¿Ese texto hace una consulta clínica, por palabras? Los espacios de más y los saltos de línea no cambian nada. */
export const asksClinical = (text: string): boolean => {
  if (CLINICAL.test(text.replace(/\s+/g, " "))) return true;
  const plain = plainClause(text).split(/[.?!;:]+/);
  // La misma cláusula con sus mayúsculas, letra por letra. Si pasar a minúsculas cambió el largo, no se miran las mayúsculas.
  const cased = text.normalize("NFD").replace(/\p{M}/gu, "").replace(/\s+/g, " ").trim().split(/[.?!;:]+/);
  return plain.some((clause, i) => clinicalClause(clause, cased[i]?.length === clause.length ? cased[i] : clause));
};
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
