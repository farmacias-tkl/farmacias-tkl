/**
 * El tope de gasto del día del agente sobre conversaciones reales (20/12).
 *
 * Lo gastado sale del registro de consumo: las llamadas de hoy (día calendario de Argentina)
 * marcadas "sombra" o sin marca (el agente atendiendo). Antes de cada decisión, también de un
 * reintento o de decidir de nuevo, se reserva lo máximo que esa decisión puede costar: si lo
 * gastado más la reserva pasa el tope, no se llama al modelo. Una llamada que falló sin informar
 * cuánto consumió cuenta por su máximo, no por cero. Lo mismo una llamada que salió y no se pudo
 * anotar en el registro de consumo: queda contada en la decisión (AgentTurn.unrecordedCalls).
 * Si la base no responde en absoluto tampoco se puede anotar eso: ahí el límite son los tres
 * intentos por mensaje y el tope del workspace en la consola del proveedor.
 *
 * Límite conocido, el mismo de la página Probar: la cuenta se hace antes de llamar y no hay una
 * reserva guardada. Varias conversaciones decidiéndose en el mismo instante pueden pasar el tope,
 * como mucho, por el costo máximo de una decisión cada una. El tope del workspace en la consola
 * del proveedor es la red de seguridad.
 */
import { utcTimestampParam } from "../../call-center/metrics/business-time";
import { arDayStart, worstSingleCallMicroUsd, worstTurnMicroUsd } from "../try/budget";
import type { ModelPrice } from "../usage/pricing";
import type { RuntimeDb } from "./store";

export interface RuntimeSpend {
  /** Suma del costo estimado de las llamadas de hoy que lo tienen. */
  pricedMicroUsd: number;
  /** Llamadas de hoy sin costo estimado. */
  unpricedCalls: number;
}

export interface RuntimeBudget {
  /** Lo gastado hoy, contando por su máximo las llamadas sin costo estimado. */
  spentMicroUsd: number;
  capMicroUsd: number;
  /** Si queda margen para una decisión más sin pasar el tope. */
  canRun: boolean;
}

export function runtimeBudget(spend: RuntimeSpend, capMicroUsd: number, style?: "redactado", prices?: Readonly<Record<string, ModelPrice>>): RuntimeBudget {
  const count = (n: number) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
  const cap = count(capMicroUsd);
  const spent = count(spend.pricedMicroUsd) + count(spend.unpricedCalls) * worstSingleCallMicroUsd(prices);
  const spentMicroUsd = Number.isFinite(spent) ? spent : cap;
  return { spentMicroUsd, capMicroUsd: cap, canRun: spent + worstTurnMicroUsd(prices, style) <= cap };
}

export async function loadRuntimeSpend(db: RuntimeDb, now: Date): Promise<RuntimeSpend> {
  const rows = await db.$queryRawUnsafe<Array<{ priced: bigint | number | null; unpriced: bigint | number }>>(
    // Las llamadas de hoy, más las que salieron y no se pudieron anotar en el registro de consumo: quedan contadas en la decisión.
    `SELECT COALESCE(sum("costMicroUsd"), 0) AS priced,
            count(*) FILTER (WHERE "costMicroUsd" IS NULL) + (SELECT COALESCE(sum("unrecordedCalls"), 0) FROM "AgentTurn" WHERE "createdAt" >= $1::timestamp) AS unpriced
     FROM "AgentModelCall" WHERE "createdAt" >= $1::timestamp AND ("source" = 'sombra' OR "source" IS NULL)`,
    utcTimestampParam(arDayStart(now)),
  );
  return { pricedMicroUsd: Number(rows[0]?.priced ?? 0), unpricedCalls: Number(rows[0]?.unpriced ?? 0) };
}
