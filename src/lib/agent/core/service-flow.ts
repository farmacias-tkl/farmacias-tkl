/**
 * Servicios: la pregunta por la sucursal cómoda y la respuesta según la zona (Dirección, 14/12).
 *
 * Vale para los tres servicios de la hoja: vacunas, inyecciones y toma de presión. Cuando la
 * consulta es por uno de ellos y no se sabe la sucursal, el agente pregunta una vez, con un
 * texto fijo, qué sucursal le queda cómoda. Lo que el cliente contesta lo lee el código, y la
 * respuesta también la arma el código, con los datos de la planilla:
 *
 *   - "cualquiera", "me da igual": todas las que tienen el servicio, en el horario de cada una;
 *   - un barrio o localidad con sucursales: las de esa zona que lo tienen, con dirección y horario de hoy;
 *   - una sucursal que lo tiene: sí, y su horario de hoy;
 *   - una sucursal que no lo tiene: lo dice y recomienda la alternativa de la hoja; sin alternativa, lista las que lo tienen;
 *   - un barrio o localidad sin sucursal: todas las que lo tienen;
 *   - otra cosa: pasa a una persona.
 *
 * Las "condiciones" de la hoja van al final de la respuesta, tal cual. Y si el cliente pregunta
 * por un medicamento o producto puntual para aplicar, no se contesta: un texto fijo y a una persona.
 *
 * No se guarda nada: que ya preguntó, y qué le contestaron, sale de la conversación.
 *
 * PURO.
 */
import { addressWithTown, branchAddressText } from "./branch-address";
import { branchesInText, joinNames } from "./branch-list";
import { matchBranch, near as nearWord, type KnownBranch } from "./branch-question";
import { branchLabel, hoursText, hoursTextUnnamed, type HoursDay } from "./hours-text";
import { PLACE_ASKS, type PlaceAsk } from "./geo-place";
import type { SnapshotMessage } from "./types";

export const SERVICE_ASK_TEXT = "¿Qué sucursal te queda más cómoda para pasar?";
/** Contestó con un lugar que no se pudo ubicar (17/12): la localidad, o la calle y la altura. */
export const askServicePlaceText = (ask: PlaceAsk) => `${PLACE_ASKS[ask]} Así te digo qué sucursal te queda más cerca.`;
const SERVICE_PLACE_ASKS: readonly string[] = [askServicePlaceText("locality"), askServicePlaceText("street")];
/** Con esto empieza el aviso del producto puntual, en horario y fuera de horario: sirve para no repetirlo. */
export const SERVICE_PRODUCT_START = "Un compañero del equipo te confirma";
export const SERVICE_PRODUCT_TEXT = `${SERVICE_PRODUCT_START} en breve.`;

/** Una fila de la hoja Servicios, de una sucursal que atiende público. */
export interface ServiceRow {
  key: string; branchId: string; service: string; available: boolean; conditions: string | null; alternativeBranchId: string | null;
  /** La hoja le pone días y horarios propios, distintos de "en el horario de la sucursal": el horario de la sucursal no lo contesta. */
  ownSchedule?: boolean;
}
/** ¿Esa celda de "días y horarios" dice otra cosa que el horario de la sucursal? */
export function isOwnSchedule(cell: string | null): boolean {
  if (cell === null || cell.trim() === "") return false;
  return !/^en (?:el|los) horarios? de (?:la|cada) sucursal$/.test(fold(cell).replace(/[^a-z\s]+/g, " ").replace(/\s+/g, " ").trim());
}

export type ServiceKind = "vacunas" | "inyecciones" | "presion";
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** Con qué palabras lo pide el cliente. */
const KIND_WORDS: ReadonlyArray<[ServiceKind, RegExp]> = [
  ["vacunas", /(?<!\p{L})vacun\p{L}*/u],
  ["inyecciones", /(?<!\p{L})inyec\p{L}*/u],
  ["presion", /(?<!\p{L})(?:presion|tension)(?!\p{L})/u],
];
/** Con qué nombres puede estar en la hoja. "Venta de vacunas" es otra cosa: no alcanza con que nombre la palabra. */
const KIND_NAMES: ReadonlyArray<[ServiceKind, RegExp]> = [
  ["vacunas", /^(?:(?:aplicacion|colocacion) de )?vacunas?$|^vacunacion$|^vacunatorio$/],
  ["inyecciones", /^(?:(?:aplicacion|colocacion) de )?(?:inyecciones|inyectables)$/],
  ["presion", /^(?:toma|control|medicion) de (?:la )?(?:presion|tension)(?: arterial)?$/],
];
/** De cuál de los tres servicios es ese nombre de la hoja. `null`: es otro servicio, y sigue el camino de siempre. */
export function serviceKindOf(name: string): ServiceKind | null {
  const plain = fold(name).replace(/[^a-z0-9\s]+/g, " ").replace(/\s+/g, " ").trim();
  return KIND_NAMES.find(([, rx]) => rx.test(plain))?.[0] ?? null;
}
/** Un trámite alrededor del servicio (el carnet, un certificado) no es el servicio. */
const PAPERWORK = /(?<!\p{L})(?:carnets?|certificad\p{L}*|constancias?|copias?|libretas?|comprobantes?|facturas?)(?!\p{L})/u;

export interface AskedService { kind: ServiceKind; rows: ServiceRow[] }

/** "¿Dan certificados de vacunas?": un trámite sobre el servicio, no el servicio. */
export const asksPaperwork = (text: string): boolean => PAPERWORK.test(fold(text));
/** Pregunta con un verbo si lo hacen ("¿aplican vacunas?"), y no por el producto, el precio o un turno ("¿tienen stock de vacunas?"). */
export const asksIfDone = (text: string): boolean => {
  const said = fold(text);
  return /(?<!\p{L})(?:aplic\p{L}*|coloc\p{L}*|inyect(?:an|ar|arme)|pon(?:en|er|erme|es)|dan|toma(?:n|r|rme)|mid(?:en|an)|medir|control(?:an|ar|arme)|hac(?:en|er|es)|realiz\p{L}*)(?!\p{L})/u.test(said)
    && !/(?<!\p{L})(?:stock|descuent\p{L}*|promo\p{L}*|queda\p{L}*|precio\p{L}*|cuanto\p{L}*|cuesta\p{L}*|sale|valor|turnos?|vend\p{L}*|compr\p{L}*|consegu\p{L}*|entr(?:o|aron)|llegaron)(?!\p{L})/u.test(said);
};

/** En este orden se los nombra: "aplicamos inyecciones y vacunas". */
const KIND_ORDER: readonly ServiceKind[] = ["inyecciones", "vacunas", "presion"];
/** Preguntar por "aplicaciones" sin decir cuál es preguntar por estos dos. */
export const APPLICATION_KINDS: readonly ServiceKind[] = ["inyecciones", "vacunas"];

/**
 * Las filas de la hoja de esos servicios. Para cada clase tiene que haber un solo servicio (dos
 * filas de la misma clase para una sucursal no se eligen). `null`: de ninguno hay dato, o falta
 * el de alguno que se preguntó por su nombre.
 */
export function servicesOf(kinds: readonly ServiceKind[], rows: readonly ServiceRow[], general = false): AskedService[] | null {
  const wanted = KIND_ORDER.filter((kind) => kinds.includes(kind));
  const found = wanted.flatMap((kind) => {
    const mine = rows.filter((r) => serviceKindOf(r.service) === kind);
    return mine.length === 0 || new Set(mine.map((r) => r.branchId)).size !== mine.length ? [] : [{ kind, rows: mine }];
  });
  return found.length === 0 || (!general && found.length < wanted.length) ? null : found;
}

/** "Aplicaciones", "¿me pueden aplicar?", sin decir qué. */
const APPLICATIONS = /(?<!\p{L})aplic(?:acion(?:es)?|an|ar|arme|arse|a)(?!\p{L})/u;

export interface ServicesAsked { services: AskedService[]; general: boolean }
/**
 * Por cuáles de los tres servicios pregunta ese texto, leído por palabras. Es el RESGUARDO para
 * cuando falla la clasificación (16/12): normalmente el servicio lo dice el modelo, eligiendo de
 * la lista que arma el código con la hoja.
 */
export function servicesAsked(text: string, rows: readonly ServiceRow[]): ServicesAsked | null {
  const said = fold(text);
  if (PAPERWORK.test(said)) return null;
  const kinds = KIND_WORDS.filter(([, rx]) => rx.test(said)).map(([kind]) => kind);
  const general = kinds.length === 0 && APPLICATIONS.test(said);
  const services = servicesOf(general ? APPLICATION_KINDS : kinds, rows, general);
  return services === null ? null : { services, general };
}

// ── Un medicamento o producto puntual para aplicar ──────────────────────────────────────

const APPLY = "aplic[a-z]+|coloc[a-z]+|inyect[a-z]+|pon(?:en|es|e|er|drian)|pinch[a-z]+";
/** "¿me lo aplican?", "lo compré en otro lado", "tengo la ampolla": habla de un producto que ya tiene o nombra. */
const HAS_IT = new RegExp(`(?<![a-z])(?:me (?:lo|la|los|las) (?:${APPLY})|(?:lo|la|los|las) (?:compre|consegui)|compre en otr[oa]|ya (?:lo|la|los|las) (?:compre|tengo)`
  + `|(?:tengo|traigo|llevo|compre) (?:el|la|los|las|un|una|mi|mis) (?:ampollas?|medicamentos?|medicacion|remedios?|inyeccion(?:es)?|inyectables?|vacunas?|jeringas?))(?![a-z])`);
const ARTICLES = new Set(["el", "la", "los", "las", "un", "una", "unos", "unas", "mi", "mis", "este", "esta", "ese", "esa", "esto", "eso", "algun", "alguna"]);
/** Después del verbo, esto no es un producto: un lugar, un momento, o el servicio mismo. */
const SERVICE_WORD = /^(?:vacun[a-z]*|inyec[a-z]*|ampollas?)$/;
const WHEN = /^(?:lunes|martes|miercoles|jueves|viernes|sabados?|domingos?|feriados?|manana|tarde|noche|hoy|dia|dias|semana|fin|\d+)$/;
const NOT_A_PRODUCT = /^(?:en|a|al|de|del|por|para|con|sin|hoy|manana|ahi|aca|alla|tambien|todavia|ya|los|las|que|y|o|si|no|algo|ustedes|uds|cualquier|cualquiera|todos|todas|vacun[a-z]*|inyec[a-z]*|presion|medicacion|medicaciones|medicamentos?|remedios?|ampollas?|sabados?|domingos?|lunes|martes|miercoles|jueves|viernes|feriados?)$/;

/**
 * ¿Pregunta si le aplican un medicamento o producto puntual? `inServices`: el modelo leyó la
 * consulta como de servicios; ahí alcanza con que nombre algo después de "aplican" que no sea
 * el servicio mismo ("¿me aplican Analgésico Inventado?"). Sin eso, solo las frases claras.
 */
export function asksSpecificApplication(text: string, inServices: boolean): boolean {
  const said = fold(text).replace(/[^a-z0-9\s]+/g, " ").replace(/\s+/g, " ");
  // "Lo compré" solo no alcanza: tiene que hablar de aplicarlo, o la consulta ser de servicios.
  if (HAS_IT.test(said)) return inServices || new RegExp(`(?<![a-z])(?:${APPLY})(?![a-z])`).test(said);
  if (!inServices) return false;
  for (const m of said.matchAll(new RegExp(`(?<![a-z])(?:${APPLY})(?![a-z])((?:\\s+[a-z0-9]+){1,5})`, "g"))) {
    const after = m[1].trim().split(" ").filter((w) => !ARTICLES.has(w));
    // "¿Hacen aplicaciones de X?": lo que se aplica viene después del "de".
    const of = /^aplicacion(?:es)?$/.test(m[0].trim().split(" ")[0]) && /^(?:de|del)$/.test(after[0] ?? "");
    if (of && after[1] !== undefined && !NOT_A_PRODUCT.test(after[1]) && !WHEN.test(after[1])) return true;
    const object = after[0];
    if (object === undefined) continue;
    if (!NOT_A_PRODUCT.test(object)) return true;
    // "La vacuna antigripal", "la inyección de Producto Ficticio", "vacunas contra la gripe": dice cuál.
    if (!SERVICE_WORD.test(object) || after.length < 2) continue;
    const next = after[1];
    if (/^(?:de|del|para|contra)$/.test(next)) { if (after[2] !== undefined && !WHEN.test(after[2])) return true; continue; }
    if (!NOT_A_PRODUCT.test(next) && !WHEN.test(next)) return true;
  }
  return false;
}

// ── Qué lugar nombra el cliente ─────────────────────────────────────────────────────────

export type Place =
  | { kind: "any" }
  | { kind: "branches"; ids: string[]; by: "name" | "zone" }
  /** Las más cercanas al lugar que dio el cliente, según el servicio de mapas (15/12). Una, o dos si están casi igual de cerca. */
  | { kind: "nearest"; ids: string[] }
  /** Un barrio o una localidad donde no hay sucursal. */
  | { kind: "elsewhere" }
  | { kind: "none" };

export const SERVICE_ANSWER_MAX_CHARS = 80;
const ANY = /(?<![a-z])(?:cualquiera|cualquier (?:sucursal|lado|lugar|farmacia)|(?:me )?da (?:igual|lo mismo)|(?:me )?es (?:igual|lo mismo|indistinto)|la que sea|donde sea|indistinto|no importa|todas|(?:no tengo|sin) preferencia)(?![a-z])/;
/** "Cualquiera menos…": no es cualquiera. */
const EXCEPT = /(?<![a-z])(?:menos|salvo|excepto|pero)(?![a-z])/;
/** Lo que acompaña al lugar sin decir otra cosa. */
const PLACE_FILLER = new Set(["vivo", "estoy", "trabajo", "ando", "soy", "me", "queda", "quedo", "mas", "comoda", "comodo", "cerca", "cerquita", "zona", "barrio", "localidad", "por", "ahi", "aca", "yo", "mejor", "prefiero", "seria", "creo", "que", "y", "o",
  "tkl", "la", "el", "los", "las", "en", "de", "del", "a", "al", "sucursal", "farmacia", "local", "es", "esa", "ese", "favor", "porfa", "gracias", "muchas", "hola", "buenas", "buen", "dia", "dias", "tardes", "noches", "si", "dale", "ok", "listo"]);
/** Con estas palabras, dos o tres palabras sueltas no son el nombre de un lugar. */
const NOT_A_PLACE_WORD = /^(?:me|te|se|le|lo|nos|mi|tu|su|un|una|es|esta|estan|fue|hay|tengo|tiene|tienen|quiero|necesito|puedo|pueden|quedo|pague|pago|abonado|abonada|cobraron|cobro|doble|ahogo|duele|dolor|mal|ayuda|urgencia|reclamo|problema|receta|envio|turno|como|cuando|cuanto|donde|porque|ahora|ya|hoy|manana|nada|todo|algo|mucho|poco|bien|igual)$/;
/** "No la de Rosal", "la otra": nombra un lugar sin elegirlo. Un importe o un porcentaje es otra consulta. */
const NOT_A_CHOICE = /(?<![a-z])(?:no|ni|tampoco|menos|salvo|excepto|otra|otro|pero)(?![a-z])/;
/** "Vivo en…", "estoy por…", "zona de…": dice dónde está. */
const SAYS_WHERE = /(?<![a-z])(?:(?:vivo|estoy|trabajo|ando|paro|me queda|quedo) (?:en|por|cerca)|soy de|cerca de|zona|barrio|localidad|por (?:el|la|los|las) )(?![a-z])/;
/** Lo que no es el nombre de un lugar aunque venga solo. */
const NOT_A_PLACE = new Set(["si", "ok", "oka", "okey", "dale", "listo", "gracias", "muchas", "hola", "buenas", "buen", "dia", "tardes", "noches", "bueno", "perfecto", "genial", "claro", "nose", "se", "ya", "pague", "pago",
  "urgente", "ahora", "hoy", "manana", "despues", "luego", "nada", "nadie", "alguien", "vos", "ustedes", "depende", "ninguna", "ninguno", "pedido", "precio", "precios"]);

/**
 * Qué lugar nombra. `answer`: es la respuesta a la pregunta del agente, y ahí también valen
 * "cualquiera" y un barrio donde no hay sucursal. En la consulta original solo vale una sucursal
 * o una zona nombradas: lo demás todavía no dice dónde.
 */
export function readPlace(text: string, branches: readonly KnownBranch[], answer: boolean): Place {
  const said = fold(text).replace(/[^a-z0-9\s]+/g, " ").replace(/\s+/g, " ").trim();
  // La respuesta es solo el lugar: con otra pregunta al lado, la lee una persona.
  if (answer && (text.length > SERVICE_ANSWER_MAX_CHARS || /[%$?¿]/.test(text))) return { kind: "none" };
  if (answer && ANY.test(said)) return EXCEPT.test(said) || matchBranch(text, branches).kind !== "none" ? { kind: "none" } : { kind: "any" };
  if (NOT_A_CHOICE.test(said)) return { kind: "none" };
  const known = new Set(branches.flatMap((b) => [b.name, b.locality ?? "", ...(b.neighborhoods ?? [])]).flatMap((n) => fold(n).split(/[^a-z0-9]+/)).filter((w) => w !== ""));
  // Con la misma tolerancia con la que se reconoce el nombre.
  const near = (w: string) => known.has(w) || [...known].some((k) => nearWord(k, w));
  /** ¿No dice nada más que el lugar? */
  const onlyPlace = () => said.split(" ").every((w) => w === "" || PLACE_FILLER.has(w) || near(w));
  // Por el nombre o por la localidad. Una sucursal que se llama como una localidad con varias
  // ("San Miguel") no queda elegida sola: es la zona, con todas las de ahí.
  const found = matchBranch(text, branches);
  if (found.kind !== "none" && answer && !onlyPlace()) return { kind: "none" };
  if (found.kind === "one") return { kind: "branches", ids: [found.id], by: matchBranch(text, branches.filter((b) => b.id === found.id), true).kind === "one" ? "name" : "zone" };
  if (found.kind === "several") return { kind: "branches", ids: found.ids, by: "zone" };
  if (!answer) return { kind: "none" };
  // Un barrio o una localidad donde no hay sucursal: dice dónde está ("vivo en…"), o es el nombre solo, de hasta tres palabras.
  const words = said.split(" ").filter((w) => w !== "" && !PLACE_FILLER.has(w));
  if (words.length < 1 || words.length > 3 || !words.every((w) => /^[a-z]{3,}$/.test(w) && !NOT_A_PLACE.has(w) && !NOT_A_PLACE_WORD.test(w))) return { kind: "none" };
  return SAYS_WHERE.test(said) || said.split(" ").length <= 3 ? { kind: "elsewhere" } : { kind: "none" };
}

// ── La pregunta en la conversación ──────────────────────────────────────────────────────

export interface ServiceDialog {
  /** El agente ya hizo la pregunta en esta conversación: no la repite. */
  asked: boolean;
  /** Lo último que hay antes de lo que escribió el cliente es la pregunta, y es de este tramo. */
  pending: boolean;
  /** La consulta original: lo que el cliente había escrito justo antes de la pregunta. */
  query: string;
  /** Lo que el cliente contestó a la pregunta en este tramo, ya atendido: el lugar que eligió vale para otra consulta de servicios. */
  chosen: string;
  /** El lugar de la pregunta que está pendiente: la consulta original es lo de antes. */
  pendingFrom: number | null;
}

export function readServiceDialog(publicMessages: ReadonlyArray<Pick<SnapshotMessage, "author" | "text"> & { at?: Date | string }>, segmentStart: number | null): ServiceDialog {
  const isAsk = (i: number) => publicMessages[i].author === "agent" && (publicMessages[i].text ?? "").trim() === SERVICE_ASK_TEXT;
  const isPlaceAsk = (i: number) => publicMessages[i].author === "agent" && SERVICE_PLACE_ASKS.includes((publicMessages[i].text ?? "").trim());
  let ask = -1;
  for (let i = publicMessages.length - 1; i >= 0 && ask === -1; i--) if (isAsk(i) || isPlaceAsk(i)) ask = i;
  // La pregunta por el lugar sigue a la de la sucursal: la consulta original es la de antes de la primera.
  let origin = ask;
  while (origin > 0 && !isAsk(origin) && (isPlaceAsk(origin) || publicMessages[origin].author === "customer")) origin--;
  if (origin >= 0 && !isAsk(origin)) origin = ask;
  if (ask === -1) return { asked: false, pending: false, query: "", chosen: "", pendingFrom: null };
  let lastReply = -1;
  for (let i = publicMessages.length - 1; i >= 0 && lastReply === -1; i--) if (publicMessages[i].author !== "customer") lastReply = i;
  const at = publicMessages[ask].at;
  const inSegment = segmentStart === null || at === undefined || new Date(at).getTime() >= segmentStart;
  const before: string[] = [];
  for (let i = origin - 1; i >= 0 && publicMessages[i].author === "customer"; i--) before.unshift(publicMessages[i].text ?? "");
  const after: string[] = [];
  let end = ask + 1;
  for (; end < publicMessages.length && publicMessages[end].author === "customer"; end++) after.push(publicMessages[end].text ?? "");
  // Vale si después de lo que contestó hubo una respuesta: si no, todavía está pendiente.
  const answered = inSegment && end < publicMessages.length;
  const pending = inSegment && lastReply === ask;
  return { asked: true, pending, pendingFrom: pending ? origin : null, query: before.join("\n"), chosen: answered ? after.join("\n") : "" };
}

// ── La respuesta ────────────────────────────────────────────────────────────────────────

const list = (items: readonly string[], last = "y") => joinNames(items, last);
/**
 * Cómo se le dice al cliente, fijo por servicio: el nombre de la hoja puede venir como
 * "Aplicación de vacunas", y "aplicamos aplicación de vacunas" no se dice. Con varios, van juntos:
 * "aplicamos inyecciones y vacunas".
 */
function offerText(services: readonly AskedService[], last: "y" | "ni" = "y"): string {
  const applied = services.filter((s) => s.kind !== "presion").map((s) => s.kind);
  const parts = [...(applied.length > 0 ? [`aplicamos ${list(applied, last)}`] : []), ...(services.some((s) => s.kind === "presion") ? ["tomamos la presión"] : [])];
  return parts.join(` ${last} `);
}
const capital = (text: string) => text.charAt(0).toLocaleUpperCase("es") + text.slice(1);

const KIND_LABEL: Readonly<Record<ServiceKind, string>> = { vacunas: "Vacunas", inyecciones: "Inyecciones", presion: "Toma de presión" };
/**
 * Las condiciones de esas filas, para el final de una respuesta general. Si todas dicen lo
 * mismo va una vez, tal cual; si son de servicios distintos, cada una con el suyo.
 */
export function serviceConditions(rows: readonly ServiceRow[]): string {
  const byKind = new Map<ServiceKind, Set<string>>();
  for (const row of rows) {
    const kind = serviceKindOf(row.service);
    const text = row.conditions?.trim() ?? "";
    if (kind === null || !row.available || text === "") continue;
    byKind.set(kind, (byKind.get(kind) ?? new Set()).add(text));
  }
  const distinct = new Set([...byKind.values()].flatMap((texts) => [...texts]));
  if (distinct.size <= 1) return [...distinct].join("");
  return [...byKind].map(([kind, texts]) => `${KIND_LABEL[kind]}: ${[...texts].join(" ")}`).join(" ");
}

export interface ServiceAnswerInput {
  /** Uno, o varios que el cliente preguntó juntos. */
  services: readonly AskedService[];
  /** Preguntó por "aplicaciones" sin decir cuál: si de uno no hay dato, se contesta lo que se sabe del otro. */
  general: boolean;
  place: Exclude<Place, { kind: "none" }>;
  /** Las sucursales que atienden público, con un nombre que se puede escribir. */
  branches: readonly KnownBranch[];
  /** El conocimiento tiene todas las sucursales activas: sin eso no se dice "todas". */
  allKnown: boolean;
  address(branchId: string): { address: string; locality: string | null } | null;
  hoursToday(branchId: string): { key: string; day: HoursDay } | null;
  /** El largo de una respuesta. Una zona con muchas sucursales no entra con la dirección y el horario de cada una: van solo los nombres. */
  maxChars?: number;
}
export interface ServiceAnswer {
  text: string;
  /** La parte del texto que viene de la columna "condiciones": la escribió una persona, y se controla aparte. */
  conditions: string;
  usedKeys: string[];
  usedBranchIds: string[];
  /** El texto dice "todas": si aparece una sucursal nueva, deja de valer. */
  all: boolean;
}

/** Con menos sucursales que estas, se las nombra: "todas menos una" dice poco. */
const MIN_FOR_ALL = 3;
/** Hasta cuántas se nombran como las que no ("en todas menos TKL X y TKL Z"). */
const MAX_EXCEPT = 2;

interface Part { sentences: string[]; keys: Set<string>; branchIds: Set<string>; conditions: Map<ServiceKind, Map<string, string>>; all: boolean }

/** El texto de la respuesta. `null`: con lo cargado no se puede afirmar nada, y pasa a una persona. */
export function serviceAnswer(input: ServiceAnswerInput): ServiceAnswer | null {
  const label = (id: string) => branchLabel(input.branches.find((b) => b.id === id)?.name ?? "");
  const conditionsOf = (parts: readonly Part[]): string => {
    const kinds = parts.flatMap((p) => [...p.conditions]).map(([kind, byBranch]) => {
      // Si todas dicen lo mismo, va una vez, tal cual. Si difieren, cada una con su sucursal.
      const distinct = new Set([...byBranch.values()].filter((text) => text !== ""));
      const single = distinct.size === 1;
      const text = distinct.size <= 1 ? [...distinct].join("") : [...byBranch].filter(([, t]) => t !== "").map(([id, t]) => `En ${label(id)}: ${t}`).join(" ");
      return { kind, text, single };
    });
    const said = kinds.filter((k) => k.text !== "");
    // Una sola condición en toda la respuesta va tal cual, sin "Inyecciones:" adelante (16/12).
    if (kinds.length <= 1 || (said.every((k) => k.single) && new Set(said.map((k) => k.text)).size <= 1)) return said[0]?.text ?? "";
    return said.map((k) => `${KIND_LABEL[k.kind]}: ${k.text}`).join(" ");
  };
  // Juntos, si en cada sucursal están todos o no está ninguno. Si no, cada servicio con lo suyo.
  const sameIn = (ids: readonly string[]) => ids.every((id) => {
    const found = input.services.map((s) => s.rows.find((r) => r.branchId === id));
    return found.every((r) => r === undefined) || (found.every((r) => r !== undefined) && new Set(found.map((r) => r?.available)).size === 1);
  });
  // Si la sucursal o la zona por la que pregunta los tiene, lo que pase en las otras no cambia la respuesta.
  const asked = "ids" in input.place ? input.place.ids : [];
  const offered = asked.some((id) => input.services.every((s) => s.rows.some((r) => r.branchId === id && r.available)));
  const together = sameIn(offered ? asked : input.branches.map((b) => b.id));
  const groups = together ? [input.services] : input.services.map((s) => [s]);
  const parts = groups.map((services) => servicePart(services, input, (p) => conditionsOf([p])));
  if (parts.some((p) => p === null) && !(input.general && parts.some((p) => p !== null))) return null;
  const said = parts.filter((p): p is Part => p !== null);
  const conditions = conditionsOf(said);
  // Una oración repetida (el horario de la misma sucursal) va una vez.
  const sentences = [...new Set(said.flatMap((p) => p.sentences))];
  return {
    text: [...sentences, ...(conditions === "" ? [] : [conditions])].join(" "), conditions,
    usedKeys: [...new Set(said.flatMap((p) => [...p.keys]))].sort(), usedBranchIds: [...new Set(said.flatMap((p) => [...p.branchIds]))].sort(), all: said.some((p) => p.all),
  };
}

/** Lo que se dice de esos servicios, que en cada sucursal están todos o ninguno. */
function servicePart(services: readonly AskedService[], input: ServiceAnswerInput, conditionsText: (part: Part) => string): Part | null {
  const { place, branches } = input;
  const branchOf = new Map(branches.map((b) => [b.id, b]));
  const rowsOf = (id: string) => (branchOf.has(id) ? services.flatMap((s) => s.rows.filter((r) => r.branchId === id)) : []);
  /** `undefined`: no hay fila, no se sabe. */
  const available = (id: string): boolean | undefined => rowsOf(id)[0]?.available;
  const offering = branches.filter((b) => available(b.id) === true);
  if (offering.length === 0) return null;
  const label = (id: string) => branchLabel((branchOf.get(id) as KnownBranch).name);
  const part: Part = { sentences: [], keys: new Set(), branchIds: new Set(), conditions: new Map(services.map((s) => [s.kind, new Map<string, string>()])), all: false };
  const { sentences, keys: usedKeys } = part;
  const offers = offerText(services), offersNot = offerText(services, "ni");
  /** Alguna de las que se nombran tiene días y horarios propios para el servicio. */
  let ownSchedule = false;
  const cite = (id: string) => {
    part.branchIds.add(id);
    for (const row of rowsOf(id)) {
      usedKeys.add(row.key);
      if (!row.available) continue;
      part.conditions.get(serviceKindOf(row.service) as ServiceKind)?.set(id, row.conditions === null ? "" : row.conditions.trim());
      ownSchedule ||= row.ownSchedule === true;
    }
  };
  /** "TKL X queda en…" y "Hoy TKL X abre…", con lo que haya cargado. */
  const details = (id: string, withAddress: boolean): string[] => {
    const out: string[] = [];
    const address = withAddress ? input.address(id) : null;
    if (address !== null) { out.push(branchAddressText((branchOf.get(id) as KnownBranch).name, address.address, address.locality)); usedKeys.add(`sucursales/${id}`); }
    const hours = input.hoursToday(id);
    if (hours !== null) { out.push(hoursText(hours.day, (branchOf.get(id) as KnownBranch).name)); usedKeys.add(hours.key); }
    return out;
  };
  /**
   * Dónde está el servicio. Si la hoja dice que no en una o dos, se nombran esas (16/12): "en todas
   * nuestras sucursales menos TKL X". Una sin fila no es un "no": ahí van los nombres. `already`: las
   * que el texto ya dijo que no lo tienen.
   */
  const everywhere = (already: readonly string[] = []) => {
    offering.forEach((b) => cite(b.id));
    const others = branches.filter((b) => available(b.id) !== true);
    const named = others.filter((b) => !already.includes(b.id));
    if (input.allKnown && offering.length >= MIN_FOR_ALL && named.length <= MAX_EXCEPT && others.every((b) => available(b.id) === false)) {
      others.forEach((b) => cite(b.id));
      part.all = true;
      return `${already.length > 0 ? "en todas las demás" : "en todas nuestras sucursales"}${named.length > 0 ? ` menos ${list(named.map((b) => label(b.id)))}` : ""}, en el horario de cada sucursal.`;
    }
    return `${branchesInText(offering, branches)}, en el horario de cada sucursal.`;
  };
  if (place.kind === "any" || place.kind === "elsewhere") sentences.push(`${capital(offers)} ${everywhere()}`);
  else if (place.kind === "nearest") {
    const near = place.ids.filter((id) => available(id) === true);
    if (near.length === 0) return null;
    near.forEach(cite);
    sentences.push(near.length === 1 ? `La sucursal más cercana donde ${offers} es ${label(near[0])}.` : `Las sucursales más cercanas donde ${offers} son ${list(near.map(label))}.`, ...near.flatMap((id) => details(id, true)));
  } else if (place.by === "name" && place.ids.length === 1) {
    const id = place.ids[0];
    // Sin fila para esa sucursal no se sabe: no se dice ni que sí ni que no.
    if (available(id) === undefined) return null;
    cite(id);
    if (available(id)) sentences.push(`Sí, en ${label(id)} ${offers}.`, ...details(id, false));
    else {
      sentences.push(`En ${label(id)} no ${offersNot}.`);
      const alternative = rowsOf(id).map((r) => r.alternativeBranchId).find((other) => other !== null && available(other) === true) ?? null;
      if (alternative !== null) {
        // El nombre va una sola vez (16/12): "Te recomendamos TKL X, en Calle 100 (Localidad). Hoy abre de 8:30 a 20:30."
        cite(alternative);
        const address = input.address(alternative);
        const hours = input.hoursToday(alternative);
        if (address !== null) usedKeys.add(`sucursales/${alternative}`);
        if (hours !== null) usedKeys.add(hours.key);
        sentences.push(`Te recomendamos ${label(alternative)}${address === null ? "" : `, en ${addressWithTown(address.address, address.locality)}`}.`, ...(hours === null ? [] : [hoursTextUnnamed(hours.day)]));
      } else sentences.push(`Sí ${everywhere([id])}`);
    }
  } else {
    const there = place.ids.filter((id) => available(id) === true);
    // "En esa zona no": solo si todas las de la zona tienen su fila con "no". Si de alguna no hay fila, no se sabe.
    if (there.length === 0 && place.ids.every((id) => available(id) === false)) sentences.push(`En esa zona no ${offersNot}.`, `Sí ${everywhere(place.ids)}`);
    else if (there.length === 0) sentences.push(`${capital(offers)} ${everywhere()}`);
    else {
      there.forEach(cite);
      const full = [`${capital(offers)} en ${list(there.map(label))}.`, ...there.flatMap((id) => details(id, true))];
      const fits = input.maxChars === undefined || [...full, conditionsText(part)].join(" ").length <= input.maxChars;
      if (fits) sentences.push(...full);
      else {
        // No entra: los nombres, en el horario de cada una. Lo que se había citado de más se saca.
        for (const key of [...usedKeys]) if (!key.startsWith("servicios/")) usedKeys.delete(key);
        sentences.push(`${capital(offers)} en ${list(there.map(label))}, en el horario de cada sucursal.`);
      }
    }
  }
  // Con días y horarios propios, ni "hoy abre de…" ni "en el horario de cada sucursal" son ciertos: lo contesta una persona.
  return ownSchedule ? null : part;
}
