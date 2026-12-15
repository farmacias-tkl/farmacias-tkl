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
import { branchAddressText } from "./branch-address";
import { matchBranch, type KnownBranch } from "./branch-question";
import { branchLabel, hoursText, type HoursDay } from "./hours-text";
import type { SnapshotMessage } from "./types";

export const SERVICE_ASK_TEXT = "¿Qué sucursal te queda más cómoda para pasar?";
export const SERVICE_PRODUCT_TEXT = "Un compañero del equipo te confirma en breve.";

/** Una fila de la hoja Servicios, de una sucursal que atiende público. */
export interface ServiceRow { key: string; branchId: string; service: string; available: boolean; conditions: string | null; alternativeBranchId: string | null }

export type ServiceKind = "vacunas" | "inyecciones" | "presion";
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const KIND_WORDS: ReadonlyArray<[ServiceKind, RegExp]> = [
  ["vacunas", /(?<!\p{L})vacun\p{L}*/u],
  ["inyecciones", /(?<!\p{L})inyec\p{L}*/u],
  ["presion", /(?<!\p{L})presion(?!\p{L})/u],
];
/** De cuál de los tres servicios es ese nombre de la hoja. `null`: es otro servicio, y sigue el camino de siempre. */
export function serviceKindOf(name: string): ServiceKind | null {
  const found = KIND_WORDS.filter(([, rx]) => rx.test(fold(name)));
  return found.length === 1 ? found[0][0] : null;
}

export interface AskedService { kind: ServiceKind; rows: ServiceRow[] }

/**
 * Por cuál de los tres servicios pregunta ese texto. Tiene que nombrar uno solo, y en la hoja
 * tiene que haber un solo servicio de esa clase (dos nombres distintos no se eligen).
 */
export function serviceAsked(text: string, rows: readonly ServiceRow[]): AskedService | null {
  const said = fold(text);
  const kinds = KIND_WORDS.filter(([, rx]) => rx.test(said)).map(([kind]) => kind);
  if (kinds.length !== 1) return null;
  const mine = rows.filter((r) => serviceKindOf(r.service) === kinds[0]);
  const names = new Set(mine.map((r) => fold(r.service).replace(/\s+/g, " ").trim()));
  if (names.size !== 1) return null;
  return { kind: kinds[0], rows: mine };
}

// ── Un medicamento o producto puntual para aplicar ──────────────────────────────────────

const APPLY = "aplic[a-z]+|coloc[a-z]+|inyect[a-z]+|pon(?:en|es|e|er|drian)|pinch[a-z]+";
/** "¿me lo aplican?", "lo compré en otro lado", "tengo la ampolla": habla de un producto que ya tiene o nombra. */
const HAS_IT = new RegExp(`(?<![a-z])(?:me (?:lo|la|los|las) (?:${APPLY})|(?:lo|la|los|las) (?:compre|consegui)|compre en otr[oa]|ya (?:lo|la|los|las) (?:compre|tengo)`
  + `|(?:tengo|traigo|llevo|compre) (?:el|la|los|las|un|una|mi|mis) (?:ampollas?|medicamentos?|medicacion|remedios?|inyeccion(?:es)?|inyectables?|vacunas?|jeringas?))(?![a-z])`);
const APPLIES_SOMETHING = new RegExp(`(?<![a-z])(?:${APPLY})(?![a-z])((?:\\s+[a-z0-9]+){1,3})`, "g");
const ARTICLES = new Set(["el", "la", "los", "las", "un", "una", "unos", "unas", "mi", "mis", "este", "esta", "ese", "esa", "esto", "eso", "algun", "alguna"]);
/** Después del verbo, esto no es un producto: un lugar, un momento, o el servicio mismo. */
const NOT_A_PRODUCT = /^(?:en|a|al|de|del|por|para|con|sin|hoy|manana|ahi|aca|alla|tambien|todavia|ya|los|las|que|y|o|si|no|algo|ustedes|uds|cualquier|cualquiera|todos|todas|vacun[a-z]*|inyec[a-z]*|presion|medicacion|medicaciones|medicamentos?|remedios?|ampollas?|sabados?|domingos?|lunes|martes|miercoles|jueves|viernes|feriados?)$/;

/**
 * ¿Pregunta si le aplican un medicamento o producto puntual? `inServices`: el modelo leyó la
 * consulta como de servicios; ahí alcanza con que nombre algo después de "aplican" que no sea
 * el servicio mismo ("¿me aplican Analgésico Inventado?"). Sin eso, solo las frases claras.
 */
export function asksSpecificApplication(text: string, inServices: boolean): boolean {
  const said = fold(text).replace(/[^a-z0-9\s]+/g, " ").replace(/\s+/g, " ");
  if (HAS_IT.test(said)) return true;
  if (!inServices) return false;
  for (const m of said.matchAll(APPLIES_SOMETHING)) {
    const after = m[1].trim().split(" ");
    const object = after.find((w) => !ARTICLES.has(w));
    if (object !== undefined && !NOT_A_PRODUCT.test(object) && after.indexOf(object) <= 1) return true;
  }
  return false;
}

// ── Qué lugar nombra el cliente ─────────────────────────────────────────────────────────

export type Place =
  | { kind: "any" }
  | { kind: "branches"; ids: string[]; by: "name" | "zone" }
  /** Un barrio o una localidad donde no hay sucursal. */
  | { kind: "elsewhere" }
  | { kind: "none" };

export const SERVICE_ANSWER_MAX_CHARS = 80;
const ANY = /(?<![a-z])(?:cualquiera|cualquier (?:sucursal|lado|lugar|farmacia)|(?:me )?da (?:igual|lo mismo)|(?:me )?es (?:igual|lo mismo|indistinto)|la que sea|donde sea|indistinto|no importa|todas)(?![a-z])/;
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
  if (answer && (text.length > SERVICE_ANSWER_MAX_CHARS || /[%$]/.test(text))) return { kind: "none" };
  if (answer && ANY.test(said)) return { kind: "any" };
  if (NOT_A_CHOICE.test(said)) return { kind: "none" };
  // Por el nombre o por la localidad. Una sucursal que se llama como una localidad con varias
  // ("San Miguel") no queda elegida sola: es la zona, con todas las de ahí.
  const found = matchBranch(text, branches);
  const byName = matchBranch(text, branches, true);
  if (found.kind === "one") return { kind: "branches", ids: [found.id], by: byName.kind === "one" && byName.id === found.id ? "name" : "zone" };
  if (found.kind === "several") return { kind: "branches", ids: found.ids, by: "zone" };
  if (!answer || /[?¿]/.test(text)) return { kind: "none" };
  if (SAYS_WHERE.test(said)) return { kind: "elsewhere" };
  // El nombre de un lugar, solo: hasta tres palabras, sin cifras.
  const words = said.split(" ").filter((w) => w !== "" && !["en", "de", "la", "el", "por", "los", "las", "del"].includes(w));
  if (words.length >= 1 && words.length <= 3 && words.every((w) => /^[a-z]+$/.test(w) && !NOT_A_PLACE.has(w))) return { kind: "elsewhere" };
  return { kind: "none" };
}

// ── La pregunta en la conversación ──────────────────────────────────────────────────────

export interface ServiceDialog {
  /** El agente ya hizo la pregunta en esta conversación: no la repite. */
  asked: boolean;
  /** Lo último que hay antes de lo que escribió el cliente es la pregunta, y es de este tramo. */
  pending: boolean;
  /** La consulta original: lo que el cliente había escrito justo antes de la pregunta. */
  query: string;
}

export function readServiceDialog(publicMessages: ReadonlyArray<Pick<SnapshotMessage, "author" | "text"> & { at?: Date | string }>, segmentStart: number | null): ServiceDialog {
  const isAsk = (i: number) => publicMessages[i].author === "agent" && (publicMessages[i].text ?? "").trim() === SERVICE_ASK_TEXT;
  let ask = -1;
  for (let i = publicMessages.length - 1; i >= 0 && ask === -1; i--) if (isAsk(i)) ask = i;
  if (ask === -1) return { asked: false, pending: false, query: "" };
  let lastReply = -1;
  for (let i = publicMessages.length - 1; i >= 0 && lastReply === -1; i--) if (publicMessages[i].author !== "customer") lastReply = i;
  const at = publicMessages[ask].at;
  const inSegment = segmentStart === null || at === undefined || new Date(at).getTime() >= segmentStart;
  const before: string[] = [];
  for (let i = ask - 1; i >= 0 && publicMessages[i].author === "customer"; i--) before.unshift(publicMessages[i].text ?? "");
  return { asked: true, pending: inSegment && lastReply === ask, query: before.join("\n") };
}

// ── La respuesta ────────────────────────────────────────────────────────────────────────

const list = (items: string[]) => (items.length === 1 ? items[0] : `${items.slice(0, -1).join(", ")} y ${items[items.length - 1]}`);
/**
 * Cómo se le dice al cliente, fijo por servicio: el nombre de la hoja puede venir como
 * "Aplicación de vacunas", y "aplicamos aplicación de vacunas" no se dice.
 */
const OFFER: Readonly<Record<ServiceKind, string>> = { vacunas: "aplicamos vacunas", inyecciones: "aplicamos inyecciones", presion: "tomamos la presión" };
const offer = (service: AskedService) => OFFER[service.kind];
const capital = (text: string) => text.charAt(0).toLocaleUpperCase("es") + text.slice(1);

export interface ServiceAnswerInput {
  service: AskedService;
  place: Exclude<Place, { kind: "none" }>;
  /** Las sucursales que atienden público, con un nombre que se puede escribir. */
  branches: readonly KnownBranch[];
  address(branchId: string): { address: string; locality: string | null } | null;
  hoursToday(branchId: string): { key: string; day: HoursDay } | null;
  /** El largo de una respuesta. Una zona con muchas sucursales no entra con la dirección y el horario de cada una: van solo los nombres. */
  maxChars?: number;
}
export interface ServiceAnswer { text: string; usedKeys: string[]; usedBranchIds: string[] }

/** El texto de la respuesta. `null`: con lo cargado no se puede afirmar nada, y pasa a una persona. */
export function serviceAnswer(input: ServiceAnswerInput): ServiceAnswer | null {
  const { service, place, branches } = input;
  const branchOf = new Map(branches.map((b) => [b.id, b]));
  const rowOf = new Map(service.rows.filter((r) => branchOf.has(r.branchId)).map((r) => [r.branchId, r]));
  const offering = branches.filter((b) => rowOf.get(b.id)?.available === true);
  if (offering.length === 0) return null;
  const label = (id: string) => branchLabel((branchOf.get(id) as KnownBranch).name);
  const usedKeys = new Set<string>();
  const usedBranches = new Set<string>();
  const conditions = new Set<string>();
  const cite = (id: string) => {
    usedBranches.add(id);
    const row = rowOf.get(id);
    if (row) { usedKeys.add(row.key); if (row.available && row.conditions !== null && row.conditions.trim() !== "") conditions.add(row.conditions.trim()); }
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
  const everywhere = () => { offering.forEach((b) => cite(b.id)); return `en ${list(offering.map((b) => label(b.id)))}, en el horario de cada sucursal.`; };
  const sentences: string[] = [];
  if (place.kind === "any" || place.kind === "elsewhere") sentences.push(`${capital(offer(service))} ${everywhere()}`);
  else if (place.by === "name" && place.ids.length === 1) {
    const id = place.ids[0];
    const row = rowOf.get(id);
    // Sin fila para esa sucursal no se sabe: no se dice ni que sí ni que no.
    if (!branchOf.has(id) || !row) return null;
    cite(id);
    if (row.available) sentences.push(`Sí, en ${label(id)} ${offer(service)}.`, ...details(id, false));
    else {
      sentences.push(`En ${label(id)} no ${offer(service)}.`);
      const alternative = row.alternativeBranchId !== null && rowOf.get(row.alternativeBranchId)?.available === true ? row.alternativeBranchId : null;
      if (alternative !== null) { cite(alternative); sentences.push(`Te recomendamos ${label(alternative)}.`, ...details(alternative, true)); }
      else sentences.push(`Sí ${everywhere()}`);
    }
  } else {
    const there = place.ids.filter((id) => rowOf.get(id)?.available === true);
    if (there.length === 0) sentences.push(`En esa zona no ${offer(service)}.`, `Sí ${everywhere()}`);
    else {
      there.forEach(cite);
      const full = [`${capital(offer(service))} en ${list(there.map(label))}.`, ...there.flatMap((id) => details(id, true))];
      const fits = input.maxChars === undefined || [...full, ...conditions].join(" ").length <= input.maxChars;
      if (fits) sentences.push(...full);
      else {
        // No entra: los nombres, en el horario de cada una. Lo que se había citado de más se saca.
        for (const key of [...usedKeys]) if (!key.startsWith("servicios/")) usedKeys.delete(key);
        sentences.push(`${capital(offer(service))} en ${list(there.map(label))}, en el horario de cada sucursal.`);
      }
    }
  }
  // Las condiciones de la hoja, tal cual, al final.
  return { text: [...sentences, ...conditions].join(" "), usedKeys: [...usedKeys].sort(), usedBranchIds: [...usedBranches].sort() };
}
