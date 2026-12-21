/**
 * El agente con la ficha de pedido (Dirección/Supervisión, 13/12): la entrada para quien ejecuta.
 *
 * Recibe la foto de la conversación y la ficha como quedó la vez anterior (`null` la primera
 * vez). Devuelve la decisión y la ficha actualizada, que quien llama guarda y vuelve a pasar. En
 * las ramas 3 y 4 la ficha no tiene tabla: la guardan el simulador y la página Probar.
 *
 * Primero se lee lo nuevo (order-intake.ts) y después se decide con la ficha ya al día. La
 * decisión sigue llevando solo códigos, claves y el texto para el cliente: la ficha, sus cambios
 * y su nota van aparte, y no se escriben en ningún registro.
 *
 * Con un operador presente el agente no le escribe al cliente (compuerta 7). La ficha se sigue
 * actualizando, y `notice` trae el aviso para el operador cuando hay un cambio importante o
 * venció un compromiso: uno solo, consolidado.
 */
import { mapLink } from "./geo";
import { knownPlaces } from "./geo-locate";
import { placeAt } from "./geo-place";
import { withoutHandoff } from "./handoff";
import { decideWithForm, effectiveBranchId, planInTalk, type DecideDeps, type Decision } from "./decide";
import type { LeakCode } from "./final-check";
import type { ModelUsage } from "./model";
import type { PiiCounts } from "./pii-filter";
import { hasOrder, isActive, renderFormNote, renderShippingNote, type FormEvent, type OrderForm } from "./order-form";
import { advanceOrderForm, heldIntake, idleIntake } from "./order-intake";
import { clinicalTurn } from "./gates";
import { takesOrders } from "./operator-matters";
import type { OrderSummaryResult } from "./order-summary";
import type { ConversationSnapshot } from "./types";

export interface OrderOutcome {
  /** La ficha actualizada. Quien llama la guarda y la pasa la próxima vez. */
  form: OrderForm;
  /** Los cambios de esta vuelta, con su mensaje de origen. */
  events: FormEvent[];
  /** El aviso para el operador: un cambio importante después de pasado el pedido, o un compromiso vencido. `null`: nada que avisar. */
  notice: string | null;
  /** La ficha como nota interna, si hay un pedido, o la nota de una consulta por el costo del envío. Es una sola: la nueva reemplaza a la anterior. */
  note: string | null;
  /** El resumen del pedido que cerró el menú, cuando se leyó en esta vuelta. */
  summary: OrderSummaryResult | null;
  /** Las llamadas al modelo para leer productos. Se suman a las de la decisión. */
  modelUsage: ModelUsage[];
  /** Si el control final frenó un mensaje antes de mandarlo al modelo. Códigos, nunca el texto. */
  leakCodes: LeakCode[];
  /** Cuántos datos reemplazó el filtro al leer la conversación para la ficha. `null` si no llegó a correr. */
  replaced: PiiCounts | null;
}

/**
 * La foto con lo que ya dice la ficha: la modalidad y la sucursal que el cliente eligió por chat
 * valen como las de la etiqueta. Es la foto con la que se decide, y la que hay que pasar al revalidar.
 */
export function withOrderForm(s: ConversationSnapshot, form: OrderForm | null): ConversationSnapshot {
  if (form === null || !hasOrder(form) || !isActive(form)) return s;
  const labelled = s.orderMode === "pickup" || s.orderMode === "delivery";
  // Lo que el cliente dijo por chat vale más que la etiqueta, que puede haber quedado de antes.
  const orderMode = form.mode.source === "cliente" && form.mode.value !== null ? form.mode.value : labelled ? s.orderMode : form.mode.value;
  const chosen = form.mode.value === "pickup" && form.branch.state === "confirmado" ? form.branch.value : null;
  const branchId = form.mode.source === "cliente" && orderMode === "delivery" ? null : form.branch.source === "cliente" && chosen !== null ? chosen : s.branchId ?? chosen;
  return { ...s, orderMode, branchId };
}

export async function decideWithOrder(whole: ConversationSnapshot, deps: DecideDeps, prior: OrderForm | null): Promise<{ decision: Decision; order: OrderOutcome }> {
  // Para leer el pedido, el aviso "te responden en breve" es como si no estuviera.
  const s = withoutHandoff(whole);
  // El permiso de la toma del pedido se comprueba acá, antes de leer nada, y solo acá (segunda pasada, 22/12). Con el tema
  // "pedidos y pagos" fuera del alcance no hay toma: no se llama al modelo para leer productos, no se arma una ficha ni una
  // nota, no se reanuda una ficha guardada y no sale nada al servicio de mapas para seguir un pedido. Se decide sin ficha.
  const takes = takesOrders(s.config);
  // El control clínico va antes de la toma (segunda pasada, 22/12): si lo último que escribió el cliente es parte de un turno con una
  // consulta clínica, no se anota una dirección, no se leen productos y no sale nada al mapa. La ficha queda como estaba. El cierre
  // del menú sí se lee (es el resumen para el operador): ahí lo último no es del cliente, y la pregunta que seguiría la frena decide.ts.
  const lastPublic = [...s.messages].reverse().find((m) => !m.isInternalNote);
  const held = takes && lastPublic?.author === "customer" && clinicalTurn(s);
  const intake = !takes ? idleIntake(s) : held ? heldIntake(prior, s) : await advanceOrderForm(prior, s, deps);
  const form = intake.form;
  const made = takes ? await decideWithForm(withOrderForm(whole, form), deps, { form, consumed: intake.consumed, suggested: intake.suggested, askPlace: intake.askPlace }) : await decideWithForm(whole, deps, null);
  // Si al decidir se abrió el pedido ("quiero hacer un pedido para retirar en X"), la sucursal y la
  // modalidad que trae la ficha ya son parte de la conversación: la decisión se tomó con ellas, y al
  // revalidar no son un cambio (16/12).
  const seen = withOrderForm(s, form);
  const decision: Decision = { ...made, branchId: effectiveBranchId(seen, deps), orderMode: seen.orderMode === "pickup" || seen.orderMode === "delivery" ? seen.orderMode : null };
  const names = deps.branchNames ?? {};
  // La nota que acompaña al aviso "ya le pasamos tu pedido al equipo" dice que el pedido pasó. La
  // ficha cambia de estado recién cuando ese aviso figura en la conversación: si no sale, no pasó.
  const shown: OrderForm = decision.reason === "ORDER_TAKEN" && decision.action === "reply" && form.status === "en_armado" ? { ...form, status: "lista" } : form;
  const noteDeps = {
    insurerName: (id: string) => deps.knowledge?.insurerDisplayName(id) ?? null,
    planShipping: deps.knowledge !== null && planInTalk(s, deps.knowledge, form) !== null,
    branchName: (id: string) => (Object.hasOwn(names, id) ? String(names[id]) : null),
    // El link al recorrido se arma acá, con la dirección como está en la conversación: en la ficha no queda.
    route: (originBranchId: string, messageId: string | null) => {
      const origin = deps.knowledge?.branchPoint?.(originBranchId) ?? null;
      const at = s.messages.findIndex((m) => m.id === messageId);
      if (origin === null || at < 0) return null;
      // La misma tanda del cliente que se ubicó, leída igual: la tarifa y el recorrido son de la misma dirección.
      const place = placeAt(s.messages, at, knownPlaces(deps.knowledge));
      return place !== null && place.kind === "address" ? mapLink(origin, place.text) : null;
    },
  };
  // Sin un pedido, una consulta por el costo del envío lleva su propia nota (17/12).
  const note = !takes ? null : hasOrder(form) ? renderFormNote(shown, noteDeps) : decision.needsHuman && (decision.reason === "SHIPPING_COST" || decision.reason === "SHIPPING_COST_DOUBT") && (decision.action === "derive" || decision.template === "SHIPPING_TO_PERSON") ? renderShippingNote(form, noteDeps) : null;
  return { decision, order: { form, events: intake.events, notice: intake.notice, note, summary: intake.seededSummary, modelUsage: intake.modelUsage, leakCodes: intake.leakCodes, replaced: intake.replaced } };
}
