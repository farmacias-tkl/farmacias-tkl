/**
 * Planilla del conocimiento del agente: la planilla modelo y el importador.
 *
 * Una hoja por sección del documento. La primera fila de cada hoja son los encabezados. Las
 * sucursales se identifican por su id, no por el nombre: el nombre va al lado solo para leer,
 * y si no coincide con el id es un error.
 *
 * El importador lee, valida y arma el contenido. No guarda nada y no consulta la base: las
 * sucursales y la fecha de hoy llegan como parámetros.
 *
 * Los errores dicen hoja, fila, columna y motivo. NUNCA repiten el valor de la celda.
 */
import * as XLSX from "xlsx";
import { AR_HOLIDAYS_2026 } from "../../holidays/ar-2026";
import { AR_HOLIDAYS_2027 } from "../../holidays/ar-2027";
import type { SiafProposal, SiafProposalRow } from "./obras-sociales-proposal";
import { piiKind, piiMessage } from "./pii";
import {
  CALL_CENTER_HOLIDAY, SECTION_NAMES, isBusinessEmail, isValidDayISO, isWhatsappNumber, normalizeName, parseKnowledgeContent, splitIds,
  type KnowledgeContent, type SectionName,
} from "./schema";
import { XLSX_LIMITS, openXlsxSafely, xlsxRejectionMessage } from "./xlsx-safe";

export interface TemplateBranch { id: string; name: string }

// ---------------------------------------------------------------------------
// Hojas y columnas
// ---------------------------------------------------------------------------

interface SheetDef {
  section: SectionName;
  name: string;
  columns: readonly string[];
  /** Columnas que la planilla modelo ya trae completas: una fila con solo esas no tiene datos. */
  prefilled: readonly string[];
  /** Columnas que la plataforma agrega para leer (la propuesta desde las ventas). No se importan ni son obligatorias. */
  info?: readonly string[];
  /** Columnas que pueden faltar: una planilla descargada antes de que existieran se sigue importando, con esas celdas vacías. */
  optional?: readonly string[];
  /** La hoja puede faltar: una planilla descargada antes de que existiera se sigue importando, con esa parte vacía. */
  optionalSheet?: boolean;
  /** Campo del documento → columna, para ubicar un error del documento en la planilla. */
  fields: Record<string, string>;
}

const BRANCH = ["sucursal id", "sucursal"] as const;
/** El horario de atención de un contacto: de qué día a qué día y entre qué horas. */
const ATTENTION = ["atiende desde", "atiende hasta", "abre", "cierra"] as const;

export const SHEETS: readonly SheetDef[] = [
  { section: "sucursales", name: "Direcciones", columns: [...BRANCH, "atiende público", "dirección", "localidad", "referencia", "nombre para el cliente", "barrios cercanos", "latitud", "longitud"], prefilled: BRANCH,
    optional: ["nombre para el cliente", "barrios cercanos", "latitud", "longitud"],
    fields: { branchId: "sucursal id", atiendePublico: "atiende público", direccion: "dirección", localidad: "localidad", referencia: "referencia", nombreCliente: "nombre para el cliente", barriosCercanos: "barrios cercanos", latitud: "latitud", longitud: "longitud" } },
  { section: "horarios", name: "Horarios", columns: [...BRANCH, "día", "abre 1", "cierra 1", "abre 2", "cierra 2", "cerrado", "abierto 24 h"], prefilled: [...BRANCH, "día"],
    fields: { branchId: "sucursal id", dia: "día", franjas: "abre 1" } },
  { section: "feriados", name: "Feriados", columns: ["fecha", "feriado", ...BRANCH, "abre", "cierra", "cerrado"], prefilled: ["fecha", "feriado", ...BRANCH],
    fields: { fecha: "fecha", branchId: "sucursal id", franjas: "abre" } },
  { section: "obrasSociales", name: "Obras sociales", columns: ["identificador", "nombre", "tipo", "estado", "nota para el operador", "pide token"], prefilled: [], optional: ["tipo", "pide token"],
    fields: { id: "identificador", nombre: "nombre", tipo: "tipo", estado: "estado", nota: "nota para el operador", pideToken: "pide token" } },
  { section: "obrasSocialesAlias", name: "Alias de obras sociales", columns: ["obra social", "alias"], prefilled: [],
    fields: { obraSocialId: "obra social", alias: "alias" } },
  { section: "obrasSocialesSiaf", name: "Obras sociales en SIAF", columns: [...BRANCH, "código siaf", "nombre en siaf", "obra social", "se trabaja"],
    // "se trabaja" llega propuesto desde las ventas: una fila cuenta como completada recién cuando tiene su obra social.
    prefilled: [...BRANCH, "código siaf", "nombre en siaf", "se trabaja"], info: ["tickets", "días con venta", "último día", "aviso"],
    fields: { branchId: "sucursal id", codigoSiaf: "código siaf", nombreSiaf: "nombre en siaf", obraSocialId: "obra social", seTrabaja: "se trabaja" } },
  { section: "obrasSocialesManual", name: "Obras sociales por sucursal", columns: [...BRANCH, "obra social", "se trabaja"], prefilled: [],
    fields: { branchId: "sucursal id", obraSocialId: "obra social", seTrabaja: "se trabaja" } },
  { section: "envios", name: "Envíos", columns: ["regla", "valor", "texto"], prefilled: ["regla"],
    fields: { regla: "regla", valor: "valor", texto: "texto" } },
  { section: "retiro", name: "Retiro", columns: [...BRANCH, "texto"], prefilled: BRANCH,
    fields: { branchId: "sucursal id", texto: "texto" } },
  { section: "servicios", name: "Servicios", columns: [...BRANCH, "servicio", "disponible", "días y horarios", "condiciones", "sucursal alternativa"], prefilled: [], optional: ["sucursal alternativa"],
    fields: { branchId: "sucursal id", servicio: "servicio", disponible: "disponible", diasHorarios: "días y horarios", condiciones: "condiciones", sucursalAlternativa: "sucursal alternativa" } },
  { section: "tiendaOnline", name: "Tienda online", columns: ["tema", "texto", "dirección web", "whatsapp", "correo", ...ATTENTION], prefilled: ["tema"], optional: ["whatsapp", "correo", ...ATTENTION],
    fields: { tema: "tema", texto: "texto", url: "dirección web", whatsapp: "whatsapp", correo: "correo", atencion: "atiende desde" } },
  { section: "mediosDePago", name: "Medios de pago", columns: ["medio", "vale en", "condiciones"], prefilled: [],
    fields: { medio: "medio", valeEn: "vale en", condiciones: "condiciones" } },
  { section: "promociones", name: "Promociones", columns: ["identificador", "ean", "producto", "oferta", "canal", "desde", "hasta", "condiciones", "equivale a"], prefilled: [],
    fields: { id: "identificador", ean: "ean", producto: "producto", oferta: "oferta", canal: "canal", desde: "desde", hasta: "hasta", condiciones: "condiciones", equivaleA: "equivale a" } },
  { section: "promocionesPorSucursal", name: "Promociones por sucursal", columns: [...BRANCH, "tiene promociones", "texto"], prefilled: BRANCH,
    fields: { branchId: "sucursal id", tienePromociones: "tiene promociones", texto: "texto" } },
  // El horario del Call Center principal: una fila por día y una para los feriados.
  { section: "atencionCallCenter", name: "Atención del Call Center", columns: ["día", "abre 1", "cierra 1", "abre 2", "cierra 2", "cerrado"], prefilled: ["día"], optionalSheet: true,
    fields: { dia: "día", franjas: "abre 1" } },
  // Solo las sucursales donde los pedidos se toman en un horario distinto al del local.
  { section: "horarioPedidos", name: "Horario de pedidos por sucursal", columns: [...BRANCH, "abre", "cierra"], prefilled: [], optionalSheet: true,
    fields: { branchId: "sucursal id", franjas: "abre" } },
  // Qué preguntar cuando el cliente pide un producto sin decir la presentación o el tipo. Vacía: no se pregunta.
  { section: "aclaracionesProductos", name: "Aclaraciones de productos", columns: ["producto o familia", "qué preguntar", "opciones", "segunda pregunta", "opciones 2"], prefilled: [], optionalSheet: true,
    optional: ["segunda pregunta", "opciones 2"],
    fields: { producto: "producto o familia", pregunta: "qué preguntar", opciones: "opciones", pregunta2: "segunda pregunta", opciones2: "opciones 2" } },
  // De qué sucursal salen los envíos de cada zona, y sus tarifas por distancia. Vacía: no se calcula nada del envío.
  { section: "zonasEnvio", name: "Zonas de envío", columns: ["zona", "sucursal de salida", "localidades", "hasta km", "importe hasta", "importe más"], prefilled: [], optionalSheet: true,
    optional: ["hasta km", "importe hasta", "importe más"],
    fields: { zona: "zona", branchId: "sucursal de salida", localidades: "localidades", limiteKm: "hasta km", importeHasta: "importe hasta", importeMas: "importe más" } },
  { section: "enviosDiasEspeciales", name: "Envíos en días especiales", columns: ["fecha", "se entrega hasta", "sin envíos"], prefilled: [], optionalSheet: true,
    fields: { fecha: "fecha", hasta: "se entrega hasta", sinEnvios: "sin envíos" } },
  { section: "beneficios", name: "Descuentos y beneficios", prefilled: [], optionalSheet: true,
    columns: ["beneficio", "alias", "obra social", "días", "rubro", "no incluye", "descuento", "mínimo a cargo del cliente", "uno por compra", "dónde vale", "se suma a", "no se suma a", "sucursales", "desde", "hasta"],
    fields: { beneficio: "beneficio", alias: "alias", obraSocialId: "obra social", dias: "días", rubro: "rubro", noIncluye: "no incluye", porcentaje: "descuento", importe: "descuento", minimo: "mínimo a cargo del cliente", unoPorCompra: "uno por compra",
      valeEn: "dónde vale", seSumaA: "se suma a", noSeSumaA: "no se suma a", sucursales: "sucursales", desde: "desde", hasta: "hasta" } },
];

const README_SHEET = "Leeme";
/** El resto de la propuesta de obras sociales: se entrega para revisar y no se importa. */
export const SIAF_REST_SHEET = "Obras sociales en SIAF, resto";
const IGNORED_SHEETS = new Set([README_SHEET, SIAF_REST_SHEET].map(normalizeName));
const DAYS = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"] as const;
/** Cómo se escribe la fila de los feriados en la hoja del Call Center. */
const HOLIDAYS_ROW = "feriados";

const ENVIO_RULES: Array<[label: string, value: KnowledgeContent["envios"][number]["regla"]]> = [
  ["información general", "informacion_general"], ["punto de salida", "punto_de_salida"],
  ["tarifa 1 límite km", "tarifa1_limite_km"], ["tarifa 1 importe", "tarifa1_importe"],
  ["tarifa 2 límite km", "tarifa2_limite_km"], ["tarifa 2 importe", "tarifa2_importe"],
  ["margen de duda km", "margen_de_duda_km"], ["sucursales de despacho", "sucursales_de_despacho"],
];
const TIENDA_TEMAS: Array<[label: string, value: KnowledgeContent["tiendaOnline"][number]["tema"]]> = [
  ["dirección del sitio", "direccion_del_sitio"], ["qué se puede comprar", "que_se_puede_comprar"],
  ["cómo se retira", "como_se_retira"], ["cómo se paga", "como_se_paga"],
  ["whatsapp de atención", "whatsapp_de_atencion"], ["correo de atención", "correo_de_atencion"],
];
const OS_ESTADOS: Array<[string, KnowledgeContent["obrasSociales"][number]["estado"]]> = [
  ["se trabaja", "se_trabaja"], ["suspendida", "suspendida"], ["no se trabaja", "no_se_trabaja"],
];
const OS_TIPOS: Array<[string, NonNullable<KnowledgeContent["obrasSociales"][number]["tipo"]>]> = [
  ["obra social", "obra_social"], ["programa de laboratorio", "programa"], ["programa", "programa"],
];
const VALE_EN: Array<[string, KnowledgeContent["mediosDePago"][number]["valeEn"][number]]> = [
  ["sucursal", "sucursal"], ["envío", "envio"], ["tienda online", "tienda_online"],
];
const BENEFIT_RUBROS: Array<[string, KnowledgeContent["beneficios"][number]["rubro"]]> = [
  ["medicamentos", "medicamentos"], ["perfumería masiva", "perfumeria_masiva"], ["perfumería", "perfumeria"], ["dermocosmética", "dermocosmetica"], ["toda la compra", "toda_la_compra"],
];
const BENEFIT_VALE_EN: Array<[string, KnowledgeContent["beneficios"][number]["valeEn"][number]]> = [
  ["mostrador", "mostrador"], ["sucursal", "mostrador"], ["envío", "envio"], ["envíos", "envio"], ["tienda online", "tienda_online"],
];
const BENEFIT_SUMA: Array<[string, KnowledgeContent["beneficios"][number]["seSumaA"][number]]> = [
  ["obra social", "obra_social"], ["obras sociales", "obra_social"], ["efectivo", "efectivo"], ["descuento por efectivo", "efectivo"], ["promociones", "promociones"], ["promoción", "promociones"], ["promos", "promociones"],
];
const CANALES: Array<[string, KnowledgeContent["promociones"][number]["canal"]]> = [
  ["tiendas", "tiendas"], ["tiendas físicas", "tiendas"], ["online", "online"], ["tienda online", "online"],
  ["exclusivo tienda online", "online"], ["ambos", "ambos"],
];

function lookup<T>(table: Array<[string, T]>, text: string): T | undefined {
  const n = normalizeName(text);
  return table.find(([label]) => normalizeName(label) === n)?.[1];
}

/** Feriados nacionales que tiene cargados la plataforma, desde ese día en adelante. */
export function upcomingHolidays(fromDay: string): Array<{ date: string; name: string }> {
  return [...AR_HOLIDAYS_2026, ...AR_HOLIDAYS_2027]
    .filter((h) => h.date >= fromDay)
    .map((h) => ({ date: h.date, name: h.name }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

/**
 * Los días que vienen y están en la hoja Feriados sin ser feriado nacional (un 24/12 que cierra
 * antes, o una fecha mal escrita), con las sucursales que no tienen fila ese día. De un año sin
 * calendario no se sabe qué días son feriado: no se listan.
 */
export function specialDays(content: KnowledgeContent, branchIds: readonly string[], fromDay: string): Array<{ date: string; missing: string[] }> {
  const national = new Set([...AR_HOLIDAYS_2026, ...AR_HOLIDAYS_2027].map((h) => h.date));
  const years = new Set([...national].map((date) => date.slice(0, 4)));
  const dates = [...new Set(content.feriados.map((f) => f.fecha))].filter((date) => date >= fromDay && years.has(date.slice(0, 4)) && !national.has(date)).sort();
  return dates.map((date) => ({ date, missing: branchIds.filter((id) => !content.feriados.some((f) => f.fecha === date && f.branchId === id)) }));
}

// ---------------------------------------------------------------------------
// Planilla modelo
// ---------------------------------------------------------------------------

const README = [
  ["Planilla del conocimiento del agente"],
  [""],
  ["Cada hoja es un tema. La primera fila tiene los encabezados: no cambiarla ni mover columnas."],
  ["Las sucursales van por su id (columna \"sucursal id\"). El nombre al lado es solo para leer; no cambiar ninguno de los dos."],
  ["Sí o no: escribir \"sí\" o \"no\"."],
  ["Horas: 9:00, 13:30. Para medianoche como cierre, escribir 24:00 como texto."],
  ["Fechas: 31/12/2026."],
  ["Una fila que queda sin completar no se importa."],
  ["Feriados: también sirve para un día que no es feriado y tiene otro horario, como el 24/12 o el 31/12. Agregar una fila por sucursal con la fecha, el nombre (por ejemplo Nochebuena) y el horario de ese día. La sucursal que no tenga fila ese día usa su horario de siempre."],
  ["No cargar teléfonos, correos ni documentos en ninguna celda: la carga se frena."],
  ["La única excepción es el contacto de la tienda online, que es del negocio: en la hoja \"Tienda online\", el WhatsApp va en la columna \"whatsapp\" de su fila y el correo en la columna \"correo\" de la suya. En \"texto\" siguen sin poder ir."],
  ["Tienda online, \"whatsapp\": con + y código de país, por ejemplo +54 9 11 y el número. Escribirlo como texto."],
  ["Tienda online, horario de atención de un contacto: \"atiende desde\" y \"atiende hasta\" llevan un día (lunes, viernes) y \"abre\" y \"cierra\" una hora. Va completo o no va."],
  ["Promociones: si \"desde\" y \"hasta\" quedan vacíos, vale el mes en curso completo."],
  ["Promociones, \"equivale a\": productos de la misma fórmula, separados por punto y coma."],
  ["Medios de pago, \"vale en\": sucursal, envío, tienda online (separados por coma)."],
  ["Envíos, \"punto de salida\": en \"valor\" va el id de la sucursal."],
  ["Envíos, \"sucursales de despacho\": en \"valor\" van los ids de las sucursales de las que salen los envíos, separados por coma."],
  ["Obras sociales: en la hoja \"Obras sociales\" va una fila por obra social, con el identificador que elijas (por ejemplo os-alfa)."],
  ["Los bonos y programas de descuento de un laboratorio van en la misma hoja, con \"programa de laboratorio\" en la columna \"tipo\". En una obra social, \"tipo\" va en \"obra social\" o vacío. Si la planilla no tiene la columna, es un programa la fila cuyo identificador empieza con prog-."],
  ["Obras sociales, \"pide token\": sí si la obra social pide el token de la credencial para validar la orden. Vacía o \"no\": no lo pide."],
  ["Direcciones, \"nombre para el cliente\": cómo nombra el agente a la sucursal, con sus tildes y sin \"TKL\" (por ejemplo, San Agustín). Vacía: usa el nombre de la plataforma."],
  ["Direcciones, \"barrios cercanos\": los barrios desde los que conviene esa sucursal, separados por coma. El agente reconoce la zona por la localidad y por estos barrios. Un barrio puede ir en varias sucursales."],
  ["Direcciones, \"latitud\" y \"longitud\": dónde está la sucursal, en grados decimales (por ejemplo -34,6037 y -58,3816). Van las dos o ninguna. Con ellas el agente puede sugerir la sucursal más cercana."],
  ["Zonas de envío: una fila por zona. \"sucursal de salida\": el id o el nombre de la sucursal de la que salen los envíos de la zona. \"localidades\": las localidades o partidos que incluye, separados por coma (para la ciudad, CABA). Las tarifas son opcionales y van las tres: \"hasta km\", \"importe hasta\" e \"importe más\"."],
  ["Envíos en días especiales: una fila por fecha en la que los envíos no son los de siempre, como el 24/12 o el 31/12. \"se entrega hasta\": hasta qué hora se entregan los envíos ese día. Si ese día no hay envíos, \"sin envíos\" va en sí y la hora queda vacía. El agente lo dice cuando le preguntan por los envíos de ese día, ese mismo día, y en un pedido con envío."],
  ["Descuentos y beneficios: los descuentos que no son la promoción de un producto: el de una tarjeta o un club, el de una billetera, un cupón, el del pago en efectivo. Una fila por beneficio y rubro; si un beneficio tiene dos rubros (20% en medicamentos y 10% en perfumería masiva), van dos filas con el mismo nombre. La respuesta la escribe el agente con estas columnas, cuando el cliente nombra el beneficio."],
  ["Descuentos y beneficios, columnas: \"alias\": otras formas de nombrarlo, separadas por coma. \"obra social\": si el beneficio ya está cargado en la hoja Obras sociales, su identificador; si no, vacía. \"días\": lunes, viernes (separados por coma); vacía es todos los días. Un beneficio por día no aplica si ese día es feriado. \"rubro\": medicamentos, perfumería masiva, perfumería, dermocosmética o toda la compra. \"no incluye\": los rubros que quedan afuera. \"descuento\": un porcentaje (20%) o un importe ($2000); el porcentaje siempre es sobre el precio de venta al público. \"dónde vale\": mostrador, envío, tienda online. \"se suma a\" y \"no se suma a\": obra social, efectivo, promociones; de lo que no esté en ninguna de las dos, el agente no dice nada y lo pasa a una persona. \"sucursales\": vacía es todas; si no, los ids o los nombres separados por coma, o \"todas menos\" y las que no."],
  ["Descuentos y beneficios, el descuento por pago en efectivo: va con la palabra \"efectivo\" en el nombre (por ejemplo, pago en efectivo), una fila por cada porcentaje, con sus sucursales. Si el cliente no dijo la sucursal, el agente se la pregunta."],
  ["Servicios, \"condiciones\": si tiene texto, el agente lo agrega tal cual al final de cada respuesta sobre ese servicio."],
  ["Servicios, \"sucursal alternativa\": solo en una fila con \"disponible\" en no. Va el id o el nombre de la sucursal que se le recomienda al cliente; tiene que tener ese servicio disponible. Vacía: el agente nombra todas las que lo tienen."],
  ["Atención del Call Center: el horario del Call Center principal (el WhatsApp de la cadena), una fila por día y una para los feriados. Un día en que no atiende va con \"cerrado\" en sí. Un día sin completar queda sin dato."],
  ["Horario de pedidos por sucursal: solo las sucursales donde los pedidos se toman en un horario distinto al del local. Las demás no van."],
  ["Aclaraciones de productos: qué preguntarle al cliente cuando pide un producto sin decir la presentación o el tipo. \"producto o familia\": el nombre o las palabras que lo identifican (varias formas, separadas por coma). \"opciones\": separadas por punto y coma, dos o más. La segunda pregunta es opcional y va con sus opciones. Un producto que no está en la hoja no se pregunta. Las dos filas que trae son un ejemplo inventado: reemplazarlas o borrarlas."],
  ["Obras sociales en SIAF: sale de las ventas de los últimos 90 días, una fila por sucursal, código y nombre. Escribir en \"obra social\" el identificador que le corresponde."],
  ["Dos filas son la misma obra social solo si les escribís el mismo identificador. La plataforma no une nombres por su cuenta."],
  ["\"se trabaja\" viene en \"sí\" si hubo al menos un día con venta. Si viene vacío, decidirlo. Una fila sin obra social o sin \"se trabaja\" no se importa."],
  ["Las columnas tickets, días con venta, último día y aviso son para leer: no se importan."],
  [`La hoja "${SIAF_REST_SHEET}" trae las de menos ventas y no se importa. Para usar una fila, pasarla a "Obras sociales en SIAF".`],
  ["Esta hoja no se importa."],
];

export function buildTemplateWorkbook(input: { branches: TemplateBranch[]; today: string; siaf?: SiafProposal }): Buffer {
  const branches = [...input.branches].sort((a, b) => a.name.localeCompare(b.name, "es"));
  const b = (x: TemplateBranch) => [x.id, x.name];
  const nameOf = new Map(branches.map((x) => [x.id, x.name]));
  // El código va como texto: "001" no es 1.
  const siafRow = (r: SiafProposalRow) => [
    r.branchId, nameOf.get(r.branchId) ?? "", r.codigo || null, r.nombre || null, null, r.seTrabaja ? "sí" : null,
    r.tickets, r.diasConVenta, formatDay(r.ultimoDia), r.avisos.join("; ") || null,
  ];
  const siafDef = SHEETS.find((d) => d.section === "obrasSocialesSiaf")!;
  const siafHeader = [...siafDef.columns, ...(siafDef.info ?? [])];
  const widths = (columns: readonly string[]) => columns.map((c) => ({ wch: c === "sucursal id" ? 28 : c === "texto" || c === "condiciones" || c === "aviso" ? 60 : c === "nombre en siaf" ? 40 : 22 }));
  const rowsOf: Partial<Record<SectionName, unknown[][]>> = {
    sucursales: branches.map((x) => [...b(x), "", "", "", ""]),
    horarios: branches.flatMap((x) => DAYS.map((d) => [...b(x), d, "", "", "", "", "", ""])),
    feriados: upcomingHolidays(input.today).flatMap((h) => branches.map((x) => [formatDay(h.date), h.name, ...b(x), "", "", ""])),
    obrasSocialesSiaf: (input.siaf?.principales ?? []).map(siafRow),
    envios: ENVIO_RULES.map(([label]) => [label, "", ""]),
    retiro: [["todas", "Todas las sucursales", ""]],
    tiendaOnline: TIENDA_TEMAS.map(([label]) => [label, "", "", "", "", "", "", "", ""]),
    promocionesPorSucursal: branches.map((x) => [...b(x), "", ""]),
    atencionCallCenter: [...DAYS, HOLIDAYS_ROW].map((d) => [d, "", "", "", "", ""]),
    // Dos filas de ejemplo, inventadas: muestran cómo se carga.
    aclaracionesProductos: [
      ["Analgésico Inventado 400", "presentación", "x10; x20", "", ""],
      ["venda inventada, vendaje inventado", "tipo", "elástica; de gasa; autoadhesiva", "ancho", "5 cm; 7,5 cm; 10 cm"],
    ],
  };
  const wb = XLSX.utils.book_new();
  const unreadable = input.siaf?.filasIlegibles ?? 0;
  const readme = XLSX.utils.aoa_to_sheet(unreadable > 0
    ? [...README.slice(0, -1), [`Obras sociales en SIAF: ${unreadable} ${unreadable === 1 ? "fila de ventas no tenía" : "filas de ventas no tenían"} código o nombre y no ${unreadable === 1 ? "está" : "están"} en la propuesta.`], ...README.slice(-1)]
    : README);
  readme["!cols"] = [{ wch: 110 }];
  XLSX.utils.book_append_sheet(wb, readme, README_SHEET);
  for (const def of SHEETS) {
    const header = [...def.columns, ...(def.info ?? [])];
    const ws = XLSX.utils.aoa_to_sheet([header, ...(rowsOf[def.section] ?? [])]);
    ws["!cols"] = widths(header);
    XLSX.utils.book_append_sheet(wb, ws, def.name);
  }
  if (input.siaf) {
    const rest = XLSX.utils.aoa_to_sheet([siafHeader, ...input.siaf.resto.map(siafRow)]);
    rest["!cols"] = widths(siafHeader);
    XLSX.utils.book_append_sheet(wb, rest, SIAF_REST_SHEET);
  }
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

/** "2026-12-25" → "25/12/2026". */
function formatDay(dayISO: string): string {
  const [y, m, d] = dayISO.split("-");
  return `${d}/${m}/${y}`;
}

// ---------------------------------------------------------------------------
// Lectura del libro
// ---------------------------------------------------------------------------

export interface ImportIssue { sheet: string | null; row: number | null; column: string | null; message: string }

export function formatIssue(i: ImportIssue): string {
  const where = [i.sheet ? `Hoja "${i.sheet}"` : null, i.row ? `fila ${i.row}` : null, i.column ? `columna "${i.column}"` : null].filter(Boolean).join(", ");
  return where ? `${where}: ${i.message}` : i.message;
}

type Cell = string | number | boolean | null;
interface RawSheet {
  def: SheetDef;
  /** Posición de cada columna conocida. */
  col: Map<string, number>;
  rows: Cell[][];
  /** Para las celdas numéricas, el texto que muestra Excel. */
  shown: Array<Array<string | null>>;
}
/** Columnas que se leen de cada hoja. Ninguna hoja de la planilla llega a diez. */
const MAX_COLUMNS = 100;

type ReadResult =
  | { ok: true; sheets: Map<SectionName, RawSheet>; unknownSheets: number; unknownColumns: number; date1904: boolean }
  | { ok: false; issues: ImportIssue[] };

function readWorkbook(file: Uint8Array): ReadResult {
  const safe = openXlsxSafely(file);
  if (!safe.ok) return { ok: false, issues: [{ sheet: null, row: null, column: null, message: xlsxRejectionMessage(safe.code) }] };
  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(safe.bytes, { type: "buffer", dense: true, cellHTML: false });
  } catch {
    return { ok: false, issues: [{ sheet: null, row: null, column: null, message: xlsxRejectionMessage("not_xlsx") }] };
  }

  const issues: ImportIssue[] = [];
  const sheets = new Map<SectionName, RawSheet>();
  const byName = new Map(SHEETS.map((d) => [normalizeName(d.name), d]));
  let unknownSheets = 0, unknownColumns = 0;

  for (const sheetName of wb.SheetNames) {
    const key = normalizeName(sheetName);
    if (IGNORED_SHEETS.has(key)) continue;
    const def = byName.get(key);
    if (!def) { unknownSheets++; continue; }
    if (sheets.has(def.section)) { issues.push({ sheet: def.name, row: null, column: null, message: "la hoja está dos veces" }); continue; }
    // Se recorren las celdas que la librería leyó de verdad, no el rango que declara la hoja:
    // un rango más chico que los datos escondería filas, y uno enorme gastaría memoria.
    const data = ((wb.Sheets[sheetName] as { "!data"?: Array<Array<XLSX.CellObject | undefined> | undefined> })["!data"]) ?? [];
    if (data.length > XLSX_LIMITS.rowsPerSheet) return { ok: false, issues: [{ sheet: null, row: null, column: null, message: xlsxRejectionMessage("too_many_rows") }] };
    const rows: Cell[][] = [];
    const shown: Array<Array<string | null>> = [];
    const errorCells: Array<[row: number, col: number]> = [];
    for (let r = 0; r < data.length; r++) {
      const cells = data[r] ?? [];
      const width = Math.min(cells.length, MAX_COLUMNS);
      const raw: Cell[] = new Array(width).fill(null);
      const text: Array<string | null> = new Array(width).fill(null);
      for (let c = 0; c < width; c++) {
        const cell = cells[c];
        if (!cell) continue;
        const v = cell.v;
        // Un error de Excel, o una fórmula que no trae su resultado guardado: no es una celda vacía.
        if (cell.t === "e" || (cell.f !== undefined && (v === undefined || v === null || v === ""))) { errorCells.push([r, c]); continue; }
        if (typeof v === "string" && v.length > XLSX_LIMITS.cellChars) {
          return { ok: false, issues: [{ sheet: def.name, row: r + 1, column: null, message: `una celda supera los ${XLSX_LIMITS.cellChars} caracteres` }] };
        }
        raw[c] = typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : null;
        // Lo que Excel muestra en una celda numérica ("30%", "001"): es lo que vio quien cargó.
        text[c] = typeof v === "number" && typeof cell.w === "string" ? cell.w.trim() : null;
      }
      rows.push(raw);
      shown.push(text);
    }
    const header = (rows[0] ?? []).map((v) => (typeof v === "string" ? normalizeName(v) : ""));
    const col = new Map<string, number>();
    const known = new Set(def.columns.map(normalizeName));
    const info = new Set((def.info ?? []).map(normalizeName));
    header.forEach((h, i) => {
      if (!h || info.has(h)) return;
      if (!known.has(h)) { unknownColumns++; return; }
      const column = def.columns.find((c) => normalizeName(c) === h)!;
      if (col.has(column)) issues.push({ sheet: def.name, row: 1, column, message: "la columna está dos veces" });
      else col.set(column, i);
    });
    for (const column of def.columns) {
      if (!col.has(column) && !def.optional?.includes(column)) issues.push({ sheet: def.name, row: 1, column, message: "falta la columna" });
    }
    // Una celda con un error de Excel (#N/A, #REF!) no es una celda vacía.
    const columnAt = new Map([...col].map(([name, i]) => [i, name]));
    for (const [r, c] of errorCells) {
      if (r > 0 && columnAt.has(c)) issues.push({ sheet: def.name, row: r + 1, column: columnAt.get(c)!, message: "la celda tiene un error de Excel o una fórmula sin resultado" });
    }
    sheets.set(def.section, { def, col, rows, shown });
  }
  for (const def of SHEETS) {
    if (!sheets.has(def.section) && !def.optionalSheet) issues.push({ sheet: def.name, row: null, column: null, message: "falta la hoja" });
  }
  // Un libro puede contar las fechas desde 1904 (Excel viejo de Mac) en vez de 1900.
  const date1904 = Boolean((wb.Workbook?.WBProps as { date1904?: boolean } | undefined)?.date1904);
  return issues.length > 0 ? { ok: false, issues } : { ok: true, sheets, unknownSheets, unknownColumns, date1904 };
}

// ---------------------------------------------------------------------------
// Conversión de celdas
// ---------------------------------------------------------------------------

const empty = (v: Cell): boolean => v === null || (typeof v === "string" && v.trim() === "");

/** `shown` es el texto que muestra Excel en una celda numérica; sin él, el número tal cual. */
function asString(v: Cell, shown: string | null = null): string | null {
  if (empty(v)) return null;
  if (typeof v === "string") return v.trim();
  if (typeof v === "number") return shown || (Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100));
  return v ? "sí" : "no";
}

function asYesNo(v: Cell): boolean | null | "invalid" {
  if (empty(v)) return null;
  if (typeof v === "boolean") return v;
  const n = normalizeName(String(v));
  if (["SI", "S", "VERDADERO", "TRUE"].includes(n)) return true;
  if (["NO", "N", "FALSO", "FALSE"].includes(n)) return false;
  return "invalid";
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Una hora como "HH:MM". Excel guarda una hora como fracción del día. */
function asHour(v: Cell, closing: boolean): string | null | "invalid" {
  if (empty(v)) return null;
  let minutes: number;
  if (typeof v === "number") {
    if (v > 0 && v < 1) minutes = Math.round(v * 1440);
    else if (v === 0) minutes = 0;
    // Un 1 es ambiguo: puede ser la 1 de la mañana o un día entero (24:00). No se adivina.
    else if (Number.isInteger(v) && v >= 2 && v <= 24) minutes = v * 60;
    else return "invalid";
  } else if (typeof v === "string") {
    const m = v.trim().match(/^(\d{1,2})(?:[:.](\d{2}))?(?::[0-5]\d)?(?:\s*hs?\.?)?$/i);
    if (!m) return "invalid";
    minutes = Number(m[1]) * 60 + Number(m[2] ?? 0);
    if (Number(m[2] ?? 0) > 59) return "invalid";
  } else return "invalid";
  if (minutes === 1440) return closing ? "24:00" : "invalid";
  if (minutes < 0 || minutes > 1439) return "invalid";
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** Un día como "AAAA-MM-DD". Excel guarda una fecha como días desde el 30/12/1899. */
function asDay(v: Cell, date1904: boolean): string | null | "invalid" {
  if (empty(v)) return null;
  let iso: string;
  if (typeof v === "number") {
    if (!Number.isInteger(v) || v < 1 || v > 2958465) return "invalid";
    iso = new Date(Date.UTC(1899, 11, 30) + (v + (date1904 ? 1462 : 0)) * 86400000).toISOString().slice(0, 10);
  } else if (typeof v === "string") {
    const s = v.trim();
    const dmy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    iso = dmy ? `${dmy[3]}-${pad(Number(dmy[2]))}-${pad(Number(dmy[1]))}` : s;
  } else return "invalid";
  return isValidDayISO(iso) ? iso : "invalid";
}

const toMinutes = (hhmm: string) => (hhmm === "24:00" ? 1440 : Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)));

// ---------------------------------------------------------------------------
// Importador
// ---------------------------------------------------------------------------

export interface ImportCounts {
  /** Filas de SIAF sin obra social o sin "se trabaja": no se importan. */
  siafSinDecidir: number;
  /** Sucursales sin marcar si atienden público: no se importan. */
  sucursalesSinMarcar: number;
  /** Promociones a las que se les completó el mes en curso. */
  promocionesConMesPorDefecto: number;
  hojasDesconocidas: number;
  columnasDesconocidas: number;
}

export type WorkbookImport =
  | { ok: true; content: KnowledgeContent; counts: ImportCounts }
  | { ok: false; issues: ImportIssue[]; totalIssues: number };

const MAX_ISSUES = 200;

/**
 * Las sucursales que trae una planilla, tal como están en su hoja de direcciones. Es para el
 * simulador, que no tiene la base: al importar de verdad las sucursales salen de la base, y una
 * planilla con una sucursal que no existe se rechaza.
 */
export function workbookBranches(file: Uint8Array): TemplateBranch[] | null {
  const read = readWorkbook(file);
  const sheet = read.ok ? read.sheets.get("sucursales") : undefined;
  if (!sheet) return null;
  const idAt = sheet.col.get(BRANCH[0]), nameAt = sheet.col.get(BRANCH[1]);
  if (idAt === undefined || nameAt === undefined) return null;
  const branches: TemplateBranch[] = [];
  for (const row of sheet.rows.slice(1)) {
    const id = row[idAt], name = row[nameAt];
    if (typeof id === "string" && id.trim() !== "" && typeof name === "string" && name.trim() !== "") branches.push({ id: id.trim(), name: name.trim() });
  }
  return branches;
}

export function importWorkbook(file: Uint8Array, input: { branches: TemplateBranch[]; today: string }): WorkbookImport {
  const read = readWorkbook(file);
  if (!read.ok) return { ok: false, issues: read.issues.slice(0, MAX_ISSUES), totalIssues: read.issues.length };

  const issues: ImportIssue[] = [];
  const branchById = new Map(input.branches.map((x) => [x.id, x]));
  const date1904 = read.date1904;
  const counts: ImportCounts = {
    siafSinDecidir: 0, sucursalesSinMarcar: 0, promocionesConMesPorDefecto: 0,
    hojasDesconocidas: read.unknownSheets, columnasDesconocidas: read.unknownColumns,
  };
  const content = Object.fromEntries(SECTION_NAMES.map((s) => [s, []])) as unknown as KnowledgeContent;
  /** Fila de la planilla de cada entrada, para ubicar los errores del documento. */
  const origin = Object.fromEntries(SECTION_NAMES.map((s) => [s, [] as number[]])) as Record<SectionName, number[]>;

  /** Recorre las filas con datos de una hoja. `get` lee una celda por nombre de columna. */
  function eachRow(section: SectionName, fn: (r: RowReader) => void, onBlank?: () => void) {
    const sheet = read.ok ? read.sheets.get(section)! : null;
    if (!sheet) return;
    const dataColumns = sheet.def.columns.filter((c) => !sheet.def.prefilled.includes(c));
    for (let i = 1; i < sheet.rows.length; i++) {
      const cells = sheet.rows[i];
      const get = (column: string): Cell => cells[sheet.col.get(column)!] ?? null;
      const shown = (column: string): string | null => sheet.shown[i][sheet.col.get(column)!] ?? null;
      if (dataColumns.every((c) => empty(get(c)))) {
        // Una fila que la planilla modelo trae armada y quedó sin completar.
        if (onBlank && sheet.def.prefilled.some((c) => !empty(get(c)))) onBlank();
        continue;
      }
      fn(new RowReader(sheet.def.name, i + 1, get, shown, issues, branchById, date1904));
    }
  }
  function push<S extends SectionName>(section: S, r: RowReader, row: KnowledgeContent[S][number]) {
    if (r.failed) return;
    (content[section] as unknown[]).push(row);
    origin[section].push(r.row);
  }

  eachRow("sucursales", (r) => {
    const branchId = r.branch();
    const atiendePublico = r.yesNo("atiende público");
    const nombreCliente = (r.text("nombre para el cliente") ?? "").trim();
    const direccion = r.text("dirección"), localidad = r.text("localidad"), referencia = r.text("referencia");
    if (atiendePublico === null) { if (!r.failed) counts.sucursalesSinMarcar++; return; }
    // Los barrios cercanos, separados por coma. Vacía: no va el campo.
    const barrios = (r.text("barrios cercanos") ?? "").split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
    // Las coordenadas, en grados decimales, con punto o con coma.
    const degrees = (column: string): number | undefined => {
      // El número de la celda, entero: lo que muestra Excel puede venir recortado por el formato.
      const cell = r.number(column);
      if (cell === null) return undefined;
      const written = typeof cell === "number" ? "" : cell.trim();
      const n = typeof cell === "number" ? cell : /^-?\d{1,3}(?:[.,]\d+)?$/.test(written) ? Number(written.replace(",", ".")) : NaN;
      if (!Number.isFinite(n)) { r.fail(column, "tiene que ser un número en grados decimales, por ejemplo -34,6037"); return undefined; }
      return n;
    };
    const latitud = degrees("latitud"), longitud = degrees("longitud");
    if (!r.failed && latitud !== undefined && longitud === undefined) r.fail("longitud", "falta: la latitud y la longitud van las dos");
    if (!r.failed && longitud !== undefined && latitud === undefined) r.fail("latitud", "falta: la latitud y la longitud van las dos");
    push("sucursales", r, {
      branchId: branchId!, atiendePublico, direccion, localidad, referencia, ...(nombreCliente !== "" ? { nombreCliente } : {}), ...(barrios.length > 0 ? { barriosCercanos: barrios } : {}),
      ...(latitud !== undefined && longitud !== undefined ? { latitud, longitud } : {}),
    });
  }, () => { counts.sucursalesSinMarcar++; });

  eachRow("horarios", (r) => {
    const branchId = r.branch();
    const diaText = r.required("día");
    const dia = diaText === null ? 0 : DAYS.findIndex((d) => normalizeName(d) === normalizeName(diaText)) + 1 || (/^[1-7]$/.test(diaText) ? Number(diaText) : 0);
    if (diaText !== null && dia === 0) r.fail("día", "tiene que ser un día de la semana");
    const franjas = r.ranges([["abre 1", "cierra 1"], ["abre 2", "cierra 2"]], "cerrado", "abierto 24 h");
    push("horarios", r, { branchId: branchId!, dia, franjas: franjas! });
  });

  eachRow("feriados", (r) => {
    const fecha = r.day("fecha", true);
    const branchId = r.branch();
    const franjas = r.ranges([["abre", "cierra"]], "cerrado", null);
    push("feriados", r, { fecha: fecha!, branchId: branchId!, franjas: franjas! });
  });

  eachRow("atencionCallCenter", (r) => {
    const diaText = r.required("día");
    const n = diaText === null ? "" : normalizeName(diaText);
    const dia = n === normalizeName(HOLIDAYS_ROW) || n === normalizeName("feriado") ? CALL_CENTER_HOLIDAY : DAYS.findIndex((d) => normalizeName(d) === n) + 1;
    if (diaText !== null && dia === 0) r.fail("día", "tiene que ser un día de la semana o \"feriados\"");
    const franjas = r.ranges([["abre 1", "cierra 1"], ["abre 2", "cierra 2"]], "cerrado", null);
    push("atencionCallCenter", r, { dia, franjas: franjas! });
  });

  eachRow("horarioPedidos", (r) => {
    const branchId = r.branch();
    const abre = r.required("abre"), cierra = r.required("cierra");
    const franjas = abre === null || cierra === null ? null : r.ranges([["abre", "cierra"]], null, null);
    push("horarioPedidos", r, { branchId: branchId!, franjas: franjas! });
  });

  eachRow("aclaracionesProductos", (r) => {
    const list = (column: string, separator: RegExp) => (r.text(column) ?? "").split(separator).map((x) => x.trim()).filter(Boolean);
    const producto = list("producto o familia", /[,\n]/);
    if (producto.length === 0) r.fail("producto o familia", "falta el dato");
    const pregunta = r.text("qué preguntar", true);
    const opciones = list("opciones", /[;\n]/);
    if (opciones.length < 2) r.fail("opciones", "van dos opciones o más, separadas por punto y coma");
    const pregunta2 = r.text("segunda pregunta");
    const opciones2 = list("opciones 2", /[;\n]/);
    if (pregunta2 !== null && opciones2.length < 2) r.fail("opciones 2", "van dos opciones o más, separadas por punto y coma");
    if (pregunta2 === null && opciones2.length > 0) r.fail("segunda pregunta", "falta la pregunta de esas opciones");
    push("aclaracionesProductos", r, { producto, pregunta: pregunta!, opciones, pregunta2, opciones2 });
  });

  eachRow("zonasEnvio", (r) => {
    const zona = r.text("zona", true);
    // La sucursal de salida: su id, o su nombre como está en la planilla.
    const written = r.required("sucursal de salida");
    let branchId: string | undefined;
    if (written !== null) {
      const exact = input.branches.filter((b) => b.name.trim() === written.trim());
      const alike = input.branches.filter((b) => normalizeName(b.name) === normalizeName(written));
      branchId = branchById.has(written) ? written : exact.length === 1 ? exact[0].id : alike.length === 1 ? alike[0].id : undefined;
      if (branchId === undefined) r.fail("sucursal de salida", alike.length > 1 ? "hay más de una sucursal con ese nombre: poné el id" : "tiene que ser el id o el nombre de una sucursal");
    }
    const localidades = (r.text("localidades") ?? "").split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
    if (localidades.length === 0) r.fail("localidades", "falta el dato: las localidades o partidos de la zona, separados por coma");
    const number = (column: string) => { const v = r.plain(column); return v === null ? null : v.trim(); };
    push("zonasEnvio", r, { zona: zona!, branchId: branchId!, localidades, limiteKm: number("hasta km"), importeHasta: number("importe hasta"), importeMas: number("importe más") });
  });

  eachRow("enviosDiasEspeciales", (r) => {
    const fecha = r.day("fecha", true);
    const hasta = r.hour("se entrega hasta");
    const sinEnvios = r.yesNo("sin envíos") === true;
    if (!r.failed && !sinEnvios && hasta === null) r.fail("se entrega hasta", "falta el dato: hasta qué hora se entrega ese día, o \"sí\" en \"sin envíos\"");
    if (!r.failed && sinEnvios && hasta !== null) r.fail("se entrega hasta", "un día sin envíos no lleva hora");
    push("enviosDiasEspeciales", r, { fecha: fecha!, hasta, sinEnvios });
  });

  eachRow("beneficios", (r) => {
    const beneficio = r.text("beneficio", true);
    const alias = (r.text("alias") ?? "").split(/[,;\n]/).map((x) => x.trim()).filter(Boolean);
    const list = <T>(column: string, table: Array<[string, T]>, message: string): T[] => {
      const out: T[] = [];
      for (const part of (r.plain(column) ?? "").split(/[,;\n]/).map((x) => x.trim()).filter(Boolean)) {
        const v = lookup(table, part);
        if (v === undefined) { r.fail(column, message); break; }
        if (!out.includes(v)) out.push(v);
      }
      return out;
    };
    // Los días: vacía o "todos" es todos los días.
    const written = r.plain("días");
    const dias = written === null || /^todos(\s+los\s+d[ií]as)?$/i.test(written.trim()) ? [] : list("días", DAYS.flatMap((d, i): Array<[string, number]> => [[d, i + 1], [`${d}s`, i + 1]]), "van días de la semana separados por coma; vacía es todos los días").sort((a, b) => a - b);
    const rubro = r.choice("rubro", BENEFIT_RUBROS, "tiene que ser: medicamentos, perfumería masiva, perfumería, dermocosmética o toda la compra");
    const noIncluye = list("no incluye", BENEFIT_RUBROS, "admite: medicamentos, perfumería masiva, perfumería, dermocosmética");
    // El descuento: "20%" o "$2000". Un número suelto no dice cuál de los dos es.
    let porcentaje: string | null = null, importe: string | null = null;
    const cell = r.number("descuento");
    const shown = (r.plain("descuento") ?? "").replace(/\s/g, "");
    const percent = /^(\d{1,2})(?:[.,](\d))?%$/.exec(shown);
    if (cell === null) r.fail("descuento", "falta el dato");
    else if (typeof cell === "number" && cell > 0 && cell < 1 && !shown.includes("$")) porcentaje = String(Math.round(cell * 1000) / 10).replace(".", ",");
    else if (percent) porcentaje = percent[2] === undefined || percent[2] === "0" ? percent[1] : `${percent[1]},${percent[2]}`;
    else if (typeof cell === "number" && shown.includes("$") && cell >= 1 && Math.abs(cell * 100 - Math.round(cell * 100)) < 1e-6) importe = String(Math.round(cell * 100) / 100).replace(".", ",");
    else if (typeof cell !== "number" && /^\$(?:\d{1,3}(?:\.\d{3})+|\d{1,7})(?:,\d{1,2})?$/.test(shown)) importe = shown.slice(1).replace(/\./g, "");
    else r.fail("descuento", "tiene que ser un porcentaje (20%) o un importe ($2000), escrito con su signo");
    const valeEn = list("dónde vale", BENEFIT_VALE_EN, "admite: mostrador, envío, tienda online");
    if (!r.failed && valeEn.length === 0) r.fail("dónde vale", "falta el dato");
    const seSumaA = list("se suma a", BENEFIT_SUMA, "admite: obra social, efectivo, promociones");
    const noSeSumaA = list("no se suma a", BENEFIT_SUMA, "admite: obra social, efectivo, promociones");
    // Las sucursales: vacía o "todas" es todas; "todas menos X" son las que atienden público sin esas; si no, por id o por nombre.
    const open = content.sucursales.filter((s) => s.atiendePublico).map((s) => s.branchId);
    const where = (r.plain("sucursales") ?? "").trim();
    const except = /^todas(?:\s+las\s+sucursales)?\s*,?\s+(?:menos|excepto|salvo)\s+(.+)$/i.exec(where);
    const named = (except ? except[1] : /^todas$/i.test(where) ? "" : where).split(/[,;\n]|\s+y\s+/).map((x) => x.trim()).filter(Boolean).map((name) => {
      const exact = input.branches.filter((b) => b.name.trim() === name);
      const alike = input.branches.filter((b) => normalizeName(b.name) === normalizeName(name));
      const branchId = branchById.has(name) ? name : exact.length === 1 ? exact[0].id : alike.length === 1 ? alike[0].id : undefined;
      if (branchId === undefined) r.fail("sucursales", alike.length > 1 ? "hay más de una sucursal con ese nombre: poné el id" : "van los ids o los nombres de las sucursales, separados por coma");
      return branchId;
    });
    const sucursales = except ? open.filter((id) => !named.includes(id)) : (named.filter((id) => id !== undefined) as string[]);
    // Sin ninguna, la lista vacía se leería como "todas".
    if (!r.failed && except && sucursales.length === 0) r.fail("sucursales", "no queda ninguna sucursal: sacá la fila, o dejá alguna");
    push("beneficios", r, {
      beneficio: beneficio!, alias, obraSocialId: r.plain("obra social"), dias, rubro: rubro!, noIncluye, porcentaje, importe, minimo: r.amount("mínimo a cargo del cliente"), unoPorCompra: r.yesNo("uno por compra") === true,
      valeEn, seSumaA, noSeSumaA, sucursales, desde: r.day("desde"), hasta: r.day("hasta"),
    });
  });

  eachRow("obrasSociales", (r) => {
    const id = r.required("identificador");
    const nombre = r.text("nombre", true);
    const estado = r.choice("estado", OS_ESTADOS, "tiene que ser: se trabaja, suspendida o no se trabaja");
    // Vacío no es un error: la fila queda sin tipo y lo decide el identificador.
    const tipo = r.plain("tipo") === null ? undefined : r.choice("tipo", OS_TIPOS, "tiene que ser: obra social o programa de laboratorio");
    // "Pide token": solo queda escrito cuando es que sí. Vacía o "no", la fila es la de siempre.
    const pideToken = r.yesNo("pide token");
    push("obrasSociales", r, { id: id!, nombre: nombre!, ...(tipo ? { tipo } : {}), estado: estado!, nota: r.text("nota para el operador"), ...(pideToken === true ? { pideToken } : {}) });
  });

  eachRow("obrasSocialesAlias", (r) => {
    push("obrasSocialesAlias", r, { obraSocialId: r.required("obra social")!, alias: r.text("alias", true)! });
  });

  eachRow("obrasSocialesSiaf", (r) => {
    const branchId = r.branch();
    const codigoSiaf = r.required("código siaf");
    const nombreSiaf = r.text("nombre en siaf", true);
    const obraSocialId = r.text("obra social");
    const seTrabaja = r.yesNo("se trabaja");
    // Sin obra social o sin decidir si se trabaja: la fila no se importa, y se avisa cuántas son.
    if (obraSocialId === null || seTrabaja === null) { if (!r.failed) counts.siafSinDecidir++; return; }
    push("obrasSocialesSiaf", r, { branchId: branchId!, codigoSiaf: codigoSiaf!, nombreSiaf: nombreSiaf!, obraSocialId, seTrabaja });
  }, () => { counts.siafSinDecidir++; });

  eachRow("obrasSocialesManual", (r) => {
    const branchId = r.branch();
    const seTrabaja = r.yesNo("se trabaja", true);
    push("obrasSocialesManual", r, { branchId: branchId!, obraSocialId: r.required("obra social")!, seTrabaja: seTrabaja! });
  });

  eachRow("envios", (r) => {
    const regla = r.choice("regla", ENVIO_RULES, "no es una regla de la planilla modelo");
    const texto = r.text("texto");
    let valor: string | null;
    if (regla === "punto_de_salida") {
      valor = r.plain("valor");
      if (valor !== null && !branchById.has(valor)) r.fail("valor", "tiene que ser el id de una sucursal");
    } else if (regla === "sucursales_de_despacho") {
      valor = r.plain("valor");
      if (valor !== null) {
        const ids = splitIds(valor);
        if (ids.some((branchId) => !branchById.has(branchId))) r.fail("valor", "tienen que ser ids de sucursales, separados por coma");
        valor = ids.join(", ");
      }
    } else if (regla === "informacion_general") {
      valor = r.plain("valor");
    } else {
      valor = r.amount("valor");
    }
    push("envios", r, { regla: regla!, valor, texto });
  });

  eachRow("retiro", (r) => {
    const branchId = r.plain("sucursal id") === "todas" ? "todas" : r.branch();
    push("retiro", r, { branchId: branchId!, texto: r.text("texto", true)! });
  });

  eachRow("servicios", (r) => {
    const branchId = r.branch();
    const disponible = r.yesNo("disponible", true);
    // La alternativa: el id de una sucursal, o su nombre como está en la planilla.
    const written = r.plain("sucursal alternativa");
    let alternativa: string | undefined;
    if (written !== null) {
      // El id, el nombre escrito igual, o el nombre sin mirar mayúsculas ni signos si es de una sola.
      const wanted = normalizeName(written);
      const exact = input.branches.filter((b) => b.name.trim() === written.trim());
      const alike = input.branches.filter((b) => normalizeName(b.name) === wanted);
      alternativa = branchById.has(written) ? written : exact.length === 1 ? exact[0].id : alike.length === 1 ? alike[0].id : undefined;
      if (alternativa === undefined) r.fail("sucursal alternativa", alike.length > 1 ? "hay más de una sucursal con ese nombre: poné el id" : "tiene que ser el id o el nombre de una sucursal");
    }
    push("servicios", r, {
      branchId: branchId!, servicio: r.text("servicio", true)!, disponible: disponible!,
      diasHorarios: r.text("días y horarios"), condiciones: r.text("condiciones"),
      ...(alternativa !== undefined ? { sucursalAlternativa: alternativa } : {}),
    });
  });

  eachRow("tiendaOnline", (r) => {
    const tema = r.choice("tema", TIENDA_TEMAS, "no es un tema de la planilla modelo");
    // El WhatsApp y el correo de atención no pasan por el control de teléfonos y correos: cada
    // uno tiene su columna y su formato. El texto y la dirección web sí pasan, como siempre.
    push("tiendaOnline", r, {
      tema: tema!, texto: r.text("texto"), url: r.text("dirección web"),
      whatsapp: r.whatsapp("whatsapp"), correo: r.email("correo"), atencion: r.attention(),
    });
  });

  eachRow("mediosDePago", (r) => {
    const medio = r.text("medio", true);
    const raw = r.plain("vale en");
    if (raw === null) r.fail("vale en", "falta el dato");
    const valeEn: KnowledgeContent["mediosDePago"][number]["valeEn"] = [];
    for (const part of (raw ?? "").split(/[,;]/).map((x) => x.trim()).filter(Boolean)) {
      const v = lookup(VALE_EN, part);
      if (!v) r.fail("vale en", "admite: sucursal, envío, tienda online");
      else if (!valeEn.includes(v)) valeEn.push(v);
    }
    valeEn.sort((a, b) => VALE_EN.findIndex(([, v]) => v === a) - VALE_EN.findIndex(([, v]) => v === b));
    push("mediosDePago", r, { medio: medio!, valeEn, condiciones: r.text("condiciones") });
  });

  const [monthFrom, monthTo] = monthBounds(input.today);
  eachRow("promociones", (r) => {
    const id = r.required("identificador");
    const ean = r.digits("ean");
    const producto = r.text("producto", true), oferta = r.text("oferta", true);
    const canal = r.choice("canal", CANALES, "tiene que ser: tiendas, online o ambos");
    let desde = r.day("desde"), hasta = r.day("hasta");
    if (!r.failed && (desde === null) !== (hasta === null)) r.fail(desde === null ? "desde" : "hasta", "\"desde\" y \"hasta\" van los dos o ninguno");
    // Vigencia por defecto: el mes en curso completo.
    if (desde === null && hasta === null && !r.failed) { desde = monthFrom; hasta = monthTo; counts.promocionesConMesPorDefecto++; }
    const equivaleA = (r.text("equivale a") ?? "").split(/[;\n]/).map((x) => x.trim()).filter(Boolean);
    push("promociones", r, { id: id!, ean, producto: producto!, oferta: oferta!, canal: canal!, desde: desde!, hasta: hasta!, condiciones: r.text("condiciones"), equivaleA });
  });

  eachRow("promocionesPorSucursal", (r) => {
    const branchId = r.branch();
    const tienePromociones = r.yesNo("tiene promociones", true);
    push("promocionesPorSucursal", r, { branchId: branchId!, tienePromociones: tienePromociones!, texto: r.text("texto") });
  });

  // Con errores de celda no se sigue: el documento saldría incompleto y daría errores falsos.
  if (issues.length > 0) return { ok: false, issues: issues.slice(0, MAX_ISSUES), totalIssues: issues.length };

  const parsed = parseKnowledgeContent(content);
  if (!parsed.ok) {
    const mapped = parsed.errors.map((e) => locate(e, origin));
    return { ok: false, issues: mapped.slice(0, MAX_ISSUES), totalIssues: mapped.length };
  }
  return { ok: true, content: parsed.content, counts };
}

/** Primer y último día del mes de ese día. */
export function monthBounds(dayISO: string): [string, string] {
  const [y, m] = dayISO.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return [`${y}-${pad(m)}-01`, `${y}-${pad(m)}-${pad(last)}`];
}

/** Ubica en la planilla un error del documento ("horarios.12.franjas: …"). */
function locate(error: string, origin: Record<SectionName, number[]>): ImportIssue {
  const m = error.match(/^([A-Za-z]+)(?:\.(\d+))?(?:\.([A-Za-z]+))?[^:]*: (.*)$/);
  const def = m ? SHEETS.find((d) => d.section === m[1]) : undefined;
  if (!m || !def) return { sheet: null, row: null, column: null, message: error };
  const row = m[2] !== undefined ? origin[def.section][Number(m[2])] ?? null : null;
  return { sheet: def.name, row, column: m[3] ? def.fields[m[3]] ?? null : null, message: m[4] };
}

class RowReader {
  failed = false;
  constructor(
    readonly sheet: string,
    readonly row: number,
    private readonly get: (column: string) => Cell,
    private readonly shown: (column: string) => string | null,
    private readonly issues: ImportIssue[],
    private readonly branches: Map<string, TemplateBranch>,
    private readonly date1904: boolean,
  ) {}

  fail(column: string, message: string) {
    this.failed = true;
    this.issues.push({ sheet: this.sheet, row: this.row, column, message });
  }

  /** El valor tal cual, sin control de datos personales: solo para lo que se valida contra una lista cerrada. */
  plain(column: string): string | null {
    return asString(this.get(column), this.shown(column));
  }

  /** Un número: el de la celda si es numérica, o el texto como está escrito. No lo que muestra Excel. */
  number(column: string): number | string | null {
    const v = this.get(column);
    return typeof v === "number" ? v : asString(v);
  }

  /** Solo dígitos (un EAN): el número entero, no como lo muestra Excel. */
  digits(column: string): string | null {
    const shown = this.shown(column);
    // Si Excel lo muestra como dígitos (con sus ceros a la izquierda), vale eso.
    return shown !== null && /^\d+$/.test(shown) ? shown : asString(this.get(column));
  }

  /**
   * Texto que escribe quien carga, libre o un identificador: no puede tener forma de teléfono,
   * correo o documento. Un identificador también queda guardado y se muestra.
   */
  text(column: string, required = false): string | null {
    const v = this.plain(column);
    if (v === null) { if (required) this.fail(column, "falta el dato"); return null; }
    const kind = piiKind(v);
    if (kind) { this.fail(column, piiMessage(kind)); return null; }
    return v;
  }

  required(column: string): string | null {
    return this.text(column, true);
  }

  yesNo(column: string, required = false): boolean | null {
    const v = asYesNo(this.get(column));
    if (v === "invalid") { this.fail(column, "tiene que ser sí o no"); return null; }
    if (v === null && required) this.fail(column, "falta el dato");
    return v;
  }

  /** Una hora sola, "HH:MM". */
  hour(column: string): string | null {
    const v = asHour(this.get(column), false);
    if (v === "invalid") { this.fail(column, "la hora no es válida"); return null; }
    return v;
  }

  day(column: string, required = false): string | null {
    const v = asDay(this.get(column), this.date1904);
    if (v === "invalid") { this.fail(column, "la fecha no es válida"); return null; }
    if (v === null && required) this.fail(column, "falta el dato");
    return v;
  }

  amount(column: string): string | null {
    const cell = this.get(column);
    if (typeof cell === "number" && (cell < 0 || Math.abs(cell * 100 - Math.round(cell * 100)) > 1e-6)) {
      this.fail(column, "tiene que ser un número sin signo, con hasta dos decimales");
      return null;
    }
    const v = asString(cell);
    if (v !== null && !/^\d{1,7}([.,]\d{1,2})?$/.test(v)) { this.fail(column, "tiene que ser un número sin signo, con hasta dos decimales"); return null; }
    return v;
  }

  choice<T>(column: string, table: Array<[string, T]>, message: string): T | null {
    const v = this.plain(column);
    if (v === null) { this.fail(column, "falta el dato"); return null; }
    const found = lookup(table, v);
    if (found === undefined) { this.fail(column, message); return null; }
    return found;
  }

  /**
   * Un WhatsApp del negocio. Se acepta como lo escribe una persona (con espacios, guiones,
   * puntos o paréntesis) y se guarda en su forma única. Tiene que traer el "+" y el código de país.
   */
  whatsapp(column: string): string | null {
    // Una celda numérica no se toma: Excel puede mostrarla con decimales o sin el "+", y esas
    // cifras quedarían en el número.
    if (typeof this.get(column) === "number") { this.fail(column, "tiene que estar escrito como texto, con + y código de país"); return null; }
    const v = this.plain(column);
    if (v === null) return null;
    // Cualquier espacio, también los que no son del teclado (los que trae un número copiado de una página).
    const compact = v.replace(/[\s().-]/g, "");
    if (!isWhatsappNumber(compact)) { this.fail(column, "tiene que ser un número con + y código de país, de 10 a 15 cifras, sin letras"); return null; }
    return compact;
  }

  /** Un correo del negocio: uno solo, con forma de correo. Se guarda en minúsculas. */
  email(column: string): string | null {
    const v = this.plain(column);
    if (v === null) return null;
    const lower = v.toLowerCase();
    if (!isBusinessEmail(lower)) { this.fail(column, "tiene que ser un solo correo electrónico, sin espacios ni nombre"); return null; }
    return lower;
  }

  /** El horario de atención de un contacto: los cuatro datos, o ninguno. */
  attention(): { desde: number; hasta: number; abre: string; cierra: string } | null {
    const [fromDay, toDay, open, close] = ATTENTION;
    const raw = { desde: this.plain(fromDay), hasta: this.plain(toDay), abre: asHour(this.get(open), false), cierra: asHour(this.get(close), true) };
    if (raw.desde === null && raw.hasta === null && raw.abre === null && raw.cierra === null) return null;
    const dayOf = (column: string, v: string | null): number | null => {
      if (v === null) { this.fail(column, "falta el dato: el horario de atención va completo o no va"); return null; }
      const i = DAYS.findIndex((d) => normalizeName(d) === normalizeName(v));
      if (i < 0) { this.fail(column, "tiene que ser un día de la semana"); return null; }
      return i + 1;
    };
    const hourOf = (column: string, v: string | null): string | null => {
      if (v === null) { this.fail(column, "falta el dato: el horario de atención va completo o no va"); return null; }
      if (v === "invalid") { this.fail(column, "la hora no es válida"); return null; }
      return v;
    };
    const desde = dayOf(fromDay, raw.desde), hasta = dayOf(toDay, raw.hasta), abre = hourOf(open, raw.abre), cierra = hourOf(close, raw.cierra);
    if (desde === null || hasta === null || abre === null || cierra === null) return null;
    if (desde > hasta) { this.fail(toDay, "tiene que ser el mismo día o uno posterior en la semana"); return null; }
    if (toMinutes(abre) >= toMinutes(cierra)) { this.fail(close, "el cierre tiene que ser posterior a la apertura"); return null; }
    return { desde, hasta, abre, cierra };
  }

  /** La sucursal de la fila: el id tiene que existir y el nombre, si está, tiene que ser el suyo. */
  branch(): string | null {
    const id = this.plain("sucursal id");
    if (id === null) { this.fail("sucursal id", "falta el dato"); return null; }
    const branch = this.branches.get(id);
    if (!branch) { this.fail("sucursal id", "la sucursal no existe o no está activa"); return null; }
    const name = this.plain("sucursal");
    if (name !== null && normalizeName(name) !== normalizeName(branch.name)) { this.fail("sucursal", "el nombre no corresponde al id de la sucursal"); return null; }
    return id;
  }

  /** Franjas de un día. "Cerrado" y "abierto 24 h" no llevan horas. */
  ranges(pairs: Array<[open: string, close: string]>, closedColumn: string | null, allDayColumn: string | null): Array<{ from: string; to: string }> | null {
    const closed = closedColumn !== null && this.yesNo(closedColumn) === true;
    const allDay = allDayColumn !== null && this.yesNo(allDayColumn) === true;
    const hours = pairs.map(([o, c]) => ({ o, c, from: asHour(this.get(o), false), to: asHour(this.get(c), true) }));
    for (const h of hours) {
      if (h.from === "invalid") this.fail(h.o, "la hora no es válida");
      if (h.to === "invalid") this.fail(h.c, "la hora no es válida");
    }
    if (this.failed) return null;
    const anyHour = hours.some((h) => h.from !== null || h.to !== null);
    if (closed && allDay) { this.fail(closedColumn as string, "no puede estar cerrado y abierto 24 h a la vez"); return null; }
    if (closed || allDay) {
      if (anyHour) { this.fail(hours[0].o, "con \"cerrado\" o \"abierto 24 h\" no van horas"); return null; }
      return closed ? [] : [{ from: "00:00", to: "24:00" }];
    }
    const out: Array<{ from: string; to: string }> = [];
    for (const h of hours) {
      if (h.from === null && h.to === null) continue;
      if (h.from === null || h.to === null) { this.fail(h.from === null ? h.o : h.c, "falta la hora de apertura o la de cierre"); return null; }
      const from = h.from as string, to = h.to as string;
      if (toMinutes(from) >= toMinutes(to)) { this.fail(h.c, "el cierre tiene que ser posterior a la apertura"); return null; }
      if (out.length > 0 && toMinutes(from) < toMinutes(out[out.length - 1].to)) { this.fail(h.o, "las franjas se pisan o están desordenadas"); return null; }
      out.push({ from, to });
    }
    if (out.length === 0) { this.fail(pairs[0][0], "faltan las horas, o marcar \"cerrado\""); return null; }
    return out;
  }
}
