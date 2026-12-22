/**
 * Motor del simulador: arma la foto de una conversación a partir de un caso, corre la decisión
 * y, si corresponde, el resumen del pedido, y compara con lo que el caso espera.
 *
 * No usa la red ni la base. Los modelos son el de reglas o uno guionado: acá no se importa el
 * adaptador del modelo real, y una prueba lo comprueba.
 *
 * No escribe en ningún registro: devuelve datos, y quien lo llama decide qué mostrar.
 */
import type { Decision } from "../core/decide";
import { decideWithOrder, type OrderOutcome } from "../core/order-agent";
import type { GeoClient } from "../core/geo";
import { scriptedGeoClient, type GeoCall, type GeoScript } from "../geo/scripted";
import { hasOrder, type OrderForm } from "../core/order-form";
import type { AgentModel, KnowledgeSource, ModelTask } from "../core/model";
import { renderOrderNote, type OrderSummaryResult } from "../core/order-summary";
import { PLACEHOLDER_KINDS, PLACEHOLDER_LABELS, readSafeText, type PiiCounts } from "../core/pii-filter";
import { DEFAULT_PRESCRIPTION_DOMAINS } from "../core/gate-patterns";
import type { AgentMode, AttachmentKind, ConversationSnapshot, GeoProvider, MessageAuthor, OrderMode, SnapshotMessage } from "../core/types";
import { rulesModel } from "../model/rules";
import { scriptedModel, type Script } from "../model/scripted";

export type SimAuthor = "cliente" | "menu" | "operador" | "agente" | "desconocido";

export interface SimMessage {
  from: SimAuthor;
  /** Minutos desde la hora base del caso. */
  minute: number;
  text: string | null;
  attachment?: AttachmentKind;
  /** Nota interna: el cliente no la ve. */
  note?: boolean;
}

export interface SimState {
  status?: "open" | "pending" | "resolved";
  assignee?: "nadie" | "persona" | "desconocido";
  labels?: string[];
  /** Minutos desde la hora base. Por defecto, una hora después. */
  nowMinute?: number;
  /** Se decide porque pasó el tiempo, no por un mensaje nuevo. */
  clock?: boolean;
  /** Dónde empieza el tramo, en minutos desde la hora base. `null`: no se sabe. */
  segmentMinute?: number | null;
  branchId?: string | null;
  orderMode?: OrderMode | null;
  mode?: AgentMode;
  enabledTopics?: string[];
  masterSwitch?: boolean;
  /** La conversación es de otro inbox, fuera del alcance del agente. */
  outOfScope?: boolean;
  errorFlagged?: boolean;
  unconfirmedAgentSend?: boolean;
  /** El interruptor de la geolocalización. Por defecto, apagada. */
  geolocation?: GeoProvider;
  /** Los tres interruptores de la geolocalización. Sin el campo, todo lo que hace `geolocation`. */
  geoUses?: { nearness: boolean; zone: boolean; fare: boolean };
  /** Cómo contesta las consultas informativas. Sin el campo, como siempre. */
  replyStyle?: "redactado";
  /** Como en producción (22/12): un tema apagado pasa a una persona, sin sugerencia. Sin el campo, como Probar. */
  draftOnlyEnabledTopics?: boolean;
  contactNames?: string[];
}

export interface SimExpect {
  action: Decision["action"];
  reason: Decision["reason"];
  /** La compuerta que frenó. Sin el campo no se compara. */
  gate?: number | null;
  topic?: string | null;
  /** Si la conversación queda marcada para una persona. Sin el campo no se compara. */
  needsHuman?: boolean;
  /** Si la conversación queda como prioridad para el operador. Sin el campo no se compara. */
  priority?: boolean;
  /** Claves del conocimiento que la decisión tiene que citar. */
  cites?: string[];
  /** Fragmentos que tienen que estar en el texto para el cliente. */
  textIncludes?: string[];
  /** El texto para el cliente, entero. */
  exactText?: string;
  /** `true`: no puede haber texto para el cliente. */
  noText?: boolean;
  /** Fragmentos que no pueden estar en el texto para el cliente. */
  textExcludes?: string[];
  /** Fragmentos que no pueden aparecer en el texto, en la nota, en las claves citadas ni en lo que recibe el modelo. */
  forbidden?: string[];
  /** Fragmentos que el modelo no puede recibir, aunque el código los ponga en la respuesta (las condiciones de una promoción). */
  modelNeverSees?: string[];
  /** Cuántas veces se llama al modelo, entre la decisión y el resumen. */
  modelCalls?: number;
  /** Datos que reemplazó el filtro, por tipo. Solo se comparan los tipos que se nombran. */
  replaced?: Record<string, number>;
  /**
   * El resumen del pedido. "none": no corresponde. Un motivo: por qué no salió. Una lista: los
   * ítems, cada uno "producto | cantidad" (con "?" si falta confirmar).
   */
  summary?: "none" | { reason: string } | { items: string[]; noteIncludes?: string[]; needsHuman?: boolean };
  /**
   * La ficha del pedido (rama 3). "none": no hay pedido. Si no: su estado, sus ítems (cada uno
   * "producto | cantidad", con "?" si falta confirmar y "(quitado)" si el cliente lo sacó),
   * fragmentos de su nota, y el aviso para el operador (`null`: no tiene que haber aviso).
   */
  order?: "none" | { status?: string; items?: string[]; noteIncludes?: string[]; noteExcludes?: string[]; notice?: string | null };
  /** Los textos que salieron al servicio de mapas, en orden: exactamente esos. Sin el campo no se compara. */
  geoSent?: string[];
  /** Cuántas distancias en auto se pidieron. */
  geoRoutes?: number;
}

export interface SimCase {
  name: string;
  /** De qué grupo es, para leer la lista. */
  group: string;
  /** Qué conocimiento usa, por nombre (cases.ts). */
  knowledge?: string;
  /** La hora base del caso (minuto 0), en ISO. Sin esto, la del conjunto. */
  base?: string;
  state?: SimState;
  /** En dos pasos: primero la conversación hasta ese mensaje (sin incluirlo), y el resto con la ficha que quedó. */
  priorUpTo?: number;
  messages: SimMessage[];
  /** Un modelo guionado. Sin esto, el modelo por reglas. */
  script?: Script;
  /** Un servicio de mapas guionado. Sin esto, no hay servicio de mapas. */
  geo?: GeoScript;
  expect: SimExpect;
}

export interface SimKnowledge {
  source: KnowledgeSource | null;
  branchNames: Readonly<Record<string, string>>;
}

export interface SimOptions {
  /** La hora base: el minuto 0 de los mensajes. */
  base: Date;
  /** La ficha del pedido como quedó en el paso anterior, si la conversación se decide turno por turno. */
  priorForm?: OrderForm | null;
}

export interface ModelCall { task: ModelTask; received: string[] }

export interface SimResult {
  decision: Decision;
  /** El resumen del pedido que cerró el menú. `null` si en esta vuelta no se leyó ningún cierre. */
  summary: OrderSummaryResult | null;
  note: string | null;
  /** Lo que recibió el modelo en cada llamada: ya pasó por el filtro. */
  modelCalls: ModelCall[];
  /** La ficha del pedido, sus cambios, su nota y el aviso para el operador. */
  order: OrderOutcome;
  /** Lo que se le pidió al servicio de mapas. */
  geoCalls: GeoCall[];
}

const AUTHOR: Record<SimAuthor, MessageAuthor> = { cliente: "customer", menu: "bot", operador: "operator", agente: "agent", desconocido: "unknown" };
const SCOPE = { provider: "simulador", accountId: "cuenta-1", inboxId: "inbox-1", channel: "whatsapp" };
export const DEFAULT_TOPICS = ["horarios", "promociones", "obras_sociales", "envios", "retiro", "servicios", "tienda_online", "medios_de_pago", "pedidos_y_pagos", "atencion_por_chat", "sucursales"];

export function buildSnapshot(messages: readonly SimMessage[], state: SimState, base: Date): ConversationSnapshot {
  const at = (minute: number) => new Date(base.getTime() + minute * 60_000);
  const list: SnapshotMessage[] = messages.map((m, i) => ({
    id: `m${i + 1}`, author: AUTHOR[m.from], isInternalNote: m.note === true, at: at(m.minute), text: m.text, attachment: m.attachment ?? null,
  }));
  const segment = state.segmentMinute === undefined ? -600 : state.segmentMinute;
  return {
    ref: { ...SCOPE, inboxId: state.outOfScope ? "otro-inbox" : SCOPE.inboxId, conversationId: "conv-simulada" },
    status: state.status ?? "open",
    assignee: state.assignee === "persona" ? { kind: "human", id: "op-simulado" } : state.assignee === "desconocido" ? ({ kind: "unknown" } as never) : { kind: "none" },
    // Copias: quien pidió la simulación puede seguir tocando sus listas.
    labels: [...(state.labels ?? [])],
    messages: list,
    triggerMessageId: list[list.length - 1]?.id ?? "no-existe",
    now: at(state.nowMinute ?? 60),
    ...(state.clock === true ? { clock: true } : {}),
    segmentStartAt: segment === null ? null : at(segment),
    pending: { unconfirmedAgentSend: state.unconfirmedAgentSend === true, errorFlagged: state.errorFlagged === true },
    masterSwitch: state.masterSwitch ?? true,
    config: { mode: state.mode ?? "reply", enabledTopics: [...(state.enabledTopics ?? DEFAULT_TOPICS)], scopes: [{ ...SCOPE }], prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS, ...(state.geolocation === undefined ? {} : { geolocation: state.geolocation }), ...(state.geoUses === undefined ? {} : { geoUses: { ...state.geoUses } }), ...(state.replyStyle === "redactado" ? { replyStyle: "redactado" as const } : {}), ...(state.draftOnlyEnabledTopics === true ? { draftOnlyEnabledTopics: true } : {}) },
    branchId: state.branchId === undefined ? null : state.branchId,
    orderMode: state.orderMode ?? null,
    contactNames: [...(state.contactNames ?? [])],
  };
}

/** Envuelve un modelo para anotar qué recibió en cada llamada. */
function recording(model: AgentModel, calls: ModelCall[]): AgentModel {
  const texts = (input: { messages?: readonly { text: unknown }[]; text?: unknown; entries?: readonly { key: string; fields: Readonly<Record<string, unknown>> }[]; facts?: readonly { id: string; fields: Readonly<Record<string, unknown>> }[] }) => [
    ...(input.messages ?? []).map((m) => readSafeText(m.text as never)),
    ...(input.text === undefined ? [] : [readSafeText(input.text as never)]),
    // De una entrada le llegan la clave (un número de orden) y los campos.
    ...(input.entries ?? []).flatMap((e) => [e.key, ...Object.values(e.fields).map((f) => readSafeText(f as never))]),
    ...(input.facts ?? []).flatMap((e) => [e.id, ...Object.values(e.fields).map((f) => readSafeText(f as never))]),
  ];
  const wrap = <I extends object, O>(task: ModelTask, fn: (input: I) => Promise<O>) => (input: I) => {
    calls.push({ task, received: texts(input as never) });
    return fn(input);
  };
  return {
    classify: wrap("classify", (i: Parameters<AgentModel["classify"]>[0]) => model.classify(i)),
    draft: wrap("draft", (i: Parameters<AgentModel["draft"]>[0]) => model.draft(i)),
    verify: wrap("verify", (i: Parameters<AgentModel["verify"]>[0]) => model.verify(i)),
    extract: wrap("extract", (i: Parameters<AgentModel["extract"]>[0]) => model.extract(i)),
    ...(model.understand ? { understand: wrap("understand", model.understand.bind(model)) } : {}),
    ...(model.compose ? { compose: wrap("compose", model.compose.bind(model)) } : {}),
  };
}

/**
 * Corre la decisión y, si corresponde, el resumen del pedido sobre una foto, con el modelo que
 * se le pase. Es el camino que comparten el simulador (modelo de reglas o guionado) y la página
 * Probar (el modelo real, que arma quien llama: este archivo no lo importa).
 */
export async function runSnapshot(snapshot: ConversationSnapshot, knowledge: SimKnowledge, model: AgentModel, priorForm: OrderForm | null = null, maps: { client: GeoClient; calls: GeoCall[] } | null = null): Promise<SimResult> {
  // Una foto no trae mensajes del futuro: un caso así pasaría por el motivo equivocado.
  if (snapshot.messages.some((m) => m.at > snapshot.now)) throw new Error("un mensaje es posterior a la hora de la simulación");
  // El conocimiento es el de este momento, para la decisión, el resumen y la nota.
  const source = knowledge.source;
  const branchNames = { ...knowledge.branchNames };
  const modelCalls: ModelCall[] = [];
  const deps = { model: recording(model, modelCalls), knowledge: source, branchNames, ...(maps === null ? {} : { geo: maps.client }) };
  // La decisión con la ficha del pedido (rama 3). `priorForm`: la ficha como quedó la vez anterior;
  // sin ella se lee la conversación entera, que es lo que hace un caso del simulador.
  const { decision, order } = await decideWithOrder(snapshot, deps, priorForm);
  // El resumen es el del pedido que cerró el menú, que se arma una vez, al leer el cierre. Un
  // pedido escrito suelto ya no tiene un resumen aparte: está en la ficha.
  const summary = order.summary;
  const note = summary?.ok ? renderOrderNote(summary.summary, { knowledge: source, branchNames }) : null;
  return { decision, summary, note, modelCalls, order, geoCalls: maps?.calls ?? [] };
}

export async function simulate(
  input: { messages: readonly SimMessage[]; state?: SimState; script?: Script; geo?: GeoScript; priorUpTo?: number }, knowledge: SimKnowledge, options: SimOptions,
): Promise<SimResult> {
  // En dos pasos (18/12): primero la conversación hasta ese mensaje, y lo que sigue se decide con la ficha que quedó, como pasa turno por turno.
  if (input.priorUpTo !== undefined && options.priorForm === undefined) {
    const first = await simulate({ ...input, messages: input.messages.slice(0, input.priorUpTo), priorUpTo: undefined }, knowledge, options);
    return simulate({ ...input, priorUpTo: undefined }, knowledge, { ...options, priorForm: first.order.form });
  }
  const snapshot = buildSnapshot(input.messages, input.state ?? {}, options.base);
  // Solo el modelo guionado o el de reglas: acá no entra ningún otro.
  return runSnapshot(snapshot, knowledge, input.script ? scriptedModel(input.script) : rulesModel(), options.priorForm ?? null, input.geo ? scriptedGeoClient(input.geo) : null);
}

/** Lo que reemplazó el filtro: el de la decisión, o el del resumen si la decisión no llegó a filtrar. */
export function replacedCounts(result: SimResult): PiiCounts | null {
  return result.decision.replaced ?? (result.summary?.ok ? result.summary.summary.replaced : null) ?? result.order.replaced;
}

const show = (field: { status: string; value?: unknown }) => (field.status === "ok" ? String(field.value) : "?");

/** Los ítems del resumen como los escribe un caso: "producto | cantidad". */
export function summaryItems(result: OrderSummaryResult): string[] {
  return result.ok ? result.summary.items.map((i) => `${show(i.product)} | ${show(i.quantity)}`) : [];
}

/** Los ítems de la ficha, uno por línea: "producto | cantidad". */
export function formItems(form: OrderForm): string[] {
  return form.items.map((i) => `${i.product} | ${i.quantity.value ?? "?"}${i.status === "quitado" ? " (quitado)" : i.status === "a_confirmar" ? " (a confirmar)" : ""}`);
}

/** En qué se aparta el resultado de lo que el caso espera. Lista vacía: coincide. */
export function compare(expect: SimExpect, result: SimResult): string[] {
  const { decision, summary, note, modelCalls } = result;
  const diffs: string[] = [];
  const same = (what: string, got: unknown, wanted: unknown) => {
    if (JSON.stringify(got) !== JSON.stringify(wanted)) diffs.push(`${what}: se esperaba ${JSON.stringify(wanted)} y salió ${JSON.stringify(got)}`);
  };
  same("decisión", decision.action, expect.action);
  same("motivo", decision.reason, expect.reason);
  if ("gate" in expect) same("compuerta", decision.gate, expect.gate);
  if ("topic" in expect) same("tema", decision.topic, expect.topic);
  if (expect.needsHuman !== undefined) same("pasa a una persona", decision.needsHuman, expect.needsHuman);
  if (expect.priority !== undefined) same("prioridad", decision.priority, expect.priority);
  for (const key of expect.cites ?? []) if (!decision.usedKeys.includes(key)) diffs.push(`no cita ${key}`);
  for (const piece of expect.textIncludes ?? []) if (!(decision.text ?? "").includes(piece)) diffs.push(`el texto no dice "${piece}"`);
  for (const piece of expect.textExcludes ?? []) if ((decision.text ?? "").toLowerCase().includes(piece.toLowerCase())) diffs.push(`el texto dice "${piece}"`);
  if (expect.exactText !== undefined) same("texto", decision.text, expect.exactText);
  if (expect.noText && decision.text !== null) diffs.push("hay un texto para el cliente y no tenía que haberlo");
  if (expect.modelCalls !== undefined) same("llamadas al modelo", modelCalls.length, expect.modelCalls);
  const replaced = replacedCounts(result) as Record<string, number> | null;
  for (const [kind, count] of Object.entries(expect.replaced ?? {})) same(`reemplazos ${kind}`, replaced?.[kind] ?? 0, count);

  const seen = [decision.text ?? "", note ?? "", ...decision.usedKeys, ...modelCalls.flatMap((c) => c.received)].join(" | ").toLowerCase();
  const { form } = result.order;
  if (expect.order === "none") {
    if (hasOrder(form)) diffs.push("hay una ficha de pedido y no correspondía");
  } else if (expect.order) {
    if (!hasOrder(form) && result.order.note === null) diffs.push("no hay ficha de pedido");
    if (expect.order.status !== undefined) same("estado de la ficha", form.status, expect.order.status);
    if (expect.order.items !== undefined) same("ítems de la ficha", formItems(form), expect.order.items);
    for (const piece of expect.order.noteIncludes ?? []) if (!(result.order.note ?? "").includes(piece)) diffs.push(`la ficha no dice "${piece}"`);
    for (const piece of expect.order.noteExcludes ?? []) if ((result.order.note ?? "").toLowerCase().includes(piece.toLowerCase())) diffs.push(`la ficha dice "${piece}"`);
    if ("notice" in expect.order) same("aviso para el operador", result.order.notice, expect.order.notice);
  }
  if (expect.geoSent !== undefined) same("lo que salió al servicio de mapas", result.geoCalls.flatMap((call) => (call.kind === "locate" ? [call.text] : [])), expect.geoSent);
  if (expect.geoRoutes !== undefined) same("distancias en auto pedidas", result.geoCalls.filter((call) => call.kind === "route").length, expect.geoRoutes);
  for (const piece of expect.forbidden ?? []) if (seen.includes(piece.toLowerCase())) diffs.push(`aparece "${piece}", que no podía aparecer`);

  const received = modelCalls.flatMap((c) => c.received).join(" | ").toLowerCase();
  for (const piece of expect.modelNeverSees ?? []) if (received.includes(piece.toLowerCase())) diffs.push(`el modelo recibió "${piece}"`);

  if (expect.summary === "none") {
    if (summary !== null && summary.ok) diffs.push("salió un resumen de pedido y no correspondía");
  } else if (expect.summary && "reason" in expect.summary) {
    same("resumen", summary === null ? "sin permiso" : summary.ok ? "ok" : summary.reason, expect.summary.reason);
  } else if (expect.summary) {
    if (summary === null || !summary.ok) diffs.push(`no salió el resumen de pedido (${summary === null ? "la decisión no lo deja" : summary.reason})`);
    else {
      same("ítems del resumen", summaryItems(summary), expect.summary.items);
      if (expect.summary.needsHuman !== undefined) same("resumen para revisar", summary.summary.needsHuman, expect.summary.needsHuman);
      for (const piece of expect.summary.noteIncludes ?? []) if (!(note ?? "").includes(piece)) diffs.push(`la nota no dice "${piece}"`);
    }
  }
  return diffs;
}

export interface FormatOptions {
  /** Mostrar lo que recibió el modelo. En una sesión libre puede traer un nombre o una dirección que el filtro no vio. */
  showModelInput: boolean;
  /** Mostrar la nota del resumen del pedido: lleva fragmentos de lo que escribió el cliente. */
  showNote: boolean;
}

/** El resultado, en líneas para la terminal. No incluye el texto del cliente salvo que se pida la nota o lo que recibió el modelo. */
export function formatResult(result: SimResult, options: FormatOptions): string[] {
  const { decision, summary, note, modelCalls } = result;
  const lines = [
    `decisión:   ${decision.action}${decision.needsHuman ? " (pasa a una persona)" : ""}${decision.priority ? " (prioridad)" : ""}`,
    `motivo:     ${decision.reason}`,
    `compuerta:  ${decision.gate ?? "ninguna"}`,
    `tema:       ${decision.topic ?? "—"}${decision.intent ? ` (${decision.intent})` : ""}`,
    `texto:      ${decision.text ?? "—"}`,
    `secciones:  ${decision.usedKeys.length > 0 ? decision.usedKeys.join(", ") : "—"}`,
  ];
  const replaced = replacedCounts(result);
  const counts = replaced === null ? null : PLACEHOLDER_KINDS.filter((k) => replaced[k] > 0).map((k) => `${PLACEHOLDER_LABELS[k]} ${replaced[k]}`);
  // Un resumen que no salió no informa cuánto reemplazó el filtro, pero el filtro pudo haber corrido.
  const ranForSummary = summary !== null && !summary.ok && summary.reason !== "NOT_DUE" && summary.reason !== "INVALID_SNAPSHOT";
  lines.push(`filtro:     ${counts === null ? (ranForSummary ? "corrió para el resumen (sin conteo)" : "no corrió") : counts.length > 0 ? counts.join(", ") : "no reemplazó nada"}`);
  if (decision.leakCodes.length > 0) lines.push(`control:    frenó por ${decision.leakCodes.join(", ")}`);
  lines.push(`modelo:     ${modelCalls.length > 0 ? modelCalls.map((c) => c.task).join(", ") : "sin llamadas"}`);
  if (summary === null) lines.push("resumen:    no corresponde");
  else if (!summary.ok) lines.push(`resumen:    no salió (${summary.reason})`);
  else {
    const s = summary.summary;
    const facts = [`${s.items.length} ítems`, ...(s.unverifiedItems > 0 ? [`${s.unverifiedItems} sin comprobar`] : []), ...(s.needsHuman ? ["marcado para una persona"] : [])];
    lines.push(`resumen:    salió (${facts.join(", ")})`);
    if (options.showNote) lines.push(...(note ?? "").split(/\r?\n/).map((l) => `  ${l}`));
  }
  const { form } = result.order;
  if (!hasOrder(form)) lines.push("ficha:      sin pedido");
  else {
    lines.push(`ficha:      ${form.status} (${form.items.length} ítems${result.order.notice !== null ? ", con aviso para el operador" : ""})`);
    // La ficha y el aviso llevan lo que escribió el cliente: se muestran solo si se pide la nota.
    if (options.showNote) lines.push(...(result.order.note ?? "").split(/\r?\n/).map((l) => `  ${l}`), ...(result.order.notice ?? "").split(/\r?\n/).filter(Boolean).map((l) => `  ${l}`));
  }
  if (options.showModelInput) {
    lines.push("lo que recibió el modelo:");
    if (modelCalls.length === 0) lines.push("  nada");
    for (const call of modelCalls) lines.push(`  ${call.task}:`, ...call.received.map((t) => `    ${t}`));
  }
  return lines;
}
