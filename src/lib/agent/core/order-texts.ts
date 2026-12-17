/**
 * Los textos de la toma de pedido por conversación (Dirección/Supervisión, 12/12 y 13/12).
 *
 * Todos los arma el código: voseo, cortos, sin tecnicismos, una pregunta por mensaje. El modelo
 * no redacta ninguno. Las opciones de una aclaración salen de la hoja "Aclaraciones de productos"
 * y los medios de pago, de la hoja "Medios de pago": el código no trae ninguna lista propia.
 *
 * Dos de estas preguntas abren un turno del filtro, y es a propósito: la que pide la dirección
 * (lo que conteste el cliente se tapa entero y la ficha anota solo que se recibió) y la de la
 * cobertura (la respuesta la resuelve el código).
 *
 * PURO.
 */
import { branchesAsSentences, type ListedBranch } from "./branch-list";
import { OUT_OF_HOURS_PREFIX } from "./call-center-hours";
import { asksPlace, PLACE_ASKS, type PlaceAsk } from "./geo-place";
import type { OrderForm, QuestionKind } from "./order-form";
import { PLAN_PICKUP_END } from "./plans";

const tkl = (name: string) => `TKL ${name.trim().replace(/^tkl\s+/i, "")}`;
const and = (items: readonly string[]) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} y ${items[items.length - 1]}`);
const or = (items: readonly string[]) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} o ${items[items.length - 1]}`);

export const ASK_ITEMS_TEXT = "¿Qué necesitás? Podés escribirnos los productos o mandarnos la receta.";
export const ASK_MODE_TEXT = "¿Lo retirás o te lo enviamos?";
/** Con una receta sola (12/12). */
export const ASK_MODE_PRESCRIPTION_TEXT = "Recibimos tu receta. ¿Te la enviamos o preferís retirarla en alguna sucursal?";
export const ASK_PICKUP_BRANCH_START = "¿En qué sucursal lo retirás?";
/** Con la lista agrupada por zona (16/12). */
export const askPickupBranchText = (branches: readonly ListedBranch[]) => `${ASK_PICKUP_BRANCH_START} ${branchesAsSentences(branches)}`;
/** La sugerencia de dónde retirar, cuando el cliente dijo dónde está (15/12). Termina en una pregunta que se reconoce. */
export const SUGGEST_PICKUP_ONE_END = "¿Lo retirás ahí?";
export const SUGGEST_PICKUP_TWO_END = "¿En cuál lo retirás?";
export const suggestPickupText = (names: readonly string[]) =>
  names.length === 1 ? `La sucursal más cercana es ${tkl(names[0])}. ${SUGGEST_PICKUP_ONE_END}` : `Las sucursales más cercanas son ${and(names.map(tkl))}. ${SUGGEST_PICKUP_TWO_END}`;
/** Falta un dato para ubicar el lugar que dijo (17/12): el barrio o la localidad, o la calle y la altura. */
export const ASK_PICKUP_PLACE_END = "Así te digo qué sucursal te queda más cerca para retirarlo.";
export const askPickupPlaceText = (ask: PlaceAsk) => `${PLACE_ASKS[ask]} ${ASK_PICKUP_PLACE_END}`;
export const ASK_DELIVERY_LOCALITY_TEXT = `${PLACE_ASKS.locality} Así confirmamos la zona del envío.`;
export const ASK_ADDRESS_TEXT = "¿A qué dirección te lo enviamos?";
export const ASK_COVERAGE_TEXT = "¿Es por obra social o particular?";
export const ASK_TODAY_TEXT = "¿Lo necesitás para hoy?";
export const ASK_PAYMENT_START = "¿Cómo preferís pagar? Tenemos";
export const askPaymentText = (methods: readonly string[]) => `${ASK_PAYMENT_START} ${and(methods.map((m) => m.charAt(0).toLowerCase() + m.slice(1)))}.`;

/** La aclaración de un producto: qué falta y entre qué opciones. El nombre es el que cargó una persona en la hoja. */
export const clarificationStart = (label: string, ask: string) => `¿Qué ${ask} querés de ${label}?`;
export const clarificationText = (label: string, ask: string, options: readonly string[]) => `${clarificationStart(label, ask)} Tenemos ${or(options)}.`;
/** La promoción de una de las opciones, dicha en la misma pregunta: "Este mes x10 está 2x1." */
export const optionPromotionText = (option: string, period: string, offer: string) => `${period} ${option} ${offer}.`;

export const ORDER_TAKEN_TEXT = "Listo, ya le pasamos tu pedido al equipo.";
/** Cuando el pedido ya estaba pasado y el cliente contesta una aclaración o le cambia algo. */
export const ORDER_UPDATED_TEXT = "Listo, ya lo anotamos en tu pedido.";

/**
 * La espera al operador (12/12): el pedido está recibido y en proceso. No promete un tiempo.
 * Es el aviso que sale una vez a los 15 minutos y el que se repite si el cliente insiste.
 */
export const WAIT_TEXT = "Ya recibimos tu pedido y lo estamos preparando. En breve te escribe alguien del equipo por acá.";
/** Con el chat fuera de horario no se dice que se está preparando: sigue con cuándo se retoma. */
export const WAIT_CLOSED_TEXT = "Tu pedido está recibido.";
/** Fuera de horario y sin el dato de cuándo se retoma. */
export const WAIT_CLOSED_UNKNOWN_TEXT = "Ya recibimos tu pedido. Te escribimos apenas retomemos la atención.";
/** Un mensaje del agente que es el aviso de la espera, en cualquiera de sus formas. */
export const isWaitNotice = (text: string): boolean => text.includes("Ya recibimos tu pedido") || text.includes(WAIT_CLOSED_TEXT);
/** Si la obra social del pedido pide el token (hoja "Obras sociales", columna "pide token"). */
export { TOKEN_REMINDER_TEXT } from "./pii-filter";

/** Fuera de horario, antes de una pregunta del pedido: cuándo se retoma, sin el "dejanos tu consulta". */
export const outOfHoursLead = (resumes: string) => `${OUT_OF_HOURS_PREFIX} Retomamos ${resumes}.`;

export const OPEN_TODAY_START = "Hoy sigue";
export const NONE_OPEN_TODAY_TEXT = "Hoy ya no queda ninguna sucursal abierta.";
/** Las sucursales que todavía están abiertas hoy, cuando el chat está fuera de horario y el cliente lo necesita hoy. */
export function openTodayText(open: ReadonlyArray<{ name: string; until: string }>): string {
  if (open.length === 0) return NONE_OPEN_TODAY_TEXT;
  const hour = (hhmm: string) => { const [h, m] = hhmm.split(":"); return m === "00" ? String(Number(h)) : `${Number(h)}:${m}`; };
  const list = and(open.map((b) => `${tkl(b.name)} hasta las ${hour(b.until)}`));
  return open.length === 1 ? `${OPEN_TODAY_START} abierta ${list}.` : `${OPEN_TODAY_START}n abiertas ${list}.`;
}

/**
 * Qué pregunta del pedido hace ese mensaje del agente, si hace alguna. Se reconoce por el texto,
 * como la pregunta por la sucursal: lo que vale es lo que el cliente recibió.
 */
export function askedIn(text: string, form: OrderForm): { kind: QuestionKind; itemId: number | null; detail: number | null } | null {
  const plain = (kind: QuestionKind) => ({ kind, itemId: null, detail: null });
  // Con dos ítems del mismo producto la pregunta es la misma: es la del primero que todavía la tiene pendiente y sin preguntar.
  let first: { kind: QuestionKind; itemId: number; detail: number } | null = null;
  for (const item of form.items) {
    if (item.status === "quitado") continue;
    for (let d = 0; d < item.details.length; d++) {
      if (item.label === null || !text.includes(clarificationStart(item.label, item.details[d].ask))) continue;
      const found = { kind: "clarification" as const, itemId: item.id, detail: d };
      if (item.details[d].answer.state === "a_confirmar" && !form.askedKinds.includes(`clarification:${item.id}:${d}`)) return found;
      first ??= found;
    }
  }
  if (first !== null) return first;
  if (text.includes(ASK_ITEMS_TEXT)) return plain("items");
  if (text.includes(ASK_MODE_TEXT) || text.includes(ASK_MODE_PRESCRIPTION_TEXT)) return plain("mode");
  if (text.includes(ASK_PICKUP_BRANCH_START) || text.includes(SUGGEST_PICKUP_ONE_END) || text.includes(SUGGEST_PICKUP_TWO_END) || text.includes(PLAN_PICKUP_END) || (asksPlace(text) && text.includes(ASK_PICKUP_PLACE_END))) return plain("pickup_branch");
  if (text.includes(ASK_ADDRESS_TEXT) || text.includes(ASK_DELIVERY_LOCALITY_TEXT)) return plain("address");
  if (text.includes(ASK_COVERAGE_TEXT)) return plain("coverage");
  if (text.includes(ASK_TODAY_TEXT)) return plain("today");
  if (text.includes(ASK_PAYMENT_START)) return plain("payment");
  return null;
}
