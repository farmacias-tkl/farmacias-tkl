/**
 * Página "Agente IA → Probar": lo que contesta el servidor a un mensaje de la prueba.
 *
 * Recibe todo desde afuera (quién entra, el cliente del modelo, la base) y devuelve el estado y
 * el cuerpo de la respuesta. La ruta solo lee la sesión y el pedido. Así la respuesta entera se
 * puede probar sin red y sin base.
 *
 * El cuerpo lleva la decisión y su detalle, o un texto fijo. Nunca la clave ni el mensaje de un
 * error: un error puede traer el texto escrito o datos de la base. De un error se informa solo
 * su nombre, por `log`.
 */
import { errorCode } from "../error-code";
import type { GeoClient } from "../core/geo";
import type { GeoProvider } from "../core/types";
import { anthropicModel } from "../model/anthropic";
import type { AgentClientFailure, AgentClientResult } from "../model/client";
import { modelCallRecorder, type ModelCallStore } from "../usage/record";
import { loadTrySpend, type TrySpendStore } from "./budget";
import type { TryKnowledge } from "./knowledge";
import { runTryTurn, tryOptionsOf } from "./service";

export interface TryHttp { status: number; body: Record<string, unknown> }

export interface TryPostDeps {
  /** Quién pide, ya leído de la base (access.ts). */
  access: { status: 200 | 401 | 403 };
  client: AgentClientResult;
  /** El cuerpo del pedido, ya leído como JSON. */
  body: unknown;
  loadKnowledge: () => Promise<TryKnowledge>;
  store: TrySpendStore & ModelCallStore;
  /** ¿Se puede escribir en el registro de consumo? Sin eso no se llama al modelo. */
  canRecord: () => Promise<boolean>;
  clock: () => Date;
  /** Cuándo entró el pedido a la función, antes de la sesión y los permisos. El plazo del mensaje cuenta desde ahí. Si falta, desde que empieza este manejo. */
  enteredAt?: Date;
  /** Dónde se anota el nombre de un error inesperado. */
  log: (errorName: string) => void;
  /** El servicio de mapas que elige la prueba. `null`: no se puede usar en este servidor. */
  geo?: (provider: GeoProvider) => GeoClient | null;
}

export const CLIENT_ERRORS: Record<AgentClientFailure, string> = {
  not_production: "El chat de prueba solo funciona en producción, que es donde está la clave del modelo.",
  no_key: "Falta cargar la clave del modelo en el servidor.",
  sdk_log_enabled: "El servidor tiene activado el registro del SDK del modelo (ANTHROPIC_LOG). Hay que quitarlo antes de usar el chat de prueba.",
};

const RECORD_FAILED = "No se pudo registrar el consumo del modelo, y el mensaje se frenó para no gastar sin registro. Avisá a soporte.";

/** La columna de la marca de prueba no existe: falta aplicar el cambio de base. */
const isMissingColumn = (e: unknown) => typeof e === "object" && e !== null && ["P2022", "P2021"].includes(String((e as { code?: unknown }).code));

export async function tryPost(deps: TryPostDeps): Promise<TryHttp> {
  if (deps.access.status === 401) return { status: 401, body: { error: "No autenticado" } };
  if (deps.access.status === 403) return { status: 403, body: { error: "Sin permisos" } };
  const built = deps.client;
  if (!built.ok) return { status: 409, body: { error: CLIENT_ERRORS[built.code], code: built.code } };
  try {
    const now = deps.clock();
    const loaded = await deps.loadKnowledge();
    if (!loaded.ok) return { status: 409, body: { error: "La versión vigente del conocimiento no se puede leer. Avisá a soporte.", code: loaded.code } };
    // Antes de gastar nada: si no se puede leer lo gastado hoy, no se llama al modelo.
    try { await loadTrySpend(deps.store, now); }
    catch (e) {
      if (isMissingColumn(e)) return { status: 409, body: { error: "Falta aplicar el cambio de base de la página Probar. Avisá a soporte.", code: "gate_missing" } };
      throw e;
    }
    // Y si no se va a poder dejar anotada cada llamada, tampoco.
    if (!(await deps.canRecord())) return { status: 503, body: { error: RECORD_FAILED, code: "record_failed" } };
    const result = await runTryTurn(deps.body, {
      knowledge: loaded.knowledge,
      options: tryOptionsOf(loaded.knowledge),
      model: (record, onNotSent) => anthropicModel({ client: built.client, conversationId: null, record, onNotSent }),
      geo: deps.geo,
      reloadKnowledge: async () => { const again = await deps.loadKnowledge(); return again.ok ? again.knowledge : null; },
      record: modelCallRecorder(deps.store, "probar"),
      loadSpend: () => loadTrySpend(deps.store, now),
      now,
      clock: deps.clock,
      enteredAt: deps.enteredAt ?? now,
    });
    if (result.ok) return { status: 200, body: { data: { turn: result.turn, budget: result.budget } } };
    switch (result.code) {
      case "budget": return { status: 429, body: { error: "Se llegó al tope de gasto de hoy para las pruebas. Mañana se puede seguir.", code: "budget", budget: result.budget } };
      case "record_failed": return { status: 503, body: { error: RECORD_FAILED, code: "record_failed" } };
      case "expired": return { status: 409, body: { error: "Esta prueba empezó hace más de un día. Empezá una nueva.", code: "expired" } };
      case "too_long": return { status: 409, body: { error: "Esta prueba ya tiene demasiados mensajes. Empezá una nueva.", code: "too_long" } };
      default: return { status: 400, body: { error: "Pedido inválido" } };
    }
  } catch (e) {
    deps.log(errorCode(e));
    return { status: 500, body: { error: "Error interno" } };
  }
}
