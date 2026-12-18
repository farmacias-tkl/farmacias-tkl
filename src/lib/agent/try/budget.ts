/**
 * Página "Agente IA → Probar": el tope de gasto del día.
 *
 * US$2 por día (día calendario de Argentina), sumando todas las personas que usan la página.
 * Lo gastado sale del registro de consumo: las llamadas marcadas "probar" de hoy.
 *
 * Antes de cada mensaje se reserva lo MÁXIMO que ese mensaje puede costar (las cuatro tareas,
 * con la entrada más larga que la página deja armar y toda la salida permitida). Si lo gastado
 * más esa reserva pasa el tope, el mensaje no se procesa. Una llamada que falló sin informar
 * cuánto consumió cuenta por su máximo, no por cero.
 *
 * Límite conocido: la cuenta se hace antes de llamar y no hay una reserva guardada en la base.
 * Varias personas escribiendo en el mismo momento pueden pasar el tope, como mucho, por el costo
 * máximo de una decisión cada una. Una reserva exacta necesita una tabla más (otro gate).
 *
 * Es una estimación propia con los precios de usage/pricing.ts. Lo que se factura es lo que dice
 * la consola de Anthropic, y el tope del workspace es la red de seguridad.
 */
import type { ModelTask } from "../core/model";
import { DEFAULT_TASKS, MAX_REQUEST_BYTES, REDACTED_TASKS, taskSettings } from "../model/anthropic";
import { MODEL_PRICES, type ModelPrice } from "../usage/pricing";

export const TRY_DAILY_CAP_MICRO_USD = 2_000_000;
/**
 * Cuántos tokens de entrada puede llevar, como mucho, una llamada: el tamaño máximo del pedido
 * en bytes, que el cliente del modelo hace cumplir (un token ocupa al menos un byte).
 */
export const TRY_INPUT_BOUND_TOKENS = MAX_REQUEST_BYTES;

const AR_OFFSET_MS = 3 * 60 * 60 * 1000;
/** Dónde empieza el día calendario de Argentina (UTC−3) que contiene `now`. */
export function arDayStart(now: Date): Date {
  const local = new Date(now.getTime() - AR_OFFSET_MS);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) + AR_OFFSET_MS);
}

/** Lo máximo que puede costar una llamada de esa tarea. Infinito si el modelo no tiene precio: sin precio no hay tope que valga. */
export function worstCallMicroUsd(task: ModelTask, prices: Readonly<Record<string, ModelPrice>> = MODEL_PRICES): number {
  const settings = taskSettings(task);
  const price = Object.hasOwn(prices, settings.model) ? prices[settings.model] : null;
  if (!price) return Number.POSITIVE_INFINITY;
  const input = Math.max(price.input, price.above?.input ?? 0, price.cacheWrite, price.above?.cacheWrite ?? 0);
  const output = Math.max(price.output, price.above?.output ?? 0);
  return Math.ceil(TRY_INPUT_BOUND_TOKENS * input + settings.maxTokens * output);
}

const TASKS = Object.keys(DEFAULT_TASKS) as ModelTask[];
/** Las del modo redactado (17/12): entender, redactar con los datos, la segunda lectura y leer el pedido. Redactar puede salir dos veces: si el primer texto no pasa una regla, hay un reintento. */
const REDACTED_TURN: readonly ModelTask[] = [...(Object.keys(REDACTED_TASKS) as ModelTask[]), "compose", "verify", "extract"];
/** Una decisión puede llevar, como mucho, una llamada de cada tarea (y el reintento de redacción del modo redactado). Si hay que decidir de nuevo, el tope se vuelve a mirar antes (try/service.ts). */
export const worstTurnMicroUsd = (prices?: Readonly<Record<string, ModelPrice>>, style?: "redactado") => (style === "redactado" ? REDACTED_TURN : TASKS).reduce((sum, t) => sum + worstCallMicroUsd(t, prices), 0);
export const worstSingleCallMicroUsd = (prices?: Readonly<Record<string, ModelPrice>>) => Math.max(...[...TASKS, ...REDACTED_TURN].map((t) => worstCallMicroUsd(t, prices)));

export interface TrySpend {
  /** Suma del costo estimado de las llamadas de hoy que lo tienen. */
  pricedMicroUsd: number;
  /** Llamadas de hoy sin costo estimado. */
  unpricedCalls: number;
}

export interface TryBudget {
  /** Lo gastado hoy, contando por su máximo las llamadas sin costo estimado. */
  spentMicroUsd: number;
  capMicroUsd: number;
  /** Si queda margen para procesar un mensaje más sin pasar el tope. */
  canRun: boolean;
}

export function tryBudget(spend: TrySpend, prices?: Readonly<Record<string, ModelPrice>>, style?: "redactado"): TryBudget {
  const count = (n: number) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
  const spentMicroUsd = count(spend.pricedMicroUsd) + count(spend.unpricedCalls) * worstSingleCallMicroUsd(prices);
  const canRun = spentMicroUsd + worstTurnMicroUsd(prices, style) <= TRY_DAILY_CAP_MICRO_USD;
  return { spentMicroUsd: Number.isFinite(spentMicroUsd) ? spentMicroUsd : TRY_DAILY_CAP_MICRO_USD, capMicroUsd: TRY_DAILY_CAP_MICRO_USD, canRun };
}

/** Lo que este archivo usa de Prisma. */
export interface TrySpendStore {
  agentModelCall: {
    aggregate(args: { where: { source: "probar"; createdAt: { gte: Date } }; _sum: { costMicroUsd: true } }): PromiseLike<{ _sum: { costMicroUsd: number | null } }>;
    count(args: { where: { source: "probar"; createdAt: { gte: Date }; costMicroUsd: null } }): PromiseLike<number>;
  };
}

export async function loadTrySpend(store: TrySpendStore, now: Date): Promise<TrySpend> {
  const where = { source: "probar" as const, createdAt: { gte: arDayStart(now) } };
  const [sum, unpricedCalls] = await Promise.all([
    store.agentModelCall.aggregate({ where, _sum: { costMicroUsd: true } }),
    store.agentModelCall.count({ where: { ...where, costMicroUsd: null } }),
  ]);
  return { pricedMicroUsd: sum._sum.costMicroUsd ?? 0, unpricedCalls };
}
