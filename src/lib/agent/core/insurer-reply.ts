/**
 * Compuerta 15: qué se le dice al cliente sobre una obra social, según cómo va a recibir el
 * pedido. Definido por Dirección (07/12). El agente nunca dice que una obra social no se trabaja:
 * o confirma, u ofrece dónde sí, o deriva.
 *
 *   Retiro en una sucursal   se mira esa sucursal. Si la trabaja, se confirma nombrándola. Si
 *                            no, y otras sí, se ofrecen esas para retirar. Si ninguna, deriva.
 *   Envío a domicilio        sin nombrar sucursales. Se mira la sucursal que despacha a la zona
 *                            del cliente (hoja "Zonas de envío", 17/12). Si la trabaja, se
 *                            confirma; si no, deriva. Sin saber la zona: si la trabajan todas
 *                            las que despachan, se confirma; si ninguna, deriva; si depende de
 *                            la zona, se le pregunta. Sin esa hoja, o en un pedido cuya zona no
 *                            se pudo saber, valen las sucursales de despacho de la hoja Envíos.
 *                            Vale también si antes hizo una consulta y recibió un "sí": no se
 *                            rechaza la venta, la sigue un operador.
 *   Consulta, o sin modalidad   el cliente pregunta si se atiende, o no se sabe todavía si
 *                            retira o es con envío (12/12: no se deriva por eso). Se miran todas
 *                            las sucursales que atienden público. Si alguna la trabaja, se
 *                            responde nombrando cuáles, o "todas". Si ninguna, deriva. Con una
 *                            sucursal elegida, además se dice si esa la trabaja; si no la
 *                            trabaja, se dice dónde sí.
 *   Fuera de la lista        el aviso de que se va a revisar, y deriva. El aviso agradece la
 *                            consulta o, si el cliente está haciendo un pedido, el pedido (11/12).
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
import { branchesInText } from "./branch-list";
import { askDeliveryZoneText } from "./delivery-zone";
import type { InsurerAtBranch, KnowledgeSource } from "./model";
import { isContraceptivePlan, planConsultText, PLAN_SHIPPING } from "./plans";
import type { OrderMode } from "./types";

export type InsurerTemplate = "INSURER_ACCEPTED_PICKUP" | "INSURER_OTHER_BRANCHES" | "INSURER_ACCEPTED_DELIVERY" | "INSURER_ACCEPTED_CHAIN" | "PROGRAM_ACCEPTED" | "INSURER_ASK_ZONE" | "BENEFIT_INFO" | "INSURER_UNDER_REVIEW" | "INSURER_UNDER_REVIEW_ORDER";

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

/** Con esto sigue el aviso de revisión, en horario y fuera de horario: sirve para no repetirlo. */
export const INSURER_UNDER_REVIEW_START = "Vamos a revisar si podemos atender tu obra social y te respondemos";
const UNDER_REVIEW = `${INSURER_UNDER_REVIEW_START} a la brevedad.`;
/** Consulta sin pedido. */
export const INSURER_UNDER_REVIEW_TEXT = `Gracias por tu consulta. ${UNDER_REVIEW}`;
/** El cliente está haciendo un pedido, para retirar o con envío. */
export const INSURER_UNDER_REVIEW_ORDER_TEXT = `Gracias por tu pedido. ${UNDER_REVIEW}`;
const OPERATOR_CONFIRMS = "Un operador te confirma la cobertura de tu receta.";

/** "TKL Centro", venga el nombre con o sin "TKL" adelante. */
const tkl = (name: string) => `TKL ${name.trim().replace(/^tkl\s+/i, "")}`;

/** `where`: las sucursales ya escritas, agrupadas por zona (branch-list.ts): "en CABA: …, y en Provincia: …", o "en TKL X". */
export const insurerTexts = {
  pickup: (branch: string, insurer: string) => `Sí, en ${tkl(branch)} trabajamos con ${insurer}. ${OPERATOR_CONFIRMS}`,
  otherBranches: (where: string, insurer: string, single: boolean) =>
    `Con ${insurer} podés retirar ${where}. ${single ? "¿Te queda cómodo?" : "¿Alguna te queda cómoda?"}`,
  delivery: (insurer: string) => `Sí, trabajamos con ${insurer}. ${OPERATOR_CONFIRMS}`,
  someBranches: (where: string, insurer: string) => `Sí, trabajamos con ${insurer} ${where}.`,
  allBranches: (insurer: string) => `Sí, trabajamos con ${insurer} en todas nuestras sucursales.`,
  // Consulta con una sucursal elegida (12/12): además se dice si esa sucursal la trabaja.
  hereAndAll: (branch: string, insurer: string) => `Sí, en ${tkl(branch)} trabajamos con ${insurer}, como en todas nuestras sucursales.`,
  hereAndOthers: (branch: string, others: string | null, insurer: string) =>
    (others === null ? `Sí, en ${tkl(branch)} trabajamos con ${insurer}.` : `Sí, en ${tkl(branch)} trabajamos con ${insurer}. También ${others}.`),
  /** La sucursal elegida no la trabaja: se dice dónde sí, sin negar nada. */
  elsewhere: (where: string, insurer: string) => `Trabajamos con ${insurer} ${where}.`,
};

const PROGRAM_VALIDATES = "Al armar tu pedido validamos el descuento y te lo confirmamos.";
/**
 * Las frases de estos textos que anuncian que algo lo confirma una persona, esté o no la conversación marcada para el
 * operador: la cobertura de una receta y el descuento de un programa. La regla general de fuera de horario (decide.ts)
 * las mira para decir, con el chat cerrado, cuándo se retoma la atención.
 */
export const CONFIRMED_BY_A_PERSON: readonly string[] = [OPERATOR_CONFIRMS, PROGRAM_VALIDATES];
export const programTexts = {
  accepted: (program: string) => `Sí, trabajamos con ${program}. ${PROGRAM_VALIDATES}`,
  someBranches: (where: string, program: string) => `Sí, trabajamos con ${program} ${where}. ${PROGRAM_VALIDATES}`,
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
  /** El cliente nombró una localidad o un barrio con varias sucursales: cuáles. Vale en una consulta. */
  zoneIds?: readonly string[];
  /**
   * Nombre de cada sucursal, por su id. Lo pasa quien llama, con TODAS las sucursales activas:
   * el conocimiento no tiene los nombres, y puede no tener una sucursal que quedó sin cargar.
   */
  branchNames: Readonly<Record<string, string>>;
  /**
   * En un envío, la sucursal que despacha a la zona del cliente. `null`: no se sabe la zona.
   * Sin el campo, o sin la hoja "Zonas de envío", valen las sucursales de despacho de la hoja Envíos.
   */
  deliveryOriginId?: string | null;
}

/** Las sucursales que cuentan para un envío, y si depende de una zona que no se sabe. */
function deliveryBranches(c: InsurerContext): { ids: readonly string[]; unknownZone: boolean } {
  const origins = [...new Set((c.knowledge.deliveryZones?.() ?? []).map((zone) => zone.originBranchId))].filter((id) => c.knowledge.publicBranchIds.includes(id));
  if (origins.length === 0 || c.deliveryOriginId === undefined) return { ids: c.knowledge.dispatchBranchIds, unknownZone: false };
  return c.deliveryOriginId === null ? { ids: origins, unknownZone: true } : { ids: [c.deliveryOriginId], unknownZone: false };
}
/** La pregunta por la zona del envío. */
const askZone = (name: string): InsurerOutcome => ({ ok: true, template: "INSURER_ASK_ZONE", text: askDeliveryZoneText(name), branchIds: [], named: [], all: false });

/**
 * El nombre de un programa, tal como está en la planilla: puede llevar el laboratorio entre
 * paréntesis ("Programa X (Laboratorio)") y la palabra "descuento". Se publica como está cargado.
 */
export function isProgramName(name: string): boolean {
  const parts = /^([^()]+?)(?:\s*\(([^()]+)\))?$/.exec(name.trim());
  return parts !== null && isPlainName(parts[1]) && (parts[2] === undefined || isPlainName(parts[2]));
}

/**
 * El cliente escribe de cuánto es el descuento ("¿con el bono tengo el 40%?", "mitad de precio",
 * "gratis"). Confirmar el programa se leería como confirmar ese número: no se confirma, deriva.
 * La regla mira lo que escribe el cliente, no el nombre cargado en la planilla (12/12).
 */
export const STATES_AN_AMOUNT = /%|\$|(?<!\p{L})(?:por\s+ciento|mitad|medio\s+precio|gratis|gratuit[oa]s?|pesos?)(?!\p{L})/iu;

/** Dónde se atiende el plan anticonceptivos. Vacía: está suspendido, o ninguna sucursal figura. */
export const planBranches = (insurerId: string, knowledge: KnowledgeSource): string[] =>
  (knowledge.insurers.find((i) => i.id === insurerId)?.status === "se_trabaja" ? [...knowledge.branchesAccepting(insurerId)] : []);

/** El plan anticonceptivos del pedido, escrito para el texto, con las sucursales que lo atienden. `null`: falta un nombre o no hay ninguna. */
export function planPlacesFor(insurerId: string, knowledge: KnowledgeSource, branchNames: Readonly<Record<string, string>>): { plan: string; where: string; branchIds: string[] } | null {
  const plan = knowledge.insurerDisplayName(insurerId);
  const branchIds = planBranches(insurerId, knowledge);
  const where = branchIds.length === 0 ? null : placesText(branchIds, { knowledge, mode: "pickup", branchId: null, branchNames });
  return plan === null || !isPlainName(plan) || where === null ? null : { plan, where, branchIds };
}

/** Esas sucursales, escritas para el texto. `null`: alguna no tiene un nombre que se pueda escribir. */
function placesText(ids: readonly string[], c: InsurerContext, last: "y" | "o" = "y"): string | null {
  const nameOf = (id: string) => (Object.hasOwn(c.branchNames, id) && isPlainName(String(c.branchNames[id])) ? String(c.branchNames[id]) : null);
  const listed = (id: string) => ({ id, name: nameOf(id) ?? "", locality: c.knowledge.branchLocality?.(id) ?? null });
  return ids.some((id) => nameOf(id) === null) ? null : branchesInText(ids.map(listed), c.knowledge.publicBranchIds.map(listed), last);
}

export function insurerOutcome(insurerId: string, c: InsurerContext): InsurerOutcome {
  const insurer = c.knowledge.insurers.find((i) => i.id === insurerId);
  return insurer?.kind === "programa" ? programOutcome(insurerId, c) : coverageOutcome(insurerId, c);
}

/**
 * Un programa de laboratorio. El texto que lo confirma no nombra sucursales ni dice "todas": no
 * depende de sus nombres ni de que la planilla las tenga todas cargadas. Solo hacen falta los
 * nombres cuando hay que decir en cuáles sí.
 */
function programOutcome(insurerId: string, c: InsurerContext): InsurerOutcome {
  const insurer = c.knowledge.insurers.find((i) => i.id === insurerId);
  const name = c.knowledge.insurerDisplayName(insurerId);
  if (!insurer || !name || !isProgramName(name)) return { ok: false, reason: "INSURER_NO_DATA" };
  if (insurer.status !== "se_trabaja") return { ok: false, reason: "INSURER_NOT_ACCEPTED" };
  const accepted = (branchIds: string[]): InsurerOutcome => ({ ok: true, template: "PROGRAM_ACCEPTED", text: programTexts.accepted(name), branchIds, named: [], all: false });
  const none = (states: InsurerAtBranch[]): InsurerOutcome => ({ ok: false, reason: states.every((state) => state === "no_se_trabaja") ? "INSURER_NOT_ACCEPTED" : "INSURER_NO_DATA" });

  if (c.mode === "pickup") {
    if (c.branchId === null) return { ok: false, reason: "INSURER_NO_DATA" };
    const here = c.knowledge.insurerAtBranch(insurerId, c.branchId);
    if (here === "sin_dato") return { ok: false, reason: "INSURER_NO_DATA" };
    if (here === "se_trabaja") return accepted([c.branchId]);
    // La sucursal de retiro no lo tiene: la misma regla de ofrecer las otras.
    const others = c.knowledge.branchesAccepting(insurerId).filter((id) => id !== c.branchId);
    if (others.length === 0) return { ok: false, reason: "INSURER_NOT_ACCEPTED" };
    const where = placesText(others, c, "o");
    if (where === null) return { ok: false, reason: "INSURER_NO_DATA" };
    return { ok: true, template: "INSURER_OTHER_BRANCHES", text: insurerTexts.otherBranches(where, name, others.length === 1), branchIds: others, named: others, all: false };
  }

  // Envío: la sucursal que despacha a su zona. Consulta, o sin modalidad: todas las que atienden público.
  const delivery = c.mode === "delivery" ? deliveryBranches(c) : null;
  const branches = delivery?.ids ?? c.knowledge.publicBranchIds;
  if (branches.length === 0) return { ok: false, reason: "INSURER_NO_DATA" };
  const states = branches.map((id) => c.knowledge.insurerAtBranch(insurerId, id));
  const accepting = branches.filter((_, i) => states[i] === "se_trabaja");
  if (accepting.length === 0) return none(states);
  if (delivery?.unknownZone === true && accepting.length < branches.length) return askZone(name);
  if (c.mode === "delivery" || accepting.length === branches.length) return accepted(accepting);
  // Una consulta y no están todas: se dice en cuáles.
  const where = placesText(accepting, c);
  if (where === null) return { ok: false, reason: "INSURER_NO_DATA" };
  return { ok: true, template: "PROGRAM_ACCEPTED", text: programTexts.someBranches(where, name), branchIds: accepting, named: accepting, all: false };
}

function coverageOutcome(insurerId: string, c: InsurerContext): InsurerOutcome {
  const insurer = c.knowledge.insurers.find((i) => i.id === insurerId);
  const name = c.knowledge.insurerDisplayName(insurerId);
  if (!insurer || !name || !isPlainName(name)) return { ok: false, reason: "INSURER_NO_DATA" };
  // La suspendida manda sobre cualquier sucursal.
  if (insurer.status !== "se_trabaja") return { ok: false, reason: "INSURER_NOT_ACCEPTED" };
  if (c.mode === null) return { ok: false, reason: "INSURER_MODE_UNKNOWN" };
  // El plan anticonceptivos (17/12) se atiende en algunas sucursales: si la elegida no es una de esas, o no hay ninguna
  // elegida para retirar, se nombran las que sí y se ofrece también el envío. Nunca se dice cuál no, ni si falta el dato.
  if (isContraceptivePlan(insurerId)) {
    const accepting = planBranches(insurerId, c.knowledge);
    if (c.knowledge.insurers.find((i) => i.id === insurerId)?.status !== "se_trabaja") return { ok: false, reason: "INSURER_NOT_ACCEPTED" };
    if (accepting.length === 0) return { ok: false, reason: "INSURER_NO_DATA" };
    // El envío sale igual, despache la sucursal que despache: lo atienden las del plan.
    if (c.mode === "delivery") return { ok: true, template: "INSURER_ACCEPTED_DELIVERY", text: `Sí, trabajamos con ${name}. El ${PLAN_SHIPPING}. ${OPERATOR_CONFIRMS}`, branchIds: accepting, named: [], all: false };
    if (c.branchId !== null ? !accepting.includes(c.branchId) : c.mode === "pickup") {
      const where = placesText(accepting, c);
      if (where === null) return { ok: false, reason: "INSURER_NO_DATA" };
      return { ok: true, template: "INSURER_OTHER_BRANCHES", text: planConsultText(name, where), branchIds: accepting, named: accepting, all: false };
    }
  }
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
    // Con una sucursal elegida (12/12): además de dónde se trabaja, se dice si esa la trabaja.
    if (c.branchId !== null && all.includes(c.branchId)) {
      const here = c.branchId;
      const others = accepting.filter((id) => id !== here);
      if (!accepting.includes(here)) {
        // No la trabaja, o no hay dato: se dice dónde sí. Nunca que no.
        const where = placesText(others, c);
        if (where === null) return { ok: false, reason: "INSURER_NO_DATA" };
        return { ok: true, template: "INSURER_OTHER_BRANCHES", text: insurerTexts.elsewhere(where, name), branchIds: others, named: others, all: false };
      }
      const own = branchName(here);
      if (own === null) return { ok: false, reason: "INSURER_NO_DATA" };
      if (complete && accepting.length === all.length) {
        return { ok: true, template: "INSURER_ACCEPTED_CHAIN", text: insurerTexts.hereAndAll(own, name), branchIds: accepting, named: [here], all: true };
      }
      const where = others.length === 0 ? null : placesText(others, c);
      if (others.length > 0 && where === null) return { ok: false, reason: "INSURER_NO_DATA" };
      return { ok: true, template: "INSURER_ACCEPTED_CHAIN", text: insurerTexts.hereAndOthers(own, where, name), branchIds: accepting, named: [here, ...others], all: false };
    }
    // Nombró una zona con varias sucursales (16/12): las de ahí que la trabajan. Si ninguna, dónde sí, sin negar nada.
    const zone = (c.zoneIds ?? []).filter((id) => all.includes(id));
    if (zone.length > 0) {
      const there = zone.filter((id) => accepting.includes(id));
      const shown = there.length > 0 ? there : accepting;
      const where = placesText(shown, c);
      if (where === null) return { ok: false, reason: "INSURER_NO_DATA" };
      return there.length > 0
        ? { ok: true, template: "INSURER_ACCEPTED_CHAIN", text: insurerTexts.someBranches(where, name), branchIds: there, named: there, all: false }
        : { ok: true, template: "INSURER_OTHER_BRANCHES", text: insurerTexts.elsewhere(where, name), branchIds: accepting, named: accepting, all: false };
    }
    if (complete && accepting.length === all.length) {
      return { ok: true, template: "INSURER_ACCEPTED_CHAIN", text: insurerTexts.allBranches(name), branchIds: accepting, named: [], all: true };
    }
    const where = placesText(accepting, c);
    if (where === null) return { ok: false, reason: "INSURER_NO_DATA" };
    return { ok: true, template: "INSURER_ACCEPTED_CHAIN", text: insurerTexts.someBranches(where, name), branchIds: accepting, named: accepting, all: false };
  }

  if (c.mode === "delivery") {
    const { ids: dispatch, unknownZone } = deliveryBranches(c);
    if (dispatch.length === 0) return { ok: false, reason: "INSURER_NO_DATA" };
    const states = dispatch.map((id) => c.knowledge.insurerAtBranch(insurerId, id));
    const accepting = dispatch.filter((_, i) => states[i] === "se_trabaja");
    // No se sabe a qué zona va, y no todas las que despachan la trabajan: se le pregunta.
    if (unknownZone && accepting.length > 0 && accepting.length < dispatch.length) return askZone(name);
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
  const where = placesText(others, c, "o");
  if (where === null) return { ok: false, reason: "INSURER_NO_DATA" };
  return { ok: true, template: "INSURER_OTHER_BRANCHES", text: insurerTexts.otherBranches(where, name, others.length === 1), branchIds: others, named: others, all: false };
}
