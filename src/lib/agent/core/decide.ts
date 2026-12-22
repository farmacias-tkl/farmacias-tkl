/**
 * La decisión del agente para una foto de la conversación.
 *
 * En orden, y cada paso puede cortar:
 *   1. Compuertas 1 a 14 en código (gates.ts). Ninguna llama al modelo.
 *   2. Filtro de datos personales sobre la conversación.
 *   3. Compuerta 15: obra social que no está en la lista, sin conocimiento o sin sucursal.
 *      El agente nunca responde que una obra social no se trabaja: deriva.
 *      Después, la pregunta por quién atiende ("¿sos un bot?"): la responde el código con un
 *      texto fijo, sin modelo. Si viene junto con otra consulta, el modelo responde la consulta
 *      y el código antepone "Soy el asistente de TKL." (paso 9).
 *   4. Control final sobre lo que se le va a mandar al modelo. Recién acá puede haber una
 *      llamada al modelo.
 *   5. Clasificar. El tema y la intención se validan contra las listas.
 *   6. El código elige el conocimiento: el de ese tema, para esa sucursal y esa fecha. Cada
 *      entrada pasa por el filtro y por el control final.
 *   7. Redactar, y las reglas sobre el texto (post-rules.ts).
 *   8. Segunda lectura: solo el texto y las entradas citadas.
 *   9. Permisos efectivos: qué deja hacer el modo con esa acción.
 *
 * La sucursal (12/12): si la consulta depende de una sucursal y no se sabe cuál es, el agente
 * pregunta una vez con un texto fijo en vez de derivar, y lo que el cliente contesta lo lee el
 * código (branch-question.ts). Con la sucursal identificada, sigue con la consulta original.
 *
 * Decisiones del 12/12 (Dirección/Supervisión):
 *   - Lo que clasifica el modelo y resuelve una persona va antes que el tema: un asunto (pago,
 *     cancelación, magistral, tope de obra social; operator-matters.ts), un pedido ("quiero hacer
 *     un pedido" es un pedido aunque no tenga tema) y la insistencia ("¿y mi pedido?"), que
 *     además marca prioridad. El agente nunca confirma un pago.
 *   - Obra social sin modalidad: no se deriva por eso; vale la regla de la consulta (insurer-reply.ts).
 *   - El horario siempre nombra la sucursal: si lo que redactó el modelo no la nombra, sale la
 *     oración del código (hours-text.ts).
 *   - Una respuesta informativa no cierra con una pregunta que empuja: se saca (tone-rules.ts).
 *   - Si el cliente solo agradece después de que lo atendió un operador, el agente calla (closing.ts).
 *
 * Cualquier falla, duda o rechazo deriva a una persona. No se reintenta nada.
 *
 * La decisión lleva códigos de listas cerradas, claves del conocimiento y cantidades. El único
 * texto es el de la respuesta, que salió del modelo y pasó las reglas, o que armó el código. El resumen de un pedido
 * es del 7b: acá queda anotado que corresponde (`orderSummary`), sin armarlo.
 *
 * PURO, salvo el modelo, que se pasa desde afuera.
 */
import { answersOnlyBranch, askBranchAmongText, askBranchText, matchBranch, readBranchDialog, type BranchDialog, type KnownBranch } from "./branch-question";
import { askedDays, asksOtherWeek, asksWeek, resolveDays, type KnownDay } from "./asked-day";
import { FAREWELL_START, farewellText, isClosingOnly } from "./closing";
import { finalCheck, finalCheckMessages, leakCodes, type LeakCode } from "./final-check";
import { CLAIM_TEXT, HANDOFF_AGAIN_TEXT, HANDOFF_TEXT, claimClosedText, claimSaid, handoffSaid, isClaimingNow, withoutHandoff } from "./handoff";
import { GREETING_TEXT, isGreetingOnly } from "./greeting";
import { branchLabel, dateSaid, hoursText, hoursWeekText, joinHoursTexts, namesOnlyBranch, openElsewhereText, type HoursDay } from "./hours-text";
import { othersInZone } from "./branch-list";
import { asksWhichOpen, openBranchesOn } from "./open-branches";
import { ORDER_HOURS_PREFIX, OUT_OF_HOURS_PREFIX, answersLaterText, chatDayText, chatWeekText, closedWaitText, isOpenAt, nextOpening, openNowText, orderHoursText, outOfHoursText, resumesAfterNoShippingDay, resumesText, saysWhenResumes, type CallCenterDay } from "./call-center-hours";
import { asksAddress, asksSeveralBranches, branchAddressText, mentionsBranch, withoutStreetWord } from "./branch-address";
import { relevantPromotions } from "./promo-relevance";
import { asksCap, asksCapClearly, asksClinical, COMPOUNDED_TEXT, insistsInText, MATTER_RULES, matterAction, matterInText, PAYMENT_RECEIPT_TEXT, saysCancellation, type MatterReason, type MatterTemplate } from "./operator-matters";
import { clinicalTurn, menuInCharge, runGates, windowClosed, type DeriveReason, type GateOutcome, type SilentReason } from "./gates";
import { haversineKm, type GeoClient } from "./geo";
import { areaKey, isCityLocality, isPublicPlace, samePlaceName, searchArea } from "./geo-areas";
import { deliveryFor, deliveryNow, geoFor, geoOn, knownPlaces, locateMessage, nearestToMessage, shippingGeoFor, shippingGeoOn, type DeliveryInfo } from "./geo-locate";
import { areaSaid, destinationArea, withArea } from "./shipping-destination";
import { fareOutcome, fareText, isCityZone, shippingPlace, toPersonText, SHIPPING_ASK_CROSS, SHIPPING_ASK_LOCALITY, SHIPPING_ASK_STREET, SHIPPING_ASK_STREET_AGAIN, SHIPPING_FREE_TEXT, type PersonWhy } from "./shipping-fare";
import { PLACE_ASKS, answeredPlace, asksPlace, crossPlaces, placeAt, namesRecipient, placeText, streetOf, type PlaceAsk, type PlaceText } from "./geo-place";
import { ALSO_NEAR_KM, NEAR_ASK_AREA_TEXT, NEAR_ASK_TEXT, NEAR_OFFER_TEXT, affirmedPlaceIn, asksNearness, knownPlacesIn, looksLikeStreet, nearPlaceText, nearestText, placeDoubt, placePartOf } from "./nearness";
import { ASK_DELIVERY_ZONE_START, SAYS_DELIVERY, zoneNamedIn } from "./delivery-zone";
import { specialDaysAsked, specialShippingText } from "./special-shipping";
import { priceToPersonText, productSaid, readPriceTurn } from "./price-inquiry";
import { answerWhen } from "./redacted-closing";
import { benefitPlaceNotice, benefitText, benefitsNamed, readBenefitTurn, type Benefit } from "./benefits";
import { withoutDates } from "./asked-day";
import { isWaiting, nextOrderStep, WAIT_MINUTES, waitNoticeText, type OrderReason, type OrderTemplate } from "./order-flow";
import { hasOrder, isActive, planOf, setField, type OrderForm } from "./order-form";
import { ASK_ADDRESS_TEXT, ASK_MODE_TEXT, outOfHoursLead } from "./order-texts";
import { isContraceptivePlan, namesContraceptive, PLAN_PICKUP_END, withContraceptivePlan, withoutVariantBase } from "./plans";
import { answersShippingAddress, asksShipping, asksOnlyShippingCost, asksShippingAddress, bringsAddress, DEFAULT_SHIPPING_ZONES, isGeneralShippingTurn, costAnswerAddress, isShippingCostFollowUp, whenOrCostText, whenOrCostTurn, costOfWhatTurn, COST_OF_WHAT_ASK, NO_SHIPPING_DAYS_TEXT, planOrderShippingText, shippingInfoText, saysInProgress, shippingReason, shippingSaid, type ShippingReason } from "./shipping";
import {
  INTENTS, MATTERS, QUERY_KINDS, TOPICS, type AgentModel, type ClassifyOutput, type Intent, type KnowledgeSource, type Matter, type ModelEntry, type ModelFailure, type ModelMessage, type ModelResult,
  type ModelUsage, type SelectFailure, type Topic,
} from "./model";
import {
  DEFAULT_PII_FILTER_CONFIG, filterConversation, filterKnowledgeText, type FilteredMessage, type PiiCounts, type PiiFilterConfig,
  type SafeText,
  readSafeText,
} from "./pii-filter";
import { joinKey } from "../channel/types";
import { MENU_ORDER_FLOW_FRAGMENT, MENU_ORDER_OPTION } from "./gate-patterns";
import { CONFIRMED_BY_A_PERSON, INSURER_UNDER_REVIEW_ORDER_TEXT, INSURER_UNDER_REVIEW_START, INSURER_UNDER_REVIEW_TEXT, STATES_AN_AMOUNT, insurerOutcome, isPlainName, planBranches, type InsurerMode, type InsurerOutcome, type InsurerTemplate } from "./insurer-reply";
import { checkDraft, INSURER_DENIAL, MAX_REPLY_CHARS, type PostRule } from "./post-rules";
import type { RedactedRule } from "./facts";
import { asksPrice, dayOptions, PRICE_ASK_TEXT, readQueries, redactedReply, type Query, type RedactedInfo } from "./redacted";
import { asksForProduct, orderedInSegment, type ClaimSignals } from "./text-rules";
import { ASSISTANT_IDENTITY_PREFIX, ASSISTANT_IDENTITY_TEXT, asksIdentity, dropClosingQuestion, isIdentityQuestion, statesIdentity } from "./tone-rules";
import { askServicePlaceText, SERVICE_ASK_TEXT, SERVICE_PRODUCT_START, SERVICE_PRODUCT_TEXT, asksIfDone, asksPaperwork, asksSpecificApplication, readPlace, readServiceDialog, serviceAnswer, serviceConditions, servicesAsked, servicesOf, type Place, type ServicesAsked } from "./service-flow";
import { GENERAL_APPLICATIONS, placeOptions, readNamedPlace, serviceOptions, withoutDiscarded, type NamedPlace, type PlaceOption, type ServiceOption } from "./choices";
import type { AgentMode, ConversationSnapshot, OrderMode, SnapshotMessage } from "./types";

export type DecisionAction = "reply" | "suggest" | "derive" | "silent";

export type DecisionReason =
  | SilentReason | DeriveReason | "CLAIM" | "ORDER_FLOW_CLOSED" | ShippingReason
  // La consulta general de envío que contesta el código: las zonas, y que pase la dirección (17/12)
  | "SHIPPING_INFO"
  // El costo del envío calculado por el código (18/12): el importe dicho al cliente, y la consulta que cae en la franja de duda de la distancia
  | "SHIPPING_FARE" | "SHIPPING_COST_DOUBT"
  // Compuerta 15
  | "INSURER_NOT_LISTED" | "INSURER_NO_DATA" | "INSURER_NOT_ACCEPTED" | "INSURER_MODE_UNKNOWN" | "PROGRAM_AMOUNT_ASKED"
  // Antes del modelo
  | "FINAL_CHECK" | "KNOWLEDGE_NOT_LOADED" | "IDENTITY_QUESTION"
  // Solo un saludo: el agente saluda y pregunta en qué puede ayudar, una vez
  | "GREETING"
  // La sucursal: el agente la preguntó, o lo que contestó el cliente no identifica una
  | "BRANCH_ASKED" | "BRANCH_NOT_IDENTIFIED"
  // El cliente solo agradece o cierra después de que lo atendió un operador: el cierre es del operador
  | "CLOSING_AFTER_OPERATOR"
  | "FAREWELL"
  | "FAREWELL_ALREADY_SAID"
  // El modelo
  | "MODEL_REFUSAL" | "MODEL_INVALID_OUTPUT" | "MODEL_ERROR" | "NO_CLEAR_TOPIC" | "INTENT_NOT_HANDLED"
  // Lo que clasificó el modelo y resuelve una persona: quiere hacer un pedido, insiste, o es uno de los asuntos de MATTERS
  | "ORDER_REQUESTED" | "CUSTOMER_INSISTS" | MatterReason
  // La toma de pedido por conversación (rama 3): una pregunta del pedido, el pedido pasó al equipo,
  // se anotó algo en un pedido ya pasado, o el cliente solo agradece con el pedido en manos del equipo
  | OrderReason
  // Una consulta clínica en lo que escribió: no la responde el agente, ni contesta otra cosa del mismo mensaje
  | "CLINICAL_QUESTION"
  // El conocimiento
  | SelectFailure | "KNOWLEDGE_ENTRY_REJECTED" | "DAY_CHANGED"
  // La respuesta
  | "DRAFT_REJECTED" | "NOT_SUPPORTED" | "INSURER_ACCEPTED" | "INSURER_OTHER_BRANCHES" | "PROGRAM_ACCEPTED" | "ANSWERED" | "ANSWERED_BY_CODE"
  // Servicios (14/12): pregunta si le aplican un medicamento o producto puntual. Lo confirma una persona.
  | "SERVICE_PRODUCT_ASKED"
  // El modo redactado (17/12): la respuesta que redactó el modelo con los datos, la pregunta por el
  // producto de un precio, y un precio que lo confirma una persona
  | "REDACTED" | "PRICE_ASKED" | "PRICE_TO_PERSON"
  // La decisión dejó de valer dos veces seguidas antes de mandarse (turn.ts): pasa a una persona
  | "DECISION_EXPIRED";

/** Respuestas que arma el código con un texto fijo. El texto lo pone quien ejecuta la decisión, con la redacción aprobada. */
export type DecisionTemplate = InsurerTemplate | "ASSISTANT_IDENTITY" | "GREETING" | "ASK_BRANCH" | "ASK_BRANCH_AMONG" | "ASK_SERVICE_BRANCH" | "SERVICE" | "SERVICE_PRODUCT" | "HOURS" | "OPEN_BRANCHES" | "BRANCH_ADDRESS" | "CHAT_HOURS" | "HANDOFF" | "HANDOFF_AGAIN" | "SHIPPING_FARE" | "SHIPPING_FREE" | "SHIPPING_ASK_PLACE" | "SHIPPING_TO_PERSON" | "BRANCHES_NEAR" | "ASK_NEAR_PLACE" | "OUT_OF_HOURS_AGAIN" | "PRICE_ASK" | "PRICE_TO_PERSON" | "CLAIM_NOTICE" | "OUT_OF_HOURS" | "ORDER_HOURS" | "FAREWELL" | "SHIPPING_INFO" | MatterTemplate | OrderTemplate;

export interface Decision {
  action: DecisionAction;
  reason: DecisionReason;
  /** La compuerta que frenó, si alguna. 0 es la foto mal armada. */
  gate: number | null;
  /** Hay que avisarle a una persona. Siempre en una derivación; en una respuesta, cuando el cliente está haciendo un pedido. */
  needsHuman: boolean;
  /**
   * La conversación es prioridad para el operador (12/12): un reclamo, una urgencia o un cliente
   * que insiste. Es un dato aparte de `needsHuman`. En la conversación real se conecta en la etapa 1.
   */
  priority: boolean;
  topic: Topic | null;
  /** El asunto que clasificó el modelo y resuelve una persona (pago, cancelación, magistral, tope), si alguno. */
  matter: Matter | null;
  intent: Intent | null;
  /** La respuesta o la sugerencia. Solo sale del modelo, después de las reglas y de la segunda lectura. */
  text: string | null;
  template: DecisionTemplate | null;
  /** El pedido cerró su recorrido por el menú: corresponde el resumen interno (7b), atado al mensaje de cierre. */
  orderSummary: { closingMessageId: string } | null;
  /**
   * Esta decisión no frena el resumen interno de un pedido. No dice que haya un pedido: si lo
   * hay, lo decide el 7b. Es lo que deja con resumen a "quiero X a domicilio".
   */
  orderSummaryAllowed: boolean;
  claim: ClaimSignals | null;
  usedKeys: string[];
  /** El importe del envío que se le dijo (18/12), con su zona: antes de mandarlo se mira que la planilla siga diciendo lo mismo. Ni la dirección ni las coordenadas. */
  shippingFare?: { zone: string; fare: number; table: { limitKm: number; upTo: number; beyond: number } };
  knowledgeVersion: number | null;
  verification: {
    failedRule: RedactedRule | null; secondReading: "supported" | "unsupported" | "failed" | "not_run";
    /** Modo redactado (17/12): los textos del modelo que no pasaron una regla, en orden. Con uno solo, se redactó de nuevo y el segundo pasó. No se guarda: es para Probar. */
    rejections?: Array<{ rule: RedactedRule; sentence: string | null }>;
    /** Se le pidió al modelo que redacte de nuevo. Falso con un rechazo: lo que escribió tenía forma de dato y no volvió al modelo. */
    retried?: boolean;
  };
  modelUsage: ModelUsage[];
  /** Cuántos datos reemplazó el filtro, por tipo. `null` si no llegó a correr. */
  replaced: PiiCounts | null;
  /** Qué formas de dato encontró el control final. Códigos, nunca el texto. */
  leakCodes: LeakCode[];
  /** Con qué se decidió, para poder revalidar (revalidate.ts). */
  branchId: string | null;
  orderMode: OrderMode | null;
  /**
   * Con qué sucursal se contesta (16/12): la que nombra el cliente, si nombra una; si no,
   * `branchId`. Sale de los mismos mensajes que la decisión: no hace falta revalidarla aparte.
   */
  answerBranchId: string | null;
  /** Lo que eligió el modelo al clasificar, con el nombre que tiene en la planilla. `null`: no clasificó, o no devolvió las opciones. */
  choice: { services: string[]; place: { kind: PlaceOption["kind"]; name: string } | null } | null;
  /** Los nombres de sucursal con los que se armó una respuesta sobre una obra social. */
  usedBranchNames: Readonly<Record<string, string>>;
  /** Si la respuesta dice "todas nuestras sucursales": los ids de las sucursales que existían. Si no, `null`. */
  branchSet: string | null;
  /** De qué conversación y de qué tramo es. La clave es de identificadores, no de texto. */
  conversationKey: string;
  segmentStartAt: number | null;
  /** Si el tema estaba habilitado para responder cuando se decidió. */
  topicEnabled: boolean | null;
  metricsConfigVersion: number | null;
  decidedAt: Date;
  /** El último mensaje público del cliente que se tuvo en cuenta. */
  lastCustomerMessageId: string | null;
  /** Solo en el modo redactado: de qué eran las consultas, qué quedó para una persona y cómo se cerró. */
  redacted?: RedactedInfo;
  /** El último mensaje público, de quien sea, cuando se decidió. Si después aparece otro que no es del cliente, alguien ya contestó. */
  lastPublicMessageId: string | null;
}

export interface DecideDeps {
  model: AgentModel;
  /** `null`: no hay ninguna versión confirmada del conocimiento. */
  knowledge: KnowledgeSource | null;
  /** Nombre de cada sucursal, por su id. Lo usa el código para nombrarla en una respuesta. */
  branchNames?: Readonly<Record<string, string>>;
  /** El servicio de mapas (15/12). Se usa solo con el interruptor de la configuración prendido. */
  geo?: GeoClient;
}

/** Cuántas entradas escritas por el código (promociones) puede llevar una respuesta. */
export const MAX_CODE_ENTRIES = 3;
/** Los días del horario que se le mandan al modelo. Los que siguen los contesta solo el código. */
const HOURS_DAYS_SENT = 7;

/** Cuántos mensajes, como mucho, se le mandan al modelo: los últimos del tramo. */
export const MAX_MODEL_MESSAGES = 30;

const AUTHOR: Record<FilteredMessage["author"], ModelMessage["author"]> = { customer: "cliente", bot: "menu", operator: "operador", agent: "agente" };

export const FAILURE_REASON: Record<ModelFailure, "MODEL_REFUSAL" | "MODEL_INVALID_OUTPUT" | "MODEL_ERROR"> = { refusal: "MODEL_REFUSAL", invalid_output: "MODEL_INVALID_OUTPUT", error: "MODEL_ERROR" };

/**
 * Qué permite el modo con una respuesta lista: en "solo sugerir" no hay respuesta pública
 * aunque el tema esté habilitado; en los otros dos, solo si el tema está habilitado.
 * Con `draftOnly` (conversaciones reales, 22/12), un tema apagado no da nada: `null`, y cada recorrido
 * pasa a una persona antes de redactar, ubicar o consultar el mapa. Es obligatorio para que ningún
 * llamado se olvide del permiso.
 */
export function effectiveAction(mode: AgentMode, topic: Topic, enabledTopics: readonly string[], draftOnly: boolean | undefined): "reply" | "suggest" | null {
  if (mode === "off") return null;
  if (draftOnly === true && !enabledTopics.includes(topic)) return null;
  if (mode === "suggest") return "suggest";
  return enabledTopics.includes(topic) ? "reply" : "suggest";
}

/**
 * Qué permite el modo con la respuesta a "¿sos un bot?". No es de ningún tema: sale como
 * respuesta solo si el agente ya responde algún tema; si no, queda como sugerencia.
 */
export function identityAction(mode: AgentMode, enabledTopics: readonly string[]): "reply" | "suggest" | null {
  if (mode === "off") return null;
  return mode !== "suggest" && enabledTopics.length > 0 ? "reply" : "suggest";
}

/** El último mensaje público del cliente de la foto. Es un identificador opaco, no texto. */
export function lastCustomerMessageId(s: ConversationSnapshot): string | null {
  if (!Array.isArray(s.messages)) return null;
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const m = s.messages[i];
    if (m?.author === "customer" && !m.isInternalNote) return typeof m.id === "string" ? m.id : null;
  }
  return null;
}

/** El último mensaje público de la foto, de quien sea, y si es del cliente. */
export function lastPublicMessage(s: ConversationSnapshot): { id: string | null; fromCustomer: boolean } | null {
  if (!Array.isArray(s.messages)) return null;
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const m = s.messages[i];
    if (m && !m.isInternalNote) return { id: typeof m.id === "string" ? m.id : null, fromCustomer: m.author === "customer" };
  }
  return null;
}

/** Día calendario de Argentina (UTC−3, sin horario de verano). */
const arDay = (at: Date) => new Date(at.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);

/** El uso que informó el modelo, copiado campo por campo: lo que no es de la lista no entra en la decisión. */
export function cleanUsage(u: ModelUsage | null | undefined, task: ModelUsage["task"]): ModelUsage | null {
  if (!u || typeof u !== "object") return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  return { task, model: typeof u.model === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(u.model) ? u.model : "", inputTokens: n(u.inputTokens), outputTokens: n(u.outputTokens), ms: n(u.ms) };
}

/** Un mensaje que es solo un saludo. */
const GREETING_ONLY = /^\s*(?:hola|buen(?:as|os)?(?:\s+(?:d[ií]as|tardes|noches))?|qu[eé] tal|gracias)(?:[\s,.!¡]+(?:hola|buen(?:as|os)?(?:\s+(?:d[ií]as|tardes|noches))?|qu[eé] tal))*[\s.!¡,]*$/iu;

const normalizeWord = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** Si el texto trae alguna palabra del nombre del contacto (de dos letras o más). */
function mentionsContact(text: string, contactNames: readonly string[]): boolean {
  const words = new Set(normalizeWord(text).split(/[^\p{L}]+/u));
  return contactNames.some((name) => normalizeWord(name).split(/[^\p{L}]+/u).some((w) => w.length >= 2 && words.has(w)));
}

export function conversationKey(s: ConversationSnapshot): string {
  const r = s.ref;
  return joinKey([r.provider, r.accountId, r.inboxId, r.channel, r.conversationId].map((p) => String(p)));
}
export function segmentMs(s: ConversationSnapshot): number | null {
  return s.segmentStartAt instanceof Date && !Number.isNaN(s.segmentStartAt.getTime()) ? s.segmentStartAt.getTime() : null;
}

/** Un pedido escrito suelto que pasó las compuertas: deja armar el resumen. La revalidación lo vuelve a mirar. */
export const looseOrderSummaryAllowed = (s: ConversationSnapshot): boolean => s.segmentStartAt !== null && asksForProduct(s.messages, s.segmentStartAt);

/** Los temas en que, sin sucursal, el agente la pregunta. Las promociones, solo si no son las mismas en todas. Lo demás no depende de eso. */
export const TOPICS_THAT_ASK_BRANCH: readonly Topic[] = ["horarios", "servicios", "retiro", "obras_sociales", "sucursales", "promociones"];

/** Las sucursales que atienden público y tienen un nombre que el código puede escribir. `null` si falta el nombre de alguna: no se arma una lista a medias. */
export function knownBranches(knowledge: KnowledgeSource | null, branchNames: Readonly<Record<string, string>>): KnownBranch[] | null {
  if (!knowledge) return null;
  const out: KnownBranch[] = [];
  for (const id of knowledge.publicBranchIds) {
    const name = Object.hasOwn(branchNames, id) ? branchNames[id] : null;
    if (typeof name !== "string" || !isPlainName(name)) return null;
    out.push({ id, name, locality: knowledge.branchLocality?.(id) ?? null, neighborhoods: knowledge.branchNeighborhoods?.(id) ?? [] });
  }
  return out;
}

const publicOf = (s: ConversationSnapshot) => (Array.isArray(s.messages) ? s.messages.filter((m) => m && !m.isInternalNote) : []);

/** La pregunta por la sucursal en esta conversación: si ya se hizo, y qué contestó el cliente. */
export function branchDialogOf(s: ConversationSnapshot, deps: Pick<DecideDeps, "knowledge" | "branchNames">): BranchDialog {
  return readBranchDialog(publicOf(s), knownBranches(deps.knowledge, deps.branchNames ?? {}) ?? [], segmentMs(s));
}
/** La sucursal con que se decide: la de la foto y, si no trae, la que el cliente contestó cuando el agente se la preguntó. */
export function effectiveBranchId(s: ConversationSnapshot, deps: Pick<DecideDeps, "knowledge" | "branchNames">): string | null {
  return s.branchId ?? branchDialogOf(s, deps).branchId;
}

/** La ventana para escribirle al cliente: 24 horas desde su último mensaje. */
const NOTICE_WINDOW_MS = 24 * 3_600_000;

/**
 * La decisión, y encima el aviso de fuera de horario (decisión del 12/12). Cuando la
 * conversación pasa a una persona sin que el agente le diga nada al cliente, y a esa hora el
 * Call Center no atiende, le avisa cuándo retoma; si es un pedido para una sucursal con horario
 * de pedidos propio y ya pasó, le avisa eso. El aviso no cambia la decisión: sigue pasando a
 * una persona. Sale solo con dato cargado (sin la hoja no se sabe, y no se dice nada), con el
 * agente habilitado para responder, y una vez por cierre.
 */
export async function decide(s: ConversationSnapshot, deps: DecideDeps): Promise<Decision> {
  return decideWithForm(s, deps, null);
}

/** La ficha del pedido con que se decide (order-agent.ts la trae ya actualizada con lo que el cliente acaba de escribir). */
export interface OrderTurn {
  form: OrderForm;
  /** Lo que el cliente escribió desde la última respuesta se leyó como parte del pedido. */
  consumed: boolean;
  /** Las sucursales más cercanas al lugar que el cliente acaba de dar, para sugerirle dónde retirar. */
  suggested?: readonly string[];
  /** Lo que falta para ubicar ese lugar (17/12). */
  askPlace?: PlaceAsk | null;
}

/** Los motivos de una respuesta informativa a la que se le puede sumar la próxima pregunta del pedido. */
export const ANSWERS: readonly DecisionReason[] = ["ANSWERED", "ANSWERED_BY_CODE", "INSURER_ACCEPTED", "INSURER_OTHER_BRANCHES", "PROGRAM_ACCEPTED", "REDACTED"];

/**
 * La decisión con la ficha del pedido. Sin ficha (`null`) es la de siempre. Con ficha, el agente
 * toma el pedido por conversación: pregunta lo que falta, de a una cosa, y cuando no falta nada
 * lo pasa al equipo. Si en el medio el cliente consulta otra cosa, se le contesta y la pregunta
 * que seguía va al final de esa respuesta.
 */
export async function decideWithForm(whole: ConversationSnapshot, deps: DecideDeps, order: OrderTurn | null): Promise<Decision> {
  // El aviso "te responden en breve" no contesta nada: se decide como si no estuviera.
  const s = withoutHandoff(whole);
  let d = s.clock === true ? await decideOnClock(s, deps, order) : await decideTurn(s, deps, order);
  d = waitDecision(d, s, deps, order?.form ?? null) ?? d;
  if (order !== null && deps.knowledge !== null && d.action === "reply" && d.text !== null && ANSWERS.includes(d.reason)
    && order.form.status === "en_armado" && hasOrder(order.form) && matterAction(s.config.mode, s.config.enabledTopics) === "reply") {
    const now = new Date(s.now);
    const step = nextOrderStep(order.form, {
      knowledge: deps.knowledge, branches: knownBranches(deps.knowledge, deps.branchNames ?? {}), now, consumed: false, suggested: order.suggested ?? [], askPlace: order.askPlace ?? null,
      outOfHoursSaid: noticeAlreadySaid(s, deps.knowledge, OUT_OF_HOURS_PREFIX, now),
    });
    const text = step.kind === "ask" ? `${d.text} ${step.text}` : null;
    if (step.kind === "ask" && text !== null && text.length <= MAX_REPLY_CHARS && leakCodes(text).length === 0) {
      d = { ...d, text, usedKeys: [...d.usedKeys, ...step.usedKeys], usedBranchNames: { ...d.usedBranchNames, ...step.usedBranchNames } };
    }
  }
  d = withSpecialShipping(d, s, deps, order?.form ?? null);
  d = withBenefitNotice(d, s, deps, order?.form ?? null);
  const closed = outOfHoursFor(d, whole, deps);
  if (closed !== null) d = { ...d, text: closed };
  const notice = hoursNoticeFor(d, whole, deps);
  return notice === null ? d : { ...d, ...notice };
}

/**
 * La regla general de fuera de horario (Dirección, 21/12). Todo texto que se le manda al cliente y deja algo para
 * una persona —la cobertura de una receta, un preparado magistral, un comprobante, un adjunto, un cambio en un
 * pedido ya pasado— dice cuándo se retoma la atención, con el calendario de ese momento (feriados, fines de semana,
 * el cambio de fecha a la medianoche). Es un solo lugar para todos los recorridos: mira la decisión ya armada, no
 * qué recorrido la armó. Lo que ya lo dice por su cuenta (el precio o el costo que confirma una persona, las
 * preguntas del pedido, el aviso de la espera) queda como está.
 *
 * Sin repetir: el aviso va una vez por cierre. Con el aviso ya dicho, una afirmación que deja la conversación marcada
 * para el operador dice cuándo se le responde («Te respondemos mañana desde las 9.»), y una pregunta al cliente queda sola. Si el texto termina en una pregunta,
 * el aviso va adelante y la pregunta queda al final, como en la toma del pedido.
 *
 * Devuelve el texto que le corresponde a esa decisión en ese instante, o `null` si no hay nada que agregar. La
 * revalidación la llama igual antes de enviar: si falta el aviso, se decide de nuevo.
 */
export function outOfHoursFor(d: Decision, s: ConversationSnapshot, deps: Pick<DecideDeps, "knowledge" | "branchNames">): string | null {
  const text0 = d.text;
  if (text0 === null || d.action === "silent" || deps.knowledge === null || saysWhenResumes(text0)) return null;
  // Deja algo para una persona: la conversación queda marcada para el operador, o el texto mismo anuncia que alguien lo confirma.
  if (!d.needsHuman && !CONFIRMED_BY_A_PERSON.some((sentence) => text0.includes(sentence))) return null;
  const now = new Date(s.now);
  const when = answerWhen(deps.knowledge, now);
  if (when.kind !== "closed") return null;
  const said = noticeAlreadySaid(s, deps.knowledge, OUT_OF_HOURS_PREFIX, now), asks = /\?\s*$/.test(text0);
  // Ya dicho: una pregunta queda sola, y sin nadie con algo pendiente no se promete una respuesta.
  if (said && (asks || !d.needsHuman)) return null;
  const text = said ? `${text0} ${answersLaterText(when.resumes)}` : asks ? `${outOfHoursLead(when.resumes)} ${text0}` : `${text0} ${outOfHoursLead(when.resumes)}`;
  return text.length > MAX_REPLY_CHARS || leakCodes(text).length > 0 ? null : text;
}

/**
 * En un pedido con envío (17/12): lo que dice la hoja "Envíos en días especiales" de hoy, y del día
 * para el que lo pide. Va al final de lo que se le contesta, una sola vez por tramo.
 */
/**
 * Un pedido con un beneficio que no vale en su modalidad (17/12): el pedido sigue, y se le avisa una vez, pegado a la respuesta.
 * El beneficio es el que nombró el cliente, o el que está cargado como la obra social del pedido.
 */
function withBenefitNotice(d: Decision, s: ConversationSnapshot, deps: DecideDeps, form: OrderForm | null): Decision {
  const benefits = deps.knowledge?.benefits?.(new Date(s.now)) ?? [];
  if (benefits.length === 0 || form === null || d.action !== "reply" || d.text === null || d.reason === "WAIT_NOTICE") return d;
  if (!hasOrder(form) || !isActive(form) || form.mode.value === null || form.mode.value === undefined) return d;
  const place = form.mode.value === "delivery" ? "envio" as const : "mostrador" as const;
  const said = saidInSegment(s);
  const named = benefitsNamed(said.filter((m) => m.author === "customer").map((m) => m.text as string).join(" . "), benefits, form.insurerIds ?? []);
  const texts = named.map((b) => benefitPlaceNotice(b, place)).filter((text): text is string => text !== null && !(d.text as string).includes(text) && !said.some((m) => m.author === "agent" && (m.text as string).includes(text)));
  const text = [d.text, ...texts].join(" ");
  return texts.length === 0 || text.length > MAX_REPLY_CHARS || leakCodes(text).length > 0 ? d : { ...d, text };
}

/** Empieza como una consulta: "atienden…", "trabajan con…", "cuánto…". Con eso, lo que escribió no es la respuesta a "¿qué sucursal?". */
const STARTS_QUERY = /^\s*(?:hola[\s,.!]*|buenas[\s,.!]*|buen(?:os)? d[ií]as?[\s,.!]*|y\s+)*(?:atienden|trabajan|aceptan|toman|tienen|ten[eé]s|hacen|venden|hay|cu[aá]nto|cu[aá]ndo|c[oó]mo|d[oó]nde|qu[eé]|necesito|quiero|quisiera|quer[ií]a|me (?:pod[eé]s|pueden|podr[ií]an?))(?!\p{L})/iu;
/** "Con envío a Villa Tal": dice a dónde iría. "A domicilio", "a mi casa" o "para mañana" no dicen el lugar. */
const NAMES_DESTINATION = /env[ií]os?\s+(?:a|hasta|para|en)\s+(?!domicilio|casa|mi\s|la\s+casa|el\s+d[ií]a|hoy|ma[ñn]ana|el\s+(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo))\p{L}/iu;
function withSpecialShipping(d: Decision, s: ConversationSnapshot, deps: DecideDeps, form: OrderForm | null): Decision {
  const special = deps.knowledge?.specialShippingDays?.() ?? [];
  if (special.length === 0 || form === null || d.action !== "reply" || d.text === null || d.reason === "WAIT_NOTICE") return d;
  if (!hasOrder(form) || !isActive(form) || form.mode.value !== "delivery") return d;
  const today = arDay(new Date(s.now));
  const said = saidInSegment(s);
  const named = said.filter((m) => m.author === "customer").flatMap((m) => specialDaysAsked(m.text as string, today, special).days);
  const days = special.filter((day) => day.date === today || named.includes(day));
  const texts = days.map((day) => specialShippingText(day, today)).filter((text) => !(d.text as string).includes(text) && !said.some((m) => m.author === "agent" && (m.text as string).includes(text)));
  const text = [d.text, ...texts].join(" ");
  return texts.length === 0 || text.length > MAX_REPLY_CHARS || leakCodes(text).length > 0 ? d : { ...d, text };
}

/** Lo que el cliente escribe mientras espera y no es una consulta ni un asunto: un saludo, o que insiste. */
const WAIT_INSIST_MAX_CHARS = 80;

/**
 * La espera al operador (Dirección/Supervisión, 12/12). El pedido ya pasó al equipo y nadie lo
 * tomó. Dos momentos, con el mismo texto del código:
 *  - pasaron 15 minutos sin que nadie escriba: un aviso, una sola vez;
 *  - el cliente vuelve a escribir o insiste: el aviso, y la conversación queda con prioridad.
 * Una consulta se responde con las reglas de siempre; un reclamo, una urgencia o un asunto para
 * una persona siguen su camino. Con un operador presente no llega hasta acá (compuerta 7).
 * El permiso es el de la toma de pedido: sin él no hay aviso, y la insistencia se deriva.
 */
function waitDecision(d: Decision, s: ConversationSnapshot, deps: DecideDeps, form: OrderForm | null): Decision | null {
  if (!isWaiting(form) || deps.knowledge === null) return null;
  // La ficha tiene que ser de esta conversación y de este tramo, y el tramo, conocido: una compra anterior no espera nada.
  if (segmentMs(s) === null || form.segmentStartAt !== segmentMs(s) || form.conversationKey !== conversationKey(s)) return null;
  // Con el menú otra vez con la palabra no se le escribe. Tampoco con la ventana de 24 horas cerrada.
  if (s.status === "pending" || d.reason === "MENU_ACTIVE" || windowClosed(s)) return null;
  const visible = s.messages.filter((m) => !m.isInternalNote);
  const last = visible[visible.length - 1];
  if (!last) return null;
  const allowed = matterAction(s.config.mode, s.config.enabledTopics) === "reply";
  const now = new Date(s.now);
  let priority: boolean;
  if (last.author === "customer" && s.clock !== true) {
    if (!allowed || d.matter !== null || d.claim !== null || d.reason === "URGENT") return null;
    const turn: SnapshotMessage[] = [];
    for (let i = visible.length - 1; i >= 0 && visible[i].author === "customer"; i--) turn.unshift(visible[i]);
    // Con un adjunto, o nombrando un asunto para una persona, no es solo un saludo o una insistencia.
    if (turn.some((m) => m.attachment !== null || (m.text !== null && matterInText(m.text) !== null))) return null;
    // Cada mensaje del turno es solo eso: un saludo, o una insistencia corta sin otra pregunta.
    const only = turn.every((m) => m.text !== null && (isGreetingOnly(m.text) || (insistsInText(m.text) && m.text.length <= WAIT_INSIST_MAX_CHARS && (m.text.match(/\?/g) ?? []).length <= 1 && !asksClinical(m.text))));
    // Lo leyó así el modelo, o lo dice con palabras. La receta o el envío del propio pedido (compuertas 13 y 14) no cambian eso.
    const byModel = d.reason === "GREETING" || d.reason === "CUSTOMER_INSISTS";
    const byWords = only && d.action === "derive" && (d.gate === null || d.gate === 10 || d.gate === 13 || d.gate === 14);
    if (!byModel && !byWords) return null;
    priority = true;
  } else {
    // Nadie escribió: solo si lo que frena es el cierre del menú, la receta o el envío del propio pedido, o nada.
    const quiet = d.text === null && (d.action === "silent" ? d.gate === null || d.gate >= 11 : d.action === "derive" && (d.gate === 13 || d.gate === 14));
    if (!quiet) return null;
    // Sin mensaje nuevo, la receta o el envío del pedido no se derivan otra vez: ya quedó para una persona.
    const nothing: Decision | null = d.action === "derive" ? { ...d, action: "silent", reason: "NO_CUSTOMER_MESSAGE" } : null;
    if (!allowed || form.readyAt === null || form.askedKinds.includes("wait_notice")) return nothing;
    const since = Math.max(form.readyAt, new Date(last.at).getTime());
    if (now.getTime() - since < WAIT_MINUTES * 60_000) return nothing;
    priority = false;
  }
  const text = waitNoticeText(form, deps.knowledge, now);
  if (text.length > MAX_REPLY_CHARS || leakCodes(text).length > 0) return null;
  return { ...d, action: "reply", reason: "WAIT_NOTICE", template: "WAIT_NOTICE", text, needsHuman: true, priority, topic: null, intent: d.intent };
}

/** Un modelo que no contesta: cuando se decide porque pasó el tiempo, no se llama al modelo. */
const failed = async () => ({ ok: false as const, failure: "error" as const, usage: null });
const NO_MODEL: AgentModel = { classify: failed, draft: failed, verify: failed, extract: failed };

/**
 * Se decide porque pasó el tiempo, no por un mensaje nuevo (`s.clock`): lo que ya se decidió
 * cuando llegó el último mensaje no se decide otra vez. Quedan los frenos de las compuertas; lo
 * demás es "nada nuevo", y de ahí puede salir el aviso de la espera.
 */
async function decideOnClock(s: ConversationSnapshot, deps: DecideDeps, order: OrderTurn | null): Promise<Decision> {
  // Tampoco al servicio de mapas: no hay ningún mensaje nuevo que ubicar.
  const d = await decideTurn(s, { ...deps, model: NO_MODEL, geo: undefined }, order);
  if (d.action === "silent") return d;
  if (d.action === "derive" && (d.gate === 9 || d.gate === 10 || d.gate === 11 || d.gate === 12)) return d;
  return { ...d, action: "silent", reason: "NO_CUSTOMER_MESSAGE", text: null, template: null, usedKeys: [], usedBranchNames: {}, branchSet: null, priority: false, modelUsage: [] };
}

/** ¿Ya se le dijo ese aviso de horario en este mismo cierre? Lo es si desde ese aviso el Call Center todavía no volvió a abrir. */
export function noticeAlreadySaid(s: ConversationSnapshot, knowledge: KnowledgeSource, prefix: string, now: Date): boolean {
  const moment = (c: { days: readonly CallCenterDay[]; time: string }) => `${c.days.find((day) => day.offset === 0)?.date ?? ""}T${c.time}`;
  return s.messages.some((m) => {
    if (m.author !== "agent" || m.isInternalNote || m.text === null || !m.text.includes(prefix)) return false;
    const then = knowledge.callCenter?.(new Date(m.at)) ?? null;
    const reopens = then === null ? null : nextOpening(then.days, then.time);
    const today = knowledge.callCenter?.(now) ?? null;
    // Sin poder saber cuándo reabría, vale si es del mismo día.
    if (then === null || today === null || reopens === null) return then !== null && today !== null && moment(then).slice(0, 10) === moment(today).slice(0, 10);
    return prefix === ORDER_HOURS_PREFIX ? moment(then).slice(0, 10) === moment(today).slice(0, 10) : `${reopens.date}T${reopens.from}` > moment(today);
  });
}

/** El aviso de horario que le corresponde a esa decisión en ese momento, o `null`. También lo usa la revalidación antes de enviar. */
export function hoursNoticeFor(d: Decision, s: ConversationSnapshot, deps: Pick<DecideDeps, "knowledge" | "branchNames">): { template: DecisionTemplate; text: string } | null {
  if (d.action !== "derive" || !d.needsHuman || d.text !== null || d.gate === 0 || deps.knowledge === null) return null;
  if (identityAction(s.config.mode, s.config.enabledTopics) !== "reply") return null;
  // El aviso de una derivación de un tema necesita el permiso de ese tema, igual que al revalidar.
  if (d.topic !== null && effectiveAction(s.config.mode, d.topic, s.config.enabledTopics, s.config.draftOnlyEnabledTopics) !== "reply") return null;
  const now = new Date(s.now);
  const knowledge = deps.knowledge;
  // No se le escribe al cliente con el menú todavía a cargo, ni con la ventana de 24 horas vencida.
  const lastCustomer = [...s.messages].reverse().find((m) => m.author === "customer" && !m.isInternalNote);
  if (menuInCharge(s) || d.reason === "PAYMENT_IN_MENU" || d.reason === "WINDOW_CLOSED" || lastCustomer === undefined || now.getTime() - new Date(lastCustomer.at).getTime() >= NOTICE_WINDOW_MS) return null;
  const said = (prefix: string) => noticeAlreadySaid(s, knowledge, prefix, now);
  const withNotice = (template: DecisionTemplate, text: string) => (text.length > MAX_REPLY_CHARS || leakCodes(text).length > 0 ? null : { template, text });
  const callCenter = knowledge.callCenter?.(now) ?? null;
  const today = callCenter?.days.find((day) => day.offset === 0) ?? null;
  // Sin el dato de hoy no se sabe si está atendiendo: no se dice nada.
  if (callCenter === null || today === null || today.ranges === null) return null;
  // Un reclamo lleva su propio texto (17/12), una vez por día, y solo si el cliente escribió lo último.
  const claiming = d.gate === 9 && isClaimingNow(s);
  if (claiming && (claimSaid(s) || s.clock === true || lastPublicMessage(s)?.fromCustomer !== true)) return null;
  if (!isOpenAt(today.ranges, callCenter.time)) {
    const resumes = resumesText(callCenter.days, callCenter.time);
    if (resumes === null) return null;
    // El aviso completo va una vez. Después, a cada mensaje nuevo se le dice cuándo se le responde: no queda sin texto.
    if (!claiming && said(OUT_OF_HOURS_PREFIX)) return s.clock === true || lastPublicMessage(s)?.fromCustomer !== true ? null : withNotice("OUT_OF_HOURS_AGAIN", answersLaterText(resumes));
    const template = claiming ? "CLAIM_NOTICE" : "OUT_OF_HOURS";
    const yesterday = knowledge.callCenter?.(new Date(now.getTime() - 24 * 3_600_000))?.days.find((day) => day.offset === 0);
    const notice = [claiming ? claimClosedText(resumes) : outOfHoursText(resumes), ...(resumesAfterNoShippingDay(callCenter.days, callCenter.time, yesterday?.holiday === true) ? [NO_SHIPPING_DAYS_TEXT] : [])].join(" ");
    // Las sucursales abiertas ahora, con su horario de hoy. Una sin un nombre que se pueda escribir no se nombra; y si no entran, el aviso sale igual.
    const open = openNowText((knowledge.openBranchesNow?.(now) ?? []).flatMap((b) => {
      const name = deps.branchNames && Object.hasOwn(deps.branchNames, b.id) ? String(deps.branchNames[b.id]) : "";
      return isPlainName(name) ? [{ name, until: b.until }] : [];
    }).sort((a, b) => a.name.localeCompare(b.name, "es")));
    return (open === null ? null : withNotice(template, `${notice} ${open}`)) ?? withNotice(template, notice);
  }
  if (claiming) return withNotice("CLAIM_NOTICE", CLAIM_TEXT);
  // La sucursal de la decisión: puede ser la que el cliente eligió por chat, sin etiqueta todavía.
  const branchId = d.answerBranchId ?? d.branchId ?? (typeof s.branchId === "string" ? s.branchId : null);
  // Tiene que haber un pedido: una consulta por el costo del envío no lo es.
  const isOrder = d.intent === "pedido" || d.orderSummary !== null || (d.gate === 14 && asksForProduct(s.messages, s.segmentStartAt));
  const orderHours = branchId === null || !isOrder ? null : knowledge.orderHours?.(branchId) ?? null;
  const names = deps.branchNames ?? {};
  const name = branchId !== null && Object.hasOwn(names, branchId) ? String(names[branchId]) : null;
  if (orderHours !== null && name !== null && isPlainName(name) && !isOpenAt(orderHours, callCenter.time)) {
    // El local puede haber cerrado antes que el sector de pedidos: un sábado, un feriado, un 24/12. Sin dato de hoy, va el texto de siempre.
    const store = knowledge.hoursToday?.(branchId as string, new Date(s.now))?.day.ranges ?? null;
    return said(ORDER_HOURS_PREFIX) ? null : withNotice("ORDER_HOURS", orderHoursText(name, orderHours, callCenter.time, store === null || isOpenAt(store, callCenter.time)));
  }
  // En horario (17/12): que le responde una persona. Solo si el cliente escribió lo último.
  if (s.clock === true || lastPublicMessage(s)?.fromCustomer !== true) return null;
  if (!handoffSaid(s)) return withNotice("HANDOFF", HANDOFF_TEXT);
  // Con el aviso ya dicho (18/12): una consulta nueva lleva un texto. La misma consulta repetida, una insistencia o algo que sigue a lo anterior, no: es la regla de la insistencia.
  return d.reason !== "INSISTING" && d.reason !== "CUSTOMER_INSISTS" && d.priority !== true && bringsNewQuery(s) ? withNotice("HANDOFF_AGAIN", HANDOFF_AGAIN_TEXT) : null;
}

/** Sin mayúsculas, tildes ni signos: para ver si dos mensajes dicen lo mismo. */
const sameWords = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{Nd}]+/gu, " ").trim();
/** ¿Lo último que escribió el cliente es una consulta nueva? Pregunta algo, no insiste, y no es lo mismo que ya había escrito. */
function bringsNewQuery(s: ConversationSnapshot): boolean {
  const visible = withoutHandoff(s).messages.filter((m) => !m.isInternalNote);
  const turn: SnapshotMessage[] = [];
  let i = visible.length - 1;
  for (; i >= 0 && visible[i].author === "customer"; i--) turn.unshift(visible[i]);
  // Lo anterior del cliente: hasta el aviso, sus mensajes quedaron pegados a los nuevos; se separan por la hora del último aviso.
  const noticeAt = [...s.messages].reverse().find((m) => m.author === "agent" && !m.isInternalNote && m.text !== null && !withoutHandoff(s).messages.includes(m))?.at ?? null;
  const fresh = turn.filter((m) => noticeAt === null || new Date(m.at).getTime() > new Date(noticeAt).getTime());
  const before = new Set(visible.filter((m) => m.author === "customer" && m.text !== null && !fresh.includes(m)).map((m) => sameWords(m.text as string)));
  const texts = fresh.flatMap((m) => (m.text === null ? [] : [m.text]));
  if (texts.length === 0 || fresh.some((m) => m.attachment !== null)) return false;
  if (texts.some((t) => insistsInText(t)) || texts.every((t) => before.has(sameWords(t)) || isGreetingOnly(t))) return false;
  // La misma consulta con otras palabras ("…, por favor?", "hola? …") o un "¿y?" no son una consulta nueva: casi todo lo que dice ya lo había dicho, o no dice nada.
  const saidBefore = new Set([...before].flatMap((t) => t.split(" ")));
  const fresher = (t: string) => { const words = sameWords(t).split(" ").filter((w) => w.length >= 3); return words.length >= 3 && words.filter((w) => !saidBefore.has(w)).length / words.length > 0.4; };
  return texts.some((t) => !before.has(sameWords(t)) && fresher(t) && (/[?¿]/.test(t) || STARTS_QUERY.test(t) || /^\s*(?:otra\s+(?:cosa|consulta|pregunta))(?!\p{L})/iu.test(t)));
}

/** Lo público de este tramo, con texto. */
const saidInSegment = (s: ConversationSnapshot): SnapshotMessage[] => { const from = segmentMs(s); return publicOf(s).filter((m) => m.text !== null && (from === null || new Date(m.at).getTime() >= from)); };
/**
 * ¿Venía hablando de un anticonceptivo? Vale lo último que el agente le contestó de una obra
 * social (si fue el plan, o la común por otra cosa) y lo que el cliente escribió después.
 */
function contraceptiveTalk(s: ConversationSnapshot, knowledge: KnowledgeSource): boolean {
  const said = saidInSegment(s);
  const names = knowledge.insurers.flatMap((i) => { const name = knowledge.insurerDisplayName(i.id); return name === null ? [] : [{ name, plan: isContraceptivePlan(i.id) }]; });
  const at = lastIndex(said, (m) => m.author === "agent" && names.some(({ name }) => (m.text as string).includes(name)));
  // Después aclaró que es sin obra social: ya no es por el plan.
  if (said.slice(at + 1).some((m) => m.author === "customer" && /(?<!\p{L})(?:particular|sin (?:obra social|cobertura|prepaga))(?!\p{L})/iu.test(m.text as string) && !namesContraceptive(m.text as string))) return false;
  return (at !== -1 && names.some(({ name, plan }) => plan && (said[at].text as string).includes(name))) || said.slice(at + 1).some((m) => m.author === "customer" && namesContraceptive(m.text as string));
}

/**
 * El plan anticonceptivos (plans.ts) con que el cliente pide o consulta, por su nombre: el del
 * pedido, el que el agente ya le nombró en este tramo, o el de la obra social y el anticonceptivo
 * que escribió. `null`: ninguno, o la planilla no lo tiene o no dice dónde se atiende.
 */
export function planInTalk(s: ConversationSnapshot, knowledge: KnowledgeSource, form: OrderForm | null): string | null {
  const usable = (id: string) => { const name = knowledge.insurerDisplayName(id); return name !== null && isPlainName(name) && planBranches(id, knowledge).length > 0 ? name : null; };
  if (form !== null && hasOrder(form)) { const plan = planOf(form); return plan === null ? null : usable(plan); }
  const plans = knowledge.insurers.filter((i) => i.kind === "obra_social" && isContraceptivePlan(i.id)).flatMap((i) => usable(i.id) ?? []);
  if (plans.length === 0 || !contraceptiveTalk(s, knowledge)) return null;
  const said = saidInSegment(s);
  const told = [...said].reverse().flatMap((m) => (m.author === "agent" ? plans.find((name) => (m.text as string).includes(name)) ?? [] : []))[0];
  if (told !== undefined) return told;
  try {
    const read = filterConversation(said.filter((m) => m.author === "customer"), { ...DEFAULT_PII_FILTER_CONFIG, prescriptionDomains: s.config.prescriptionDomains, insurers: knowledge.insurers, contactNames: [...(s.contactNames ?? [])] });
    const plan = withContraceptivePlan(read.insurerIds, knowledge.insurers).find(isContraceptivePlan);
    return plan === undefined ? null : usable(plan);
  } catch { return null; }
}

/**
 * La respuesta a una consulta general de envío en ese momento (17/12): las zonas de la planilla (sin
 * la hoja, las de siempre) y que pase la dirección. Los domingos y feriados dice además que no hay
 * envíos, y fuera de horario, cuándo se retoma, si no se le dijo ya. `null`: no corresponde, o no se
 * puede escribir, y deriva. También la usa la revalidación antes de enviar.
 */
/** ¿Ahí hay envíos con seguridad? El nombre es de una zona de la planilla, o un barrio porteño con una zona que cubre toda la ciudad. */
function areaCovered(area: string, zones: readonly string[][]): boolean {
  const city = (isPublicPlace(area) || isCityLocality(area)) && searchArea(area).province === "02";
  return zones.some((localities) => localities.some((l) => samePlaceName(l, area) || (city && areaKey(l) === "caba")));
}
/** ¿Es un barrio porteño (o la ciudad) al que llega una zona que es toda de CABA? Ahí, con el plan, el envío es sin cargo. */
function cityCovered(area: string, knowledge: KnowledgeSource): boolean {
  if (!(isPublicPlace(area) || isCityLocality(area)) || searchArea(area).province !== "02") return false;
  const zones = knowledge.deliveryZones?.() ?? [];
  return zones.length === 0 || zones.some((zone) => isCityZone(zone) && zone.localities.some((l) => areaKey(l) === "caba" || samePlaceName(l, area)));
}
/**
 * Lo que el cliente dijo en este tramo que puede traer el destino del envío, del más viejo al más nuevo y hasta el último mensaje
 * (también los de la tanda actual: en sombra los mensajes llegan seguidos, sin una respuesta en el medio).
 * El barrio que dio para otra consulta no cuenta (revisión de Codex): el de la sucursal más cercana, en la pregunta o en lo que
 * contestó cuando se le pidió, y el que vino con una consulta por una obra social. Si ese mismo mensaje habla del envío, sí.
 */
/**
 * Para qué pidió el agente un lugar (Dirección, 21/12: la memoria del destino va por finalidad). La pregunta es por otra cosa
 * que un envío cuando es la de la sucursal más cercana, o la del barrio o la calle de una dirección dada para eso: la misma
 * pregunta, cuando es por un envío, lo dice («Así te digo el costo», «Así confirmamos la zona del envío»).
 */
const asksPlaceForOther = (asked: string): boolean =>
  asked.includes(NEAR_ASK_TEXT) || asked.includes(NEAR_ASK_AREA_TEXT) || asked.includes(NEAR_OFFER_TEXT) || (asksPlace(asked) && !/costo|env[ií]o/i.test(asked));
function destinationTexts(s: ConversationSnapshot, knowledge: KnowledgeSource): string[] {
  const fold = (text: string): string => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const names = knowledge.insurers.flatMap((i) => i.names).map((name) => fold(name)).filter((name) => name.length >= 3);
  const insurer = (text: string): boolean => { const said = fold(text); return /(?<![a-z])(?:obra social|obras sociales|prepaga|prepagas)(?![a-z])/.test(said) || names.some((name) => said.includes(name)); };
  const out: string[] = [];
  let asked = "";
  for (const m of saidInSegment(s)) {
    const text = m.text as string;
    if (m.author !== "customer") { asked = text; continue; }
    const other = asksPlaceForOther(asked) || asksNearness(text) || insurer(text);
    if (other && !SAYS_DELIVERY.test(text) && !asked.includes(ASK_DELIVERY_ZONE_START)) continue;
    out.push(text);
  }
  return out;
}
export const planFreeAreaText = (plan: string, area: string): string => `Con ${plan}, el envío a ${area} es sin cargo.`;
/**
 * Lo último que escribió es el barrio o la localidad del envío, sin una calle ni otra pregunta ("estoy en Recoleta",
 * "ya te dije Recoleta", "es para Villa Ficticia") (19/12). `null`: no. Con un pedido, un envío en curso o un asunto para una persona, tampoco.
 */
function areaTurn(s: ConversationSnapshot, knowledge: KnowledgeSource, form: OrderForm | null): { area: string | null; elsewhere: boolean; waiting: boolean; address: boolean } | null {
  if ((form !== null && hasOrder(form)) || s.orderMode === "pickup" || s.orderMode === "delivery") return null;
  if (asksForProduct(s.messages, s.segmentStartAt) || orderedInSegment(s.messages, s.segmentStartAt) || saysInProgress(shippingSaid(s))) return null;
  const { turn, previous } = lastTurn(s);
  const tail = publicOf(s);
  for (let i = tail.length - 1; i >= 0 && tail[i].author === "customer"; i--) if (tail[i].text === null || tail[i].attachment !== null) return null;
  if (turn.length === 0) return null;
  const text = turn.map((m) => m.text as string).join("\n");
  // Cada mensaje, corto: si lo corrige en otro mensaje antes de que se le conteste, son dos mensajes cortos.
  if (/[?¿]/.test(text) || turn.length > 3 || turn.some((m) => (m.text as string).trim().split(/\s+/).length > 12) || matterInText(text) !== null || insistsInText(text)) return null;
  // Si lo que se le había preguntado es otra cosa (la zona por la obra social, el lugar para la sucursal más cercana), la respuesta es de esa pregunta.
  const asked = previous !== null && previous.author === "agent" ? (previous.text as string) : "";
  if (asked.includes(ASK_DELIVERY_ZONE_START) || asksPlaceForOther(asked)) return null;
  const places = knownPlaces(knowledge), waiting = previous !== null && asksShippingAddress(previous);
  if (bringsAddress(text)) {
    // Una calle: el barrio es el que trae al lado, o el que ya había dicho en este tramo.
    const place = shippingPlace(text, places);
    if (place === null || place.kind !== "address" || place.unsure === true) return null;
    const area = place.locality !== undefined ? areaSaid(place.locality, places).area : destinationArea(destinationTexts(s, knowledge), places);
    return area === null ? null : { area, elsewhere: false, waiting, address: true };
  }
  // Si en este tramo nombró a quien lo recibe, «es para Pilar» no es el barrio: el control es el de la memoria del destino.
  const said = areaSaid(text, places, destinationTexts(s, knowledge).some(namesRecipient));
  return said.area === null && !said.elsewhere ? null : { ...said, waiting, address: false };
}
/**
 * Con el plan que tiene el envío sin cargo en CABA, el barrio alcanza (19/12): no hace falta la calle ni el servicio de mapas.
 * Si el envío es para otro lado, se le pide la dirección (con el costo calculado por el código). `null`: no es eso. También la usa la revalidación.
 */
export function planAreaFor(s: ConversationSnapshot, knowledge: KnowledgeSource | null, form: OrderForm | null, byCode: boolean): string | null {
  // Con el tema "envíos" fuera del alcance no se confirma el envío sin cargo a un destino, ni como respuesta ni como sugerencia (tercera
  // pasada, 23/12). El beneficio general del plan es el texto de la planilla y sale por el tema obras sociales.
  if (knowledge === null || !s.config.enabledTopics.includes("envios")) return null;
  const said = areaTurn(s, knowledge, form);
  if (said === null) return null;
  const plan = planInTalk(s, knowledge, form);
  if (plan === null) return null;
  // Con la calle dicha, la respuesta es la del importe calculado: "a esa dirección". Fuera de la ciudad, la calle sigue al cálculo.
  const text = said.area !== null && cityCovered(said.area, knowledge) ? (said.address ? SHIPPING_FREE_TEXT : planFreeAreaText(plan, said.area)) : byCode && !said.waiting && !said.address ? SHIPPING_ASK_STREET : null;
  return text === null || text.length > MAX_REPLY_CHARS || leakCodes(text).length > 0 || mentionsContact(text, [...(s.contactNames ?? [])]) ? null : text;
}

export function shippingInfoFor(s: ConversationSnapshot, knowledge: KnowledgeSource | null, form: OrderForm | null, byCode = false): string | null {
  const byPlan = planAreaFor(s, knowledge, form, byCode);
  if (byPlan !== null) return byPlan;
  const plan = knowledge === null ? null : planInTalk(s, knowledge, form);
  if (plan !== null && form !== null && planOf(form) !== null && hasOrder(form) && isActive(form)) {
    if (!isGeneralShippingTurn(s)) return null;
    // Con el pedido en marcha sigue lo que faltaba: la pregunta que quedó sin contestar.
    const next = form.status !== "en_armado" ? "" : form.mode.value === "pickup" && form.branch.state !== "confirmado" ? PLAN_PICKUP_END
      : form.mode.value === "delivery" && !form.billing.address ? ASK_ADDRESS_TEXT : form.mode.value === null ? ASK_MODE_TEXT : "";
    const text = [planOrderShippingText(plan), next].filter(Boolean).join(" ");
    return text.length > MAX_REPLY_CHARS || leakCodes(text).length > 0 || mentionsContact(text, [...(s.contactNames ?? [])]) ? null : text;
  }
  if (knowledge === null || (form !== null && hasOrder(form)) || s.orderMode === "pickup" || s.orderMode === "delivery") return null;
  // Un día por el que pregunta: si está en la hoja "Envíos en días especiales", se le dice lo de ese día. De otro día no se contesta.
  const now = new Date(s.now);
  const special = knowledge.specialShippingDays?.() ?? [];
  const todayISO = arDay(now);
  const answered = (text: string) => { const days = specialDaysAsked(text, todayISO, special); return days.days.length > 0 && !days.other; };
  if (asksForProduct(s.messages, s.segmentStartAt) || orderedInSegment(s.messages, s.segmentStartAt)) return null;
  // Ya se le dijo el importe y pregunta otra vez cuánto sale, sin decir de qué (precisión de Dirección): se le pregunta, una vez,
  // antes de pasar a una persona. Lo que contesta a esa pregunta no es la consulta general.
  const costOfWhat = costOfWhatTurn(s);
  if (costOfWhat !== null) return costOfWhat.kind === "ask" ? COST_OF_WHAT_ASK : null;
  const callCenter = knowledge.callCenter?.(now) ?? null;
  const today = callCenter?.days.find((day) => day.offset === 0) ?? null;
  const todaySpecial = special.find((day) => day.date === todayISO);
  // Lo de hoy: lo que dice la hoja, si hoy está. Si no, los domingos y feriados no hay. Sin la hoja del Call Center se sabe igual qué día es; el feriado, no.
  const todayNotice = todaySpecial !== undefined ? specialShippingText(todaySpecial, todayISO)
    : (today !== null ? today.holiday || today.dayName === "domingo" : new Date(now.getTime() - 3 * 3_600_000).getUTCDay() === 0) ? NO_SHIPPING_DAYS_TEXT : null;
  // El aviso de un día sin envíos va con la pregunta de aclaración y con el pedido de la dirección, una vez: si ya se le dijo en este tramo, no se repite.
  const withToday = (text: string): string | null => {
    const out = todayNotice === null || saidInSegment(s).some((m) => m.author === "agent" && (m.text as string).includes(todayNotice)) ? text : `${text} ${todayNotice}`;
    return out.length > MAX_REPLY_CHARS || leakCodes(out).length > 0 ? null : out;
  };
  // «hacen envíos? cuando cobran?»: se le pregunta qué quiso decir, con el texto aprobado (Dirección, 20/12). Si contesta que era el costo, sigue como la pregunta por el costo.
  const whenOrCost = plan === null ? whenOrCostTurn(s) : null;
  if (whenOrCost?.kind === "ask") return withToday(whenOrCostText(whenOrCost));
  if (whenOrCost?.kind === "payment") return null;
  const costAnswer = whenOrCost?.kind === "cost";
  // Era el costo, o ya se le dijo a dónde hay envíos y ahora pregunta el costo: se le pide la dirección, sin repetir el alcance (19/12).
  if (byCode && plan === null && (knowledge.deliveryZones?.() ?? []).length > 0 && !saysInProgress(shippingSaid(s)) && (costAnswer || isShippingCostFollowUp(s))) return withToday(SHIPPING_ASK_STREET);
  if (!costAnswer && !isGeneralShippingTurn(s, answered)) return null;
  const visible = saidInSegment(s);
  const days = specialDaysAsked(visible.slice(lastIndex(visible, (m) => m.author !== "customer") + 1).map((m) => m.text as string).join("\n"), todayISO, special);
  if (days.other) return null;
  const loaded = knowledge.deliveryZones?.().map((zone) => zone.name) ?? [];
  const zones = loaded.length > 0 ? loaded : DEFAULT_SHIPPING_ZONES;
  if (!zones.every(isPlainName)) return null;
  // El barrio o la localidad que nombró en la consulta: si ahí hay envíos con seguridad, se le contesta por ese lugar (19/12).
  const named = areaSaid(visible.slice(lastIndex(visible, (m) => m.author !== "customer") + 1).map((m) => m.text as string).join("\n"), knownPlaces(knowledge)).area;
  const covered = (knowledge.deliveryZones?.() ?? []).map((zone) => [...zone.localities]);
  const to = byCode && loaded.length > 0 && named !== null && areaCovered(named, covered.length > 0 ? covered : DEFAULT_SHIPPING_ZONES.map((zone) => [zone])) ? named : null;
  const closed = callCenter !== null && today !== null && today.ranges !== null && !isOpenAt(today.ranges, callCenter.time);
  // Con el chat cerrado no se promete «en breve» (19/12): el costo lo confirma un compañero, y se le dice cuándo se retoma.
  const info = ((text: string) => (closed ? text.replace(/ en breve\.$/, ".") : text))(shippingInfoText(zones, plan, byCode && loaded.length > 0, to));
  // Si pregunta por un día, primero va lo de ese día, y lo demás sin el "sí" adelante: ese día puede no haber.
  const parts = days.days.length > 0 ? [...days.days.map((day) => specialShippingText(day, todayISO)), info.replace(/^Sí, h/, "H")] : [info];
  // Lo de hoy, salvo que ya lo haya dicho por el día que preguntó.
  if (todayNotice !== null && (todaySpecial === undefined || days.days.length === 0)) parts.push(todayNotice);
  // Con el costo calculado por el código falta solo un dato y no hace falta nadie: se pide sin anunciar que el chat está cerrado (19/12). El aviso va si después lo tiene que confirmar una persona.
  if (!(byCode && loaded.length > 0) && closed && callCenter !== null) {
    const resumes = resumesText(callCenter.days, callCenter.time);
    // Con el aviso ya dicho no se repite, y tampoco queda sin saber cuándo: va cuándo se le responde (precisión de Dirección).
    if (resumes !== null) parts.push(noticeAlreadySaid(s, knowledge, OUT_OF_HOURS_PREFIX, now) ? answersLaterText(resumes) : outOfHoursLead(resumes));
  }
  const text = parts.join(" ");
  return text.length > MAX_REPLY_CHARS || leakCodes(text).length > 0 || mentionsContact(text, [...(s.contactNames ?? [])]) ? null : text;
}

/** Lo que el cliente escribió último, en este tramo, y lo que el agente le había dicho justo antes. */
function lastTurn(s: ConversationSnapshot): { turn: SnapshotMessage[]; previous: SnapshotMessage | null; before: string } {
  const visible = saidInSegment(s);
  const at = lastIndex(visible, (m) => m.author !== "customer");
  let from = at;
  while (from > 0 && visible[from - 1].author !== "customer") from--;
  let start = from;
  while (start > 0 && visible[start - 1].author === "customer") start--;
  return { turn: visible.slice(at + 1), previous: at === -1 ? null : visible[at], before: at === -1 ? "" : visible.slice(start, from).map((m) => m.text as string).join("\n") };
}
/**
 * El costo del envío calculado por el código (18/12): ¿lo último que escribió es una consulta por el costo con su dirección, o la
 * respuesta a "pasame tu calle y altura"? `null`: no, y sigue el camino de siempre. `place`: el lugar para ubicar, o `null` si no dijo
 * ninguno. Con un pedido armado, un envío en curso o un asunto para una persona, no. También la usa la revalidación.
 */
/** Las tandas del cliente de la más nueva a la más vieja, cada una con lo último que le había dicho el agente justo antes. */
function turnsBack(s: ConversationSnapshot): Array<{ text: string; asked: string | null }> {
  const visible = saidInSegment(s), out: Array<{ text: string; asked: string | null }> = [];
  let end = visible.length;
  while (end > 0 && out.length < 4) {
    let from = end;
    while (from > 0 && visible[from - 1].author === "customer") from--;
    if (from === end) { end--; continue; }
    out.push({ text: visible.slice(from, end).map((m) => m.text as string).join("\n"), asked: from > 0 ? (visible[from - 1].text as string) : null });
    end = from;
  }
  return out;
}
export function fareTurn(s: ConversationSnapshot, knowledge: KnowledgeSource, form: OrderForm | null): { place: PlaceText | null; alternatives: PlaceText[]; messageId: string; at: Date; askedLocality: boolean; askedCross: boolean; alsoAsks: boolean } | null {
  if ((form !== null && hasOrder(form)) || s.orderMode === "pickup") return null;
  if (asksForProduct(s.messages, s.segmentStartAt) || orderedInSegment(s.messages, s.segmentStartAt) || saysInProgress(shippingSaid(s))) return null;
  const { turn, previous, before } = lastTurn(s);
  const tail = publicOf(s);
  for (let i = tail.length - 1; i >= 0 && tail[i].author === "customer"; i--) if (tail[i].text === null || tail[i].attachment !== null) return null;
  if (turn.length === 0) return null;
  const text = turn.map((m) => m.text as string).join("\n");
  if (matterInText(text) !== null || insistsInText(text)) return null;
  // Una pregunta nueva por la sucursal más cercana termina la espera del envío (segunda pasada, 22/12): la calle que trae es para esa pregunta,
  // no la dirección del envío. No se cotiza ni se le suma el barrio que había dado para el envío.
  if (turn.some((m) => asksNearness(m.text as string)) && !turn.some((m) => asksShipping(m.text as string))) return null;
  const waiting = previous !== null && asksShippingAddress(previous);
  const address = bringsAddress(text);
  const places = knownPlaces(knowledge);
  // Con el plan del envío sin cargo ya nombrado, una dirección sola es para ese envío aunque no se le haya pedido (19/12).
  const forPlan = address && placeText(text, places)?.kind === "address" && planInTalk(s, knowledge, form) !== null;
  // "El costo. Calle Inventada 1234" después de la pregunta de aclaración: era el costo, y ya pasó la dirección (20/12).
  const own = address ? costAnswerAddress(s) : null, clarified = own !== null;
  if (!waiting && !forPlan && !clarified && !(address && turn.some((m) => asksShipping(m.text as string)))) return null;
  // Le habían pedido la dirección y contesta con otra cosa: una pregunta, un saludo, un cierre, "después te la paso".
  if (waiting && !address && (/[?¿]/.test(text) || STARTS_QUERY.test(text) || isGreetingOnly(text) || isClosingOnly(text) || !answersShippingAddress(s))) return null;
  const askedLocality = previous !== null && (previous.text as string).includes(SHIPPING_ASK_LOCALITY);
  const askedCross = previous !== null && (previous.text as string).includes(SHIPPING_ASK_CROSS);
  // El lugar de cada tanda, leído con la pregunta que contesta: el barrio se suma a la dirección que había dicho antes.
  const back = turnsBack(s);
  const placeOf = (i: number): PlaceText | null => {
    const said = i === 0 && own !== null && back[0] !== undefined ? { ...back[0], text: own } : back[i];
    if (said === undefined) return null;
    const prior = said.asked !== null && said.asked.includes(SHIPPING_ASK_LOCALITY) ? placeOf(i + 1) : null;
    return prior !== null && prior.kind === "address" ? answeredPlace(said.text, prior.text, places) : shippingPlace(said.text, places);
  };
  // "¿Entre qué calles queda?": la esquina de la calle que había dicho con cada una de las que nombra.
  const street = askedCross ? placeOf(1) : null;
  const corners = street !== null && street.kind === "address" ? crossPlaces(text, street) : [];
  // El barrio o la localidad que ya había dicho para el envío en este tramo se suma a la calle: no se le pregunta de nuevo (19/12).
  // Vale lo último que dijo, también en esta misma tanda. Si ahí la calle no se ubica, no se la busca en otro lado: se le pregunta.
  const here = placeOf(0);
  const place = askedCross ? corners[0] ?? null : here !== null && here.unsure !== true ? withArea(here, destinationArea(destinationTexts(s, knowledge), places)) : here;
  // Sin que se le haya pedido la dirección, lo que parecía una dirección y no lo es ("envío para ibuprofeno 600") no es esta consulta.
  if (!waiting && place?.kind !== "address") return null;
  const last = turn[turn.length - 1];
  // Con otra pregunta al lado, lo otro no queda contestado: la conversación se marca para una persona.
  return { place, alternatives: corners.slice(1), messageId: last.id, at: new Date(last.at), askedLocality, askedCross, alsoAsks: (text.match(/\?+/g) ?? []).length > 1 };
}
/**
 * En un pedido con envío (18/12): ¿lo último que escribió es la pregunta por el costo del envío, y nada más, con la dirección ya ubicada?
 * El costo queda siempre en la ficha del operador; al cliente se le dice solo si lo pregunta. También la usa la revalidación.
 */
export function orderFareTurn(s: ConversationSnapshot, form: OrderForm | null): boolean {
  if (form === null || form.delivery === undefined || !asksOrderFare(s, form)) return false;
  // Si después de la dirección que se ubicó escribió otra, lo calculado puede ser de la anterior: no se dice.
  const at = s.messages.findIndex((m) => m.id === form.delivery?.messageId);
  return at !== -1 && !s.messages.slice(at + 1).some((m) => m.author === "customer" && !m.isInternalNote && m.text !== null && bringsAddress(m.text));
}
/** En un pedido con envío y la dirección ya dicha: ¿lo último que escribió es la pregunta por el costo del envío, y nada más? */
function asksOrderFare(s: ConversationSnapshot, form: OrderForm): boolean {
  if (!hasOrder(form) || !isActive(form) || form.mode.value !== "delivery" || !form.billing.address) return false;
  const tail = publicOf(s);
  for (let i = tail.length - 1; i >= 0 && tail[i].author === "customer"; i--) if (tail[i].text === null || tail[i].attachment !== null) return false;
  const text = lastTurn(s).turn.map((m) => m.text as string).join("\n");
  if (text.trim() === "" || matterInText(text) !== null || insistsInText(text) || bringsAddress(text)) return false;
  const said = text.split(/[?¿!¡.\n]+/).filter((part) => /\p{L}/u.test(part) && !isGreetingOnly(part));
  return said.length === 1 && asksOnlyShippingCost(said[0]);
}
/** La última dirección que escribió para el pedido, antes de la tanda actual, leída con la pregunta que contestaba. `null`: no hay una que sea una calle. */
function orderAddress(s: ConversationSnapshot, knowledge: KnowledgeSource): { place: PlaceText; messageId: string } | null {
  const said = saidInSegment(s), places = knownPlaces(knowledge);
  let end = said.length - 1;
  while (end >= 0 && said[end].author === "customer") end--;
  for (let i = end; i >= 0; i--) {
    if (said[i].author !== "customer" || (i + 1 < said.length && said[i + 1].author === "customer")) continue;
    const place = placeAt(said, i, places);
    if (place !== null && place.kind === "address") return place.unsure === true ? null : { place, messageId: said[i].id };
  }
  return null;
}
/** ¿El costo del envío lo calcula el código? Hace falta el servicio de mapas prendido y la hoja "Zonas de envío". */
export const faresByCode = (s: ConversationSnapshot, knowledge: KnowledgeSource | null): boolean => shippingGeoOn(s.config, "fare") && knowledge !== null && (knowledge.deliveryZones?.() ?? []).length > 0;

/**
 * En el modo redactado (17/12), una consulta de envío que no es de un pedido sigue: la contesta el
 * modelo con las zonas cargadas, y el costo lo cierra el código. Un envío en curso, un pedido o una
 * dirección ya escrita siguen pasando a una persona. También la usa la revalidación.
 */
export function redactedShipping(s: ConversationSnapshot, form: OrderForm | null): boolean {
  if (s.config.replyStyle !== "redactado" || (form !== null && hasOrder(form)) || s.orderMode === "pickup" || s.orderMode === "delivery") return false;
  if (asksForProduct(s.messages, s.segmentStartAt) || orderedInSegment(s.messages, s.segmentStartAt) || answersShippingAddress(s)) return false;
  const said = shippingSaid(s);
  // Uno por uno: un envío en curso no lo tapa otra pregunta que venga después.
  return !saysInProgress(said) && !said.some((text) => bringsAddress(text) || SHORT_ADDRESS.test(withoutDates(text)));
}
/**
 * En el modo actual (17/12), una consulta por una obra social con envío ("¿la trabajan con envío a Munro?") no es
 * una consulta por el costo: se intenta contestar por la obra social, y si no sale eso, pasa a una persona como
 * siempre. También cuando el cliente contesta a qué zona va. Hace falta la hoja "Zonas de envío". También la usa la revalidación.
 */
export function insurerShippingTurn(s: ConversationSnapshot, knowledge: KnowledgeSource | null, form: OrderForm | null): boolean {
  if (knowledge === null || (knowledge.deliveryZones?.() ?? []).length === 0 || (form !== null && hasOrder(form))) return false;
  if (asksForProduct(s.messages, s.segmentStartAt) || orderedInSegment(s.messages, s.segmentStartAt) || saysInProgress(shippingSaid(s))) return false;
  const visible = saidInSegment(s);
  const at = lastIndex(visible, (m) => m.author !== "customer");
  const run = visible.slice(at + 1);
  if (run.length === 0) return false;
  if (at !== -1 && visible[at].author === "agent" && (visible[at].text as string).includes(ASK_DELIVERY_ZONE_START)) return true;
  try {
    return filterConversation(run, { ...DEFAULT_PII_FILTER_CONFIG, prescriptionDomains: s.config.prescriptionDomains, insurers: knowledge.insurers, contactNames: [...(s.contactNames ?? [])] }).insurerIds.length > 0;
  } catch { return false; }
}
/** "a Rivadavia 7": una altura de una cifra no tiene forma de dirección para el filtro, y en este modo el texto va al modelo. Una hora o una cantidad ("a las 9", "en menos de 2") no es. */
const SHORT_ADDRESS = /(?<!\p{L})(?:a|al|en|hasta|para|por)\s+(?:la\s+)?(?:\p{L}[\p{L}.]*\s+){1,4}(?<!(?<!\p{L})(?:a|de|en|la|las|los|el|unas|unos|cada|por|con|y)\s+)(?:n[°ºo.]*\s*)?\d(?!\d|\s*(?:hs?|horas?|min|minutos?|d[ií]as?|semanas?|mes|meses|km|cuadras?)(?!\p{L}))/iu;

/** Una pregunta sin signo: empieza preguntando (después de un saludo, si lo hay). En el medio de una frase, "donde" o "cuando" no preguntan nada. */
const QUESTION_START = "(hola|buenas|buen dia|buen día|buenos dias|buenos días|buenas tardes|buenas noches|disculp[ae]n?|perd[oó]n|consulta|una consulta)";
const QUESTION_WORDS = new RegExp(
  "[?¿]|(^|[^\\p{L}])(qué|cuál|cuáles|cuándo|cuánto|cuántos|cuánta|cuántas|dónde|cómo|quién)(?=$|[^\\p{L}])"
  + `|^\\s*(${QUESTION_START}[\\s,.!¡:]+)*((a|hasta|desde|en|de|con|por) )?(que|cual|cuales|cuando|cuanto|cuantos|cuanta|cuantas|donde|como|quien|tienen|hacen|aceptan|trabajan|atienden|abren|cierran|hay)(?=$|[^\\p{L}])`, "iu");

/**
 * Adjunto con pregunta (15/12): la última tanda del cliente, en este tramo, trae un adjunto y
 * además una pregunta escrita. Solo entonces se mira si la pregunta tiene respuesta.
 *
 * Todo lo escrito en la tanda tiene que ser una pregunta (o un saludo): un texto que describe el
 * adjunto ("Paciente…", "te mando el comprobante de…") no va al modelo, y deriva como siempre.
 * Tampoco si nombra un asunto que resuelve una persona (un pago, una cancelación) o insiste.
 */
export function attachmentWithQuestion(s: ConversationSnapshot): boolean {
  const visible = publicOf(s);
  const from = segmentMs(s);
  const run: SnapshotMessage[] = [];
  for (let i = visible.length - 1; i >= 0 && visible[i].author === "customer" && (from === null || new Date(visible[i].at).getTime() >= from); i--) run.push(visible[i]);
  const texts = run.flatMap((m) => (m.text === null || m.text.trim() === "" ? [] : [m.text]));
  if (!run.some((m) => m.attachment !== null) || !texts.some((t) => QUESTION_WORDS.test(t))) return false;
  return texts.every((t) => (QUESTION_WORDS.test(t) || isGreetingOnly(t)) && matterInText(t) === null && !insistsInText(t));
}

async function decideTurn(s: ConversationSnapshot, deps: DecideDeps, order: OrderTurn | null, attachmentAside = false, insurerAside = false): Promise<Decision> {
  // Lo que se lee de la foto se lee una sola vez, acá: si quien llama la cambia mientras el
  // modelo trabaja, la decisión sigue siendo de una sola sucursal y una sola hora.
  const now = new Date(s.now);
  const contactNames = [...(s.contactNames ?? [])];
  const knowledgeOrNull = deps.knowledge;
  const orderMode = s.orderMode === "pickup" || s.orderMode === "delivery" ? s.orderMode : null;
  const branchNames = { ...(deps.branchNames ?? {}) };
  const branches = knownBranches(knowledgeOrNull, branchNames);
  const dialog = readBranchDialog(publicOf(s), branches ?? [], segmentMs(s));
  const branchId = s.branchId ?? dialog.branchId;
  const serviceDialog = readServiceDialog(publicOf(s), segmentMs(s));

  const base: Decision = {
    action: "silent", reason: "MODE_OFF", gate: null, needsHuman: false, priority: false, topic: null, matter: null, intent: null, text: null, template: null, orderSummary: null,
    orderSummaryAllowed: false, claim: null, usedKeys: [], knowledgeVersion: knowledgeOrNull?.version ?? null,
    verification: { failedRule: null, secondReading: "not_run" }, modelUsage: [], replaced: null, leakCodes: [],
    branchId, orderMode, answerBranchId: branchId, choice: null, usedBranchNames: {}, branchSet: null, conversationKey: conversationKey(s), segmentStartAt: segmentMs(s), topicEnabled: null, metricsConfigVersion: s.metricsConfigVersion ?? null, decidedAt: now, lastCustomerMessageId: lastCustomerMessageId(s),
    lastPublicMessageId: lastPublicMessage(s)?.id ?? null,
  };
  const derive = (reason: DecisionReason, extra: Partial<Decision> = {}): Decision => ({ ...base, action: "derive", reason, needsHuman: true, ...extra });

  // La toma de pedido (rama 3). Con la ficha como está, el próximo paso lo decide el código y el
  // texto también es suyo. El permiso es el del tema "pedidos y pagos": sin él pasa a una persona, sin texto.
  // Una pregunta no marca la conversación (el agente la está atendiendo), salvo que haya una
  // receta, que siempre mira una persona, o que el pedido ya esté en manos del equipo; el pedido
  // terminado, o una sugerencia, sí.
  const form = order?.form ?? null;
  const orderStep = (extra: Partial<Decision> = {}): Decision | null => {
    if (form === null || knowledgeOrNull === null || !hasOrder(form) || !isActive(form)) return null;
    const allowed = matterAction(s.config.mode, s.config.enabledTopics);
    if (allowed === null) return null;
    const step = nextOrderStep(form, { knowledge: knowledgeOrNull, branches, now, consumed: order?.consumed === true, suggested: order?.suggested ?? [], askPlace: order?.askPlace ?? null, outOfHoursSaid: noticeAlreadySaid(s, knowledgeOrNull, OUT_OF_HOURS_PREFIX, now) });
    if (step.kind === "none") return null;
    // Falta algo que ya se preguntó, o el texto no se puede mandar: pasa a una persona con lo que se juntó.
    if (step.kind === "stuck" || step.text.length > MAX_REPLY_CHARS || leakCodes(step.text).length > 0 || mentionsContact(step.text, contactNames)) return derive("ORDER_REQUESTED", { intent: "pedido", ...extra });
    return {
      ...base, ...extra, action: allowed, reason: step.kind === "ask" ? "ORDER_QUESTION" : step.kind === "taken" ? "ORDER_TAKEN" : "ORDER_UPDATED", template: step.template, text: step.text,
      usedKeys: step.usedKeys, usedBranchNames: step.usedBranchNames, needsHuman: extra.needsHuman === true || step.kind !== "ask" || allowed === "suggest" || form.prescription.received || form.status !== "en_armado",
    };
  };
  /** Lo último que escribió el cliente trae una pregunta: no es solo una respuesta a lo que se le preguntó. */
  const turnAsks = (() => {
    const visible = publicOf(s);
    for (let i = visible.length - 1; i >= 0 && visible[i].author === "customer"; i--) if (/[?¿]/.test(visible[i].text ?? "")) return true;
    return false;
  })();

  // 1. Compuertas en código.
  const gate = runGates(s, attachmentAside);
  if (gate.action === "silent") return { ...base, action: "silent", reason: gate.reason, gate: gate.gate, needsHuman: gate.needsHuman };
  if (gate.action === "order_summary") {
    const closed: Decision = { ...base, action: "silent", reason: gate.reason, gate: gate.gate, orderSummary: { closingMessageId: gate.closingMessageId }, orderSummaryAllowed: true };
    // El menú cerró el pedido y cedió la palabra: si un producto quedó sin definir y está en la
    // hoja de aclaraciones, el agente lo pregunta mientras el cliente espera (13/12).
    // Con el menú otra vez con la palabra, o con la ventana de 24 horas cerrada, no se le escribe.
    // Tampoco si lo último que se dijo es del agente: sin un mensaje nuevo del cliente no se avanza ni se repregunta.
    const lastPublic = [...s.messages].reverse().find((m) => !m.isInternalNote);
    // Con una consulta clínica sin contestar en lo que el cliente escribió (segunda pasada, 22/12), tampoco: el resumen se arma igual
    // y la conversación queda para una persona, sin la pregunta por la presentación ni la promoción.
    if (clinicalTurn(s)) return { ...closed, needsHuman: true };
    const ask = s.status === "pending" || windowClosed(s) || lastPublic?.author === "agent" ? null : orderStep({ gate: gate.gate, orderSummary: closed.orderSummary, orderSummaryAllowed: true });
    return ask !== null && ask.reason === "ORDER_QUESTION" ? ask : closed;
  }
  /** Lo que frenó una compuerta pasa a una persona con su motivo. */
  const deriveByGate = (gate: Extract<GateOutcome, { action: "derive" }>, modelUsage: ModelUsage[] = []): Decision => derive(gate.reason, {
    modelUsage,
    gate: gate.gate,
    // Un reclamo, una urgencia, un cliente que insiste o un pago mientras el menú sigue a cargo: prioridad para el operador.
    priority: gate.reason === "CLAIM" || gate.reason === "URGENT" || gate.reason === "INSISTING" || gate.reason === "PAYMENT_IN_MENU",
    claim: "claim" in gate ? gate.claim : null,
    // La 14 no frena el resumen interno. Si hay un pedido que resumir lo decide el 7b; sin tramo conocido no hay resumen.
    orderSummaryAllowed: "orderSummaryAllowed" in gate && s.segmentStartAt !== null,
  });
  // El control clínico (Dirección, 21/12): sobre el turno completo, una sola vez y antes de cualquier recorrido que pueda cotizar, pedir una
  // dirección, seguir la toma de un pedido o contestar una consulta comercial. Con una consulta clínica en el turno, todo pasa a una persona:
  // si además frenó una compuerta (una receta, un adjunto, un reclamo), con ese motivo. Un pedido escrito suelto conserva su resumen interno.
  if (clinicalTurn(s)) return gate.action === "derive" ? deriveByGate(gate) : derive("CLINICAL_QUESTION", { orderSummaryAllowed: looseOrderSummaryAllowed(s) });
  if (gate.action === "derive" && (gate.gate === 13 || gate.gate === 14) && order?.consumed === true && !turnAsks && (gate.gate === 14 || form?.prescription.received === true)
    // "cuanto sale el envio", sin signo, es la pregunta por el costo y no la respuesta a lo que se le preguntó (18/12).
    && !(gate.gate === 14 && faresByCode(s, knowledgeOrNull) && orderFareTurn(s, form))) {
    // M5 (revisión del 13/12): una receta inequívoca, o un pedido con envío, no frenan las
    // preguntas de logística del código cuando lo que el cliente escribió es parte del pedido.
    // La marca para una persona va siempre. Un adjunto sin identificar, un comprobante o una
    // consulta siguen derivando: no llegan hasta acá.
    const next = orderStep({ gate: gate.gate, needsHuman: true, orderSummaryAllowed: "orderSummaryAllowed" in gate && s.segmentStartAt !== null });
    if (next !== null && next.action !== "derive") return next;
  }
  if (gate.action === "derive" && gate.reason === "ATTACHMENT" && s.config.mode === "reply" && (form === null || !hasOrder(form)) && attachmentWithQuestion(s)) {
    // Adjunto con pregunta (Dirección, 15/12): si la pregunta es de un tema habilitado y el agente
    // la sabe responder, la responde, y el adjunto queda marcado para el operador. Si no hay una
    // respuesta (otro tema, solo sugerir, hay que preguntar la sucursal, lo resuelve una persona),
    // deriva como siempre. Un reclamo o una urgencia no llegan hasta acá: derivan antes.
    // Con una copia de la ficha: si al final deriva, lo que esa lectura haya anotado no queda.
    const aside = order === null ? null : { ...order, form: structuredClone(order.form) };
    const answer = await decideTurn(s, deps, aside, true);
    if (answer.action === "reply" && ANSWERS.includes(answer.reason)) {
      if (order !== null && aside !== null) Object.assign(order.form, aside.form);
      return { ...answer, gate: gate.gate, needsHuman: true };
    }
    // Lo que se llamó y lo que encontró el control final quedan en la decisión.
    return derive(gate.reason, { gate: gate.gate, modelUsage: answer.modelUsage, replaced: answer.replaced, leakCodes: answer.leakCodes, verification: answer.verification });
  }
  const redacted = s.config.replyStyle === "redactado";
  const shippingPasses = redacted && gate.action === "derive" && gate.gate === 14 && redactedShipping(s, form);
  if (shippingPasses) Object.assign(base, { gate: 14, orderSummaryAllowed: s.segmentStartAt !== null });
  // El costo del envío calculado (18/12): con el servicio de mapas y la hoja "Zonas de envío", lo contesta el código en los dos modos.
  // La pregunta de aclaración por «cuando cobran» y su respuesta las lee el código en los dos modos (20/12).
  const whenOrCost = gate.action === "derive" && gate.gate === 14 && !insurerAside && (form === null || !hasOrder(form)) && (knowledgeOrNull === null || planInTalk(s, knowledgeOrNull, form) === null) ? whenOrCostTurn(s) : null;
  // Era el momento del pago: no hay un dato cargado para eso, lo contesta una persona.
  if (whenOrCost?.kind === "payment" && gate.action === "derive") return derive(gate.reason, { gate: 14, topic: "envios", intent: "consulta", topicEnabled: s.config.enabledTopics.includes("envios") });
  // Ya se le dijo el importe, preguntó otra vez cuánto sale y a la pregunta de aclaración contestó que era un producto (precisión de Dirección):
  // sigue como una consulta de precio. El nombre no se repite: lo que escribió no pasó todavía por el filtro.
  const costOfWhat = gate.action === "derive" && gate.gate === 14 && !insurerAside && s.clock !== true && (form === null || !hasOrder(form))
    && !asksForProduct(s.messages, s.segmentStartAt) && !orderedInSegment(s.messages, s.segmentStartAt) ? costOfWhatTurn(s) : null;
  if (costOfWhat?.kind === "product") {
    const allowed = identityAction(s.config.mode, s.config.enabledTopics);
    const when = knowledgeOrNull === null ? ({ kind: "unknown" } as const) : answerWhen(knowledgeOrNull, now);
    const noticeSaid = knowledgeOrNull !== null && noticeAlreadySaid(s, knowledgeOrNull, OUT_OF_HOURS_PREFIX, now);
    if (allowed !== null) {
      return costOfWhat.generic ? { ...base, gate: 14, action: allowed, reason: "PRICE_ASKED", template: "PRICE_ASK", text: PRICE_ASK_TEXT }
        : { ...base, gate: 14, action: allowed, reason: "PRICE_TO_PERSON", needsHuman: true, template: "PRICE_TO_PERSON", text: priceToPersonText(null, when, noticeSaid) };
    }
  }
  const fareGeo = s.clock === true || insurerAside || !faresByCode(s, knowledgeOrNull) ? null : shippingGeoFor(s.config, deps.geo, "fare");
  const fareAsked = gate.action === "derive" && gate.gate === 14 && gate.reason === "SHIPPING_COST" && fareGeo !== null && knowledgeOrNull !== null ? fareTurn(s, knowledgeOrNull, form) : null;
  // Con el plan y el barrio dichos no hace falta ubicar nada: va antes del cálculo, y no depende del servicio de mapas (19/12).
  const planArea = gate.action === "derive" && gate.gate === 14 && !insurerAside ? planAreaFor(s, knowledgeOrNull, form, fareGeo !== null) : null;
  if (planArea !== null) {
    const allowed = effectiveAction(s.config.mode, "envios", s.config.enabledTopics, s.config.draftOnlyEnabledTopics);
    if (allowed === "reply" || s.config.mode === "suggest") {
      return { ...base, action: allowed as "reply" | "suggest", needsHuman: allowed !== "reply", reason: "SHIPPING_INFO", template: "SHIPPING_INFO", gate: 14, topic: "envios", intent: "consulta", text: planArea, topicEnabled: s.config.enabledTopics.includes("envios") };
    }
  }
  if (planArea === null && fareAsked !== null && fareGeo !== null && knowledgeOrNull !== null) {
    const knowledge = knowledgeOrNull;
    const zones = knowledge.deliveryZones?.() ?? [];
    const about = { gate: 14, topic: "envios" as const, intent: "consulta" as const, topicEnabled: s.config.enabledTopics.includes("envios") };
    const allowed = effectiveAction(s.config.mode, "envios", s.config.enabledTopics, s.config.draftOnlyEnabledTopics);
    const can = allowed === "reply" || s.config.mode === "suggest" ? (allowed as "reply" | "suggest") : null;
    const agentSaid = (text: string) => saidInSegment(s).some((m) => m.author === "agent" && (m.text as string).includes(text));
    const fits = (text: string) => text.length <= MAX_REPLY_CHARS && leakCodes(text).length === 0 && !mentionsContact(text, contactNames);
    const when = answerWhen(knowledge, now), noticeSaid = noticeAlreadySaid(s, knowledge, OUT_OF_HOURS_PREFIX, now);
    const toPerson = (why: PersonWhy, zone: string | null): Decision | null => {
      const text = toPersonText({ why, zone: zone !== null && isPlainName(zone) ? zone : null }, when, noticeSaid);
      return can === null || !fits(text) ? null
        : { ...base, ...about, action: can, needsHuman: true, reason: why === "duda" ? "SHIPPING_COST_DOUBT" : "SHIPPING_COST", template: "SHIPPING_TO_PERSON", text, orderSummaryAllowed: s.segmentStartAt !== null };
    };
    const asks = (text: string): Decision | null => (can === null ? null : { ...base, ...about, action: can, needsHuman: can !== "reply", reason: "SHIPPING_INFO", template: "SHIPPING_ASK_PLACE", text });
    let decided: Decision | null;
    if (fareAsked.place === null || fareAsked.place.kind !== "address") {
      // Un barrio suelto o un lugar de referencia: se le pide la calle y la altura, una vez más. Después lo confirma una persona.
      decided = fareAsked.askedCross ? toPerson("ambigua", null) : fareAsked.askedLocality || agentSaid(SHIPPING_ASK_STREET_AGAIN) ? toPerson("no_ubicada", null) : asks(SHIPPING_ASK_STREET_AGAIN);
    } else {
      // Lo que ya se calculó para este mismo mensaje no se busca de nuevo (una vuelta por una nota interna, o una sugerencia sin mandar).
      // Vale mientras la fila de la zona sea la misma: con otra, la tarifa se decide de nuevo; y si la zona ya no está, se busca otra vez (revisión de Codex).
      const kept = form !== null && form.delivery !== undefined && form.delivery.messageId === fareAsked.messageId
        ? deliveryNow((({ messageId: _id, ...rest }) => rest)(form.delivery), { zones, doubtKm: knowledge.deliveryDoubtKm?.() }) : null;
      const lookup = (place: PlaceText) => deliveryFor(fareGeo, place, { zones, doubtKm: knowledge.deliveryDoubtKm?.(), branchPoint: (id) => knowledge.branchPoint?.(id) ?? null, known: knownPlaces(knowledge) });
      // Si con el barrio o la localidad que dijo no se ubica, no se prueba con la calle sola: daría el costo de otra dirección (revisión de Codex).
      let info = kept ?? await lookup(fareAsked.place);
      const asked = fareAsked.place;
      // Dijo dos calles ("entre X y Z"): si la esquina con la primera no se ubica, se prueba con la otra.
      // Y si las dos se ubican y no dan lo mismo (otra zona, otro importe), no se elige: lo confirma una persona.
      for (const other of kept === null ? fareAsked.alternatives : []) {
        const second = await lookup(other);
        const located = (d: DeliveryInfo | null) => d !== null && d.result !== "no_ubicada" && d.result !== "ambigua" && d.result !== "sin_servicio";
        if (!located(info)) info = second;
        else if (located(second) && info !== null && second !== null && (second.result !== info.result || second.zone !== info.zone || second.fare !== info.fare)) info = { result: "ambigua", zone: null, originBranchId: null, km: null, fare: null };
      }
      // Lo que se calculó queda en la ficha, para la nota del operador: ni la dirección ni las coordenadas.
      if (form !== null && info !== null) {
        if (!form.billing.address) setField(form, "address", true, "cliente", { at: fareAsked.at.getTime(), messageId: fareAsked.messageId, by: "cliente" });
        form.delivery = { ...info, messageId: fareAsked.messageId };
      }
      const zone = info === null || info.zone === null ? undefined : zones.find((z) => z.name === info.zone);
      const outcome = fareOutcome(info, { plan: planInTalk(s, knowledge, form) !== null, cityZone: isCityZone(zone), askedLocality: fareAsked.askedLocality || agentSaid(SHIPPING_ASK_LOCALITY),
        hasLocality: asked.locality !== undefined, askedCross: fareAsked.askedCross || agentSaid(SHIPPING_ASK_CROSS) });
      decided = outcome.kind === "ask" ? asks(outcome.ask === "cross" ? SHIPPING_ASK_CROSS : SHIPPING_ASK_LOCALITY)
        : outcome.kind === "person" ? toPerson(outcome.why, outcome.zone)
        : can === null ? null
        : { ...base, ...about, action: can, needsHuman: can !== "reply" || fareAsked.alsoAsks, reason: "SHIPPING_FARE", template: outcome.kind === "free" ? "SHIPPING_FREE" : "SHIPPING_FARE", text: outcome.kind === "free" ? SHIPPING_FREE_TEXT : fareText(outcome.fare),
          ...(outcome.kind === "fare" && info !== null && info.zone !== null && zone !== undefined && zone.fare !== null ? { shippingFare: { zone: info.zone, fare: outcome.fare, table: { ...zone.fare } } } : {}) };
    }
    if (decided !== null) return decided;
  }
  // Con el cálculo del costo prendido y sin lo calculado en la ficha (la zona apagada, o prendida sola cuando se tomó la dirección): ante la
  // pregunta explícita por el costo, se calcula con la dirección que escribió para el pedido (revisión de Codex). Una búsqueda, y queda en la ficha.
  if (gate.action === "derive" && gate.gate === 14 && fareGeo !== null && knowledgeOrNull !== null && form !== null && (form.delivery === undefined || form.delivery.zoneOnly === true) && asksOrderFare(s, form)) {
    const knowledge = knowledgeOrNull, written = orderAddress(s, knowledge);
    const info = written === null ? null : await deliveryFor(fareGeo, written.place, { zones: knowledge.deliveryZones?.() ?? [], doubtKm: knowledge.deliveryDoubtKm?.(), branchPoint: (id) => knowledge.branchPoint?.(id) ?? null, known: knownPlaces(knowledge) });
    if (written !== null && info !== null) form.delivery = { ...info, messageId: written.messageId };
  }
  // En un pedido con envío, con la dirección ya ubicada: si pregunta el costo, se le dice lo que quedó en la ficha. No se busca de nuevo.
  if (gate.action === "derive" && gate.gate === 14 && fareGeo !== null && knowledgeOrNull !== null && form !== null && form.delivery !== undefined && orderFareTurn(s, form)) {
    const knowledge = knowledgeOrNull;
    // Lo de la ficha, con la planilla de ahora (revisión de Codex): si la fila cambió, el importe es el de ahora, y la ficha queda con ese.
    // Si la zona ya no está o sale de otra sucursal, no hay importe que decir: lo confirma una persona. Acá no se busca de nuevo.
    const info = deliveryNow(form.delivery, { zones: knowledge.deliveryZones?.() ?? [], doubtKm: knowledge.deliveryDoubtKm?.() });
    if (info !== null) form.delivery = info;
    const allowed = effectiveAction(s.config.mode, "envios", s.config.enabledTopics, s.config.draftOnlyEnabledTopics);
    const can = allowed === "reply" || s.config.mode === "suggest" ? (allowed as "reply" | "suggest") : null;
    const zone = info === null || info.zone === null ? undefined : (knowledge.deliveryZones?.() ?? []).find((z) => z.name === info.zone);
    const outcome = fareOutcome(info, { plan: planInTalk(s, knowledge, form) !== null, cityZone: isCityZone(zone), askedLocality: true });
    const about = { gate: 14, topic: "envios" as const, intent: "consulta" as const, topicEnabled: s.config.enabledTopics.includes("envios"), orderSummaryAllowed: s.segmentStartAt !== null };
    const text = outcome.kind === "fare" ? fareText(outcome.fare) : outcome.kind === "free" ? SHIPPING_FREE_TEXT
      : outcome.kind === "person" ? toPersonText({ why: outcome.why, zone: outcome.zone !== null && isPlainName(outcome.zone) ? outcome.zone : null }, answerWhen(knowledge, now), noticeAlreadySaid(s, knowledge, OUT_OF_HOURS_PREFIX, now)) : null;
    if (can !== null && text !== null && text.length <= MAX_REPLY_CHARS && leakCodes(text).length === 0 && !mentionsContact(text, contactNames)) {
      return outcome.kind === "person"
        ? { ...base, ...about, action: can, needsHuman: true, reason: outcome.why === "duda" ? "SHIPPING_COST_DOUBT" : "SHIPPING_COST", template: "SHIPPING_TO_PERSON", text }
        : { ...base, ...about, action: can, needsHuman: can !== "reply" || form.prescription.received || form.status !== "en_armado", reason: "SHIPPING_FARE", template: outcome.kind === "free" ? "SHIPPING_FREE" : "SHIPPING_FARE", text,
          ...(outcome.kind === "fare" && info !== null && info.zone !== null && zone !== undefined && zone.fare !== null ? { shippingFare: { zone: info.zone, fare: outcome.fare, table: { ...zone.fare } } } : {}) };
    }
  }
  // El envío del plan anticonceptivos lo contesta el código en los dos modos (17/12): dentro de CABA no hay costo que confirmar.
  if (gate.action === "derive" && gate.gate === 14 && !insurerAside && (!redacted || fareGeo !== null || whenOrCost !== null || (knowledgeOrNull !== null && planInTalk(s, knowledgeOrNull, form) !== null))) {
    const text = shippingInfoFor(s, knowledgeOrNull, form, fareGeo !== null);
    const allowed = effectiveAction(s.config.mode, "envios", s.config.enabledTopics, s.config.draftOnlyEnabledTopics);
    // Con el tema apagado pasa a una persona, como siempre. En "solo sugerir", la sugerencia queda con la conversación marcada.
    if (text !== null && (allowed === "reply" || s.config.mode === "suggest")) {
      return { ...base, action: allowed as "reply" | "suggest", needsHuman: allowed !== "reply", reason: "SHIPPING_INFO", template: "SHIPPING_INFO", gate: gate.gate, topic: "envios", intent: "consulta", text, topicEnabled: s.config.enabledTopics.includes("envios") };
    }
  }
  // Una obra social con envío, en el modo actual: si se puede contestar por la obra social (o preguntarle la zona), va eso.
  // Con una copia de la ficha: si al final deriva por el envío, lo que esa lectura haya anotado no queda.
  let asideUsage: ModelUsage[] = [];
  if (gate.action === "derive" && gate.gate === 14 && !redacted && !insurerAside && insurerShippingTurn(s, knowledgeOrNull, form)) {
    const aside = order === null ? null : { ...order, form: structuredClone(order.form) };
    const answer = await decideTurn(s, deps, aside, attachmentAside, true);
    if (answer.topic === "obras_sociales" && (answer.gate === 15 || answer.reason === "INSURER_ACCEPTED" || answer.reason === "PROGRAM_ACCEPTED" || answer.template === "INSURER_ASK_ZONE")) {
      if (order !== null && aside !== null) Object.assign(order.form, aside.form);
      return { ...answer, gate: answer.gate ?? 14 };
    }
    asideUsage = answer.modelUsage;
  }
  if (gate.action === "derive" && !shippingPasses && !insurerAside) return deriveByGate(gate, asideUsage);

  // Un pedido escrito suelto ("quiero un ibuprofeno") lleva resumen, responda lo que responda el agente.
  if (looseOrderSummaryAllowed(s)) base.orderSummaryAllowed = true;

  // 2. Filtro. Un error de configuración no deja pasar nada: se deriva.
  const filterConfig: PiiFilterConfig = {
    ...DEFAULT_PII_FILTER_CONFIG,
    prescriptionDomains: s.config.prescriptionDomains,
    insurers: knowledgeOrNull?.insurers ?? [],
    contactNames,
  };
  const invalid: Decision = { ...base, action: "silent", reason: "INVALID_SNAPSHOT", gate: 0, needsHuman: true };
  let filtered;
  try { filtered = filterConversation(s.messages, filterConfig); } catch { return invalid; }
  base.replaced = filtered.counts;

  // De acá en adelante no se vuelve a leer la foto: lo que hace falta después de una llamada al
  // modelo se copia ahora.
  const mode = s.config.mode;
  const enabledTopics = [...s.config.enabledTopics];
  const draftOnly = s.config.draftOnlyEnabledTopics;
  const publicMessages = s.messages.filter((m) => !m.isInternalNote).map((m) => ({ ...m, at: new Date(m.at) }));
  const lastReply = lastIndex(publicMessages, (m) => m.author === "operator" || m.author === "agent" || m.author === "bot");
  const sinceLastReply = publicMessages.slice(lastReply + 1).filter((m) => m.author === "customer");
  // El cliente acaba de contestar la pregunta por la sucursal y ya se sabe cuál es: lo que está
  // sin contestar es la consulta original, la de antes de la pregunta. Su respuesta ya la leyó el código.
  // Una pregunta de un tramo anterior ya no espera respuesta: después de una reapertura, lo que escribe el cliente es otra consulta.
  const askedAt = dialog.pendingFrom === null ? null : publicMessages[dialog.pendingFrom]?.at ?? null;
  const segmentFrom = segmentMs(s);
  const pending = dialog.pending && askedAt !== null && (segmentFrom === null || askedAt.getTime() >= segmentFrom);
  // Se retoma solo si la sucursal la dijo el cliente al contestar. Si apareció por la etiqueta, lo que escribió es un mensaje más.
  // Y solo si no trae además un asunto para una persona ("Inventada A, ya pagué") o una insistencia: eso no se pierde, se lee.
  const moreThanBranch = sinceLastReply.some((m) => m.text !== null && (matterInText(m.text) !== null || insistsInText(m.text)));
  const answered = pending && sinceLastReply.length > 0 && dialog.branchId !== null;
  // Y solo si la respuesta se limita a elegir la sucursal (revisión del 13/12, A4). Con algo más
  // ("…, mejor para mañana") se evalúa el turno completo: la consulta original y lo que contestó.
  const answerText = sinceLastReply.map((m) => m.text ?? "").join("\n");
  const resumes = answered && !moreThanBranch && answersOnlyBranch(answerText, branches ?? []);
  const original = () => {
    const before = publicMessages.slice(0, dialog.pendingFrom as number);
    return before.slice(lastIndex(before, (m) => m.author !== "customer") + 1).filter((m) => m.author === "customer");
  };
  const unanswered = resumes ? original() : answered ? [...original(), ...sinceLastReply] : sinceLastReply;
  // Lo que escribió le gana a todo lo que sigue (revisión del 13/12, A3): una cancelación o una
  // consulta clínica pasan a una persona antes de cualquier texto, incluida la pregunta por la
  // sucursal. Se lee el turno entero: la consulta puede venir partida en dos mensajes.
  const turnText = unanswered.map((m) => m.text ?? "").join(" ");
  if (saysCancellation(turnText)) return derive("CANCELLATION", { matter: "cancelacion", priority: insistsInText(turnText) });
  if (asksClinical(turnText)) return derive("CLINICAL_QUESTION");
  let asked;
  try { asked = filterConversation(unanswered, filterConfig); } catch { return invalid; }
  // La pregunta por quién atiende junto con otra consulta: la consulta sigue su camino y, si tiene
  // respuesta (la redacte el modelo o la arme el código), el código antepone qué es. El modelo no
  // contesta esa pregunta. La frase es fija y va solo si el total entra en el largo de una respuesta.
  const askedIdentity = unanswered.some((m) => m.text !== null && asksIdentity(m.text));
  const withIdentity = (text: string) =>
    (askedIdentity && !statesIdentity(text) && [...text].length + ASSISTANT_IDENTITY_PREFIX.length + 1 <= MAX_REPLY_CHARS ? `${ASSISTANT_IDENTITY_PREFIX} ${text}` : text);

  // 3. Compuerta 15. Sin conocimiento no hay lista: no se puede decir ni que está ni que no está.
  if (filtered.unlistedInsurer && !knowledgeOrNull) return derive("INSURER_NO_DATA", { gate: 15, topic: "obras_sociales" });
  // Fuera de la lista: el aviso de que se va a revisar, y pasa a una persona.
  // El texto va solo si el modo deja responder ese tema: en "solo sugerir" o con el tema apagado, deriva sin texto.
  const mayReplyInsurer = effectiveAction(mode, "obras_sociales", enabledTopics, draftOnly) === "reply";
  const segmentStart = segmentMs(s);
  const orderStarted = s.messages.some((m) => !m.isInternalNote && m.text !== null && (segmentStart === null || m.at.getTime() >= segmentStart) && (
    (m.author === "customer" && m.text.trim() === MENU_ORDER_OPTION) || (m.author === "bot" && m.text.includes(MENU_ORDER_FLOW_FRAGMENT))));
  // El aviso agradece el pedido si el cliente está haciendo uno: ya eligió retiro o envío, entró
  // al pedido por el menú en este tramo, o pide un producto en lo que está sin contestar. Si no
  // se puede saber, es una consulta.
  const ordering = orderMode !== null || orderStarted || asksForProduct(s.messages, s.segmentStartAt);
  // Para marcar la conversación alcanza con que haya pedido un producto en este tramo, aunque ese mensaje ya tenga respuesta.
  const orderInProgress = ordering || orderedInSegment(s.messages, s.segmentStartAt);
  // Un pedido siempre termina en manos de una persona, que valida la cobertura o el descuento
  // (12/12): si el cliente está pidiendo, lo que el agente responda sale igual y la conversación
  // queda marcada. En una consulta sin pedido no hace falta.
  const handoff = { needsHuman: orderInProgress };
  // El aviso se da una vez: si ya está en la conversación, deriva sin repetirlo. Se mira la
  // conversación entera, como al buscar qué nombró: lo de un tramo anterior ya tuvo su aviso.
  // Se reconoce por cómo empieza: con el chat cerrado termina con cuándo se retoma.
  const notices: readonly string[] = [INSURER_UNDER_REVIEW_START];
  const alreadyNotified = publicMessages.some((m) => m.author === "agent" && m.text !== null && notices.some((n) => (m.text as string).includes(n)));
  // Con el chat cerrado no promete una respuesta «a la brevedad»: dice cuándo se retoma (precisión de Dirección).
  const notice = (text: string) => (mayReplyInsurer && !alreadyNotified ? withIdentity(closedWaitText(text, knowledgeOrNull?.callCenter?.(new Date(s.now)) ?? null)) : null);
  // Lo último que hay es la respuesta del agente y el cliente no escribió después: no hay nada
  // que contestar. Sin esto, una segunda corrida sobre la misma conversación respondería otra vez.
  // Si lo último es el aviso de revisión, sigue: el pase a una persona tiene que quedar hecho.
  const lastAgentText = lastReply !== -1 && publicMessages[lastReply].author === "agent" ? publicMessages[lastReply].text ?? "" : null;
  // Lo mismo con el aviso del producto puntual de servicios: se deriva otra vez, sin repetir el texto.
  if (lastAgentText !== null && sinceLastReply.length === 0 && lastAgentText.includes(SERVICE_PRODUCT_START)) return derive("SERVICE_PRODUCT_ASKED", { topic: "servicios" });
  if (lastAgentText !== null && sinceLastReply.length === 0 && !notices.some((n) => lastAgentText.includes(n))) {
    return { ...base, action: "silent", reason: "NO_CUSTOMER_MESSAGE" };
  }
  // El cierre (12/12): el cliente solo agradece o cierra ("gracias", "ok", "dale") después de que
  // lo atendió un operador. El agente no responde ni marca nada: el cierre lo hace el operador.
  // El operador tiene que haber atendido en este tramo, y lo último que se le dijo al cliente no
  // puede ser una pregunta: un "dale" que la contesta no es un cierre.
  const operatorAttended = publicMessages.some((m) => m.author === "operator" && (segmentStart === null || m.at.getTime() >= segmentStart));
  const answersQuestion = lastReply !== -1 && /[?？]/.test(publicMessages[lastReply].text ?? "");
  if (operatorAttended && !answersQuestion && sinceLastReply.length > 0 && sinceLastReply.every((m) => m.text !== null && m.attachment === null && isClosingOnly(m.text))) {
    return { ...base, action: "silent", reason: "CLOSING_AFTER_OPERATOR" };
  }
  // La despedida (13/12): solo agradece después de una respuesta del agente y no hay un operador
  // en la conversación. Se despide una vez, sin modelo y sin pasar a una persona. Si lo último
  // que dijo el agente es una pregunta, el "dale" la contesta y sigue su camino. Con un pedido
  // en marcha no hay despedida: el cliente está esperando a una persona.
  const afterAgent = lastReply !== -1 && publicMessages[lastReply].author === "agent" && (segmentStart === null || publicMessages[lastReply].at.getTime() >= segmentStart);
  // Tampoco si el agente dejó algo pendiente en este tramo (el presupuesto del magistral, el comprobante, una obra social en revisión).
  const leftPending = publicMessages.some((m) => m.author === "agent" && m.text !== null && (segmentStart === null || m.at.getTime() >= segmentStart)
    && [COMPOUNDED_TEXT, PAYMENT_RECEIPT_TEXT, SERVICE_PRODUCT_START, ...notices].some((t) => (m.text as string).includes(t)));
  if (afterAgent && !answersQuestion && !orderInProgress && !leftPending && !operatorAttended
    && sinceLastReply.length > 0 && sinceLastReply.every((m) => m.text !== null && m.attachment === null && isClosingOnly(m.text))) {
    if (publicMessages.some((m) => m.author === "agent" && m.text !== null && m.text.includes(FAREWELL_START))) return { ...base, action: "silent", reason: "FAREWELL_ALREADY_SAID" };
    const allowed = identityAction(mode, enabledTopics);
    if (allowed !== null) return { ...base, ...handoff, action: allowed, reason: "FAREWELL", template: "FAREWELL", text: farewellText(new Date(s.now)) };
  }
  // La pregunta por la sucursal. Va una vez por conversación, con todas las que atienden público;
  // sin sus nombres, o con una sola sucursal, no hay pregunta que hacer.
  const mayAskBranch = !dialog.asked && branches !== null && branches.length > 1;
  // Qué sucursal vale (16/12). Antes de clasificar, la de la conversación; después, la que nombra el cliente.
  let here: string | null = branchId;
  /** Nombró una localidad o un barrio con varias, o dos sucursales: cuáles. */
  let zone: string[] = [];
  const named = (used: readonly KnownBranch[]) => Object.fromEntries(used.map((b) => [b.id, b.name]));
  const question = (text: string) => (text.length <= MAX_REPLY_CHARS && leakCodes(text).length === 0 && !mentionsContact(text, contactNames) ? text : null);
  // Contestó la pregunta y no se sabe qué sucursal es. Si nombró una localidad con varias, se le
  // pregunta entre esas, una vez. Si no, o si tampoco así, pasa a una persona.
  // En vez de contestar trae una consulta nueva (Probar 17/12, caso 2): la espera se descarta y se contesta la nueva. Es una respuesta solo
  // si nombra una sucursal, un barrio o una dirección, o si es corta y sin pregunta propia ("la de la avenida", "cualquiera").
  const waitedAnswer = sinceLastReply.map((m) => m.text ?? "").join("\n");
  const newQuery = pending && sinceLastReply.length > 0 && branchId === null && dialog.among === null && sinceLastReply.every((m) => m.text !== null && m.attachment === null)
    && (/[?¿]/.test(waitedAnswer) || STARTS_QUERY.test(waitedAnswer)) && matchBranch(waitedAnswer, branches ?? []).kind === "none" && (!bringsAddress(waitedAnswer) || /[?¿]/.test(waitedAnswer))
    && !sinceLastReply.some((m) => insistsInText(m.text as string));
  if (pending && sinceLastReply.length > 0 && branchId === null && !newQuery) {
    const among = dialog.among === null || branches === null ? null : branches.filter((b) => (dialog.among as string[]).includes(b.id));
    const text = among === null ? null : question(askBranchAmongText(among.map((b) => b.name)));
    const allowed = identityAction(mode, enabledTopics);
    // En vez de decir la sucursal, insiste ("¿Me atienden?"): pasa a una persona, con prioridad.
    if (sinceLastReply.some((m) => m.text !== null && insistsInText(m.text))) return derive("BRANCH_NOT_IDENTIFIED", { priority: true });
    // Los nombres que escribe quedan anotados: si cambian antes de mandar, la pregunta se arma de nuevo.
    if (among !== null && text !== null && allowed !== null) return { ...base, ...handoff, action: allowed, reason: "BRANCH_ASKED", template: "ASK_BRANCH_AMONG", text, usedBranchNames: named(among) };
    return derive("BRANCH_NOT_IDENTIFIED");
  }
  /** La pregunta, si el modo deja decir algo de ese tema. `null`: no se pregunta, y sigue como siempre (deriva). */
  const askBranch = (topic: Topic, extra: Partial<Decision> = {}): Decision | null => {
    if (!mayAskBranch || here !== null || !TOPICS_THAT_ASK_BRANCH.includes(topic)) return null;
    const allowed = effectiveAction(mode, topic, enabledTopics, draftOnly);
    // Si nombró una zona con varias, se pregunta entre esas.
    const among = zone.length > 1 ? (branches as KnownBranch[]).filter((b) => zone.includes(b.id)) : null;
    const text = question(among === null ? askBranchText(branches as KnownBranch[]) : askBranchAmongText(among.map((b) => b.name)));
    if (allowed === null || text === null) return null;
    return {
      ...base, ...extra, action: allowed, reason: "BRANCH_ASKED", topic, template: among === null ? "ASK_BRANCH" : "ASK_BRANCH_AMONG", text, topicEnabled: enabledTopics.includes(topic),
      usedBranchNames: named(among ?? (branches as KnownBranch[])),
    };
  };
  const underReview = () => derive("INSURER_NOT_LISTED", ordering
    ? { gate: 15, topic: "obras_sociales", template: "INSURER_UNDER_REVIEW_ORDER", text: notice(INSURER_UNDER_REVIEW_ORDER_TEXT) }
    : { gate: 15, topic: "obras_sociales", template: "INSURER_UNDER_REVIEW", text: notice(INSURER_UNDER_REVIEW_TEXT) });
  if (filtered.unlistedInsurer) return underReview();
  // Las que nombró en toda la conversación y las del mensaje sin contestar, mirado solo: una
  // respuesta a una pregunta del menú se reemplaza entera y no deja ver qué obra social nombra.
  // Con un anticonceptivo, la que vale es su plan anticonceptivos, si la planilla lo tiene (17/12). Las palabras del
  // mensaje alcanzan; si no, lo dice el modelo al clasificar, que reconoce una marca (`contraceptive`).
  // La común y su variante a la vez: vale la variante. Lo que pregunta ahora se mira solo: "¿y con la común?" es la común.
  const askedNow = withoutVariantBase(asked.insurerIds);
  const allNamed = [...new Set([...withoutVariantBase([...filtered.insurerIds, ...asked.insurerIds]), ...askedNow])];
  const listed = knowledgeOrNull?.insurers ?? [];
  const planNow = unanswered.some((m) => m.text !== null && namesContraceptive(m.text)) || (form !== null && hasOrder(form) && planOf(form) !== null);
  let namedInsurers = allNamed, askedInsurers = [...askedNow];
  const settleInsurers = (contraceptive: boolean) => {
    namedInsurers = contraceptive ? withContraceptivePlan(allNamed, listed) : allNamed;
    askedInsurers = contraceptive ? withContraceptivePlan(askedNow, listed) : [...askedNow];
    // "¿Y para anticonceptivos?": es la que venía nombrando, si es una sola.
    if (contraceptive && askedInsurers.length === 0 && namedInsurers.length === 1 && isContraceptivePlan(namedInsurers[0])) askedInsurers = [...namedInsurers];
  };
  const saidBefore = knowledgeOrNull !== null && contraceptiveTalk(s, knowledgeOrNull);
  settleInsurers(planNow || saidBefore);
  if (asked.unlistedInsurer) return underReview();
  // Qué se puede decir de cada una, según la modalidad (insurer-reply.ts). Si de alguna no se
  // puede decir nada, deriva acá, antes de cualquier llamada al modelo.
  // Sin modalidad (12/12): no se deriva por eso. Se aplica la regla de la consulta: se nombran
  // las sucursales que la trabajan, o "todas", y con una sucursal elegida se dice si esa la
  // trabaja. Si hay un pedido en marcha, la conversación queda marcada igual (`handoff`).
  const inThisSegment = (m: { at: Date }) => segmentStart === null || m.at.getTime() >= segmentStart;
  const insurerMode: InsurerMode = orderMode ?? "inquiry";
  // El cliente pregunta si lo atiende un bot o una persona, y es lo único que está sin contestar
  // (un saludo aparte no cuenta): la verdad, con un texto fijo, y el ofrecimiento de pasarlo.
  // No depende del conocimiento ni de la sucursal, y no llama al modelo. Una obra social nombrada
  // antes y ya contestada no la frena; si la nombra la misma pregunta, no es solo la pregunta.
  // Solo un saludo, o "una consulta" sin la consulta (12/12): un texto fijo, una vez por
  // conversación, sin llamar al modelo. Con el menú en curso no se llega hasta acá (compuerta 11):
  // ahí saluda el menú. Con un pedido en marcha el cliente espera a una persona: sigue como antes.
  // Si ya saludó y el cliente sigue sin decir qué necesita, también sigue como antes (deriva).
  const greeted = publicMessages.some((m) => m.author === "agent" && m.text !== null && m.text.includes(GREETING_TEXT));
  // Un saludo de antes de una reapertura ya no se contesta.
  const onlyGreets = unanswered.length > 0 && unanswered.every((m) => m.text !== null && isGreetingOnly(m.text) && inThisSegment(m));
  if (onlyGreets && !orderInProgress) {
    // Ya saludó: no se le pregunta al modelo de qué tema es un "Hola". Pasa a una persona.
    if (greeted) return derive("NO_CLEAR_TOPIC");
    const allowed = identityAction(mode, enabledTopics);
    if (allowed !== null) return { ...base, action: allowed, reason: "GREETING", template: "GREETING", text: GREETING_TEXT };
  }
  const pendingTexts = unanswered.filter((m) => m.text === null || !GREETING_ONLY.test(m.text));
  if (asked.insurerIds.length === 0 && pendingTexts.length === 1 && pendingTexts[0].text !== null && isIdentityQuestion(pendingTexts[0].text)) {
    const identity = identityAction(mode, enabledTopics);
    if (identity !== null) return { ...base, ...handoff, action: identity, reason: "IDENTITY_QUESTION", template: "ASSISTANT_IDENTITY", text: ASSISTANT_IDENTITY_TEXT };
  }
  // Las listas cerradas para clasificar (16/12): los servicios y los lugares de la planilla. Un nombre que no
  // pasa el filtro no va, y entonces lo que el cliente escribió se lee además por código.
  const serviceRows = knowledgeOrNull?.services?.() ?? [];
  const sendable = <T extends { id: string; name: string }>(options: readonly T[]) => options.flatMap((option) => {
    const r = filterKnowledgeText(option.name, filterConfig);
    return r.ok && finalCheck([r.text]).ok ? [{ option, name: r.text }] : [];
  });
  const allPlaces = placeOptions(branches ?? []);
  const services = sendable(serviceOptions(serviceRows)), places = sendable(allPlaces);
  // Lo que está sin contestar, de este tramo: una consulta de antes de la reapertura no se contesta ahora.
  const turnQuery = unanswered.filter(inThisSegment).map((m) => m.text ?? "").join("\n");
  const unansweredIds = new Set(unanswered.map((m) => m.id));
  const placeInput = {
    text: turnQuery, branches: branches ?? [],
    // El filtro tapa una dirección entera, y también un barrio que tomó por un nombre: eso el modelo no lo vio.
    masked: asked.counts.DIRECCION + asked.counts.NOMBRE + asked.counts.DATO_PERSONAL > 0 || places.length < allPlaces.length,
    earlier: publicMessages.filter((m) => m.author === "customer" && m.text !== null && inThisSegment(m) && !unansweredIds.has(m.id)).map((m) => m.text as string).reverse(),
  };
  let spoken = { kind: "none" } as NamedPlace;
  /** La sucursal que vale, con lo que entendió el modelo. `undefined`: no se sabe qué entendió, y se lee del texto. */
  const settlePlace = (choice: PlaceOption | null | undefined) => {
    // Acaba de contestar la pregunta por la sucursal: es esa.
    if (answered) { here = dialog.branchId; zone = []; }
    else {
      const read = readNamedPlace({ ...placeInput, choice });
      // En un pedido con la sucursal ya elegida, una nombrada antes no la cambia: solo la que nombra ahora.
      const chosenInOrder = form !== null && hasOrder(form) && isActive(form) && form.branch.state === "confirmado" && branchId !== null;
      spoken = read.kind === "branches" && !read.current && chosenInOrder ? { kind: "none" } : read;
      if (spoken.kind === "conflict") { here = null; zone = []; }
      else if (spoken.kind === "branches") {
        here = spoken.ids.length === 1 ? spoken.ids[0] : spoken.each !== true && branchId !== null && spoken.ids.includes(branchId) ? branchId : null;
        zone = spoken.ids.length > 1 ? spoken.ids : [];
      }
    }
    base.answerBranchId = here;
  };

  // Con envío, una obra social se contesta por la sucursal que despacha a la zona del cliente (17/12): la que ubicó
  // el pedido, o la que nombra en lo que escribió, de lo último a lo primero. En un pedido cuya zona no se sabe
  // vale la lista de despacho, como antes: la dirección se le pide igual, y con ella se vuelve a mirar.
  const deliveryZones = knowledgeOrNull?.deliveryZones?.() ?? [];
  const zoneAsked = lastAgentText !== null && sinceLastReply.length > 0 && lastAgentText.includes(ASK_DELIVERY_ZONE_START);
  const deliveryTalk = deliveryZones.length > 0 && (zoneAsked || (asked.insurerIds.length > 0 && SAYS_DELIVERY.test(turnQuery)));
  // Con el tema "envíos" fuera del alcance no se resuelve el despacho (tercera pasada, 23/12): ni la zona que ubicó un pedido ni la que nombra
  // el cliente. La zona queda sin saberse, y lo que dependa de ella pasa a una persona (más abajo, en `insurerAt`): no se le pregunta.
  const shippingOn = enabledTopics.includes("envios");
  const deliveryOriginId = ((): string | null | undefined => {
    if (deliveryZones.length === 0) return undefined;
    const inOrder = form !== null && hasOrder(form);
    if (!shippingOn) return inOrder ? undefined : null;
    if (inOrder && form.delivery?.originBranchId != null) return form.delivery.originBranchId;
    const zonePlaces = { zones: deliveryZones, branches: branches ?? [] };
    const said = publicMessages.filter((m) => m.author === "customer" && m.text !== null && inThisSegment(m));
    for (let i = said.length - 1; i >= 0; i--) {
      const zone = zoneNamedIn(said[i].text as string, zonePlaces, (zoneAsked && sinceLastReply.some((m) => m.id === said[i].id)) || (inOrder && bringsAddress(said[i].text as string)));
      if (zone !== null) return zone.originBranchId;
      // "Con envío a X", y X no es una zona conocida: lo que dijo antes fue por otro lugar, y no decide por este.
      if (!inOrder && sinceLastReply.some((m) => m.id === said[i].id) && NAMES_DESTINATION.test(said[i].text as string)) return null;
    }
    return inOrder ? undefined : null;
  })();
  // Los descuentos y beneficios de la planilla (17/12). El texto de cada uno lo arma el código (benefits.ts), y se mira como cualquier texto que sale.
  const benefitList = knowledgeOrNull?.benefits?.(new Date(s.now)) ?? [];
  const benefitSaid = (b: Benefit, at: string | null, namedBranchId: string | null, days: readonly KnownDay[]): string | "branch" | null => {
    const r = benefitText(b, { branchId: at, namedBranchId, branchNames, publicBranchIds: knowledgeOrNull?.publicBranchIds ?? [], asked: days });
    if (r === null || r.kind === "branch") return r === null ? null : "branch";
    return r.text.length > MAX_REPLY_CHARS || leakCodes(r.text).length > 0 || mentionsContact(r.text, contactNames) ? null : r.text;
  };
  const outcomes = new Map<string, Extract<InsurerOutcome, { ok: true }>>();
  const insurerAt = (id: string, at: string | null, zoneIds: readonly string[], asMode: InsurerMode | null = null): InsurerOutcome => {
    if (knowledgeOrNull === null) return { ok: false, reason: "INSURER_NO_DATA" };
    // Un beneficio cargado también como obra social: va el texto del beneficio, que dice dónde vale, y no "sí, trabajamos con…".
    const linked = benefitList.find((b) => b.insurerId === id);
    const linkedText = linked === undefined ? null : benefitSaid(linked, at, null, []);
    if (linkedText !== null && linkedText !== "branch") return { ok: true, template: "BENEFIT_INFO", text: linkedText, branchIds: [], named: [], all: false };
    // Con un envío en marcha, si pregunta por una sucursal o una zona, la respuesta es por esa y no por las que despachan.
    // "¿Para el envío a X?": X es a dónde va, y la respuesta es la del envío.
    // Sin modalidad, "¿la trabajan con envío a X?" también es la del envío, si la planilla dice de dónde sale cada zona (17/12).
    const about: InsurerMode = asMode ?? (insurerMode === "delivery" && spoken.kind === "branches" && spoken.current && !SAYS_DELIVERY.test(turnQuery) ? "inquiry" : insurerMode === "inquiry" && deliveryTalk ? "delivery" : insurerMode);
    // En una consulta por una zona se contesta con todas las de ahí, aunque se sepa la sucursal.
    const outcome = insurerOutcome(id, { knowledge: knowledgeOrNull, mode: about, branchId: about === "inquiry" && zoneIds.length > 1 ? null : at, zoneIds, branchNames, deliveryOriginId });
    // Con envíos apagado, una respuesta que depende de a dónde va el envío no se arma ni se pregunta la zona: pasa a una persona.
    if (!shippingOn && outcome.ok && outcome.template === "INSURER_ASK_ZONE") return { ok: false, reason: "INSURER_NO_DATA" };
    // Los nombres los carga una persona: el texto armado se mira igual que cualquier texto que sale.
    return outcome.ok && (outcome.text.length > MAX_REPLY_CHARS || leakCodes(outcome.text).length > 0 || INSURER_DENIAL.test(outcome.text) || mentionsContact(outcome.text, contactNames))
      ? { ok: false, reason: "INSURER_NO_DATA" } : outcome;
  };
  const zoneAskedBefore = publicMessages.some((m) => m.author === "agent" && m.text !== null && inThisSegment(m) && m.text.includes(ASK_DELIVERY_ZONE_START));
  let askPickup: () => Decision | null = () => null;
  if (namedInsurers.length > 0) {
    if (!knowledgeOrNull) return derive("INSURER_NO_DATA", { gate: 15, topic: "obras_sociales" });
    // Nombra un programa y escribe de cuánto es el descuento: confirmar el programa se leería
    // como confirmar ese número. Lo valida el operador.
    const asksProgram = asked.insurerIds.some((id) => knowledgeOrNull.insurers.find((i) => i.id === id)?.kind === "programa");
    if (asksProgram && asked.messages.some((m) => STATES_AN_AMOUNT.test(readSafeText(m.text)))) return derive("PROGRAM_AMOUNT_ASKED", { gate: 15, topic: "obras_sociales" });
    // Para retirar, lo que se puede decir de una obra social depende de la sucursal: sin sucursal, se pregunta.
    // Solo si la nombra lo que está sin contestar, y si con la sucursal se le puede decir algo: una suspendida deriva con cualquier sucursal.
    // Con el plan anticonceptivos no se pregunta entre todas: se nombran las que lo atienden.
    const worthAsking = () => askedInsurers.length > 0 && askedInsurers.every((id) => !isContraceptivePlan(id) && knowledgeOrNull.insurers.find((i) => i.id === id)?.status === "se_trabaja");
    askPickup = () => (insurerMode === "pickup" && here === null && worthAsking() ? askBranch("obras_sociales", { gate: 15, needsHuman: orderInProgress }) : null);
    // Si lo que escribió nombra una sucursal o una zona, no se pregunta todavía: se resuelve después de clasificar.
    // Si insiste ("¿hay alguien?"), tampoco: pasa a una persona, con prioridad.
    const readsPlace = readNamedPlace({ ...placeInput, choice: undefined }).kind === "branches";
    const insists = unanswered.some((m) => m.text !== null && insistsInText(m.text));
    // Una que tiene plan anticonceptivos espera a que el modelo diga si pregunta por uno.
    const mayBePlan = askedInsurers.some((id) => withContraceptivePlan([id], listed)[0] !== id);
    const ask = readsPlace || insists || mayBePlan ? null : askPickup();
    if (ask) return ask;
    // Si no se puede decir nada de alguna con ninguna sucursal, deriva acá, antes de llamar al modelo.
    for (const id of namedInsurers) {
      const own = insurerAt(id, branchId, []);
      if (!own.ok && withContraceptivePlan([id], listed).concat(id).every((x) => [null, ...knowledgeOrNull.publicBranchIds].every((b) => !insurerAt(x, b, []).ok && !(readsPlace && insurerAt(x, b, [], "inquiry").ok)))) return derive(own.reason, { gate: 15, topic: "obras_sociales", priority: insists });
    }
  }
  /** Lo que se puede decir de cada obra social nombrada, con la sucursal que vale. Si de alguna no se puede decir nada, deriva. */
  const insurerStop = (extra: Partial<Decision> = {}): Decision | null => {
    for (const id of namedInsurers) {
      const outcome = insurerAt(id, here, zone);
      if (!outcome.ok) return derive(outcome.reason, { gate: 15, topic: "obras_sociales", ...extra });
      outcomes.set(id, outcome);
    }
    return null;
  };
  if (!knowledgeOrNull) return derive("KNOWLEDGE_NOT_LOADED");
  const knowledge = knowledgeOrNull;
  // Cercanía (Probar 17/12, caso 1): qué sucursal le queda cerca, y nada más. Lo arma el código, sin modelo, igual en los dos modos, con el
  // permiso del tema Sucursales. Con un barrio o una localidad de la planilla, las sucursales de ahí con su dirección, sin tope; con una calle
  // y altura, la más cercana primero; sin coincidencia se le pide la calle y la altura, una vez. Al servicio de mapas va solo el lugar.
  const nearOnly = branches !== null && !orderInProgress && !(form !== null && hasOrder(form)) && unanswered.length > 0 && asked.insurerIds.length === 0
    && unanswered.every((m) => m.text !== null && m.attachment === null && inThisSegment(m) && matterInText(m.text) === null && !insistsInText(m.text));
  const agentSaid = (text: string) => publicMessages.some((m) => m.author === "agent" && inThisSegment(m) && m.text !== null && m.text.includes(text));
  const nearTurn = nearOnly && asksNearness(turnQuery);
  // Lo que contesta después de que se le pidió la calle, o el barrio de esa calle: es una respuesta si no trae una consulta propia.
  const nearWaiting = lastAgentText !== null && sinceLastReply.length > 0 && (lastAgentText.includes(NEAR_OFFER_TEXT) || lastAgentText.includes(NEAR_ASK_TEXT) || lastAgentText.includes(NEAR_ASK_AREA_TEXT) || (asksPlace(lastAgentText, "locality") && (agentSaid(NEAR_OFFER_TEXT) || agentSaid(NEAR_ASK_TEXT) || publicMessages.some((m) => m.author === "customer" && inThisSegment(m) && m.text !== null && asksNearness(m.text)))));
  const nearFollow = nearOnly && !nearTurn && nearWaiting && !/[?¿]/.test(turnQuery) && !STARTS_QUERY.test(turnQuery);
  // Se le preguntó el barrio y contesta con otra pregunta por un lugar («¿me pasás la dirección?») sin decir dónde está ni de qué sucursal:
  // la aclaración no resolvió la duda. Sin mapa (diciembre) no se abre otra aclaración: pasa a una persona.
  const nearStill = nearOnly && !nearTurn && !nearFollow && nearWaiting && /[?¿]/.test(turnQuery) && /(?<![\p{L}])(?:direcci[oó]n|d[oó]nde|ubicaci[oó]n|c[oó]mo llego|queda|sucursal)(?![\p{L}])/iu.test(turnQuery)
    && geoFor(s.config, deps.geo, "nearness") === null && knownPlacesIn(turnQuery, [...knownPlaces(knowledge), ...Object.values(branchNames).map(String)]).length === 0;
  if (nearTurn || nearFollow || nearStill) {
    const about = { topic: "sucursales" as const, intent: "consulta" as const, topicEnabled: enabledTopics.includes("sucursales") };
    const allowed = effectiveAction(mode, "sucursales", enabledTopics, draftOnly);
    if (allowed === null) return derive("TOPIC_NOT_DRAFTED", about);
    if (nearStill) return derive("BRANCH_NOT_IDENTIFIED", about);
    const geo = geoFor(s.config, deps.geo, "nearness");
    const places = knownPlaces(knowledge);
    const said = (ids: readonly string[], text: (items: Array<{ name: string; address: string }>) => string): Decision | null => {
      const items = ids.map((id) => ({ name: Object.hasOwn(branchNames, id) ? String(branchNames[id]) : "", address: knowledge.branchAddress?.(id)?.address ?? "" }));
      if (items.length === 0 || items.some((i) => !isPlainName(i.name) || i.address.trim() === "")) return null;
      const out = text(items);
      // Una dirección lleva un número: lo único que se le perdona al control es la altura después de "calle" o "piso".
      if (out.length > MAX_REPLY_CHARS || leakCodes(withoutStreetWord(out)).length > 0 || mentionsContact(out, contactNames)) return null;
      return { ...base, ...about, ...handoff, action: allowed, reason: "ANSWERED_BY_CODE", template: "BRANCHES_NEAR", text: withIdentity(out), usedKeys: ids.map((id) => `sucursales/${id}`), usedBranchNames: Object.fromEntries(ids.map((id) => [id, branchNames[id]])) };
    };
    const ask = (text: string): Decision => ({ ...base, ...about, ...handoff, action: allowed, reason: "BRANCH_ASKED", template: "ASK_NEAR_PLACE", text });
    // Una calle y altura, o una esquina: la más cercana primero, y las que también quedan cerca.
    let place = nearFollow ? placeAt(publicMessages, publicMessages.length - 1, places) : placeText(placePartOf(turnQuery), places);
    // La localidad que se le preguntó completa la dirección que venía en la consulta ("cerca de Calle Tal 100" → "Villa Cual").
    if (nearFollow && place !== null && place.kind === "area" && asksPlace(lastAgentText, "locality")) {
      const before = [...publicMessages].reverse().filter((m) => m.author === "customer" && m.text !== null && !sinceLastReply.some((x) => x.id === m.id))[0];
      const prior = before === undefined ? null : placeText(placePartOf(before.text as string), places);
      if (prior !== null && prior.kind === "address") place = { text: `${streetOf(prior)}, ${place.text}`, kind: "address", locality: place.text };
    }
    // Lo que no parece una calle (habla de él, o de su salud) no sale al servicio de mapas.
    if (place !== null && place.kind === "address" && !looksLikeStreet(streetOf(place))) place = null;
    // La regla conservadora de diciembre (decisión de Dirección, 20/12): sin mapa, la lista de sucursales sale solo de una localidad dicha
    // sin dudas. Negada, corregida, dicha con dudas o junto a otra, no se asume ninguna ni se pregunta de nuevo: pasa a una persona. El
    // nombre de la calle no cuenta: puede parecerse al de una localidad. La lectura completa de correcciones queda para enero, con el mapa.
    if (geo === null && placeDoubt(place !== null && place.kind === "address" ? turnQuery.split(streetOf(place)).join(" ") : turnQuery, places)) return derive("BRANCH_NOT_IDENTIFIED", about);
    // Un barrio o una localidad de la planilla: las sucursales de ahí, todas. `offer`: se le ofrece medir desde una calle.
    // Con una dirección, la localidad es la que dijo con ella, o lo que escribió fuera de la calle: el nombre de la calle puede parecerse al de
    // otra localidad ("Calle Villa Ficticia 10, Loma Falsa") (revisión de Codex, 21/12).
    // Y solo la que afirmó (segunda pasada, 22/12): «…, no es en Villa Ficticia» no dice que esté ahí. Con dirección o sin ella (tercera
    // pasada, 23/12): «¿Qué sucursal me queda cerca? No estoy en Villa Ficticia» tampoco.
    const label = place !== null && place.kind === "address" ? affirmedPlaceIn(place.locality ?? turnQuery.split(streetOf(place)).join(" "), places) : affirmedPlaceIn(turnQuery, places);
    const byLabel = (offer: boolean): Decision | null => {
      if (label === null || !isPlainName(label)) return null;
      const ids = branches.filter((b) => [b.locality ?? "", ...(b.neighborhoods ?? [])].some((zone) => zone !== "" && areaKey(zone) === areaKey(label))).map((b) => b.id);
      return said(ids, (items) => nearPlaceText(label, items, offer));
    };
    if (geo !== null && place !== null && place.kind === "address") {
      const found = await locateMessage(geo, place, undefined, places);
      if (found?.ok) {
        const measured = branches.flatMap((b) => { const point = knowledge.branchPoint?.(b.id) ?? null; return point === null ? [] : [{ id: b.id, km: haversineKm(found.point, point) }]; }).sort((x, y) => x.km - y.km || x.id.localeCompare(y.id));
        const near = measured.filter((m, i) => i === 0 || (i < 3 && m.km <= ALSO_NEAR_KM)).map((m) => m.id);
        const reply = said(near, nearestText);
        if (reply !== null) return reply;
      } else {
        // El servicio de mapas falló o no ubicó la calle (revisión de Codex): si con la dirección dijo una localidad de la planilla, se contesta con esa,
        // sin volver a ofrecerle medir desde una calle. Se le pregunta el barrio solo si la planilla tampoco alcanza.
        const reply = byLabel(false);
        if (reply !== null) return reply;
        if (!agentSaid(PLACE_ASKS.locality)) return ask(PLACE_ASKS.locality);
        // Ya se le preguntó dónde queda y sigue sin ubicarse ahí (segunda pasada, 22/12): no se le pide la calle otra vez. Pasa a una persona.
        return derive("BRANCH_NOT_IDENTIFIED", about);
      }
    }
    const reply = byLabel(geo !== null);
    if (reply !== null) return reply;
    // Sin coincidencia: se le pide la calle y la altura (o el barrio, sin servicio de mapas), una vez.
    if (geo !== null && !agentSaid(NEAR_ASK_TEXT)) return ask(NEAR_ASK_TEXT);
    if (geo === null && !agentSaid(NEAR_ASK_AREA_TEXT)) return ask(NEAR_ASK_AREA_TEXT);
    return derive("BRANCH_NOT_IDENTIFIED", about);
  }
  // Una consulta de precio, y nada más (Probar 17/12, caso 4): no es un pedido ni el costo de un envío. Sin el producto se le pregunta cuál,
  // una vez; con el producto pasa a una persona, con un texto que lo dice. Sin modelo, igual en los dos modos. Si venía preguntando por un
  // envío, "¿y cuánto sale?" es del envío y sigue ese camino.
  const priceTexts = unanswered.every((m) => m.text !== null && m.attachment === null && inThisSegment(m)) && unanswered.length > 0 && asked.insurerIds.length === 0
    && !unanswered.some((m) => matterInText(m.text as string) !== null || insistsInText(m.text as string)) && !shippingSaid(s).some(asksShipping);
  const priceAnswering = lastAgentText !== null && lastAgentText.includes(PRICE_ASK_TEXT);
  const priceTurn = priceTexts ? readPriceTurn(turnQuery, asked.messages.map((m) => readSafeText(m.text)).join("\n"), priceAnswering) : null;
  if (priceTurn !== null) {
    const allowed = identityAction(mode, enabledTopics);
    const inOrder = form !== null && hasOrder(form);
    const askedBefore = publicMessages.some((m) => m.author === "agent" && inThisSegment(m) && m.text !== null && m.text.includes(PRICE_ASK_TEXT));
    if (allowed === null) return derive("PRICE_TO_PERSON");
    if (priceTurn.bare && !inOrder && !askedBefore) return { ...base, action: allowed, reason: "PRICE_ASKED", template: "PRICE_ASK", text: withIdentity(PRICE_ASK_TEXT) };
    // En un pedido de un solo producto, el precio es el de ese.
    const items = inOrder ? form.items.filter((i) => i.status !== "quitado") : [];
    // Contesta otra pregunta del agente ("¿en qué sucursal?" → "Centro, ¿cuánto cuesta?"): lo que escribió al lado no es el producto.
    const answersOther = lastAgentText !== null && sinceLastReply.length > 0 && /[?？]/.test(lastAgentText) && !priceAnswering;
    const product = (answersOther ? null : priceTurn.product) ?? (priceTurn.bare && items.length === 1 ? productSaid(items[0].label ?? items[0].product) : null);
    // Fuera de horario va el aviso completo, una vez; después, cuándo se le responde.
    const when = answerWhen(knowledge, new Date(s.now)), noticeSaid = noticeAlreadySaid(s, knowledge, OUT_OF_HOURS_PREFIX, new Date(s.now));
    const text = priceToPersonText(product, when, noticeSaid);
    const safe = text.length <= MAX_REPLY_CHARS && leakCodes(text).length === 0 && !mentionsContact(text, contactNames);
    return { ...base, action: allowed, reason: "PRICE_TO_PERSON", needsHuman: true, template: "PRICE_TO_PERSON", text: withIdentity(safe ? text : priceToPersonText(null, when, noticeSaid)) };
  }
  // Nombra un beneficio de la hoja "Descuentos y beneficios" y no pregunta nada más (17/12): la respuesta la arma el código, sin modelo,
  // con el permiso del tema Promociones. Con un pedido, un producto, un precio u otra consulta en el mismo turno, sigue el camino de siempre.
  const benefitsOpen = benefitList.length > 0 && !(form !== null && hasOrder(form)) && !orderInProgress && unanswered.length > 0
    && unanswered.every((m) => m.text !== null && m.attachment === null && inThisSegment(m) && matterInText(m.text) === null && !insistsInText(m.text));
  const safeTurn = benefitsOpen ? asked.messages.map((m) => readSafeText(m.text)) : [];
  const benefitTurn = !benefitsOpen ? null : readBenefitTurn(safeTurn, { benefits: benefitList, insurerIds: asked.insurerIds, branchNames: (branches ?? []).flatMap((b) => [b.name, ...(b.locality === null ? [] : [b.locality])]) });
  if (benefitTurn !== null) {
    const about = { topic: "promociones" as const, intent: "consulta" as const, topicEnabled: enabledTopics.includes("promociones") };
    const allowed = effectiveAction(mode, "promociones", enabledTopics, draftOnly);
    // Si pregunta con qué se suma, la hoja lo tiene que decir. Si no lo dice, lo contesta una persona.
    const targets = benefitTurn.targets;
    if (allowed === null || targets === "unknown" || benefitTurn.benefits.some((b) => targets.some((target) => !b.adds.includes(target) && !b.notAdds.includes(target)))) return derive("TOPIC_NOT_DRAFTED", about);
    const place = readNamedPlace({ ...placeInput, choice: undefined });
    const namedBranchId = place.kind === "branches" && place.current && place.ids.length === 1 ? place.ids[0] : null;
    // El día por el que pregunta, si es uno que se puede saber. "El feriado" lo dice el texto de siempre.
    const dayAsks = (askedDays(turnQuery) ?? []).filter((day) => day.kind !== "holiday");
    const days = dayAsks.length === 0 ? [] : resolveDays(dayAsks, knowledge.daysAhead?.(new Date(s.now)) ?? []) ?? [];
    const texts = benefitTurn.benefits.map((b) => benefitSaid(b, here, namedBranchId, days));
    // Cambia con la sucursal y no se sabe cuál es: se le pregunta.
    if (texts.includes("branch")) return askBranch("promociones", { ...about, ...handoff }) ?? derive("BRANCH_NOT_IDENTIFIED", about);
    const text = texts.join(" ");
    if (texts.includes(null) || text.length > MAX_REPLY_CHARS) return derive("TOPIC_NOT_DRAFTED", about);
    return { ...base, ...about, ...handoff, action: allowed, reason: "ANSWERED_BY_CODE", template: "BENEFIT_INFO", text: withIdentity(text) };
  }
  // Con otra consulta en el mismo turno: en el modo redactado, el texto de cada beneficio nombrado va como un dato entero.
  // Con la sucursal que nombra, si es una; con dos o más no hay un texto solo, y el que cambia con la sucursal no sale.
  const factPlace = benefitsOpen && benefitTurn === null ? readNamedPlace({ ...placeInput, choice: undefined }) : null;
  const factNamed = factPlace !== null && factPlace.kind === "branches" && factPlace.current ? factPlace.ids : [];
  const benefitFacts = !benefitsOpen ? [] : benefitsNamed(safeTurn.join(" . "), benefitList, asked.insurerIds).flatMap((b) => {
    const text = benefitSaid(b, factNamed.length > 1 ? null : here, factNamed.length === 1 ? factNamed[0] : null, []);
    return text === null || text === "branch" ? [] : [{ text, insurerId: b.insurerId }];
  });
  // Contestó a qué zona va el envío: la respuesta por la obra social que había preguntado la arma el código, sin modelo.
  // Si en vez de eso pregunta otra cosa, o trae algo para una persona, sigue el camino de siempre.
  if (zoneAsked && !(form !== null && hasOrder(form)) && asked.insurerIds.length === 0 && !unanswered.some((m) => m.text !== null && (/[?¿]/.test(m.text) || matterInText(m.text) !== null || insistsInText(m.text)))) {
    const about = { gate: 15, topic: "obras_sociales" as const, intent: "consulta" as const, topicEnabled: enabledTopics.includes("obras_sociales") };
    const before = publicMessages.slice(0, lastReply);
    let read;
    try { read = filterConversation(before.slice(lastIndex(before, (m) => m.author !== "customer") + 1), filterConfig); } catch { return invalid; }
    const asking = withoutVariantBase(read.insurerIds);
    const ids = planNow || saidBefore ? withContraceptivePlan(asking, listed) : asking;
    if (ids.length !== 1 || deliveryOriginId == null) return derive(ids.length !== 1 ? "TOPIC_NOT_DRAFTED" : "INSURER_NO_DATA", about);
    const outcome = insurerAt(ids[0], null, [], "delivery");
    const allowed = effectiveAction(mode, "obras_sociales", enabledTopics, draftOnly);
    if (!outcome.ok || outcome.template === "INSURER_ASK_ZONE" || allowed === null) return derive(outcome.ok ? "INSURER_NO_DATA" : outcome.reason, about);
    return { ...base, ...about, ...handoff, action: allowed, reason: outcome.template === "PROGRAM_ACCEPTED" ? "PROGRAM_ACCEPTED" : "INSURER_ACCEPTED", template: outcome.template, text: withIdentity(outcome.text) };
  }

  // La toma de pedido. Lo que el cliente escribió ya lo leyó el código como parte del pedido
  // (contestó una pregunta, nombró un producto, mandó la receta): sigue la próxima pregunta, sin
  // preguntarle al modelo de qué tema es un "lo retiro". Si además trae una consulta, un asunto
  // para una persona o una insistencia, sigue el camino de siempre.
  if (form !== null && hasOrder(form) && isActive(form)) {
    const closingOnly = sinceLastReply.length > 0 && sinceLastReply.every((m) => m.text !== null && m.attachment === null && isClosingOnly(m.text));
    // El pedido ya está en manos del equipo y el cliente solo agradece: ni respuesta ni otra marca.
    if (form.status !== "en_armado" && closingOnly) return { ...base, action: "silent", reason: "ORDER_HANDED" };
    const plain = !unanswered.some((m) => m.text !== null && (/[?¿]/.test(m.text) || matterInText(m.text) !== null || insistsInText(m.text)));
    if (order?.consumed === true && plain) {
      const stop = insurerStop();
      if (stop !== null) return stop;
      const next = orderStep();
      if (next !== null) return next;
    }
  }

  // Servicios (14/12): vacunas, inyecciones y toma de presión los contesta el código con la planilla.
  const serviceReply = (service: ServicesAsked, place: Exclude<Place, { kind: "none" }>, extra: Partial<Decision>): Decision | null => {
    const allowed = effectiveAction(mode, "servicios", enabledTopics, draftOnly);
    if (allowed === null || branches === null) return null;
    const answer = serviceAnswer({ ...service, place, branches, allKnown: Object.keys(branchNames).every((id) => knowledge.allBranchIds.includes(id)), address: (id) => knowledge.branchAddress?.(id) ?? null, hoursToday: (id) => knowledge.hoursToday?.(id, now) ?? null, maxChars: MAX_REPLY_CHARS });
    // Lo cargó una persona: el texto armado pasa el mismo control que cualquier texto que sale. La altura de una calle es lo único que se le perdona.
    // Las condiciones no tienen ese perdón: un domicilio escrito ahí no sale.
    if (answer === null || answer.text.length > MAX_REPLY_CHARS || mentionsContact(answer.text, contactNames)) return null;
    const rest = answer.conditions === "" ? answer.text : answer.text.slice(0, answer.text.length - answer.conditions.length);
    if (leakCodes(withoutStreetWord(rest)).length > 0 || leakCodes(answer.conditions).length > 0) return null;
    return {
      ...base, ...handoff, ...extra, action: allowed, reason: "ANSWERED_BY_CODE", topic: "servicios", intent: "consulta", template: "SERVICE", text: withIdentity(answer.text),
      topicEnabled: enabledTopics.includes("servicios"), usedKeys: answer.usedKeys, usedBranchNames: named(branches.filter((b) => answer.usedBranchIds.includes(b.id))),
      branchSet: answer.all ? Object.keys(branchNames).sort().join("|") : null,
    };
  };
  /** Los servicios que eligió el modelo, si los contesta el código. `null`: ninguno, es otro, o falta el dato. `undefined`: no devolvió la lista. */
  const servicesChosen = (ids: unknown): { options: ServiceOption[]; asked: ServicesAsked | null } | undefined => {
    if (!Array.isArray(ids)) return undefined;
    const options = services.filter((o) => ids.includes(o.option.id)).map((o) => o.option);
    const general = options.some((o) => o.id === GENERAL_APPLICATIONS);
    const found = options.length === 0 || options.some((o) => o.kinds.length === 0) ? null : servicesOf(options.flatMap((o) => [...o.kinds]), serviceRows, general);
    return { options, asked: found === null ? null : { services: found, general } };
  };
  const usage: ModelUsage[] = [];
  /** El modelo es código de afuera: si tira o devuelve cualquier cosa, es un error más. */
  const call = async <T>(task: ModelUsage["task"], run: () => Promise<ModelResult<T>>): Promise<{ ok: true; value: T } | { ok: false; failure: ModelFailure }> => {
    let r: ModelResult<T>;
    try { r = await run(); } catch { return { ok: false, failure: "error" }; }
    if (!r || typeof r !== "object" || typeof r.ok !== "boolean") return { ok: false, failure: "error" };
    const u = cleanUsage(r.usage, task);
    if (u) usage.push(u);
    if (r.ok) return { ok: true, value: r.value };
    return { ok: false, failure: Object.hasOwn(FAILURE_REASON, r.failure) ? r.failure : "error" };
  };
  /** Con lo que se clasifica: los mensajes y las listas cerradas. */
  const lists = (list: readonly ModelMessage[]) => ({
    messages: list.map((m) => ({ ...m })), topics: TOPICS, matters: MATTERS,
    services: services.map((o) => ({ id: o.option.id, name: o.name })), places: places.map((o) => ({ id: o.option.id, kind: o.option.kind, name: o.name })),
  });
  /** En el modo redactado, las consultas que entendió el modelo, ya comprobadas contra las listas. */
  let understood: { queries: Query[]; more: boolean } | null = null;
  /** El modo redactado entiende consulta por consulta. Se lee también como una clasificación, así todo lo que sigue corre igual. */
  const understand = async (list: readonly ModelMessage[]): Promise<{ ok: true; value: ClassifyOutput } | { ok: false; failure: ModelFailure }> => {
    const days = dayOptions(now);
    const r = await call("understand", async () => (deps.model.understand ? deps.model.understand({ ...lists(list), kinds: QUERY_KINDS, days }) : { ok: false as const, failure: "error" as const, usage: null }));
    if (!r.ok) return r;
    const queries = readQueries(r.value?.queries, { places: places.map((o) => o.option.id), days: days.map((d) => d.id), services: services.map((o) => o.option.id) });
    if (queries === null || typeof r.value.more !== "boolean") return { ok: false, failure: "invalid_output" };
    understood = { queries, more: r.value.more };
    const about = (kind: Topic) => queries.some((q) => q.kind === kind);
    const first = queries.map((q) => q.kind).find((kind): kind is Topic => (TOPICS as readonly string[]).includes(kind)) ?? (queries.some((q) => q.kind === "costo_envio" || q.kind === "plazo_envio") ? "envios" : null);
    const named = [...new Set(queries.flatMap((q) => q.place ?? []))];
    return {
      ok: true,
      value: {
        topic: about("obras_sociales") ? "obras_sociales" : first, intent: r.value.intent, contraceptive: r.value.contraceptive, clear: queries.length > 0, matter: r.value.matter, services: [...new Set(queries.flatMap((q) => q.services))],
        // Con dos lugares distintos, cada consulta tiene el suyo: el de la conversación se lee del texto.
        ...(named.length > 1 ? {} : { place: named[0] ?? null }),
      },
    };
  };
  const classify = (list: readonly ModelMessage[]) => (redacted ? understand(list) : call("classify", () => deps.model.classify(lists(list))));

  // El cliente contestó qué sucursal le queda cómoda: la sucursal la lee el código. El servicio es el de la
  // consulta de antes de la pregunta: lo vuelve a decir el modelo y, si no puede, lo leen las palabras (16/12).
  // Si además trae un asunto para una persona o una insistencia, eso no se pierde: sigue el camino de siempre.
  if (serviceDialog.pending && sinceLastReply.length > 0 && !moreThanBranch) {
    const beforeAsk = new Set(publicMessages.slice(0, serviceDialog.pendingFrom ?? 0).filter(inThisSegment).map((m) => m.id));
    const query = filtered.messages.filter((m) => beforeAsk.has(m.id)).slice(-MAX_MODEL_MESSAGES);
    const again = query.length > 0 && finalCheckMessages(query).ok ? await classify(query.map((m, i) => ({ n: i + 1, author: AUTHOR[m.author], text: m.text }))) : null;
    const chosen = again?.ok ? servicesChosen(again.value?.services) : undefined;
    if (chosen !== undefined) base.choice = { services: chosen.options.map((o) => o.name), place: null };
    base.modelUsage = usage;
    const service = asksPaperwork(serviceDialog.query) ? null : chosen?.asked ?? servicesAsked(serviceDialog.query, serviceRows);
    let place: Place = service === null || branches === null ? { kind: "none" } : readPlace(answerText, branches, true);
    // Un lugar que la planilla no conoce (una dirección, un barrio sin sucursal, una referencia): la más cercana que tenga el servicio.
    // Si el servicio de mapas no lo ubica, vale la lectura de siempre.
    const geo = geoFor(s.config, deps.geo, "nearness");
    if (geo !== null && service !== null && branches !== null && (place.kind === "elsewhere" || place.kind === "none")) {
      const offers = (b: KnownBranch) => service.services.filter((asked) => asked.rows.some((r) => r.branchId === b.id && r.available)).length;
      const all = branches.filter((b) => offers(b) === service.services.length);
      const offering = (all.length > 0 || !service.general ? all : branches.filter((b) => offers(b) > 0)).map((b) => ({ id: b.id, point: knowledge.branchPoint?.(b.id) ?? null }));
      const places = knownPlaces(knowledge);
      const near = await nearestToMessage(geo, placeAt(publicMessages, publicMessages.length - 1, places), offering, places);
      if (near.ids.length > 0) place = { kind: "nearest", ids: near.ids };
      // Hay más de un lugar igual, o la referencia no se conoce: se le pregunta lo que falta, una vez (17/12).
      const ask = near.ask;
      const allowed = effectiveAction(mode, "servicios", enabledTopics, draftOnly);
      if (ask !== null && allowed !== null && !publicMessages.some((m) => m.author === "agent" && inThisSegment(m) && asksPlace(m.text, ask))) {
        return { ...base, ...handoff, action: allowed, reason: "BRANCH_ASKED", template: "ASK_SERVICE_BRANCH", text: askServicePlaceText(ask), topic: "servicios", intent: "consulta", topicEnabled: enabledTopics.includes("servicios") };
      }
    }
    if (place.kind !== "none") base.answerBranchId = "ids" in place && place.ids.length === 1 ? place.ids[0] : null;
    const reply = service === null || place.kind === "none" ? null : serviceReply(service, place, {});
    return reply ?? derive("BRANCH_NOT_IDENTIFIED", { topic: "servicios", intent: "consulta", topicEnabled: enabledTopics.includes("servicios") });
  }

  // 4. Lo que se manda: los últimos mensajes públicos del tramo. Control final antes de la primera llamada.
  const start = s.segmentStartAt;
  // Al retomar la consulta original, el modelo recibe la conversación como estaba en ese momento:
  // la pregunta por la sucursal y lo que contestó el cliente ya los leyó el código.
  const upTo = resumes && askedAt !== null ? askedAt.getTime() : null;
  // Con la misma hora que la pregunta, lo del cliente es la consulta original, salvo lo que contestó.
  const answerIds = new Set(resumes ? sinceLastReply.map((m) => m.id) : []);
  const inSegment = filtered.messages.filter((m) => (start === null || m.at >= start) && (upTo === null || new Date(m.at).getTime() < upTo || (m.author === "customer" && new Date(m.at).getTime() === upTo && !answerIds.has(m.id)))).slice(-MAX_MODEL_MESSAGES);
  const sent: ModelMessage[] = inSegment.map((m, i) => ({ n: i + 1, author: AUTHOR[m.author], text: m.text }));
  /** Una copia por llamada: lo que un modelo le haga a lo que recibió no llega a la llamada siguiente. */
  const messages = () => sent.map((m) => ({ ...m }));
  // Cada mensaje solo, y los mensajes seguidos del cliente juntos: un dato partido en dos mensajes también frena.
  const check = finalCheckMessages(inSegment);
  if (!check.ok) return { ...base, action: "silent", reason: "FINAL_CHECK", needsHuman: true, leakCodes: check.codes };

  // 5. Clasificar.
  // Si falla, las palabras rescatan solo una consulta de servicios: una oración clara, sin nada para una persona (16/12). Lo demás deriva.
  const oneSentence = unanswered.length === 1 && unanswered[0].text !== null
    && unanswered[0].text.split(/[.?!;,\n¿¡]+/).filter((part) => /\p{L}/u.test(part) && !GREETING_ONLY.test(part)).length === 1
    && !/(?<!\p{L})(?:no|sin|ni|nunca|tampoco)(?!\p{L})/iu.test(unanswered[0].text);
  const classified = await classify(sent);
  const rescued = !redacted && !classified.ok && oneSentence && namedInsurers.length === 0 && !orderInProgress && /[?¿]/.test(turnQuery) && matterInText(turnQuery) === null && !insistsInText(turnQuery)
    && asksIfDone(turnQuery) && !asksSpecificApplication(turnQuery, true) && servicesAsked(turnQuery, serviceRows) !== null;
  if (!classified.ok && !rescued) return derive(FAILURE_REASON[classified.failure], { modelUsage: usage });
  const c: ClassifyOutput = classified.ok ? classified.value : { topic: "servicios", intent: "consulta", clear: true };
  let intent = (INTENTS as readonly string[]).includes(c?.intent) ? (c.intent as Intent) : null;
  // "Quiero saber un precio" no es un pedido (17/12), ni lo es el producto que contesta cuando el agente le preguntó de cuál.
  const priceAnswered = lastAgentText !== null && lastAgentText.includes(PRICE_ASK_TEXT);
  if (redacted && understood !== null && intent === "pedido" && !asksForProduct(unanswered, null) && (priceAnswered || asksPrice(turnText))) {
    const queries = (understood as { queries: Query[] }).queries;
    const product = priceAnswered || queries.some((q) => q.product);
    understood = { ...(understood as { more: boolean }), queries: queries.some((q) => q.kind === "precio") ? queries : [...queries.filter((q) => q.kind !== "otra"), { kind: "precio", place: null, days: [], services: [], product }] };
    intent = "consulta";
  }
  const classifiedTopic = c?.topic === null ? null : (TOPICS as readonly string[]).includes(c?.topic as string) ? (c.topic as Topic) : undefined;
  // El asunto es opcional: sin el campo no hay ninguno. Uno que no es de la lista es una salida inválida.
  const modelMatter = c?.matter === undefined || c?.matter === null ? null : (MATTERS as readonly string[]).includes(c.matter) ? (c.matter as Matter) : undefined;
  if (intent === null || classifiedTopic === undefined || modelMatter === undefined || typeof c.clear !== "boolean") return derive("MODEL_INVALID_OUTPUT", { modelUsage: usage });
  // El servicio y el lugar que eligió, de las listas que se le mandaron. Lo que no es una opción se ignora.
  const chosenServices = servicesChosen(c.services);
  const chosenPlace = c.place === null ? null : places.find((o) => o.option.id === c.place)?.option;
  if (chosenServices !== undefined || c.place !== undefined) {
    base.choice = { services: (chosenServices?.options ?? []).map((o) => o.name), place: chosenPlace ? { kind: chosenPlace.kind, name: chosenPlace.name } : null };
  }
  settlePlace(chosenPlace);
  settleInsurers(planNow || (typeof c.contraceptive === "boolean" ? c.contraceptive : saidBefore));
  // Si insiste, o trae un asunto para una persona, no se le pregunta la sucursal: deriva, y con prioridad si insiste.
  const insisting = intent === "insistencia" || unanswered.some((m) => m.text !== null && insistsInText(m.text));
  const forPerson = insisting || modelMatter !== null || unanswered.some((m) => m.text !== null && matterInText(m.text) !== null);
  const stop = (forPerson ? null : askPickup()) ?? insurerStop(insisting ? { priority: true } : {});
  if (stop !== null) return { ...stop, modelUsage: usage };
  // Resguardo, por palabras: una pregunta por el tope ("¿cuántas cajas me cubren por año?") que el
  // modelo leyó como una consulta por la obra social no recibe el "sí, trabajamos".
  const unansweredSays = (reads: (text: string) => boolean) => unanswered.some((m) => m.text !== null && reads(m.text));
  const capAsked = (classifiedTopic === "obras_sociales" || asked.insurerIds.length > 0) && unansweredSays(asksCap) || unansweredSays(asksCapClearly);
  // Lo que escribió le gana a lo que eligió el modelo (revisión del 13/12, A3): una cancelación
  // o un tope dichos con palabras no quedan tapados por otro asunto ni por un tema.
  // En el modo redactado también vale el que se lee en las palabras, aunque el modelo no lo haya marcado (17/12).
  // Solo en lo que afirma: "¿aceptan transferencia si les mando el comprobante?" es una pregunta por los medios de pago.
  const pieces = redacted ? unanswered.flatMap((m) => (m.text ?? "").split(/(?<=[?!.;,\n])|(?=¿)/)) : [];
  const written = pieces.filter((p) => !QUESTION_WORDS.test(p)).map(matterInText).find((m) => m !== null) ?? null;
  const matter: Matter | null = capAsked ? "tope_obra_social" : modelMatter ?? written;
  // Lo que escribió nombra un asunto para una persona o insiste, lo haya marcado el modelo o no.
  const operatorWords = unansweredSays((t) => matterInText(t) !== null || insistsInText(t));

  // Lo que resuelve una persona (12/12). Va antes que el tema: "ya pagué con tarjeta" no es una consulta por los medios de pago.
  // Un asunto: el agente no lo responde. Pago y magistral llevan un texto fijo, una vez por
  // conversación; los cuatro marcan la conversación para el operador. Nunca se confirma un pago.
  if (matter !== null) {
    const rule = MATTER_RULES[matter];
    // Si además insiste ("Ya pagué, ¿me atienden?"), queda con prioridad.
    const about = { matter, intent, modelUsage: usage, priority: intent === "insistencia" || unansweredSays(insistsInText) };
    // Una vez por conversación, lo haya dicho el agente o un operador con el mismo texto.
    const said = rule.text !== null && publicMessages.some((m) => m.author !== "customer" && m.text !== null && m.text.includes(rule.text as string));
    // El permiso es propio (13/12): el tema "pedidos y pagos".
    const allowed = matterAction(mode, enabledTopics);
    // El comprobante, solo si el cliente dijo con palabras que pagó (revisión del 13/12, A2): la
    // etiqueta del modelo sola, sobre una pregunta de otra cosa, no alcanza para pedirlo.
    const stated = matter !== "pago_realizado" || unansweredSays((t) => matterInText(t) === "pago_realizado");
    if (rule.text === null || said || allowed === null || !stated) return derive(rule.reason, about);
    return { ...base, ...about, action: allowed, reason: rule.reason, needsHuman: true, template: rule.template, text: withIdentity(rule.text) };
  }
  // "¿Y mi pedido?", "¿me atienden?": no es una consulta nueva. Pasa a una persona, con prioridad.
  // También si lo dice con palabras y el modelo no le encontró un tema ("¿hay alguien?", 14/12).
  if (intent === "insistencia" || pieces.some((p) => insistsInText(p) && !/alguien\s+(?:que|para)(?!\p{L})/iu.test(p)) || (classifiedTopic === null && intent !== "pedido" && unansweredSays(insistsInText))) return derive("CUSTOMER_INSISTS", { intent, modelUsage: usage, priority: true });
  // "Quiero hacer un pedido": es un pedido aunque no tenga un tema del conocimiento. Lo toma una persona.
  if (intent === "pedido") {
    const about = { intent, modelUsage: usage, topic: classifiedTopic, topicEnabled: classifiedTopic === null ? null : enabledTopics.includes(classifiedTopic) };
    // Con la ficha (rama 3), el agente lo toma: pregunta lo primero que falta. Sin ficha, o si no puede seguir, pasa a una persona.
    if (form !== null && isActive(form) && form.status === "en_armado") {
      form.started = true;
      const next = orderStep(about);
      if (next !== null) return next;
    }
    return derive("ORDER_REQUESTED", about);
  }
  // Un saludo que el código no reconoció como tal ("Holis, ¿todo bien?"): el mismo texto fijo, una vez.
  // Un "gracias" no es un saludo, lo clasifique como lo clasifique el modelo: no se le contesta "¡Hola!".
  if (intent === "saludo" && classifiedTopic === null && !orderInProgress && unanswered.every(inThisSegment) && !unanswered.some((m) => m.text !== null && isClosingOnly(m.text)) && !operatorWords) {
    const allowed = greeted ? null : identityAction(mode, enabledTopics);
    if (allowed !== null) return { ...base, intent, modelUsage: usage, action: allowed, reason: "GREETING", template: "GREETING", text: GREETING_TEXT };
    return derive("NO_CLEAR_TOPIC", { intent, modelUsage: usage });
  }
  // "¿Qué descuento tengo con el programa…?" puede salir clasificado como promociones. Si lo que
  // está sin contestar nombra un programa de laboratorio, es del tema obras sociales: la respuesta
  // es el texto del programa, que arma el código, y no una oferta que no tiene nada que ver.
  const namesProgram = asked.insurerIds.some((id) => knowledge.insurers.find((i) => i.id === id)?.kind === "programa");
  // "¿Qué sucursales abren el 25?" (17/12) es de horarios, aunque la haya leído como una consulta por las sucursales.
  const whichOpen = !answered && unansweredSays(asksWhichOpen);
  const topic: Topic | null = classifiedTopic === "promociones" && namesProgram ? "obras_sociales" : classifiedTopic === "sucursales" && whichOpen ? "horarios" : classifiedTopic;
  // Solo si lo que está sin contestar es esa pregunta y nada más. Con otra frase al lado ("No
  // tengo el programa. ¿Qué promos hay?") no se sabe cuál de las dos cosas pide: ni el texto del
  // programa ni una oferta. Deriva.
  // Una coma también separa ("No tengo el programa, ¿qué promos hay?"); un saludo adelante no es otra frase; y un "no" o un "sin" cambian el sentido.
  if (classifiedTopic === "promociones" && namesProgram && !oneSentence) {
    return derive("TOPIC_NOT_DRAFTED", { topic, intent, modelUsage: usage, topicEnabled: topic === null ? null : enabledTopics.includes(topic) });
  }
  const known = { topic, intent, modelUsage: usage, topicEnabled: topic === null ? null : enabledTopics.includes(topic) };
  // Servicios (14/12): pregunta si le aplican un medicamento o producto puntual ("¿me aplican X?",
  // "lo compré en otro lado, ¿me lo aplican?"). No lo contesta el agente: un texto fijo, una vez, y pasa a una persona.
  if ((topic === "servicios" || topic === null) && matter === null && asksSpecificApplication(turnQuery, topic === "servicios" && c.clear)) {
    const said = publicMessages.some((m) => m.author === "agent" && m.text !== null && m.text.includes(SERVICE_PRODUCT_START));
    // Con el chat cerrado no promete «en breve»: dice cuándo se retoma (precisión de Dirección).
    const text = effectiveAction(mode, "servicios", enabledTopics, draftOnly) === "reply" && !said ? withIdentity(closedWaitText(SERVICE_PRODUCT_TEXT, knowledgeOrNull?.callCenter?.(new Date(s.now)) ?? null)) : null;
    return derive("SERVICE_PRODUCT_ASKED", { ...known, topic: "servicios", topicEnabled: enabledTopics.includes("servicios"), template: text === null ? null : "SERVICE_PRODUCT", text });
  }
  if (redacted) {
    const read = understood as { queries: Query[]; more: boolean } | null;
    if (read === null || read.queries.length === 0) return derive("NO_CLEAR_TOPIC", known);
    if (intent !== "consulta") return derive("INTENT_NOT_HANDLED", known);
    // Un programa de descuento es de obras sociales, aunque lo haya leído como una promoción.
    const queries = read.queries.map((q) => (q.kind === "promociones" && namesProgram ? { ...q, kind: "obras_sociales" as const } : q));
    if (queries.some((q) => q.kind === "servicios") && asksSpecificApplication(turnQuery, true)) return derive("SERVICE_PRODUCT_ASKED", { ...known, topic: "servicios", topicEnabled: enabledTopics.includes("servicios") });
    const needsBranch = queries.some((q) => (TOPICS_THAT_ASK_BRANCH as readonly string[]).includes(q.kind));
    if (needsBranch && !answered && Object.entries(branchNames).some(([id, name]) => !knowledge.allBranchIds.includes(id) && mentionsBranch(turnQuery, String(name)))) return derive("NO_ENTRY", known);
    const distinct = new Set(queries.flatMap((q) => q.place ?? []));
    // Nombra dos lugares: los que el cliente escribió con todas las letras tienen que estar entre los que entendió el modelo.
    const apart = !answered && distinct.size > 1;
    if (apart) {
      const literal = matchBranch(withoutDiscarded(turnQuery, branches ?? []), branches ?? [], true);
      const covered = new Set(queries.flatMap((q) => places.find((o) => o.option.id === q.place)?.option.branchIds ?? []));
      if (literal.kind !== "none" && !(literal.kind === "one" ? [literal.id] : literal.ids).every((id) => covered.has(id))) return derive("DRAFT_REJECTED", { ...known, verification: { failedRule: "PLACE_CONFLICT", secondReading: "not_run" } });
    }
    const decision = await redactedReply({
      base, known, needsHuman: orderInProgress, now, knowledge, branches: branches ?? [], branchNames, filterConfig, queries, more: read.more, text: turnQuery, whichOpen,
      otherDay: unanswered.some((m) => arDay(m.at) !== arDay(now)),
      placeOf: (q) => (apart && q.place !== null ? places.find((o) => o.option.id === q.place)?.option.branchIds ?? []
        : apart ? [] : here !== null ? [here] : zone.length > 0 ? zone : branches?.length === 1 ? [branches[0].id] : []),
      services: services.map((o) => o.option),
      // Sin nombrar ninguna ahora ("¿y en la otra?"), la única que nombró en la conversación.
      plan: planInTalk(s, knowledge, form) ?? askedInsurers.filter(isContraceptivePlan).map((id) => knowledge.insurerDisplayName(id))[0] ?? null,
      fareByCode: fareGeo !== null,
      faresOn: faresByCode(s, knowledge),
      insurers: askedInsurers.length > 0 ? askedInsurers : namedInsurers.length === 1 ? namedInsurers : [],
      insurerAt: (id, ids) => insurerAt(id, ids.length === 1 ? ids[0] : null, ids.length > 1 ? ids : []),
      benefits: benefitFacts,
      askZone: (text) => {
        const allowed = effectiveAction(mode, "obras_sociales", enabledTopics, draftOnly);
        return zoneAskedBefore || allowed === null ? null : { ...base, ...known, ...handoff, topic: "obras_sociales", topicEnabled: enabledTopics.includes("obras_sociales"), action: allowed, reason: "BRANCH_ASKED", template: "INSURER_ASK_ZONE", text: withIdentity(text) };
      },
      // Con un pedido en marcha la próxima pregunta es la del pedido.
      priceAsked: orderInProgress || publicMessages.some((m) => m.author === "agent" && inThisSegment(m) && m.text !== null && m.text.includes(PRICE_ASK_TEXT)),
      compose: (input) => call("compose", async () => (deps.model.compose ? deps.model.compose({ ...input, messages: messages() }) : { ok: false as const, failure: "error" as const, usage: null })),
      verify: (text, entries) => call("verify", () => deps.model.verify({ text, entries })),
      failureReason: FAILURE_REASON,
      askBranch: (about, among) => { if (here === null && among.length > 1) zone = [...among]; return askBranch(about, { ...known, ...handoff }); },
      askServiceBranch: () => {
        const allowed = effectiveAction(mode, "servicios", enabledTopics, draftOnly);
        return serviceDialog.asked || dialog.asked || allowed === null ? null
          : { ...base, ...known, ...handoff, topic: "servicios", topicEnabled: enabledTopics.includes("servicios"), action: allowed, reason: "BRANCH_ASKED", template: "ASK_SERVICE_BRANCH", text: SERVICE_ASK_TEXT };
      },
      allowed: (topics) => {
        if (mode === "off") return null;
        if (topics.length === 0) return identityAction(mode, enabledTopics);
        const each = topics.map((t) => effectiveAction(mode, t, enabledTopics, draftOnly));
        // Con el agente prendido, `null` es un tema que no está habilitado con conversaciones reales: pasa a una persona.
        return each.includes(null) ? "derive" : each.every((a) => a === "reply") ? "reply" : "suggest";
      },
      derive, withIdentity, mentionsContact: (text) => mentionsContact(text, contactNames),
    });
    // La pregunta que vino con un adjunto, de un tema que no está habilitado: deriva por el adjunto.
    return attachmentAside && decision.action !== "reply" && decision.action !== "silent" ? { ...decision, ...derive("ATTACHMENT", { ...known, gate: 13 }) } : decision;
  }
  if (!c.clear || topic === null) return derive("NO_CLEAR_TOPIC", known);
  if (intent !== "consulta") return derive("INTENT_NOT_HANDLED", known);

  const action = effectiveAction(mode, topic, enabledTopics, draftOnly);
  if (action === null) return mode === "off" ? { ...base, ...known, action: "silent", reason: "MODE_OFF", gate: 1 } : derive("TOPIC_NOT_DRAFTED", known);
  // La pregunta que vino con un adjunto, de un tema que no está habilitado: deriva por el adjunto, sin redactar nada.
  if (attachmentAside && action !== "reply") return derive("ATTACHMENT", { ...known, gate: 13 });

  // Nombra una sucursal que existe y de la que la planilla no tiene nada: no se contesta con otra.
  const unknownBranch = !answered && Object.entries(branchNames).some(([id, name]) => !knowledge.allBranchIds.includes(id) && mentionsBranch(turnQuery, String(name)));
  if (unknownBranch && (topic === "servicios" || topic === "obras_sociales" || TOPICS_THAT_ASK_BRANCH.includes(topic))) return derive("NO_ENTRY", known);

  // Servicios (14/12): si pregunta por vacunas, inyecciones o toma de presión, responde el código.
  // Con la sucursal sabida, o nombrada en la consulta, va la respuesta; si no, pregunta una vez
  // qué sucursal le queda cómoda. Otro servicio, o una consulta que no dice cuál, sigue como siempre.
  if (topic === "servicios") {
    const service = chosenServices === undefined ? servicesAsked(turnQuery, serviceRows) : asksPaperwork(turnQuery) ? null : chosenServices.asked;
    if (service !== null && branches !== null) {
      // Trae además un asunto para una persona o una insistencia, o pregunta por otro día: el "sí" con el horario de hoy no lo contesta.
      const days = askedDays(turnQuery);
      if (operatorWords || days === null || days.some((d) => !(d.kind === "offset" && d.days === 0))) return derive("TOPIC_NOT_DRAFTED", known);
      // La sucursal que nombra el cliente le gana a la de la conversación. Si no nombra ninguna, vale esa, o el lugar
      // que ya eligió para otro servicio en este tramo (15/12). Con una zona van todas las de ahí.
      const place: Place = !answered && spoken.kind === "branches" ? { kind: "branches", ids: spoken.ids, by: spoken.by } : here !== null ? { kind: "branches", ids: [here], by: "name" }
        : branches.length === 1 ? { kind: "branches", ids: [branches[0].id], by: "name" }
        : spoken.kind === "none" && serviceDialog.chosen !== "" ? readPlace(serviceDialog.chosen, branches, true) : { kind: "none" };
      if (place.kind !== "none") return serviceReply(service, place, known) ?? derive("NO_ENTRY", known);
      // La pregunta va una vez por conversación, y no después de la otra pregunta por la sucursal.
      if (serviceDialog.asked || dialog.asked) return derive("NO_BRANCH", known);
      return { ...base, ...known, ...handoff, action, reason: "BRANCH_ASKED", template: "ASK_SERVICE_BRANCH", text: SERVICE_ASK_TEXT };
    }
  }

  // Obras sociales: responde el código, y solo si lo que está sin contestar es UN mensaje del
  // cliente que nombra UNA obra social de la lista. Una nombrada antes no respalda la de ahora.
  // La que se confirma es la misma cuyo estado y sucursal comprobó la compuerta 15, antes de clasificar.
  if (topic === "obras_sociales") {
    if (unanswered.length !== 1 || askedInsurers.length !== 1) return derive("TOPIC_NOT_DRAFTED", known);
    const outcome = outcomes.get(askedInsurers[0]);
    if (!outcome) return derive("TOPIC_NOT_DRAFTED", known);
    // Depende de a qué zona va el envío: se le pregunta, una vez.
    if (outcome.template === "INSURER_ASK_ZONE") {
      return zoneAskedBefore ? derive("INSURER_NO_DATA", { ...known, gate: 15 }) : { ...base, ...known, ...handoff, action, reason: "BRANCH_ASKED", template: outcome.template, text: withIdentity(outcome.text) };
    }
    const reason = outcome.template === "INSURER_OTHER_BRANCHES" ? "INSURER_OTHER_BRANCHES" : outcome.template === "PROGRAM_ACCEPTED" ? "PROGRAM_ACCEPTED" : "INSURER_ACCEPTED";
    // Con qué nombres se armó el texto: si una sucursal cambia de nombre, la revalidación lo ve.
    // Solo los que figuran en el texto, que ya pasaron el control de nombres.
    const usedBranchNames = Object.fromEntries(outcome.named.map((id) => [id, branchNames[id]]));
    // "Todas": con qué lista de sucursales se dijo. Si aparece una nueva, deja de valer.
    const branchSet = outcome.all ? Object.keys(branchNames).sort().join("|") : null;
    return { ...base, ...known, ...handoff, action, reason, template: outcome.template, text: withIdentity(outcome.text), usedBranchNames, branchSet };
  }

  // El horario de este chat (rama 2): lo arma el código con la hoja "Atención del Call Center". Si
  // pregunta por un día, ese día; si no nombra ninguno o pregunta por la semana, la semana entera.
  // Sin la hoja, o sin la fila de ese día, no se sabe: pasa a una persona.
  if (topic === "atencion_por_chat") {
    const callCenter = knowledge.callCenter?.(now) ?? null;
    if (callCenter === null) return derive("TOPIC_NOT_DRAFTED", known);
    const asked = askedDays(unanswered.map((m) => m.text ?? "").join("\n"));
    let text: string | null;
    if (asked === null || asked.length === 0) text = chatWeekText(callCenter.week);
    else {
      const days = resolveDays(asked, callCenter.days);
      const texts = days === null || days.length > MAX_CODE_ENTRIES ? null : days.map(chatDayText);
      text = texts === null || texts.some((t) => t === null) ? null : texts.join(" ");
    }
    if (text === null || text.length > MAX_REPLY_CHARS || leakCodes(text).length > 0) return derive("NO_ENTRY", known);
    return { ...base, ...known, ...handoff, action, reason: "ANSWERED_BY_CODE", template: "CHAT_HOURS", text: withIdentity(text), usedKeys: ["atencionCallCenter"] };
  }

  // La dirección de una sucursal (revisión del 13/12, B1): la arma el código con la dirección cargada.
  // Solo eso: un listado de sucursales u otra pregunta sobre el local pasa a una persona, como antes.
  if (topic === "sucursales") {
    // Solo la de la sucursal de la conversación: si nombra otra, o pide las de todas, no se contesta con esta.
    const otherBranch = Object.entries(branchNames).some(([id, name]) => id !== here && unansweredSays((t) => mentionsBranch(withoutDiscarded(t, branches ?? []), String(name))));
    const askedSeveral = matchBranch(turnQuery, branches ?? [], true).kind === "several";
    if (!unansweredSays(asksAddress) || (zone.length === 0 ? otherBranch : askedSeveral) || unansweredSays(asksSeveralBranches)) return derive("TOPIC_NOT_DRAFTED", known);
    if (here === null) return askBranch(topic, { ...known, ...handoff }) ?? derive("NO_BRANCH", known);
    const name = Object.hasOwn(branchNames, here) && isPlainName(String(branchNames[here])) ? String(branchNames[here]) : null;
    const address = knowledge.branchAddress?.(here) ?? null;
    if (name === null || address === null) return derive("NO_ENTRY", known);
    const text = branchAddressText(name, address.address, address.locality);
    // Una dirección lleva un número: lo único que se le perdona al control es la altura después de "calle" o "piso". Todo lo demás pasa el control entero.
    if (text.length > MAX_REPLY_CHARS || leakCodes(withoutStreetWord(text)).length > 0 || mentionsContact(text, contactNames)) return derive("NO_ENTRY", known);
    return { ...base, ...known, ...handoff, action, reason: "ANSWERED_BY_CODE", template: "BRANCH_ADDRESS", text: withIdentity(text), usedKeys: [`sucursales/${here}`], usedBranchNames: { [here]: name } };
  }

  // 6. El conocimiento de ese tema, para esa sucursal y esa fecha.
  // "Hoy" es el día en que escribió el cliente: si ya es otro día, no se sabe a cuál se refiere.
  if (topic === "horarios" && unanswered.some((m) => arDay(m.at) !== arDay(now))) return derive("DAY_CHANGED", known);
  // Las que abren ese día (17/12): no se pregunta cuál. Se listan, o pasa a una persona si de alguna no hay dato.
  if (topic === "horarios" && whichOpen) {
    if (branches === null) return derive("NO_ENTRY", known);
    const days = unansweredSays(asksOtherWeek) ? null : resolveDays(askedDays(turnQuery) ?? [], knowledge.daysAhead?.(now) ?? []);
    const open = (days ?? []).map((day) => openBranchesOn(day, { knowledge, branches, branchNames, now }));
    const text = open.map((o) => o?.text ?? "").join(" ");
    if (open.length === 0 || open.length > MAX_CODE_ENTRIES || open.some((o) => o === null) || text.length > MAX_REPLY_CHARS || leakCodes(text).length > 0 || mentionsContact(text, contactNames)) return derive("NO_ENTRY", known);
    const ids = new Set(open.flatMap((o) => o?.branchIds ?? []));
    return {
      ...base, ...known, ...handoff, action, reason: "ANSWERED_BY_CODE", template: "OPEN_BRANCHES", text: withIdentity(text), usedKeys: [...new Set(open.flatMap((o) => o?.keys ?? []))],
      usedBranchNames: named(branches.filter((b) => ids.has(b.id))), branchSet: Object.keys(branchNames).sort().join("|"),
    };
  }
  // "Valen en todas" se puede decir solo si de todas las sucursales hay dato en la planilla: si falta una, se pregunta cuál.
  const overAll = topic === "promociones" && here === null;
  if (overAll && !Object.keys(branchNames).every((id) => knowledge.allBranchIds.includes(id))) return askBranch(topic, { ...known, ...handoff }) ?? derive("NO_BRANCH", known);
  const selected = knowledge.select(topic, here, now);
  if (!selected.ok) {
    // Depende de la sucursal y no se sabe cuál es: se pregunta, una vez.
    const ask = selected.reason === "NO_BRANCH" ? askBranch(topic, { ...known, ...handoff }) : null;
    return ask ?? derive(selected.reason, known);
  }
  if (selected.entries.length === 0) return derive("NO_ENTRY", known);
  // El horario siempre nombra la sucursal (12/12): al modelo le llega el nombre con cada día. Sin un nombre que se pueda escribir, no hay respuesta.
  const hoursBranchName = here !== null && Object.hasOwn(branchNames, here) && isPlainName(String(branchNames[here])) ? branchNames[here] : null;
  if (selected.entries.some((e) => e.hours) && hoursBranchName === null) return derive("NO_BRANCH", known);
  const hoursOf = new Map<string, HoursDay>();
  // Al modelo no le llega la clave de la entrada, que la escribe quien carga: le llega un número de orden.
  const entries: ModelEntry[] = [];
  const realKey = new Map<string, string>();
  const noData = new Set<string>();
  /** Los días del horario que trae el conocimiento, con la clave que ve el modelo. */
  const knownDays: Array<KnownDay & { alias: string }> = [];
  const approved = new Map<string, string>();
  /** Las entradas que se pueden usar, con lo que se cargó de cada una. */
  const usable: Array<{ fields: Readonly<Record<string, string | null>>; related?: readonly string[]; key: string; sent: Record<string, SafeText> }> = [];
  for (const raw of selected.entries) {
    // La clave queda en la decisión: si quien cargó le puso algo con forma de dato, la entrada no se usa.
    // Se mira solo lo que escribió una persona: una huella o un id de sucursal traen cifras seguidas sin ser un dato.
    // En lo que escribió una persona no se perdona ninguna forma de dato ("afiliado-42").
    if (raw.typedKey !== undefined ? leakCodes(raw.typedKey).length > 0 : leakCodes(raw.key).some((code) => code !== "LABELED_NUMBER")) continue;
    const fields: Record<string, SafeText> = {};
    let dropped = false;
    for (const [name, value] of Object.entries(raw.fields)) {
      if (value === null) continue;
      const r = filterKnowledgeText(value, filterConfig);
      // Un campo `optional` (las condiciones de una promoción) nunca va al modelo: se mira y nada
      // más. Puede nombrar una obra social; con cualquier otro dato, la entrada no se ofrece.
      if (raw.optional.includes(name)) {
        delete fields[name];
        if (!r.ok && !r.kinds.every((kind) => kind === "OBRA_SOCIAL")) { dropped = true; break; }
        continue;
      }
      if (r.ok) { fields[name] = r.text; continue; }
      return derive("KNOWLEDGE_ENTRY_REJECTED", known);
    }
    if (dropped) continue;
    // El texto aprobado se lee ahora, antes de llamar al modelo, y se le aplica lo que a todo texto que sale.
    if (raw.hours) {
      const r = filterKnowledgeText(branchLabel(hoursBranchName as string), filterConfig);
      if (!r.ok) return derive("KNOWLEDGE_ENTRY_REJECTED", known);
      fields.sucursal = r.text;
    }
    if (selected.writtenByCode) {
      const text = knowledge.approvedText(raw.key, now);
      if (text === null || leakCodes(text).length > 0 || mentionsContact(text, contactNames) || INSURER_DENIAL.test(text)) continue;
      approved.set(raw.key, text);
    }
    const alias = `e${entries.length + 1}`;
    if (raw.hours) hoursOf.set(alias, raw.hours);
    realKey.set(alias, raw.key);
    if (raw.noData) noData.add(alias);
    if (raw.day) knownDays.push({ alias, ...raw.day });
    entries.push({ key: alias, fields });
    usable.push({ fields: raw.fields, related: raw.related, key: raw.key, sent: fields });
  }
  if (entries.length === 0) return derive("KNOWLEDGE_ENTRY_REJECTED", known);
  // Promociones (revisión del 13/12, M7): si el cliente nombra un producto, al modelo le van solo las de ese
  // producto, para no pasar el tamaño de la llamada. Se elige entre las que se pueden usar: si la del
  // producto nombrado no se puede ofrecer, van las demás, como antes.
  if (topic === "promociones") {
    const named = relevantPromotions(usable, unanswered.map((m) => m.text ?? "").join("\n"));
    if (named.length < usable.length) {
      entries.length = 0;
      realKey.clear();
      named.forEach((u, i) => { realKey.set(`e${i + 1}`, u.key); entries.push({ key: `e${i + 1}`, fields: u.sent }); });
    }
  }
  const entriesCheck = finalCheck(entries.flatMap((e) => Object.values(e.fields)));
  if (!entriesCheck.ok) return { ...base, ...known, action: "silent", reason: "FINAL_CHECK", needsHuman: true, leakCodes: entriesCheck.codes };
  const sentKeys = entries.map((e) => e.key);
  // Horarios (13/12): el día por el que pregunta el cliente lo resuelve el código con lo que
  // escribió ("hoy", "mañana", un día, "el feriado", una fecha), y no depende del que cite el
  // modelo. Un día que no está entre los próximos, o del que no hay dato, no se cambia por otro:
  // deriva. Si no son días sueltos ("de lunes a viernes"), o son demasiados, el código no elige.
  const hoursNames = here === null || hoursBranchName === null ? {} : { usedBranchNames: { [here]: hoursBranchName } };
  /** El horario lo escribe siempre el código, con lo cargado (16/12): no hay nada que redactar. */
  const hoursReply = (text: string | null, aliases: readonly string[]): Decision => (text === null || text.length > MAX_REPLY_CHARS || leakCodes(text).length > 0 || mentionsContact(text, contactNames)
    ? derive("NO_ENTRY", known)
    : { ...base, ...known, ...handoff, ...hoursNames, action, reason: "ANSWERED_BY_CODE", template: "HOURS", text: withIdentity(text), usedKeys: aliases.map((alias) => realKey.get(alias) as string) });
  /**
   * El horario de esos días, en orden. De un día que no abre (16/12), también las de la misma zona
   * (CABA o Provincia) que sí, con su horario. Una sin dato, o que hoy ya cerró, no se nombra.
   */
  const daysReply = (aliases: readonly string[]): Decision => {
    const days = aliases.map((alias) => hoursOf.get(alias));
    if (days.some((d) => d === undefined)) return derive("NO_ENTRY", known);
    const own = (days as HoursDay[]).map((d) => hoursText(d, hoursBranchName as string));
    const plain = hoursReply(joinHoursTexts(own), aliases);
    const near = here === null || branches === null ? null : othersInZone(here, branches);
    if (near === null || plain.action === "derive") return plain;
    const time = new Date(now.getTime() - 3 * 3_600_000).toISOString().slice(11, 16);
    const keys: string[] = [], ids: string[] = [];
    const texts = (days as HoursDay[]).map((d, i) => {
      const date = knownDays.find((k) => k.alias === aliases[i])?.date;
      if (d.ranges.length > 0 || date === undefined) return own[i];
      const open = near.others.flatMap(({ id, name }) => {
        const found = knowledge.rangesOn?.(id, date) ?? null;
        // La que el cliente nombró para descartarla no se le ofrece.
        const its = String(branchNames[id]);
        if (mentionsBranch(turnQuery, its) && !mentionsBranch(withoutDiscarded(turnQuery, branches as KnownBranch[]), its)) return [];
        if (found === null || found.ranges.length === 0 || (d.when === "today" && found.ranges.every((r) => r.to <= time))) return [];
        keys.push(found.key); ids.push(id);
        return [{ name, ranges: found.ranges }];
      });
      const more = openElsewhereText(near.zone, open);
      return more === null ? own[i] : `${own[i]} ${more}`;
    });
    if (ids.length === 0) return plain;
    const full = hoursReply(joinHoursTexts(texts), aliases);
    // Si con las otras no entra, o algo de esos nombres no puede salir, va lo que se preguntó.
    if (full.action === "derive") return plain;
    return { ...full, usedKeys: [...new Set([...full.usedKeys, ...keys])], usedBranchNames: { ...full.usedBranchNames, ...named((branches as KnownBranch[]).filter((b) => ids.includes(b.id))) } };
  };
  if (knownDays.length > 0) {
    // Si al contestar la sucursal corrigió el día ("…, mejor para mañana"), vale el corregido y no el de la consulta original.
    const corrected = answered && !resumes ? askedDays(answerText) : null;
    // Solo si nombró un día: "…, paso a retirar" no corrige nada.
    const correction = corrected !== null && corrected.length > 0 ? corrected : null;
    // La semana que viene, o una con fechas: de esa no hay dato.
    if (correction === null && unanswered.some((m) => m.text !== null && asksOtherWeek(m.text))) return derive("NO_ENTRY", known);
    const askedFor = correction ?? askedDays(unanswered.map((m) => m.text ?? "").join("\n"));
    if (askedFor !== null) {
      // Los siete días que ve el modelo, y detrás los que siguen (17/12): "el 25 de diciembre" a más de una semana.
      const further = (knowledge.daysAhead?.(now) ?? []).filter((d) => d.offset >= HOURS_DAYS_SENT).map((d) => ({ ...d, alias: `d${d.offset}` }));
      const days = resolveDays(askedFor, [...knownDays, ...further]);
      if (days === null || days.some((d) => noData.has(d.alias))) return derive("NO_ENTRY", known);
      for (const d of days) {
        if (d.offset >= HOURS_DAYS_SENT) {
          const found = knowledge.rangesOn?.(here as string, d.date) ?? null;
          if (found === null) return derive("NO_ENTRY", known);
          hoursOf.set(d.alias, { when: "next", dayName: d.dayName, holiday: d.holiday, ranges: found.ranges, date: dateSaid(d.date) });
          realKey.set(d.alias, found.key);
          knownDays.push(d);
        } else if (d.holiday && askedFor.some((a) => a.kind === "holiday")) hoursOf.set(d.alias, { ...(hoursOf.get(d.alias) as HoursDay), date: dateSaid(d.date) });
      }
      // Más días de los que entran en una respuesta: no se contesta con algunos. Pasa a una persona.
      if (days.length > MAX_CODE_ENTRIES) return derive("TOPIC_NOT_DRAFTED", known);
      return daysReply(days.map((d) => d.alias));
    }
    // "De lunes a viernes", "todos los días": la semana entera. Con un feriado o un día sin dato, la redacta el modelo con lo que hay.
    const week = unanswered.some((m) => m.text !== null && asksWeek(m.text)) ? hoursWeekText([...hoursOf.values()], hoursBranchName as string) : null;
    if (week !== null) return hoursReply(week, [...hoursOf.keys()]);
  }

  // 7. Redactar, y las reglas sobre el texto.
  const drafted = await call("draft", () => deps.model.draft({ messages: messages(), topic, entries: entries.map((e) => ({ ...e, fields: { ...e.fields } })) }));
  if (!drafted.ok) return derive(FAILURE_REASON[drafted.failure], known);
  const rejected = (failedRule: PostRule, extra: Partial<Decision> = {}) => derive("DRAFT_REJECTED", { ...known, verification: { failedRule, secondReading: "not_run" }, ...extra });
  // Se copia lo que devolvió el modelo: si después lo cambia, la decisión no cambia con él.
  const value = drafted.value as { text?: unknown; citations?: unknown } | null;
  if (!value || typeof value !== "object" || typeof value.text !== "string" || !Array.isArray(value.citations) || value.citations.some((k) => typeof k !== "string")) {
    return derive("MODEL_INVALID_OUTPUT", known);
  }
  // Una respuesta informativa no cierra con una pregunta que empuja (12/12): si la trae, se saca antes de revisar el texto.
  const draft = { text: selected.writtenByCode ? value.text : dropClosingQuestion(value.text), citations: [...new Set(value.citations as string[])] };
  // El modelo citó un día del que no hay dato: la consulta es sobre ese día.
  if (draft.citations.some((key) => noData.has(key))) return derive("NO_ENTRY", known);

  // Una promoción la escribe el código: del modelo solo se toma qué entradas eligió.
  if (selected.writtenByCode) {
    const chosen = draft.citations;
    if (chosen.length === 0) return rejected("NO_CITATION");
    if (chosen.some((key) => !sentKeys.includes(key))) return rejected("UNKNOWN_CITATION");
    if (chosen.length > MAX_CODE_ENTRIES) return rejected("TOO_LONG");
    const keys = chosen.map((key) => realKey.get(key) as string);
    // El texto aprobado va entero o no va.
    const text = knowledge.joinApproved(keys.map((key) => approved.get(key) as string));
    if (text.length > MAX_REPLY_CHARS) return rejected("TOO_LONG");
    return { ...base, ...known, ...handoff, action, reason: "ANSWERED_BY_CODE", text: withIdentity(text), usedKeys: keys, branchSet: overAll ? Object.keys(branchNames).sort().join("|") : null };
  }

  const rule = checkDraft(draft, sentKeys);
  // Algo con forma de dato en lo que iría a la segunda lectura: es el control final. Callar y marcar.
  const leaked = (codes: LeakCode[]): Decision => ({
    ...base, ...known, action: "silent", reason: "FINAL_CHECK", needsHuman: true, leakCodes: codes, verification: { failedRule: "PERSONAL_DATA_SHAPE", secondReading: "not_run" },
  });
  if (rule === "PERSONAL_DATA_SHAPE") return leaked(leakCodes(draft.text));
  if (rule !== null) return rejected(rule);
  if (mentionsContact(draft.text, contactNames)) return rejected("PERSONAL_DATA_SHAPE");
  // Un horario que no nombra la sucursal no sale (12/12). Lo que redactó el modelo pasó las reglas
  // y dice, con sus citas, de qué días habla la consulta: el código escribe la oración con el
  // horario cargado de esos días y el nombre de la sucursal. Ese texto no pasa por la segunda
  // lectura: no lo redactó el modelo, sale del horario cargado.
  if (hoursOf.size > 0 && !namesOnlyBranch(draft.text, hoursBranchName as string, Object.values(branchNames))) {
    if (draft.citations.some((key) => !hoursOf.has(key))) return rejected("UNKNOWN_CITATION");
    if (draft.citations.length > MAX_CODE_ENTRIES) return rejected("TOO_LONG");
    // Los días van en orden (hoy, mañana…), los haya citado como los haya citado.
    const days = sentKeys.filter((key) => draft.citations.includes(key));
    return daysReply(days);
  }
  // El texto vuelve a entrar al modelo para la segunda lectura: pasa por el filtro y por el control final, como todo lo que sale.
  const safeDraft = filterKnowledgeText(draft.text, filterConfig);
  if (!safeDraft.ok) return rejected("PERSONAL_DATA_SHAPE");
  const cited = entries.filter((e) => draft.citations.includes(e.key));
  const verifyCheck = finalCheck([safeDraft.text, ...cited.flatMap((e) => Object.values(e.fields))]);
  if (!verifyCheck.ok) return leaked(verifyCheck.codes);

  // 8. Segunda lectura: solo el texto y las entradas citadas.
  const verified = await call("verify", () => deps.model.verify({ text: safeDraft.text, entries: cited.map((e) => ({ ...e, fields: { ...e.fields } })) }));
  if (!verified.ok) return derive(FAILURE_REASON[verified.failure], { ...known, verification: { failedRule: null, secondReading: "failed" } });
  if (verified.value?.supported !== true) return derive("NOT_SUPPORTED", { ...known, verification: { failedRule: null, secondReading: "unsupported" } });

  // El control final se repite sobre el texto que sale, aunque la segunda lectura lo haya aprobado (revisión del 13/12, A1).
  const outgoing = leakCodes(withIdentity(draft.text));
  if (outgoing.length > 0) return leaked(outgoing);

  // 9. Lo que el modo deja hacer. El texto es el que se verificó; adelante, si el cliente lo
  // preguntó, va la frase fija que dice qué es. Esa frase no la redacta el modelo ni cuenta para su largo.
  // Servicios (15/12): si la respuesta general se apoya en vacunas, inyecciones o toma de presión, las
  // condiciones de la hoja van al final, por código. Al modelo no le llegaron.
  let generalText = draft.text;
  if (topic === "servicios") {
    const citedKeys = new Set(cited.map((e) => realKey.get(e.key) as string));
    const conditions = serviceConditions(serviceRows.filter((r) => citedKeys.has(r.key)));
    if (conditions !== "") {
      if (leakCodes(conditions).length > 0 || mentionsContact(conditions, contactNames)) return rejected("PERSONAL_DATA_SHAPE");
      generalText = `${draft.text.trimEnd()} ${conditions}`;
      if (generalText.length > MAX_REPLY_CHARS) return rejected("TOO_LONG");
    }
  }
  return {
    ...base, ...known, ...handoff, ...hoursNames, action, reason: "ANSWERED", text: withIdentity(generalText), usedKeys: cited.map((e) => realKey.get(e.key) as string),
    verification: { failedRule: null, secondReading: "supported" },
  };
}

function lastIndex<T>(items: readonly T[], test: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) if (test(items[i])) return i;
  return -1;
}
