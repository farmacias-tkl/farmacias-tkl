/**
 * Qué obra social escribió el cliente, para el resumen del pedido (Dirección, 17/12).
 *
 * El filtro de datos personales reconoce una obra social si está escrita como en la planilla. Acá
 * se completa lo que hace falta para el operador:
 *
 *   - la respuesta cuando el menú pide el nombre ("indícame el nombre de la Obra Social:");
 *   - el nombre corto: "OSIN" es "OSIN (ex IOSIN)", y "Ospi pintores", "OSPI (Pintores)";
 *   - lo que escribió y no está en la lista, tal cual, para que no se pierda.
 *
 * Esto es solo para la nota interna: no cambia lo que recibe el modelo ni lo que se le contesta al
 * cliente. Un texto con forma de dato personal, o que no parece un nombre, no se copia: la nota
 * manda a leer la conversación. PURO.
 */
import { leakCodes } from "./final-check";
import { isClosingOnly } from "./closing";
import type { KnowledgeInsurer } from "./model";
import { DEFAULT_COVERAGE_QUESTIONS, PLACEHOLDER_LABELS, filterConversation, readSafeText, type CoverageState, type PiiFilterConfig } from "./pii-filter";
import { compiled } from "./text-rules";
import type { SnapshotMessage } from "./types";

export interface InsurersRead {
  /** Las de la lista que se reconocen por su nombre corto. */
  ids: string[];
  /** Lo último que escribió y no está en la lista. `text` en `null`: contestó algo que no se puede copiar. */
  written: { text: string | null } | null;
  /** Cuando el menú le pidió el nombre, contestó que es particular. */
  isPrivate: boolean;
  /** La que el menú mostró como registrada ("Tus datos son: … Obra social: …"). `text` en `null`: no se puede copiar. */
  registered: { text: string | null } | null;
}

const word = (source: string) => new RegExp(`(?<![\\p{L}\\p{Nd}])(?:${source})(?![\\p{L}\\p{Nd}])`, "iu");
const ASKS_NAME = word("nombre de (?:la|tu|su) (?:obra social|prepaga|cobertura)");
const SAYS_PRIVATE = word("particular|sin (?:obra social|cobertura|prepaga)|no tengo (?:obra social|prepaga|cobertura)");
/** "No soy particular, tengo OSIN": niega que lo sea. */
const DENIES_PRIVATE = word("no (?:soy|es|voy|pago|lo (?:pago|abono))(?: de forma)? particular");
const SAYS_UNSURE = word("no s[eé]|ni idea|no (?:me )?(?:acuerdo|recuerdo)");
/** Dice que tiene, sin decir cuál. */
const SAYS_COVERED = /^\s*(?:(?:tengo|es|con|la|mi)\s+)*(?:obra\s+social|prepaga|cobertura(?:\s+m[eé]dica)?|s[ií]|tengo)[\s.!]*$/iu;

/** Habla de la receta o del pedido: no es el nombre de una obra social. */
const OTHER_MATTER = word("recetas?|fotos?|imagen|adjunt\\p{L}+|credencial|(?:te|les?) (?:paso|mando|env[ií]o)|ah[ií] (?:va|te)|quiero|necesito|quisiera");
const NAMES_ONE = word("tengo|obra social|prepaga|es");

/** Los datos que el menú ya tenía de ese cliente, uno por renglón. */
const REGISTERED = /^\s*Tus datos son:[\s\S]*?^[*_\s]*Obra social:[*_]*[ \t]*([^\r\n]*)/imu;
/** El menú no tenía ninguna. */
const NONE_REGISTERED = word("ningun[ao]|sin datos?|no (?:tiene|posee|informad[ao]|registrad[ao]|corresponde)|null|undefined");
/** Un número de afiliado pegado al nombre: "(af. 1234)", o cuatro cifras o más. Un plan ("210") queda. */
const MEMBER_NUMBER = /\(?\s*(?:(?:n[°ºro.]*\s*(?:de\s+)?)?(?:afiliad[oa]|af|soci[oa]|credencial)\b[.:\s]*[\d/ .-]+|(?:(?<!\p{L})n[°ºro.]*\s*)?\d[\d/.-]{3,})\s*\)?/giu;

const REPLY_CHARS = 500;
const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{Nd}]+/gu, " ").trim();
const INSURER_MARK = `[${PLACEHOLDER_LABELS.OBRA_SOCIAL}]`;

/** Los nombres de cada obra social, sin signos: el entero, lo de antes de los paréntesis y lo de adentro. Uno que sirve para dos no cuenta. */
function shortNames(insurers: readonly KnowledgeInsurer[]): Array<{ id: string; name: string }> {
  const owner = new Map<string, string | null>();
  for (const insurer of insurers) {
    if (insurer.kind === "programa") continue;
    const parts = /^([^()]+)\(([^()]+)\)\s*$/u.exec(insurer.names[0] ?? "");
    for (const raw of [...insurer.names, ...(parts === null ? [] : [parts[1], parts[2].replace(/^\s*ex\s+/iu, "")])]) {
      const name = fold(raw);
      if (name.replace(/ /g, "").length < 3) continue;
      owner.set(name, owner.has(name) && owner.get(name) !== insurer.id ? null : insurer.id);
    }
  }
  return [...owner].flatMap(([name, id]) => (id === null ? [] : [{ id, name }])).sort((a, b) => b.name.length - a.name.length);
}

function idsIn(text: string, names: ReadonlyArray<{ id: string; name: string }>): string[] {
  let rest = ` ${fold(text)} `;
  const found = new Set<string>();
  for (const { id, name } of names) if (rest.includes(` ${name} `)) { found.add(id); rest = rest.replace(` ${name} `, " | "); }
  if (found.size > 0) return [...found];
  // Escrito todo junto, o con el número del plan pegado: "marsano", "OSIN210".
  const joined = fold(text).replace(/ /g, "").replace(/\d+$/, "");
  return names.filter((n) => n.name.replace(/ /g, "") === joined).slice(0, 1).map((n) => n.id);
}

const LEAD = new RegExp("^(?:(?:hola|buenas|buen d[ií]a|buenos d[ií]as|buenas tardes|buenas noches|s[ií]|ok|dale)[\\s,.!:]+)*"
  + "(?:(?:yo|ahora|tambi[eé]n)\\s+)*(?:(?:tengo|uso|es|soy de|con)\\s+)?(?:(?:la|mi)\\s+(?:obra social|prepaga|cobertura)(?:\\s+(?:es|se llama))?[\\s:]+)?(?:(?:la|el)\\s+)?", "iu");
const TAIL = /[\s,.!]*(?:(?:muchas\s+)?gracias|por favor|porfa)?[\s,.!]*$/iu;

/** El nombre, listo para la nota. `null`: no parece un nombre, o tiene forma de dato personal. */
function showable(raw: string, config: PiiFilterConfig): string | null {
  const alone = (text: string) => readSafeText(filterConversation([{ id: "x", author: "customer", isInternalNote: false, at: new Date(0), text, attachment: null }], config).messages[0]?.text ?? ("" as never));
  let masked: string;
  try { masked = alone(raw); } catch { return null; }
  // "la obra social Zafiro": el filtro tapa el nombre. Es lo que hay entre lo de antes y lo de después de la marca.
  const at = masked.indexOf(INSURER_MARK);
  if (at !== -1 && masked.indexOf("[", at + 1) === -1 && masked.indexOf("[") === at) {
    const tail = masked.length - at - INSURER_MARK.length;
    const span = raw.slice(at, raw.length - tail);
    if (raw.startsWith(masked.slice(0, at)) && raw.endsWith(masked.slice(at + INSURER_MARK.length)) && span.trim() !== "") {
      // "Obra Social de Torneros" es el nombre entero.
      const whole = /^\s*obra\s+social\s+(?:del?|de\s+l[ao]s?)\s*$/iu.test(masked.slice(0, at));
      // Lo que estaba tapado se vuelve a filtrar solo: puede ser el nombre del contacto u otro dato.
      let inner: string;
      try { inner = alone(span); } catch { return null; }
      masked = whole && !inner.includes("[") ? raw : inner;
    }
  }
  const text = masked.replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim().replace(LEAD, "").replace(TAIL, "").trim();
  return isCopyable(text) ? text : null;
}

/** ¿Se puede escribir en la nota? Corto, con forma de nombre y sin forma de dato personal. También se mira en una ficha que vuelve de afuera. */
export function isCopyable(text: string): boolean {
  return /^[\p{L}\p{Nd}][\p{L}\p{Nd} .,'’&+/()-]{1,79}$/u.test(text) && /\p{L}{2}/u.test(text) && (text.match(/\p{Nd}/gu)?.length ?? 0) <= 4 && text.split(" ").length <= 10
    && !word("no").test(text) && !OTHER_MATTER.test(text) && leakCodes(text).length === 0;
}

const JOINS = /\s+(?:y|e|pero|ahora|sino|tambi[eé]n)\s+|[,;]\s*|\.\s+/iu;
/** Lo que nombra, sin lo que dice que no tiene; y, además de las de la lista, la que sumó con "y". */
function named(text: string, names: ReadonlyArray<{ id: string; name: string }>): { text: string; ids: string[]; other: string | null } {
  const parts = text.split(JOINS).map((p) => p.trim()).filter((p) => p !== "");
  const own = parts.filter((p) => !/^(?:ya\s+)?no\s/iu.test(p));
  const denied = own.length > 0 && own.length < parts.length && idsIn(text, names).length > 0;
  const said = denied ? own.join(", ") : text;
  const ids = idsIn(said, names);
  if (ids.length === 0) return { text: said, ids, other: null };
  const added = new RegExp("\\s(?:y|e)\\s+(?:tambi[eé]n\\s+)?(?:tengo\\s+)?([^,;]+)$", "iu").exec(said)?.[1] ?? null;
  return { text: said, ids, other: added !== null && idsIn(added, names).length === 0 && idsIn(said.slice(0, said.length - added.length), names).length === ids.length ? added : null };
}

/** Lee, en orden, lo que contestó cuando le preguntaron por la obra social y lo que nombró en otra parte. */
export function readInsurers(messages: readonly SnapshotMessage[], insurers: readonly KnowledgeInsurer[], config: PiiFilterConfig): InsurersRead {
  const names = shortNames(insurers);
  const result: InsurersRead = { ids: [], written: null, isPrivate: false, registered: null };
  const visible = messages.filter((m) => !m.isInternalNote && m.author !== "unknown");
  const add = (ids: readonly string[]) => { result.ids = [...new Set([...result.ids, ...ids])]; };
  for (const m of visible) {
    const name = m.author === "bot" ? REGISTERED.exec(m.text ?? "")?.[1].replace(/[*_]/g, "").replace(MEMBER_NUMBER, " ").trim() : undefined;
    if (name === undefined) continue;
    const raw = REGISTERED.exec(m.text ?? "")?.[1] ?? "";
    if (!/[\p{L}\p{Nd}]/u.test(raw) || SAYS_PRIVATE.test(raw) || NONE_REGISTERED.test(raw)) { result.registered = null; continue; }
    const [id] = idsIn(name, names);
    const listed = id === undefined ? null : insurers.find((o) => o.id === id)?.names[0] ?? null;
    // El de la planilla también se mira: uno que no entra en la nota dejaría la ficha sin poder leerse.
    result.registered = { text: listed !== null ? (isCopyable(listed) ? listed : null) : showable(name, config) };
  }
  for (let i = 0; i < visible.length;) {
    const asked = i > 0 && visible[i - 1].author !== "customer" ? visible[i - 1].text ?? "" : "";
    if (visible[i].author !== "customer") { i++; continue; }
    const reply: SnapshotMessage[] = [];
    while (i < visible.length && visible[i].author === "customer") reply.push(visible[i++]);
    const texts = reply.flatMap((m) => (m.text === null || m.text.trim() === "" ? [] : [m.text.trim().slice(0, REPLY_CHARS)]));
    // El nombre en un mensaje y la receta en otro: se lee el del nombre.
    const naming = texts.filter((t) => !OTHER_MATTER.test(t) || NAMES_ONE.test(t));
    const text = (naming.length > 0 ? naming : texts).join(" ");
    const gaveName = ASKS_NAME.test(asked);
    if (!gaveName) {
      // Al ver los datos que tenía el menú, dijo que ahora es particular.
      if (REGISTERED.test(asked)) result.isPrivate = SAYS_PRIVATE.test(text) && !DENIES_PRIVATE.test(text);
      // Sin que le pidieran el nombre: solo lo que el filtro ve como una obra social que no está en la lista.
      const question: SnapshotMessage[] = DEFAULT_COVERAGE_QUESTIONS.some((q) => compiled(q).test(asked)) ? [{ ...reply[0], id: "q", author: "bot", text: asked, attachment: null }] : [];
      // Contestó con el botón y siguió con la receta o el pedido: eso no es un nombre.
      const said = reply.filter((m) => m.text !== null && !SAYS_COVERED.test(m.text) && !isClosingOnly(m.text) && (!OTHER_MATTER.test(m.text) || NAMES_ONE.test(m.text)));
      const parts = question.length > 0 ? (said.length > 0 ? [said] : []) : said.map((m) => [m]);
      for (const part of parts) {
        let seen;
        try { seen = filterConversation([...question, ...part], config); } catch { continue; }
        if (!seen.unlistedInsurer || seen.unlistedProgram) continue;
        const words = part.map((m) => m.text ?? "").join(" ").trim().slice(0, REPLY_CHARS);
        const { ids, text: mine } = named(words, names);
        if (ids.length > 0) add(ids); else result.written = { text: showable(mine, config) };
      }
      continue;
    }
    if (text === "") { result.written = { text: null }; continue; }
    result.isPrivate = SAYS_PRIVATE.test(text) && !DENIES_PRIVATE.test(text);
    if (result.isPrivate || SAYS_UNSURE.test(text) || SAYS_COVERED.test(text) || isClosingOnly(text)) continue;
    let seen;
    try { seen = filterConversation([{ ...reply[0], text, attachment: null }], config); } catch { result.written = { text: null }; continue; }
    const { ids, other, text: said } = named(text, names);
    // Escrita como en la lista (o un programa): ya la reconoció el filtro.
    if (ids.length > 0) {
      const more = other === null ? null : showable(other, config);
      add(ids);
      result.written = more === null ? null : { text: more };
    }
    else if (seen.insurerIds.length > 0) result.written = null;
    else if (!seen.unlistedProgram) result.written = { text: showable(said, config) };
  }
  return result;
}

export interface CoverageLine {
  value: CoverageState | null;
  /** Los nombres, como están en la lista. */
  names: readonly string[];
  /** Escribió una que no está en la lista. */
  unlisted: boolean;
  /** Cómo la escribió, si se puede copiar. */
  written: string | null;
  /** La que el menú mostró como registrada, si no indicó otra. */
  registered: { text: string | null } | null;
  hasPrescription: boolean;
  /** Es el plan anticonceptivos (plans.ts): se muestra su nombre solo. El cliente no nombró el plan, nombró la obra social. */
  plan?: boolean;
  /** Lo que se muestra si no se sabe la cobertura. */
  pending: string;
}

/** La cobertura del pedido, en palabras. Nunca se omite si la indicó. Si no, la que tenía registrada el menú; y si no hay ninguna, se dice. */
export function coverageLine(c: CoverageLine): string {
  const base = c.value === null ? c.pending : c.value === "obra_social" ? "obra social" : "particular";
  const wrote = c.written === null ? "escribió algo que no está en la lista; ver la conversación" : `escribió: ${c.written}; no está en la lista`;
  if (c.plan === true && c.names.length > 0) return `${c.names.join(" / ")}${c.unlisted ? ` — también ${wrote}` : ""}`;
  if (c.names.length > 0) return `${base} (nombró: ${c.names.join(" / ")})${c.unlisted ? ` — también ${wrote}` : ""}`;
  const registered = c.registered === null ? null : c.registered.text === null ? "registrada en el menú; ver la conversación" : `registrada en el menú: ${c.registered.text}`;
  if (c.value === null && !c.unlisted && registered !== null) return `obra social (${registered})`;
  if (c.value === "obra_social") return `${base} (${c.unlisted ? wrote : registered !== null ? registered : c.hasPrescription ? "no la indicó; ver receta" : "no la indicó"})`;
  return c.unlisted ? `${base} — también ${wrote}` : base;
}
