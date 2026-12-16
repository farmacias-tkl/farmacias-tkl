/**
 * La pregunta por la sucursal (Dirección/Supervisión, 12/12).
 *
 * Cuando la consulta depende de una sucursal y no se sabe cuál es, el agente pregunta UNA vez,
 * con un texto fijo del código, en vez de derivar. Lo que el cliente contesta lo lee el código:
 * el nombre de una sucursal, o su localidad ("la de Munro"), con o sin acentos y con una letra
 * de más o de menos. Si la localidad tiene más de una sucursal, pregunta una vez más, solo entre
 * esas. Si la respuesta no identifica una sucursal, deriva.
 *
 * No se guarda nada: que ya preguntó, y qué le contestaron, sale de la conversación. La pregunta
 * se reconoce por su comienzo, que es fijo.
 *
 * PURO.
 */
import { branchesAsSentences, type ListedBranch } from "./branch-list";
import type { SnapshotMessage } from "./types";

/** El texto del 16/12: la lista va agrupada por zona (branch-list.ts). */
export const ASK_BRANCH_START = "¿Por qué sucursal consultás?";
/** El de antes: sigue en las conversaciones ya empezadas, y se lee igual. */
export const OLD_ASK_BRANCH_START = "¿De qué sucursal? Tenemos";
export const ASK_BRANCH_AMONG_START = "¿Cuál de ellas? Tenemos";

export interface KnownBranch {
  id: string; name: string; locality: string | null;
  /** Los barrios cercanos de la hoja Direcciones (15/12): nombran la zona igual que la localidad. */
  neighborhoods?: readonly string[];
}

/** "TKL Centro", venga el nombre con o sin "TKL" adelante. */
const tkl = (name: string) => `TKL ${name.trim().replace(/^tkl\s+/i, "")}`;
const list = (items: string[]) => (items.length === 1 ? items[0] : `${items.slice(0, -1).join(", ")} y ${items[items.length - 1]}`);

/** Una sola pregunta, sin otra al lado. */
export const askBranchText = (branches: readonly ListedBranch[]) => `${ASK_BRANCH_START} ${branchesAsSentences(branches)}`;
export const askBranchAmongText = (names: readonly string[]) => `${ASK_BRANCH_AMONG_START} ${list(names.map(tkl))}.`;

// La pregunta es el mensaje entero del agente: la misma frase citada adentro de otro texto no lo es.
const ASK_STARTS = [ASK_BRANCH_START, OLD_ASK_BRANCH_START];
const isAsk = (text: string | null) => text !== null && ASK_STARTS.some((start) => text.trimStart().startsWith(start));
const isAskAmong = (text: string | null) => text !== null && text.trimStart().startsWith(ASK_BRANCH_AMONG_START);

/** Una respuesta más larga que esto, o que trae otra pregunta, es más que el nombre de una sucursal: la lee una persona. */
export const BRANCH_ANSWER_MAX_CHARS = 80;
/** Con más palabras que estas, la respuesta dice algo más que la sucursal. */
export const BRANCH_ANSWER_MAX_WORDS = 8;
/** "No la de Rosal", "la otra", "menos esa": nombra una sucursal sin elegirla. Y un porcentaje o un importe es otra consulta. */
const NOT_A_CHOICE = /(?<!\p{L})(?:no|ni|tampoco|menos|salvo|excepto|otra|otro|pero)(?!\p{L})/iu;
const ANOTHER_MATTER = /[%$]/;
/**
 * La respuesta sin sus preguntas: "Rosal, ¿y mañana?" deja "Rosal,". La sucursal se lee solo de
 * ahí: nombrada adentro de una pregunta ("¿Rosal abre mañana?") no está elegida. Una pregunta
 * sin el signo de apertura va desde la coma, el punto o el renglón anterior.
 */
const outsideQuestions = (text: string) => text.replace(/¿[^?]*\?+/g, " ").replace(/[^,.;\n]*\?/g, " ").replace(/¿[\s\S]*/, " ");
// Copiar la pregunta del agente (que nombra a todas) no es elegir.
const isPlainAnswer = (text: string) => text.length <= BRANCH_ANSWER_MAX_CHARS && ![...ASK_STARTS, ASK_BRANCH_AMONG_START].some((start) => text.includes(start)) && !ANOTHER_MATTER.test(text)
  // La negación se mira en lo que elige: "Rosal, ¿no abren los domingos?" eligió Rosal; "No la de Rosal, ¿abren mañana?" no.
  && !NOT_A_CHOICE.test(outsideQuestions(text)) && words(outsideQuestions(text)).length <= BRANCH_ANSWER_MAX_WORDS;

/** Sin acentos, en minúsculas, y solo letras y números. */
const words = (text: string): string[] => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().split(/[^\p{L}\p{Nd}]+/u).filter((w) => w !== "");
const nameWords = (name: string) => { const w = words(name); return w[0] === "tkl" ? w.slice(1) : w; };

/**
 * A lo sumo una letra cambiada, de más o de menos. Solo para palabras de cinco letras o más (en
 * las cortas, una letra es otra palabra) y con la misma primera letra ("dentro" no es "Centro").
 */
export function near(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1 || a[0] !== b[0]) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const rest = (s: string, from: number) => s.slice(from);
  return a.length === b.length ? rest(a, i + 1) === rest(b, i + 1) : a.length > b.length ? rest(a, i + 1) === rest(b, i) : rest(a, i) === rest(b, i + 1);
}
/** ¿Esas palabras están seguidas en el texto? */
function says(text: readonly string[], phrase: readonly string[]): boolean {
  if (phrase.length === 0) return false;
  for (let i = 0; i + phrase.length <= text.length; i++) if (phrase.every((w, k) => near(text[i + k], w))) return true;
  return false;
}

export type BranchMatch = { kind: "one"; id: string } | { kind: "several"; ids: string[] } | { kind: "none" };

/**
 * Qué sucursal nombra ese texto. Por el nombre o por la localidad. Si el nombre de una sucursal
 * es también el de una localidad con varias ("San Miguel"), no alcanza para elegirla: son varias.
 * `byNameOnly`: al elegir entre las que ya se le ofrecieron, la localidad no dice nada nuevo.
 */
export function matchBranch(text: string, branches: readonly KnownBranch[], byNameOnly = false): BranchMatch {
  const said = words(text);
  const mentioned = branches.filter((b) => says(said, nameWords(b.name)));
  // "Centro Norte" nombra a Centro Norte, no también a Centro: gana el nombre más largo que lo contiene.
  const named = mentioned.filter((b) => !mentioned.some((o) => o !== b && nameWords(o.name).length > nameWords(b.name).length && says(nameWords(o.name), nameWords(b.name))));
  if (byNameOnly) return named.length === 1 ? { kind: "one", id: named[0].id } : named.length > 1 ? { kind: "several", ids: named.map((b) => b.id).sort() } : { kind: "none" };
  const localities = new Map<string, KnownBranch[]>();
  for (const b of branches) {
    // La localidad y los barrios cercanos: un barrio puede estar en varias sucursales.
    const zones = new Set([b.locality ?? "", ...(b.neighborhoods ?? [])].map((zone) => words(zone).join(" ")).filter((key) => key !== ""));
    for (const key of zones) if (says(said, key.split(" "))) localities.set(key, [...(localities.get(key) ?? []), b]);
  }
  const shared = new Set([...localities].filter(([, group]) => group.length > 1).map(([key]) => key));
  // Un nombre que no se confunde con una localidad de varias sucursales elige esa sucursal.
  const specific = named.filter((b) => !shared.has(nameWords(b.name).join(" ")));
  if (specific.length === 1) return { kind: "one", id: specific[0].id };
  const all = [...new Set([...named, ...[...localities.values()].flat()].map((b) => b.id))].sort();
  return all.length === 1 ? { kind: "one", id: all[0] } : all.length > 1 ? { kind: "several", ids: all } : { kind: "none" };
}

export interface BranchDialog {
  /** El agente ya hizo la pregunta en esta conversación: no la repite. */
  asked: boolean;
  /** La sucursal que dijo el cliente, si lo que contestó identifica una sola. */
  branchId: string | null;
  /** Contestó con una localidad que tiene varias, y todavía no se le preguntó entre cuáles. */
  among: string[] | null;
  /** Lo último que hay antes de lo que escribió el cliente es una de las dos preguntas. */
  pending: boolean;
  /** El lugar del primer mensaje de la pregunta que está pendiente: lo anterior es la consulta original. */
  pendingFrom: number | null;
}

/** Lo que acompaña al nombre de una sucursal sin decir otra cosa: "en la de…, por favor, gracias". */
const ANSWER_FILLER = new Set([
  "tkl", "la", "el", "en", "de", "del", "a", "al", "sucursal", "farmacia", "local", "es", "esa", "ese", "seria", "por", "favor", "porfa", "gracias", "muchas", "hola", "buenas",
  "buen", "dia", "dias", "tardes", "noches", "si", "dale", "ok", "listo", "ahi",
]);

/**
 * ¿La respuesta se limita a elegir una sucursal? (revisión del 13/12, A4). Si trae algo más
 * ("…, mejor para mañana"), la consulta original ya no alcanza: se lee el turno completo.
 */
export function answersOnlyBranch(text: string, branches: readonly KnownBranch[]): boolean {
  const known = new Set(branches.flatMap((b) => [...nameWords(b.name), ...(b.locality === null ? [] : words(b.locality))]));
  // Con la misma tolerancia que al reconocer la sucursal: una letra de más no es "algo más".
  return words(text).every((w) => ANSWER_FILLER.has(w) || [...known].some((k) => near(w, k)));
}

/**
 * Qué pasó con la pregunta por la sucursal en esos mensajes públicos, en orden. Lo que el
 * cliente contesta son sus mensajes que siguen a la pregunta, hasta el próximo que no es suyo.
 */
export function readBranchDialog(
  publicMessages: ReadonlyArray<Pick<SnapshotMessage, "author" | "text"> & { at?: Date | string }>,
  branches: readonly KnownBranch[],
  /** Cuándo empezó el tramo actual. Lo que el cliente escribe después de una reapertura no contesta una pregunta del tramo anterior. */
  segmentStart: number | null = null,
): BranchDialog {
  const time = (i: number) => { const at = publicMessages[i].at; return at === undefined ? null : new Date(at).getTime(); };
  const before = (i: number) => { const t = time(i); return segmentStart !== null && t !== null && t < segmentStart; };
  const answerTo = (index: number) => {
    const texts: string[] = [];
    for (let i = index + 1; i < publicMessages.length && publicMessages[i].author === "customer"; i++) {
      if (before(index) && !before(i)) break;
      texts.push(publicMessages[i].text ?? "");
    }
    return texts.join("\n");
  };
  const fromAgent = (i: number) => publicMessages[i].author === "agent";
  let ask = -1;
  for (let i = publicMessages.length - 1; i >= 0 && ask === -1; i--) if (fromAgent(i) && isAsk(publicMessages[i].text)) ask = i;
  // "¿Cuál de ellas?" sola (16/12): el cliente nombró una zona con varias sucursales en su consulta, y se le
  // preguntó entre esas sin la pregunta general antes. Las que se le ofrecieron son las que nombra esa pregunta.
  let alone = -1;
  for (let i = publicMessages.length - 1; i > ask && alone === -1; i--) if (fromAgent(i) && isAskAmong(publicMessages[i].text)) alone = i;
  if (alone !== -1 && ask !== -1) {
    let reply = ask + 1;
    while (reply < alone && publicMessages[reply].author === "customer") reply++;
    if (reply === alone) alone = -1;
  }
  const none: BranchDialog = { asked: false, branchId: null, among: null, pending: false, pendingFrom: null };
  if (ask === -1 && alone === -1) return none;

  let lastReply = -1;
  for (let i = publicMessages.length - 1; i >= 0 && lastReply === -1; i--) if (publicMessages[i].author !== "customer") lastReply = i;
  const read = (text: string, among: readonly KnownBranch[], byNameOnly = false): BranchMatch => {
    if (!isPlainAnswer(text)) return { kind: "none" };
    const chosen = outsideQuestions(text);
    // Si traía una pregunta, lo que queda tiene que ser solo la elección: "Antes iba a Rosal" o "Saben si en Rosal, como ayer" no eligen.
    if (chosen !== text && !answersOnlyBranch(chosen, among)) return { kind: "none" };
    return matchBranch(chosen, among, byNameOnly);
  };
  if (alone !== -1) {
    const offered = matchBranch((publicMessages[alone].text ?? "").slice(ASK_BRANCH_AMONG_START.length), branches, true);
    const ids = offered.kind === "several" ? offered.ids : offered.kind === "one" ? [offered.id] : [];
    const answer = read(answerTo(alone), branches.filter((b) => ids.includes(b.id)), true);
    const pending = !before(alone) && lastReply === alone;
    return { asked: true, branchId: answer.kind === "one" ? answer.id : null, among: null, pending, pendingFrom: pending ? alone : null };
  }
  const first = read(answerTo(ask), branches);
  // La segunda pregunta, si la hubo: el primer mensaje que no es del cliente después de la respuesta.
  let next = ask + 1;
  while (next < publicMessages.length && publicMessages[next].author === "customer") next++;
  const among = next < publicMessages.length && fromAgent(next) && isAskAmong(publicMessages[next].text) ? next : -1;
  const result: BranchDialog = { asked: true, branchId: null, among: null, pending: !before(ask) && (lastReply === ask || (among !== -1 && lastReply === among)), pendingFrom: null };
  if (result.pending) result.pendingFrom = ask;
  if (first.kind === "one") result.branchId = first.id;
  else if (first.kind === "several") {
    if (among === -1) result.among = first.ids;
    else {
      const second = read(answerTo(among), branches.filter((b) => first.ids.includes(b.id)), true);
      if (second.kind === "one") result.branchId = second.id;
    }
  }
  return result;
}
