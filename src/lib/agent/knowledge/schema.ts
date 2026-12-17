/**
 * Documento de conocimiento del agente: lo que el agente puede usar para responder.
 *
 * Tiene una sección por hoja de la planilla. Cada fila es una entrada con clave estable
 * ("horarios/<sucursal>", "promociones/<identificador>"): es lo que se cita y lo que se
 * compara entre versiones. Cada entrada guarda `since`, la versión en que cambió por última vez.
 *
 * PURO: sin base, sin red y sin registros. Los errores dicen dónde está el problema y nunca
 * repiten el valor cargado.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { AREA_BOUNDS, localityKey } from "../core/geo";
import { isPlainName } from "../core/insurer-reply";
import { serviceKindOf } from "../core/service-flow";

export const KNOWLEDGE_SCHEMA_VERSION = 1;

// ---------------------------------------------------------------------------
// Piezas
// ---------------------------------------------------------------------------

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function minutes(s: string): number {
  if (s === "24:00") return 1440;
  const [h, m] = s.split(":").map(Number);
  return h * 60 + m;
}

export function isValidDayISO(s: string): boolean {
  if (!DAY.test(s)) return false;
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * Texto que se puede guardar y comparar: sin caracteres de control (Postgres no admite U+0000
 * en JSONB) y sin mitades sueltas de un par Unicode.
 */
function isCleanText(s: string): boolean {
  if (/\p{Cc}/u.test(s)) return false;
  return !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);
}

const id = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/);
// La comprobación va antes de recortar los extremos: si no, un salto de línea al final se
// perdería sin que nadie lo vea.
const shortText = z.string().refine(isCleanText).pipe(z.string().trim().min(1).max(120));
const longText = z.string().refine(isCleanText).pipe(z.string().trim().min(1).max(600));
/** Un número sin signo, con hasta dos decimales: kilómetros o un importe. */
const amount = z.string().regex(/^\d{1,7}([.,]\d{1,2})?$/);
/** Una dirección https que un navegador puede abrir: con nombre de dominio, sin usuario, puerto, consulta ni ancla. */
function isPublicHttpsUrl(s: string): boolean {
  if (!/^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._~\/-]*)?$/.test(s)) return false;
  try {
    const u = new URL(s);
    return u.protocol === "https:" && /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(u.hostname);
  } catch { return false; }
}
const url = z.string().max(200).refine(isPublicHttpsUrl);
const day = z.string().refine(isValidDayISO);
export const BENEFIT_CATEGORIES = ["medicamentos", "perfumeria_masiva", "perfumeria", "dermocosmetica", "toda_la_compra"] as const;
export const BENEFIT_TARGETS = ["obra_social", "efectivo", "promociones"] as const;

const timeRange = z
  .object({ from: z.string().regex(HHMM), to: z.string().refine((v) => v === "24:00" || HHMM.test(v)) })
  .strict()
  .refine((r) => minutes(r.from) < minutes(r.to));

/**
 * Un WhatsApp del negocio en su forma única: "+", código de país y entre 10 y 15 cifras en
 * total, sin espacios ni guiones. Con el código de país el código puede armar el link.
 */
const WHATSAPP = /^\+[1-9][0-9]{9,14}$/;
export const isWhatsappNumber = (s: string): boolean => WHATSAPP.test(s);
const whatsapp = z.string().refine(isWhatsappNumber);

/**
 * Un correo del negocio en su forma única: en minúsculas, un solo destinatario, con nombre de
 * dominio. A propósito más angosto que lo que admite un servidor de correo.
 */
const EMAIL = /^[a-z0-9]([a-z0-9._+-]{0,62}[a-z0-9])?@([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
export const MAX_EMAIL_LENGTH = 100;
export const isBusinessEmail = (s: string): boolean => s.length <= MAX_EMAIL_LENGTH && EMAIL.test(s) && !s.includes("..");
const email = z.string().refine(isBusinessEmail);

/** Cuándo se atiende por un contacto: de qué día a qué día (1 = lunes … 7 = domingo) y entre qué horas. */
const weekDay = z.number().int().min(1).max(7);
const attention = z
  .object({ desde: weekDay, hasta: weekDay, abre: z.string().regex(HHMM), cierra: z.string().refine((v) => v === "24:00" || HHMM.test(v)) })
  .strict()
  .refine((a) => a.desde <= a.hasta && minutes(a.abre) < minutes(a.cierra));

/** Los temas de la hoja de la tienda online y el campo en el que va el dato de cada uno. */
const TIENDA_FIELD = {
  direccion_del_sitio: "url",
  que_se_puede_comprar: "texto",
  como_se_retira: "texto",
  como_se_paga: "texto",
  whatsapp_de_atencion: "whatsapp",
  correo_de_atencion: "correo",
} as const;
const TIENDA_TEMAS = Object.keys(TIENDA_FIELD) as [keyof typeof TIENDA_FIELD, ...Array<keyof typeof TIENDA_FIELD>];

/** En la atención del Call Center, el "día" de los feriados. */
export const CALL_CENTER_HOLIDAY = 8;

/** Franjas de un día, en orden y sin pisarse. Lista vacía = cerrado. */
const dayRanges = z.array(timeRange).max(4).refine((ranges) => {
  for (let i = 1; i < ranges.length; i++) if (minutes(ranges[i].from) < minutes(ranges[i - 1].to)) return false;
  return true;
});


// ---------------------------------------------------------------------------
// Secciones: una por hoja de la planilla
// ---------------------------------------------------------------------------

/** El punto de salida es una sucursal; los límites y los importes son números. */
const ENVIO_RULES = [
  "punto_de_salida", "tarifa1_limite_km", "tarifa1_importe", "tarifa2_limite_km", "tarifa2_importe",
  "margen_de_duda_km", "informacion_general",
  // De qué sucursales salen los envíos: sus ids, separados por coma. Con eso se responde si una
  // obra social se trabaja cuando el pedido es con envío.
  "sucursales_de_despacho",
] as const;

/** Los ids de una lista separada por comas, sin espacios de más. */
export function splitIds(valor: string): string[] {
  return valor.split(",").map((part) => part.trim());
}

const rowSchemas = {
  sucursales: z.object({
    branchId: id,
    atiendePublico: z.boolean(),
    direccion: shortText.nullable(),
    localidad: shortText.nullable(),
    referencia: shortText.nullable(),
    /** Cómo se le dice al cliente esta sucursal (16/12), con sus tildes. Sin el dato, el nombre de la plataforma. */
    nombreCliente: shortText.optional(),
    /** Los barrios cercanos (15/12): el agente reconoce la zona por la localidad y por estos. */
    barriosCercanos: z.array(shortText).max(30).optional(),
    /** Dónde está la sucursal (15/12), en grados decimales. Van las dos o ninguna, y dentro del área que se atiende. */
    latitud: z.number().min(AREA_BOUNDS.south).max(AREA_BOUNDS.north).optional(),
    longitud: z.number().min(AREA_BOUNDS.west).max(AREA_BOUNDS.east).optional(),
  }).strict().superRefine((r, ctx) => {
    if (r.latitud !== undefined && r.longitud === undefined) ctx.addIssue({ code: "custom", path: ["longitud"] });
    if (r.longitud !== undefined && r.latitud === undefined) ctx.addIssue({ code: "custom", path: ["latitud"] });
  }),

  /**
   * Una fila por sucursal y día (1 = lunes … 7 = domingo). Sin franjas = cerrado. Un día sin
   * fila = sin dato: el agente no afirma nada de ese día. Cada día lleva su propia versión de carga.
   */
  horarios: z.object({ branchId: id, dia: z.number().int().min(1).max(7), franjas: dayRanges }).strict(),

  /**
   * Qué hace una sucursal en un feriado. Sin fila = sin dato, no "cerrado". También admite un día que
   * no es feriado y tiene otro horario (24/12, 31/12): ahí, sin fila vale el horario de siempre.
   */
  feriados: z.object({ fecha: day, branchId: id, franjas: dayRanges }).strict(),

  /**
   * Una obra social o un programa de descuento de un laboratorio (bonos y programas). `tipo` es
   * la columna de la planilla; si no está, lo dice el identificador (ver `insurerKind`).
   */
  obrasSociales: z.object({
    id,
    nombre: shortText,
    tipo: z.enum(["obra_social", "programa"]).optional(),
    estado: z.enum(["se_trabaja", "suspendida", "no_se_trabaja"]),
    nota: longText.nullable(),
    /**
     * La obra social pide el token de la credencial para validar la orden (12/12). Va solo
     * cuando es que sí: sin el campo es que no, y una fila que no cambió queda igual que antes.
     */
    pideToken: z.literal(true).optional(),
  }).strict(),

  obrasSocialesAlias: z.object({ obraSocialId: id, alias: shortText }).strict(),

  /** Fila de la propuesta que sale de las ventas, ya revisada: da el par sucursal–obra social y un alias. */
  obrasSocialesSiaf: z.object({
    branchId: id,
    codigoSiaf: z.string().trim().min(1).max(32).regex(/^[A-Za-z0-9._ -]+$/),
    nombreSiaf: shortText,
    obraSocialId: id,
    seTrabaja: z.boolean(),
  }).strict(),

  /** Lo que se sabe y no sale de las ventas. */
  obrasSocialesManual: z.object({ branchId: id, obraSocialId: id, seTrabaja: z.boolean() }).strict(),

  /**
   * Reglas de envío. Solo "informacion_general" lleva un texto que el agente puede decir.
   * El punto de salida, los límites, el margen y los importes son de uso interno: van en
   * `valor` y esas filas no admiten texto.
   */
  envios: z.object({
    regla: z.enum(ENVIO_RULES),
    // Más largo que un texto corto: una lista de ids de sucursales entra entera.
    valor: z.string().refine(isCleanText).pipe(z.string().trim().min(1).max(4000)).nullable(),
    texto: longText.nullable(),
  }).strict().superRefine((r, ctx) => {
    const fail = (path: string) => ctx.addIssue({ code: "custom", path: [path] });
    if (r.regla === "informacion_general") {
      if (r.texto === null) fail("texto");
      if (r.valor !== null) fail("valor");
      return;
    }
    if (r.texto !== null) fail("texto");
    if (r.valor === null) fail("valor");
    else if (r.regla === "sucursales_de_despacho") {
      const ids = splitIds(r.valor);
      if (ids.length > 50 || new Set(ids).size !== ids.length || ids.some((part) => !id.safeParse(part).success)) fail("valor");
    } else if (r.regla === "punto_de_salida" ? !id.safeParse(r.valor).success : !amount.safeParse(r.valor).success) fail("valor");
  }),

  retiro: z.object({ branchId: z.union([z.literal("todas"), id]), texto: longText }).strict(),

  servicios: z.object({
    branchId: id,
    servicio: shortText,
    disponible: z.boolean(),
    diasHorarios: shortText.nullable(),
    condiciones: longText.nullable(),
    /** Con disponible = no: la sucursal que se le recomienda al cliente (14/12). Tiene que tener ese servicio disponible. */
    sucursalAlternativa: id.optional(),
  }).strict(),

  /**
   * Cada tema lleva un solo dato, en su campo:
   *   - la dirección del sitio, en `url`;
   *   - el WhatsApp y el correo de atención de la tienda, en `whatsapp` y `correo`, con su
   *     horario de atención si lo tienen (`atencion`);
   *   - los demás temas, un texto que el agente puede decir.
   * El link y el contacto los inserta el código: no pasan por el modelo. El contacto es un dato
   * del negocio, no de un cliente; por eso tiene campos propios y validados, y un teléfono o un
   * correo escritos en un texto libre siguen frenando la carga.
   */
  tiendaOnline: z.object({
    tema: z.enum(TIENDA_TEMAS),
    texto: longText.nullable(),
    url: url.nullable(),
    whatsapp: whatsapp.nullable(),
    correo: email.nullable(),
    atencion: attention.nullable(),
  }).strict().superRefine((r, ctx) => {
    const fail = (path: string) => ctx.addIssue({ code: "custom", path: [path] });
    const own = TIENDA_FIELD[r.tema];
    for (const field of ["texto", "url", "whatsapp", "correo"] as const) {
      if (field === own ? r[field] === null : r[field] !== null) fail(field);
    }
    if (r.atencion !== null && own !== "whatsapp" && own !== "correo") fail("atencion");
  }),

  mediosDePago: z.object({
    medio: shortText,
    valeEn: z.array(z.enum(["sucursal", "envio", "tienda_online"])).min(1).max(3),
    condiciones: longText.nullable(),
  }).strict(),

  /**
   * Una fila de la tabla de promociones. No hay texto armado: el texto de la oferta lo
   * escribe el código con estos campos. `equivaleA` lista productos de la misma fórmula,
   * cargados y confirmados por una persona; el modelo nunca decide una equivalencia.
   */
  promociones: z.object({
    id,
    ean: z.string().regex(/^\d{8,14}$/).nullable(),
    producto: shortText,
    oferta: shortText,
    canal: z.enum(["tiendas", "online", "ambos"]),
    desde: day,
    hasta: day,
    condiciones: longText.nullable(),
    equivaleA: z.array(shortText).max(10),
  }).strict(),

  /** Cada sucursal dice de forma explícita si tiene las promociones de la cadena. */
  promocionesPorSucursal: z.object({
    branchId: id,
    tienePromociones: z.boolean(),
    texto: longText.nullable(),
  }).strict(),

  /**
   * Cuándo atiende el Call Center principal, el del WhatsApp de la cadena (12/12): una fila por
   * día (1 = lunes … 7 = domingo) y una para los feriados (8). Sin franjas = no atiende. Un día
   * sin fila = sin dato. Es un solo horario para todas las sucursales.
   */
  atencionCallCenter: z.object({ dia: z.number().int().min(1).max(CALL_CENTER_HOLIDAY), franjas: dayRanges }).strict(),

  /**
   * Hasta qué hora se toman pedidos para una sucursal, solo donde difiere del horario del
   * local (12/12). Sin fila: vale el horario del local.
   */
  horarioPedidos: z.object({ branchId: id, franjas: dayRanges.pipe(z.array(timeRange).min(1)) }).strict(),

  /**
   * Qué preguntarle al cliente cuando pide un producto sin decir la presentación o el tipo
   * (13/12). `producto`: los nombres o palabras que lo identifican. Las opciones las carga una
   * persona: el modelo nunca las inventa. La segunda pregunta va con sus opciones o no va.
   * Más adelante lo reemplaza el catálogo de SIAF (etapa 5).
   */
  aclaracionesProductos: z.object({
    producto: z.array(shortText).min(1).max(10),
    pregunta: shortText,
    opciones: z.array(shortText).min(2).max(10),
    pregunta2: shortText.nullable(),
    opciones2: z.array(shortText).max(10),
  }).strict().refine((r) => (r.pregunta2 === null ? r.opciones2.length === 0 : r.opciones2.length >= 2), { path: ["opciones2"] }),

  /**
   * Zonas de envío (15/12): de qué sucursal salen los envíos de cada zona, qué localidades o
   * partidos incluye, y sus tarifas por distancia, que van las tres o ninguna. Todo de uso interno.
   */
  zonasEnvio: z.object({
    zona: shortText,
    branchId: id,
    localidades: z.array(shortText).min(1).max(60),
    limiteKm: amount.nullable(),
    importeHasta: amount.nullable(),
    importeMas: amount.nullable(),
  }).strict().superRefine((r, ctx) => {
    const set = [r.limiteKm, r.importeHasta, r.importeMas].filter((v) => v !== null).length;
    if (set !== 0 && set !== 3) ctx.addIssue({ code: "custom", path: [r.limiteKm === null ? "limiteKm" : r.importeHasta === null ? "importeHasta" : "importeMas"] });
  }),

  /**
   * Envíos en días especiales (17/12): una fecha en la que los envíos no son los de siempre. Dice
   * hasta qué hora se entrega ese día, o que no hay envíos: una de las dos.
   */
  enviosDiasEspeciales: z.object({
    fecha: day,
    hasta: z.string().regex(HHMM).nullable(),
    sinEnvios: z.boolean(),
  }).strict().refine((r) => r.sinEnvios === (r.hasta === null), { path: ["hasta"] }),

  /**
   * Descuentos y beneficios (17/12): el de una tarjeta, una billetera, un cupón, el del pago en
   * efectivo. Una fila por beneficio y rubro; el mismo rubro en dos filas es un beneficio que
   * cambia con la sucursal. El descuento es un porcentaje (sobre el precio de venta al público) o
   * un importe. Todo de listas cerradas: el texto lo arma el código.
   */
  beneficios: z.object({
    beneficio: shortText,
    alias: z.array(shortText).max(10),
    obraSocialId: id.nullable(),
    /** 1: lunes … 7: domingo. Vacía: todos los días. */
    dias: z.array(z.number().int().min(1).max(7)).max(7),
    rubro: z.enum(BENEFIT_CATEGORIES),
    noIncluye: z.array(z.enum(BENEFIT_CATEGORIES)).max(4),
    porcentaje: z.string().regex(/^\d{1,2}(,\d)?$/).nullable(),
    importe: amount.nullable(),
    minimo: amount.nullable(),
    unoPorCompra: z.boolean(),
    valeEn: z.array(z.enum(["mostrador", "envio", "tienda_online"])).min(1).max(3),
    seSumaA: z.array(z.enum(BENEFIT_TARGETS)).max(3),
    noSeSumaA: z.array(z.enum(BENEFIT_TARGETS)).max(3),
    /** Vacía: todas las que atienden público. */
    sucursales: z.array(id).max(100),
    desde: day.nullable(),
    hasta: day.nullable(),
  }).strict().superRefine((r, ctx) => {
    if (r.porcentaje !== null && r.importe !== null) ctx.addIssue({ code: "custom", path: ["importe"] });
    if (r.porcentaje === null && r.importe === null) ctx.addIssue({ code: "custom", path: ["porcentaje"] });
    if (r.seSumaA.some((target) => r.noSeSumaA.includes(target))) ctx.addIssue({ code: "custom", path: ["seSumaA"] });
    if (r.desde !== null && r.hasta !== null && r.desde > r.hasta) ctx.addIssue({ code: "custom", path: ["desde"] });
    if (r.noIncluye.includes(r.rubro) || r.noIncluye.includes("toda_la_compra")) ctx.addIssue({ code: "custom", path: ["noIncluye"] });
  }),
} as const;

/**
 * Secciones que se agregaron después de que hubiera versiones guardadas. Una versión anterior
 * no las trae: se lee con la sección vacía, y una sección vacía no entra en la huella, así la
 * huella de esas versiones sigue siendo la que tienen guardada.
 */
export const LATER_SECTIONS = ["atencionCallCenter", "horarioPedidos", "aclaracionesProductos", "zonasEnvio", "enviosDiasEspeciales", "beneficios"] as const satisfies readonly (keyof typeof rowSchemas)[];
const isLater = (s: string) => (LATER_SECTIONS as readonly string[]).includes(s);

export type SectionName = keyof typeof rowSchemas;
export const SECTION_NAMES = Object.keys(rowSchemas) as SectionName[];

export type KnowledgeContent = { [S in SectionName]: Array<z.infer<(typeof rowSchemas)[S]>> };
type Row<S extends SectionName> = KnowledgeContent[S][number];

const MAX_ROWS: Record<SectionName, number> = {
  sucursales: 100, horarios: 700, feriados: 4000, obrasSociales: 2000, obrasSocialesAlias: 6000,
  obrasSocialesSiaf: 8000, obrasSocialesManual: 8000, envios: 20, retiro: 101, servicios: 1000,
  tiendaOnline: 10, mediosDePago: 100, promociones: 2000, promocionesPorSucursal: 100,
  atencionCallCenter: 8, horarioPedidos: 100, aclaracionesProductos: 500, zonasEnvio: 30, enviosDiasEspeciales: 100, beneficios: 300,
};

/** Normaliza un nombre para compararlo: mayúsculas, sin acentos ni signos. Es la misma regla que usa el núcleo. */
export function normalizeName(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
}

/**
 * Con qué textos se reconoce un programa de laboratorio en lo que escribe el cliente (12/12).
 * El nombre suele ser "Programa X (Laboratorio)" o "Bonos X", y X o el laboratorio son también
 * una marca: "quiero una crema X" no nombra el programa. Por eso:
 *   - lo que va entre paréntesis no se usa;
 *   - nunca vale una palabra suelta: un nombre de una sola palabra se reconoce solo con "bono"
 *     o "programa" adelante ("el bono X", "programa de X");
 *   - "bono" y "bonos", "programa" y "programas" valen igual, con o sin "de descuento" en el medio.
 */
export function programNames(loaded: string): string[] {
  const name = programBaseName(loaded);
  if (name === "") return [];
  const lead = /^(bonos?|programas?)\s+(.+)$/i.exec(name);
  if (!lead) {
    if (name.includes(" ")) return [name];
    return ["bono", "bonos", "programa", "programas"].flatMap((word) => ["", "de ", "del ", "de la ", "de descuento ", "de descuentos "].map((link) => `${word} ${link}${name}`));
  }
  const word = lead[1].toLowerCase().replace(/s$/, "");
  const rest = lead[2].replace(/^de\s+descuentos?\s+/i, "");
  if (rest === "") return [name];
  return [word, `${word}s`].flatMap((w) => ["", "de descuento ", "de descuentos "].map((link) => `${w} ${link}${rest}`));
}

/** El nombre de un programa sin lo que va entre paréntesis, también si hay paréntesis adentro de otros. */
export function programBaseName(loaded: string): string {
  let name = loaded;
  for (let previous = ""; previous !== name;) { previous = name; name = name.replace(/\([^()]*\)/g, " "); }
  return name.replace(/\s+/g, " ").trim();
}

/**
 * Clave de una fila dentro de su sección. Las claves se citan, se muestran y se comparan, así
 * que no llevan texto libre de la planilla ni dicen qué obra social es: la sucursal y la
 * promoción van tal cual, y todo lo que sale de un nombre o de una obra social va como una
 * huella corta. Largo máximo: unos 150 caracteres.
 */
const opaque = (...parts: string[]) => createHash("sha256").update(parts.map((p) => `${p.length}:${p}`).join("|")).digest("hex").slice(0, 16);
const rowKeys: { [S in SectionName]: (row: Row<S>) => string } = {
  sucursales: (r) => r.branchId,
  horarios: (r) => `${r.branchId}/${r.dia}`,
  feriados: (r) => `${r.fecha}/${r.branchId}`,
  // El identificador de una obra social lo escribe quien carga y suele decir cuál es: va opaco.
  obrasSociales: (r) => opaque(r.id),
  obrasSocialesAlias: (r) => opaque(normalizeName(r.alias)),
  // El código y el nombre tal como figuran en SIAF, sin normalizar: dos filas que solo
  // difieren en mayúsculas o signos son dos filas.
  obrasSocialesSiaf: (r) => `${r.branchId}/${opaque(r.codigoSiaf, r.nombreSiaf)}`,
  obrasSocialesManual: (r) => `${r.branchId}/${opaque(r.obraSocialId)}`,
  envios: (r) => r.regla,
  retiro: (r) => r.branchId,
  servicios: (r) => `${r.branchId}/${opaque(normalizeName(r.servicio))}`,
  tiendaOnline: (r) => r.tema,
  mediosDePago: (r) => opaque(normalizeName(r.medio)),
  promociones: (r) => r.id,
  promocionesPorSucursal: (r) => r.branchId,
  atencionCallCenter: (r) => String(r.dia),
  horarioPedidos: (r) => r.branchId,
  aclaracionesProductos: (r) => opaque(...r.producto.map(normalizeName)),
  zonasEnvio: (r) => opaque(normalizeName(r.zona)),
  enviosDiasEspeciales: (r) => r.fecha,
  // El nombre de un beneficio puede ser el de un convenio: va opaco.
  beneficios: (r) => opaque(normalizeName(r.beneficio), r.rubro, ...[...r.sucursales].sort()),
};
/** Tope de largo de una clave guardada. Holgado respecto del máximo que puede generar `rowKeys`. */
const MAX_KEY_LENGTH = 400;

export function entryKey<S extends SectionName>(section: S, row: Row<S>): string {
  return `${section}/${rowKeys[section](row)}`;
}

// ---------------------------------------------------------------------------
// Destino de cada campo. Lista cerrada.
//   modelo:   se le puede mandar al modelo y el agente lo puede decir.
//   codigo:   lo usa el código (y puede insertarlo en una respuesta). Nunca va al modelo.
//   personas: solo lo leen personas. Nunca va al modelo ni a una respuesta.
// Un campo sin destino declarado no compila; una prueba comprueba que no sobra ni falta ninguno.
// ---------------------------------------------------------------------------

export type FieldDestination = "modelo" | "codigo" | "personas";

export const FIELD_DESTINATIONS: { [S in SectionName]: { [F in keyof Row<S>]-?: FieldDestination } } = {
  // La dirección de un local es pública, pero tiene forma de dato personal: la inserta el código.
  sucursales: { branchId: "codigo", atiendePublico: "codigo", direccion: "codigo", localidad: "codigo", referencia: "codigo", nombreCliente: "codigo", barriosCercanos: "codigo", latitud: "codigo", longitud: "codigo" },
  horarios: { branchId: "codigo", dia: "modelo", franjas: "modelo" },
  feriados: { fecha: "modelo", branchId: "codigo", franjas: "modelo" },
  // La obra social del cliente no va al modelo: la respuesta sobre obras sociales la arma el código.
  obrasSociales: { id: "codigo", nombre: "codigo", tipo: "codigo", estado: "codigo", nota: "personas", pideToken: "codigo" },
  obrasSocialesAlias: { obraSocialId: "codigo", alias: "codigo" },
  obrasSocialesSiaf: { branchId: "codigo", codigoSiaf: "codigo", nombreSiaf: "codigo", obraSocialId: "codigo", seTrabaja: "codigo" },
  obrasSocialesManual: { branchId: "codigo", obraSocialId: "codigo", seTrabaja: "codigo" },
  // Límites e importes de envío son de uso interno. El único texto que existe es el de la
  // información general: las demás reglas no lo admiten (ver el esquema de la fila).
  envios: { regla: "codigo", valor: "codigo", texto: "modelo" },
  retiro: { branchId: "codigo", texto: "modelo" },
  servicios: { branchId: "codigo", servicio: "modelo", disponible: "modelo", diasHorarios: "modelo", condiciones: "modelo", sucursalAlternativa: "codigo" },
  // La dirección del sitio es un link, y el WhatsApp y el correo de atención tienen forma de dato
  // personal aunque sean del negocio: los inserta el código. Su horario va con ellos.
  tiendaOnline: { tema: "modelo", texto: "modelo", url: "codigo", whatsapp: "codigo", correo: "codigo", atencion: "codigo" },
  mediosDePago: { medio: "modelo", valeEn: "modelo", condiciones: "modelo" },
  // El modelo ve la oferta para elegir cuál ofrecer, por identificador. El texto lo arma el código.
  promociones: {
    id: "modelo", ean: "codigo", producto: "modelo", oferta: "modelo", canal: "modelo", desde: "codigo", hasta: "codigo",
    condiciones: "modelo", equivaleA: "codigo",
  },
  promocionesPorSucursal: { branchId: "codigo", tienePromociones: "codigo", texto: "modelo" },
  // El horario del Call Center y el de pedidos los dice el código, con su texto fijo.
  atencionCallCenter: { dia: "codigo", franjas: "codigo" },
  horarioPedidos: { branchId: "codigo", franjas: "codigo" },
  zonasEnvio: { zona: "codigo", branchId: "codigo", localidades: "codigo", limiteKm: "codigo", importeHasta: "codigo", importeMas: "codigo" },
  // Lo dice el código, con su texto fijo.
  enviosDiasEspeciales: { fecha: "codigo", hasta: "codigo", sinEnvios: "codigo" },
  // El texto de un beneficio lo arma el código con estas celdas: nada va al modelo.
  beneficios: {
    beneficio: "codigo", alias: "codigo", obraSocialId: "codigo", dias: "codigo", rubro: "codigo", noIncluye: "codigo", porcentaje: "codigo", importe: "codigo", minimo: "codigo", unoPorCompra: "codigo",
    valeEn: "codigo", seSumaA: "codigo", noSeSumaA: "codigo", sucursales: "codigo", desde: "codigo", hasta: "codigo",
  },
  // La pregunta de aclaración la arma el código con estas celdas: nada de esto va al modelo.
  aclaracionesProductos: { producto: "codigo", pregunta: "codigo", opciones: "codigo", pregunta2: "codigo", opciones2: "codigo" },
};

export function fieldsWithDestination(section: SectionName, destination: FieldDestination): string[] {
  return Object.entries(FIELD_DESTINATIONS[section]).filter(([, d]) => d === destination).map(([f]) => f);
}

// ---------------------------------------------------------------------------
// Validación del contenido
// ---------------------------------------------------------------------------

const contentShape = z
  .object(Object.fromEntries(SECTION_NAMES.map((s) => {
    const rows = z.array(rowSchemas[s]).max(MAX_ROWS[s]);
    return [s, isLater(s) ? rows.default([]) : rows];
  })) as unknown as {
    [S in SectionName]: z.ZodArray<(typeof rowSchemas)[S]>;
  })
  .strict();

export type ParseContentResult = { ok: true; content: KnowledgeContent } | { ok: false; errors: string[] };

/**
 * Cómo nombra el agente cada sucursal activa: el "nombre para el cliente" de la hoja Direcciones
 * y, si no está cargado, el nombre de la plataforma. No agrega ninguna: la lista es la de quien llama.
 */
export function customerBranchNames(content: KnowledgeContent, names: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(names).map(([id, name]) => [id, content.sucursales.find((s) => s.branchId === id)?.nombreCliente ?? name]));
}

/** Un pedido de sucursal y obra social: de dónde sale y qué dice. */
interface PairSource { path: string; branchId: string; obraSocialId: string; seTrabaja: boolean }

function crossChecks(c: KnowledgeContent, checkPrograms: boolean): string[] {
  const errors: string[] = [];

  // Claves únicas dentro de cada sección.
  for (const section of SECTION_NAMES) {
    const seen = new Set<string>();
    (c[section] as Array<Row<SectionName>>).forEach((row, i) => {
      const key = entryKey(section, row as never);
      if (seen.has(key)) errors.push(`${section}.${i}: clave repetida en la sección`);
      seen.add(key);
    });
  }

  // Sucursales: toda sucursal nombrada tiene que estar en la sección de sucursales.
  const branches = new Set(c.sucursales.map((s) => s.branchId));
  const branchRefs: Array<[SectionName, Array<{ branchId: string }>]> = [
    ["horarios", c.horarios], ["feriados", c.feriados], ["obrasSocialesSiaf", c.obrasSocialesSiaf],
    ["obrasSocialesManual", c.obrasSocialesManual], ["servicios", c.servicios],
    ["promocionesPorSucursal", c.promocionesPorSucursal], ["retiro", c.retiro.filter((r) => r.branchId !== "todas")],
    ["horarioPedidos", c.horarioPedidos],
  ];
  for (const [section, rows] of branchRefs) {
    const all = c[section] as Array<{ branchId: string }>;
    for (const row of rows) if (!branches.has(row.branchId)) errors.push(`${section}.${all.indexOf(row)}.branchId: la sucursal no está en la sección de sucursales`);
  }

  // El nombre para el cliente va en las respuestas: un nombre y nada más, y no el mismo en dos sucursales.
  const customerNames = new Set<string>();
  c.sucursales.forEach((row, i) => {
    if (row.nombreCliente === undefined) return;
    const path = `sucursales.${i}.nombreCliente`;
    const key = normalizeName(row.nombreCliente);
    if (!isPlainName(row.nombreCliente)) errors.push(`${path}: tiene que ser el nombre de la sucursal, sin otros signos ni una frase`);
    else if (customerNames.has(key)) errors.push(`${path}: otra sucursal tiene el mismo nombre`);
    customerNames.add(key);
  });

  // Servicios: la sucursal alternativa va solo en una fila con disponible = no, y tiene que ser
  // otra sucursal que atienda público y tenga ese mismo servicio disponible.
  c.servicios.forEach((row, i) => {
    if (row.sucursalAlternativa === undefined) return;
    const path = `servicios.${i}.sucursalAlternativa`;
    if (row.disponible) { errors.push(`${path}: va solo si el servicio no está disponible en esa sucursal`); return; }
    const other = c.sucursales.find((s) => s.branchId === row.sucursalAlternativa);
    // El mismo servicio como lo agrupa el agente al responder: "Vacunas." y "Aplicación de vacunas" son uno.
    const same = (a: string, b: string) => { const kind = serviceKindOf(a); return kind !== null ? kind === serviceKindOf(b) : normalizeName(a) === normalizeName(b); };
    const offers = c.servicios.some((r) => r.branchId === row.sucursalAlternativa && r.disponible && same(r.servicio, row.servicio));
    if (row.sucursalAlternativa === row.branchId || !other || !other.atiendePublico || !offers) errors.push(`${path}: tiene que ser una sucursal que tenga ese servicio disponible`);
  });

  // Obras sociales: los identificadores nombrados existen.
  const osIds = new Set(c.obrasSociales.map((o) => o.id));
  const osRefs: Array<[SectionName, Array<{ obraSocialId: string }>]> = [
    ["obrasSocialesAlias", c.obrasSocialesAlias], ["obrasSocialesSiaf", c.obrasSocialesSiaf], ["obrasSocialesManual", c.obrasSocialesManual],
  ];
  for (const [section, rows] of osRefs) {
    rows.forEach((row, i) => { if (!osIds.has(row.obraSocialId)) errors.push(`${section}.${i}.obraSocialId: la obra social no está en la sección de obras sociales`); });
  }

  // Un mismo nombre normalizado no puede llevar a dos obras sociales distintas.
  const owner = new Map<string, string>();
  const claim = (path: string, name: string, osId: string) => {
    const n = normalizeName(name);
    if (!n) { errors.push(`${path}: el nombre queda vacío al normalizarlo`); return; }
    const prev = owner.get(n);
    if (prev !== undefined && prev !== osId) errors.push(`${path}: el mismo nombre ya apunta a otra obra social`);
    else owner.set(n, osId);
  };
  c.obrasSociales.forEach((o, i) => claim(`obrasSociales.${i}.nombre`, o.nombre, o.id));
  c.obrasSocialesAlias.forEach((a, i) => claim(`obrasSocialesAlias.${i}.alias`, a.alias, a.obraSocialId));
  c.obrasSocialesSiaf.forEach((s, i) => claim(`obrasSocialesSiaf.${i}.nombreSiaf`, s.nombreSiaf, s.obraSocialId));
  // Un programa de laboratorio se reconoce por su nombre sin lo que va entre paréntesis, con
  // "bono" o "programa" en singular o plural (`programNames`). Ninguno de esos textos puede ser
  // también el nombre o un alias de una obra social, ni de otro programa: el agente confirmaría
  // una cosa cuando el cliente nombró la otra. Es un error: la planilla no se guarda (12/12).
  const programIds = new Set(c.obrasSociales.filter((o) => insurerKind(o) === "programa").map((o) => o.id));
  const claimProgram = (path: string, name: string, osId: string) => {
    if (!checkPrograms || !programIds.has(osId)) return;
    // Además de las formas con "bono" o "programa", el nombre limpio solo: "Tal (Laboratorio)" y una obra social "Tal" se confunden igual.
    for (const text of [...programNames(name), programBaseName(name)]) {
      const n = normalizeName(text);
      const prev = owner.get(n);
      if (n && prev !== undefined && prev !== osId) { errors.push(`${path}: sin lo que va entre paréntesis, el nombre del programa ya apunta a otra obra social o a otro programa`); return; }
      if (n) owner.set(n, osId);
    }
  };
  c.obrasSociales.forEach((o, i) => {
    if (checkPrograms && programIds.has(o.id) && programNames(o.nombre).length === 0) errors.push(`obrasSociales.${i}.nombre: sin lo que va entre paréntesis, el nombre del programa queda vacío`);
    claimProgram(`obrasSociales.${i}.nombre`, o.nombre, o.id);
  });
  c.obrasSocialesAlias.forEach((a, i) => claimProgram(`obrasSocialesAlias.${i}.alias`, a.alias, a.obraSocialId));
  c.obrasSocialesSiaf.forEach((s, i) => claimProgram(`obrasSocialesSiaf.${i}.nombreSiaf`, s.nombreSiaf, s.obraSocialId));

  // Sucursal y obra social: las filas de SIAF y las manuales tienen que coincidir en "se trabaja".
  const pairs = new Map<string, boolean>();
  const sources: PairSource[] = [
    ...c.obrasSocialesSiaf.map((r, i) => ({ path: `obrasSocialesSiaf.${i}`, ...r })),
    ...c.obrasSocialesManual.map((r, i) => ({ path: `obrasSocialesManual.${i}`, ...r })),
  ];
  for (const s of sources) {
    const k = `${s.branchId}/${s.obraSocialId}`;
    const prev = pairs.get(k);
    if (prev !== undefined && prev !== s.seTrabaja) errors.push(`${s.path}.seTrabaja: otra fila de la misma sucursal y obra social dice lo contrario en "se trabaja"`);
    else pairs.set(k, s.seTrabaja);
  }

  // Promociones.
  c.promociones.forEach((p, i) => { if (p.desde > p.hasta) errors.push(`promociones.${i}.desde: "desde" es posterior a "hasta"`); });
  const promoBranches = new Set(c.promocionesPorSucursal.map((p) => p.branchId));
  c.sucursales.forEach((s, i) => {
    if (s.atiendePublico && !promoBranches.has(s.branchId)) errors.push(`sucursales.${i}: atiende público y falta su fila en promocionesPorSucursal`);
  });
  // Zonas de envío: un nombre por zona, una localidad en una sola zona, y la sucursal de salida
  // atiende público y tiene coordenadas (sin ellas no se puede medir la distancia).
  const zoneNames = new Set<string>();
  const zoneLocalities = new Set<string>();
  c.zonasEnvio.forEach((z, i) => {
    const name = normalizeName(z.zona);
    if (zoneNames.has(name)) errors.push(`zonasEnvio.${i}.zona: la zona está repetida`);
    zoneNames.add(name);
    const origin = c.sucursales.find((s) => s.branchId === z.branchId);
    if (!origin || !origin.atiendePublico) errors.push(`zonasEnvio.${i}.branchId: la sucursal de salida tiene que ser una sucursal que atienda público`);
    else if (origin.latitud === undefined || origin.longitud === undefined) errors.push(`zonasEnvio.${i}.branchId: la sucursal de salida no tiene latitud y longitud en Direcciones`);
    // La misma regla con la que después se busca la zona: "CABA" y "Capital Federal" son una, y "Buenos Aires" sola no sirve.
    if (z.localidades.some((name) => localityKey(name) === "")) errors.push(`zonasEnvio.${i}.localidades: una localidad no sirve para reconocer la zona ("Buenos Aires" sola es también la provincia)`);
    const mine = new Set(z.localidades.map(localityKey).filter((key) => key !== ""));
    if ([...mine].some((key) => zoneLocalities.has(key))) errors.push(`zonasEnvio.${i}.localidades: una localidad ya está en otra zona`);
    for (const key of mine) zoneLocalities.add(key);
  });
  // Envíos en días especiales: una fila por fecha.
  const specialDates = new Set<string>();
  c.enviosDiasEspeciales.forEach((e, i) => {
    if (specialDates.has(e.fecha)) errors.push(`enviosDiasEspeciales.${i}.fecha: la fecha está repetida`);
    specialDates.add(e.fecha);
  });
  // Descuentos y beneficios.
  const insurerOf = new Map<string, string>();
  for (const o of c.obrasSociales) insurerOf.set(normalizeName(o.nombre), o.id);
  for (const a of c.obrasSocialesAlias) insurerOf.set(normalizeName(a.alias), a.obraSocialId);
  const benefitOf = new Map<string, string>();
  const firstRow = new Map<string, KnowledgeContent["beneficios"][number]>();
  const same = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((x) => b.includes(x));
  c.beneficios.forEach((b, i) => {
    const key = normalizeName(b.beneficio);
    if (b.obraSocialId !== null && !c.obrasSociales.some((o) => o.id === b.obraSocialId)) errors.push(`beneficios.${i}.obraSocialId: la obra social no está en la sección de obras sociales`);
    for (const branchId of b.sucursales) {
      const branch = c.sucursales.find((s) => s.branchId === branchId);
      if (!branch || !branch.atiendePublico) { errors.push(`beneficios.${i}.sucursales: una sucursal no está cargada o no atiende público`); break; }
    }
    // Un nombre que es el de una obra social se leería como esa obra social: va con su identificador, o con otro nombre.
    [b.beneficio, ...b.alias].forEach((name, n) => {
      const field = n === 0 ? "beneficio" : "alias";
      const insurer = insurerOf.get(normalizeName(name));
      if (insurer !== undefined && insurer !== b.obraSocialId) errors.push(`beneficios.${i}.${field}: ese nombre es el de una obra social cargada: escribí su identificador en "obra social"`);
      const other = benefitOf.get(normalizeName(name));
      if (other !== undefined && other !== key) errors.push(`beneficios.${i}.${field}: ese nombre ya es de otro beneficio`);
      benefitOf.set(normalizeName(name), key);
    });
    // Las filas de un mismo beneficio dicen lo mismo de los días, de dónde vale y de con qué se suma.
    const first = firstRow.get(key);
    if (first === undefined) { firstRow.set(key, b); return; }
    const differs = b.obraSocialId !== first.obraSocialId ? "obraSocialId" : !same(b.dias, first.dias) ? "dias" : !same(b.valeEn, first.valeEn) ? "valeEn" : !same(b.seSumaA, first.seSumaA) ? "seSumaA"
      : !same(b.noSeSumaA, first.noSeSumaA) ? "noSeSumaA" : b.desde !== first.desde ? "desde" : b.hasta !== first.hasta ? "hasta" : null;
    if (differs !== null) errors.push(`beneficios.${i}.${differs}: las filas de un mismo beneficio tienen que decir lo mismo en esta columna`);
    // El mismo rubro en dos filas: cada una con sus sucursales, sin repetir ninguna.
    const twins = c.beneficios.slice(0, i).filter((x) => normalizeName(x.beneficio) === key && x.rubro === b.rubro);
    if (twins.some((twin) => b.sucursales.length === 0 || twin.sucursales.length === 0 || b.sucursales.some((id) => twin.sucursales.includes(id)))) {
      errors.push(`beneficios.${i}.sucursales: el mismo beneficio y rubro en dos filas va con sucursales distintas en cada una`);
    }
  });
  // El punto de salida de los envíos es una sucursal cargada.
  c.envios.forEach((e, i) => {
    if (e.regla === "punto_de_salida" && e.valor !== null && !branches.has(e.valor)) errors.push(`envios.${i}.valor: la sucursal no está en la sección de sucursales`);
    if (e.regla === "sucursales_de_despacho" && e.valor !== null) {
      for (const branchId of splitIds(e.valor)) {
        const branch = c.sucursales.find((s) => s.branchId === branchId);
        if (!branch) errors.push(`envios.${i}.valor: una sucursal de despacho no está en la sección de sucursales`);
        else if (!branch.atiendePublico) errors.push(`envios.${i}.valor: una sucursal de despacho no atiende público`);
      }
    }
  });
  c.promocionesPorSucursal.forEach((p, i) => {
    if (!p.tienePromociones && p.texto === null) errors.push(`promocionesPorSucursal.${i}.texto: una sucursal sin promociones necesita el texto que lo explica`);
  });

  return errors;
}

/** Mensaje de un error de zod sin el valor: el lugar y el tipo de problema. */
function zodErrors(error: z.ZodError): string[] {
  return error.issues.map((i) => {
    // Los campos de más se cuentan, no se nombran: el nombre lo escribió quien cargó.
    const what = i.code === "unrecognized_keys" ? "hay campos que no se conocen" : `valor inválido (${i.code})`;
    return `${i.path.join(".") || "(raíz)"}: ${what}`;
  });
}

/**
 * Valida un contenido. `stored`: es una versión que ya está guardada. Las reglas de los
 * programas de laboratorio (12/12) son de la importación: se aplican a lo que se va a guardar.
 * Una versión anterior que no las cumpla se tiene que poder leer igual, porque el agente la
 * está usando y porque hace falta para comparar y cargar la planilla que la corrige.
 */
export function parseKnowledgeContent(raw: unknown, options: { stored?: boolean } = {}): ParseContentResult {
  const r = contentShape.safeParse(raw);
  if (!r.success) return { ok: false, errors: zodErrors(r.error) };
  const content = r.data as KnowledgeContent;
  const errors = crossChecks(content, options.stored !== true);
  return errors.length > 0 ? { ok: false, errors } : { ok: true, content };
}

// ---------------------------------------------------------------------------
// Documento guardado, huella y diferencias
// ---------------------------------------------------------------------------

export interface KnowledgeEntry<S extends SectionName = SectionName> {
  key: string;
  /** Versión en que esta entrada cambió por última vez. */
  since: number;
  value: Row<S>;
}

export interface KnowledgeDocument {
  schemaVersion: number;
  sections: { [S in SectionName]: Array<KnowledgeEntry<S>> };
}

/** JSON con las claves de cada objeto en orden: dos contenidos iguales dan el mismo texto. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sortedEntries<S extends SectionName>(section: S, rows: Array<Row<S>>): Array<{ key: string; value: Row<S> }> {
  return rows.map((value) => ({ key: entryKey(section, value), value })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** Huella del contenido. No depende del orden de las filas ni de los campos, ni de `since`. */
export function contentHash(content: KnowledgeContent): string {
  // Una sección agregada después, si está vacía, no entra: la huella es la de antes de que existiera.
  const sections = SECTION_NAMES.filter((s) => !isLater(s) || content[s].length > 0).map((s) => [s, sortedEntries(s, content[s] as never)]);
  return createHash("sha256").update(canonical({ schemaVersion: KNOWLEDGE_SCHEMA_VERSION, sections })).digest("hex");
}

/**
 * Arma el documento de la versión `number`. Una entrada igual a la de la versión base
 * conserva su `since`; una nueva o cambiada toma `number`.
 */
export function buildDocument(content: KnowledgeContent, base: KnowledgeDocument | null, number: number): KnowledgeDocument {
  const sections = {} as KnowledgeDocument["sections"];
  for (const s of SECTION_NAMES) {
    const previous = new Map((base?.sections[s] ?? []).map((e) => [e.key, e]));
    (sections[s] as KnowledgeEntry[]) = sortedEntries(s, content[s] as never).map(({ key, value }) => {
      const before = previous.get(key);
      const unchanged = before !== undefined && canonical(before.value) === canonical(value);
      return { key, since: unchanged ? before.since : number, value };
    });
  }
  return { schemaVersion: KNOWLEDGE_SCHEMA_VERSION, sections };
}

export function contentOf(doc: KnowledgeDocument): KnowledgeContent {
  const content = {} as KnowledgeContent;
  for (const s of SECTION_NAMES) (content[s] as unknown[]) = doc.sections[s].map((e) => e.value);
  return content;
}

export type ParseDocumentResult = { ok: true; document: KnowledgeDocument } | { ok: false; errors: string[] };

const entryShape = z.object({ key: z.string().min(1).max(MAX_KEY_LENGTH), since: z.number().int().min(1), value: z.unknown() }).strict();
const documentShape = z
  .object({
    schemaVersion: z.literal(KNOWLEDGE_SCHEMA_VERSION),
    sections: z.object(Object.fromEntries(SECTION_NAMES.map((s) => [s, isLater(s) ? z.array(entryShape).default([]) : z.array(entryShape)])) as unknown as Record<SectionName, z.ZodArray<typeof entryShape>>).strict(),
  })
  .strict();

/**
 * Lee un documento guardado. Valida el contenido completo y que cada clave sea la de su fila.
 * Con `number`, además comprueba que ninguna entrada diga haberse cargado en una versión posterior.
 */
export function parseKnowledgeDocument(raw: unknown, number?: number): ParseDocumentResult {
  const shape = documentShape.safeParse(raw);
  if (!shape.success) return { ok: false, errors: zodErrors(shape.error) };
  const rawContent = Object.fromEntries(SECTION_NAMES.map((s) => [s, shape.data.sections[s].map((e) => e.value)]));
  const parsed = parseKnowledgeContent(rawContent, { stored: true });
  if (!parsed.ok) return parsed;
  const sections = {} as KnowledgeDocument["sections"];
  const errors: string[] = [];
  for (const s of SECTION_NAMES) {
    (sections[s] as KnowledgeEntry[]) = shape.data.sections[s].map((e, i) => {
      const value = (parsed.content[s] as Array<Row<SectionName>>)[i];
      if (entryKey(s, value as never) !== e.key) errors.push(`${s}.${i}: la clave guardada no corresponde a la fila`);
      if (number !== undefined && e.since > number) errors.push(`${s}.${i}: la versión de carga es posterior a la del documento`);
      return { key: e.key, since: e.since, value };
    });
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, document: { schemaVersion: KNOWLEDGE_SCHEMA_VERSION, sections } };
}

export interface SectionDiff { added: string[]; changed: string[]; removed: string[] }
export type ContentDiff = { [S in SectionName]: SectionDiff };

/** Qué entradas se agregan, cambian o se quitan respecto de la versión base. Solo claves. */
export function diffContent(base: KnowledgeDocument | null, content: KnowledgeContent): ContentDiff {
  const diff = {} as ContentDiff;
  for (const s of SECTION_NAMES) {
    const before = new Map((base?.sections[s] ?? []).map((e) => [e.key, canonical(e.value)]));
    const after = sortedEntries(s, content[s] as never);
    const afterKeys = new Set(after.map((e) => e.key));
    diff[s] = {
      added: after.filter((e) => !before.has(e.key)).map((e) => e.key),
      changed: after.filter((e) => before.has(e.key) && before.get(e.key) !== canonical(e.value)).map((e) => e.key),
      removed: [...before.keys()].filter((k) => !afterKeys.has(k)).sort(),
    };
  }
  return diff;
}

// ---------------------------------------------------------------------------
// Lecturas derivadas
// ---------------------------------------------------------------------------

/** Día calendario de Argentina (UTC−3, sin horario de verano) de un instante. */
export function arDayISO(at: Date): string {
  return new Date(at.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * Promociones vigentes en ese instante. Nada se borra ni se modifica al vencer: se decide
 * al leer. `hasta` es inclusive: vale hasta las 23:59 de ese día, hora de Argentina.
 */
export function activePromotions(content: KnowledgeContent, at: Date): KnowledgeContent["promociones"] {
  const today = arDayISO(at);
  return content.promociones.filter((p) => p.desde <= today && today <= p.hasta).sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Con qué empieza el identificador de un programa de laboratorio cuando la fila no trae la columna "tipo". */
export const PROGRAM_ID_PREFIX = "prog-";

/**
 * Si la fila es una obra social o un programa de descuento de un laboratorio. Manda la columna
 * "tipo"; sin ella (una planilla anterior a la columna), lo dice el prefijo del identificador.
 */
export function insurerKind(row: Pick<KnowledgeContent["obrasSociales"][number], "id" | "tipo">): "obra_social" | "programa" {
  return row.tipo ?? (row.id.toLowerCase().startsWith(PROGRAM_ID_PREFIX) ? "programa" : "obra_social");
}

/** Las sucursales de las que salen los envíos. Vacío si no está cargado. */
export function dispatchBranchIds(content: KnowledgeContent): string[] {
  const row = content.envios.find((e) => e.regla === "sucursales_de_despacho");
  return row && row.valor !== null ? splitIds(row.valor) : [];
}

export type DayRanges = Array<{ from: string; to: string }>;

/** La semana de una sucursal: por día, sus franjas, o `null` si ese día no tiene dato. */
export function weekHoursOf(content: KnowledgeContent, branchId: string): Record<1 | 2 | 3 | 4 | 5 | 6 | 7, DayRanges | null> {
  const week = { 1: null, 2: null, 3: null, 4: null, 5: null, 6: null, 7: null } as Record<number, DayRanges | null>;
  for (const h of content.horarios) if (h.branchId === branchId) week[h.dia] = h.franjas;
  return week;
}

export interface BranchCoverage {
  branchId: string;
  direccion: boolean;
  horarios: "completo" | "incompleto" | "falta";
  obrasSociales: boolean;
  promociones: "si" | "no" | "sin_definir";
  servicios: boolean;
}

/** Qué dato hay cargado para cada sucursal que atiende público. */
export function branchCoverage(content: KnowledgeContent): BranchCoverage[] {
  return content.sucursales
    .filter((s) => s.atiendePublico)
    .map((s) => {
      const days = new Set(content.horarios.filter((h) => h.branchId === s.branchId).map((h) => h.dia)).size;
      const promo = content.promocionesPorSucursal.find((p) => p.branchId === s.branchId);
      const hasPair = [...content.obrasSocialesSiaf, ...content.obrasSocialesManual].some((p) => p.branchId === s.branchId);
      return {
        branchId: s.branchId,
        direccion: s.direccion !== null,
        horarios: days === 0 ? "falta" as const : days === 7 ? "completo" as const : "incompleto" as const,
        obrasSociales: hasPair,
        promociones: !promo ? "sin_definir" as const : promo.tienePromociones ? "si" as const : "no" as const,
        servicios: content.servicios.some((x) => x.branchId === s.branchId),
      };
    })
    .sort((a, b) => (a.branchId < b.branchId ? -1 : 1));
}
