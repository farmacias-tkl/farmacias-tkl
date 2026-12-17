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
}

const word = (source: string) => new RegExp(`(?<![\\p{L}\\p{Nd}])(?:${source})(?![\\p{L}\\p{Nd}])`, "iu");
const ASKS_NAME = word("nombre de (?:la|tu|su) (?:obra social|prepaga|cobertura)");
const SAYS_PRIVATE = word("particular|sin (?:obra social|cobertura|prepaga)|no tengo (?:obra social|prepaga|cobertura)");
const SAYS_UNSURE = word("no s[eé]|ni idea|no (?:me )?(?:acuerdo|recuerdo)");
/** Dice que tiene, sin decir cuál. */
const SAYS_COVERED = /^\s*(?:(?:tengo|es|con|la|mi)\s+)*(?:obra\s+social|prepaga|cobertura(?:\s+m[eé]dica)?|s[ií]|tengo)[\s.!]*$/iu;

/** Habla de la receta o del pedido: no es el nombre de una obra social. */
const OTHER_MATTER = word("recetas?|fotos?|imagen|adjunt\\p{L}+|credencial|(?:te|les?) (?:paso|mando|env[ií]o)|ah[ií] (?:va|te)|quiero|necesito|quisiera");
const NAMES_ONE = word("tengo|obra social|prepaga|es");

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
  + "(?:(?:yo\\s+)?(?:tengo|uso|es|soy de|con)\\s+)?(?:(?:la|mi)\\s+(?:obra social|prepaga|cobertura)(?:\\s+(?:es|se llama))?[\\s:]+)?(?:(?:la|el)\\s+)?", "iu");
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
      masked = /^\s*obra\s+social\s+(?:del?|de\s+l[ao]s?)\s*$/iu.test(masked.slice(0, at)) ? raw : span;
    }
  }
  const text = masked.replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim().replace(LEAD, "").replace(TAIL, "").trim();
  if (!/^[\p{L}\p{Nd}][\p{L}\p{Nd} .,'’&+/()-]{1,79}$/u.test(text) || !/\p{L}{2}/u.test(text)) return null;
  if ((text.match(/\p{Nd}/gu)?.length ?? 0) > 4 || text.split(" ").length > 10 || word("no").test(text) || OTHER_MATTER.test(text) || leakCodes(text).length > 0) return null;
  return text;
}

/** Lee, en orden, lo que contestó cuando le preguntaron por la obra social y lo que nombró en otra parte. */
export function readInsurers(messages: readonly SnapshotMessage[], insurers: readonly KnowledgeInsurer[], config: PiiFilterConfig): InsurersRead {
  const names = shortNames(insurers);
  const result: InsurersRead = { ids: [], written: null, isPrivate: false };
  const visible = messages.filter((m) => !m.isInternalNote && m.author !== "unknown");
  const add = (ids: readonly string[]) => { result.ids = [...new Set([...result.ids, ...ids])]; };
  for (let i = 0; i < visible.length;) {
    const asked = i > 0 && visible[i - 1].author !== "customer" ? visible[i - 1].text ?? "" : "";
    if (visible[i].author !== "customer") { i++; continue; }
    const reply: SnapshotMessage[] = [];
    while (i < visible.length && visible[i].author === "customer") reply.push(visible[i++]);
    const text = reply.flatMap((m) => (m.text === null || m.text.trim() === "" ? [] : [m.text.trim()])).join(" ").slice(0, REPLY_CHARS);
    const gaveName = ASKS_NAME.test(asked);
    if (!gaveName) {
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
        const ids = idsIn(words, names);
        if (ids.length > 0) add(ids); else result.written = { text: showable(words, config) };
      }
      continue;
    }
    if (text === "") { result.written = { text: null }; continue; }
    result.isPrivate = SAYS_PRIVATE.test(text);
    if (result.isPrivate || SAYS_UNSURE.test(text) || SAYS_COVERED.test(text) || isClosingOnly(text)) continue;
    let seen;
    try { seen = filterConversation([{ ...reply[0], text, attachment: null }], config); } catch { result.written = { text: null }; continue; }
    const ids = idsIn(text, names);
    // Escrita como en la lista (o un programa): ya la reconoció el filtro.
    if (ids.length > 0) { add(ids); result.written = null; }
    else if (seen.insurerIds.length > 0) result.written = null;
    else if (!seen.unlistedProgram) result.written = { text: showable(text, config) };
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
  hasPrescription: boolean;
  /** Lo que se muestra si no se sabe la cobertura. */
  pending: string;
}

/** La cobertura del pedido, en palabras. Nunca se omite si la indicó, y si no, se dice. */
export function coverageLine(c: CoverageLine): string {
  const base = c.value === null ? c.pending : c.value === "obra_social" ? "obra social" : "particular";
  const wrote = c.written === null ? "escribió algo que no está en la lista; ver la conversación" : `escribió: ${c.written}; no está en la lista`;
  if (c.names.length > 0) return `${base} (nombró: ${c.names.join(" / ")})${c.unlisted ? ` — también ${wrote}` : ""}`;
  if (c.value === "obra_social") return `${base} (${c.unlisted ? wrote : c.hasPrescription ? "no la indicó; ver receta" : "no la indicó"})`;
  return c.unlisted ? `${base} — también ${wrote}` : base;
}
