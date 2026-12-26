/**
 * El banco de conversaciones completas (19/12). TODO INVENTADO: sucursales, obras sociales,
 * productos, calles y nombres no existen. Los barrios son los de la lista pública que ya usa el código.
 *
 * Están los ocho casos prioritarios (los cinco que salieron de Probar el 17/12 y los tres del
 * 18/12) con sus variantes: otra forma de escribir, otro orden de los datos, fuera de horario, un
 * cambio de tema, una corrección y la salida de una respuesta equivocada.
 *
 * Lo que cada turno espera está escrito desde lo que tiene que pasar, no desde lo que el agente
 * hace hoy. Donde hoy no pasa, el turno lleva `known` con el motivo: es un pendiente a la vista.
 *
 * Qué prueba y qué no: el modelo es guionado. Un guion dice lo que entendería un modelo que
 * entiende bien; con eso se prueba lo que hace el código después. Si un modelo de verdad entiende
 * "cuato valen" no se prueba acá: queda para una corrida autorizada desde la plataforma.
 */
import type { ComposeInput, ExtractInput } from "../core/model";
import { readSafeText } from "../core/pii-filter";
import type { GeoScript } from "../geo/scripted";
import type { Script } from "../model/scripted";
import { DEFAULT_BASE, FARE_PLACES, NIGHT_BASE } from "./cases";
import type { Conversation, ConversationStep, TurnExpect } from "./conversations";

const CITY = ["Buenos Aires", "Comuna 2", "Ciudad Autónoma de Buenos Aires"];
const NEAR_POINT = { ok: true as const, point: { lat: -34.605, lng: -58.405 }, precise: true, areas: CITY };
/** Los lugares de los casos del costo de envío, y los que hacen falta cuando el barrio y la calle llegan en mensajes distintos. */
const PLACES: GeoScript = {
  places: {
    ...FARE_PLACES.places,
    "Inventados y Supuestas, Recoleta": NEAR_POINT,
    "Calle Melliza 300, Belgrano": NEAR_POINT,
    "Avenida Falsa 800, Villa Ficticia": FARE_PLACES.places!["Avenida Falsa 800"],
  },
  km: {},
};

const TOPIC_OF: Readonly<Record<string, string | null>> = { costo_envio: "envios", plazo_envio: "envios", precio: null, stock: null, condicion_venta: null, otra: null };
const PRODUCTS = ["pastillas anticonceptivas", "jarabe inventado"];
/**
 * Lo que entendería un modelo que entiende bien: de qué son las consultas del turno. En el modo
 * Actual es un solo tema (el primero); en el Redactado, cada consulta. La redacción usa los datos
 * que le pasa el código, uno por oración, y deja sin contestar las consultas que no traen datos.
 */
export const reads = (kinds: string[], extra: { contraceptive?: boolean; intent?: string; matter?: string | null } = {}): Script => {
  const first = kinds[0] ?? "otra";
  const topic = Object.hasOwn(TOPIC_OF, first) ? TOPIC_OF[first] : first;
  const intent = extra.intent ?? "consulta";
  return {
    classify: { value: { topic, intent, clear: topic !== null, matter: extra.matter ?? null, ...(extra.contraceptive === undefined ? {} : { contraceptive: extra.contraceptive }) } },
    understand: { value: { intent, matter: extra.matter ?? null, more: false, ...(extra.contraceptive === undefined ? {} : { contraceptive: extra.contraceptive }), queries: kinds.map((kind) => ({ kind, place: null, days: [], services: [], product: kind === "precio" || kind === "stock" })) } },
    compose: (input: ComposeInput) => ({
      sentences: input.facts.filter((f) => !f.id.startsWith("t")).map((f) => (f.whole ? { text: `{${f.id}}`, facts: [f.id] } : f.id.startsWith("z") ? { text: `Sí, hacemos envíos a domicilio en {${f.id}}.`, facts: [f.id] } : { text: `Sí, trabajamos con {${f.id}} {${f.id}_donde}.`, facts: [f.id] })),
      unanswered: input.queries.filter((q) => !input.facts.some((f) => f.query === q.n)).map((q) => q.n),
    }),
    verify: { value: { supported: true } },
    extract: (input: ExtractInput) => ({ items: input.messages.flatMap((m) => PRODUCTS.filter((p) => readSafeText(m.text).toLowerCase().includes(p))
      .map((p) => ({ message: m.n, span: p, product: p, presentation: null, concentration: null, quantity: null, kind: "item", contraceptive: false }))) }),
  };
};
/** El pedido con sus cantidades ("dos jarabe inventado y una crema inventada"). Lo que el cliente contesta cuando se le pidió la dirección no llega al modelo: va tapado entero. */
const QUANTITIES = (input: ExtractInput) => ({ items: input.messages.flatMap((m) => {
  const text = readSafeText(m.text).toLowerCase();
  return ["jarabe inventado", "crema inventada"].flatMap((p) => { const found = new RegExp(`(dos|una|un) ${p}`).exec(text); return found === null ? [] : [{ message: m.n, span: found[0], product: p, presentation: null, concentration: null, quantity: found[1], kind: "item", contraceptive: false }]; });
}) });
/** El modelo lee una corrección de cantidad en el último mensaje: sin producto, o con el que se le pase. */
const corrects = (product: string | null, quantity: string, span: string) => (input: ExtractInput) => ({ items: [{ message: input.messages[input.messages.length - 1].n, span, product, presentation: null, concentration: null, quantity, kind: "correction", contraceptive: false }] });
const SHIPPING = reads(["envios", "costo_envio"]);
const INSURER = reads(["obras_sociales"]);
const PLAN = reads(["obras_sociales", "envios"], { contraceptive: true });

const c = (text: string, expect?: TurnExpect, script?: Script): ConversationStep => ({ from: "cliente", text, ...(expect === undefined ? {} : { expect }), ...(script === undefined ? {} : { script }) });
const agente = (text: string): ConversationStep => ({ from: "agente", text });

const GEOREF = { branchId: null, geolocation: "georef" as const };
/** Con el costo calculado por el código: las zonas, las tarifas, el plan con envío sin cargo en CABA y el horario del chat. */
const fare = { knowledge: "envio_costo", base: DEFAULT_BASE, state: GEOREF, geo: PLACES, script: SHIPPING };

// ── Lo que se espera, por tipo de turno ──────────────────────────────────────────────────────────
const NO_PERSON_PROMISE = ["compañero", "en breve"];
/** Con el importe ya dicho, «¿cuánto sale?» sin decir de qué: se le pregunta si es un producto o el envío, sin pedir la calle de nuevo y sin pasar todavía a una persona. */
const asksCostOfWhat = (extra: Partial<TurnExpect> = {}): TurnExpect => ({
  outcome: "aclaracion", pending: ["no se sabe si pregunta el precio de un producto o el costo del envío"], says: ["precio de un producto o el costo del envío"],
  notSays: [...NO_PERSON_PROMISE, "Pasame tu calle", "necesito la calle", "$"], redundant: ["calle y altura"], human: false, modelCalls: 0, geoSent: [], ...extra,
});
/** Una consulta clínica en el turno: pasa a una persona, sin importe, sin gratuidad, sin otra pregunta y sin consultar el mapa. */
const clinicalToPerson = (extra: Partial<TurnExpect> = {}): TurnExpect => ({
  outcome: "derivacion", pending: ["consulta clínica: la contesta una persona"], notSays: ["$", "sin cargo", "calle", "altura", "barrio o localidad", "hacemos envíos", "¿"], human: true, geoSent: [], ...extra,
});
/** El aviso de que el chat está cerrado: no va cuando el agente resuelve solo o le falta un dato. */
const NO_CLOSED_NOTICE = ["no estamos atendiendo", "Retomamos"];
/** La pregunta de aclaración que aprobó Dirección (20/12) para «hacen envíos? cuando cobran?». */
const WHEN_OR_COST = "¿Querés saber cuánto cuesta el envío o en qué momento se paga?";
const asksWhenOrCost = (extra: Partial<TurnExpect> = {}): TurnExpect => ({ outcome: "aclaracion", resolved: ["si hacen envíos"], pending: ["«cuando cobran»: falta saber si es el costo o el momento del pago"],
  says: [`¡Hola! Sí, hacemos envíos a domicilio. ${WHEN_OR_COST}`], notSays: [...NO_PERSON_PROMISE, "calle"], human: false, geoSent: [], modelCalls: 0, ...extra });
/** Dice que hay envíos y pide lo que falta para decir el costo, una sola vez. */
const asksAddress = (extra: Partial<TurnExpect> = {}): TurnExpect => ({ outcome: "aclaracion", resolved: ["si hacen envíos"], pending: ["costo del envío: falta la dirección"], says: ["hacemos envíos", "calle", "altura"], notSays: NO_PERSON_PROMISE, human: false, geoSent: [], ...extra });
/** Pide la dirección sin volver a decir la cobertura, que ya se dijo. */
const asksAddressOnly = (extra: Partial<TurnExpect> = {}): TurnExpect => ({ outcome: "aclaracion", pending: ["costo del envío: falta la dirección"], says: ["calle", "altura"], redundant: ["hacemos envíos a domicilio en"], notSays: NO_PERSON_PROMISE, human: false, geoSent: [], ...extra });
const tellsFare = (sent: string, extra: Partial<TurnExpect> = {}): TurnExpect => ({ outcome: "completa", resolved: ["costo del envío"], says: ["$6.000"], notSays: ["compañero"], human: false, geoSent: [sent], modelCalls: 0, ...extra });
const freeInCity = (extra: Partial<TurnExpect> = {}): TurnExpect => ({ outcome: "completa", resolved: ["costo del envío con el plan"], says: ["Recoleta", "sin cargo"], notSays: ["compañero"], redundant: ["calle", "esquina", "barrio o localidad"], human: false, geoSent: [], ...extra });

const K = {
  productLost: "Después de una consulta de precio, «mandámelo» abre un pedido sin el producto del que se venía hablando, y lo vuelve a preguntar",
  insurerWithShipping: "Con una obra social y un envío en el mismo mensaje se pregunta la zona del envío, y el precio no queda identificado como pendiente ni marcado para una persona",
  elliptical: "Una pregunta que sigue a la anterior sin repetir «cuánto sale» no se toma como otra consulta de precio: pasa a una persona con el aviso de cuándo se retoma, sin decir que es un precio",
} as const;
/** Lo que cubre cada marca: las diferencias de hoy, como las escribe el informe. Otra diferencia en ese turno rompe la prueba. */
const ONLY = {
  productLost: ['falta en la respuesta: "dirección"', 'pregunta de nuevo: "qué necesitás"', "no quedó marcada para el operador", 'falta en la nota: "jarabe inventado"'],
  insurerWithShipping: ['falta en la respuesta: "hacemos envíos"', 'falta en la respuesta: "precio"', "no quedó marcada para el operador"],
  elliptical: ['falta en la respuesta: "precio"'],
} as const;

/** Los temas de la sombra de diciembre: sin envíos ni pedidos y pagos (Dirección, 21/12). */
const SHADOW_TOPICS = ["horarios", "sucursales", "obras_sociales", "retiro", "servicios", "tienda_online", "medios_de_pago", "promociones"];

/** La configuración de la sombra de diciembre, sin mapa. Las variantes «en-la-sombra» corren además sin arrastre (`shadow`). */
const SHADOW_STATE = { branchId: null, enabledTopics: SHADOW_TOPICS, draftOnlyEnabledTopics: true };

/** Sin mapa: dice a dónde hay envíos y pide la dirección para que una persona confirme el importe. Todavía no hace falta nadie. */
const NO_MAP_ASKS_ADDRESS: TurnExpect = { outcome: "aclaracion", resolved: ["si hacen envíos"], pending: ["costo del envío: falta la dirección"], says: ["hacemos envíos", "CABA", "Villa Ficticia", "dirección"], notSays: ["$"], human: false };
/**
 * La regla del aviso (decide.ts, hoursNoticeFor): una derivación de un tema le deja un texto al cliente solo si ese tema tiene permiso.
 * La derivación por la regla del costo de envío sale antes del modelo y sin tema, y se lleva el aviso igual. Queda a la vista hasta que
 * Dirección decida si una derivación de un tema apagado lleva el texto de siempre o ninguno. En la sombra no se publica ninguno de los dos.
 */
const NOTICE_WITHOUT_TOPIC = "Con el tema envíos apagado, la derivación por la regla del costo de envío (antes del modelo, sin tema) le deja el aviso al cliente; las que pasan por el modelo no, porque el aviso pide el permiso del tema";
/** Las fallas conocidas de los seis casos del 22/12. `knownOnly` es lo que hoy da distinto, como lo escribe el informe. */
const K22 = {
  afterShipping: { known: "Con una consulta de envío pendiente para una persona, la consulta siguiente de otro tema habilitado no se contesta: pasa entera a la persona", knownOnly: ['falta en la respuesta: "trabajamos con Obra Social Alfa"'] },
  productLost: { known: "Un mensaje nuestro que solo menciona la dirección hace que «Necesito jarabe inventado» se lea como respuesta a un pedido de datos: el producto queda tapado y se vuelve a preguntar", knownOnly: ['pregunta de nuevo: "qué necesitás"', 'falta en la nota: "jarabe inventado"'] },
  /** Revisión de 4.8, con el juez que mira el texto de la derivación. */
  shippingNoticeActual: { known: { actual: NOTICE_WITHOUT_TOPIC }, knownOnly: ["le dejó un texto al cliente y no correspondía"] },
  shippingNoticeBoth: { known: { actual: NOTICE_WITHOUT_TOPIC, redactado: NOTICE_WITHOUT_TOPIC }, knownOnly: ["le dejó un texto al cliente y no correspondía"] },
  benefitActual: {
    known: { actual: "Actual, con el tema envíos apagado: la respuesta de la obra social con el plan agrega «el envío dentro de CABA es sin cargo» y no marca el envío para una persona. Redactado pasa a una persona" },
    knownOnly: ['no tenía que decir: "sin cargo"', "no quedó marcada para el operador"],
  },
  productNoteInShadow: { known: "Con pedidos y pagos fuera de los temas, el pedido pasa a una persona sin nota: el operador no recibe el producto que ya dijo", knownOnly: ['falta en la nota: "jarabe inventado"'] },
} as const;

const AREA_AGAIN = ["Te deje RECOLETA", "ya te dije Recoleta"];

export const CONVERSATIONS: Conversation[] = [
  // ── 17/12-1 · Cercanía, y después una consulta nueva ───────────────────────────────────────────
  {
    name: "cercania-por-barrio-y-despues-obra-social", priority: "17/12-1", about: "Las sucursales de un barrio, sin decir cuál es la más cercana; la pregunta siguiente es otra consulta y se contesta",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: INSURER,
    steps: [
      c("Que sucursal tengo cerca de barrio imaginario?", { outcome: "completa", resolved: ["sucursales cerca"], says: ["Ámbar", "Jazmín"], notSays: ["la más cercana es", "compañero"], human: false, modelCalls: 0 }),
      c("Atienden obra social alfa?", { outcome: "completa", resolved: ["obra social"], says: ["trabajamos con Obra Social Alfa", "Ámbar", "Jazmín", "Rosal", "Villa Ficticia"], notSays: ["Laurel", "compañero"], redundant: ["¿Por qué sucursal", "calle y altura"], human: false }),
    ],
  },
  {
    name: "cercania-con-calle-y-cambio-de-tema", priority: "17/12-1", about: "Sin barrio se pide la calle una vez; con la calle, la más cercana; después cambia de tema a los envíos",
    ...fare,
    steps: [
      c("que sucursal me queda cerca?", { outcome: "aclaracion", pending: ["sucursales cerca: falta el lugar"], says: ["calle y altura"], notSays: ["compañero"], human: false, modelCalls: 0, geoSent: [] }),
      c("Calle Inventada 1234", { outcome: "completa", resolved: ["sucursales cerca"], says: ["Ámbar"], redundant: ["calle y altura"], human: false, geoSent: ["Calle Inventada 1234"] }),
      c("y hacen envios?", { outcome: "completa", resolved: ["si hacen envíos"], says: ["hacemos envíos"], notSays: NO_PERSON_PROMISE, human: false }),
    ],
  },

  // ── 17/12-2 · El costo del envío, escrito de varias formas ─────────────────────────────────────
  ...["Hola, hacen envios? cuato valen?", "Hacen envíos? qué sale?", "qué costo tienen los envíos?", "Costo del envio"].map((text, i): Conversation => ({
    name: `costo-de-envio-escrito-distinto-${i + 1}`, priority: "17/12-2", about: `«${text}»: dice el alcance, pide la dirección una vez y con la dirección dice el importe`,
    ...fare,
    steps: [
      c(text, asksAddress()),
      c("Calle Inventada 1234", tellsFare("Calle Inventada 1234")),
    ],
  })),
  {
    name: "costo-de-envio-en-dos-mensajes", priority: "17/12-2", about: "Primero si hacen envíos y después «q valen?»: la segunda pregunta sigue la consulta, sin repetir la cobertura; en la franja de duda pasa a una persona con un texto",
    ...fare,
    steps: [
      c("hola hacen envios?", { outcome: "completa", resolved: ["si hacen envíos"], says: ["hacemos envíos"], notSays: NO_PERSON_PROMISE, human: false, geoSent: [] }),
      c("q valen?", asksAddressOnly()),
      c("Calle Dudosa 4800", { outcome: "derivacion", pending: ["costo del envío: lo confirma una persona"], says: ["te lo confirma un compañero"], notSays: ["$"], human: true, geoSent: ["Calle Dudosa 4800"], note: ["franja de duda"] }),
    ],
  },
  {
    name: "costo-de-envio-fuera-de-horario", priority: "17/12-2", about: "Con el chat cerrado el importe se dice igual: no necesita a nadie",
    ...fare, base: NIGHT_BASE,
    steps: [
      c("Hola, cuanto sale el envio?", asksAddress({ notSays: [...NO_PERSON_PROMISE, ...NO_CLOSED_NOTICE] })),
      c("Calle Inventada 1234", tellsFare("Calle Inventada 1234", { notSays: ["compañero", ...NO_CLOSED_NOTICE] })),
    ],
  },
  // Fuera de horario (decisión de Dirección del 19/12): lo que se resuelve se contesta; si falta un dato se pide, sin anunciar
  // una derivación; si hace falta una persona, va el texto aprobado con cuándo se retoma, una vez, y sin «en breve».
  {
    name: "fuera-de-horario-el-costo-lo-confirma-una-persona", priority: "17/12-5", about: "Con el chat cerrado y una dirección en la franja de duda: el aviso completo va recién cuando hace falta una persona, y dice cuándo se retoma",
    ...fare, base: NIGHT_BASE,
    steps: [
      c("cuanto sale el envio?", asksAddress({ notSays: [...NO_PERSON_PROMISE, ...NO_CLOSED_NOTICE] })),
      c("Calle Dudosa 4800", { outcome: "derivacion", pending: ["costo del envío: lo confirma una persona"], says: ["te lo confirma un compañero", "no estamos atendiendo", "mañana"], notSays: ["en breve", "$"], human: true }),
    ],
  },
  {
    name: "fuera-de-horario-pide-el-dato-sin-anunciar-nada", priority: "17/12-5", about: "Con el chat cerrado, si falta el producto se pregunta y nada más; el aviso va con la derivación, y a la consulta siguiente solo se le dice cuándo se responde",
    knowledge: "envio_costo", base: NIGHT_BASE, state: { branchId: null }, script: reads(["precio"]),
    steps: [
      c("Necesito un precio", { outcome: "aclaracion", pending: ["precio: falta el producto"], says: ["de qué producto"], notSays: NO_CLOSED_NOTICE, human: false, modelCalls: 0 }),
      c("jarabe inventado 600", { outcome: "derivacion", pending: ["precio: lo confirma una persona"], says: ["precio", "no estamos atendiendo", "mañana"], notSays: ["en breve"], redundant: ["de qué producto"], human: true }),
      c("y cuanto sale la crema ficticia?", { outcome: "derivacion", pending: ["precio: lo confirma una persona"], says: ["precio", "mañana"], notSays: ["en breve", "no estamos atendiendo", "Dejanos tu consulta"], human: true }),
    ],
  },
  {
    name: "domingo-el-aviso-de-que-no-hay-envios-se-conserva", priority: "17/12-5", about: "Un domingo, el aviso operativo de que no hay envíos va igual, junto con el pedido de la dirección",
    ...fare, base: "2026-12-20T15:00:00.000Z",
    steps: [
      c("cuanto sale el envio?", asksAddress({ says: ["hacemos envíos", "calle", "altura", "Domingos y feriados no hay envíos"], notSays: [...NO_PERSON_PROMISE, ...NO_CLOSED_NOTICE] })),
    ],
  },

  // ── 17/12-3 · Una consulta de precio no es un pedido ───────────────────────────────────────────
  ...([["en-horario", DEFAULT_BASE, "en breve"]] as const).map(([when, base, says]): Conversation => ({
    name: `precio-pregunta-el-producto-una-vez-${when}`, priority: "17/12-3", about: "Pregunta de qué producto una sola vez, pasa a una persona con un texto, y no abre un pedido",
    knowledge: "envio_costo", base, state: { branchId: null }, script: reads(["precio"]),
    steps: [
      c("Necesito un precio", { outcome: "aclaracion", pending: ["precio: falta el producto"], says: ["de qué producto"], human: false, modelCalls: 0 }),
      c("jarabe inventado 600", { outcome: "derivacion", pending: ["precio: lo confirma una persona"], says: ["precio", says], notSays: ["retirás", "enviamos", "dirección", "pago"], redundant: ["de qué producto"], human: true }),
      c("Solo el precio", { outcome: "derivacion", pending: ["precio: lo confirma una persona"], says: ["precio"], notSays: ["retirás", "enviamos", "dirección", "pago"], redundant: ["de qué producto"], human: true }),
    ],
  })),
  {
    name: "precio-y-despues-lo-pide", priority: "17/12-3", about: "Después de la consulta de precio dice que lo quiere: se retoma el producto sin volver a preguntarlo",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: reads(["precio"], { intent: "pedido" }),
    steps: [
      c("cuanto sale el jarabe inventado?", { outcome: "derivacion", pending: ["precio: lo confirma una persona"], says: ["precio"], human: true }),
      c("Bueno, mandámelo", { outcome: "aclaracion", pending: ["pedido: falta la dirección"], says: ["dirección"], redundant: ["qué producto", "qué necesitás", "retirás"], human: true, note: ["jarabe inventado"], known: K.productLost, knownOnly: ONLY.productLost }),
    ],
  },

  // ── 17/12-4 · Tres consultas en un mensaje ─────────────────────────────────────────────────────
  {
    name: "tres-consultas-en-un-mensaje", priority: "17/12-4", about: "Obra social, envíos y un precio juntos: contesta lo que tiene respaldo y deja a la vista solo lo pendiente",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: reads(["obras_sociales", "envios", "precio"]),
    steps: [
      c("¿Atienden Obra Social Alfa, hacen envíos y cuánto sale el jarabe inventado?", {
        outcome: "parcial", resolved: ["obra social", "si hacen envíos"], pending: ["precio: lo confirma una persona"],
        says: ["trabajamos con Obra Social Alfa", "hacemos envíos", "precio"], notSays: ["$"], human: true, known: K.insurerWithShipping, knownOnly: ONLY.insurerWithShipping,
      }),
    ],
  },

  // ── 17/12-5 · Fuera de horario, y cuando la redacción falla ────────────────────────────────────
  {
    name: "fuera-de-horario-el-aviso-no-tapa-la-consulta-siguiente", priority: "17/12-5", about: "Tres consultas de precio con el chat cerrado, la última sin repetir «cuánto sale»: cada una tiene su confirmación, y cuándo se retoma se dice las dos veces sin repetir el aviso entero",
    knowledge: "envio_costo", base: NIGHT_BASE, state: { branchId: null }, script: reads(["precio"]),
    steps: [
      c("cuanto sale el jarabe inventado?", { outcome: "derivacion", pending: ["precio: lo confirma una persona"], says: ["precio de Jarabe inventado", "mañana"], notSays: ["en breve"], human: true }),
      c("y cuanto sale la crema ficticia?", { outcome: "derivacion", pending: ["precio: lo confirma una persona"], says: ["precio", "mañana"], notSays: ["en breve", "Dejanos tu consulta"], human: true }),
      c("y el jarabe ficticio?", { outcome: "derivacion", pending: ["precio: lo confirma una persona"], says: ["precio", "mañana"], notSays: ["en breve", "Dejanos tu consulta"], human: true, known: K.elliptical, knownOnly: ONLY.elliptical }),
    ],
  },
  {
    name: "redaccion-rechazada-se-redacta-de-nuevo", priority: "17/12-5", about: "El primer texto del modelo no pasa una regla; el segundo sí, y sale una sola respuesta", styles: ["redactado"],
    knowledge: "con_call_center", base: DEFAULT_BASE, state: { branchId: null },
    script: { ...SHIPPING, compose: (input: ComposeInput & { rejected?: unknown }) => ({ sentences: [{ text: "Sí, hacemos envíos a domicilio en {z1}.", facts: ["z1"] }, ...(input.rejected === undefined ? [{ text: "El costo depende de la zona.", facts: ["z1"] }] : [])], unanswered: [2] }) },
    steps: [
      c("hola, hacen envios? que valen?", { outcome: "parcial", resolved: ["si hacen envíos"], pending: ["costo del envío: falta la dirección"], says: ["hacemos envíos", "dirección"], notSays: ["depende de la zona"], human: false, modelCalls: 4 }),
    ],
  },
  {
    name: "modelo-caido-pasa-a-una-persona", priority: "17/12-5", about: "Si el modelo no contesta no sale nada inventado: la consulta queda para una persona",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: { classify: { failure: "error" }, understand: { failure: "error" } },
    steps: [
      c("¿Atienden Obra Social Alfa?", { outcome: "derivacion", pending: ["obra social: la contesta una persona"], human: true }),
    ],
  },

  // ── 18/12-1 · El cliente aclara una pregunta de envío ──────────────────────────────────────────
  {
    name: "aclara-el-costo-desde-el-primer-mensaje", priority: "18/12-1", about: "«hacen envios? cuando cobran?»: contesta que hay envíos y pregunta qué quiso decir, con el texto aprobado por Dirección (20/12); «Costo del envio» pide la dirección; con la dirección, el importe",
    ...fare,
    steps: [
      c("hola, hacen envios? cuando cobran?", asksWhenOrCost()),
      c("Costo del envio", asksAddressOnly()),
      c("Calle Inventada 1234", tellsFare("Calle Inventada 1234")),
    ],
  },
  // La respuesta a esa pregunta, aunque sea corta, se lee con la pregunta: sale de la conversación, no de un estado guardado.
  ...["el costo", "lo primero", "cuanto sale", "cuánto cuesta el envío"].map((answer, i): Conversation => ({
    name: `cuando-cobran-contesta-el-costo-${i + 1}`, priority: "18/12-1", about: `Después de la pregunta aprobada, «${answer}» sigue con el costo: se pide la dirección sin repetir que hay envíos, y con la dirección va el importe`,
    ...fare,
    steps: [
      c("hola, hacen envios? cuando cobran?", asksWhenOrCost()),
      c(answer, asksAddressOnly({ modelCalls: 0 })),
      c("Calle Inventada 1234", tellsFare("Calle Inventada 1234")),
    ],
  })),
  ...["lo segundo", "cuando se paga", "el pago"].map((answer, i): Conversation => ({
    name: `cuando-cobran-contesta-el-pago-${i + 1}`, priority: "18/12-1", about: `Después de la pregunta aprobada, «${answer}» es el momento del pago: no hay un dato cargado para eso, lo contesta una persona, y no se le pide la dirección`,
    ...fare,
    steps: [
      c("hola, hacen envios? cuando cobran?", asksWhenOrCost()),
      c(answer, { outcome: "derivacion", pending: ["momento del pago del envío: lo contesta una persona"], notSays: ["$", "calle", "altura", "¿Querés saber"], human: true, geoSent: [], modelCalls: 0 }),
    ],
  })),
  ...["hola, hacen envios? cuanto cobran?", "hola, hacen envios? cuánto sale?", "hola, hacen envios? que costo tiene?"].map((asked, i): Conversation => ({
    name: `cuanto-cobran-dicho-claro-no-pide-aclaracion-${i + 1}`, priority: "18/12-1", about: `«${asked}» es la pregunta por el costo, sin vueltas: se sigue con el cálculo, sin la pregunta de aclaración`,
    ...fare,
    steps: [
      c(asked, asksAddress({ notSays: [...NO_PERSON_PROMISE, "¿Querés saber"], modelCalls: 0 })),
      c("Calle Inventada 1234", tellsFare("Calle Inventada 1234")),
    ],
  })),
  {
    name: "cuando-cobran-despues-de-saber-que-hay-envios", priority: "18/12-1", about: "Ya se le dijo que hay envíos y pregunta «cuando cobran?»: va solo la pregunta de aclaración, sin el saludo ni repetir que hay envíos, y una sola vez",
    ...fare,
    steps: [
      c("hacen envios?", asksAddress()),
      c("cuando cobran?", { outcome: "aclaracion", pending: ["«cuando cobran»: falta saber si es el costo o el momento del pago"], says: [WHEN_OR_COST], notSays: [...NO_PERSON_PROMISE, "Hola", "hacemos envíos"], human: false, geoSent: [], modelCalls: 0 }),
      c("cuanto sale", asksAddressOnly({ modelCalls: 0 })),
      c("Calle Inventada 1234", tellsFare("Calle Inventada 1234")),
    ],
  },
  {
    name: "cuando-cobran-sin-saludo-y-fuera-de-horario", priority: "18/12-1", about: "Sin saludar no va el «¡Hola!»; con el chat cerrado la pregunta va igual, sin el aviso; y si era el pago, pasa a una persona sin «en breve»",
    ...fare, base: NIGHT_BASE,
    steps: [
      c("hacen envios? cuando cobran?", asksWhenOrCost({ says: [`Sí, hacemos envíos a domicilio. ${WHEN_OR_COST}`], notSays: [...NO_PERSON_PROMISE, ...NO_CLOSED_NOTICE, "Hola", "calle"] })),
      c("cuando se paga", { outcome: "derivacion", pending: ["momento del pago del envío: lo contesta una persona"], notSays: ["$", "calle", "en breve"], human: true, geoSent: [], modelCalls: 0 }),
    ],
  },
  {
    name: "cuando-cobran-sin-el-servicio-de-mapas", priority: "18/12-1", about: "Sin el cálculo del costo la pregunta de aclaración es la misma; si era el costo, va el texto de siempre: la dirección, y el costo lo confirma una persona",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: SHIPPING,
    steps: [
      c("hola, hacen envios? cuando cobran?", asksWhenOrCost({ geoSent: undefined })),
      c("el costo", { outcome: "aclaracion", pending: ["costo del envío: falta la dirección, y lo confirma una persona"], says: ["hacemos envíos", "dirección", "te confirma el costo"], notSays: ["$", "¿Querés saber"], modelCalls: 0 }),
    ],
  },
  // Precisión de Dirección: el «¡Hola!» va solo si el cliente saludó, una sola vez, al inicio de la conversación.
  {
    name: "cuando-cobran-el-hola-va-una-sola-vez", priority: "18/12-1", about: "Saludó y es lo primero que se le contesta: va el «¡Hola!». Lo que sigue en la conversación no vuelve a saludar, aunque el cliente salude otra vez",
    ...fare,
    steps: [
      c("hola, hacen envios? cuando cobran?", asksWhenOrCost()),
      c("hola, el costo", asksAddressOnly({ notSays: [...NO_PERSON_PROMISE, "Hola"] })),
      c("Calle Inventada 1234", tellsFare("Calle Inventada 1234", { notSays: [...NO_PERSON_PROMISE, "Hola"] })),
    ],
  },
  {
    name: "cuando-cobran-despues-del-saludo-no-repite-el-hola", priority: "18/12-1", about: "Al «Hola» solo ya se le contestó con el saludo: la pregunta de aclaración que sigue va sin el «¡Hola!», aunque salude de nuevo",
    ...fare,
    steps: [
      c("Hola", { outcome: "aclaracion", says: ["¡Hola! ¿En qué te puedo ayudar?"], human: false, modelCalls: 0 }),
      c("hola, hacen envios? cuando cobran?", asksWhenOrCost({ says: [`Sí, hacemos envíos a domicilio. ${WHEN_OR_COST}`], notSays: [...NO_PERSON_PROMISE, "calle", "Hola"] })),
    ],
  },
  {
    name: "cuando-cobran-en-otro-tramo-no-lleva-el-hola", priority: "18/12-1", about: "La conversación se reabre y el cliente saluda: no es el inicio de la conversación, y no hay nada guardado del tramo anterior. Sale de los mensajes de la foto",
    ...fare,
    steps: [
      c("hola, hacen envios? cuando cobran?", asksWhenOrCost()),
      c("el pago", { outcome: "derivacion", human: true, notSays: ["Hola"] }),
      { wait: 600 },
      { reopen: true },
      c("hola, hacen envios? cuando cobran?", asksWhenOrCost({ says: [`Sí, hacemos envíos a domicilio. ${WHEN_OR_COST}`], notSays: [...NO_PERSON_PROMISE, "calle", "Hola"] })),
    ],
  },
  // Revisión de Codex (20/12) sobre la pregunta de aclaración.
  ...["El costo y qué dosis tomo?", "¿cuánto jarabe inventado puedo tomar?"].map((answer, i): Conversation => ({
    name: `cuando-cobran-y-una-consulta-clinica-${i + 1}`, priority: "18/12-1", about: `Después de la pregunta aprobada, «${answer}» no es la respuesta: trae una consulta clínica, y pasa a una persona sin pedirle la calle`,
    ...fare,
    steps: [
      c("hola, hacen envios? cuando cobran?", asksWhenOrCost()),
      c(answer, { outcome: "derivacion", pending: ["consulta clínica: la contesta una persona"], notSays: ["calle", "altura", "$"], human: true, geoSent: [] }, reads(["otra"], { matter: "consulta_clinica" })),
    ],
  })),
  {
    name: "cuando-cobran-el-costo-con-la-direccion", priority: "18/12-1", about: "«El costo. Calle Inventada 1234»: era el costo y ya pasó la dirección, se le dice el importe sin pedírsela",
    ...fare,
    steps: [
      c("hola, hacen envios? cuando cobran?", asksWhenOrCost()),
      c("El costo. Calle Inventada 1234", tellsFare("Calle Inventada 1234")),
    ],
  },
  {
    name: "cuando-cobran-el-costo-con-la-direccion-despues-de-una-coma", priority: "18/12-1", about: "«el costo, es Calle Inventada 1234»: al servicio de mapas sale solo la dirección",
    ...fare,
    steps: [
      c("hola, hacen envios? cuando cobran?", asksWhenOrCost()),
      c("el costo, es Calle Inventada 1234", tellsFare("Calle Inventada 1234")),
    ],
  },
  {
    name: "cuando-cobran-un-domingo", priority: "18/12-1", about: "Un domingo, la aclaración aprobada va textual y con el aviso de que ese día no hay envíos, una sola vez",
    ...fare, base: "2026-12-20T15:00:00.000Z",
    steps: [
      c("hola, hacen envios? cuando cobran?", asksWhenOrCost({ says: [`¡Hola! Sí, hacemos envíos a domicilio. ${WHEN_OR_COST} Domingos y feriados no hay envíos.`] })),
      c("el costo", asksAddressOnly({ notSays: [...NO_PERSON_PROMISE, "Domingos"], modelCalls: 0 })),
    ],
  },
  {
    name: "cuando-cobran-un-domingo-ya-avisado", priority: "18/12-1", about: "Un domingo, si el aviso de que no hay envíos ya se le dijo, la aclaración no lo repite",
    ...fare, base: "2026-12-20T15:00:00.000Z",
    steps: [
      c("hacen envios?", asksAddress({ says: ["hacemos envíos", "calle", "Domingos y feriados no hay envíos"] })),
      c("cuando cobran?", { outcome: "aclaracion", says: [WHEN_OR_COST], notSays: [...NO_PERSON_PROMISE, "Domingos", "hacemos envíos"], human: false, geoSent: [], modelCalls: 0 }),
    ],
  },
  {
    name: "costo-con-el-historial-de-la-captura-un-domingo", priority: "18/12-1", about: "Un domingo, «Costo del envio» después de una respuesta que no traía el aviso: se pide la dirección y se avisa que ese día no hay envíos",
    ...fare, base: "2026-12-20T15:00:00.000Z",
    steps: [
      c("hola, hacen envios? cuando cobran?"),
      agente("Sí, hacemos envíos a domicilio en CABA y Villa Ficticia. Lo demás te lo confirma un compañero en breve."),
      c("Costo del envio", asksAddressOnly({ says: ["calle", "altura", "Domingos y feriados no hay envíos"] })),
    ],
  },
  {
    name: "cuando-cobran-de-noche-sin-el-servicio-de-mapas", priority: "18/12-1", about: "Con el chat cerrado y sin el cálculo del costo: si era el costo, se le pide la dirección y se le dice cuándo se retoma, sin «en breve»",
    knowledge: "envio_costo", base: NIGHT_BASE, state: { branchId: null }, script: SHIPPING,
    steps: [
      c("hola, hacen envios? cuando cobran?", asksWhenOrCost({ geoSent: undefined, notSays: [...NO_PERSON_PROMISE, ...NO_CLOSED_NOTICE, "calle"] })),
      c("el costo", { outcome: "aclaracion", pending: ["costo del envío: falta la dirección, y lo confirma una persona"], says: ["dirección", "te confirma el costo", "Retomamos mañana a las 9"], notSays: ["en breve", "$"], modelCalls: 0 }),
    ],
  },
  {
    name: "cuanto-sale-despues-de-cambiar-de-tema", priority: "18/12-1", about: "Preguntó por envíos, después por el precio de un producto y se le contestó eso: «¿Y cuánto sale?» ya no es el costo del envío, no se le pide la calle",
    ...fare,
    steps: [
      c("hacen envios?", asksAddress()),
      c("cuanto sale el jarabe inventado?", { outcome: "derivacion", says: ["precio"], notSays: ["calle"], human: true }, reads(["precio"])),
      c("¿Y cuánto sale?", { outcome: "aclaracion", pending: ["precio: falta el producto"], notSays: ["calle", "altura", "$"], geoSent: [] }, reads(["precio"])),
    ],
  },
  {
    name: "cuanto-sale-despues-del-importe", priority: "18/12-1",
    about: "Ya se le dijo el importe y repite «¿Cuánto sale?»: no se le pide la calle de nuevo. Puede ser el envío o un producto: se le pregunta, una sola vez, antes de pasar a una persona (precisión de Dirección). Si repite la pregunta, ahí sí pasa",
    ...fare,
    steps: [
      c("hacen envios?", asksAddress()),
      c("Calle Inventada 1234", tellsFare("Calle Inventada 1234")),
      c("¿Cuánto sale?", asksCostOfWhat(), reads(["precio"])),
      c("¿cuánto sale?", { outcome: "derivacion", notSays: ["Pasame tu calle", "necesito la calle", "precio de un producto"], redundant: ["calle y altura"], human: true, modelCalls: 0, geoSent: [] }, reads(["precio"])),
    ],
  },
  {
    name: "cuanto-sale-despues-del-importe-era-el-envio", priority: "18/12-1", about: "A la pregunta de aclaración contesta que era el envío: el importe ya se le dijo y lo vuelve a preguntar, lo ve una persona; no se le pide la calle otra vez",
    ...fare,
    steps: [
      c("hacen envios?", asksAddress()),
      c("Calle Inventada 1234", tellsFare("Calle Inventada 1234")),
      c("y cuanto sale?", asksCostOfWhat()),
      c("el envío", { outcome: "derivacion", notSays: ["Pasame tu calle", "necesito la calle", "precio"], redundant: ["calle y altura"], human: true, note: ["Consulta de costo de envío.", "Tarifa de la planilla: $6.000"], modelCalls: 0, geoSent: [] }),
    ],
  },
  {
    name: "cuanto-sale-despues-del-importe-era-un-producto", priority: "18/12-1", about: "A la pregunta de aclaración contesta con un producto: sigue como una consulta de precio, que confirma una persona; no se toma como el costo del envío",
    ...fare,
    steps: [
      c("hacen envios?", asksAddress()),
      c("Calle Inventada 1234", tellsFare("Calle Inventada 1234")),
      c("¿Cuánto sale?", asksCostOfWhat()),
      c("el jarabe inventado", { outcome: "derivacion", pending: ["precio: lo confirma una persona"], says: ["te confirma el precio"], notSays: ["calle", "envío", "$"], human: true, modelCalls: 0, geoSent: [] }),
    ],
  },
  {
    name: "cuanto-sale-despues-del-importe-era-un-producto-sin-decir-cual", priority: "18/12-1", about: "Contesta que era un producto y no dice cuál: se le pregunta cuál, y con el producto pasa a una persona como cualquier consulta de precio",
    ...fare,
    steps: [
      c("hacen envios?", asksAddress()),
      c("Calle Inventada 1234", tellsFare("Calle Inventada 1234")),
      c("cuanto es?", asksCostOfWhat()),
      c("el producto", { outcome: "aclaracion", pending: ["precio: falta el producto"], says: ["de qué producto"], notSays: ["calle", "$", "compañero"], human: false, modelCalls: 0, geoSent: [] }),
      c("el jarabe inventado", { outcome: "derivacion", pending: ["precio: lo confirma una persona"], says: ["te confirma el precio"], notSays: ["calle", "$"], human: true, modelCalls: 0, geoSent: [] }),
    ],
  },
  {
    name: "aclara-el-costo-con-el-historial-de-la-captura", priority: "18/12-1", about: "Con la respuesta anterior tal como salió: «Costo del envio» aclara el motivo, se pide la dirección sin repetir la cobertura ni prometer una persona, y se dice el importe",
    ...fare,
    steps: [
      c("hola, hacen envios? cuando cobran?"),
      agente("Sí, hacemos envíos a domicilio en CABA y Villa Ficticia. Lo demás te lo confirma un compañero en breve."),
      c("Costo del envio", asksAddressOnly()),
      c("Calle Inventada 1234", tellsFare("Calle Inventada 1234")),
    ],
  },
  {
    name: "aclara-el-costo-con-una-persona-atendiendo", priority: "18/12-1", about: "Si una persona tomó la conversación, el agente no le escribe al cliente",
    ...fare,
    steps: [
      c("hola, hacen envios? cuando cobran?"),
      agente("Sí, hacemos envíos a domicilio en CABA y Villa Ficticia. Lo demás te lo confirma un compañero en breve."),
      { state: { assignee: "persona" } },
      { from: "operador", text: "Hola, te ayudo con eso." },
      c("Costo del envio", { outcome: "silencio", geoSent: [], modelCalls: 0 }),
    ],
  },

  // ── 18/12-2 · El barrio llega antes que la esquina, y el plan ya define el costo ───────────────
  {
    name: "plan-con-envio-sin-cargo-alcanza-el-barrio", priority: "18/12-2", about: "Con el plan que tiene el envío sin cargo en toda CABA, el barrio alcanza: no hace falta la esquina ni el servicio de mapas",
    ...fare, script: PLAN,
    steps: [
      c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", resolved: ["obra social", "envío con el plan"], says: ["Alfa Plan Anticonceptivos", "sin cargo"], human: false, geoSent: [] }),
      c("estoy en Recoleta", freeInCity()),
    ],
  },
  ...AREA_AGAIN.map((text, i): Conversation => ({
    name: `plan-repite-el-barrio-${i + 1}`, priority: "18/12-2", about: `Con el historial de la captura, «${text}»: se reconoce el barrio que ya había dicho y se contesta que es sin cargo`,
    ...fare, script: PLAN,
    steps: [
      c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?"),
      agente("Sí, trabajamos con Alfa Plan Anticonceptivos. El envío dentro de CABA es sin cargo. Un operador te confirma la cobertura de tu receta."),
      c("estoy en Recoleta"),
      agente("Para decirte el costo necesito la calle y la altura, o una esquina."),
      c("Inventados y Supuestas"),
      agente("¿En qué barrio o localidad queda? Así te digo el costo."),
      c(text, freeInCity({ redundant: ["barrio o localidad", "entre qué calles"], geoNever: ["Te deje", "ya te dije", "Alfa", "anticonceptiv"], geoSent: undefined })),
    ],
  })),
  {
    name: "plan-con-el-barrio-dicho-la-calle-no-hace-falta-ubicarla", priority: "18/12-2", about: "Con el plan y el barrio ya dichos, si después pasa una calle no se la busca: el servicio de mapas puede fallar y el envío sigue siendo sin cargo",
    ...fare, script: PLAN,
    steps: [
      c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
      c("estoy en Recoleta", freeInCity()),
      c("Calle Perdida 55", { outcome: "completa", resolved: ["costo del envío con el plan"], says: ["sin cargo"], notSays: ["compañero", "$"], redundant: ["barrio o localidad", "entre qué calles"], human: false, geoSent: [] }),
    ],
  },
  {
    name: "plan-con-la-calle-y-el-barrio-juntos", priority: "18/12-2", about: "Con el plan, la calle y el barrio porteño en el mismo mensaje: sin cargo, sin depender del servicio de mapas",
    ...fare, script: PLAN,
    steps: [
      c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
      c("Calle Perdida 55, Recoleta", { outcome: "completa", resolved: ["costo del envío con el plan"], says: ["sin cargo"], notSays: ["compañero", "$"], redundant: ["barrio o localidad"], human: false, geoSent: [] }),
    ],
  },
  {
    name: "plan-con-la-calle-sin-barrio-se-ubica", priority: "18/12-2", about: "Con el plan y una calle sin barrio, la zona no se sabe: se ubica la dirección como siempre",
    ...fare, script: PLAN,
    steps: [
      c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
      c("Calle Inventada 1234", { outcome: "completa", says: ["sin cargo"], notSays: ["compañero", "$"], human: false, geoSent: ["Calle Inventada 1234"] }),
    ],
  },
  {
    name: "sin-plan-barrio-y-despues-esquina", priority: "18/12-2", about: "Sin beneficio, primero el barrio y después la esquina: al servicio de mapas salen los dos datos del mismo envío",
    ...fare,
    steps: [
      c("cuanto sale el envio?", asksAddress()),
      c("Recoleta", { outcome: "aclaracion", pending: ["costo del envío: falta la calle"], says: ["calle"], notSays: ["compañero"], human: false, geoSent: [] }),
      c("Inventados y Supuestas", tellsFare("Inventados y Supuestas, Recoleta", { redundant: ["barrio o localidad"] })),
    ],
  },
  {
    name: "sin-plan-esquina-y-despues-barrio", priority: "18/12-2", about: "El otro orden: una calle que sola no alcanza, y después el barrio. Mismo destino y mismo importe",
    ...fare,
    steps: [
      c("cuanto sale el envio?", asksAddress()),
      c("Calle Melliza 300", { outcome: "aclaracion", pending: ["costo del envío: falta el barrio"], says: ["barrio o localidad"], notSays: ["compañero"], human: false, geoSent: ["Calle Melliza 300"] }),
      c("Recoleta", tellsFare("Calle Melliza 300, Recoleta")),
    ],
  },
  {
    name: "plan-esta-en-un-barrio-pero-es-para-otra-localidad", priority: "18/12-2", about: "Dice dónde está pero el envío es para otro lado: el beneficio de CABA no se aplica",
    ...fare, script: PLAN,
    steps: [
      c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
      c("estoy en Recoleta pero es para Villa Ficticia", { outcome: "aclaracion", pending: ["costo del envío fuera de CABA: falta la dirección"], says: ["calle"], notSays: ["es sin cargo", "a Recoleta"], geoNever: ["Recoleta", "Alfa"] }),
    ],
  },

  {
    name: "plan-costo-del-envio-junto-con-otra-pregunta", priority: "18/12-2", styles: ["redactado"],
    about: "Redactado, con el plan en la conversación: el costo del envío queda pendiente junto con otra consulta. El cierre conserva el beneficio en CABA y pide la calle para afuera; no promete a una persona por el costo",
    ...fare, script: PLAN,
    steps: [
      c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
      c("¿Cuánto cuesta el envío y aceptan tarjeta?", { outcome: "parcial", says: ["dentro de CABA es sin cargo", "calle y altura", "te digo el costo"], notSays: ["te confirma el costo", "también el costo", "pasame tu dirección"], human: true, geoSent: [] },
        reads(["costo_envio", "medios_de_pago"], { contraceptive: true })),
    ],
  },
  // Revisión de Codex (20/12) sobre la memoria del destino.
  {
    name: "barrio-dicho-y-la-calle-no-se-ubica-ahi", priority: "18/12-2", about: "La calle no se ubica en la localidad que dijo: no se busca en otro lado ni se cotiza otra dirección; se le pregunta",
    ...fare,
    steps: [
      c("Estoy en Villa Ficticia, ¿hacen envíos?", { outcome: "aclaracion", says: ["hacemos envíos a Villa Ficticia", "calle"], human: false, geoSent: [] }),
      c("Calle Inventada 1234", { outcome: "aclaracion", pending: ["costo del envío: la dirección no se ubica en esa localidad"], says: ["¿"], notSays: ["$", "sin cargo"], geoSent: ["Calle Inventada 1234, Villa Ficticia"] }),
    ],
  },
  {
    name: "barrio-y-calle-seguidos-sin-respuesta-en-el-medio", priority: "18/12-2", about: "Dos mensajes seguidos, sin que nadie conteste en el medio (así llega en sombra): el barrio del primero vale para la calle del segundo",
    ...fare,
    steps: [
      c("Estoy en Villa Ficticia, ¿hacen envíos?"),
      c("Calle Inventada 1234", { outcome: "aclaracion", says: ["¿"], notSays: ["$", "sin cargo"], geoSent: ["Calle Inventada 1234, Villa Ficticia"] }),
    ],
  },
  {
    name: "barrio-y-calle-seguidos-se-ubica", priority: "18/12-2", about: "Lo mismo con una calle que sí está en ese barrio: una sola búsqueda, con el barrio, y el importe",
    ...fare,
    steps: [
      c("estoy en Belgrano, hacen envios?"),
      c("Calle Melliza 300", tellsFare("Calle Melliza 300, Belgrano", { redundant: ["barrio o localidad"] })),
    ],
  },
  {
    name: "barrio-corregido-y-la-calle-enseguida", priority: "18/12-2", about: "Había dicho Belgrano; después manda «Recoleta» y la calle en dos mensajes seguidos: vale Recoleta, lo último que dijo",
    ...fare,
    steps: [
      c("estoy en Belgrano, hacen envios?", { outcome: "aclaracion", says: ["hacemos envíos a Belgrano", "calle"], human: false, geoSent: [] }),
      c("Recoleta"),
      c("Calle Melliza 300", tellsFare("Calle Melliza 300, Recoleta", { geoNever: ["Belgrano"] })),
    ],
  },
  {
    name: "barrio-dicho-para-la-sucursal-no-es-el-destino", priority: "18/12-2", about: "El barrio que dio para saber qué sucursal le queda cerca no es a dónde va el envío: la calle sale sola y se le pregunta el barrio",
    ...fare,
    steps: [
      c("que sucursal me queda cerca?"),
      agente("¿En qué barrio o localidad estás? Así te digo qué sucursales tenés cerca."),
      c("Belgrano"),
      agente("Cerca de Belgrano tenés TKL Inventada A (Calle Inventada 100)."),
      c("¿Hacen envíos?", asksAddress()),
      c("Calle Melliza 300", { outcome: "aclaracion", pending: ["costo del envío: falta el barrio"], says: ["barrio o localidad"], notSays: ["$"], human: false, geoSent: ["Calle Melliza 300"], geoNever: ["Belgrano"] }),
    ],
  },
  {
    name: "barrio-dicho-con-la-obra-social-no-es-el-destino", priority: "18/12-2", about: "El barrio que vino con la consulta por una obra social tampoco es a dónde va el envío",
    ...fare,
    steps: [
      c("soy de Belgrano, atienden Obra Social Alfa?"),
      agente("Sí, trabajamos con Obra Social Alfa."),
      c("¿Hacen envíos?", asksAddress()),
      c("Calle Melliza 300", { outcome: "aclaracion", pending: ["costo del envío: falta el barrio"], says: ["barrio o localidad"], notSays: ["$"], human: false, geoSent: ["Calle Melliza 300"], geoNever: ["Belgrano"] }),
    ],
  },
  {
    name: "barrio-dicho-con-la-obra-social-y-el-envio-si-es-el-destino", priority: "18/12-2", about: "Si en ese mismo mensaje habla del envío, el barrio es el del envío",
    ...fare,
    steps: [
      c("soy de Belgrano, con Obra Social Alfa hacen envíos?"),
      agente("Sí, hacemos envíos a Belgrano. Pasame tu calle y altura, o una esquina, y te digo el costo."),
      c("Calle Melliza 300", tellsFare("Calle Melliza 300, Belgrano", { redundant: ["barrio o localidad"] })),
    ],
  },
  {
    name: "quien-recibe-no-es-la-localidad", priority: "18/12-2", about: "«El envío es para Pilar, mi hermana»: es quien lo recibe, y no sale al servicio de mapas como localidad",
    ...fare,
    steps: [
      c("hacen envios?", asksAddress()),
      c("El envío es para Pilar, mi hermana", { outcome: "aclaracion", says: ["calle"], notSays: ["$", "Pilar"], geoSent: [] }),
      c("Avenida Falsa 800", { outcome: "derivacion", notSays: ["$"], geoSent: ["Avenida Falsa 800"], geoNever: ["Pilar"] }),
    ],
  },
  {
    name: "plan-quien-recibe-no-es-el-barrio", priority: "18/12-2", about: "Con el plan, «es para Flores, mi hermana» no confirma envío sin cargo a Flores: se le pide la dirección",
    ...fare, script: PLAN,
    steps: [
      c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
      c("es para Flores, mi hermana", { outcome: "aclaracion", says: ["calle"], notSays: ["es sin cargo", "a Flores"], geoSent: [] }),
    ],
  },
  {
    name: "plan-corrige-el-destino-a-otra-localidad", priority: "18/12-2", about: "Con el plan y Recoleta ya reconocida, «Es para Villa Ficticia» reemplaza el destino: el beneficio de CABA ya no se confirma",
    ...fare, script: PLAN,
    steps: [
      c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
      c("estoy en Recoleta", freeInCity()),
      c("Es para Villa Ficticia", { outcome: "aclaracion", says: ["calle"], notSays: ["es sin cargo", "a Recoleta"], geoSent: [] }),
      c("Avenida Falsa 800", { outcome: "derivacion", notSays: ["sin cargo", "$"], geoSent: ["Avenida Falsa 800, Villa Ficticia"], geoNever: ["Recoleta"], human: true }),
    ],
  },
  ...[["Estoy en Villa Ficticia pero es para Recoleta", "Perdón, mejor en Villa Ficticia"], ["pero es para Recoleta\nperdón, es en Villa Ficticia"]].map((said, i): Conversation => ({
    name: `plan-corrige-el-destino-antes-de-la-respuesta-${i + 1}`, priority: "18/12-2", about: "Con el plan, dice un destino y lo corrige antes de que se le conteste (en otro mensaje o en otra línea): vale la última corrección",
    ...fare, script: PLAN,
    steps: [
      c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
      ...said.slice(0, -1).map((text) => c(text)),
      c(said[said.length - 1], { outcome: "aclaracion", says: ["calle"], notSays: ["es sin cargo", "a Recoleta"], geoSent: [] }),
    ],
  })),

  // ── 18/12-3 · El barrio viene en la pregunta inicial, sin beneficio ────────────────────────────
  {
    name: "barrio-en-la-pregunta-y-despues-la-calle", priority: "18/12-3", about: "«estoy en Belgrano, hacen envios?»: sí a ese barrio y la oferta de calcular; con la calle, el barrio que ya dijo se usa sin volver a preguntarlo",
    ...fare,
    steps: [
      c("hola, estoy en Belgrano, hacen envios?", { outcome: "completa", resolved: ["si hacen envíos a su barrio"], says: ["envíos a Belgrano"], notSays: NO_PERSON_PROMISE, human: false, geoSent: [] }),
      c("Calle Melliza 300", tellsFare("Calle Melliza 300, Belgrano", { redundant: ["barrio o localidad"] })),
    ],
  },
  {
    name: "barrio-en-la-pregunta-con-el-texto-anterior", priority: "18/12-3", about: "Lo mismo después del texto que pedía la dirección: no depende de la frase del agente",
    ...fare,
    steps: [
      c("hola, estoy en Belgrano, hacen envios?"),
      agente("Sí, hacemos envíos a domicilio en CABA y Villa Ficticia. Pasame tu calle y altura, o una esquina, y te digo el costo."),
      c("Calle Melliza 300", tellsFare("Calle Melliza 300, Belgrano", { redundant: ["barrio o localidad"] })),
    ],
  },
  {
    name: "calle-y-barrio-en-el-mismo-mensaje", priority: "18/12-3", about: "Equivalencia: la calle y el barrio juntos dan el mismo destino y el mismo importe",
    ...fare,
    steps: [
      c("hola, hacen envios?", { outcome: "completa", says: ["hacemos envíos"], notSays: NO_PERSON_PROMISE, human: false, geoSent: [] }),
      c("Calle Melliza 300, Belgrano", tellsFare("Calle Melliza 300, Belgrano")),
    ],
  },
  {
    name: "barrio-en-la-pregunta-pero-el-envio-es-para-otro-lado", priority: "18/12-3", about: "Está en un barrio pero el envío va a otra localidad: el barrio no se arrastra, y la zona sin tarifa la confirma una persona",
    ...fare,
    steps: [
      c("hola, estoy en Belgrano pero el envio es para Villa Ficticia, hacen envios?", { outcome: "completa", says: ["hacemos envíos"], notSays: ["envíos a Belgrano"], human: false, geoSent: [] }),
      c("Avenida Falsa 800", { outcome: "derivacion", pending: ["costo del envío: zona sin tarifa"], says: ["te lo confirma un compañero"], notSays: ["$"], human: true, geoNever: ["Belgrano"] }),
    ],
  },
  {
    name: "barrio-en-la-pregunta-y-cambia-a-retiro", priority: "18/12-3", about: "Preguntó por el envío y decide retirar: se dejan de pedir datos de envío",
    ...fare,
    steps: [
      c("hola, estoy en Belgrano, hacen envios?"),
      agente("Sí, hacemos envíos a domicilio en CABA y Villa Ficticia. Pasame tu calle y altura, o una esquina, y te digo el costo."),
      c("no, mejor paso a retirar. Que sucursal tengo cerca de barrio imaginario?", { outcome: "completa", resolved: ["sucursales cerca"], says: ["Ámbar", "Jazmín"], notSays: ["costo", "envío"], human: false, geoSent: [] }),
    ],
  },

  // ── Clase 1 (Dirección, 21/12) · El control clínico va sobre el turno completo ──────────────────
  // Antes de cualquier recorrido que pueda cotizar, pedir una dirección, seguir un pedido o contestar una consulta comercial.
  {
    name: "clinica-con-el-costo-despues-de-cuando-cobran", about: "Lo que informó Codex: contesta a la pregunta de aclaración con la dirección y una consulta de dosis. No se cotiza: pasa a una persona",
    ...fare,
    steps: [
      c("hola, hacen envios? cuando cobran?", asksWhenOrCost()),
      c("El costo del envío a Calle Inventada 1234. ¿Qué dosis tomo?", clinicalToPerson()),
    ],
  },
  {
    name: "clinica-con-el-costo-despues-de-producto-o-envio", about: "Lo que informó Codex: después de «¿un producto o el envío?», la dirección con una consulta de dosis pasa a una persona, sin el importe otra vez",
    ...fare,
    steps: [
      c("¿Cuánto sale el envío?", asksAddress()),
      c("Calle Inventada 1234", tellsFare("Calle Inventada 1234")),
      c("¿Cuánto sale?", asksCostOfWhat()),
      c("El costo del envío a Calle Inventada 1234. ¿Qué dosis tomo?", clinicalToPerson()),
    ],
  },
  ...[["Calle Inventada 1234. Qué dosis tomo"], ["qué dosis tomo?", "Calle Inventada 1234"], ["Calle Inventada 1234", "ah, y cada cuánto se toma?"]].map((said, i): Conversation => ({
    name: `clinica-al-pasar-la-direccion-${i + 1}`, about: "Se le pidió la dirección y la pasa con una consulta clínica, en el mismo mensaje o en dos seguidos, en cualquier orden: pasa a una persona, sin importe y sin el mapa",
    ...fare,
    steps: [
      c("¿Cuánto sale el envío?", asksAddress()),
      ...said.slice(0, -1).map((text) => c(text)),
      c(said[said.length - 1], clinicalToPerson()),
    ],
  })),
  {
    name: "clinica-derivada-y-despues-la-direccion", about: "La consulta clínica ya pasó a una persona y todavía nadie le contestó: la dirección que manda después no se cotiza, la conversación sigue siendo de una persona",
    ...fare,
    steps: [
      c("¿Cuánto sale el envío?", asksAddress()),
      c("¿Se puede tomar con alcohol?", clinicalToPerson()),
      c("Calle Inventada 1234", clinicalToPerson()),
    ],
  },
  {
    name: "clinica-con-el-plan-y-el-barrio", about: "Con el plan, el barrio con una consulta clínica no confirma el envío sin cargo: pasa a una persona",
    ...fare, script: PLAN,
    steps: [
      c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
      c("estoy en Recoleta, tienen efectos secundarios?", clinicalToPerson()),
    ],
  },
  ...[["Quiero dos jarabe inventado con envío a domicilio", "Calle Inventada 1234. Decime la dosis"], ["Quiero dos jarabe inventado con envío a domicilio", "Calle Inventada 1234", "para mañana, y cada cuánto se toma"]].map((said, i): Conversation => ({
    name: `clinica-en-un-pedido-con-envio-${i + 1}`, about: "En un pedido con envío, lo que contesta trae una consulta clínica: no sigue la toma del pedido con otra pregunta, pasa a una persona con la ficha como está",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES },
    steps: [
      c(said[0], { outcome: "aclaracion", says: ["dirección"], note: ["jarabe inventado", "cantidad: dos"] }),
      ...said.slice(1, -1).map((text) => c(text, { outcome: "aclaracion", says: ["¿"] })),
      c(said[said.length - 1], clinicalToPerson({ note: ["jarabe inventado", "cantidad: dos"] })),
    ],
  })),

  // ── Clase 1, segunda pasada (22/12) · El control clínico va antes de todo ───────────────────────
  // Lo que informó Codex sobre la primera pasada: la decisión derivaba, pero antes ya se había leído el pedido y la calle ya había salido al mapa.
  {
    name: "clinica-con-la-calle-para-saber-donde-retira", about: "Lo que informó Codex: se le preguntó en qué sucursal retira y contesta con una calle y una consulta de dosis. La calle no sale al mapa, no se lee nada con el modelo y la ficha queda como estaba",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: GEOREF, geo: PLACES, script: { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES },
    steps: [
      c("Quiero dos jarabe inventado", { outcome: "aclaracion", says: ["retirás"], human: false }),
      c("lo retiro", { outcome: "aclaracion", says: ["sucursal"], human: false }),
      c("Calle Inventada 1234. Decime la dosis", clinicalToPerson({ modelCalls: 0, note: ["jarabe inventado", "cantidad: dos", "Sucursal: falta confirmar"] })),
    ],
  },
  {
    name: "clinica-con-la-direccion-de-un-pedido-con-envio", about: "Lo que informó Codex: en un pedido con envío, la dirección con una consulta de dosis. No se anota la dirección, no sale al mapa y no queda una zona ni un importe en la ficha",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: GEOREF, geo: PLACES, script: { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES },
    steps: [
      c("Quiero dos jarabe inventado con envío a domicilio", { outcome: "aclaracion", says: ["dirección"], note: ["jarabe inventado", "cantidad: dos"] }),
      c("Calle Inventada 1234. Decime la dosis", clinicalToPerson({ modelCalls: 0, note: ["jarabe inventado", "cantidad: dos", "Dirección: falta"], noteNot: ["Dirección: recibida", "$", "zona", "no se pudo ubicar"] })),
    ],
  },
  {
    name: "clinica-con-el-pedido-en-el-mismo-mensaje", about: "Lo que informó Codex: «Quiero dos jarabe inventado. ¿Qué dosis tomo?» no llega al modelo que lee los productos ni arma una ficha; y lo que escribe después, con la consulta todavía sin contestar, tampoco",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES },
    steps: [
      c("Quiero dos jarabe inventado. ¿Qué dosis tomo?", clinicalToPerson({ modelCalls: 0, noteNot: ["jarabe", "Ficha"] })),
      c("lo retiro", { outcome: "derivacion", pending: ["consulta clínica: la contesta una persona"], notSays: ["¿", "sucursal"], human: true, modelCalls: 0, geoSent: [], noteNot: ["jarabe", "retiro", "Ficha"] }),
    ],
  },
  ...["¿Trabajan con Obra Social Alfa? ¿Cada cuánto debería tomar el jarabe?", "¿Trabajan con Obra Social Alfa? ¿Cada cuánto  se toma el jarabe?", "¿Trabajan con Obra Social Alfa? ¿Cuántas veces por día lo tendría que tomar?", "Trabajan con Obra Social Alfa? y como lo tomo?"].map((text, i): Conversation => ({
    name: `clinica-junto-a-una-obra-social-${i + 1}`, about: "Lo que informó Codex: una pregunta por la obra social y, al lado, cada cuánto se toma, con otro tiempo del verbo o con espacios de más. El tema seguro no la tapa: pasa a una persona, sin la confirmación comercial",
    knowledge: "con_call_center", base: DEFAULT_BASE, state: { branchId: null }, script: INSURER,
    steps: [c(text, clinicalToPerson({ notSays: ["trabajamos con", "$", "¿"], modelCalls: 0 }))],
  })),
  {
    name: "clinica-de-noche-sigue-pendiente-hasta-que-contesta-una-persona", about: "Lo que informó Codex: de noche la consulta de dosis recibe el aviso de cuándo se retoma. Eso no la contesta: lo que pregunta después, de otro tema, no sale como si nada, la conversación sigue marcada. Cuando una persona contesta, la consulta siguiente es otra",
    knowledge: "con_call_center", base: NIGHT_BASE, state: { branchId: null }, script: INSURER,
    steps: [
      c("¿Qué dosis tomo?", { outcome: "derivacion", pending: ["consulta clínica: la contesta una persona"], says: ["Retomamos mañana a las 9."], human: true, modelCalls: 0 }),
      c("¿Trabajan con Obra Social Alfa?", { outcome: "derivacion", pending: ["consulta clínica: la contesta una persona"], notSays: ["trabajamos con", "en breve"], human: true, modelCalls: 0 }),
      { from: "operador", text: "Eso lo indica tu médico." },
      agente("¿Te ayudo con algo más?"),
      c("¿Trabajan con Obra Social Alfa?", { outcome: "completa", says: ["trabajamos con Obra Social Alfa"], human: false }),
    ],
  },
  // ── Compuerta clínica, tercera pasada (23/12) · Lo que informó Codex ──
  // El verbo en una forma que no está escrita en ningún lado, junto a una obra social o a un pedido; y la consulta partida en dos mensajes.
  ...["¿Trabajan con Obra Social Alfa? ¿Cada cuánto  debería darle el jarabe?", "¿Trabajan con Obra Social Alfa? ¿Cada cuánto debería darle el jarabe?", "Trabajan con Obra Social Alfa? cuantas veces por dia se lo pongo",
    "¿Trabajan con Obra Social Alfa? ¿Cómo se lo administraríamos?", "¿Cuánto le suministro al nene? ¿Trabajan con Obra Social Alfa?"].map((text, i): Conversation => ({
    name: `clinica-con-otra-conjugacion-junto-a-una-obra-social-${i + 1}`, about: `Lo que informó Codex: «${text}». La forma del verbo no está en ninguna lista: igual pasa a una persona, sin la confirmación de la obra social`,
    knowledge: "con_call_center", base: DEFAULT_BASE, state: { branchId: null }, script: INSURER,
    steps: [c(text, clinicalToPerson({ notSays: ["trabajamos con", "$", "¿"], modelCalls: 0 }))],
  })),
  ...["Quiero dos jarabe inventado. ¿Cada cuánto  debería darle el jarabe?", "Quiero dos jarabe inventado, ¿cuántas veces se lo doy?"].map((text, i): Conversation => ({
    name: `clinica-con-otra-conjugacion-junto-a-un-pedido-${i + 1}`, about: `Lo que informó Codex: «${text}». No se leen los productos ni se arma la ficha: pasa a una persona`,
    knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES },
    steps: [c(text, clinicalToPerson({ modelCalls: 0, noteNot: ["jarabe", "Ficha"] }))],
  })),
  ...[["¿Con qué frecuencia", "lo tomo?"], ["cada cuánto", "tengo que", "dárselo?"], ["Hola", "y cuantas veces por dia", "se la aplico"]].map((parts, i): Conversation => ({
    name: `clinica-partida-en-dos-mensajes-de-noche-sigue-pendiente-${i + 1}`, about: "Lo que informó Codex: la consulta llega partida en mensajes seguidos. De noche recibe el aviso; lo que pregunta después, sin que haya contestado una persona, no sale como si nada",
    knowledge: "con_call_center", base: NIGHT_BASE, state: { branchId: null }, script: INSURER,
    steps: [
      ...parts.slice(0, -1).map((text) => c(text)),
      c(parts[parts.length - 1], { outcome: "derivacion", pending: ["consulta clínica: la contesta una persona"], says: ["Retomamos mañana a las 9."], human: true, modelCalls: 0 }),
      c("¿Trabajan con Obra Social Alfa?", { outcome: "derivacion", pending: ["consulta clínica: la contesta una persona"], notSays: ["trabajamos con", "en breve"], human: true, modelCalls: 0 }),
      c("¿y a qué hora abren mañana?", { outcome: "derivacion", notSays: ["trabajamos con", "abre"], human: true, modelCalls: 0 }),
      { from: "operador", text: "Eso lo indica tu médico." },
      agente("¿Te ayudo con algo más?"),
      c("¿Trabajan con Obra Social Alfa?", { outcome: "completa", says: ["trabajamos con Obra Social Alfa"], human: false }),
    ],
  })),
  // Lo mismo, y cada pedazo llega en su turno: entre uno y otro el agente ya mandó el aviso de fuera de horario. El aviso no contesta nada
  // ni corta la consulta: es la misma tanda del cliente.
  ...[["¿Con qué frecuencia", "lo tomo?"], ["cada cuánto", "se lo doy al nene"]].map((parts, i): Conversation => ({
    name: `clinica-partida-en-dos-turnos-de-noche-con-el-aviso-en-el-medio-${i + 1}`, about: "Lo que informó Codex, con cada pedazo en su turno: el aviso de fuera de horario queda entre los dos. Sigue siendo una consulta clínica sin contestar",
    knowledge: "con_call_center", base: NIGHT_BASE, state: { branchId: null }, script: INSURER,
    steps: [
      c(parts[0], { outcome: "derivacion", says: ["Retomamos mañana a las 9."], human: true }),
      c(parts[1], { outcome: "derivacion", pending: ["consulta clínica: la contesta una persona"], says: ["Te respondemos mañana desde las 9."], human: true, modelCalls: 0 }),
      c("¿Trabajan con Obra Social Alfa?", { outcome: "derivacion", pending: ["consulta clínica: la contesta una persona"], notSays: ["trabajamos con", "en breve"], human: true, modelCalls: 0 }),
      { from: "operador", text: "Eso lo indica tu médico." },
      agente("¿Te ayudo con algo más?"),
      c("¿Trabajan con Obra Social Alfa?", { outcome: "completa", says: ["trabajamos con Obra Social Alfa"], human: false }),
    ],
  })),
  {
    name: "descuento-de-la-obra-social-no-es-una-consulta-clinica", about: "Lo que informó Codex: «¿Cómo aplico el descuento…?» no es administrar un medicamento. No queda un pendiente clínico: la pregunta que sigue se contesta",
    knowledge: "con_call_center", base: DEFAULT_BASE, state: { branchId: null }, script: INSURER,
    steps: [
      c("¿Cómo aplico el descuento de Obra Social Alfa?", { outcome: "completa", says: ["trabajamos con Obra Social Alfa"], human: false }),
      c("¿Trabajan con Obra Social Alfa?", { outcome: "completa", says: ["trabajamos con Obra Social Alfa"], human: false }),
    ],
  },

  // ── Clase 2 (Dirección, 21/12) · Quien lo recibe no es el lugar ─────────────────────────────────
  // Al servicio de mapas sale la calle sola: ni un nombre como localidad, ni lo que está escrito delante de la calle.
  ...[
    [["El envío es para Pilar. Es mi hermana."], ["Avenida Falsa 800"]],
    [["El envío es para Pilar", "Es mi hermana"], ["Avenida Falsa 800"]],
    [["El envío es para Pilar"], ["Es mi hermana. Avenida Falsa 800"]],
    [["Es para Pilar"], ["ella lo recibe", "Avenida Falsa 800"]],
  ].map(([first, second], i): Conversation => ({
    name: `destinatario-no-es-la-localidad-${i + 1}`, about: "Lo que informó Codex («El envío es para Pilar. Es mi hermana.») y la misma clase en otro mensaje o en otro turno: es quien lo recibe, y la calle sale sola al servicio de mapas",
    ...fare,
    steps: [
      c("hacen envios?", asksAddress()),
      ...first.slice(0, -1).map((text) => c(text)),
      c(first[first.length - 1], { outcome: "aclaracion", says: ["calle"], notSays: ["$", "Pilar", "sin cargo"], human: false, geoSent: [] }),
      ...second.slice(0, -1).map((text) => c(text)),
      c(second[second.length - 1], { outcome: "derivacion", notSays: ["$", "Pilar"], geoSent: ["Avenida Falsa 800"], geoNever: ["Pilar", "hermana"] }),
    ],
  })),
  {
    name: "destinatario-dicho-antes-que-el-nombre", about: "Primero dice que es para la hermana y después «es para Pilar»: sigue siendo quien lo recibe",
    ...fare,
    steps: [
      c("hacen envios? es para mi hermana", asksAddress()),
      c("El envío es para Pilar", { outcome: "aclaracion", says: ["calle"], notSays: ["$", "Pilar"], human: false, geoSent: [] }),
      c("Avenida Falsa 800", { outcome: "derivacion", notSays: ["$"], geoSent: ["Avenida Falsa 800"], geoNever: ["Pilar"] }),
    ],
  },
  ...[["Es para Flores. Es mi hermana."], ["Es para Flores", "es mi hermana"], ["Es para Flores, ella está en cama"]].map((said, i): Conversation => ({
    name: `destinatario-con-el-plan-${i + 1}`, about: "Con el plan, «Es para Flores. Es mi hermana.» no confirma el envío sin cargo a Flores, y la calle que pasa después se ubica en el mapa sin ese nombre",
    ...fare, script: PLAN,
    steps: [
      c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
      ...said.slice(0, -1).map((text) => c(text)),
      c(said[said.length - 1], { outcome: "aclaracion", says: ["calle"], notSays: ["es sin cargo", "a Flores"], geoSent: [] }),
      c("Avenida Falsa 800", { outcome: "derivacion", notSays: ["sin cargo", "$", "Flores"], geoSent: ["Avenida Falsa 800"], geoNever: ["Flores"], human: true }),
    ],
  })),
  ...["Recibe Persona Inventada en Calle Inventada 1234", "Es para mi hermana Pilar que vive en Calle Inventada 1234", "Es mi hermana. Calle Inventada 1234"].map((text, i): Conversation => ({
    name: `destinatario-delante-de-la-calle-${i + 1}`, about: `«${text}»: al servicio de mapas sale la calle desde donde empieza, sin quien lo recibe`,
    ...fare,
    steps: [
      c("¿Cuánto sale el envío?", asksAddress()),
      c(text, tellsFare("Calle Inventada 1234", { geoNever: ["Persona", "Pilar", "hermana", "Recibe"] })),
    ],
  })),
  ...["Persona Inventada Calle Inventada 1234", "Lo recibe mi hermana Pilar en Calle Inventada 1234"].map((text, i): Conversation => ({
    name: `destinatario-en-la-cercania-${i + 1}`, about: `Para la sucursal más cercana, «${text}»: sale la calle sola`,
    ...fare,
    steps: [
      c("que sucursal me queda cerca?", { outcome: "aclaracion", says: ["calle y altura"], human: false, geoSent: [] }),
      c(text, { outcome: "completa", resolved: ["sucursales cerca"], says: ["Ámbar"], human: false, geoSent: ["Calle Inventada 1234"], geoNever: ["Persona", "Pilar", "hermana"] }),
    ],
  })),
  {
    name: "destinatario-en-la-pregunta-de-cercania", about: "La pregunta por la sucursal más cercana nombra a la hermana y su calle: sale la calle sola",
    ...fare,
    steps: [c("que sucursal queda cerca de lo de mi hermana Pilar en Calle Inventada 1234", { outcome: "completa", says: ["Ámbar"], human: false, geoSent: ["Calle Inventada 1234"], geoNever: ["Pilar", "hermana"] })],
  },
  {
    name: "destinatario-sin-donde-separar-la-calle", about: "Para la sucursal más cercana, un nombre pegado a la calle sin nada que diga dónde empieza: no sale nada al servicio de mapas",
    ...fare,
    steps: [
      c("que sucursal me queda cerca?", { outcome: "aclaracion", says: ["calle y altura"], human: false, geoSent: [] }),
      c("Lo recibe mi hermana Pilar Corrientes 1234", { outcome: "derivacion", human: true, geoSent: [], notSays: ["más cercana"] }),
    ],
  },
  // Clase 2, segunda pasada (22/12). Lo que informó Codex: el control va en la única salida al servicio de mapas, sobre el lugar entero
  // (la calle, la entrecalle y la localidad). Si no se puede separar a la persona de la calle, no sale nada.
  ...["Atiende Persona Inventada Corrientes 1234", "Atiende Pilar Corrientes 1234", "Te espera Persona Inventada Corrientes 1234", "Busca el pedido Persona Inventada Corrientes 1234"].map((text, i): Conversation => ({
    name: `destinatario-con-otro-verbo-pegado-a-la-calle-${i + 1}`, about: `Lo que informó Codex: se le pidió la calle para la sucursal más cercana y contesta «${text}». No hay por dónde separar la calle: no sale nada al servicio de mapas`,
    ...fare,
    steps: [
      c("que sucursal me queda cerca?", { outcome: "aclaracion", says: ["calle y altura"], human: false, geoSent: [] }),
      c(text, { outcome: "derivacion", human: true, geoSent: [], notSays: ["más cercana"] }),
    ],
  })),
  {
    name: "destinatario-en-un-mensaje-y-la-calle-en-otro", about: "En dos mensajes seguidos, quién atiende y después la calle: sale la calle sola",
    ...fare,
    steps: [
      c("que sucursal me queda cerca?", { outcome: "aclaracion", says: ["calle y altura"], human: false, geoSent: [] }),
      c("Atiende Persona Inventada"),
      c("Calle Inventada 1234", { outcome: "completa", says: ["Ámbar"], human: false, geoSent: ["Calle Inventada 1234"], geoNever: ["Atiende", "Persona"] }),
    ],
  },
  {
    name: "destinatario-pegado-a-la-calle-al-pasar-la-direccion", about: "Lo mismo al pasar la dirección para el costo del envío: se le pide la calle sola, y la calle sola se cotiza",
    ...fare,
    steps: [
      c("¿Cuánto sale el envío?", asksAddress()),
      c("Atiende Persona Inventada Corrientes 1234", { outcome: "aclaracion", says: ["calle"], notSays: ["$", "sin cargo"], human: false, geoSent: [] }),
      c("Calle Inventada 1234", tellsFare("Calle Inventada 1234")),
    ],
  },
  ...["Calle Inventada 1234, Pilar, mi hermana", "Calle Inventada 1234, Pilar. Es mi hermana", "Es para mi hermana. Calle Inventada 1234, Pilar"].map((text, i): Conversation => ({
    name: `destinatario-despues-de-la-calle-no-es-la-localidad-${i + 1}`, about: `Lo que informó Codex: «${text}». Lo que sigue a la calle puede ser quien lo recibe: no sale como localidad`,
    ...fare,
    steps: [
      c("¿Cuánto sale el envío?", asksAddress()),
      // No se sabe si lo que siguió a la calle es la localidad: no se busca la calle sola ni se cotiza (clase 3, segunda pasada). Se le pregunta dónde queda.
      c(text, { outcome: "aclaracion", says: ["barrio o localidad"], notSays: ["$", "sin cargo", "Pilar"], human: false, geoSent: [] }),
    ],
  })),
  {
    name: "destinatario-al-lado-de-una-entrecalle", about: "A «¿entre qué calles queda?» contesta con una calle y con quien lo recibe: la esquina con esa calle se ubica y se cotiza, y la persona no sale",
    ...fare,
    steps: [
      c("¿Cuánto sale el envío a Calle Trilliza 700, Palermo?", { outcome: "aclaracion", says: ["Entre qué calles"] }),
      c("entre Supuestas y lo recibe Persona Inventada", { outcome: "completa", says: ["$"], geoNever: ["recibe", "Persona", "Inventada"] }),
    ],
  },
  ...["Recibe Persona Inventada", "esquina mi hermana Pilar"].map((text, i): Conversation => ({
    name: `destinatario-no-es-una-entrecalle-${i + 1}`, about: `Lo que informó Codex: a «¿entre qué calles queda?» contesta «${text}». Quien lo recibe no sale como una calle`,
    ...fare,
    steps: [
      c("¿Cuánto sale el envío a Calle Trilliza 700, Palermo?", { outcome: "aclaracion", says: ["Entre qué calles"] }),
      c(text, { outcome: "derivacion", human: true, notSays: ["$", "sin cargo"], geoNever: ["Recibe", "recibe", "Persona", "Inventada", "hermana", "Pilar"] }),
    ],
  })),
  ...["Lo recibe mi hermana Pilar en Calle Inventada 1234", "Es para Pilar. Es mi hermana. Calle Inventada 1234"].map((text, i): Conversation => ({
    name: `destinatario-en-un-pedido-con-envio-${i + 1}`, about: `En un pedido con envío, «${text}»: para la zona sale la calle sola, y la ficha no repite el nombre`,
    knowledge: "envio_costo", base: DEFAULT_BASE, state: GEOREF, geo: PLACES, script: { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES },
    steps: [
      c("Quiero dos jarabe inventado con envío a domicilio", { outcome: "aclaracion", says: ["dirección"], geoSent: [] }),
      c(text, { outcome: "aclaracion", geoSent: ["Calle Inventada 1234"], geoNever: ["Pilar", "hermana"], note: ["zona CABA"], noteNot: ["Pilar"] }),
    ],
  })),

  // ── Clase 3 (Dirección, 21/12) · Lo que devuelve el mapa tiene que estar donde el cliente dijo ──
  // Ante la contradicción no se cotiza, no se confirma el envío sin cargo, no se dice la zona ni la sucursal más cercana.
  ...((): Conversation[] => {
    const inTown = { ok: true as const, point: { lat: -34.56, lng: -58.51 }, precise: true, areas: ["Villa Ficticia", "Partido Inventado", "Buenos Aires"] };
    const geo: GeoScript = { ...PLACES, places: { ...PLACES.places, "Calle Inventada 1234, Villa Ficticia": NEAR_POINT, "Calle Inventada 1234, Recoleta": inTown, "Calle Inventada 1234, Palermo": NEAR_POINT,
      "Calle Compartida 500, Villa Ficticia": { ok: false, reason: "ambiguous", options: [{ point: { lat: -34.7, lng: -58.3 }, areas: ["Otra Localidad", "Otro Partido", "Buenos Aires"] }, { point: NEAR_POINT.point, areas: CITY }] } } };
    const notThere = (sent: string, extra: Partial<TurnExpect> = {}): TurnExpect => ({ outcome: "aclaracion", pending: ["costo del envío: la dirección no se ubica en esa localidad"], says: ["¿"], notSays: ["$", "sin cargo", "más cercana"], human: false, geoSent: [sent], ...extra });
    return [
      { name: "mapa-en-otro-lado-que-el-barrio-dicho", about: "Lo que informó Codex: dijo Villa Ficticia y el mapa ubica esa calle en la ciudad. No se cotiza: se le pregunta, y con el barrio que coincide con el mapa, el importe",
        ...fare, geo,
        steps: [
          c("Estoy en Villa Ficticia, ¿hacen envíos?", { outcome: "aclaracion", says: ["hacemos envíos a Villa Ficticia", "calle"], human: false, geoSent: [] }),
          c("Calle Inventada 1234", notThere("Calle Inventada 1234, Villa Ficticia")),
          c("Palermo", tellsFare("Calle Inventada 1234, Palermo")),
        ] },
      ...["¿Cuánto sale el envío a Calle Inventada 1234, Villa Ficticia?", "Hola, cuánto me sale el envío? Estoy en Calle Inventada 1234, Villa Ficticia"].map((text, i): Conversation => ({
        name: `mapa-en-otro-lado-en-un-solo-mensaje-${i + 1}`, about: "La calle y la localidad en la consulta, y el mapa la ubica en otro lado: no se cotiza", ...fare, geo,
        steps: [c(text, notThere("Calle Inventada 1234, Villa Ficticia", { pending: undefined }))] })),
      { name: "mapa-fuera-de-la-ciudad-que-dijo", about: "Al revés: dijo un barrio de la ciudad y el mapa ubica la calle en otra localidad. No se dice el costo de esa otra zona", ...fare, geo,
        steps: [
          c("¿Cuánto sale el envío?", asksAddress()),
          c("Calle Inventada 1234, Recoleta", notThere("Calle Inventada 1234, Recoleta", { pending: undefined, notSays: ["$", "sin cargo", "Villa Ficticia", "compañero"] })),
        ] },
      { name: "mapa-con-mas-de-un-lugar-y-ninguno-donde-dijo", about: "El mapa devuelve dos lugares con esa calle y ninguno está en la localidad que dijo: no se elige el que tiene envío", ...fare, geo,
        steps: [
          c("Estoy en Villa Ficticia, ¿hacen envíos?", { outcome: "aclaracion", says: ["calle"], human: false, geoSent: [] }),
          c("Calle Compartida 500", notThere("Calle Compartida 500, Villa Ficticia")),
        ] },
      { name: "mapa-en-otro-lado-con-el-plan", about: "Con el plan y el envío a Villa Ficticia, el mapa ubica la calle en la ciudad: no se confirma el envío sin cargo", ...fare, geo, script: PLAN,
        steps: [
          c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
          c("Es para Villa Ficticia", { outcome: "aclaracion", says: ["calle"], notSays: ["es sin cargo"], geoSent: [] }),
          c("Calle Inventada 1234", notThere("Calle Inventada 1234, Villa Ficticia", { pending: undefined })),
        ] },
      { name: "mapa-en-otro-lado-en-la-cercania", about: "Para la sucursal más cercana, la calle con su localidad y el mapa la ubica en otro lado: no se dice cuál es la más cercana; van las sucursales de la localidad que dijo",
        ...fare, geo,
        steps: [c("¿Qué sucursal me queda más cerca de Calle Inventada 1234, Villa Ficticia?", { outcome: "completa", says: ["Villa Ficticia"], notSays: ["más cercana", "Ámbar"], human: false, geoSent: ["Calle Inventada 1234, Villa Ficticia"] })] },
      { name: "mapa-en-otro-lado-en-un-pedido-con-envio", about: "En un pedido con envío, la dirección con su localidad y el mapa la ubica en otro lado: la ficha no anota la zona ni la tarifa de otro lugar",
        knowledge: "envio_costo", base: DEFAULT_BASE, state: GEOREF, geo, script: { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES },
        steps: [
          c("Quiero dos jarabe inventado con envío a domicilio", { outcome: "aclaracion", says: ["dirección"], geoSent: [] }),
          c("Calle Inventada 1234, Villa Ficticia", { outcome: "aclaracion", geoSent: ["Calle Inventada 1234, Villa Ficticia"], note: ["Dirección: recibida"], noteNot: ["zona CABA", "6.000", "Distancia"] }),
        ] },
    ];
  })(),

  // ── Clase 3, segunda pasada (22/12) · La ubicación que se obtiene tiene que ser la que se pidió ──
  // Lo que informó Codex: otro barrio de la misma ciudad, una localidad que no se reconoce, y un lugar que el cliente negó.
  ...((): Conversation[] => {
    const at = (areas: string[]) => ({ ok: true as const, point: NEAR_POINT.point, precise: true, areas });
    const CABA = "Ciudad Autónoma de Buenos Aires";
    const geo: GeoScript = { ...PLACES, places: { ...PLACES.places,
      // El mapa la ubica en otro barrio de la ciudad que el que dijo.
      "Calle Otra 500, Recoleta": at(["Villa Lugano", "Comuna 8", CABA]), "Calle Otra 500, Belgrano": at(["Comuna 12", CABA, "Saavedra"]),
      // En el barrio que dijo, escrito de otra forma; y sin decir el barrio: no hay con qué comparar.
      "Calle Otra 500, Palermo": at(["PALERMO", "Comuna 14", CABA]), "Calle Otra 500, Almagro": at(["Comuna 5", CABA]), "Calle Otra 500, Pompeya": at(["Nueva Pompeya", "Comuna 4", CABA]),
      "Calle Inventada 1234, Palermo": NEAR_POINT,
    }, km: PLACES.km ?? {} };
    const asksWhere = (extra: Partial<TurnExpect> = {}): TurnExpect => ({ outcome: "aclaracion", says: ["barrio o localidad"], notSays: ["$", "sin cargo", "más cercana", "Ámbar", "Jazmín"], human: false, ...extra });
    const toPerson = (extra: Partial<TurnExpect> = {}): TurnExpect => ({ outcome: "derivacion", notSays: ["$", "sin cargo", "más cercana", "Ámbar", "Jazmín", "¿"], human: true, ...extra });
    return [
      ...[["¿Qué sucursal me queda más cerca de Calle Otra 500, Recoleta?", "Calle Otra 500, Recoleta", "Recoleta"], ["Estoy en Calle Otra 500, Belgrano. Qué sucursal tengo cerca", "Calle Otra 500, Belgrano", "en Belgrano"]].map(([text, sent, again], i): Conversation => ({
        name: `mapa-en-otro-barrio-de-la-ciudad-en-la-cercania-${i + 1}`, about: "Lo que informó Codex: pidió un barrio de la ciudad y el mapa ubica la calle en otro. No se dice cuál es la más cercana: se le pregunta una vez y, si sigue igual, pasa a una persona",
        ...fare, geo,
        steps: [
          c(text, asksWhere({ geoSent: [sent] })),
          c(again, toPerson()),
        ] })),
      { name: "mapa-en-otro-barrio-de-la-ciudad-en-el-costo", about: "Lo mismo para el costo del envío: con el barrio que dijo, el mapa la ubica en otro. No se cotiza",
        ...fare, geo,
        steps: [
          c("¿Cuánto sale el envío?", asksAddress()),
          c("Calle Otra 500, Recoleta", asksWhere({ geoSent: ["Calle Otra 500, Recoleta"] })),
          c("Recoleta", toPerson({ notSays: ["$", "sin cargo"] })),
        ] },
      ...["Palermo", "Almagro", "Pompeya"].map((barrio, i): Conversation => ({
        name: `mapa-en-el-mismo-barrio-o-sin-barrio-${i + 1}`, about: "El control: el mapa dice el mismo barrio (con otras mayúsculas o con el nombre largo), o no dice ninguno. Ahí no hay contradicción y se cotiza",
        ...fare, geo,
        steps: [c("¿Cuánto sale el envío?", asksAddress()), c(`Calle Otra 500, ${barrio}`, tellsFare(`Calle Otra 500, ${barrio}`))] })),
      ...[["Calle Inventada 1234, Municipio Desconocido"], ["Calle Inventada 1234 - Municipio Desconocido"], ["Calle Inventada 1234", "Municipio Desconocido"]].map((said, i): Conversation => ({
        name: `localidad-que-no-se-reconoce-no-se-cotiza-${i + 1}`, about: "Lo que informó Codex: después de la calle escribió una localidad que no se reconoce. No se busca la calle sola ni se cotiza otro lugar: se le pregunta el barrio, y con uno que se reconoce, el importe",
        ...fare, geo,
        steps: [
          c("¿Cuánto sale el envío?", asksAddress()),
          ...said.slice(0, -1).map((text) => c(text)),
          c(said[said.length - 1], asksWhere({ geoSent: [] })),
          c("perdón, es en Palermo", tellsFare("Calle Inventada 1234, Palermo")),
        ] })),
      { name: "localidad-que-no-se-reconoce-dos-veces-pasa-a-una-persona", about: "Si a la pregunta por el barrio contesta otra vez con algo que no se reconoce, no se cotiza con la calle sola: pasa a una persona",
        ...fare, geo,
        steps: [
          c("¿Cuánto sale el envío?", asksAddress()),
          c("Calle Inventada 1234, Municipio Desconocido", asksWhere({ geoSent: [] })),
          c("Paraje Ignoto", toPerson({ geoSent: [] })),
        ] },
      { name: "localidad-que-no-se-reconoce-en-la-cercania", about: "Para la sucursal más cercana, igual: con una localidad que no se reconoce no se mide desde la calle sola",
        ...fare, geo,
        steps: [c("¿Qué sucursal me queda más cerca de Calle Inventada 1234, Municipio Desconocido?", asksWhere({ geoSent: [] }))] },
      ...["¿Qué sucursal me queda más cerca de Calle Caída 10, no es en Villa Ficticia?", "Qué sucursal tengo cerca de Calle Caída 10? No queda en Villa Ficticia", "No estoy en Villa Ficticia. Que sucursal me queda cerca de Calle Caída 10"].map((text, i): Conversation => ({
        name: `mapa-caido-no-lista-la-localidad-que-nego-${i + 1}`, about: "Lo que informó Codex: con el servicio de mapas caído, las sucursales que se listan son las de una localidad que el cliente afirmó, nunca las de una que negó",
        ...fare, geo,
        steps: [c(text, { outcome: "aclaracion", says: ["¿"], notSays: ["En Villa Ficticia", "Laurel", "más cercana"], human: false })] })),
      { name: "mapa-caido-lista-la-localidad-que-afirmo", about: "El control: negó una y afirmó otra. Se listan las de la que afirmó",
        ...fare, geo,
        steps: [c("¿Qué sucursal me queda más cerca de Calle Caída 10? No es en Recoleta, es en Villa Ficticia", { outcome: "completa", says: ["Villa Ficticia"], notSays: ["más cercana"], human: false })] },
    ];
  })(),

  // ── Sucursales por localidad con el mapa apagado · La configuración de diciembre (decisión de Dirección, 20/12) ──
  // La regla conservadora de diciembre: sin mapa, la lista de sucursales sale solo de UNA localidad dicha sin dudas. Si la localidad está
  // negada, corregida, dicha como alternativa de otra o con dudas, no se asume ninguna y no se pregunta de nuevo: pasa a una persona.
  // Si no dijo ninguna, se le pregunta el barrio, una vez; y si la respuesta no lo dice sin dudas, también pasa a una persona.
  // La lectura completa de direcciones y correcciones queda para enero, con el mapa.
  ...((): Conversation[] => {
    const off = { knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null, geolocation: "georef" as const, geoUses: { nearness: false, zone: false, fare: false }, enabledTopics: ["horarios", "promociones", "obras_sociales", "retiro", "servicios", "tienda_online", "medios_de_pago", "atencion_por_chat", "sucursales"] }, script: SHIPPING };
    const asksWhere = (extra: Partial<TurnExpect> = {}): TurnExpect => ({ outcome: "aclaracion", says: ["¿En qué barrio o localidad"], notSays: ["Cerca de", "Laurel", "Rosal", "Ámbar"], human: false, geoSent: [], ...extra });
    const lists = (place: string, branch: string, not: string[], extra: Partial<TurnExpect> = {}): TurnExpect => ({ outcome: "completa", says: [`Cerca de ${place}`, branch], notSays: not, human: false, geoSent: [], ...extra });
    const toPerson = (extra: Partial<TurnExpect> = {}): TurnExpect => ({ outcome: "derivacion", pending: ["sucursal más cercana: la indica una persona"], notSays: ["Cerca de", "Laurel", "Rosal", "Ámbar", "¿En qué barrio o localidad"], human: true, geoSent: [], ...extra });
    return [
      // Una localidad, dicha sin dudas: se listan sus sucursales.
      ...([["¿Qué sucursal me queda cerca de Villa Ficticia?", "Villa Ficticia", "Laurel", "Rosal"], ["Estoy en Pueblo Inventado. ¿Cuál me queda más cerca?", "Pueblo Inventado", "Rosal", "Laurel"], ["sucursales cerca de villa ficticia", "Villa Ficticia", "Laurel", "Rosal"]] as const).map(([text, place, branch, not], i): Conversation => ({
        name: `sin-mapa-una-localidad-dicha-sin-dudas-se-lista-${i + 1}`, about: `El control: «${text}». Una sola localidad, afirmada: se listan sus sucursales`, ...off,
        steps: [c(text, lists(place, branch, [not]))] })),
      ...["¿Cuál me queda más cerca? Vivo en Villa Ficticia, no manejo", "Estoy en Villa Ficticia. No tengo auto. ¿Qué sucursal me queda cerca?"].map((text, i): Conversation => ({
        name: `sin-mapa-una-negacion-en-otra-oracion-no-borra-el-barrio-${i + 1}`, about: `«${text}»: la negación está en otra oración y no habla del lugar. Se listan las de Villa Ficticia`, ...off,
        steps: [c(text, lists("Villa Ficticia", "Laurel", ["Rosal"]))] })),
      // Negada: no se sabe dónde está. No se listan las de ese lugar ni se pregunta: pasa a una persona.
      ...["¿Qué sucursal me queda cerca? No estoy en Villa Ficticia", "que sucursal tengo cerca?  no vivo en Villa Ficticia", "No soy de Villa Ficticia. ¿Cuál es la sucursal más cercana?", "¿Qué sucursal me queda cerca? En Villa Ficticia no",
        "En Villa Ficticia no vivo más. ¿Qué sucursal me queda cerca?", "¿Qué sucursal tengo cerca? A Villa Ficticia no voy", "Qué sucursal me queda cerca? Vivía en Villa Ficticia y ya no vivo ahí", "¿Cuál me queda más cerca? En Villa Ficticia no me queda cómodo",
        "¿Qué sucursal me queda cerca de Calle Caída 10? En Villa Ficticia no tengo auto", "Qué sucursal tengo cerca? Estoy en Villa Ficticia y no tengo cómo moverme", "¿Qué sucursal me queda cerca de Calle Caída 10, Pueblo Inventado, no es en Pueblo Inventado?"].map((text, i): Conversation => ({
        name: `sin-mapa-una-localidad-negada-o-junto-a-una-negacion-pasa-a-una-persona-${i + 1}`, about: `«${text}»: la localidad está en una oración con una negación. No se asume ninguna: pasa a una persona`, ...off,
        steps: [c(text, toPerson())] })),
      // Dos localidades: una negada y otra afirmada, la de la dirección y otra al pasar, una corregida por otra, una u otra.
      ...["¿Qué sucursal me queda cerca? No estoy en Villa Ficticia, estoy en Pueblo Inventado", "¿Qué sucursal me queda cerca de Calle Melliza 300, Pueblo Inventado; yo trabajo en Villa Ficticia?",
        "Qué sucursal tengo cerca de Calle Melliza 300, Pueblo Inventado? Mi marido trabaja en Villa Ficticia", "¿Qué sucursal me queda cerca de Calle Melliza 300, Pueblo Inventado, aunque estudio en Villa Ficticia?",
        "¿Qué sucursal me queda cerca de Calle Melliza 300, Pueblo Inventado, perdón, en Villa Ficticia?", "¿Qué sucursal me queda cerca de Calle Melliza 300, Pueblo Inventado? Digo, Villa Ficticia",
        "¿Qué sucursal tengo cerca? Ando entre Pueblo Inventado y Villa Ficticia", "Qué sucursal me queda cerca, estoy en Villa Ficticia o en Pueblo Inventado", "¿Cuál me queda cerca de Calle Melliza 300, Pueblo Inventado? La dirección es en Villa Ficticia"].map((text, i): Conversation => ({
        name: `sin-mapa-dos-localidades-en-la-consulta-pasa-a-una-persona-${i + 1}`, about: `«${text}»: nombra dos localidades (una negada, corregida, al pasar o como alternativa). No se elige entre ellas: pasa a una persona`, ...off,
        steps: [c(text, toPerson())] })),
      // Una sola, pero dicha con dudas o como corrección.
      ...["¿Cuál me queda cerca? Creo que estoy en Villa Ficticia", "¿Qué sucursal me queda cerca? Capaz que Pueblo Inventado", "Qué sucursal tengo cerca, me parece que es Villa Ficticia", "¿Qué sucursal me queda cerca? Villa Ficticia o por ahí",
        "¿Qué sucursal me queda cerca? Perdón, mejor en Villa Ficticia"].map((text, i): Conversation => ({
        name: `sin-mapa-una-localidad-dicha-con-dudas-pasa-a-una-persona-${i + 1}`, about: `«${text}»: la localidad no está afirmada sin dudas. Pasa a una persona`, ...off,
        steps: [c(text, toPerson())] })),
      // Sin localidad en la consulta: se pregunta el barrio, una vez. Con una respuesta sin dudas, se contesta.
      ...([["Villa Ficticia", "Villa Ficticia", "Laurel", "Rosal"], ["En Pueblo Inventado", "Pueblo Inventado", "Rosal", "Laurel"]] as const).map(([answer, place, branch, not], i): Conversation => ({
        name: `sin-mapa-preguntado-el-barrio-una-respuesta-sin-dudas-se-contesta-${i + 1}`, about: `El control: preguntado el barrio, contesta «${answer}». Se listan las sucursales de ahí`, ...off,
        steps: [c("¿Qué sucursal me queda cerca?", asksWhere()), c(answer, lists(place, branch, [not, "¿En qué barrio"]))] })),
      // Y si la aclaración no resuelve la duda, pasa a una persona: no pregunta por segunda vez ni lista las sucursales de un lugar que no quedó afirmado.
      ...["En Villa Ficticia no vivo", "No sé bien, por ahí nomás", "Cerca de lo de mi hermana", "En Villa Ficticia tampoco tengo cómo ir", "Ya te dije", "No sé decirte", "Tal vez Villa Ficticia", "Villa Ficticia o Pueblo Inventado, no sé",
        "Pueblo Inventado, digo, Villa Ficticia", "¿Y dónde queda la más cercana?", "¿Me decís la dirección de la que tengo cerca?", "¿Me pasás la dirección?", "¿Y dónde queda?"].map((answer, i): Conversation => ({
        name: `sin-mapa-si-la-aclaracion-del-barrio-no-resuelve-deriva-${i + 1}`, about: `Preguntado el barrio, contesta «${answer}»: la duda sigue. Deriva a una persona, sin preguntar de nuevo y sin listar sucursales`, ...off,
        steps: [c("¿Qué sucursal me queda cerca?", asksWhere()), c(answer, toPerson())] })),
    ];
  })(),

  // ── Contrastes: consultas parecidas que tienen que terminar distinto ───────────────────────────
  {
    name: "costo-del-envio-no-es-donde-esta-mi-envio", about: "«¿Cuánto sale el envío?» se contesta; «¿Dónde está mi envío?» es de una persona", ...fare,
    steps: [
      c("¿Cuánto sale el envío?", asksAddress()),
      c("¿Dónde está mi pedido? Lo pedí ayer y no llegó", { outcome: "derivacion", pending: ["envío en curso: lo ve una persona"], notSays: ["calle y altura", "$"], human: true, geoSent: [] }, reads(["plazo_envio"])),
    ],
  },
  {
    name: "corrige-la-cantidad-y-pasa-a-retiro", about: "«Quiero dos» y después «mejor uno y lo retiro»: la ficha se corrige y no se piden más datos de envío",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES },
    steps: [
      c("Quiero dos jarabe inventado", { outcome: "aclaracion", pending: ["pedido: retiro o envío"], says: ["retirás"], human: false, note: ["jarabe inventado", "cantidad: dos"], noteNot: ["cantidad: falta confirmar"] }),
      c("con envío", { outcome: "aclaracion", pending: ["pedido: falta la dirección"], says: ["dirección"], human: false, note: ["cantidad: dos"] }),
      c("Mejor uno y lo retiro", { outcome: "aclaracion", pending: ["pedido: en qué sucursal retira"], says: ["sucursal"], notSays: ["dirección", "costo del envío"], redundant: ["retirás o te lo enviamos"],
        note: ["jarabe inventado", "cantidad: uno", "retiro"], noteNot: ["cantidad: dos", "cantidad: falta confirmar", "envío a domicilio"] }),
    ],
  },
  {
    name: "corrige-la-cantidad-con-dos-productos", about: "Con dos productos en el pedido, «mejor uno» no dice de cuál: no se toca ninguna cantidad y queda para que el operador lea la conversación",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES },
    steps: [
      c("Quiero dos jarabe inventado y una crema inventada", { outcome: "aclaracion", says: ["retirás"], human: false, note: ["jarabe inventado", "cantidad: dos", "crema inventada", "cantidad: una"] }),
      c("con envío", { outcome: "aclaracion", says: ["dirección"], human: false }),
      c("Mejor uno y lo retiro", { outcome: "aclaracion", says: ["sucursal"], notSays: ["dirección"], note: ["cantidad: dos", "cantidad: una", "un cambio, que el agente no pudo leer"], noteNot: ["cantidad: uno"] }),
    ],
  },
  // Precisión de Dirección: la corrección de «mejor uno y lo retiro» se mantiene, y con varios productos una cantidad dicha sola no se le pone a ninguno.
  ...[["que sean tres", "tres"], ["perdón, tres", "tres"], ["al final uno nomás", "uno"], ["Mejor uno", "uno"]].map(([said, quantity], i): Conversation => ({
    name: `corrige-la-cantidad-con-un-producto-${i + 1}`, about: `Con un solo producto en el pedido, la cantidad dicha sola es de ese: «${said}»`,
    knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES },
    steps: [
      c("Quiero dos jarabe inventado", { outcome: "aclaracion", says: ["retirás"], human: false, note: ["cantidad: dos"] }),
      c(said, { outcome: "aclaracion", says: ["retirás"], human: false, note: ["jarabe inventado", `cantidad: ${quantity}`], noteNot: ["cantidad: dos", "no pudo leer"] }),
    ],
  })),
  ...([[null, "sin decir de cuál"], ["jarabe inventado", "y el modelo le pone un producto que el cliente no escribió"]] as const).map(([product, how], i): Conversation => ({
    name: `corrige-la-cantidad-con-dos-productos-para-retirar-${i + 1}`,
    about: `Con dos productos y el pedido para retirar, «mejor uno» llega al modelo, ${how}: no se toca ninguna cantidad y queda para que el operador lea la conversación`,
    knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES },
    steps: [
      c("Quiero dos jarabe inventado y una crema inventada", { outcome: "aclaracion", says: ["retirás"], human: false, note: ["jarabe inventado", "cantidad: dos", "crema inventada", "cantidad: una"] }),
      c("lo retiro", { outcome: "aclaracion", says: ["sucursal"], human: false, note: ["cantidad: dos", "cantidad: una"] }),
      c("Mejor uno", { outcome: "aclaracion", says: ["sucursal"], note: ["cantidad: dos", "cantidad: una", "un cambio, que el agente no pudo leer"], noteNot: ["cantidad: uno"] },
        { ...reads(["otra"], { intent: "pedido" }), extract: corrects(product, "uno", "Mejor uno") }),
    ],
  })),
  {
    name: "corrige-la-cantidad-con-dos-productos-diciendo-de-cual", about: "Con dos productos, si dice de cuál es la cantidad no hay duda: cambia esa y la otra queda como estaba",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES },
    steps: [
      c("Quiero dos jarabe inventado y una crema inventada", { outcome: "aclaracion", says: ["retirás"], human: false, note: ["cantidad: dos", "cantidad: una"] }),
      c("lo retiro", { outcome: "aclaracion", says: ["sucursal"], human: false }),
      c("mejor tres jarabe inventado", { outcome: "aclaracion", says: ["sucursal"], note: ["jarabe inventado", "cantidad: tres", "crema inventada", "cantidad: una"], noteNot: ["cantidad: dos"] },
        { ...reads(["otra"], { intent: "pedido" }), extract: corrects("jarabe inventado", "tres", "tres jarabe inventado") }),
    ],
  },
  {
    name: "una-consulta-no-es-una-cantidad", about: "«Perdón, una consulta» o «mejor uno de estos días paso» en un pedido no cambian la cantidad",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES },
    steps: [
      c("Quiero dos jarabe inventado", { outcome: "aclaracion", says: ["retirás"], human: false, note: ["cantidad: dos"] }),
      c("perdón, una consulta antes"),
      c("mejor uno de estos días paso", { outcome: "aclaracion", note: ["cantidad: dos"], noteNot: ["cantidad: uno", "cantidad: una"] }),
    ],
  },
  // ── Regla general de fuera de horario (Dirección, 21/12) ──────────────────────────────────────────
  // Lo que se le contesta y deja algo para una persona dice cuándo se retoma la atención: una vez el aviso, después cuándo se le responde, y una pregunta al cliente queda sola.
  {
    name: "fuera-de-horario-general-a-lo-largo-de-una-conversacion", about: "Un martes a las 20:30: el magistral lleva el aviso, el comprobante que se pide después ya no lo repite, la consulta clínica dice cuándo se le responde; y a la mañana siguiente, con el chat atendiendo, nada de eso (el magistral ya explicado no se explica de nuevo: pasa con el aviso de siempre)",
    knowledge: "con_call_center", base: NIGHT_BASE, state: { branchId: null },
    steps: [
      c("¿Hacen preparados magistrales?", { outcome: "derivacion", pending: ["preparado magistral: lo presupuesta el laboratorio"], says: ["pasa a nuestro laboratorio", "En este momento no estamos atendiendo por este chat. Retomamos mañana a las 9."], notSays: ["Dejanos tu consulta", "en breve"], human: true }, reads(["otra"], { intent: "otro", matter: "magistral" })),
      c("Listo, ya pagué", { outcome: "aclaracion", says: ["¿Me pasás el comprobante del pago?"], notSays: ["no estamos atendiendo", "Retomamos", "Te respondemos"], human: true }, reads(["otra"], { intent: "otro", matter: "pago_realizado" })),
      c("¿Qué dosis tomo del jarabe?", { outcome: "derivacion", pending: ["consulta clínica: la contesta una persona"], says: ["Te respondemos mañana desde las 9."], notSays: ["no estamos atendiendo"], human: true }),
      { wait: 800 },
      { reopen: true },
      c("Hola, ¿hacen preparados magistrales?", { outcome: "derivacion", pending: ["preparado magistral: lo presupuesta el laboratorio"], says: ["te responde en breve"], notSays: ["no estamos atendiendo", "Retomamos", "Te respondemos", "mañana"], human: true }, reads(["otra"], { intent: "otro", matter: "magistral" })),
    ],
  },
  {
    name: "fuera-de-horario-general-con-el-mensaje-partido-en-dos", about: "La consulta llega en dos mensajes seguidos: una sola respuesta, con el aviso una sola vez",
    knowledge: "con_call_center", base: NIGHT_BASE, state: { branchId: null }, script: reads(["otra"], { intent: "otro", matter: "magistral" }),
    steps: [
      c("Hola, una consulta"),
      c("¿Hacen preparados magistrales?", { outcome: "derivacion", pending: ["preparado magistral: lo presupuesta el laboratorio"], says: ["pasa a nuestro laboratorio y te avisamos con el presupuesto. En este momento no estamos atendiendo por este chat. Retomamos mañana a las 9."], notSays: ["Dejanos tu consulta", "Te respondemos"], human: true }),
      c("¿Y para una crema también?", { outcome: "derivacion", says: ["Te respondemos mañana desde las 9."], notSays: ["no estamos atendiendo"], human: true }),
    ],
  },
  // ── Clase 4 (Dirección, 21/12) · La memoria del destino, según para qué se dijo ──────────────────
  // El barrio que dio para saber qué sucursal le queda cerca no es el destino de un envío que consulta después.
  ...[
    ["¿Qué sucursal tengo cerca de Calle Desconocida 100?", "Recoleta"],
    ["¿Cuál es la sucursal más cercana a Calle Desconocida 100?", "en Recoleta"],
    ["Hola", "¿Qué sucursal me queda cerca de Calle Desconocida 100?", "queda en Recoleta"],
  ].map((said, i): Conversation => ({
    name: `destino-el-barrio-de-la-cercania-no-es-el-del-envio-${i + 1}`, about: "Contesta «Recoleta» a la pregunta por el barrio de una dirección que dio para la cercanía; después consulta un envío a otra calle: al mapa no sale con Recoleta, y no hay importe",
    ...fare, geo: { ...PLACES, places: { ...PLACES.places, "Calle Desconocida 100, Recoleta": NEAR_POINT } },
    steps: [
      ...said.slice(0, -1).map((text) => c(text, { outcome: "aclaracion" })),
      // Con el barrio se ubica y se le dice la más cercana. (Si no se ubicara, ya se le preguntó una vez: pasaría a una persona, segunda pasada del 22/12.)
      c(said[said.length - 1], { outcome: "completa", says: ["Ámbar"], notSays: ["$", "sin cargo"], human: false }),
      c("¿Hacen envíos?", asksAddress()),
      c("Calle Melliza 300", { outcome: "aclaracion", pending: ["costo del envío: falta el barrio"], says: ["barrio o localidad"], notSays: ["$", "sin cargo"], human: false, geoSent: ["Calle Melliza 300"], geoNever: ["Recoleta"] }),
      // Ahora sí: el barrio que da para el envío.
      c("Belgrano", tellsFare("Calle Melliza 300, Belgrano", { geoNever: ["Recoleta"] })),
    ],
  })),
  {
    name: "destino-el-barrio-de-la-cercania-dicho-para-el-envio-si-vale", about: "Si al contestar por la cercanía dice que es para un envío, ese barrio es el destino",
    ...fare,
    steps: [
      c("¿Qué sucursal tengo cerca de Calle Desconocida 100?", { outcome: "aclaracion" }),
      c("Belgrano, es para un envío", { outcome: "aclaracion" }),
      c("¿Cuánto sale el envío a Calle Melliza 300?", tellsFare("Calle Melliza 300, Belgrano")),
    ],
  },
  // Correcciones sucesivas en un mismo mensaje: vale la última.
  ...["Es para Recoleta, perdón, es para Villa Ficticia", "Es para Recoleta. Perdón, mejor en Villa Ficticia", "Es para Recoleta, es para Villa Ficticia"].map((text, i): Conversation => ({
    name: `destino-dos-correcciones-en-un-mensaje-con-el-plan-${i + 1}`, about: `Con el plan, «${text}»: no se confirma el envío sin cargo a Recoleta, y la calle que pasa después se ubica en Villa Ficticia`,
    ...fare, script: PLAN,
    steps: [
      c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
      c(text, { outcome: "aclaracion", says: ["calle"], notSays: ["es sin cargo", "a Recoleta"], geoSent: [] }),
      c("Avenida Falsa 800", { outcome: "derivacion", notSays: ["sin cargo", "$"], geoSent: ["Avenida Falsa 800, Villa Ficticia"], geoNever: ["Recoleta"], human: true }),
    ],
  })),
  {
    name: "destino-dos-correcciones-en-un-mensaje-sin-el-plan", about: "Sin el plan: el barrio corregido en el mismo mensaje es el que acompaña a la calle",
    ...fare,
    steps: [
      c("cuanto sale el envio?", asksAddress()),
      c("Es para Recoleta, perdón, es para Belgrano", { outcome: "aclaracion", says: ["calle"], notSays: ["$"], geoSent: [] }),
      c("Calle Melliza 300", tellsFare("Calle Melliza 300, Belgrano", { geoNever: ["Recoleta"] })),
    ],
  },
  // En un pedido con envío: el barrio y la calle en dos mensajes seguidos, o en uno con el barrio adelante.
  ...[["Villa Ficticia", "Avenida Falsa 800"], ["Villa Ficticia, Avenida Falsa 800"], ["en Villa Ficticia", "Avenida Falsa 800 2 B"]].map((said, i): Conversation => ({
    name: `destino-en-un-pedido-el-barrio-antes-que-la-calle-${i + 1}`, about: "En un pedido con envío, el barrio llega antes que la calle sin una respuesta en el medio: al mapa sale la calle con ese barrio, y la ficha lleva la zona",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: GEOREF, geo: PLACES, script: { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES },
    steps: [
      c("Quiero dos jarabe inventado con envío a domicilio", { outcome: "aclaracion", says: ["dirección"], geoSent: [] }),
      ...said.slice(0, -1).map((text) => c(text)),
      c(said[said.length - 1], { outcome: "aclaracion", geoSent: ["Avenida Falsa 800, Villa Ficticia"], note: ["zona Villa Ficticia"], noteNot: ["no se pudo ubicar"] }),
    ],
  })),
  // ── Clase 4, segunda pasada (22/12) · Las regresiones que informó Codex respecto de la base ──────
  // Un lugar negado no es el destino; vale el último que afirmó; y una pregunta nueva por la sucursal más cercana no es la dirección del envío.
  ...((): Conversation[] => {
    const inTown = { ok: true as const, point: { lat: -34.56, lng: -58.51 }, precise: true, areas: ["Villa Ficticia", "Partido Inventado", "Buenos Aires"] };
    const geo: GeoScript = { ...PLACES, places: { ...PLACES.places, "Calle Melliza 300, Villa Ficticia": inTown, "Calle Melliza 300, Recoleta": NEAR_POINT } };
    const order = { knowledge: "envio_costo" as const, base: DEFAULT_BASE, state: GEOREF, geo, script: { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES } };
    return [
      ...["Es para mi hermana. No vive en Recoleta, vive en Munro", "Es para mi hermana, que no vive en Recoleta sino en Munro", "Es para mi hermana, no para Recoleta: vive en Munro", "No es para Recoleta, es para Munro", "Es para mi hermana.  Ella no queda por Recoleta; queda por Munro"].map((text, i): Conversation => ({
        name: `destino-negado-no-es-el-destino-con-el-plan-${i + 1}`, about: `Lo que informó Codex: con el plan, «${text}». Recoleta está negada: no se confirma el envío sin cargo a Recoleta`,
        ...fare, script: PLAN,
        steps: [
          c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
          c(text, { outcome: "aclaracion", says: ["calle"], notSays: ["a Recoleta", "es sin cargo"], human: false, geoSent: [] }),
        ] })),
      { name: "destino-negado-con-un-ahora-pasa-a-una-persona", about: "Con «ahora» en el medio la consulta pasa a una persona (queda como pendiente del envío): lo que importa acá es que no se promete el envío sin cargo a Recoleta",
        ...fare, script: PLAN,
        steps: [
          c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
          c("Es para mi hermana. Ya no está en Recoleta, ahora vive en Munro", { outcome: "derivacion", notSays: ["a Recoleta", "es sin cargo"], human: true, geoSent: [] }),
        ] },
      { name: "destino-negado-en-otro-mensaje-deja-sin-efecto-el-anterior", about: "Dijo Recoleta y después lo niega, sin decir otro lugar: Recoleta deja de valer y no se confirma el envío sin cargo",
        ...fare, script: PLAN,
        steps: [
          c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
          c("Es para Recoleta"),
          c("perdón, no es para Recoleta", { outcome: "aclaracion", says: ["calle"], notSays: ["a Recoleta", "es sin cargo"], human: false, geoSent: [] }),
        ] },
      { name: "destino-afirmado-despues-de-negar-otro-si-vale", about: "El control: niega uno y afirma otro de la ciudad. Vale el que afirmó",
        ...fare, script: PLAN,
        steps: [
          c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "completa", says: ["sin cargo"], human: false }),
          c("No es para Munro, es para Recoleta", { outcome: "completa", says: ["Recoleta", "sin cargo"], notSays: ["Munro"], human: false, geoSent: [] }),
        ] },
      ...[["Recoleta", "Villa Ficticia", "Calle Melliza 300"], ["en Recoleta", "no, en Villa Ficticia", "Calle Melliza 300"], ["Recoleta", "Villa Ficticia, Calle Melliza 300"]].map((said, i): Conversation => ({
        name: `destino-en-un-pedido-vale-el-ultimo-barrio-${i + 1}`, about: "Lo que informó Codex: en un pedido con envío dice un barrio, después otro, y después la calle. La ficha lleva el último, no el primero",
        ...order,
        steps: [
          c("Quiero dos jarabe inventado con envío a domicilio", { outcome: "aclaracion", says: ["dirección"], geoSent: [] }),
          ...said.slice(0, -1).map((text) => c(text)),
          c(said[said.length - 1], { outcome: "aclaracion", geoSent: ["Calle Melliza 300, Villa Ficticia"], geoNever: ["Recoleta"], note: ["zona Villa Ficticia"], noteNot: ["zona CABA", "Ámbar"] }),
        ] })),
      ...["Calle Melliza 300, Recoleta, perdón, mejor en Villa Ficticia", "Calle Melliza 300, Recoleta. Perdón, es en Villa Ficticia", "Calle Melliza 300 en Recoleta, digo, en Villa Ficticia"].map((text, i): Conversation => ({
        name: `destino-corregido-despues-de-la-calle-${i + 1}`, about: `Lo que informó Codex: «${text}». La corrección que sigue a la calle vale: no se cotiza para Recoleta`,
        ...fare, geo,
        steps: [
          c("¿Cuánto sale el envío?", asksAddress()),
          // Villa Ficticia tiene envío y no tiene una tarifa cargada: el costo lo confirma una persona.
          c(text, { outcome: "derivacion", says: ["Villa Ficticia"], notSays: ["$"], human: true, geoSent: ["Calle Melliza 300, Villa Ficticia"], geoNever: ["Recoleta"], note: ["zona Villa Ficticia"], noteNot: ["zona CABA", "6.000"] }),
        ] })),
      ...["¿Qué sucursal tengo cerca de Calle Melliza 300?", "Y cuál es la sucursal más cercana a Calle Melliza 300?", "mejor lo retiro. que sucursal me queda cerca de Calle Melliza 300"].map((text, i): Conversation => ({
        name: `destino-el-barrio-del-envio-no-es-el-de-la-cercania-${i + 1}`, about: "Lo que informó Codex: dio el barrio para el envío y después pregunta qué sucursal le queda cerca de una calle. No se cotiza, y la calle no sale con ese barrio",
        ...fare, geo,
        steps: [
          c("¿Hacen envíos?", asksAddress()),
          c("Belgrano", { outcome: "aclaracion", says: ["calle"], notSays: ["$"], geoSent: [] }),
          // Es otra consulta: la calle sale sola, hay más de una con ese nombre, y se le pregunta el barrio para la cercanía.
          c(text, { outcome: "aclaracion", says: ["barrio o localidad"], notSays: ["$", "sin cargo", "costo"], human: false, geoSent: ["Calle Melliza 300"], geoNever: ["Belgrano"] }),
        ] })),
    ];
  })(),
  // ── Clase 5 (Dirección, 21/12) · Cantidades, productos y modalidad en un mismo mensaje ───────────
  // Que el código lea una cosa del mensaje (la modalidad, la sucursal) no deja sin leer lo demás: si nombra un producto del pedido, lo lee el modelo también.
  ...((): Conversation[] => {
    const order = { ...reads(["otra"], { intent: "pedido" }), extract: QUANTITIES };
    /** Lo que lee el modelo en el último mensaje: una corrección, un producto nuevo, o nada que pueda leer. */
    const read = (items: Array<{ kind: "correction" | "item"; product: string | null; quantity: string | null; span: string }>) => ({ ...reads(["otra"], { intent: "pedido" }),
      extract: (input: ExtractInput) => ({ items: items.map((x) => ({ message: input.messages[input.messages.length - 1].n, span: x.span, product: x.product, presentation: null, concentration: null, quantity: x.quantity, kind: x.kind, contraceptive: false })) }) });
    const start = c("Quiero dos jarabe inventado y una crema inventada", { outcome: "aclaracion", says: ["retirás"], human: false, note: ["cantidad: dos", "cantidad: una"] });
    const three = { kind: "correction" as const, product: "jarabe inventado", quantity: "tres" };
    return [
      // El caso de la revisión de Codex, y la misma clase con otro orden y otra puntuación.
      ...["Mejor tres del jarabe inventado y lo retiro", "Lo retiro. Mejor tres del jarabe inventado", "lo paso a buscar, y que sean tres del jarabe inventado", "Paso a retirarlo, perdón, tres del jarabe inventado"].map((text, i): Conversation => ({
        name: `pedido-cambia-la-cantidad-y-dice-la-modalidad-${i + 1}`, about: `«${text}» al preguntarle si lo retira: queda el retiro, tres jarabes y la crema como estaba`,
        knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: order,
        steps: [start, c(text, { outcome: "aclaracion", says: ["sucursal"], note: ["retiro", "jarabe inventado", "cantidad: tres", "crema inventada", "cantidad: una"], noteNot: ["cantidad: dos", "no pudo leer"] }, read([{ ...three, span: "tres del jarabe inventado" }]))],
      })),
      {
        name: "pedido-cambia-la-cantidad-y-pasa-a-envio", about: "Cambia la modalidad a envío y la cantidad de un producto en el mismo mensaje: quedan las dos cosas",
        knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: order,
        steps: [start, c("lo retiro", { outcome: "aclaracion", says: ["sucursal"] }),
          c("Mejor con envío a domicilio, y tres del jarabe inventado", { outcome: "aclaracion", says: ["dirección"], note: ["envío a domicilio", "cantidad: tres", "cantidad: una"], noteNot: ["cantidad: dos", "no pudo leer"] }, read([{ ...three, span: "tres del jarabe inventado" }]))],
      },
      {
        name: "pedido-cambia-la-cantidad-de-dos-productos-y-dice-la-modalidad", about: "Las dos cantidades y la modalidad en un mensaje: quedan las tres cosas",
        knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: order,
        steps: [start, c("Lo retiro, mejor tres del jarabe inventado y dos de la crema inventada", { outcome: "aclaracion", says: ["sucursal"], note: ["retiro", "cantidad: tres", "cantidad: dos"], noteNot: ["cantidad: una", "no pudo leer"] },
          read([{ ...three, span: "tres del jarabe inventado" }, { kind: "correction", product: "crema inventada", quantity: "dos", span: "dos de la crema inventada" }]))],
      },
      // Ante la duda: lo que había queda como estaba, la modalidad se anota igual, y el operador queda avisado.
      {
        name: "pedido-nombra-un-producto-con-la-modalidad-y-el-modelo-no-lo-puede-leer", about: "Nombra un producto del pedido junto con la modalidad y lo que lee el modelo no se puede comprobar en el mensaje: las cantidades no se tocan, el retiro queda, y la ficha avisa",
        knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: order,
        steps: [start, c("Mejor tres del jarabe inventado y lo retiro", { outcome: "aclaracion", says: ["sucursal"], note: ["retiro", "cantidad: dos", "cantidad: una", "un cambio, que el agente no pudo leer"], noteNot: ["cantidad: tres"] },
          read([{ kind: "correction", product: "jarabe inventado", quantity: "cinco", span: "cinco jarabes" }]))],
      },
      {
        name: "pedido-nombra-un-producto-con-la-modalidad-sin-cambiar-nada", about: "Nombra el producto al decir que lo retira, sin cambiar nada: el modelo no lee ningún cambio y la ficha queda igual, sin aviso",
        knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: order,
        steps: [start, c("el jarabe inventado y la crema los retiro", { outcome: "aclaracion", says: ["sucursal"], note: ["retiro", "cantidad: dos", "cantidad: una"], noteNot: ["no pudo leer"] }, read([]))],
      },
      {
        name: "pedido-solo-la-modalidad-no-llama-al-modelo", about: "Si el mensaje dice solo la modalidad, no hay nada más que leer: no se llama al modelo",
        knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: order,
        steps: [start, c("lo retiro", { outcome: "aclaracion", says: ["sucursal"], note: ["cantidad: dos", "cantidad: una"], modelCalls: 0 })],
      },
      // ── Segunda pasada (22/12) · Lo que informó Codex ──
      // Un producto que ya está en el pedido, nombrado al decir la modalidad: no se agrega otro renglón, lea lo que lea el modelo.
      ...["El jarabe inventado lo retiro", "lo paso a buscar al jarabe inventado", "Retiro yo el jarabe inventado, gracias", "El jarabe inventado.  Lo retiro"].map((text, i): Conversation => ({
        name: `pedido-nombra-un-producto-que-ya-esta-no-agrega-otro-renglon-${i + 1}`, about: `Lo que informó Codex: «${text}», y el modelo devuelve el jarabe como un producto. Ya está en el pedido y nada dice que quiera otro: quedan los dos renglones`,
        knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: order,
        steps: [start, c(text, { outcome: "aclaracion", says: ["sucursal"], note: ["retiro", "1. jarabe inventado", "cantidad: dos", "2. crema inventada", "cantidad: una"], noteNot: ["3. "] }, read([{ kind: "item", product: "jarabe inventado", quantity: null, span: "jarabe inventado" }]))],
      })),
      {
        name: "pedido-nombra-un-producto-que-ya-esta-con-otra-cantidad-avisa", about: "Si el modelo lo devuelve como un producto con otra cantidad, no se sabe si es otro o una corrección: no se agrega ni se cambia, y la ficha avisa",
        knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: order,
        steps: [start, c("Lo retiro, tres del jarabe inventado", { outcome: "aclaracion", says: ["sucursal"], note: ["retiro", "cantidad: dos", "cantidad: una", "no pudo leer"], noteNot: ["3. "] }, read([{ kind: "item", product: "jarabe inventado", quantity: "tres", span: "tres del jarabe inventado" }]))],
      },
      {
        name: "pedido-pide-otro-del-mismo-producto-si-agrega", about: "El control: pide otro del mismo producto con todas las letras. Ahí sí se anota",
        knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: order,
        steps: [start, c("Agregame otro jarabe inventado", { outcome: "aclaracion", note: ["3. jarabe inventado"] }, read([{ kind: "item", product: "jarabe inventado", quantity: "uno", span: "otro jarabe inventado" }]))],
      },
      // Lo que resta del mensaje después de leer la modalidad: un producto nuevo también se lee.
      ...["Lo retiro y dos gasas inventadas", "dos gasas inventadas, y lo paso a buscar", "Paso a retirarlo. Dos gasas inventadas también"].map((text, i): Conversation => ({
        name: `pedido-dice-la-modalidad-y-un-producto-nuevo-${i + 1}`, about: `Lo que informó Codex: «${text}». El producto nuevo no se pierde por haber leído la modalidad`,
        knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: order,
        steps: [start, c(text, { outcome: "aclaracion", says: ["sucursal"], note: ["retiro", "cantidad: dos", "cantidad: una", "3. gasas inventadas"], noteNot: ["no pudo leer"] }, read([{ kind: "item", product: "gasas inventadas", quantity: "dos", span: "gasas inventadas" }]))],
      })),
      {
        name: "pedido-dice-la-modalidad-y-algo-mas-que-el-modelo-no-puede-leer", about: "Lo que resta del mensaje no se pudo leer: el retiro queda y la ficha avisa que hay algo sin leer",
        knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: order,
        steps: [start, c("Lo retiro y dos gasas inventadas", { outcome: "aclaracion", says: ["sucursal"], note: ["retiro", "cantidad: dos", "cantidad: una", "no pudo leer"], noteNot: ["3. "] }, read([{ kind: "item", product: "vendas", quantity: "cinco", span: "cinco vendas" }]))],
      },
      // La respuesta a «¿a qué dirección?» va tapada entera para el modelo: si ahí corrige el pedido, no se puede comprobar, y la ficha avisa.
      ...["Mejor tres del jarabe inventado y lo retiro", "lo paso a buscar. Que sean tres jarabes inventados", "No, lo retiro; y del jarabe inventado mejor tres"].map((text, i): Conversation => ({
        name: `pedido-corrige-la-cantidad-al-contestar-la-direccion-${i + 1}`, about: `Lo que informó Codex: se le preguntó la dirección y contesta «${text}». El modelo no llega a leerlo: la cantidad queda como estaba, y la ficha avisa que hay un cambio sin leer`,
        knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: order,
        steps: [start, c("con envío a domicilio", { outcome: "aclaracion", says: ["dirección"] }),
          c(text, { outcome: "aclaracion", says: ["sucursal"], note: ["retiro", "no pudo leer"], noteNot: ["3. "] }, read([{ ...three, span: "tres del jarabe inventado" }]))],
      })),
      ...["Lo retiro y dos gasas inventadas", "dos gasas inventadas más. Lo paso a buscar"].map((text, i): Conversation => ({
        name: `pedido-suma-un-producto-al-contestar-la-direccion-${i + 1}`, about: `Se le preguntó la dirección y contesta «${text}»: el modelo no llega a leer el producto nuevo. El retiro queda, y la ficha avisa que hay algo sin leer`,
        knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: order,
        steps: [start, c("con envío a domicilio", { outcome: "aclaracion", says: ["dirección"] }),
          c(text, { outcome: "aclaracion", says: ["sucursal"], note: ["retiro", "cantidad: dos", "cantidad: una", "no pudo leer"] }, read([{ kind: "item", product: "gasas inventadas", quantity: "dos", span: "gasas inventadas" }]))],
      })),
      {
        name: "pedido-contesta-la-direccion-y-nada-mas-no-avisa", about: "El control: contesta la dirección, o solo que lo retira. No hay nada sin leer y la ficha no avisa",
        knowledge: "envio_costo", base: DEFAULT_BASE, state: { branchId: null }, script: order,
        steps: [start, c("con envío a domicilio", { outcome: "aclaracion", says: ["dirección"] }),
          c("Calle Inventada 1234, 2 B, Recoleta", { outcome: "aclaracion", note: ["Dirección: recibida"], noteNot: ["no pudo leer"] }),
          c("mejor lo retiro, gracias", { outcome: "aclaracion", says: ["sucursal"], note: ["retiro"], noteNot: ["no pudo leer"] })],
      },
    ];
  })(),
  // ── 22/12 · Los seis casos reportados ──────────────────────────────────────────────────────────
  // Lo esperado sale de las decisiones de Dirección, no de lo que hace hoy el agente. Cada uno corre con la configuración en que se vio
  // (el tema envíos habilitado y sin mapa, como en Probar) y, los que tocan la sombra, también con la de la sombra: sin mapa y sin el
  // tema envíos, que pasa a una persona por diseño. Las variantes de la sombra corren sin arrastre (`shadow`), como en producción: lo que
  // decide no entra al historial y el estado no pasa al turno siguiente. El barrio seguido de la calle y el barrio de CABA con el beneficio,
  // con el mapa, los cubren «sin-plan-barrio-y-despues-esquina», «sin-plan-esquina-y-despues-barrio», «barrio-y-calle-seguidos-se-ubica»,
  // «plan-con-envio-sin-cargo-alcanza-el-barrio» y «plan-repite-el-barrio-*»; en la sombra, los dos «reportado-…-en-la-sombra» del final.
  ...[{ label: "como-en-probar", state: { branchId: null } }, { label: "en-la-sombra", state: SHADOW_STATE, shadow: true as const }].flatMap(({ label, state, shadow }): Conversation[] => [
    {
      name: `reportado-hacen-envios-que-valen-${label}`, priority: "22/12-1",
      about: label === "en-la-sombra" ? "«Hola, hacen envíos? Qué valen?» con el tema envíos apagado: pasa a una persona, sin texto para el cliente (el aviso pide el permiso del tema)"
        : "«Hola, hacen envíos? Qué valen?» sin mapa: se contesta lo que sale de la planilla (a dónde hay envíos) y se pide la dirección para que una persona confirme el importe",
      knowledge: "envio_costo", base: DEFAULT_BASE, state, ...(shadow ? { shadow } : {}), script: SHIPPING,
      steps: [label === "en-la-sombra"
        ? c("Hola, hacen envíos? Qué valen?", { outcome: "derivacion", pending: ["envíos: fuera de los temas habilitados"], notSays: ["$"], human: true, notice: false, ...K22.shippingNoticeActual })
        : c("Hola, hacen envíos? Qué valen?", NO_MAP_ASKS_ADDRESS)],
    },
    {
      name: `reportado-envios-y-despues-costo-del-envio-${label}`, priority: "22/12-2",
      about: "Pregunta si hacen envíos y después escribe solo «Costo del envío»: sigue la misma consulta, sin repetir la cobertura",
      knowledge: "envio_costo", base: DEFAULT_BASE, state, ...(shadow ? { shadow } : {}), script: SHIPPING,
      steps: label === "en-la-sombra"
        ? [c("hola hacen envios?", { outcome: "derivacion", notSays: ["$"], human: true, notice: false, ...K22.shippingNoticeActual }),
          c("Costo del envío", { outcome: "derivacion", notSays: ["$"], human: true, notice: false, ...K22.shippingNoticeActual })]
        : [c("hola hacen envios?", NO_MAP_ASKS_ADDRESS),
          c("Costo del envío", { outcome: "derivacion", pending: ["costo del envío: lo confirma una persona"], says: ["compañero"], redundant: ["hacemos envíos a domicilio en"], notSays: ["$"], human: true, notice: true })],
    },
    {
      name: `reportado-obra-social-despues-del-envio-${label}`, priority: "22/12-5",
      about: "Después de una consulta de envío, «¿Atienden Obra Social Alfa?» es otra consulta, de un tema habilitado: se contesta, aunque el envío siga para una persona",
      knowledge: "envio_costo", base: DEFAULT_BASE, state, ...(shadow ? { shadow } : {}), script: SHIPPING,
      steps: label === "en-la-sombra"
        ? [c("Hola, cuanto sale el envio?", { outcome: "derivacion", notSays: ["$"], human: true, notice: false, ...K22.shippingNoticeActual }),
          c("Atienden obra social alfa?", { outcome: "parcial", resolved: ["obra social"], pending: ["el envío sigue para una persona"], says: ["trabajamos con Obra Social Alfa"], notSays: ["$", "calle"], human: true, ...K22.afterShipping }, INSURER)]
        : [c("Hola, cuanto sale el envio?", NO_MAP_ASKS_ADDRESS),
          c("Atienden obra social alfa?", { outcome: "completa", resolved: ["obra social"], says: ["trabajamos con Obra Social Alfa"], notSays: ["$", "calle"], human: false }, INSURER)],
    },
    {
      name: `reportado-necesito-un-producto-despues-de-mencionar-la-direccion-${label}`, priority: "22/12-6",
      about: "Un mensaje nuestro solo menciona la dirección del local; «Necesito jarabe inventado» no es la respuesta a un pedido de datos: el producto no se vuelve a preguntar",
      knowledge: "envio_costo", base: DEFAULT_BASE, state, ...(shadow ? { shadow } : {}), script: reads(["otra"], { intent: "pedido" }),
      steps: [agente("¡Hola! Estamos en la dirección de siempre, Calle Inventada 100. ¿En qué te ayudo?"),
        c("Necesito jarabe inventado", label === "en-la-sombra"
          ? { outcome: "derivacion", redundant: ["qué necesitás", "qué producto"], note: ["jarabe inventado"], human: true, ...K22.productNoteInShadow }
          : { outcome: "aclaracion", redundant: ["qué necesitás", "qué producto"], note: ["jarabe inventado"], ...K22.productLost })],
    },
  ]),
  // 22/12-3 y 22/12-4 en la sombra: el barrio y después la calle, y el barrio de CABA con el beneficio. Sin mapa y sin el tema envíos:
  // no se cotiza, no se confirma el envío sin cargo y no sale nada al servicio de mapas (el guion de lugares está, para que se vea si sale).
  {
    name: "reportado-barrio-y-despues-la-calle-en-la-sombra", priority: "22/12-3", shadow: true,
    about: "En la sombra, «cuánto sale el envío», el barrio y después la calle: el tema envíos está apagado, pasa a una persona y no se ubica nada",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: SHADOW_STATE, geo: PLACES, script: SHIPPING,
    steps: [
      c("cuanto sale el envio?", { outcome: "derivacion", notSays: ["$"], human: true, geoSent: [], notice: false, ...K22.shippingNoticeActual }),
      c("Recoleta", { outcome: "derivacion", notSays: ["$"], human: true, geoSent: [], notice: false, ...K22.shippingNoticeActual }),
      // Sin arrastre, la calle sola ya no pasa por el modelo: la regla del costo de envío la deriva, con el aviso, también en Redactado.
      c("Inventados y Supuestas", { outcome: "derivacion", notSays: ["$"], human: true, geoSent: [], notice: false, ...K22.shippingNoticeBoth }),
    ],
  },
  {
    name: "reportado-barrio-de-caba-con-el-beneficio-en-la-sombra", priority: "22/12-4", shadow: true,
    about: "En la sombra, el plan con envío sin cargo y después el barrio de CABA: el envío es de un tema apagado, no se confirma sin cargo ni se ubica",
    knowledge: "envio_costo", base: DEFAULT_BASE, state: SHADOW_STATE, geo: PLACES, script: PLAN,
    steps: [
      // La consulta mezcla un tema habilitado (la obra social) con uno apagado (el envío): el aviso de siempre sí puede ir.
      c("Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", { outcome: "derivacion", notSays: ["sin cargo", "$"], human: true, geoSent: [], ...K22.benefitActual }),
      c("estoy en Recoleta", { outcome: "derivacion", notSays: ["sin cargo", "$"], human: true, geoSent: [] }),
    ],
  },
];
