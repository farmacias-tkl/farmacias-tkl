/**
 * Registro de cada llamada al modelo (plan, "Cuenta del modelo y costo", 12/12). Es el respaldo
 * para facturar el consumo.
 *
 * Qué se guarda: modelo, tokens, conversación, función, resultado, duración y costo estimado.
 * Qué NO se guarda: ningún texto. Ni el del cliente, ni el del modelo, ni el mensaje de un
 * error. Todos los campos son números, un identificador o un valor de una lista cerrada.
 *
 * Quien hace la llamada (model/anthropic.ts) arma el registro y lo escribe en el mismo lugar:
 * no se puede construir el modelo sin decirle dónde registrar.
 */
import type { ModelFailure, ModelTask } from "../core/model";
import { PRICES_AS_OF, estimateCostMicroUsd } from "./pricing";

export const MODEL_CALL_TASKS = ["classify", "draft", "verify", "extract", "understand", "compose", "other"] as const;
export type ModelCallTask = (typeof MODEL_CALL_TASKS)[number];
export const MODEL_CALL_RESULTS = ["ok", "error"] as const;
export type ModelCallResult = (typeof MODEL_CALL_RESULTS)[number];
const FAILURES: readonly ModelFailure[] = ["refusal", "invalid_output", "error"];

/** Lo que informa quien hizo la llamada. */
export interface ModelCallRecord {
  /** La conversación por la que se llamó. `null`: una llamada que no es de una conversación. */
  conversationId: string | null;
  task: ModelTask | "other";
  model: string;
  result: ModelCallResult;
  /** Por qué no sirvió, de una lista cerrada. Nunca el texto del error. */
  failure: ModelFailure | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  ms: number;
  /**
   * El servicio falló sin decir cuánto consumió (los tokens van en cero). Puede haberse
   * facturado igual: la fila queda sin costo estimado, no con costo cero.
   */
  tokensUnknown?: boolean;
}

export type ModelCallRecorder = (call: ModelCallRecord) => Promise<void>;

/**
 * De dónde sale una llamada que no es del agente atendiendo una conversación. La marca la pone
 * quien arma el registrador, no quien llama al modelo: una llamada no puede elegir su origen.
 */
export const MODEL_CALL_SOURCES = ["probar", "evaluacion", "sombra"] as const;
export type ModelCallSource = (typeof MODEL_CALL_SOURCES)[number];

/** La fila de la tabla `AgentModelCall`. */
export interface ModelCallRow extends Omit<ModelCallRecord, "task" | "tokensUnknown"> {
  task: ModelCallTask;
  /** Costo estimado, en millonésimas de dólar. `null`: el modelo no tiene precio cargado, o no se supo cuánto consumió la llamada. */
  costMicroUsd: number | null;
  /** Con qué fecha de precios se estimó. */
  pricesAsOf: string | null;
  /** `null`: el agente, por una conversación. */
  source: ModelCallSource | null;
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const count = (n: number) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/** La fila que se guarda. Lo que no es de la lista o no es un número no entra tal cual. */
export function modelCallRow(call: ModelCallRecord, source: ModelCallSource | null = null): ModelCallRow {
  const result: ModelCallResult = call.result === "ok" ? "ok" : "error";
  const tokens = {
    inputTokens: count(call.inputTokens), outputTokens: count(call.outputTokens),
    cacheReadTokens: count(call.cacheReadTokens), cacheWriteTokens: count(call.cacheWriteTokens),
  };
  // Un identificador de modelo o de conversación tiene forma de identificador. Lo que no la tiene no se guarda: podría ser un texto.
  const model = typeof call.model === "string" && MODEL_ID.test(call.model) ? call.model.slice(0, 80) : "unknown";
  const costMicroUsd = call.tokensUnknown === true ? null : estimateCostMicroUsd({ model, ...tokens });
  return {
    conversationId: typeof call.conversationId === "string" && CONVERSATION_ID.test(call.conversationId) ? call.conversationId : null,
    task: (MODEL_CALL_TASKS as readonly string[]).includes(call.task) ? (call.task as ModelCallTask) : "other",
    model, result,
    failure: result === "ok" ? null : FAILURES.includes(call.failure as ModelFailure) ? call.failure : "error",
    ...tokens, ms: count(call.ms),
    costMicroUsd, pricesAsOf: costMicroUsd === null ? null : PRICES_AS_OF,
    source: (MODEL_CALL_SOURCES as readonly unknown[]).includes(source) ? source : null,
  };
}

/** Lo que hace falta de Prisma para probar si se puede escribir. */
export interface ModelCallProbeStore {
  $transaction<T>(fn: (tx: ModelCallStore) => Promise<T>): Promise<T>;
}

/**
 * ¿Se puede escribir en el registro de consumo, con esa marca? Escribe una fila y la deshace:
 * no queda nada. Sirve para no llamar al modelo si después no se va a poder dejar anotado.
 */
export async function canRecordModelCalls(store: ModelCallProbeStore, source: ModelCallSource | null = null): Promise<boolean> {
  const rollback = new Error("rollback");
  try {
    await store.$transaction(async (tx) => {
      await modelCallRecorder(tx, source)({ conversationId: null, task: "other", model: "unknown", result: "error", failure: "error", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, ms: 0 });
      throw rollback;
    });
  } catch (e) { return e === rollback; }
  return false;
}

/** Lo que se escribe: la fila, con la marca de origen solo si la tiene. */
export type ModelCallData = Omit<ModelCallRow, "source"> & { source?: ModelCallSource; evalRunId?: string };

/** Lo que este archivo usa de Prisma. */
export interface ModelCallStore {
  agentModelCall: { create(args: { data: ModelCallData; select: { id: true } }): PromiseLike<unknown> };
}

/**
 * El que escribe en la base. Si la escritura falla, tira: quien llama decide qué hacer.
 *
 * Una llamada sin marca de origen no nombra la columna `source`, ni al escribir ni al leer lo
 * escrito: así sigue funcionando contra una base que todavía no la tiene.
 */
export function modelCallRecorder(store: ModelCallStore, source: ModelCallSource | null = null, evalRunId: string | null = null): ModelCallRecorder {
  // La corrida de evaluación solo se anota en una llamada marcada como de evaluación, y si tiene forma de identificador.
  const run = source === "evaluacion" && typeof evalRunId === "string" && CONVERSATION_ID.test(evalRunId) ? { evalRunId } : {};
  return async (call) => {
    const { source: mark, ...row } = modelCallRow(call, source);
    await store.agentModelCall.create({ data: mark === null ? row : { ...row, source: mark, ...run }, select: { id: true } });
  };
}
