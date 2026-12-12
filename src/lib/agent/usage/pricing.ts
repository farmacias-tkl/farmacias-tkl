/**
 * Precios de los modelos, para estimar el costo de cada llamada (plan, "Cuenta del modelo y
 * costo", 12/12).
 *
 * ES UNA ESTIMACIÓN. Lo que se factura es lo que dice la consola de Anthropic. Esta tabla se
 * actualiza a mano: cuando cambia un precio o se usa un modelo nuevo, se edita acá y se cambia
 * `PRICES_AS_OF`. Cada registro guarda con qué fecha de precios se calculó; los registros
 * anteriores no se recalculan.
 *
 * Los precios son en dólares por millón de tokens. Verificados el 12/12/2026 contra la página
 * de precios de Anthropic (platform.claude.com/docs/en/about-claude/pricing).
 *
 * CACHÉ. El agente no usa caché de instrucciones: ningún pedido lleva marca de caché, y una
 * prueba lo comprueba (model/client.test.ts). `cacheWrite` es la escritura de 5 minutos. La
 * escritura de 1 hora NO está en la tabla porque no se usa; el día que se use hay que cargarla
 * (al 12/12: Sonnet 5.5, 4; Haiku 5.5, 0,20 hasta 100 mil tokens de entrada y 1 por encima) y
 * registrar aparte los tokens de cada tipo de escritura.
 *
 * PURO.
 */

export interface ModelRates {
  /** Dólares por millón de tokens. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelPrice extends ModelRates {
  /** Otro precio cuando el pedido pasa de esa cantidad de tokens de entrada (contando lo leído y lo escrito en caché). */
  above?: ModelRates & { inputTokens: number };
}

/** Fecha de estos precios. */
export const PRICES_AS_OF = "2026-12-12";

export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-haiku-5-5": {
    input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125,
    above: { inputTokens: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
  },
};

export interface CallTokens {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/**
 * Costo estimado de una llamada, en millonésimas de dólar (un dólar por millón de tokens es una
 * millonésima por token). `null` si el modelo no tiene precio cargado: no se inventa uno.
 */
export function estimateCostMicroUsd(call: CallTokens, prices: Readonly<Record<string, ModelPrice>> = MODEL_PRICES): number | null {
  const price = Object.hasOwn(prices, call.model) ? prices[call.model] : null;
  if (!price) return null;
  const prompt = call.inputTokens + call.cacheReadTokens + call.cacheWriteTokens;
  const rates: ModelRates = price.above && prompt > price.above.inputTokens ? price.above : price;
  return Math.round(call.inputTokens * rates.input + call.outputTokens * rates.output + call.cacheReadTokens * rates.cacheRead + call.cacheWriteTokens * rates.cacheWrite);
}
