/**
 * Revalidación: entre que el agente decide y que la decisión se ejecuta pasa tiempo, y la
 * conversación puede haber cambiado. Recibe la decisión y una foto NUEVA, y dice qué hacer con
 * ella (plan 3.2.2). No habla con el canal: releer la conversación es de quien la llama.
 *
 *   keep         nada cambió: se ejecuta tal cual.
 *   recalculate  hay que decidir de nuevo con la foto nueva.
 *   discard      la decisión no se ejecuta.
 *   derive       se cerró la ventana: pasa a una persona.
 *
 * Si coinciden un freno y un mensaje nuevo, manda el freno: se descarta. Por eso las compuertas
 * se miran primero, con el mismo código que al decidir.
 *
 * PURO.
 */
import { fareText } from "./shipping-fare";
import { ANSWERS, attachmentWithQuestion, conversationKey, fareTurn, faresByCode, orderFareTurn, insurerShippingTurn, redactedShipping, effectiveAction, effectiveBranchId, hoursNoticeFor, outOfHoursFor, identityAction, shippingInfoFor, lastCustomerMessageId, lastPublicMessage, looseOrderSummaryAllowed, segmentMs, type Decision } from "./decide";
import { runGates, windowClosed, type SilentReason } from "./gates";
import type { KnowledgeSource } from "./model";
import { CHAT_WEEK_PREFIX, OUT_OF_HOURS_PREFIX, closedWaitText, isOpenAt, saysResumes, saysWhenResumes } from "./call-center-hours";
import { INSURER_UNDER_REVIEW_ORDER_TEXT, INSURER_UNDER_REVIEW_TEXT } from "./insurer-reply";
import { SERVICE_PRODUCT_TEXT } from "./service-flow";
import { costOfWhatTurn } from "./shipping";
import { isWaiting, ORDER_TEXT_REASONS, waitNoticeText } from "./order-flow";
import { hasOrder, type OrderForm } from "./order-form";
import { withoutHandoff } from "./handoff";
import { NONE_OPEN_TODAY_TEXT, OPEN_TODAY_START } from "./order-texts";
import { farewellText } from "./closing";
import { answerWhen, closingText } from "./redacted-closing";
import { deliveryNow, geoOn } from "./geo-locate";
import { NEAREST_START, NEAR_ASK_TEXT, NEAR_OFFER_TEXT } from "./nearness";
import { PLACE_ASKS } from "./geo-place";
import { matterAction, MATTER_TEXT_REASONS } from "./operator-matters";
import type { ConversationSnapshot } from "./types";

/** El día de Argentina (tres horas menos que UTC, sin cambio de hora). */
const arDay = (d: Date) => new Date(new Date(d).getTime() - 3 * 3_600_000).toISOString().slice(0, 10);

export type RevalidationReason =
  | "UNCHANGED"
  // Frenos: descartar.
  | SilentReason
  | "MODE_NO_LONGER_ALLOWS" | "OTHER_CONVERSATION"
  // Descartar una respuesta; recalcular una derivación con aviso.
  | "ALREADY_ANSWERED"
  // Derivar.
  | "WINDOW_CLOSED"
  // Recalcular.
  | "NEW_CUSTOMER_MESSAGE" | "GATE_CHANGED" | "ORDER_CHANGED" | "SEGMENT_CHANGED" | "BRANCH_CHANGED" | "BRANCH_NAME_CHANGED" | "ORDER_MODE_CHANGED" | "ORDER_SUMMARY_CHANGED" | "KNOWLEDGE_VERSION_CHANGED" | "METRICS_CONFIG_CHANGED" | "CITED_DATA_EXPIRED"
  | "KNOWLEDGE_NOT_LOADED";

export interface Revalidation {
  action: "keep" | "recalculate" | "discard" | "derive";
  reason: RevalidationReason;
}

export function revalidate(decision: Decision, whole: ConversationSnapshot, deps: { knowledge: KnowledgeSource | null; branchNames?: Readonly<Record<string, string>> }, form?: OrderForm | null): Revalidation {
  // Igual que al decidir: el aviso "te responden en breve" no cuenta como una respuesta.
  const s = withoutHandoff(whole);
  // 1. Los frenos, con las mismas compuertas que al decidir.
  if (conversationKey(s) !== decision.conversationKey) return { action: "discard", reason: "OTHER_CONVERSATION" };
  const gate = runGates(s);
  if (gate.action === "silent") {
    // La misma decisión de callar (con su marca para una persona, si la tenía) se mantiene: no hay nada que descartar.
    const same = decision.action === "silent" && decision.gate === gate.gate && decision.reason === gate.reason;
    return same ? { action: "keep", reason: "UNCHANGED" } : { action: "discard", reason: gate.reason };
  }
  if (gate.action === "derive" && gate.reason === "WINDOW_CLOSED") {
    return decision.action === "derive" && decision.reason === "WINDOW_CLOSED" ? { action: "keep", reason: "UNCHANGED" } : { action: "derive", reason: "WINDOW_CLOSED" };
  }
  // El aviso de fuera de horario (o del horario de pedidos) dice algo de este momento: si el modo
  // ya no deja mandarlo, si ya abrió, o si "mañana" ya es hoy, se decide de nuevo.
  if (decision.action === "derive" && decision.text !== null && (decision.template === "OUT_OF_HOURS" || decision.template === "OUT_OF_HOURS_AGAIN" || decision.template === "ORDER_HOURS" || decision.template === "HANDOFF" || decision.template === "HANDOFF_AGAIN" || decision.template === "CLAIM_NOTICE")) {
    if (identityAction(s.config.mode, s.config.enabledTopics) !== "reply") return { action: "recalculate", reason: "MODE_NO_LONGER_ALLOWS" };
    const still = hoursNoticeFor({ ...decision, text: null, template: null }, whole, deps);
    if (still === null || still.text !== decision.text) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
  }
  // Los avisos fijos de una derivación que dicen cuándo le responden (precisión de Dirección): «en breve» o «a la brevedad» no salen con el
  // chat cerrado, ni «apenas retomemos, mañana a las 9» con el chat atendiendo o al otro día. Tiene que ser el texto del horario de ahora.
  if (decision.action === "derive" && decision.text !== null && (decision.template === "SERVICE_PRODUCT" || decision.template === "INSURER_UNDER_REVIEW" || decision.template === "INSURER_UNDER_REVIEW_ORDER")) {
    const callCenter = deps.knowledge?.callCenter?.(new Date(s.now)) ?? null;
    const text = decision.text;
    if (![SERVICE_PRODUCT_TEXT, INSURER_UNDER_REVIEW_TEXT, INSURER_UNDER_REVIEW_ORDER_TEXT].some((fixed) => text.endsWith(closedWaitText(fixed, callCenter)))) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
  }
  // La regla general de fuera de horario (Dirección, 21/12), para cualquier texto y cualquier recorrido. Lo que dice de cuándo se
  // retoma la atención tiene que ser lo que corresponde al instante en que se manda: «mañana a las 9» decidido a las 23:52 ya no
  // vale a las 00:02, ni con el chat atendiendo. Y si deja algo para una persona y le falta el aviso (se decidió en horario), se decide de nuevo.
  if (decision.text !== null && deps.knowledge !== null && deps.knowledge !== undefined) {
    const when = answerWhen(deps.knowledge, new Date(s.now));
    if (saysWhenResumes(decision.text) && !(when.kind === "closed" && saysResumes(decision.text, when.resumes))) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
    if (outOfHoursFor(decision, whole, deps) !== null) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
  }
  // El horario del chat dicho por un día ("hoy", "mañana", "el lunes") es de la fecha en que se decidió: si cambió el día, se arma de nuevo.
  if (decision.template === "CHAT_HOURS" && decision.text !== null && arDay(decision.decidedAt) !== arDay(s.now) && !decision.text.includes(CHAT_WEEK_PREFIX)) {
    return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
  }
  // El modo y los temas también son frenos: van antes que el mensaje nuevo.
  // El pedido del comprobante y el aviso del magistral llevan la marca para el operador: si el
  // modo ya no deja mandar el texto, no se descartan. Se decide de nuevo y la marca queda.
  // Lo mismo las preguntas de la toma de pedido, que tienen ese mismo permiso.
  const fixedText = MATTER_TEXT_REASONS.includes(decision.reason) || ORDER_TEXT_REASONS.includes(decision.reason);
  if ((decision.action === "reply" || decision.action === "suggest") && fixedText) {
    const allowed = matterAction(s.config.mode, s.config.enabledTopics);
    if (allowed === null || (decision.action === "reply" && allowed !== "reply")) return { action: "recalculate", reason: "MODE_NO_LONGER_ALLOWS" };
  }
  if (decision.action === "reply" || decision.action === "suggest") {
    // La respuesta a "¿sos un bot?" no es de ningún tema: tiene su propio permiso.
    // Tampoco la pregunta entre las sucursales de una localidad, que se hace sin saber todavía el tema.
    // Ni el pedido del comprobante o el aviso del magistral, que son de un asunto y no de un tema.
    const noTopic = decision.template === "PRICE_ASK" || decision.template === "PRICE_TO_PERSON" || decision.reason === "IDENTITY_QUESTION" || decision.reason === "GREETING" || decision.reason === "FAREWELL" || fixedText || (decision.reason === "BRANCH_ASKED" && decision.topic === null);
    const allowed = noTopic ? identityAction(s.config.mode, s.config.enabledTopics)
      // Una respuesta redactada (17/12) necesita el permiso de todos los temas que contesta; la de un precio no es de ninguno.
      : decision.redacted !== undefined ? (decision.redacted.topics.length === 0 ? identityAction(s.config.mode, s.config.enabledTopics)
        : decision.redacted.topics.map((t) => effectiveAction(s.config.mode, t, s.config.enabledTopics, s.config.draftOnlyEnabledTopics)).reduce((a, b) => (a === null || b === null ? null : a === "reply" ? b : a)))
      : decision.topic === null ? null : effectiveAction(s.config.mode, decision.topic, s.config.enabledTopics, s.config.draftOnlyEnabledTopics);
    const disabled = decision.topicEnabled === true && decision.topic !== null && !s.config.enabledTopics.includes(decision.topic);
    // La respuesta a la pregunta que vino con un adjunto (15/12) no se descarta: el adjunto tiene que quedar para una persona. Se decide de nuevo.
    // Tampoco la de una consulta de envío (17/12): sin ella, la consulta es de una persona.
    const withAttachment = (decision.action === "reply" && decision.gate === 13 && ANSWERS.includes(decision.reason)) || decision.reason === "SHIPPING_INFO" || decision.reason === "REDACTED";
    // Con conversaciones reales (22/12), un tema apagado pasa a una persona: no se descarta, se decide de nuevo y sale la derivación.
    const handOff = s.config.draftOnlyEnabledTopics === true && s.config.mode !== "off";
    if (allowed === null || disabled || (decision.action === "reply" && allowed !== "reply")) return { action: withAttachment || handOff ? "recalculate" : "discard", reason: "MODE_NO_LONGER_ALLOWS" };
    // Una sugerencia no puede salir con conversaciones reales: viene de antes del permiso, o de otra configuración.
    if (handOff && decision.action === "suggest") return { action: "recalculate", reason: "MODE_NO_LONGER_ALLOWS" };
  }
  // Una derivación que lleva un aviso para el cliente (obra social fuera de la lista): el aviso también necesita permiso.
  // No se descarta: el pase a una persona sigue haciendo falta. Se decide de nuevo y sale sin el aviso.
  if (decision.action === "derive" && decision.text !== null && decision.topic !== null && effectiveAction(s.config.mode, decision.topic, s.config.enabledTopics, s.config.draftOnlyEnabledTopics) !== "reply") {
    return { action: "recalculate", reason: "MODE_NO_LONGER_ALLOWS" };
  }
  // Una reapertura sin mensaje: es otro tramo.
  if (segmentMs(s) !== decision.segmentStartAt) return { action: "recalculate", reason: "SEGMENT_CHANGED" };

  // 2. Otro mensaje del cliente: se decide de nuevo con todo el contexto.
  if (lastCustomerMessageId(s) !== decision.lastCustomerMessageId) return { action: "recalculate", reason: "NEW_CUSTOMER_MESSAGE" };

  // El menú retomó la palabra y lo que había era un pago (17/12): se decide de nuevo, para que quede marcado.
  if (gate.action === "derive" && gate.reason === "PAYMENT_IN_MENU" && decision.reason !== gate.reason) return { action: "recalculate", reason: "GATE_CHANGED" };

  // Después de decidir apareció un mensaje público que no es del cliente (la respuesta de otra
  // corrida del agente): lo que lleva texto no se manda otra vez. Una respuesta se descarta. Una
  // derivación con aviso se decide de nuevo: el pase a una persona sigue haciendo falta, sin el aviso.
  const last = lastPublicMessage(s);
  if (decision.text !== null && last !== null && !last.fromCustomer && last.id !== decision.lastPublicMessageId) {
    return { action: decision.action === "derive" ? "recalculate" : "discard", reason: "ALREADY_ANSWERED" };
  }

  // 3. Con los mismos mensajes, una compuerta que ahora da otra cosa (pasó el tiempo: "insistiendo").
  // Una pregunta de la toma de pedido puede salir con la compuerta 11 (el menú cerró), la 13 (receta) o la 14 (envío) por detrás.
  const orderText = ORDER_TEXT_REASONS.includes(decision.reason);
  const byFare = decision.template === "SHIPPING_FARE" || decision.template === "SHIPPING_FREE" || decision.template === "SHIPPING_ASK_PLACE" || decision.template === "SHIPPING_TO_PERSON";
  const sameGate = gate.action === "pass" ? decision.gate === null || decision.gate === 15
    : gate.action === "order_summary" ? (decision.reason === "ORDER_FLOW_CLOSED" || orderText) && decision.orderSummary?.closingMessageId === gate.closingMessageId
    // "Nada nuevo" con la receta o el envío del pedido por detrás (se decidió por el reloj) sigue valiendo con la misma compuerta.
    // Y la respuesta a la pregunta que vino con un adjunto (15/12): sale con la 13 por detrás.
    : decision.gate === gate.gate && (decision.reason === gate.reason || orderText || (decision.reason === "NO_CUSTOMER_MESSAGE" && decision.action === "silent")
      || (gate.reason === "ATTACHMENT" && decision.action === "reply" && ANSWERS.includes(decision.reason) && attachmentWithQuestion(s) && (form == null || !hasOrder(form)))
      // Y la respuesta a una consulta general de envío (17/12): sale con la 14 por detrás.
      || (gate.gate === 14 && decision.reason === "SHIPPING_INFO")
      // Y la consulta de precio que sale de la pregunta «¿el precio de un producto o el costo del envío?» (precisión de Dirección).
      || (gate.gate === 14 && (decision.template === "PRICE_ASK" || decision.template === "PRICE_TO_PERSON") && costOfWhatTurn(s)?.kind === "product")
      // Y el costo del envío calculado por el código (18/12): el importe, la pregunta por el lugar o el texto de que lo confirma una persona.
      || (gate.gate === 14 && byFare))
      // En el modo redactado la consulta de envío sigue, y lo que se decida sale con la 14 por detrás (o la 15, si frenó la obra social).
      || (gate.gate === 14 && (decision.gate === 14 || decision.gate === 15) && (redactedShipping(s, form ?? null) || (decision.topic === "obras_sociales" && insurerShippingTurn(s, deps.knowledge, form ?? null))));
  if (!sameGate) return { action: "recalculate", reason: "GATE_CHANGED" };
  // El aviso de la espera: con el menú otra vez con la palabra o la ventana cerrada no se manda, salga por la compuerta que salga.
  if (decision.reason === "WAIT_NOTICE" && (s.status === "pending" || windowClosed(s))) return { action: "recalculate", reason: "GATE_CHANGED" };
  // Y se mira la ficha de ahora: el pedido tiene que seguir esperando, el aviso automático no puede haber salido ya, y el texto tiene que ser el de esta hora.
  if (decision.reason === "WAIT_NOTICE" && form !== undefined) {
    const still = isWaiting(form) && deps.knowledge !== null && (decision.priority || !form.askedKinds.includes("wait_notice")) && waitNoticeText(form, deps.knowledge, new Date(s.now)) === decision.text;
    if (!still) return { action: "recalculate", reason: "ORDER_CHANGED" };
  }
  // La pregunta que sigue al cierre del menú: si el menú volvió a tener la palabra, o cerró la ventana de 24 horas, ya no se manda.
  if (orderText && gate.action === "order_summary" && (s.status === "pending" || windowClosed(s))) return { action: "recalculate", reason: "GATE_CHANGED" };

  // El permiso para armar el resumen de un pedido suelto se vence si alguien ya lo contestó.
  if (gate.action === "pass" && decision.orderSummaryAllowed !== looseOrderSummaryAllowed(s)) return { action: "recalculate", reason: "ORDER_SUMMARY_CHANGED" };

  // 4. Con qué se decidió.
  // La sucursal con que se decide puede ser la que el cliente contestó cuando el agente se la preguntó.
  if (effectiveBranchId(s, deps) !== decision.branchId) return { action: "recalculate", reason: "BRANCH_CHANGED" };
  // Leída igual que al decidir: un valor que no es ninguna de las dos modalidades es "no se sabe".
  const orderMode = s.orderMode === "pickup" || s.orderMode === "delivery" ? s.orderMode : null;
  if (orderMode !== decision.orderMode) return { action: "recalculate", reason: "ORDER_MODE_CHANGED" };
  // Una respuesta que nombra sucursales, o que dice "todas", no se puede mantener sin la lista de hoy.
  const names = deps.branchNames;
  const used = Object.entries(decision.usedBranchNames);
  if ((used.length > 0 || decision.branchSet !== null) && !names) return { action: "recalculate", reason: "BRANCH_NAME_CHANGED" };
  if (names && used.some(([id, name]) => !Object.hasOwn(names, id) || names[id] !== name)) return { action: "recalculate", reason: "BRANCH_NAME_CHANGED" };
  if (names && decision.branchSet !== null && Object.keys(names).sort().join("|") !== decision.branchSet) return { action: "recalculate", reason: "BRANCH_NAME_CHANGED" };
  if ((deps.knowledge?.version ?? null) !== decision.knowledgeVersion) return { action: "recalculate", reason: "KNOWLEDGE_VERSION_CHANGED" };
  if ((s.metricsConfigVersion ?? null) !== decision.metricsConfigVersion) return { action: "recalculate", reason: "METRICS_CONFIG_CHANGED" };

  if (decision.action !== "reply" && decision.action !== "suggest") return { action: "keep", reason: "UNCHANGED" };

  // El texto de un beneficio puede decir si hoy aplica, y hasta cuándo vale: al otro día se arma de nuevo.
  if (decision.template === "BENEFIT_INFO" && arDay(decision.decidedAt) !== arDay(s.now)) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
  // "Un compañero te confirma el precio… en breve": si el chat cerró o abrió, se arma de nuevo.
  // Se mira qué dice, no cómo termina: detrás puede ir el aviso de un beneficio (revisión de Codex).
  if (decision.template === "PRICE_TO_PERSON" && decision.text !== null && deps.knowledge !== null && deps.knowledge !== undefined) {
    const when = answerWhen(deps.knowledge, new Date(s.now)).kind;
    const saysOpen = decision.text.includes(" en breve."), saysClosed = decision.text.includes(OUT_OF_HOURS_PREFIX) || decision.text.includes("Te respondemos ");
    if ((when === "open") !== saysOpen || (when === "closed") !== saysClosed) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
  }
  // Pedirle la calle y la altura sirve solo con el servicio de mapas: si se apagó, se decide de nuevo (revisión de Codex).
  // Lo mismo la sucursal que eligió el mapa midiendo desde una dirección, y la pregunta por el barrio de una calle que el mapa no ubicó.
  if ((decision.template === "ASK_NEAR_PLACE" || decision.template === "BRANCHES_NEAR") && decision.text !== null && !geoOn(s.config, "nearness")
    && (decision.text.includes(NEAR_ASK_TEXT) || decision.text.includes(NEAR_OFFER_TEXT) || decision.text.includes(NEAREST_START) || (decision.template === "ASK_NEAR_PLACE" && decision.text.includes(PLACE_ASKS.locality)))) {
    return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
  }
  // Hoy es un día especial de envíos y la respuesta es de otro día: se arma de nuevo, con el aviso de hoy si corresponde.
  if (arDay(decision.decidedAt) !== arDay(s.now) && (deps.knowledge?.specialShippingDays?.() ?? []).some((day) => day.date === arDay(new Date(s.now)))) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
  // "Hoy, 24 de diciembre, los envíos se entregan hasta…": al otro día ya no es hoy.
  if (decision.text !== null && /Hoy, \d{1,2} de \p{L}+, (?:los envíos se entregan|no hay envíos)/u.test(decision.text) && arDay(decision.decidedAt) !== arDay(s.now)) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
  // Una pregunta del pedido que dice algo de este momento (el chat está cerrado, qué sucursales siguen abiertas): con otra hora se arma de nuevo.
  if (orderText && decision.text !== null && [OUT_OF_HOURS_PREFIX, OPEN_TODAY_START, NONE_OPEN_TODAY_TEXT].some((t) => (decision.text as string).includes(t))) {
    const callCenter = deps.knowledge?.callCenter?.(new Date(s.now)) ?? null;
    const today = callCenter?.days.find((day) => day.offset === 0) ?? null;
    const open = (at: Date) => JSON.stringify(deps.knowledge?.openBranchesNow?.(new Date(at)) ?? []);
    // Ya abrió el chat, es otro día, o cambió qué sucursales están abiertas.
    if (callCenter === null || today === null || today.ranges === null || isOpenAt(today.ranges, callCenter.time) || arDay(decision.decidedAt) !== arDay(s.now) || open(decision.decidedAt) !== open(s.now)) {
      return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
    }
  }
  // La promoción dicha con una aclaración tiene que seguir vigente.
  if (orderText && decision.usedKeys.length > 0 && (!deps.knowledge || !deps.knowledge.stillHolds(decision.usedKeys, decision.decidedAt, s.now))) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
  // Un texto fijo que no cita nada del conocimiento no se vence con él.
  if (decision.reason === "IDENTITY_QUESTION" || decision.reason === "GREETING" || fixedText) return { action: "keep", reason: "UNCHANGED" };
  // La respuesta del envío dice algo de este momento (si es domingo, cuándo se retoma) y no vale con un pedido en curso.
  // El costo del envío calculado (18/12) vale para la planilla y el día con que se calculó, con el servicio de mapas prendido y la misma consulta.
  if (byFare) {
    const knowledge = deps.knowledge;
    if (knowledge === null || !faresByCode(s, knowledge) || (fareTurn(s, knowledge, form ?? null) === null && !orderFareTurn(s, form ?? null)) || arDay(decision.decidedAt) !== arDay(s.now)) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
    if (decision.template === "SHIPPING_FARE") {
      const fare = knowledge.deliveryZones?.().find((zone) => zone.name === decision.shippingFare?.zone)?.fare ?? null;
      // La fila de la zona tiene que ser la misma con que se calculó: el límite y los dos importes.
      const table = decision.shippingFare?.table;
      if (fare === null || decision.shippingFare === undefined || table === undefined || fare.limitKm !== table.limitKm || fare.upTo !== table.upTo || fare.beyond !== table.beyond || decision.text !== fareText(decision.shippingFare.fare)) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
      // El importe tiene que ser uno de los dos de esa fila, y el del cálculo que quedó en la ficha con la planilla de ahora (revisión de Codex):
      // un importe guardado con otra fila, o con la zona saliendo de otra sucursal, no pasa.
      if (decision.shippingFare.fare !== fare.upTo && decision.shippingFare.fare !== fare.beyond) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
      const stored = form?.delivery;
      if (stored !== undefined && stored.zone !== null) {
        const now = deliveryNow(stored, { zones: knowledge.deliveryZones?.() ?? [], doubtKm: knowledge.deliveryDoubtKm?.() });
        if (now === null || now.zone !== decision.shippingFare.zone || now.fare !== decision.shippingFare.fare) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
      }
    }
    if (decision.template === "SHIPPING_TO_PERSON" && decision.text !== null) {
      // Si el chat cerró o abrió, el texto es otro.
      const closed = answerWhen(knowledge, new Date(s.now)).kind === "closed", saysClosed = decision.text.includes(OUT_OF_HOURS_PREFIX) || decision.text.includes("Te respondemos ");
      if (closed !== saysClosed) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
    }
    return { action: "keep", reason: "UNCHANGED" };
  }
  if (decision.reason === "SHIPPING_INFO" && faresByCode(s, deps.knowledge) && decision.text === shippingInfoFor(s, deps.knowledge, form ?? null, true)) return { action: "keep", reason: "UNCHANGED" };
  if (decision.reason === "SHIPPING_INFO") return decision.text === shippingInfoFor(s, deps.knowledge, form ?? null) ? { action: "keep", reason: "UNCHANGED" } : { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
  // La despedida lleva el saludo de la parte del día: si cambió ("buen día" y ya es la tarde), se arma de nuevo.
  if (decision.reason === "FAREWELL") return decision.text === farewellText(new Date(s.now)) ? { action: "keep", reason: "UNCHANGED" } : { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
  // La pregunta por la sucursal no cita el conocimiento, pero nombra las sucursales: con otra versión se arma de nuevo (más arriba).
  if (decision.reason === "BRANCH_ASKED") {
    // "¿A qué hora cierran hoy?" y ya es otro día: la respuesta a la pregunta no serviría para contestar.
    const day = (at: Date) => new Date(new Date(at).getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
    if ((decision.topic === "horarios" || decision.redacted?.topics.includes("horarios") === true) && day(decision.decidedAt) !== day(s.now)) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
    return { action: "keep", reason: "UNCHANGED" };
  }

  // Una respuesta redactada dice "hoy", si algo está abierto ahora, o cuándo contesta una persona: es de este momento.
  if (decision.redacted !== undefined) {
    const open = (at: Date) => JSON.stringify(deps.knowledge?.openBranchesNow?.(new Date(at)) ?? []);
    if (deps.knowledge === null || arDay(decision.decidedAt) !== arDay(s.now) || (decision.redacted.topics.includes("horarios") && open(decision.decidedAt) !== open(s.now))
      // El cierre es el que corresponde a como se armó (revisión de Codex): si pedía la calle para calcular el costo, o si se lo dejaba a una persona.
      // Y el cálculo del costo tiene que seguir como estaba: si se habilitó o se apagó después de decidir, el cierre sería otro.
      // Una decisión de antes, sin ese dato: el de siempre, o el que pide la calle si el costo lo calcula el código.
      || (decision.redacted.fare !== undefined && decision.redacted.fare.on !== faresByCode(s, deps.knowledge))
      || !(decision.redacted.fare !== undefined ? [decision.redacted.fare.byCode] : [false, ...(faresByCode(s, deps.knowledge) ? [true] : [])])
        .some((byCode) => closingText(decision.redacted?.pending ?? [], answerWhen(deps.knowledge as KnowledgeSource, new Date(s.now)), decision.redacted?.plan ?? null, byCode) === decision.redacted?.closing)) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
  }

  // 5. Una respuesta lista: lo que cita tiene que seguir valiendo, y el modo la tiene que permitir.
  if (!deps.knowledge) return { action: "recalculate", reason: "KNOWLEDGE_NOT_LOADED" };
  if (!deps.knowledge.stillHolds(decision.usedKeys, decision.decidedAt, s.now)) return { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
  return { action: "keep", reason: "UNCHANGED" };
}
