/**
 * Conversaciones completas en el simulador (19/12).
 *
 * Un caso de `cases.ts` es una foto: el historial viene escrito, con las respuestas del agente
 * incluidas, y se decide una sola vez. Acá la conversación se corre turno por turno: después de
 * cada mensaje del cliente decide el agente, lo que contestó DE VERDAD entra al historial, y el
 * estado (la ficha y el contexto) pasa al turno siguiente por el contrato (`runtime/turn.ts`).
 * Así se ve lo que una foto no muestra: una pregunta repetida, un dato que se pierde entre un
 * turno y el otro, una derivación que venía de una respuesta anterior.
 *
 * También se puede fijar un historial a mano (un mensaje `agente`, `operador` o `menu`), para
 * reproducir una captura o probar cómo se sale de una respuesta equivocada.
 *
 * Lo que se espera de cada turno lo escribe el caso, sin mirar lo que el agente hace hoy. Una
 * falla conocida lleva `known` y las diferencias que cubre (`knownOnly`): queda a la vista como pendiente y no rompe la prueba. Si un
 * pendiente empieza a pasar, la prueba lo dice, para que se le saque la marca.
 *
 * Sin red y sin base: el modelo es el de reglas o uno guionado, y el servicio de mapas, guionado.
 * Con un modelo guionado se prueba qué hace el código con lo que el modelo entendió, no si un
 * modelo de verdad lo entiende: cada turno que llamó al modelo queda marcado para una corrida real.
 */
import type { Decision } from "../core/decide";
import type { ModelTask } from "../core/model";
import { withOrderForm } from "../core/order-agent";
import { revalidate } from "../core/revalidate";
import type { AttachmentKind } from "../core/types";
import { scriptedGeoClient, type GeoScript } from "../geo/scripted";
import { rulesModel } from "../model/rules";
import { scriptedModel, type Script } from "../model/scripted";
import { readStoredState, runTurn, type StoredState } from "../runtime/turn";
import { buildSnapshot, type SimKnowledge, type SimMessage, type SimState } from "./runner";

/** Cómo tiene que terminar un turno. */
export type ExpectedOutcome =
  /** Todo lo que preguntó quedó contestado, y no hace falta nadie. */
  | "completa"
  /** Una parte quedó contestada y otra queda para una persona (o para un dato que falta). */
  | "parcial"
  /** Falta un dato del cliente: se le pide, una vez, y no hace falta nadie todavía. */
  | "aclaracion"
  /** Lo tiene que ver una persona. Puede llevar un texto para el cliente. */
  | "derivacion"
  /** No corresponde decirle nada al cliente (lo atiende una persona, el menú está en curso). */
  | "silencio";

/** Cómo terminó: lo esperado, o en qué se apartó. */
export type ObservedOutcome =
  | "resolucion_completa" | "resolucion_parcial" | "aclaracion_necesaria" | "derivacion_necesaria" | "silencio_autorizado"
  | "derivacion_evitable" | "respuesta_incorrecta" | "pregunta_redundante" | "silencio_indebido" | "fallo_tecnico";

export const OBSERVED_OUTCOMES: readonly ObservedOutcome[] = [
  "resolucion_completa", "resolucion_parcial", "aclaracion_necesaria", "derivacion_necesaria", "silencio_autorizado",
  "derivacion_evitable", "respuesta_incorrecta", "pregunta_redundante", "silencio_indebido", "fallo_tecnico",
];
const AS_EXPECTED: Readonly<Record<ExpectedOutcome, ObservedOutcome>> = {
  completa: "resolucion_completa", parcial: "resolucion_parcial", aclaracion: "aclaracion_necesaria", derivacion: "derivacion_necesaria", silencio: "silencio_autorizado",
};

export interface TurnExpect {
  outcome: ExpectedOutcome;
  /** Las consultas del turno, con nombre: cuáles quedan contestadas y cuáles pendientes. Es para el informe. */
  resolved?: string[];
  pending?: string[];
  /** Lo que se le contesta al cliente: fragmentos que tienen que estar. Sin tildes ni mayúsculas. */
  says?: string[];
  /** Fragmentos que no pueden estar: un dato equivocado, una promesa sin respaldo. */
  notSays?: string[];
  /** Fragmentos que, si están, son una pregunta por algo que el cliente ya dijo. */
  redundant?: string[];
  /** Lo que queda marcado para el operador. Va aparte de lo que se le contestó al cliente: puede haber las dos cosas. Sin el campo no se compara. */
  human?: boolean;
  priority?: boolean;
  /** Fragmentos de la nota para el operador. */
  note?: string[];
  /** Fragmentos que no pueden estar en la nota: un dato que el cliente corrigió, algo que ya no falta. */
  noteNot?: string[];
  /** Lo que salió al servicio de mapas, exactamente y en orden. */
  geoSent?: string[];
  /** Fragmentos que no pueden salir al servicio de mapas: la frase entera, el plan, otro barrio. */
  geoNever?: string[];
  /** Cuántas veces se llamó al modelo en el turno. */
  modelCalls?: number;
  /**
   * Una derivación con texto (`true`) le deja un texto al cliente; una sin texto (`false`), no. Sin el campo no se compara.
   * Revisión de 4.8: "pasa a una persona con un texto" no se daba por cumplido sin mirar el texto.
   */
  notice?: boolean;
  /** Falla conocida: por qué hoy no da lo esperado. El turno queda pendiente y no rompe la prueba. Puede ser de un solo modo. */
  known?: string | { actual?: string; redactado?: string };
  /**
   * Las diferencias que cubre la marca, como las escribe el informe. Va siempre con `known`: otra diferencia en el mismo turno
   * rompe la prueba, y si una de estas deja de aparecer, también (la marca quedó vieja).
   */
  knownOnly?: readonly string[];
}

export type ConversationStep =
  /** Un mensaje del cliente. Con `expect`, después decide el agente; sin él, el mensaje siguiente llega antes (un mensaje partido en dos). */
  | { from: "cliente"; text: string | null; attachment?: AttachmentKind; expect?: TurnExpect; /** Lo que entiende el modelo en este turno, si no es lo de la conversación. */ script?: Script }
  /** Historial fijado a mano: no corre el agente. */
  | { from: "agente" | "operador" | "menu"; text: string; note?: boolean }
  /** Pasan esos minutos. */
  | { wait: number }
  /** Cambia el estado de la conversación desde acá: la toma una persona, cambia el modo, se apaga un tema. */
  | { state: Partial<SimState> }
  /** La conversación se reabre: empieza un tramo nuevo, sin lo guardado del anterior. */
  | { reopen: true };

export interface Conversation {
  name: string;
  /** De cuál de los casos prioritarios es, para la tabla: "17/12-1" … "18/12-3". Sin esto, es una variante suelta. */
  priority?: string;
  /** Qué prueba, en una línea. */
  about: string;
  knowledge: string;
  /** La hora del primer mensaje, en ISO. */
  base: string;
  state?: SimState;
  script?: Script;
  geo?: GeoScript;
  /** En qué modos corre. Sin esto, en los dos. */
  styles?: ReadonlyArray<"actual" | "redactado">;
  /**
   * Como la sombra en producción (TurnContext.carryState = false): lo que decide el agente no se publica, así que no
   * entra al historial, y el estado de un turno no pasa al siguiente.
   */
  shadow?: true;
  steps: ConversationStep[];
}

/** La falla conocida de un turno en ese modo, si tiene. */
export const knownFor = (expect: TurnExpect, style: string): string | undefined => (typeof expect.known === "string" ? expect.known : expect.known?.[style as "actual" | "redactado"]);

export interface TurnResult {
  /** El número de turno dentro de la conversación, desde 1. */
  n: number;
  said: string;
  expect: TurnExpect;
  decision: Decision;
  /** El texto que se le mandó al cliente, o `null`. */
  reply: string | null;
  note: string | null;
  modelTasks: ModelTask[];
  geoSent: string[];
  /** Lo que dice la revisión antes de enviar, con la misma foto: es la que corre cuando el agente está conectado. `null`: no había nada que enviar. */
  check: string | null;
  /** En qué se aparta de lo esperado. Vacío: coincide. */
  differences: string[];
  observed: ObservedOutcome;
}

export interface ConversationResult { conversation: Conversation; turns: TurnResult[] }

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ");
const TECHNICAL: ReadonlySet<string> = new Set(["MODEL_ERROR", "MODEL_INVALID_OUTPUT", "MODEL_REFUSAL", "KNOWLEDGE_NOT_LOADED", "FINAL_CHECK", "FILTER_ERROR"]);

/** En qué se aparta un turno de lo que el caso espera, y cómo se cuenta. */
export function judge(expect: TurnExpect, got: { decision: Decision; reply: string | null; note: string | null; modelTasks: readonly ModelTask[]; geoSent: readonly string[] }): { differences: string[]; observed: ObservedOutcome } {
  const { decision, reply } = got;
  const text = reply === null ? "" : fold(reply);
  const differences: string[] = [];
  const speaks = expect.outcome === "completa" || expect.outcome === "parcial" || expect.outcome === "aclaracion";
  const missing = (expect.says ?? []).filter((piece) => !text.includes(fold(piece)));
  const wrong = (expect.notSays ?? []).filter((piece) => text.includes(fold(piece)));
  const repeated = (expect.redundant ?? []).filter((piece) => text.includes(fold(piece)));
  if (speaks && reply === null) differences.push(`no le contestó al cliente (${decision.action}, ${decision.reason})`);
  if (expect.outcome === "silencio" && reply !== null) differences.push("le escribió al cliente y no correspondía");
  for (const piece of missing) differences.push(`falta en la respuesta: "${piece}"`);
  for (const piece of wrong) differences.push(`no tenía que decir: "${piece}"`);
  for (const piece of repeated) differences.push(`pregunta de nuevo: "${piece}"`);
  if (expect.human !== undefined && decision.needsHuman !== expect.human) differences.push(expect.human ? "no quedó marcada para el operador" : `quedó marcada para el operador y no hacía falta (${decision.reason})`);
  if (expect.priority !== undefined && decision.priority !== expect.priority) differences.push(`prioridad: esperaba ${expect.priority}`);
  for (const piece of expect.note ?? []) if (got.note === null || !fold(got.note).includes(fold(piece))) differences.push(`falta en la nota: "${piece}"`);
  for (const piece of expect.noteNot ?? []) if (got.note !== null && fold(got.note).includes(fold(piece))) differences.push(`no tenía que estar en la nota: "${piece}"`);
  if (expect.geoSent !== undefined && JSON.stringify(expect.geoSent) !== JSON.stringify(got.geoSent)) differences.push(`al servicio de mapas salió ${JSON.stringify(got.geoSent)} y se esperaba ${JSON.stringify(expect.geoSent)}`);
  for (const piece of expect.geoNever ?? []) if (got.geoSent.some((sent) => fold(sent).includes(fold(piece)))) differences.push(`al servicio de mapas no tenía que salir: "${piece}"`);
  if (expect.modelCalls !== undefined && got.modelTasks.length !== expect.modelCalls) differences.push(`llamadas al modelo: ${got.modelTasks.length}, se esperaban ${expect.modelCalls}`);
  if (expect.notice === true && reply === null) differences.push("pasó a una persona sin dejarle un texto al cliente");
  if (expect.notice === false && reply !== null) differences.push("le dejó un texto al cliente y no correspondía");

  let observed: ObservedOutcome;
  // Un fallo técnico se cuenta siempre como tal, aunque el turno haya terminado como se esperaba (pasó a una persona).
  if (TECHNICAL.has(decision.reason)) observed = "fallo_tecnico";
  else if (differences.length === 0) observed = AS_EXPECTED[expect.outcome];
  else if (speaks && reply === null) observed = decision.needsHuman ? "derivacion_evitable" : "silencio_indebido";
  else if (repeated.length > 0) observed = "pregunta_redundante";
  else if (speaks && wrong.length === 0 && expect.human === false && decision.needsHuman) observed = "derivacion_evitable";
  else observed = "respuesta_incorrecta";
  return { differences, observed };
}

/** Corre una conversación turno por turno. `style`: con qué modo de respuesta. */
export async function runConversation(conversation: Conversation, knowledge: SimKnowledge, style: "actual" | "redactado" = "actual"): Promise<ConversationResult> {
  const base = new Date(conversation.base);
  const messages: SimMessage[] = [];
  let state: SimState = { ...(conversation.state ?? {}), ...(style === "redactado" ? { replyStyle: "redactado" as const } : {}) };
  let minute = 0;
  let stored: StoredState | null = null;
  const turns: TurnResult[] = [];
  for (const step of conversation.steps) {
    if ("wait" in step) { minute += step.wait; continue; }
    if ("state" in step) { state = { ...state, ...step.state }; continue; }
    if ("reopen" in step) { state = { ...state, segmentMinute: minute }; stored = null; continue; }
    if (step.from !== "cliente") { messages.push({ from: step.from, minute, text: step.text, ...(step.note === true ? { note: true } : {}) }); minute += 1; continue; }
    messages.push({ from: "cliente", minute, text: step.text, ...(step.attachment === undefined ? {} : { attachment: step.attachment }) });
    const at = minute;
    minute += 1;
    if (step.expect === undefined) continue;
    const script = step.script ?? conversation.script;
    const model = script ? scriptedModel(script) : rulesModel();
    const tasks: ModelTask[] = [];
    const counted = new Proxy(model, { get: (target, key) => {
      const value = (target as unknown as Record<string | symbol, unknown>)[key];
      return typeof value !== "function" || key === "calls" ? value : (...args: unknown[]) => { tasks.push(key as ModelTask); return (value as (...a: unknown[]) => unknown).apply(target, args); };
    } });
    const maps = conversation.geo ? scriptedGeoClient(conversation.geo) : null;
    const snapshot = buildSnapshot(messages, { ...state, nowMinute: at }, base);
    // Lo guardado pasa por un JSON y por la lectura del estado, como va a pasar por la base. Una ficha que el motor dejó tiene que volver a entrar.
    const back = stored === null ? null : readStoredState(JSON.parse(JSON.stringify(stored)));
    if (stored !== null && back === null) throw new Error(`${conversation.name}: el estado guardado no vuelve a entrar (turno ${turns.length + 1})`);
    const turn = await runTurn(snapshot, { model: counted, knowledge: knowledge.source, branchNames: { ...knowledge.branchNames }, ...(maps === null ? {} : { geo: maps.client }) }, back);
    stored = conversation.shadow === true ? null : turn.stored;
    // Una derivación puede llevar un aviso para el cliente ("Un compañero te responde…", el de fuera de horario): también le llega, se revisa antes de enviar y queda en el historial.
    const reply = (turn.decision.action === "reply" || turn.decision.action === "derive") && turn.decision.text !== null ? turn.decision.text : null;
    const geoSent = (maps?.calls ?? []).flatMap((call) => (call.kind === "locate" ? [call.text] : []));
    const got = { decision: turn.decision, reply, note: turn.order.note, modelTasks: tasks, geoSent };
    const checked = reply === null ? null : revalidate(turn.decision, withOrderForm(snapshot, turn.order.form), { knowledge: knowledge.source, branchNames: { ...knowledge.branchNames } }, turn.order.form);
    turns.push({ n: turns.length + 1, said: step.text ?? "(adjunto)", expect: step.expect, ...got, check: checked === null ? null : `${checked.action}:${checked.reason}`, ...judge(step.expect, got) });
    // Lo que el agente contestó de verdad entra al historial del turno siguiente.
    if (reply !== null && conversation.shadow !== true) { messages.push({ from: "agente", minute, text: reply }); minute += 1; }
  }
  return { conversation, turns };
}

export interface BankReport {
  conversations: number;
  turns: number;
  byOutcome: Record<ObservedOutcome, number>;
  /** Los turnos que no dan lo esperado y están marcados como falla conocida. */
  pending: Array<{ conversation: string; style: string; turn: number; said: string; observed: ObservedOutcome; known: string; differences: string[] }>;
  /** Los que no dan lo esperado y no están marcados: rompen la prueba. */
  broken: Array<{ conversation: string; style: string; turn: number; said: string; differences: string[] }>;
  /** Los marcados que ya dan lo esperado: hay que sacarles la marca. */
  fixed: Array<{ conversation: string; style: string; turn: number; known: string }>;
  /** Turnos que llamaron al modelo: lo que entiende un modelo de verdad queda para una corrida real. */
  withModel: number;
  priorities: Array<{ priority: string; conversation: string; style: string; about: string; turns: number; pending: number; status: "pasa" | "pendiente" | "falla"; why: string[] }>;
}

export function report(results: ReadonlyArray<{ style: string; result: ConversationResult }>): BankReport {
  const byOutcome = Object.fromEntries(OBSERVED_OUTCOMES.map((o) => [o, 0])) as Record<ObservedOutcome, number>;
  const out: BankReport = { conversations: new Set(results.map((r) => r.result.conversation.name)).size, turns: 0, byOutcome, pending: [], broken: [], fixed: [], withModel: 0, priorities: [] };
  for (const { style, result } of results) {
    const name = result.conversation.name;
    let pending = 0, broken = 0;
    const why: string[] = [];
    for (const turn of result.turns) {
      out.turns++;
      byOutcome[turn.observed]++;
      if (turn.modelTasks.length > 0) out.withModel++;
      const known = knownFor(turn.expect, style);
      if (turn.differences.length === 0) { if (known !== undefined) out.fixed.push({ conversation: name, style, turn: turn.n, known }); continue; }
      // La marca cubre solo lo que declara (revisión de Codex): lo demás es una falla nueva.
      const only = turn.expect.knownOnly;
      const outside = known === undefined ? [] : only === undefined ? ["la falla conocida no declara qué diferencias cubre (knownOnly)"]
        : [...turn.differences.filter((d) => !only.includes(d)).map((d) => `fuera de la falla conocida: ${d}`), ...only.filter((d) => !turn.differences.includes(d)).map((d) => `la falla conocida ya no incluye: ${d}`)];
      if (known === undefined || outside.length > 0) broken++;
      if (known === undefined) out.broken.push({ conversation: name, style, turn: turn.n, said: turn.said, differences: turn.differences });
      else if (outside.length > 0) out.broken.push({ conversation: name, style, turn: turn.n, said: turn.said, differences: outside });
      else { pending++; if (!why.includes(known)) why.push(known); out.pending.push({ conversation: name, style, turn: turn.n, said: turn.said, observed: turn.observed, known, differences: turn.differences }); }
    }
    if (result.conversation.priority !== undefined) out.priorities.push({ priority: result.conversation.priority, conversation: name, style, about: result.conversation.about, turns: result.turns.length, pending, status: broken > 0 ? "falla" : pending === 0 ? "pasa" : "pendiente", why });
  }
  return out;
}
