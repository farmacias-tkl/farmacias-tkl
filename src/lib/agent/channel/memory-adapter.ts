/**
 * Adaptador de canal en memoria, para pruebas y para el simulador.
 *
 * No tiene red: no le puede escribir a nadie. Guarda las conversaciones y lo que se le pide,
 * y permite programar fallas ("el próximo envío queda incierto") y cambios entre la lectura
 * y la escritura. El registro de llamadas no guarda textos.
 */
import {
  conversationKey, joinKey, scopeKey,
  type ActionResult, type ChannelAdapter, type ChannelCapabilities, type ChannelConversationState,
  type ChannelFailureReason, type ChannelScope, type ConversationRef, type SendOptions, type SendResult,
  type SendStatus, type StateResult,
} from "./types";

export type MemoryOp =
  | "sendMessage" | "sendTemplate" | "addInternalNote" | "addLabels"
  | "assign" | "unassign" | "resolve" | "getConversationState" | "isAuthorized";

export type MemorySendOp = "sendMessage" | "addInternalNote";

export type MemoryFailure = "uncertain" | "failed";

export interface MemoryOutboxItem {
  kind: "message" | "note";
  text: string;
  status: SendStatus;
  dedupeKey: string;
  providerMessageId?: string;
}

export interface MemoryCall {
  op: MemoryOp;
  conversation: string;
}

interface Stored {
  state: ChannelConversationState;
  outbox: MemoryOutboxItem[];
  results: Map<string, SendResult>;
  hooks: Array<(state: ChannelConversationState) => void>;
  readHooks: Array<(state: ChannelConversationState) => void>;
}

const CAPABILITIES: ChannelCapabilities = {
  internalNotes: true, labels: true, templates: false, assignment: true, resolve: true,
};

function copyState(s: ChannelConversationState): ChannelConversationState {
  return {
    status: s.status,
    assignee: { ...s.assignee },
    labels: [...s.labels],
    lastMessage: s.lastMessage ? { ...s.lastMessage, at: new Date(s.lastMessage.at) } : null,
  };
}

export class MemoryChannelAdapter implements ChannelAdapter {
  /** Operaciones pedidas, en orden. Sin textos. */
  readonly calls: MemoryCall[] = [];
  private readonly authorized: Set<string>;
  private readonly conversations = new Map<string, Stored>();
  private readonly failures = new Map<MemoryOp, MemoryFailure[]>();
  private nextId = 1;

  private readonly now: () => Date;

  constructor(opts: { authorized: ChannelScope[]; now?: () => Date }) {
    this.authorized = new Set(opts.authorized.map(scopeKey));
    this.now = opts.now ?? (() => new Date());
  }

  // ---- Preparación de la prueba ----

  seed(conv: ConversationRef, state: Partial<ChannelConversationState> = {}): void {
    this.conversations.set(conversationKey(conv), {
      state: copyState({ status: "open", assignee: { kind: "none" }, labels: [], lastMessage: null, ...state }),
      outbox: [],
      results: new Map(),
      hooks: [],
      readHooks: [],
    });
  }

  /**
   * La próxima llamada a esa operación falla de ese modo. Solo esa. "Incierto" existe solo para
   * los envíos; una falla de isAuthorized responde "no autorizada" esa vez.
   */
  failNext(op: MemorySendOp, failure: MemoryFailure): void;
  failNext(op: Exclude<MemoryOp, MemorySendOp | "sendTemplate">, failure: "failed"): void;
  failNext(op: MemoryOp, failure: MemoryFailure): void {
    this.failures.set(op, [...(this.failures.get(op) ?? []), failure]);
  }

  /** Cambia el estado justo antes de la próxima escritura: lo que haría un operador en el medio. */
  beforeNextWrite(conv: ConversationRef, change: (state: ChannelConversationState) => void): void {
    this.conversations.get(conversationKey(conv))?.hooks.push(change);
  }

  /** Cambia el estado justo antes de la próxima lectura: lo que la revalidación tiene que ver. */
  beforeNextRead(conv: ConversationRef, change: (state: ChannelConversationState) => void): void {
    this.conversations.get(conversationKey(conv))?.readHooks.push(change);
  }

  // ---- Lectura para las pruebas ----

  /** Estado guardado, sin pasar por la autorización. Solo para las pruebas: no es parte del canal. */
  inspect(conv: ConversationRef): ChannelConversationState | null {
    const stored = this.conversations.get(conversationKey(conv));
    return stored ? copyState(stored.state) : null;
  }

  outbox(conv: ConversationRef): MemoryOutboxItem[] {
    return (this.conversations.get(conversationKey(conv))?.outbox ?? []).map((m) => ({ ...m }));
  }

  /** Lo que el cliente pudo haber visto: mensajes que no fallaron. Un incierto cuenta. */
  customerVisible(conv: ConversationRef): MemoryOutboxItem[] {
    return this.outbox(conv).filter((m) => m.kind === "message" && m.status !== "failed");
  }

  // ---- Interfaz de canal ----

  capabilities(): ChannelCapabilities {
    return { ...CAPABILITIES };
  }

  async sendMessage(conv: ConversationRef, text: string, opts: SendOptions): Promise<SendResult> {
    return this.send("sendMessage", "message", conv, text, opts);
  }

  async sendTemplate(conv: ConversationRef, _template: string, _params: Record<string, string>, _opts: SendOptions): Promise<SendResult> {
    this.record("sendTemplate", conv);
    const blocked = this.blocked(conv);
    return { status: "failed", reason: blocked ?? "unsupported" };
  }

  async addInternalNote(conv: ConversationRef, text: string, opts: SendOptions): Promise<SendResult> {
    return this.send("addInternalNote", "note", conv, text, opts);
  }

  async addLabels(conv: ConversationRef, labels: string[]): Promise<ActionResult> {
    return this.write("addLabels", conv, (state) => {
      // Lee, une y escribe: lo que ya estaba (también lo que entró recién) se conserva.
      state.labels = [...new Set([...state.labels, ...labels])];
    });
  }

  async assign(conv: ConversationRef, operatorId: string): Promise<ActionResult> {
    return this.write("assign", conv, (state) => { state.assignee = { kind: "human", id: operatorId }; });
  }

  async unassign(conv: ConversationRef): Promise<ActionResult> {
    return this.write("unassign", conv, (state) => { state.assignee = { kind: "none" }; });
  }

  async resolve(conv: ConversationRef): Promise<ActionResult> {
    return this.write("resolve", conv, (state) => { state.status = "resolved"; });
  }

  async getConversationState(conv: ConversationRef): Promise<StateResult> {
    this.record("getConversationState", conv);
    const blocked = this.blocked(conv);
    if (blocked) return { ok: false, reason: blocked };
    const stored = this.conversations.get(conversationKey(conv))!;
    if (this.takeFailure("getConversationState")) return { ok: false, reason: "unavailable" };
    for (const hook of stored.readHooks.splice(0)) hook(stored.state);
    return { ok: true, state: copyState(stored.state) };
  }

  async isAuthorized(conv: ConversationRef): Promise<boolean> {
    this.record("isAuthorized", conv);
    if (this.takeFailure("isAuthorized")) return false;
    return this.blocked(conv) === null;
  }

  // ---- Interno ----

  private record(op: MemoryOp, conv: ConversationRef): void {
    this.calls.push({ op, conversation: conversationKey(conv) });
  }

  /** Por qué no se puede actuar sobre la conversación, o null si se puede. */
  private blocked(conv: ConversationRef): ChannelFailureReason | null {
    // Primero el ámbito: fuera de él no se dice ni siquiera si la conversación existe.
    if (!this.authorized.has(scopeKey(conv))) return "unauthorized";
    if (!this.conversations.has(conversationKey(conv))) return "not_found";
    return null;
  }

  private takeFailure(op: MemoryOp): MemoryFailure | undefined {
    const queue = this.failures.get(op);
    return queue?.shift();
  }

  private runHooks(stored: Stored): void {
    for (const hook of stored.hooks.splice(0)) hook(stored.state);
  }

  private send(op: MemorySendOp, kind: "message" | "note", conv: ConversationRef, text: string, opts: SendOptions): SendResult {
    this.record(op, conv);
    const blocked = this.blocked(conv);
    if (blocked) return { status: "failed", reason: blocked };
    const stored = this.conversations.get(conversationKey(conv))!;

    // La misma acción con la misma clave no envía dos veces. Vale también para un incierto:
    // no se reintenta solo. El tipo de acción es parte de la clave.
    const key = joinKey([op, opts.dedupeKey]);
    const previous = stored.results.get(key);
    if (previous) return { ...previous };

    // La clave se reserva antes de cualquier otra cosa: si algo en el medio pide el mismo
    // envío, encuentra la reserva y no manda un segundo mensaje.
    stored.results.set(key, { status: "prepared" });
    this.runHooks(stored);
    const failure = this.takeFailure(op);
    let result: SendResult;
    if (failure === "uncertain") result = { status: "uncertain" };
    else if (failure === "failed") result = { status: "failed", reason: "unavailable" };
    else result = { status: "sent", providerMessageId: `mem-${this.nextId++}` };

    stored.results.set(key, result);
    const providerMessageId = result.status === "sent" ? result.providerMessageId : undefined;
    stored.outbox.push({ kind, text, status: result.status, dedupeKey: opts.dedupeKey, providerMessageId });
    if (providerMessageId) {
      stored.state.lastMessage = { providerMessageId, author: "agent", isInternalNote: kind === "note", at: this.now() };
    }
    return { ...result };
  }

  private write(op: MemoryOp, conv: ConversationRef, change: (state: ChannelConversationState) => void): ActionResult {
    this.record(op, conv);
    const blocked = this.blocked(conv);
    if (blocked) return { ok: false, reason: blocked };
    const stored = this.conversations.get(conversationKey(conv))!;
    this.runHooks(stored);
    if (this.takeFailure(op)) return { ok: false, reason: "unavailable" };
    change(stored.state);
    return { ok: true };
  }
}

