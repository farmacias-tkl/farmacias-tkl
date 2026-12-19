/**
 * El contrato entre el motor del agente y quien lo conecta con la operación (19/12).
 *
 * Dos frentes trabajan a la vez y este archivo es lo único que comparten:
 *
 *  - El frente de la conexión arma la foto de la conversación, llama a `runTurn` y guarda el
 *    estado que vuelve. No lee adentro del estado: lo guarda como un JSON y lo devuelve tal cual
 *    en el turno siguiente.
 *  - El frente de la inteligencia es dueño de lo que hay adentro del estado (la ficha del pedido
 *    y el contexto de la conversación) y de cómo se decide.
 *
 * Lo que no cambia sin avisar al otro frente: la firma de `runTurn`, la forma de `StoredState`,
 * la foto (`core/types.ts`) y los campos de la decisión que usa la conexión (docs/integrations/
 * agente-ia-contrato-frentes.md).
 *
 * No habla con la base ni con el canal. PURO, salvo lo que hagan el modelo y el servicio de mapas
 * que recibe.
 */
import type { Decision, DecideDeps } from "../core/decide";
import { decideWithOrder, type OrderOutcome } from "../core/order-agent";
import { parseOrderForm, type OrderForm } from "../core/order-form";
import type { ConversationSnapshot } from "../core/types";

/** Sube cuando cambia la forma de lo guardado. Un estado de otra versión no se usa. */
export const STORED_STATE_VERSION = 1;

/** Lo que se guarda de una conversación entre un turno y el siguiente. Hay uno por conversación y tramo. */
export interface StoredState {
  v: typeof STORED_STATE_VERSION;
  /** La ficha del pedido como quedó. `null`: todavía no hubo un turno. */
  form: OrderForm | null;
  /** El contexto de la conversación. Lo define el frente de la inteligencia; quien guarda no lo lee. */
  context: unknown;
}

export interface TurnResult {
  decision: Decision;
  /** La ficha, sus cambios, la nota para el operador y el aviso. */
  order: OrderOutcome;
  /** Lo que hay que guardar para el turno siguiente. */
  stored: StoredState;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * El estado como salió de la base. `null` si no tiene la forma o es de otra versión: entonces el
 * turno se decide leyendo la conversación entera, que es más lento pero no inventa nada.
 * La ficha tiene que tener exactamente la forma de una ficha (`parseOrderForm`): una dañada tampoco se usa.
 */
export function readStoredState(value: unknown): StoredState | null {
  if (!isObject(value) || value.v !== STORED_STATE_VERSION || !("form" in value) || !("context" in value)) return null;
  const form = value.form === null ? null : parseOrderForm(value.form);
  if (value.form !== null && form === null) return null;
  return { v: STORED_STATE_VERSION, form, context: value.context };
}

/**
 * Un turno: con la foto de la conversación y lo guardado del turno anterior, la decisión y lo que
 * hay que guardar. Sin estado (`null`) se lee la conversación entera.
 */
export async function runTurn(snapshot: ConversationSnapshot, deps: DecideDeps, stored: StoredState | null): Promise<TurnResult> {
  const { decision, order } = await decideWithOrder(snapshot, deps, stored?.form ?? null);
  return { decision, order, stored: { v: STORED_STATE_VERSION, form: order.form, context: stored?.context ?? null } };
}
