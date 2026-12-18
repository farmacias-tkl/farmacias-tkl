/**
 * Página "Agente IA → Probar": procesa un mensaje de la prueba.
 *
 * Es el mismo camino que una conversación real: compuertas, filtro de datos, control final,
 * modelo, reglas sobre el texto y resumen del pedido (order-summary). Lo corre el motor del
 * simulador (sim/runner.ts); acá solo cambia el modelo, que es el real y lo arma quien llama.
 *
 *  - No hay canal: nada de esto le escribe a un cliente ni toca Emozion. Este archivo no importa
 *    ningún adaptador de canal.
 *  - No guarda nada de lo que se escribe. Lo único que queda en la base es el registro de cada
 *    llamada al modelo (sin texto), marcado como prueba.
 *  - No escribe en ningún registro: devuelve datos a quien lo llamó.
 *  - Antes de procesar un mensaje comprueba el tope de gasto del día (budget.ts).
 *
 * Lo que devuelve lo ve quien escribió la prueba, que ya vio su propio texto. Lo que recibió el
 * modelo se devuelve solo si el control final no le encontró nada con forma de dato.
 */
import { leakCodes, type LeakCode } from "../core/final-check";
import type { AgentModel } from "../core/model";
import type { GeoClient } from "../core/geo";
import type { GeoProvider } from "../core/types";
import { withOrderForm } from "../core/order-agent";
import { hasOrder, type OrderForm } from "../core/order-form";
import { revalidate, type Revalidation } from "../core/revalidate";
import { runTurn } from "../core/turn";
import { PLACEHOLDER_KINDS, PLACEHOLDER_LABELS } from "../core/pii-filter";
import { ASSISTANT_IDENTITY_PREFIX } from "../core/tone-rules";
import { buildSnapshot, replacedCounts, runSnapshot, type SimKnowledge, type SimResult } from "../sim/runner";
import { modelCallRow, type ModelCallRecord, type ModelCallRecorder } from "../usage/record";
import { tryBudget, type TryBudget, type TrySpend } from "./budget";
import { ACTION_LABELS, REASON_LABELS, SECOND_READING_LABELS, SUMMARY_REASON_LABELS, placeLabel } from "./display";
import { ruleHint } from "../core/redacted-rules";
import { buildTryConversation, parseTryRequest, type ParseFailure, type TryOptions } from "./scenario";

export interface TryModelCall {
  task: string;
  model: string;
  ok: boolean;
  inputTokens: number;
  outputTokens: number;
  /** `null`: la llamada falló sin informar cuánto consumió, o el modelo no tiene precio. */
  costMicroUsd: number | null;
  ms: number;
}

export interface TryTurn {
  action: string;
  actionLabel: string;
  reason: string;
  reasonLabel: string;
  /** La compuerta que frenó, si alguna. */
  gate: number | null;
  needsHuman: boolean;
  /** La conversación queda como prioridad para el operador (reclamo, urgencia o un cliente que insiste). */
  priority: boolean;
  topic: string | null;
  intent: string | null;
  /** Lo que le llegaría al cliente: la respuesta, o el aviso que acompaña a una derivación. `null` si el agente no le escribe. */
  reply: string | null;
  /** Los servicios y el lugar que eligió el modelo al clasificar, de las listas de la planilla. `null`: no llegó a elegir. */
  choice: { services: string[]; place: string | null } | null;
  /** La sucursal con la que se contestó. */
  branch: string | null;
  /** Por qué hubo que decidir de nuevo en el mismo turno (cambió la hora, por ejemplo). `null`: alcanzó con una vez. */
  redecided: string | null;
  /** Un freno apareció mientras se armaba: cuál. No se manda nada. */
  expired: string | null;
  /** Lo que quedaría como sugerencia interna, sin mandarse. */
  suggestion: string | null;
  /** Quién escribió ese texto. */
  writtenBy: "codigo" | "modelo" | "modelo_con_comienzo_del_codigo" | null;
  /** Las entradas del conocimiento que respaldan la respuesta. */
  usedKeys: string[];
  knowledgeVersion: number | null;
  failedRule: string | null;
  /** Modo redactado: los textos del modelo que no pasaron una regla, en orden, con la oración y la regla en palabras. Con uno solo, se redactó de nuevo y el segundo pasó. */
  rejections: Array<{ rule: string; ruleText: string; sentence: string | null }>;
  /** Se le pidió al modelo que redacte de nuevo. */
  retried: boolean;
  secondReading: string;
  /** Qué reemplazó el filtro, por tipo. `null`: el filtro no llegó a correr. */
  replaced: Array<{ label: string; count: number }> | null;
  /** Qué formas de dato encontró el control final. */
  stopped: LeakCode[];
  /** La nota que quedaría para el operador: la ficha del pedido. */
  note: string | null;
  /** Por qué no hay nota, si no la hay; o qué le falta, si la hay. */
  noteState: string;
  /** El aviso para el operador, si en este mensaje hubo un cambio importante en un pedido ya pasado al equipo. */
  orderNotice: string | null;
  /**
   * La ficha del pedido como quedó. La pantalla la manda de vuelta con el mensaje siguiente. No
   * lleva datos de facturación ni la dirección: solo si llegaron.
   */
  form: OrderForm | null;
  modelCalls: TryModelCall[];
  /** Lo que recibió el modelo en cada llamada. `null`: no se muestra, porque el control final le encontró algo. */
  modelInput: Array<{ task: string; texts: string[] }> | null;
  /** Tareas cuyo pedido no salió por ser más grande que el máximo: no gastaron nada. */
  notSent: string[];
  /** Tareas que no arrancaron porque ya no entraban en el plazo del mensaje: no gastaron nada. */
  outOfTime: string[];
  /** Tareas que el mensaje pidió por segunda vez sin haber decidido de nuevo: el tope del día cuenta una llamada de cada tarea por decisión, y la segunda no sale. */
  repeated: string[];
}

/** Lo que puede tardar una llamada, como mucho (model/client.ts, MODEL_CALL_TIMEOUT_MS; una prueba comprueba que es el mismo). */
export const TRY_CALL_MAX_MS = 12_000;
/**
 * El plazo de un mensaje entero, desde que entra (revisión del 13/12, M8). Una llamada arranca
 * solo si, tardando lo máximo, termina dentro del plazo. Lo que queda hasta los 60 segundos de
 * la función es para registrar, revalidar y derivar.
 */
export const TRY_TURN_BUDGET_MS = 45_000;

export interface TryDeps {
  knowledge: SimKnowledge;
  options: TryOptions;
  /** Arma el modelo con ese registrador. `onNotSent`: avisa de un pedido que no salió por su tamaño. */
  model: (record: ModelCallRecorder, onNotSent: (task: string) => void) => AgentModel;
  /** El conocimiento al terminar, para revalidar. `null`: no se pudo leer. Si falta, es el mismo. */
  reloadKnowledge?: () => Promise<SimKnowledge | null>;
  /** Dónde queda cada llamada (marcada como prueba). */
  record: ModelCallRecorder;
  loadSpend: () => Promise<TrySpend>;
  now: Date;
  /** La hora al terminar, para revalidar la decisión. Si falta, es `now`. */
  clock?: () => Date;
  /** Cuándo entró el pedido a la función: el plazo del mensaje cuenta desde ahí. Si falta, desde `now`. */
  enteredAt?: Date;
  /** El servicio de mapas que elige la prueba. Con la geolocalización apagada no se arma ninguno. */
  geo?: (provider: GeoProvider) => GeoClient | null;
}

/** Lo que se puede elegir en la situación de partida, del conocimiento vigente: las sucursales que atienden público y las obras sociales y programas cargados. */
export function tryOptionsOf(knowledge: SimKnowledge): TryOptions {
  const source = knowledge.source;
  if (!source) return { branches: [], insurers: [] };
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "es");
  return {
    // Solo las que siguen activas (las que tienen nombre): una dada de baja puede seguir en el conocimiento.
    branches: source.publicBranchIds.filter((id) => Object.hasOwn(knowledge.branchNames, id)).map((id) => ({ id, name: knowledge.branchNames[id] })).sort(byName),
    insurers: source.insurers.map((i) => ({ id: i.id, name: source.insurerDisplayName(i.id) ?? i.names[0] ?? i.id })).sort(byName),
  };
}

export type TryResult =
  | { ok: true; turn: TryTurn; budget: TryBudget }
  | { ok: false; code: ParseFailure }
  /** Una llamada al modelo no se pudo registrar y el mensaje se frenó ahí. */
  | { ok: false; code: "record_failed" }
  | { ok: false; code: "budget"; budget: TryBudget };

class RecordFailed extends Error {}

/** De las llamadas que pidió el agente, las que salieron: de una tarea repetida, solo la primera. */
function sentCalls<T extends { task: string }>(calls: readonly T[], repeated: readonly string[]): T[] {
  const seen = new Set<string>();
  return calls.filter((c) => { if (!repeated.includes(c.task)) return true; if (seen.has(c.task)) return false; seen.add(c.task); return true; });
}

export async function runTryTurn(body: unknown, deps: TryDeps): Promise<TryResult> {
  const parsed = parseTryRequest(body, deps.options, deps.now);
  if (!parsed.ok) return parsed;
  const style = parsed.request.scenario.replyStyle;
  const before = tryBudget(await deps.loadSpend(), undefined, style);
  if (!before.canRun) return { ok: false, code: "budget", budget: before };

  const provider = parsed.request.scenario.geolocation;
  const geo = provider === undefined ? null : deps.geo?.(provider) ?? null;
  const { base, messages, state } = buildTryConversation(parsed.request, deps.options, deps.now);
  const snapshot = buildSnapshot(messages, state, base);
  const calls: ModelCallRecord[] = [];
  let recordFailed = false;
  const record: ModelCallRecorder = async (call) => {
    calls.push(call);
    // Un error al registrar no frena la respuesta, y no se muestra: puede traer datos de la base.
    try { await deps.record(call); } catch { recordFailed = true; }
  };
  // Si una llamada no se pudo registrar, no se hace ninguna más: no se gasta sin dejar registro.
  // Lo de cada vuelta por separado: si hay que decidir de nuevo (core/turn.ts), cada tarea puede salir otra vez.
  const newRound = () => ({ notSent: [] as string[], outOfTime: [] as string[], repeated: [] as string[], started: new Set<string>(), result: null as SimResult | null });
  const rounds = [newRound()];
  const current = () => rounds[rounds.length - 1];
  const inner = deps.model(record, (task) => { current().notSent.push(task); });
  const deadline = (deps.enteredAt ?? deps.now).getTime() + TRY_TURN_BUDGET_MS;
  const guarded = <I, O>(task: string, call: (input: I) => Promise<O>) => async (input: I): Promise<O> => {
    if (recordFailed) throw new RecordFailed();
    const { started, repeated, outOfTime } = current();
    // El tope del día reserva una llamada de cada tarea por decisión (budget.ts): la segunda no sale. Pasa
    // si la pantalla no mandó la ficha y hay que leer la conversación entera de nuevo.
    // El reintento de redacción del modo redactado (17/12) es la excepción: está reservado, y sale una vez.
    const key = task === "compose" && (input as { rejected?: unknown }).rejected !== undefined ? "compose:reintento" : task;
    if (started.has(key)) { if (!repeated.includes(task)) repeated.push(task); return { ok: false, failure: "error", usage: null } as O; }
    // Sin tiempo para terminar dentro del plazo, la llamada no arranca: para el agente es una falla del modelo, y deriva.
    if (deps.clock && deps.clock().getTime() + TRY_CALL_MAX_MS > deadline) {
      outOfTime.push(task);
      return { ok: false, failure: "error", usage: null } as O;
    }
    started.add(key);
    return call(input);
  };
  const model: AgentModel = {
    classify: guarded("classify", (i: Parameters<AgentModel["classify"]>[0]) => inner.classify(i)),
    draft: guarded("draft", (i: Parameters<AgentModel["draft"]>[0]) => inner.draft(i)),
    verify: guarded("verify", (i: Parameters<AgentModel["verify"]>[0]) => inner.verify(i)),
    extract: guarded("extract", (i: Parameters<AgentModel["extract"]>[0]) => inner.extract(i)),
    // Las del modo redactado (17/12).
    ...(inner.understand ? { understand: guarded("understand", inner.understand.bind(inner)) } : {}),
    ...(inner.compose ? { compose: guarded("compose", inner.compose.bind(inner)) } : {}),
  };
  // Como en una conversación real (core/turn.ts): antes de mandar, la decisión se revalida con la hora de ahora y el
  // conocimiento vigente en ese momento. Si algo cambió, se decide de nuevo en el mismo turno, una vez.
  let fresh: SimKnowledge = deps.knowledge;
  const snapshotNow = () => { const later = buildTryConversation(parsed.request, deps.options, deps.clock?.() ?? deps.now); return buildSnapshot(later.messages, later.state, later.base); };
  let made;
  try {
    made = await runTurn<SimResult>({
      decide: async (round) => {
        if (round === 2) rounds.push(newRound());
        const result = await runSnapshot(round === 1 ? snapshot : snapshotNow(), fresh, model, parsed.request.form, geo ? { client: geo, calls: [] } : null);
        // El agente toma una llamada frenada como una falla del modelo y sigue: acá el mensaje se corta.
        if (recordFailed) throw new RecordFailed();
        current().result = result;
        return { decision: result.decision, form: result.order.form, value: result };
      },
      check: async (decision, form): Promise<Revalidation> => {
        if (deps.reloadKnowledge) {
          let loaded: SimKnowledge | null = null;
          try { loaded = await deps.reloadKnowledge(); } catch { /* no se pudo leer */ }
          if (loaded === null) return { action: "derive", reason: "KNOWLEDGE_NOT_LOADED" };
          fresh = loaded;
        }
        return revalidate(decision, withOrderForm(snapshotNow(), form), { knowledge: fresh.source, branchNames: fresh.branchNames }, form);
      },
      // La reserva de antes fue para una decisión: para otra, se vuelve a mirar el tope con lo ya gastado.
      mayDecideAgain: async () => { try { return tryBudget(await deps.loadSpend(), undefined, style).canRun; } catch { return false; } },
    });
  } catch (e) { if (e instanceof RecordFailed) return { ok: false, code: "record_failed" }; throw e; }
  const { decision, value: result, check, redecided } = made;
  const { summary, order } = result;
  const expired = check.action === "discard" ? check.reason : null;
  // Una decisión que dejó de valer no deja nota: dice cómo quedaría la ficha con algo que no se mandó. La nota es una
  // sola, la de la ficha; la del resumen queda para un pedido del menú que no llegó a la ficha.
  const unsent = check.action !== "keep";
  const note = unsent ? null : order.note ?? result.note;

  const replaced = replacedCounts(result);
  const text = decision.text;
  const byCode = decision.template !== null || decision.reason === "ANSWERED_BY_CODE";
  // Lo que recibió el modelo: sin los pedidos que no llegaron a salir.
  const received = rounds.flatMap((r) => sentCalls(r.result?.modelCalls ?? [], r.repeated).filter((c) => !r.notSent.includes(c.task) && !r.outOfTime.includes(c.task)).map((c) => ({ task: c.task, texts: [...c.received] })));
  const tasksOf = (list: "notSent" | "outOfTime" | "repeated") => [...new Set(rounds.flatMap((r) => r[list]))];
  // El control final de la decisión y el del resumen del pedido, haya salido el resumen o no.
  const summaryCodes = summary === null ? [] : summary.ok ? summary.summary.leakCodes : summary.reason === "FINAL_CHECK" ? summary.leakCodes : [];
  const stopped = [...new Set([...decision.leakCodes, ...summaryCodes, ...order.leakCodes])];
  // Una derivación puede llevar un aviso para el cliente (obra social fuera de la lista): también le llega.
  const reaches = (decision.action === "reply" || decision.action === "derive") && expired === null;
  const inputHasData = stopped.length > 0 || received.some((c) => c.texts.some((t) => leakCodes(t).length > 0));

  const turn: TryTurn = {
    action: decision.action, actionLabel: ACTION_LABELS[decision.action],
    reason: decision.reason, reasonLabel: REASON_LABELS[decision.reason] ?? decision.reason,
    gate: decision.gate, needsHuman: decision.needsHuman, priority: decision.priority, topic: decision.topic, intent: decision.intent,
    choice: decision.choice === null ? null : { services: [...decision.choice.services], place: decision.choice.place === null ? null : placeLabel(decision.choice.place) },
    branch: decision.answerBranchId !== null && Object.hasOwn(fresh.branchNames, decision.answerBranchId) ? fresh.branchNames[decision.answerBranchId] : null,
    reply: reaches ? text : null,
    redecided,
    expired,
    suggestion: decision.action === "suggest" ? text : null,
    writtenBy: text === null ? null : byCode ? "codigo" : text.startsWith(ASSISTANT_IDENTITY_PREFIX) ? "modelo_con_comienzo_del_codigo" : "modelo",
    usedKeys: [...decision.usedKeys], knowledgeVersion: decision.knowledgeVersion,
    failedRule: decision.verification.failedRule,
    rejections: (decision.verification.rejections ?? []).map((r) => ({ rule: r.rule, ruleText: ruleHint(r.rule), sentence: r.sentence })),
    retried: decision.verification.retried === true,
    secondReading: SECOND_READING_LABELS[decision.verification.secondReading] ?? decision.verification.secondReading,
    replaced: replaced === null ? null : PLACEHOLDER_KINDS.filter((k) => replaced[k] > 0).map((k) => ({ label: PLACEHOLDER_LABELS[k], count: replaced[k] })),
    stopped,
    note,
    noteState: expired !== null ? "La decisión dejó de valer: no hay nota"
      : unsent ? "La respuesta no se llegó a mandar: no hay nota"
      : summary !== null && summary.ok && summary.summary.extraction === "FINAL_CHECK" ? "Hay ficha, sin leer los productos: el control final frenó el texto del pedido"
      : note !== null ? "Hay ficha del pedido"
      : summary !== null && !summary.ok ? SUMMARY_REASON_LABELS[summary.reason] ?? summary.reason
      : "No hay un pedido en la conversación",
    orderNotice: unsent ? null : order.notice,
    form: order.form,
    modelCalls: calls.map((c) => {
      const row = modelCallRow(c, "probar");
      return { task: row.task, model: row.model, ok: row.result === "ok", inputTokens: row.inputTokens, outputTokens: row.outputTokens, costMicroUsd: row.costMicroUsd, ms: row.ms };
    }),
    modelInput: inputHasData ? null : received,
    notSent: tasksOf("notSent"),
    outOfTime: tasksOf("outOfTime"),
    repeated: tasksOf("repeated"),
  };
  // El gasto de después se lee de nuevo: es lo que quedó registrado. Si la lectura falla, se informa el de antes.
  let budget = before;
  try { budget = tryBudget(await deps.loadSpend(), undefined, style); } catch { /* queda el de antes */ }
  return { ok: true, turn, budget };
}
