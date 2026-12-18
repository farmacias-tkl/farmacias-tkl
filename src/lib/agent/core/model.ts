/**
 * El modelo y el conocimiento, como los ve el núcleo: dos interfaces que se pasan desde afuera.
 *
 * El núcleo no importa el SDK ni el esquema del conocimiento. Todo texto que entra a una tarea
 * del modelo es un `SafeText`: lo que no pasó por el filtro no compila y no se puede leer.
 *
 * Tareas: clasificar, redactar, verificar y extraer el pedido (para el resumen interno).
 *
 * PURO.
 */
import type { CallCenterDay, CallCenterWeekRow } from "./call-center-hours";
import type { HoursDay } from "./hours-text";
import type { KnownDay } from "./asked-day";
import type { SafeText } from "./pii-filter";
import type { ServiceRow } from "./service-flow";
import type { DeliveryZone, GeoPoint } from "./geo";
import type { SpecialShippingDay } from "./special-shipping";
import type { Benefit } from "./benefits";

// ── Listas cerradas ──────────────────────────────────────────────────────────────────

export const TOPICS = [
  "horarios", "sucursales", "obras_sociales", "envios", "retiro", "servicios", "tienda_online", "medios_de_pago", "promociones",
  // El horario del chat y de la toma de pedidos no es el del local, y todavía no tiene fuente: se clasifica aparte y deriva.
  "atencion_por_chat",
] as const;
export type Topic = (typeof TOPICS)[number];

/**
 * `insistencia`: el cliente pregunta por algo que ya pidió o reclama que lo atiendan ("¿y mi
 * pedido?", "¿me atienden?"). No es una consulta nueva: espera a una persona.
 */
export const INTENTS = ["consulta", "pedido", "saludo", "insistencia", "otro"] as const;
export type Intent = (typeof INTENTS)[number];

/**
 * Asuntos que no son un tema del conocimiento: los resuelve una persona (Dirección/Supervisión,
 * 12/12). El agente no los responde; a lo sumo dice un texto fijo del código y marca la conversación.
 *   pago_realizado    el cliente dice que pagó, o manda o va a mandar el comprobante.
 *   cancelacion       ya no quiere el pedido.
 *   magistral         pide un preparado magistral.
 *   tope_obra_social  pregunta por un tope o un cupo de su cobertura (cuántas cajas por año).
 */
export const MATTERS = ["pago_realizado", "cancelacion", "magistral", "tope_obra_social"] as const;
export type Matter = (typeof MATTERS)[number];

// ── El modelo ────────────────────────────────────────────────────────────────────────

/** Las tareas del modo actual. */
export type BaseTask = "classify" | "draft" | "verify" | "extract";
/** Las que suma el modo redactado (17/12): entender la consulta y redactar la respuesta con los datos. */
export type RedactedTask = "understand" | "compose";
export type ModelTask = BaseTask | RedactedTask;

export interface ModelMessage {
  /** Número de orden dentro del pedido, desde 1. No es el identificador del mensaje. */
  n: number;
  author: "cliente" | "menu" | "operador" | "agente";
  text: SafeText;
}

/** Una entrada del conocimiento tal como le llega al modelo: su clave y los campos que puede ver. */
export interface ModelEntry {
  key: string;
  fields: Readonly<Record<string, SafeText>>;
}

export interface ModelUsage {
  task: ModelTask;
  model: string;
  inputTokens: number;
  outputTokens: number;
  ms: number;
}

/** Por qué una tarea no dio un resultado. Nunca lleva el texto de la respuesta. */
export type ModelFailure = "refusal" | "invalid_output" | "error";

export type ModelResult<T> =
  | { ok: true; value: T; usage: ModelUsage }
  | { ok: false; failure: ModelFailure; usage: ModelUsage | null };

/** Una opción de una lista cerrada que arma el código con la planilla (choices.ts): el modelo devuelve su `id` y nada más. */
export interface ModelOption { id: string; name: SafeText }
export interface ModelPlaceOption extends ModelOption { kind: "sucursal" | "localidad" | "barrio" }
export interface ClassifyInput { messages: readonly ModelMessage[]; topics: readonly Topic[]; matters?: readonly Matter[]; services?: readonly ModelOption[]; places?: readonly ModelPlaceOption[] }
/**
 * `matter`: uno de los asuntos de `MATTERS`, o `null` si no es ninguno. Sin el campo vale como `null`.
 * `services` y `place` (16/12): los `id` de las opciones de servicio por las que pregunta y de la
 * sucursal, la localidad o el barrio que nombra. Vacío o `null`: ninguno. Sin el campo: no se sabe.
 */
export interface ClassifyOutput { topic: string | null; intent: string; clear: boolean; matter?: string | null; services?: string[]; place?: string | null; /** Habla de un anticonceptivo, por su nombre o por una marca que reconoce (plans.ts). */ contraceptive?: boolean }

export interface DraftInput { messages: readonly ModelMessage[]; topic: Topic; entries: readonly ModelEntry[] }
/** `citations`: las claves de las entradas que respaldan lo que dice el texto. */
export interface DraftOutput { text: string; citations: string[] }

export interface VerifyInput { text: SafeText; entries: readonly ModelEntry[] }
export interface VerifyOutput { supported: boolean }

// ── El modo redactado (17/12) ────────────────────────────────────────────────────────

/** De qué puede ser cada consulta de un mensaje: un tema de la planilla, o algo que todavía no tiene de dónde salir (tools.ts). */
export const QUERY_KINDS = [...TOPICS, "precio", "stock", "condicion_venta", "costo_envio", "plazo_envio", "otra"] as const;
export type QueryKind = (typeof QUERY_KINDS)[number];
/** Cuántas consultas se contestan en un mensaje. */
export const MAX_QUERIES = 3;

export interface UnderstandInput extends ClassifyInput { kinds: readonly QueryKind[]; days: ReadonlyArray<{ id: string; name: string }> }
/** Una consulta del cliente: de qué es, y qué lugar, días y servicios nombra, por el `id` de las listas. `product`: si dice de qué producto. */
export interface UnderstoodQuery { kind: string; place: string | null; days: string[]; services: string[]; product: boolean }
/** `more`: hay más consultas de las que entran. */
export interface UnderstandOutput { intent: string; matter: string | null; queries: UnderstoodQuery[]; more: boolean; /** Como en la clasificación. */ contraceptive?: boolean }

/** Un dato para redactar: de qué consulta es, qué dice, y qué afirma. Los valores exactos van como marcas ("{h1}"). */
export interface ComposeFact { id: string; query: number; says: "si" | "no" | null; required: boolean; whole: boolean; fields: Readonly<Record<string, SafeText>> }
export interface ComposeInput {
  messages: readonly ModelMessage[]; queries: ReadonlyArray<{ n: number; kind: QueryKind }>; facts: readonly ComposeFact[]; maxChars: number;
  /** El intento anterior, que no pasó una regla (17/12): lo que escribió, la oración que falló si se sabe, y cuál regla. Va una sola vez. */
  rejected?: { sentences: readonly SafeText[]; failed: SafeText | null; rule: string };
}
/** Cada oración, con los datos que usa. `unanswered`: las consultas que los datos no contestan. */
export interface ComposeOutput { sentences: Array<{ text: string; facts: string[] }>; unanswered: number[] }

/** Solo los mensajes del cliente de la vuelta del pedido. */
export interface ExtractInput { messages: readonly ModelMessage[] }
/**
 * Un ítem del pedido. El modelo no escribe ningún valor: dice en qué mensaje está (`message`, el
 * número `n`), cuál es el tramo continuo de ese mensaje que contiene el producto y sus datos
 * (`span`), y qué fragmento exacto del tramo es cada campo. El código comprueba todo eso.
 *
 * `kind`: un ítem nuevo, una corrección de un ítem anterior o una cancelación ("no, mejor no").
 * A qué ítem se refiere una corrección o una cancelación NO lo dice el modelo: lo ata el código,
 * por el producto que nombra.
 */
export interface ExtractedItem {
  message: number;
  span: string;
  product: string | null;
  presentation: string | null;
  concentration: string | null;
  quantity: string | null;
  kind: string;
  /** El producto es un anticonceptivo que el modelo reconoce (plans.ts). Sin el campo: no se sabe. */
  contraceptive?: boolean;
}
export interface ExtractOutput { items: ExtractedItem[] }

/**
 * Lo que devuelve el modelo NO es de confianza: el núcleo valida el tema y la intención contra
 * las listas, las citas contra las claves que mandó, y el texto contra sus reglas.
 */
export interface AgentModel {
  classify(input: ClassifyInput): Promise<ModelResult<ClassifyOutput>>;
  draft(input: DraftInput): Promise<ModelResult<DraftOutput>>;
  verify(input: VerifyInput): Promise<ModelResult<VerifyOutput>>;
  extract(input: ExtractInput): Promise<ModelResult<ExtractOutput>>;
  /** Las del modo redactado. Un modelo que no las tiene no puede decidir en ese modo: deriva. */
  understand?(input: UnderstandInput): Promise<ModelResult<UnderstandOutput>>;
  compose?(input: ComposeInput): Promise<ModelResult<ComposeOutput>>;
}

// ── El conocimiento ──────────────────────────────────────────────────────────────────

export type InsurerStatus = "se_trabaja" | "suspendida" | "no_se_trabaja";

/** Una obra social, o un programa de descuento de un laboratorio (bonos y programas). */
export type InsurerKind = "obra_social" | "programa";

export interface KnowledgeInsurer {
  id: string;
  kind: InsurerKind;
  /** Nombre y alias: los usa el filtro para reconocerla. */
  names: readonly string[];
  status: InsurerStatus;
}

/** Una entrada elegida por el código, todavía sin filtrar. */
export interface RawEntry {
  key: string;
  /**
   * La parte de la clave que escribió una persona (el identificador de una promoción); vacía si
   * la clave la armó entera el código con ids y huellas. Es lo que se revisa antes de usar la
   * entrada. Sin el campo se revisa la clave entera.
   */
  typedKey?: string;
  fields: Readonly<Record<string, string | null>>;
  /** Otros nombres que identifican la entrada (los productos equivalentes de una promoción). Sirven para elegir qué se manda; no van al modelo. */
  related?: readonly string[];
  /** Campos que se pueden ocultar sin perder la entrada (las condiciones de una promoción). */
  optional: readonly string[];
  /** La entrada dice que de eso NO hay dato (un feriado sin fila). Si el modelo la cita, se deriva. */
  noData?: boolean;
  /** De qué día es la entrada de un horario, haya dato o no: con esto el código resuelve el día por el que pregunta el cliente (asked-day.ts). */
  day?: KnownDay;
  /** El horario de un día, con sus datos sueltos: con esto el código puede escribir la respuesta nombrando la sucursal (hours-text.ts). */
  hours?: HoursDay;
}

export type SelectFailure =
  /** El tema depende de la sucursal y no se sabe cuál es, o no atiende público. */
  | "NO_BRANCH"
  /** No hay nada cargado de ese tema para esa sucursal. */
  | "NO_ENTRY"
  /** La fecha cae en un año sin calendario de feriados cargado. */
  | "OUT_OF_CALENDAR"
  /** Es feriado y la sucursal no tiene su fila. */
  | "HOLIDAY_WITHOUT_ROW"
  /** El tema no lo redacta el modelo: lo resuelve el código o una persona. */
  | "TOPIC_NOT_DRAFTED";

/**
 * `writtenByCode`: el texto de la respuesta no lo redacta el modelo. El modelo solo elige, por
 * su clave, qué entradas van (una promoción), y el texto sale de `approvedText`.
 */
export type SelectResult = { ok: true; entries: RawEntry[]; writtenByCode: boolean } | { ok: false; reason: SelectFailure };

/** La aclaración de un producto: el nombre con que lo cargó una persona y las preguntas con sus opciones. */
export interface ProductClarification {
  key: string;
  product: string;
  questions: Array<{ ask: string; options: string[] }>;
}

/** Lo que sabe una sucursal de una obra social. `sin_dato`: no hay fila para ese par. */
export type InsurerAtBranch = "se_trabaja" | "no_se_trabaja" | "sin_dato";

/**
 * El conocimiento vigente, visto desde el núcleo. Lo arma quien llama, con el documento
 * confirmado (knowledge/source.ts). El código elige qué entradas se mandan: las de ese tema,
 * para esa sucursal y esa fecha.
 */
export interface KnowledgeSource {
  version: number;
  insurers: readonly KnowledgeInsurer[];
  insurerAtBranch(insurerId: string, branchId: string): InsurerAtBranch;
  /** El nombre que se le dice al cliente. */
  insurerDisplayName(insurerId: string): string | null;
  /** Las sucursales que atienden público y la trabajan. */
  branchesAccepting(insurerId: string): string[];
  /** Todas las sucursales cargadas, atiendan público o no. */
  allBranchIds: readonly string[];
  /** Todas las sucursales que atienden público. */
  publicBranchIds: readonly string[];
  /** La localidad de una sucursal, como está cargada ("Munro"). Sirve para reconocer "la de Munro". */
  branchLocality?(branchId: string): string | null;
  /** Los barrios cercanos de una sucursal, de la hoja Direcciones. Nombran la zona igual que la localidad. */
  branchNeighborhoods?(branchId: string): string[];
  /** Dónde está una sucursal que atiende público (15/12). `null`: no tiene coordenadas cargadas. */
  branchPoint?(branchId: string): GeoPoint | null;
  /** Las zonas de envío de la planilla, con su sucursal de salida y sus tarifas. Vacía: no hay. */
  deliveryZones?(): DeliveryZone[];
  /** Los días en que los envíos no son los de siempre (hoja "Envíos en días especiales"), en orden. Vacía: no hay. */
  specialShippingDays?(): SpecialShippingDay[];
  /** Los descuentos y beneficios vigentes ese día (hoja "Descuentos y beneficios"). Vacía: no hay. */
  benefits?(at: Date): Benefit[];
  /** Cuánto alrededor del límite de una tarifa no se decide. */
  deliveryDoubtKm?(): number;
  /** La dirección cargada de una sucursal que atiende público; `null` si no atiende público o no tiene dirección. */
  branchAddress?(branchId: string): { address: string; locality: string | null } | null;
  /**
   * El horario del Call Center principal, mirado desde ese momento: hoy y los seis días
   * siguientes, las filas de la semana como están cargadas y la hora de Argentina. `null` si la
   * versión de la planilla no trae esa hoja: no se sabe, y no se inventa.
   */
  callCenter?(at: Date): { days: CallCenterDay[]; week: CallCenterWeekRow[]; time: string } | null;
  /** Si esa obra social pide el token de la credencial para validar la orden (columna "pide token" de la planilla). Sin el dato: no. */
  insurerAsksToken?(insurerId: string): boolean;
  /** Qué preguntar de ese producto (hoja "Aclaraciones de productos"): hasta dos preguntas, cada una con sus opciones. `null`: no está en la hoja, y no se pregunta. */
  productClarification?(product: string): ProductClarification | null;
  /** La promoción vigente de ese producto con esa opción, para un pedido por chat: cuándo vale ("Este mes") y qué es ("está 2x1"). */
  optionPromotion?(product: string, option: string, at: Date, branchId?: string | null): { key: string; period: string; offer: string } | null;
  /** Los medios de pago cargados que valen para esa modalidad (hoja "Medios de pago"). */
  paymentMethods?(mode: "pickup" | "delivery"): string[];
  /** Las sucursales que atienden público y están abiertas en ese momento, con la hora hasta la que atienden (hojas Horarios y Feriados). */
  openBranchesNow?(at: Date): Array<{ id: string; until: string }>;
  /** Hasta qué hora se toman pedidos para esa sucursal, si difiere del horario del local. `null`: vale el del local. */
  orderHours?(branchId: string): ReadonlyArray<{ from: string; to: string }> | null;
  /** Las filas de la hoja Servicios de las sucursales que atienden público, con su sucursal alternativa. */
  services?(): ServiceRow[];
  /** El horario de hoy de una sucursal (hojas Horarios y Feriados), con la clave de la fila. `null`: sin dato para hoy. */
  hoursToday?(branchId: string, at: Date): { key: string; day: HoursDay } | null;
  /** Las franjas de una sucursal en una fecha ("2026-12-20"), con la clave de la fila. Vacías: no abre. `null`: sin dato. */
  rangesOn?(branchId: string, date: string): { key: string; ranges: HoursDay["ranges"] } | null;
  /** Los próximos 60 días, con sus feriados (17/12): con esto se resuelve una fecha que no entra en los siete que ve el modelo. */
  daysAhead?(at: Date): KnownDay[];
  /** Las sucursales de las que salen los envíos (dato de la planilla). Vacío si no está cargado. */
  dispatchBranchIds: readonly string[];
  select(topic: Topic, branchId: string | null, at: Date): SelectResult;
  /**
   * Si lo que decían esas entradas cuando se decidió sigue valiendo ahora: la promoción no
   * venció, es el mismo día y no pasó la hora de apertura ni la de cierre de un horario citado.
   */
  stillHolds(keys: readonly string[], decidedAt: Date, now: Date): boolean;
  /** El texto aprobado entero de una entrada que escribe el código (una oferta, con su aclaración del precio). */
  approvedText(key: string, at: Date): string | null;
  /** Varios de esos textos en una misma respuesta: la aclaración del precio va una sola vez, al final. */
  joinApproved(texts: readonly string[]): string;
}
