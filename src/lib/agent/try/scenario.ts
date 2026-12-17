/**
 * Página "Agente IA → Probar": qué manda la pantalla y cómo se arma con eso la conversación.
 *
 * El servidor no guarda nada de la prueba: la pantalla manda cada vez la situación de partida y
 * todos los mensajes, y acá se arma la conversación entera de nuevo. Lo que llega se valida
 * campo por campo; lo que no es de la forma esperada no entra.
 *
 * La situación de partida arma el recorrido del menú que hubo antes: así se prueban los
 * recorridos del bot sin Emozion. Los textos del menú son aproximados; llevan las frases que el
 * agente reconoce (gate-patterns.ts), que es lo que importa para las compuertas.
 *
 * Un archivo adjunto no se manda al servidor: la pantalla informa solo que hay un adjunto y de
 * qué tipo (imagen o archivo), que es todo lo que el agente sabe hoy de un adjunto.
 *
 * PURO.
 */
import { HOME_DELIVERY_OPTION, MENU_CLOSING_PREFIX, MENU_ORDER_FLOW_FRAGMENT, MENU_ORDER_OPTION, PICKUP_OPTION } from "../core/gate-patterns";
import { WAIT_MINUTES } from "../core/order-flow";
import { parseOrderForm, type OrderForm } from "../core/order-form";
import type { GeoProvider } from "../core/types";
import { GEO_PROVIDERS } from "../geo/options";
import type { SimMessage, SimState } from "../sim/runner";

export const TRY_KINDS = ["nueva", "envio", "retiro"] as const;
export type TryKind = (typeof TRY_KINDS)[number];

export const TRY_KIND_LABELS: Readonly<Record<TryKind, string>> = {
  nueva: "Conversación nueva",
  envio: "Terminó el bot con pedido de envío",
  retiro: "Terminó el bot con retiro en sucursal",
};

/** El interruptor de la pantalla: un modo, o los dos a la vez con los mismos mensajes. */
export const TRY_MODES = ["actual", "redactado", "los_dos"] as const;
export type TryMode = (typeof TRY_MODES)[number];
export const TRY_MODE_LABELS: Readonly<Record<TryMode, string>> = { actual: "Actual", redactado: "Redactado", los_dos: "Los dos" };
/** Con qué modos se decide cada mensaje. En "Los dos", cada uno lleva su conversación y su ficha. */
export const stylesOf = (mode: TryMode): ReadonlyArray<"actual" | "redactado"> => (mode === "los_dos" ? ["actual", "redactado"] : [mode]);
export const withStyle = (scenario: TryScenario, style: "actual" | "redactado"): TryScenario => (style === "redactado" ? { ...scenario, replyStyle: "redactado" } : scenario);

export type TryCoverage = { type: "sin_contestar" } | { type: "particular" } | { type: "obra_social"; insurerId: string };

export interface TryScenario {
  /** Con qué servicio se ubica lo que escribe el cliente en esta prueba (15/12 y 17/12). Sin el campo, la geolocalización está apagada. */
  geolocation?: GeoProvider;
  /** Cómo contesta las consultas informativas en esta prueba (17/12). Sin el campo, el modo actual. */
  replyStyle?: "redactado";
  kind: TryKind;
  /** La sucursal de la conversación. Obligatoria con retiro; no va con envío. */
  branchId: string | null;
  coverage: TryCoverage;
  /** Lo que el cliente escribió como pedido en el menú. Solo con envío o retiro. */
  order: string | null;
  /**
   * Esperando operador (12/12): el menú cerró hace más de 15 minutos y nadie tomó el pedido. Solo
   * con envío o retiro. El recorrido del menú queda ese rato antes de empezar la prueba.
   */
  waiting?: boolean;
}

export type TryAttachment = "image" | "file";

export interface TryChatMessage {
  from: "cliente" | "agente";
  text: string | null;
  attachment: TryAttachment | null;
  /** Cuándo se escribió, en milisegundos. */
  at: number;
}

export interface TryRequest {
  /** Cuándo empezó la prueba, en milisegundos. */
  startedAt: number;
  scenario: TryScenario;
  messages: TryChatMessage[];
  /**
   * La ficha del pedido como la devolvió el servidor en el mensaje anterior. Así cada mensaje se
   * lee una sola vez, como en una conversación real. `null`: no hay; se lee la conversación entera.
   */
  form: OrderForm | null;
  /**
   * Cuánto se adelantó el reloj de la prueba, en milisegundos. No hay reloj real que esperar: la
   * pantalla lo adelanta de a 15 minutos, y la hora de la decisión es la del servidor más esto.
   */
  advancedMs: number;
  /** Se decide sin un mensaje nuevo del cliente: pasó el tiempo. */
  tick: boolean;
}

/** Cuánto adelanta el reloj cada vez el control de la pantalla. */
export const CLOCK_STEP_MS = WAIT_MINUTES * 60_000;

/** Lo que se puede elegir en la situación de partida: sale del conocimiento vigente. */
export interface TryOptions {
  branches: ReadonlyArray<{ id: string; name: string }>;
  insurers: ReadonlyArray<{ id: string; name: string }>;
}

export const MAX_CHAT_MESSAGES = 30;
export const MAX_MESSAGE_CHARS = 1000;
/** Una prueba dura, como mucho, un día. */
export const MAX_SESSION_MS = 24 * 60 * 60 * 1000;
/** La pantalla usa la hora del servidor (la recibe al cargar), así que la diferencia es de segundos. */
const CLOCK_SLACK_MS = 60_000;

export type ParseFailure =
  | "invalid"
  /** La prueba empezó hace más de un día: hay que empezar otra. */
  | "expired"
  /** Demasiados mensajes: hay que empezar otra. */
  | "too_long";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const onlyKeys = (o: Record<string, unknown>, keys: readonly string[]) => Object.keys(o).every((k) => keys.includes(k));
const text = (v: unknown): string | null | undefined =>
  v === null || v === undefined ? null : typeof v === "string" && v.length <= MAX_MESSAGE_CHARS ? (v.trim() === "" ? null : v) : undefined;
const time = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

function parseScenario(v: unknown, options: TryOptions): TryScenario | null {
  if (!isObject(v) || !onlyKeys(v, ["kind", "branchId", "coverage", "order", "waiting", "geolocation", "replyStyle"])) return null;
  if (v.replyStyle !== undefined && v.replyStyle !== "redactado") return null;
  const replyStyle = v.replyStyle === "redactado" ? { replyStyle: "redactado" as const } : {};
  if (v.waiting !== undefined && typeof v.waiting !== "boolean") return null;
  // Una pantalla abierta de antes manda sí o no: era Google.
  const provider = v.geolocation === true ? "google" as const : GEO_PROVIDERS.find((p) => p === v.geolocation);
  if (v.geolocation !== undefined && v.geolocation !== false && provider === undefined) return null;
  const geolocation = provider === undefined ? {} : { geolocation: provider };
  const waiting = v.waiting === true;
  const kind = TRY_KINDS.find((k) => k === v.kind);
  if (!kind) return null;
  const branchId = v.branchId === null || v.branchId === undefined ? null : v.branchId;
  if (branchId !== null && (typeof branchId !== "string" || !options.branches.some((b) => b.id === branchId))) return null;
  if (kind === "retiro" && branchId === null) return null;
  if (kind === "envio" && branchId !== null) return null;
  const c = v.coverage;
  if (!isObject(c)) return null;
  let coverage: TryCoverage;
  if (c.type === "sin_contestar" && onlyKeys(c, ["type"])) coverage = { type: "sin_contestar" };
  else if (c.type === "particular" && onlyKeys(c, ["type"])) coverage = { type: "particular" };
  else if (c.type === "obra_social" && onlyKeys(c, ["type", "insurerId"]) && typeof c.insurerId === "string" && options.insurers.some((i) => i.id === c.insurerId)) {
    coverage = { type: "obra_social", insurerId: c.insurerId };
  } else return null;
  const order = text(v.order);
  if (order === undefined) return null;
  if (kind === "nueva") {
    // En una conversación nueva no hubo menú: no hay pedido ni cobertura contestada.
    if (order !== null || coverage.type !== "sin_contestar" || waiting) return null;
  } else if (order === null) return null;
  return { kind, branchId, coverage, order, waiting, ...geolocation, ...replyStyle };
}

export function parseTryRequest(body: unknown, options: TryOptions, now: Date): { ok: true; request: TryRequest } | { ok: false; code: ParseFailure } {
  const invalid = { ok: false, code: "invalid" } as const;
  if (!isObject(body) || !onlyKeys(body, ["startedAt", "scenario", "messages", "form", "advancedMs", "tick"])) return invalid;
  const advancedMs = body.advancedMs === undefined ? 0 : body.advancedMs;
  // El reloj se adelanta de a 15 minutos, y la prueba dura un día como mucho, entre el tiempo real y el adelantado.
  if (typeof advancedMs !== "number" || !Number.isSafeInteger(advancedMs) || advancedMs < 0 || advancedMs > MAX_SESSION_MS || advancedMs % CLOCK_STEP_MS !== 0) return invalid;
  if (body.tick !== undefined && typeof body.tick !== "boolean") return invalid;
  const tick = body.tick === true;
  // La hora de la prueba: la del servidor más lo que se adelantó el reloj.
  const clock = now.getTime() + advancedMs;
  // La ficha vuelve de la pantalla: se acepta solo con la forma exacta de una ficha.
  const form = body.form === undefined || body.form === null ? null : parseOrderForm(body.form);
  if (form === null && body.form !== undefined && body.form !== null) return invalid;
  if (!time(body.startedAt) || body.startedAt > now.getTime() + CLOCK_SLACK_MS) return invalid;
  // La hora que vale es la del servidor: lo que viene apenas adelantado (un reloj corrido) se
  // trae a ahora. El orden de los mensajes no cambia.
  const clamp = (at: number) => Math.min(at, clock);
  const startedAt = clamp(body.startedAt);
  if (startedAt < now.getTime() - MAX_SESSION_MS) return { ok: false, code: "expired" };
  if (clock - startedAt > MAX_SESSION_MS) return invalid;
  const scenario = parseScenario(body.scenario, options);
  if (!scenario || !Array.isArray(body.messages)) return invalid;
  if (body.messages.length > MAX_CHAT_MESSAGES) return { ok: false, code: "too_long" };
  const messages: TryChatMessage[] = [];
  let last = body.startedAt;
  for (const m of body.messages as unknown[]) {
    if (!isObject(m) || !onlyKeys(m, ["from", "text", "attachment", "at"])) return invalid;
    if (m.from !== "cliente" && m.from !== "agente") return invalid;
    const body_ = text(m.text);
    if (body_ === undefined) return invalid;
    const attachment = m.attachment === null || m.attachment === undefined ? null : m.attachment === "image" || m.attachment === "file" ? m.attachment : undefined;
    if (attachment === undefined) return invalid;
    // El agente solo escribe texto. El cliente, texto, un adjunto o las dos cosas.
    if (m.from === "agente" ? body_ === null || attachment !== null : body_ === null && attachment === null) return invalid;
    if (!time(m.at) || m.at < last || m.at > clock + CLOCK_SLACK_MS) return invalid;
    last = m.at;
    messages.push({ from: m.from, text: body_, attachment, at: clamp(m.at) });
  }
  // Se decide al llegar un mensaje del cliente. Sin mensajes, solo si hubo menú: se decide al cierre del menú.
  // Cuando pasa el tiempo (`tick`) se decide sin mensaje nuevo: alcanza con que haya una conversación.
  if (messages.length === 0 ? scenario.kind === "nueva" : !tick && messages[messages.length - 1].from !== "cliente") return invalid;
  return { ok: true, request: { startedAt, scenario, messages, form, advancedMs, tick } };
}

/** Un archivo elegido en la pantalla. Vive en el navegador: nada de esto viaja. */
export interface LocalFile { name: string; kind: TryAttachment; previewUrl: string | null }
/** Un mensaje del chat como lo tiene la pantalla. */
export type ChatEntry =
  | { type: "cliente"; text: string | null; file: LocalFile | null; at: number }
  | { type: "agente"; text: string; at: number };

/**
 * Lo que la pantalla le manda al servidor. De un archivo adjunto viaja solo si es una imagen o
 * un archivo: ni el contenido, ni el nombre, ni la vista previa.
 */
export function chatPayload(
  startedAt: number, scenario: TryScenario, entries: ReadonlyArray<ChatEntry | { type: "turno"; turn?: { form: OrderForm | null } } | { type: "reloj"; minutes: number }>,
  advancedMs = 0, tick = false,
): TryRequest {
  const messages: TryChatMessage[] = [];
  // La ficha es la del último turno que contestó el servidor.
  let form: OrderForm | null = null;
  for (const e of entries) {
    if (e.type === "turno") form = e.turn?.form ?? form;
    else if (e.type === "cliente") messages.push({ from: "cliente", text: e.text, attachment: e.file ? e.file.kind : null, at: e.at });
    else if (e.type === "agente") messages.push({ from: "agente", text: e.text, attachment: null, at: e.at });
  }
  return { startedAt, scenario, messages, form, advancedMs, tick };
}

export const MENU_TEXTS = {
  askOrder: "¿Qué necesitás?",
  askCoverage: `¿Tenés ${MENU_ORDER_FLOW_FRAGMENT} particular?`,
  askMode: "¿Cómo lo recibís?",
  askBranch: "¿En qué sucursal lo retirás?",
  closing: `${MENU_CLOSING_PREFIX} En breve te atiende una persona`,
} as const;

/** El recorrido del menú que hubo antes de la prueba, con sus minutos (negativos: antes de empezar). */
export function presetMessages(scenario: TryScenario, options: TryOptions): SimMessage[] {
  if (scenario.kind === "nueva") return [];
  const menu = (text: string): Omit<SimMessage, "minute"> => ({ from: "menu", text });
  const customer = (text: string): Omit<SimMessage, "minute"> => ({ from: "cliente", text });
  const steps: Omit<SimMessage, "minute">[] = [customer(MENU_ORDER_OPTION), menu(MENU_TEXTS.askOrder), customer(scenario.order ?? "")];
  if (scenario.coverage.type !== "sin_contestar") {
    const insurerId = scenario.coverage.type === "obra_social" ? scenario.coverage.insurerId : null;
    const insurer = options.insurers.find((i) => i.id === insurerId);
    steps.push(menu(MENU_TEXTS.askCoverage), customer(insurer ? `Tengo ${insurer.name}` : "Particular"));
  }
  steps.push(menu(MENU_TEXTS.askMode));
  if (scenario.kind === "envio") steps.push(customer(HOME_DELIVERY_OPTION));
  else {
    const branch = options.branches.find((b) => b.id === scenario.branchId);
    steps.push(customer(PICKUP_OPTION), menu(MENU_TEXTS.askBranch), customer(branch?.name ?? ""));
  }
  steps.push(menu(MENU_TEXTS.closing));
  // Un minuto entre paso y paso; el cierre, un minuto antes de empezar la prueba. "Esperando
  // operador": todo el recorrido, 15 minutos antes.
  const shift = scenario.waiting ? WAIT_MINUTES : 0;
  return steps.map((s, i) => ({ ...s, minute: i - steps.length - shift }));
}

/** La conversación entera, como la espera el motor del simulador. La hora base es el comienzo de la prueba. */
export function buildTryConversation(request: TryRequest, options: TryOptions, now: Date): { base: Date; messages: SimMessage[]; state: SimState } {
  const { scenario, startedAt } = request;
  const minute = (at: number) => (at - startedAt) / 60_000;
  const chat: SimMessage[] = request.messages.map((m) => ({ from: m.from, minute: minute(m.at), text: m.text, ...(m.attachment ? { attachment: m.attachment } : {}) }));
  const newest = request.messages.length > 0 ? request.messages[request.messages.length - 1].at : startedAt;
  return {
    base: new Date(startedAt),
    messages: [...presetMessages(scenario, options), ...chat],
    state: {
      branchId: scenario.branchId,
      orderMode: scenario.kind === "envio" ? "delivery" : scenario.kind === "retiro" ? "pickup" : null,
      // La hora de la decisión nunca es anterior al último mensaje.
      nowMinute: minute(Math.max(now.getTime() + request.advancedMs, newest)),
      // Pasó el tiempo: se decide sin mensaje nuevo, y sin llamar al modelo por lo que ya se decidió.
      ...(request.tick ? { clock: true } : {}),
      ...(scenario.geolocation === undefined ? {} : { geolocation: scenario.geolocation }),
      ...(scenario.replyStyle === undefined ? {} : { replyStyle: scenario.replyStyle }),
    },
  };
}
