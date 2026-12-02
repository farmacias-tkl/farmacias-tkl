/**
 * Interfaz de canal del agente. El núcleo habla con esto y no sabe qué proveedor hay detrás:
 * no pregunta "¿es Emozion?", pregunta "¿tiene notas?".
 *
 * Los eventos entrantes no pasan por acá: cada proveedor tiene su webhook y su normalizador.
 * Sin dependencias: este archivo y sus adaptadores de prueba no importan nada del resto del repo.
 */

/** Identidad compuesta de una conversación. Con dos proveedores a la vez, el número solo no alcanza. */
export interface ConversationRef {
  provider: string;
  accountId: string;
  inboxId: string;
  /** Canal de la conversación ("whatsapp", "telegram"...). Un mismo proveedor puede atender varios. */
  channel: string;
  conversationId: string;
}

/** Combinación de proveedor, cuenta, inbox y canal donde el agente puede actuar. */
export type ChannelScope = Pick<ConversationRef, "provider" | "accountId" | "inboxId" | "channel">;

/** Une partes en una clave. Cada parte lleva su largo, así un separador adentro no la confunde. */
export function joinKey(parts: string[]): string {
  return parts.map((p) => `${p.length}:${p}`).join("|");
}

export function scopeKey(s: ChannelScope): string {
  return joinKey([s.provider, s.accountId, s.inboxId, s.channel]);
}

/** Clave de texto de una conversación. */
export function conversationKey(ref: ConversationRef): string {
  return joinKey([ref.provider, ref.accountId, ref.inboxId, ref.channel, ref.conversationId]);
}

export interface ChannelCapabilities {
  internalNotes: boolean;
  labels: boolean;
  templates: boolean;
  assignment: boolean;
  resolve: boolean;
}

/**
 * Estado de un envío. No es un sí o no: el proveedor puede aceptar un mensaje que después
 * no sale, y una respuesta perdida no dice si el mensaje salió.
 *  - prepared:  la intención quedó registrada y todavía no se llamó al proveedor.
 *  - sent:      el proveedor lo aceptó y devolvió su identificador.
 *  - delivered: hay confirmación de que llegó.
 *  - failed:    se sabe que no salió.
 *  - uncertain: no se sabe si salió. Nunca se reintenta solo.
 */
export type SendStatus = "prepared" | "sent" | "delivered" | "failed" | "uncertain";

export type ChannelFailureReason = "unauthorized" | "not_found" | "unsupported" | "unavailable";

/** Un envío aceptado siempre trae el identificador del proveedor; uno fallido, un código y nunca un texto. */
export type SendResult =
  | { status: "prepared" | "uncertain" }
  | { status: "sent" | "delivered"; providerMessageId: string }
  | { status: "failed"; reason: ChannelFailureReason };

export interface SendOptions {
  /**
   * Clave del disparador de la acción (el mensaje del cliente que la originó). El adaptador le
   * suma la conversación y el tipo de acción: un mismo disparador admite una nota y una respuesta.
   * Repetir la misma acción con la misma clave no envía de nuevo: devuelve el resultado anterior.
   */
  dedupeKey: string;
}

export type ActionResult = { ok: true } | { ok: false; reason: ChannelFailureReason };

export type ChannelAssignee =
  | { kind: "none" }
  | { kind: "human"; id: string }
  | { kind: "bot"; id: string }
  | { kind: "agent" }
  | { kind: "unknown" };

export type ChannelConversationStatus = "open" | "pending" | "resolved";

export interface ChannelLastMessage {
  providerMessageId: string;
  author: "customer" | "bot" | "operator" | "agent" | "unknown";
  isInternalNote: boolean;
  at: Date;
}

export interface ChannelConversationState {
  status: ChannelConversationStatus;
  assignee: ChannelAssignee;
  labels: string[];
  lastMessage: ChannelLastMessage | null;
}

export type StateResult =
  | { ok: true; state: ChannelConversationState }
  | { ok: false; reason: ChannelFailureReason };

export interface ChannelAdapter {
  capabilities(): ChannelCapabilities;
  /** Respuesta visible para el cliente. */
  sendMessage(conv: ConversationRef, text: string, opts: SendOptions): Promise<SendResult>;
  /** Mensaje fuera de la ventana de 24 horas. El agente no lo usa en el piloto. */
  sendTemplate(conv: ConversationRef, template: string, params: Record<string, string>, opts: SendOptions): Promise<SendResult>;
  /** Nota interna para los operadores. El cliente no la ve. */
  addInternalNote(conv: ConversationRef, text: string, opts: SendOptions): Promise<SendResult>;
  /** Agrega sin pisar: el adaptador lee, une y escribe. */
  addLabels(conv: ConversationRef, labels: string[]): Promise<ActionResult>;
  assign(conv: ConversationRef, operatorId: string): Promise<ActionResult>;
  unassign(conv: ConversationRef): Promise<ActionResult>;
  resolve(conv: ConversationRef): Promise<ActionResult>;
  /** Estado actual en el proveedor, para revalidar justo antes de actuar. */
  getConversationState(conv: ConversationRef): Promise<StateResult>;
  /** Si la conversación está en una cuenta, un inbox y un canal habilitados para el agente. */
  isAuthorized(conv: ConversationRef): Promise<boolean>;
}
