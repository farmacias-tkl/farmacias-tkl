/**
 * La foto de una conversación real, armada con lo que está en la base (19/12).
 *
 * El motor recibe una foto, no un acceso a la base (core/types.ts). Acá se arma con las filas de
 * Conversation y ConversationMessage, como llegaron de Emozion. Las compuertas del motor deciden
 * después si el agente puede actuar: este archivo no decide nada, solo traduce.
 *
 * Cuando falta un dato se elige lo que frena: sin el inbox la conversación queda fuera del
 * alcance, y un asignado que no se sabe qué es queda como desconocido.
 *
 * PURO.
 */
import { attachmentKind, branchOf, orderModeOf } from "../eval/cut";
import { contactNamesOf, toSnapshotMessages, type StoredMessage } from "../leak-test/photo";
import type { ChannelAssignee, ChannelConversationStatus } from "../channel/types";
import type { AgentConfig, ConversationSnapshot, SnapshotMessage } from "../core/types";

export const RUNTIME_PROVIDER = "emozion";
/** El valor que va en la foto cuando no se sabe el inbox o el canal: no coincide con ningún alcance. */
export const UNKNOWN_SCOPE = "desconocido";

export interface RuntimeMessage extends StoredMessage {
  /** Quién lo mandó en Emozion (el id crudo). Distingue al agente del menú: los dos llegan como BOT. */
  externalSenderId: string | null;
  /** El usuario de la plataforma que lo envió desde la bandeja (ConversationMessage.senderUserId). `null`: no salió de la plataforma. */
  senderUserId?: string | null;
  /** Tipo del archivo, si el mensaje trae uno. `null`: sin adjunto. */
  attachmentType: string | null;
  /** El id del mensaje en Emozion: para saber si la pausa que traía un evento es la de este mensaje. No entra a la foto. */
  externalMessageId?: string | null;
}

export interface RuntimeConversation {
  id: string;
  status: "PENDIENTE" | "SIN_ASIGNAR" | "ASIGNADA" | "RESUELTA";
  externalAssigneeId: string | null;
  /** "USER", "AGENT_BOT" o `null` si el evento no lo dijo. */
  externalAssigneeType: string | null;
  externalLabels: readonly string[];
  /** El usuario de la plataforma que la tomó desde la bandeja (Conversation.assignedToUserId). Emozion no lo sabe. */
  assignedToUserId?: string | null;
  displayName: string | null;
  createdAt: Date;
  /** El inbox de Emozion, como llegó en el evento. */
  inboxId: string | null;
  /** La última vez que pasó de resuelta a abierta. `null`: nunca se reabrió. */
  reopenedAt: Date | null;
  /** El cierre anterior a esa reapertura. `null`: no se sabe. */
  closedBeforeReopenAt: Date | null;
  /** Hay un envío del agente que no se sabe si salió. */
  unconfirmedSend: boolean;
}

export interface RuntimeSettings {
  accountId: string;
  /** De qué canal es cada inbox ("53" → "whatsapp"). Un inbox que no está acá queda fuera del alcance. */
  channels: Readonly<Record<string, string>>;
  /** El id con que el agente escribe en Emozion. `null`: todavía no escribe, y ningún mensaje es suyo. */
  agentSenderId: string | null;
  masterSwitch: boolean;
  config: AgentConfig;
  branchNames: Readonly<Record<string, string>>;
  metricsConfigVersion?: number | null;
}

const STATUS: Readonly<Record<RuntimeConversation["status"], ChannelConversationStatus>> = { PENDIENTE: "pending", SIN_ASIGNAR: "open", ASIGNADA: "open", RESUELTA: "resolved" };

export function assigneeOf(c: Pick<RuntimeConversation, "status" | "externalAssigneeId" | "externalAssigneeType" | "assignedToUserId">, agentSenderId: string | null): ChannelAssignee {
  // Una persona asignada en Emozion: es lo que dice el canal.
  if (c.externalAssigneeId !== null && c.externalAssigneeType === "USER") return { kind: "human", id: c.externalAssigneeId };
  // La tomó alguien desde la bandeja de la plataforma: es de una persona aunque todavía no haya escrito, y
  // aunque en Emozion siga figurando un bot (tomarla acá no le saca el asignado allá).
  if (c.assignedToUserId != null) return { kind: "human", id: `tkl:${c.assignedToUserId}` };
  if (c.externalAssigneeId === null) {
    // Asignada, sin saber a quién: no se supone que no hay nadie.
    return c.status === "ASIGNADA" ? { kind: "unknown" } : { kind: "none" };
  }
  if (c.externalAssigneeType === "AGENT_BOT") return agentSenderId !== null && c.externalAssigneeId === agentSenderId ? { kind: "agent" } : { kind: "bot", id: c.externalAssigneeId };
  return { kind: "unknown" };
}

/**
 * Dónde empieza el tramo: la última reapertura. El mensaje del cliente que reabre la conversación suele
 * llegar un instante antes que el cambio de estado, y las dos horas salen de relojes distintos: si el
 * cliente escribió entre el cierre anterior y la reapertura, el tramo empieza en ese mensaje.
 */
function segmentStart(c: RuntimeConversation, messages: readonly SnapshotMessage[]): Date {
  if (c.reopenedAt === null) return messages[0]?.at ?? c.createdAt;
  const reopened = c.reopenedAt, closed = c.closedBeforeReopenAt;
  if (closed === null) return reopened;
  const first = messages.find((m) => m.author === "customer" && !m.isInternalNote && m.at.getTime() > closed.getTime() && m.at.getTime() < reopened.getTime());
  return first?.at ?? reopened;
}

/** `null`: el cliente todavía no escribió nada público, y no hay nada que decidir. */
export function buildRuntimeSnapshot(c: RuntimeConversation, rows: readonly RuntimeMessage[], settings: RuntimeSettings, now: Date): ConversationSnapshot | null {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const messages: SnapshotMessage[] = toSnapshotMessages(rows).map((m) => {
    const row = byId.get(m.id) as RuntimeMessage;
    const own = m.author === "bot" && settings.agentSenderId !== null && row.externalSenderId === settings.agentSenderId;
    // Un saliente sin remitente identificable: la ingesta lo guarda como de un operador porque no sabe de quién es (emozion-mappers.ts,
    // mapAuthor). No hay evidencia de que lo haya escrito una persona: para el motor es de autor desconocido. Así no cuenta como una
    // respuesta humana (no da por contestada una consulta clínica) y el agente calla y lo deja para una persona (compuerta 5).
    // Un operador de verdad llega con su remitente de Emozion, o con el usuario de la plataforma que lo envió desde la bandeja.
    const orphan = m.author === "operator" && row.externalSenderId === null && (row.senderUserId ?? null) === null;
    return { ...m, author: own ? "agent" : orphan ? "unknown" : m.author, attachment: attachmentKind(row.attachmentType) };
  });
  const trigger = [...messages].reverse().find((m) => m.author === "customer" && !m.isInternalNote && ((m.text ?? "").trim() !== "" || m.attachment !== null));
  if (trigger === undefined) return null;
  const segmentStartAt = segmentStart(c, messages);
  const inSegment = messages.filter((m) => m.at.getTime() >= segmentStartAt.getTime());
  const inboxId = c.inboxId ?? UNKNOWN_SCOPE;
  return {
    ref: { provider: RUNTIME_PROVIDER, accountId: settings.accountId, inboxId, channel: (c.inboxId !== null && Object.hasOwn(settings.channels, c.inboxId) ? settings.channels[c.inboxId] : null) ?? UNKNOWN_SCOPE, conversationId: c.id },
    status: STATUS[c.status] ?? "resolved",
    assignee: assigneeOf(c, settings.agentSenderId),
    labels: [...c.externalLabels],
    messages,
    triggerMessageId: trigger.id,
    now,
    segmentStartAt,
    pending: { unconfirmedAgentSend: c.unconfirmedSend, errorFlagged: false },
    // Lo que eligió en el menú en este tramo: lo de una conversación anterior ya no vale.
    branchId: branchOf(inSegment, settings.branchNames),
    orderMode: orderModeOf(inSegment),
    metricsConfigVersion: settings.metricsConfigVersion ?? null,
    contactNames: contactNamesOf(c.displayName),
    masterSwitch: settings.masterSwitch,
    config: settings.config,
  };
}
