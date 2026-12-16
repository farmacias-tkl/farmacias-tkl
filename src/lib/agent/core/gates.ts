/**
 * Compuertas en código del agente: lo que se decide ANTES de cualquier llamada al modelo.
 *
 * Corren en orden y la primera que da positivo corta. Las que derivan por reclamo o urgencia
 * van antes de la del menú: un pedido que termina su recorrido después de un reclamo se deriva,
 * sin resumen y sin ninguna llamada al modelo.
 *
 *   1  interruptor general o modo apagados ................. callar
 *   2  fuera de la cuenta, el inbox o el canal autorizados . callar
 *   3  etiqueta de pausa .................................... callar
 *   4  conversación resuelta ................................ callar
 *   5  remitente o asignado desconocido ..................... callar y marcar para una persona
 *   6  un operador marcó un error del agente ................ callar
 *   7  una persona asignada, o un operador escribió en
 *      público después del último mensaje del agente ........ callar
 *   8  link de pago, o un envío del agente sin confirmar .... callar
 *   9  reclamo, con la regla amplia, en cualquier mensaje ... derivar
 *  10  cliente urgente o insistiendo ........................ derivar
 *  11  el menú está activo .................................. callar; o resumen del pedido
 *  12  ventana de 24 horas cerrada .......................... derivar
 *  13  receta: link de una plataforma o adjunto ............. derivar
 *      (un adjunto con una pregunta que el agente sabe responder: decide.ts)
 *  14  consulta de envío que depende del recorrido .......... derivar la respuesta al cliente
 *
 * La 14 frena solo la respuesta visible. "Quiero X a domicilio" es un pedido normal: su resumen
 * interno para el operador se arma igual. Por eso su resultado lo dice (`orderSummaryAllowed`),
 * y por eso va después de la 11: un pedido que cerró su recorrido por el menú ya salió por ahí.
 *
 * La compuerta 15 (obra social que no está en la lista) necesita el conocimiento y el filtro:
 * está en decide.ts, también antes de cualquier llamada al modelo.
 *
 * Una foto mal armada no se interpreta: se calla y se marca para una persona. Eso se mira
 * después de la compuerta 4: las cuatro primeras no leen los mensajes.
 *
 * Qué hace el agente con cada resultado (una nota, una etiqueta, nada) depende del modo y se
 * resuelve después, con los permisos efectivos. Acá solo se decide.
 *
 * PURO. La salida lleva códigos de listas cerradas e identificadores de mensajes, nunca texto.
 */
import { scopeKey } from "../channel/types";
import {
  MENU_LEAVE_ORDER_OPTIONS, MENU_ORDER_FLOW_FRAGMENT, MENU_ORDER_OPTION, PAUSE_LABEL, PAYMENT_LINK_REGEX, prescriptionLinkRegex, prescriptionMentionRegex,
  SHIPPING_QUERY_PATTERNS,
} from "./gate-patterns";
import { talksPayment } from "./operator-matters";
import { claimSignals, compiled, hasClaim, isInsisting, isMenuClosing, isUrgent, type ClaimSignals } from "./text-rules";
import type { ConversationSnapshot, SnapshotMessage } from "./types";

export const GATE_ORDER = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14] as const;
export type GateNumber = (typeof GATE_ORDER)[number];

/** Horas de la ventana de atención de WhatsApp. Es una regla de Meta: no se configura. */
export const WINDOW_HOURS = 24;

export type SilentReason =
  | "INVALID_SNAPSHOT" | "MASTER_SWITCH_OFF" | "MODE_OFF" | "OUT_OF_SCOPE" | "PAUSED" | "RESOLVED" | "UNKNOWN_PARTY"
  | "ERROR_FLAGGED" | "HUMAN_ASSIGNED" | "HUMAN_WROTE" | "PAYMENT_LINK" | "UNCONFIRMED_SEND" | "MENU_ACTIVE" | "NO_CUSTOMER_MESSAGE";

export type DeriveReason = "URGENT" | "INSISTING" | "PAYMENT_IN_MENU" | "WINDOW_CLOSED" | "PRESCRIPTION_LINK" | "ATTACHMENT";

export type GateOutcome =
  /** Ninguna compuerta frenó: sigue la clasificación. */
  | { action: "pass" }
  /** El agente no hace nada. `needsHuman`: además hay que avisarle a una persona. La compuerta 0 es la foto mal armada. */
  | { action: "silent"; gate: GateNumber | 0; reason: SilentReason; needsHuman: boolean }
  | { action: "derive"; gate: 9; reason: "CLAIM"; claim: ClaimSignals }
  | { action: "derive"; gate: GateNumber; reason: DeriveReason }
  /** Se deriva la respuesta al cliente. El resumen interno de un pedido no se frena. */
  | { action: "derive"; gate: 14; reason: "SHIPPING_QUERY" | "SHIPPING_COST"; orderSummaryAllowed: true }
  /** No se le responde al cliente; se arma el resumen del pedido en una nota interna, atada al mensaje de cierre. */
  | { action: "order_summary"; gate: 11; reason: "ORDER_FLOW_CLOSED"; closingMessageId: string };

const silent = (gate: GateNumber | 0, reason: SilentReason, needsHuman = false): GateOutcome => ({ action: "silent", gate, reason, needsHuman });

/**
 * ¿La consulta de envío es por el costo? Solo cambia el motivo que ve el operador, no si deriva.
 * Se lee oración por oración: el precio de un producto al lado de "¿hacen envíos?" no es el del envío,
 * y "¿y cuánto sale?", sin decir qué, después de hablar del envío, sí.
 */
const SAYS_PRICE = /cu[aá]nto\s+(?:me\s+|nos\s+)?(?:sale|saldr[ií]a|cuesta|cobran|est[aá]|es|ser[ií]a)(?!\p{L})|(?<!\p{L})(?:costo|precio|valor|gratis|sin cargo|bonificado)(?!\p{L})/iu;
const SAYS_SHIPPING = /(?<!\p{L})(?:env[ií]os?|delivery|cadete|moto|reparto)(?!\p{L})/iu;
const ONLY_PRICE = /^\s*(?:y\s+)?cu[aá]nto\s+(?:me\s+|nos\s+)?(?:sale|saldr[ií]a|cuesta|cobran|es|ser[ií]a)(?:\s+(?:a|hasta)\s.*)?\s*$/iu;
function asksShippingCost(texts: readonly string[]): boolean {
  let cost = false;
  for (const sentence of texts.flatMap((t) => t.split(/[.,;?!¿¡\n]+/))) {
    if (ONLY_PRICE.test(sentence) || (SAYS_PRICE.test(sentence) && SAYS_SHIPPING.test(sentence))) cost = true;
    else if (SHIPPING_REGEXES().some((rx) => rx.test(sentence))) cost = false;
  }
  return cost;
}
const SHIPPING_REGEXES = () => Object.values(SHIPPING_QUERY_PATTERNS).flat().map(compiled);

const normalizeLabel = (label: string) => label.trim().toLowerCase();

/** Las expresiones de receta de esta configuración (el link, y el dominio nombrado); vacío si no hay dominios cargados. */
function prescriptionRegex(domains: readonly string[]): RegExp[] {
  return domains.length === 0 ? [] : [compiled(prescriptionLinkRegex(domains)), compiled(prescriptionMentionRegex(domains))];
}

/** Lo mínimo para poder leer la foto: mensajes en orden, sin repetir, con horas válidas. */
function isValid(s: ConversationSnapshot): boolean {
  if (Number.isNaN(s.now.getTime())) return false;
  if (s.segmentStartAt !== null && Number.isNaN(s.segmentStartAt.getTime())) return false;
  const ids = new Set<string>();
  let previous = -Infinity;
  for (const m of s.messages) {
    const t = m.at.getTime();
    if (Number.isNaN(t) || t < previous || ids.has(m.id)) return false;
    previous = t;
    ids.add(m.id);
  }
  if (!ids.has(s.triggerMessageId)) return false;
  // Una configuración con un dominio de receta que no se sabe traducir.
  try { prescriptionRegex(s.config.prescriptionDomains); } catch { return false; }
  return true;
}

const lastIndex = (messages: readonly SnapshotMessage[], test: (m: SnapshotMessage) => boolean): number => {
  for (let i = messages.length - 1; i >= 0; i--) if (test(messages[i])) return i;
  return -1;
};

/** Un cierre del menú visible para el cliente. Una nota interna que empieza igual no lo es. */
const isPublicClosing = (m: SnapshotMessage): boolean => isMenuClosing(m) && !m.isInternalNote;

/**
 * La vuelta del menú que acaba de cerrar con un pedido: desde qué mensaje empieza y cuál es su
 * cierre (posiciones en `s.messages`). `null` si lo último no es el cierre de un pedido.
 */
export function closedOrderRound(s: ConversationSnapshot): { from: number; closing: number } | null {
  const lastBot = lastIndex(s.messages, (m) => m.author === "bot" && !m.isInternalNote);
  const lastCustomer = lastIndex(s.messages, (m) => m.author === "customer");
  const botSpokeLast = lastBot !== -1 && lastBot > lastCustomer;
  // La excepción: ese mensaje del bot es el de cierre y el cliente entró por el recorrido de
  // pedido en esta misma vuelta del menú. El mismo cierre en el camino "Asesor" no genera resumen.
  if (botSpokeLast && s.segmentStartAt !== null && isPublicClosing(s.messages[lastBot])) {
    const start = s.segmentStartAt;
    // Si el menú mandó el cierre más de una vez seguida, el resumen es uno solo y queda atado
    // al primero: así la nota no se repite cuando llega el segundo.
    let closingIndex = lastBot;
    for (let i = lastCustomer + 1; i < lastBot; i++) if (isPublicClosing(s.messages[i])) { closingIndex = i; break; }
    const closing = s.messages[closingIndex];
    if (closing.at >= start) {
      // Dónde empieza esta vuelta: después del cierre anterior (uno al que el cliente le siguió
      // escribiendo) y después de la última vez que el cliente salió del pedido o volvió al menú.
      const before = s.messages.slice(0, lastCustomer + 1);
      const leave = MENU_LEAVE_ORDER_OPTIONS as readonly string[];
      const roundStart = Math.max(
        lastIndex(before, isPublicClosing),
        lastIndex(before, (m) => m.author === "customer" && m.text !== null && leave.includes(m.text)),
      );
      const orderFlow = s.messages.slice(roundStart + 1, closingIndex).some((m) => m.at >= start && m.text !== null && (
        (m.author === "customer" && m.text === MENU_ORDER_OPTION) || (m.author === "bot" && !m.isInternalNote && m.text.includes(MENU_ORDER_FLOW_FRAGMENT))));
      if (orderFlow) return { from: roundStart + 1, closing: closingIndex };
    }
  }
  return null;
}

/** La ventana de 24 horas desde el último mensaje del cliente ya cerró: no se le puede escribir. */
export function windowClosed(s: ConversationSnapshot): boolean {
  const customer = s.messages.filter((m) => m.author === "customer");
  return customer.length > 0 && new Date(s.now).getTime() - Math.max(...customer.map((m) => new Date(m.at).getTime())) >= WINDOW_HOURS * 3_600_000;
}

/** El menú tiene la palabra y todavía no pasó la conversación a una persona: no se le escribe al cliente, aunque quede marcada. */
export function menuInCharge(s: ConversationSnapshot): boolean {
  const last = s.messages[lastIndex(s.messages, (m) => !m.isInternalNote)];
  return s.status === "pending" || (last !== undefined && last.author === "bot" && !isMenuClosing(last));
}

/** Lo que el cliente escribió en este tramo y todavía no contestó el agente ni una persona habla de un pago suyo. */
function paymentWaiting(s: ConversationSnapshot): boolean {
  const answered = lastIndex(s.messages, (m) => (m.author === "agent" || m.author === "operator") && !m.isInternalNote);
  return s.messages.slice(answered + 1).some((m) => m.author === "customer" && !m.isInternalNote && m.text !== null && (s.segmentStartAt === null || m.at >= s.segmentStartAt) && talksPayment(m.text));
}

/**
 * Compuerta 11. El menú tiene la palabra: la conversación está pendiente, o el bot escribió después del cliente.
 * Si habla de un pago (17/12), se marca para una persona, con prioridad y sin escribirle: el menú sigue a
 * cargo. El reclamo, la devolución y la urgencia ya se marcaron antes (compuertas 9 y 10).
 */
function menuGate(s: ConversationSnapshot): GateOutcome | null {
  const lastBot = lastIndex(s.messages, (m) => m.author === "bot" && !m.isInternalNote);
  const lastCustomer = lastIndex(s.messages, (m) => m.author === "customer");
  const botSpokeLast = lastBot !== -1 && lastBot > lastCustomer;
  if (s.status !== "pending" && !botSpokeLast) return null;
  const round = closedOrderRound(s);
  if (round) return { action: "order_summary", gate: 11, reason: "ORDER_FLOW_CLOSED", closingMessageId: s.messages[round.closing].id };
  if (paymentWaiting(s)) return { action: "derive", gate: 11, reason: "PAYMENT_IN_MENU" };
  return silent(11, "MENU_ACTIVE");
}

/**
 * `attachmentAside`: no frena por el adjunto (compuerta 13). Lo usa decide.ts para ver si la pregunta
 * que vino con el adjunto tiene respuesta; el adjunto queda marcado para el operador igual.
 */
export function runGates(s: ConversationSnapshot, attachmentAside = false): GateOutcome {
  // 1
  if (!s.masterSwitch) return silent(1, "MASTER_SWITCH_OFF");
  if (s.config.mode === "off") return silent(1, "MODE_OFF");
  // 2
  const here = scopeKey(s.ref);
  if (!s.config.scopes.some((scope) => scopeKey(scope) === here)) return silent(2, "OUT_OF_SCOPE");
  // 3
  if (s.labels.some((l) => normalizeLabel(l) === PAUSE_LABEL)) return silent(3, "PAUSED");
  // 4
  if (s.status === "resolved") return silent(4, "RESOLVED");

  // Hasta acá no se leyeron los mensajes. De acá en más, una foto mal armada no se interpreta.
  if (!isValid(s)) return silent(0, "INVALID_SNAPSHOT", true);

  // 5
  if (s.assignee.kind === "unknown" || s.messages.some((m) => m.author === "unknown")) return silent(5, "UNKNOWN_PARTY", true);
  // 6
  if (s.pending.errorFlagged) return silent(6, "ERROR_FLAGGED");
  // 7
  if (s.assignee.kind === "human") return silent(7, "HUMAN_ASSIGNED");
  // Lo de un tramo anterior no frena el actual (revisión del 13/12, M5): un operador que atendió
  // antes de la reapertura ya soltó la conversación, y una receta vieja no es de esta consulta.
  // La evidencia es la reapertura (el tramo) y que no esté asignada a una persona (arriba).
  const inSegment = (m: SnapshotMessage) => s.segmentStartAt === null || m.at >= s.segmentStartAt;
  // Una nota interna del agente (una sugerencia) no le devuelve la conversación al agente.
  const lastAgent = lastIndex(s.messages, (m) => m.author === "agent" && !m.isInternalNote);
  const lastOperatorPublic = lastIndex(s.messages, (m) => m.author === "operator" && !m.isInternalNote && inSegment(m));
  if (lastOperatorPublic > lastAgent) return silent(7, "HUMAN_WROTE");
  // 8
  const payment = compiled(PAYMENT_LINK_REGEX);
  if (s.messages.some((m) => m.text !== null && payment.test(m.text))) return silent(8, "PAYMENT_LINK");
  if (s.pending.unconfirmedAgentSend) return silent(8, "UNCONFIRMED_SEND");
  // 9
  const claim = claimSignals(s.messages);
  if (hasClaim(claim)) return { action: "derive", gate: 9, reason: "CLAIM", claim };
  // 10
  if (isUrgent(s.messages)) return { action: "derive", gate: 10, reason: "URGENT" };
  // Un cierre nuevo del menú por un pedido es un tramo nuevo, con su propio resumen, aunque haya
  // pasado tiempo desde el cierre anterior (Dirección, 07/12). El reclamo y la urgencia, arriba, sí lo frenan.
  if (!closedOrderRound(s) && isInsisting(s.messages)) return { action: "derive", gate: 10, reason: "INSISTING" };
  // 11
  const menu = menuGate(s);
  if (menu) return menu;
  // 12
  const customer = s.messages.filter((m) => m.author === "customer");
  if (customer.length === 0) return silent(12, "NO_CUSTOMER_MESSAGE");
  const lastCustomerAt = Math.max(...customer.map((m) => m.at.getTime()));
  if (s.now.getTime() - lastCustomerAt >= WINDOW_HOURS * 3_600_000) return { action: "derive", gate: 12, reason: "WINDOW_CLOSED" };
  // 13
  const prescription = prescriptionRegex(s.config.prescriptionDomains);
  const current = customer.filter(inSegment);
  if (current.some((m) => m.text !== null && prescription.some((rx) => rx.test(m.text as string)))) return { action: "derive", gate: 13, reason: "PRESCRIPTION_LINK" };
  if (!attachmentAside && current.some((m) => m.attachment !== null)) return { action: "derive", gate: 13, reason: "ATTACHMENT" };
  // 14. Todo lo que el cliente escribió en el tramo, como el reclamo: una consulta de envío a la
  // que el agente ya contestó "te derivo" sigue siendo de una persona ("¿y el envío?").
  const shipping = SHIPPING_REGEXES();
  const segmentStart = s.segmentStartAt;
  const said = s.messages.flatMap((m) => (m.author === "customer" && !m.isInternalNote && m.text !== null && (segmentStart === null || m.at >= segmentStart) ? [m.text] : []));
  const first = said.findIndex((text) => shipping.some((rx) => rx.test(text)));
  // El motivo lo da lo último que preguntó del envío: cuánto sale, o si llegan y cuándo.
  if (first >= 0) return { action: "derive", gate: 14, reason: asksShippingCost(said.slice(first)) ? "SHIPPING_COST" : "SHIPPING_QUERY", orderSummaryAllowed: true };

  return { action: "pass" };
}
