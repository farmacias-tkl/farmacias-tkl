/**
 * El próximo paso de la toma de pedido (Dirección/Supervisión, 12/12 y 13/12).
 *
 * Con la ficha como está, qué le dice el agente al cliente: la próxima pregunta (una sola, solo
 * lo que falta), que el pedido ya pasó al equipo, o nada. Qué falta lo decide el código
 * (`missingStep`); el texto también es del código (order-texts.ts). El modelo no participa.
 *
 * Fuera del horario del Call Center dice cuándo se retoma (una vez por cierre) y sigue con el
 * pedido; si el cliente lo necesita hoy, nombra las sucursales que todavía están abiertas.
 *
 * PURO.
 */
import type { KnownBranch } from "./branch-question";
import { isOpenAt, resumesText } from "./call-center-hours";
import type { KnowledgeSource } from "./model";
import type { PlaceAsk } from "./geo-place";
import { TOKEN_REMINDER_TEXT } from "./pii-filter";
import { planPlacesFor } from "./insurer-reply";
import { hasOrder, missingStep, planOf, type OrderForm } from "./order-form";
import { planPickupText } from "./plans";
import {
  ASK_ADDRESS_TEXT, ASK_COVERAGE_TEXT, ASK_ITEMS_TEXT, ASK_MODE_PRESCRIPTION_TEXT, ASK_MODE_TEXT, ASK_TODAY_TEXT, ORDER_TAKEN_TEXT, ORDER_UPDATED_TEXT, askPaymentText,
  ASK_DELIVERY_LOCALITY_TEXT, askPickupBranchText, askPickupPlaceText, suggestPickupText, clarificationText, openTodayText, optionPromotionText, outOfHoursLead, WAIT_CLOSED_TEXT, WAIT_CLOSED_UNKNOWN_TEXT, WAIT_TEXT,
} from "./order-texts";

/** Los motivos de una decisión de la toma de pedido que le escribe al cliente. */
export const ORDER_TEXT_REASONS: readonly string[] = ["ORDER_QUESTION", "ORDER_TAKEN", "ORDER_UPDATED", "WAIT_NOTICE"];

/** A los cuántos minutos sin operador sale el aviso de que el pedido está recibido (12/12). */
export const WAIT_MINUTES = 15;

/** El pedido ya pasó al equipo y todavía no lo tomó nadie: el cliente está esperando a una persona. */
export const isWaiting = (form: OrderForm | null): form is OrderForm => form !== null && hasOrder(form) && (form.status === "lista" || form.status === "modificada") && !form.taken;

/**
 * El aviso de la espera: el pedido está recibido y en proceso. Fuera del horario del chat dice
 * cuándo se retoma, en vez de "en proceso". Si la obra social del pedido pide el token, lo
 * recuerda, una sola vez.
 */
export function waitNoticeText(form: OrderForm, knowledge: KnowledgeSource, now: Date): string {
  const callCenter = knowledge.callCenter?.(now) ?? null;
  const today = callCenter?.days.find((day) => day.offset === 0) ?? null;
  const closed = callCenter !== null && today !== null && today.ranges !== null && !isOpenAt(today.ranges, callCenter.time);
  const resumes = closed && callCenter !== null ? resumesText(callCenter.days, callCenter.time) : null;
  // Cerrado y sin saber cuándo se retoma: no se dice que se está preparando, y tampoco una hora.
  const text = resumes !== null ? `${WAIT_CLOSED_TEXT} ${outOfHoursLead(resumes)}` : closed ? WAIT_CLOSED_UNKNOWN_TEXT : WAIT_TEXT;
  const token = form.coverage.value === "obra_social" && !form.askedKinds.includes("token") && form.insurerIds.some((id) => knowledge.insurerAsksToken?.(id) === true);
  return token ? `${text} ${TOKEN_REMINDER_TEXT}` : text;
}
export type OrderReason = "ORDER_QUESTION" | "ORDER_TAKEN" | "ORDER_UPDATED" | "ORDER_HANDED" | "WAIT_NOTICE";
export type OrderTemplate =
  | "ORDER_ASK_ITEMS" | "ORDER_ASK_MODE" | "ORDER_ASK_MODE_PRESCRIPTION" | "ORDER_ASK_BRANCH" | "ORDER_ASK_ADDRESS" | "ORDER_ASK_COVERAGE" | "ORDER_CLARIFICATION"
  | "ORDER_ASK_TODAY" | "ORDER_ASK_PAYMENT" | "ORDER_TAKEN" | "ORDER_UPDATED" | "WAIT_NOTICE";

export type OrderStep =
  /** No hay nada que decirle. */
  | { kind: "none" }
  /** Falta un dato que ya se preguntó y no se pudo leer: pasa a una persona con lo que se juntó. */
  | { kind: "stuck" }
  | { kind: "ask" | "taken" | "updated"; text: string; template: OrderTemplate; usedKeys: string[]; usedBranchNames: Record<string, string> };

export interface OrderStepContext {
  knowledge: KnowledgeSource;
  /** Las sucursales que atienden público, con un nombre que se puede escribir. `null` si falta alguno. */
  branches: readonly KnownBranch[] | null;
  now: Date;
  /** Lo que el cliente acaba de escribir se leyó como parte del pedido. */
  consumed: boolean;
  /** El aviso de fuera de horario ya se dio en este cierre. */
  outOfHoursSaid: boolean;
  /** Las sucursales más cercanas al lugar que el cliente acaba de dar. Con alguna, la pregunta por la sucursal es una sugerencia. */
  suggested?: readonly string[];
  /** Lo que falta para ubicar el lugar que el cliente acaba de dar (17/12). */
  askPlace?: PlaceAsk | null;
}

export function nextOrderStep(form: OrderForm, ctx: OrderStepContext): OrderStep {
  const { knowledge, now } = ctx;
  const callCenter = knowledge.callCenter?.(now) ?? null;
  const today = callCenter?.days.find((day) => day.offset === 0) ?? null;
  // Sin el dato de hoy no se sabe si el chat está atendiendo: se sigue como si estuviera.
  const closed = callCenter !== null && today !== null && today.ranges !== null && !isOpenAt(today.ranges, callCenter.time);
  const methods = form.mode.value === null ? [] : knowledge.paymentMethods?.(form.mode.value) ?? [];
  const step = missingStep(form, { closed, paymentMethods: methods.length, branches: ctx.branches?.length ?? 0 });
  if (step.kind === "stuck") return { kind: "stuck" };

  const usedKeys: string[] = [];
  const usedBranchNames: Record<string, string> = {};
  const named = (list: readonly KnownBranch[]) => { for (const b of list) usedBranchNames[b.id] = b.name; };
  const resumes = closed && callCenter !== null ? resumesText(callCenter.days, callCenter.time) : null;
  const lead = resumes !== null && !ctx.outOfHoursSaid ? outOfHoursLead(resumes) : null;

  if (step.kind === "complete") {
    if (form.status === "en_armado") return { kind: "taken", text: lead === null ? ORDER_TAKEN_TEXT : `${ORDER_TAKEN_TEXT} ${lead}`, template: "ORDER_TAKEN", usedKeys, usedBranchNames };
    // Ya estaba pasado: solo se le confirma que lo nuevo quedó anotado.
    return ctx.consumed ? { kind: "updated", text: ORDER_UPDATED_TEXT, template: "ORDER_UPDATED", usedKeys, usedBranchNames } : { kind: "none" };
  }

  // El plan anticonceptivos (17/12) se retira solo donde se atiende: de las otras no se nombra ninguna.
  const planId = planOf(form);
  const plan = planId === null || form.mode.value === "delivery" || ctx.branches === null ? null : planPlacesFor(planId, knowledge, Object.fromEntries(ctx.branches.map((b) => [b.id, b.name])));
  let text: string;
  let template: OrderTemplate;
  // La dirección del envío puede ser de más de un lugar: se pregunta la localidad antes de seguir.
  if (ctx.askPlace === "locality" && form.mode.value === "delivery" && form.status === "en_armado") { text = ASK_DELIVERY_LOCALITY_TEXT; template = "ORDER_ASK_ADDRESS"; }
  else if (step.kind === "items") { text = ASK_ITEMS_TEXT; template = "ORDER_ASK_ITEMS"; }
  else if (step.kind === "mode") {
    // Con una receta sola, se le dice que llegó.
    const prescriptionOnly = form.prescription.received && !form.items.some((i) => i.status !== "quitado");
    text = prescriptionOnly ? ASK_MODE_PRESCRIPTION_TEXT : ASK_MODE_TEXT;
    template = prescriptionOnly ? "ORDER_ASK_MODE_PRESCRIPTION" : "ORDER_ASK_MODE";
  } else if (step.kind === "pickup_branch") {
    if (ctx.branches === null || ctx.branches.length === 0) return { kind: "stuck" };
    if (planId !== null && plan === null) return { kind: "stuck" };
    const all = plan === null ? ctx.branches : ctx.branches.filter((b) => plan.branchIds.includes(b.id));
    const near = (ctx.suggested ?? []).flatMap((id) => all.filter((b) => b.id === id));
    const askPlace = near.length > 0 ? null : ctx.askPlace ?? null;
    if (askPlace === null) named(near.length > 0 ? near : all);
    text = askPlace !== null ? askPickupPlaceText(askPlace) : near.length > 0 ? suggestPickupText(near.map((b) => b.name)) : plan !== null ? planPickupText(plan.plan, plan.where) : askPickupBranchText(all);
    template = "ORDER_ASK_BRANCH";
  } else if (step.kind === "address") { text = ASK_ADDRESS_TEXT; template = "ORDER_ASK_ADDRESS"; }
  else if (step.kind === "coverage") { text = ASK_COVERAGE_TEXT; template = "ORDER_ASK_COVERAGE"; }
  else if (step.kind === "today") { text = ASK_TODAY_TEXT; template = "ORDER_ASK_TODAY"; }
  else if (step.kind === "payment") { text = askPaymentText(methods); template = "ORDER_ASK_PAYMENT"; }
  else if (step.kind === "clarification") {
    const item = form.items.find((i) => i.id === step.itemId);
    const detail = item?.details[step.detail];
    // Sin el nombre que cargó una persona no se arma la pregunta: lo del cliente no se repite en un texto del agente.
    if (!item || !detail || item.label === null) return { kind: "stuck" };
    text = clarificationText(item.label, detail.ask, detail.options);
    template = "ORDER_CLARIFICATION";
    // La promoción de una de las opciones va en la misma pregunta, y es la oferta de la conversación: una sola.
    if (form.offer === null) {
      for (const option of detail.options) {
        const promotion = knowledge.optionPromotion?.(item.label, option, now, form.mode.value === "pickup" ? form.branch.value : null) ?? null;
        if (promotion === null) continue;
        text = `${text} ${optionPromotionText(option, promotion.period, promotion.offer)}`;
        usedKeys.push(promotion.key);
        break;
      }
    }
  } else return { kind: "none" };

  // Lo necesita hoy y el chat está cerrado: las sucursales que siguen abiertas, una vez.
  if (closed && form.forToday.value === true && !form.askedKinds.includes("open_today") && knowledge.openBranchesNow && ctx.branches !== null) {
    const open = knowledge.openBranchesNow(now).flatMap((o) => { const b = ctx.branches?.find((x) => x.id === o.id && (plan === null || plan.branchIds.includes(x.id))); return b ? [{ branch: b, until: o.until }] : []; });
    named(open.map((o) => o.branch));
    text = `${openTodayText(open.map((o) => ({ name: o.branch.name, until: o.until })))} ${text}`;
  }
  return { kind: "ask", text: lead === null ? text : `${lead} ${text}`, template, usedKeys, usedBranchNames };
}
