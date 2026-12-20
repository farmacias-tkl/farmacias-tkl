/**
 * Evaluación offline: dónde se corta cada conversación y qué foto ve el agente.
 *
 * Se evalúa el primer contacto: lo que llegó ANTES del primer mensaje público de un operador.
 * Si ningún operador escribió, la conversación entera. Lo que viene después del corte no entra
 * en la foto ni llega al modelo; se guarda filtrado para mostrárselo a quien revisa.
 *
 * El agente decide al llegar un mensaje del cliente, o al cierre del menú del bot. Por eso el
 * mensaje que dispara la decisión es el cierre del menú si es lo último antes del corte, y si
 * no el último mensaje del cliente.
 *
 * Límites: el estado de la conversación en ese instante no se puede reconstruir entero (la
 * base guarda el actual). La foto se arma como una conversación abierta y sin asignar. La
 * modalidad y la sucursal salen de lo que el cliente eligió en el menú antes del corte. Las
 * etiquetas no se usan: no tienen fecha.
 *
 * PURO: recibe filas ya leídas; no lee la base.
 */
import { DEFAULT_PRESCRIPTION_DOMAINS, HOME_DELIVERY_OPTION, MENU_CLOSING_PREFIX, PICKUP_OPTION } from "../core/gate-patterns";
import type { AttachmentKind, ConversationSnapshot, OrderMode, SnapshotMessage } from "../core/types";
import { ORDERS_AND_PAYMENTS_TOPIC } from "../core/operator-matters";
import { contactNamesOf, toSnapshotMessages, type StoredMessage } from "../leak-test/photo";
import { EVAL_TOPICS } from "./marks";

/** Nombre sin acentos, en minúsculas y con espacios simples, para comparar. El mismo criterio de las métricas (metrics/derivation.ts), copiado para no traer la base a un archivo puro. */
export function normalizeBranchName(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Un mensaje como está guardado, con lo que hace falta saber de su adjunto. */
export interface EvalStoredMessage extends StoredMessage {
  /** Tipo del archivo, si el mensaje trae uno. `null`: sin adjunto. */
  attachmentType: string | null;
}

/** Los temas con los que corre la evaluación: todos, para ver qué respondería. */
export { EVAL_TOPICS };
/**
 * Lo que la foto de la evaluación habilita: los temas que se miden y, además, el permiso de pedidos y pagos. Ese no es un
 * tema que se marque al leer un caso (por eso no está en EVAL_TOPICS), pero el motor lo consulta antes de tomar un pedido:
 * sin él no arma la ficha ni el resumen, y la evaluación no tendría qué medir.
 */
const EVAL_ENABLED: readonly string[] = [...EVAL_TOPICS, ORDERS_AND_PAYMENTS_TOPIC];
const SCOPE = { provider: "evaluacion", accountId: "cuenta-evaluacion", inboxId: "inbox-evaluacion", channel: "whatsapp" };

export function attachmentKind(type: string | null): AttachmentKind | null {
  if (type === null) return null;
  const t = type.toLowerCase();
  return t.startsWith("image") ? "image" : t.startsWith("audio") ? "audio" : t.startsWith("video") ? "video" : t === "" ? "other" : "file";
}

export interface Cut {
  /** La hora de la decisión: un instante después del último mensaje anterior al corte. */
  cutAt: Date;
  /** Los mensajes de la foto, en orden: todo lo anterior al primer mensaje público de un operador. */
  before: SnapshotMessage[];
  /** Lo público que vino después, en orden. No entra en la foto. */
  after: SnapshotMessage[];
  triggerMessageId: string;
  /** Lo que hizo el operador, en números. */
  reference: { operatorReplied: boolean; minutesToReply: number | null };
}

/** `null`: la conversación no se puede evaluar (el operador escribió primero, o el cliente no dijo nada antes). */
export function cutConversation(rows: readonly EvalStoredMessage[]): Cut | null {
  const typeOf = new Map(rows.map((r) => [r.id, r.attachmentType]));
  const all = toSnapshotMessages(rows).map((m) => ({ ...m, attachment: attachmentKind(typeOf.get(m.id) ?? null) }));
  const firstOperator = all.findIndex((m) => m.author === "operator" && !m.isInternalNote);
  const before = firstOperator === -1 ? all : all.slice(0, firstOperator);
  const after = (firstOperator === -1 ? [] : all.slice(firstOperator)).filter((m) => !m.isInternalNote);
  const visible = before.filter((m) => !m.isInternalNote);
  const lastCustomer = [...visible].reverse().find((m) => m.author === "customer" && ((m.text ?? "").trim() !== "" || m.attachment !== null));
  if (!lastCustomer) return null;
  const last = visible[visible.length - 1];
  const closing = last.author === "bot" && (last.text ?? "").startsWith(MENU_CLOSING_PREFIX);
  const trigger = closing ? last : lastCustomer;
  const lastAt = before[before.length - 1].at.getTime();
  const operatorAt = firstOperator === -1 ? null : all[firstOperator].at.getTime();
  // Un segundo después de lo último, sin pasar el mensaje del operador.
  const cutAt = new Date(operatorAt === null ? lastAt + 1000 : Math.max(lastAt, Math.min(lastAt + 1000, operatorAt - 1)));
  return {
    cutAt, before, after, triggerMessageId: trigger.id,
    reference: { operatorReplied: operatorAt !== null, minutesToReply: operatorAt === null ? null : Math.max(0, Math.round((operatorAt - trigger.at.getTime()) / 60_000)) },
  };
}

/** La modalidad que eligió el cliente en el menú antes del corte: la última opción que tocó. */
export function orderModeOf(before: readonly SnapshotMessage[]): OrderMode | null {
  let mode: OrderMode | null = null;
  for (const m of before) {
    if (m.author !== "customer" || m.isInternalNote) continue;
    const text = (m.text ?? "").trim();
    if (text === HOME_DELIVERY_OPTION) mode = "delivery";
    else if (text === PICKUP_OPTION) mode = "pickup";
  }
  return mode;
}

const BOT_NEAREST = "sucursal mas cerca es";
/** Sin los signos de los bordes: "¡Nombre!" y "*Nombre*" son el nombre. */
const bare = (text: string) => normalizeBranchName(text).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

/**
 * La sucursal de la conversación, con lo que había antes del corte. Las mismas dos señales que
 * usan las métricas del call center (metrics/derivation.ts): un mensaje del cliente que es,
 * entero, el nombre de una sucursal (lo que elige en el menú), y el mensaje del bot que le
 * informa cuál es la más cercana. Vale la última.
 */
export function branchOf(before: readonly SnapshotMessage[], branchNames: Readonly<Record<string, string>>): string | null {
  const names = Object.entries(branchNames).map(([id, name]) => ({ id, name: normalizeBranchName(name) })).sort((a, b) => b.name.length - a.name.length);
  let branchId: string | null = null;
  for (const m of before) {
    if (m.isInternalNote || m.text === null) continue;
    if (m.author === "customer") {
      const text = bare(m.text);
      branchId = names.find((n) => n.name === text)?.id ?? branchId;
    } else if (m.author === "bot") {
      const text = normalizeBranchName(m.text);
      const at = text.indexOf(BOT_NEAREST);
      if (at < 0) continue;
      const rest = text.slice(at + BOT_NEAREST.length).replace(/^[^\p{L}\p{N}]+/u, "");
      // El nombre más largo primero: "Norte 2" no se confunde con "Norte".
      branchId = names.find((n) => rest.startsWith(n.name) && !/^[\p{L}\p{N}]/u.test(rest.slice(n.name.length)))?.id ?? branchId;
    }
  }
  return branchId;
}

export interface EvalFrame { branchId: string | null; orderMode: OrderMode | null }

export function frameOf(cut: Cut, branchNames: Readonly<Record<string, string>>): EvalFrame {
  return { branchId: branchOf(cut.before, branchNames), orderMode: orderModeOf(cut.before) };
}

/** La foto que ve el agente en el corte. */
export function evalSnapshot(input: { conversationId: string; cut: Cut; frame: EvalFrame; displayName: string | null; replyStyle?: "redactado" }): ConversationSnapshot {
  const { cut, frame } = input;
  return {
    ref: { ...SCOPE, conversationId: input.conversationId },
    status: "open",
    assignee: { kind: "none" },
    labels: [],
    messages: cut.before,
    triggerMessageId: cut.triggerMessageId,
    now: cut.cutAt,
    // El primer contacto: el tramo empieza con la conversación.
    segmentStartAt: cut.before[0].at,
    pending: { unconfirmedAgentSend: false, errorFlagged: false },
    masterSwitch: true,
    config: { mode: "reply", enabledTopics: [...EVAL_ENABLED], scopes: [{ ...SCOPE }], prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS, ...(input.replyStyle === undefined ? {} : { replyStyle: input.replyStyle }) },
    branchId: frame.branchId,
    orderMode: frame.orderMode,
    contactNames: contactNamesOf(input.displayName),
  };
}
