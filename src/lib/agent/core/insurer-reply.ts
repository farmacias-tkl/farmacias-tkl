/**
 * Compuerta 15: qué se le dice al cliente sobre una obra social, según cómo va a recibir el
 * pedido. Definido por Dirección (07/12). El agente nunca dice que una obra social no se trabaja:
 * o confirma, u ofrece dónde sí, o deriva.
 *
 *   Retiro en una sucursal   se mira esa sucursal. Si la trabaja, se confirma nombrándola. Si
 *                            no, y otras sí, se ofrecen esas para retirar. Si ninguna, deriva.
 *   Envío a domicilio        sin nombrar sucursales. Se miran las sucursales de despacho (dato
 *                            de la planilla). Si alguna la trabaja, se confirma. Si no, deriva.
 *                            Vale también si antes hizo una consulta y recibió un "sí": no se
 *                            rechaza la venta, la sigue un operador.
 *   Consulta sin pedido      el cliente pregunta si se atiende, sin pedir retiro ni envío. Se
 *                            miran todas las sucursales que atienden público. Si alguna la
 *                            trabaja, se responde nombrando cuáles, o "todas". Si ninguna, deriva.
 *   Fuera de la lista        el aviso de que se va a revisar, y deriva. El aviso agradece la
 *                            consulta o, si el cliente está haciendo un pedido, el pedido (11/12).
 *   No se sabe cuál de las tres   (hay un pedido en curso sin modalidad) deriva.
 *
 * PROGRAMAS DE LABORATORIO (bonos y programas de descuento; Dirección y Supervisión, 11/12).
 * Están cargados en la misma lista, marcados como programa. Se confirman con otro texto, que no
 * nombra la sucursal ni dice de cuánto es el descuento: lo valida el operador al armar el pedido.
 * Como están en todas las sucursales, no hace falta saber si es retiro o envío: sin modalidad se
 * mira como una consulta. Si la sucursal de retiro no lo tiene, vale la misma regla de ofrecer
 * las otras.
 *
 * Los nombres de la sucursal y de la obra social los inserta el código; el modelo no participa.
 * Los textos son los aprobados: no se cambian sin aprobación.
 *
 * PURO.
 */
import type { KnowledgeSource } from "./model";
import type { OrderMode } from "./types";

export type InsurerTemplate = "INSURER_ACCEPTED_PICKUP" | "INSURER_OTHER_BRANCHES" | "INSURER_ACCEPTED_DELIVERY" | "INSURER_ACCEPTED_CHAIN" | "PROGRAM_ACCEPTED" | "INSURER_UNDER_REVIEW" | "INSURER_UNDER_REVIEW_ORDER";

/** Retiro, envío, o una consulta sin pedido. `null`: no se sabe cuál de las tres. */
export type InsurerMode = OrderMode | "inquiry";

export type InsurerDeriveReason =
  /** Falta un dato para decidir: la obra social, la sucursal, su fila, las sucursales de despacho o un nombre. */
  | "INSURER_NO_DATA"
  /** Suspendida, o no se trabaja donde el cliente la necesita ni en ningún otro lado que se pueda ofrecer. */
  | "INSURER_NOT_ACCEPTED"
  | "INSURER_MODE_UNKNOWN";

export type InsurerOutcome =
  /** `named`: las sucursales cuyo nombre figura en el texto. `all`: el texto dice "todas nuestras sucursales". */
  | { ok: true; template: Exclude<InsurerTemplate, "INSURER_UNDER_REVIEW" | "INSURER_UNDER_REVIEW_ORDER">; text: string; branchIds: string[]; named: string[]; all: boolean }
  | { ok: false; reason: InsurerDeriveReason };

const UNDER_REVIEW = "Vamos a revisar si podemos atender tu obra social y te respondemos a la brevedad.";
/** Consulta sin pedido. */
export const INSURER_UNDER_REVIEW_TEXT = `Gracias por tu consulta. ${UNDER_REVIEW}`;
/** El cliente está haciendo un pedido, para retirar o con envío. */
export const INSURER_UNDER_REVIEW_ORDER_TEXT = `Gracias por tu pedido. ${UNDER_REVIEW}`;
const OPERATOR_CONFIRMS = "Un operador te confirma la cobertura de tu receta.";

/** "TKL Centro", venga el nombre con o sin "TKL" adelante. */
const tkl = (name: string) => `TKL ${name.trim().replace(/^tkl\s+/i, "")}`;
const list = (items: string[], last = "o") => (items.length === 1 ? items[0] : `${items.slice(0, -1).join(", ")} ${last} ${items[items.length - 1]}`);

export const insurerTexts = {
  pickup: (branch: string, insurer: string) => `Sí, en ${tkl(branch)} trabajamos con ${insurer}. ${OPERATOR_CONFIRMS}`,
  otherBranches: (branches: string[], insurer: string) =>
    `Con ${insurer} podés retirar en ${list(branches.map(tkl))}. ${branches.length === 1 ? "¿Te queda cómodo?" : "¿Alguna te queda cómoda?"}`,
  delivery: (insurer: string) => `Sí, trabajamos con ${insurer}. ${OPERATOR_CONFIRMS}`,
  someBranches: (branches: string[], insurer: string) => `Sí, trabajamos con ${insurer} en ${list(branches.map(tkl), "y")}.`,
  allBranches: (insurer: string) => `Sí, trabajamos con ${insurer} en todas nuestras sucursales.`,
};

const PROGRAM_VALIDATES = "Al armar tu pedido validamos el descuento y te lo confirmamos.";
export const programTexts = {
  accepted: (program: string) => `Sí, trabajamos con ${program}. ${PROGRAM_VALIDATES}`,
  someBranches: (branches: string[], program: string) => `Sí, trabajamos con ${program} en ${list(branches.map(tkl), "y")}. ${PROGRAM_VALIDATES}`,
};

/**
 * Un nombre que el código va a poner en una respuesta. Lo cargó una persona: tiene que ser un
 * nombre y nada más. Sin signos raros, con pocos dígitos y sin la palabra "no".
 */
export function isPlainName(name: string): boolean {
  const text = name.trim();
  if (!/^[\p{L}\p{Nd} .'’-]{1,60}$/u.test(text) || (text.match(/\p{Nd}/gu)?.length ?? 0) > 4 || /(?<!\p{L})no(?!\p{L})/iu.test(text)) return false;
  // Un nombre, no una frase: pocas palabras, y un punto solo después de una abreviatura ("Av.", "Sta.", "O.S.").
  if (text.split(/\s+/).length > 6) return false;
  return !/\p{L}{4,}\./u.test(text);
}

export interface InsurerContext {
  knowledge: KnowledgeSource;
  mode: InsurerMode | null;
  /** La sucursal de retiro. */
  branchId: string | null;
  /**
   * Nombre de cada sucursal, por su id. Lo pasa quien llama, con TODAS las sucursales activas:
   * el conocimiento no tiene los nombres, y puede no tener una sucursal que quedó sin cargar.
   */
  branchNames: Readonly<Record<string, string>>;
}

export function insurerOutcome(insurerId: string, c: InsurerContext): InsurerOutcome {
  if (c.knowledge.insurers.find((i) => i.id === insurerId)?.kind !== "programa") return coverageOutcome(insurerId, c);
  // Un programa: las mismas comprobaciones, y sin modalidad se mira como una consulta.
  const outcome = coverageOutcome(insurerId, { ...c, mode: c.mode ?? "inquiry" });
  // Si la sucursal de retiro no lo tiene, se ofrecen las otras, con el mismo texto.
  if (!outcome.ok || outcome.template === "INSURER_OTHER_BRANCHES") return outcome;
  const name = c.knowledge.insurerDisplayName(insurerId) as string;
  // En una consulta, si no están todas, se dice en cuáles.
  if (outcome.template === "INSURER_ACCEPTED_CHAIN" && !outcome.all) {
    return { ...outcome, template: "PROGRAM_ACCEPTED", text: programTexts.someBranches(outcome.named.map((id) => c.branchNames[id]), name) };
  }
  // El texto no nombra ninguna sucursal ni dice "todas": no depende de sus nombres.
  return { ...outcome, template: "PROGRAM_ACCEPTED", text: programTexts.accepted(name), named: [], all: false };
}

function coverageOutcome(insurerId: string, c: InsurerContext): InsurerOutcome {
  const insurer = c.knowledge.insurers.find((i) => i.id === insurerId);
  const name = c.knowledge.insurerDisplayName(insurerId);
  if (!insurer || !name || !isPlainName(name)) return { ok: false, reason: "INSURER_NO_DATA" };
  // La suspendida manda sobre cualquier sucursal.
  if (insurer.status !== "se_trabaja") return { ok: false, reason: "INSURER_NOT_ACCEPTED" };
  if (c.mode === null) return { ok: false, reason: "INSURER_MODE_UNKNOWN" };
  const branchName = (id: string) => (Object.hasOwn(c.branchNames, id) && isPlainName(String(c.branchNames[id])) ? c.branchNames[id] : null);

  if (c.mode === "inquiry") {
    const all = c.knowledge.publicBranchIds;
    if (all.length === 0) return { ok: false, reason: "INSURER_NO_DATA" };
    const states = all.map((id) => c.knowledge.insurerAtBranch(insurerId, id));
    const accepting = all.filter((_, i) => states[i] === "se_trabaja");
    if (accepting.length === 0) return { ok: false, reason: states.every((state) => state === "no_se_trabaja") ? "INSURER_NOT_ACCEPTED" : "INSURER_NO_DATA" };
    // "Todas" se dice solo si el conocimiento tiene todas las sucursales que conoce quien llama:
    // una que quedó sin cargar en la planilla no está comprobada.
    // Sin esa lista no se puede saber si están todas: no se dice.
    const known = Object.keys(c.branchNames);
    const complete = known.length > 0 && known.every((id) => c.knowledge.allBranchIds.includes(id));
    if (complete && accepting.length === all.length) {
      return { ok: true, template: "INSURER_ACCEPTED_CHAIN", text: insurerTexts.allBranches(name), branchIds: accepting, named: [], all: true };
    }
    const names = accepting.map(branchName);
    if (names.some((n) => n === null)) return { ok: false, reason: "INSURER_NO_DATA" };
    return { ok: true, template: "INSURER_ACCEPTED_CHAIN", text: insurerTexts.someBranches(names as string[], name), branchIds: accepting, named: accepting, all: false };
  }

  if (c.mode === "delivery") {
    const dispatch = c.knowledge.dispatchBranchIds;
    if (dispatch.length === 0) return { ok: false, reason: "INSURER_NO_DATA" };
    const states = dispatch.map((id) => c.knowledge.insurerAtBranch(insurerId, id));
    const accepting = dispatch.filter((_, i) => states[i] === "se_trabaja");
    if (accepting.length > 0) return { ok: true, template: "INSURER_ACCEPTED_DELIVERY", text: insurerTexts.delivery(name), branchIds: accepting, named: [], all: false };
    return { ok: false, reason: states.every((state) => state === "no_se_trabaja") ? "INSURER_NOT_ACCEPTED" : "INSURER_NO_DATA" };
  }

  if (c.branchId === null) return { ok: false, reason: "INSURER_NO_DATA" };
  const here = c.knowledge.insurerAtBranch(insurerId, c.branchId);
  if (here === "sin_dato") return { ok: false, reason: "INSURER_NO_DATA" };
  if (here === "se_trabaja") {
    const own = branchName(c.branchId);
    if (own === null) return { ok: false, reason: "INSURER_NO_DATA" };
    return { ok: true, template: "INSURER_ACCEPTED_PICKUP", text: insurerTexts.pickup(own, name), branchIds: [c.branchId], named: [c.branchId], all: false };
  }
  const others = c.knowledge.branchesAccepting(insurerId).filter((id) => id !== c.branchId);
  if (others.length === 0) return { ok: false, reason: "INSURER_NOT_ACCEPTED" };
  const names = others.map(branchName);
  if (names.some((n) => n === null)) return { ok: false, reason: "INSURER_NO_DATA" };
  return { ok: true, template: "INSURER_OTHER_BRANCHES", text: insurerTexts.otherBranches(names as string[], name), branchIds: others, named: others, all: false };
}
