/**
 * El cliente del SDK de Anthropic que usa el agente. ES EL ÚNICO ARCHIVO DEL PROYECTO QUE LEE LA
 * CLAVE (`ANTHROPIC_API_KEY`) y el único que construye el cliente. Una prueba lo comprueba.
 *
 * SOLO DEL LADO DEL SERVIDOR. Ningún archivo de pantalla ("use client") puede llegar a este
 * archivo por sus imports; otra prueba lo comprueba.
 *
 * La clave:
 *  - se lee del entorno en el momento de construir el cliente y se le pasa al SDK, nada más;
 *  - no se devuelve, no se guarda en ningún objeto propio y no se escribe en ningún registro;
 *  - solo se usa desde producción: en una versión de prueba de Vercel el cliente no se construye
 *    aunque la clave esté.
 *
 * El SDK:
 *  - va con su registro apagado (`AGENT_CLIENT_OPTIONS`) y con un registrador que no escribe;
 *  - si `ANTHROPIC_LOG` está definida en el entorno, el cliente no se construye: es la variable
 *    que le hace escribir en la consola el pedido y la respuesta enteros;
 *  - la dirección del servicio y la forma de autenticar van fijas acá: `ANTHROPIC_BASE_URL` y
 *    `ANTHROPIC_AUTH_TOKEN` del entorno no pueden mandar la clave ni los pedidos a otro lado;
 *  - sin reintentos y con un tiempo máximo por llamada.
 *
 * Lo que este archivo devuelve cuando no puede construir el cliente es un código de una lista
 * cerrada. Nunca un mensaje de error.
 */
import Anthropic from "@anthropic-ai/sdk";
import { AGENT_CLIENT_OPTIONS, MAX_REQUEST_BYTES, RequestNotSentError, type ParseClient } from "./anthropic";

export const API_KEY_ENV = "ANTHROPIC_API_KEY";
export const SDK_LOG_ENV = "ANTHROPIC_LOG";
export const ANTHROPIC_API_URL = "https://api.anthropic.com";
/**
 * Cuánto se espera una llamada, como mucho. Un mensaje puede llevar hasta cuatro llamadas
 * seguidas (clasificar, redactar, verificar y leer el pedido) y las cuatro tienen que entrar en
 * los 60 segundos que dura una función. Una llamada que no llega a tiempo cuenta como falla del
 * modelo: el agente deriva.
 */
export const MODEL_CALL_TIMEOUT_MS = 12_000;

export type AgentClientEnv = Readonly<Record<string, string | undefined>>;

export type AgentClientFailure =
  /** Fuera de producción no se llama al modelo real. */
  | "not_production"
  /** La clave no está cargada. */
  | "no_key"
  /** El entorno tiene activado el registro del SDK. */
  | "sdk_log_enabled";

export type AgentClientResult = { ok: true; client: ParseClient } | { ok: false; code: AgentClientFailure };

const silent = () => {};
const SILENT_LOGGER = Object.freeze({ debug: silent, info: silent, warn: silent, error: silent });

/** ¿Desde este despliegue se puede llamar al modelo real? En Vercel, solo producción. Fuera de Vercel, no. */
export function modelCallsAllowed(env: AgentClientEnv): boolean {
  return env.VERCEL_ENV === "production";
}

/** El cliente de verdad: lee solo el entorno del proceso y sale a la red. */
export function buildAgentClient(): AgentClientResult {
  return build(process.env, (input, init) => globalThis.fetch(input, init));
}

/**
 * El mismo cliente para las pruebas, con otro entorno. El transporte falso es obligatorio: no hay
 * forma de pasar un entorno armado a mano y terminar saliendo a la red.
 */
export function buildAgentClientForTest(env: AgentClientEnv, transport: typeof fetch, timeoutMs: number = MODEL_CALL_TIMEOUT_MS): AgentClientResult {
  if (typeof transport !== "function") throw new Error("buildAgentClientForTest: falta el transporte falso");
  return build(env, transport, timeoutMs);
}

/** Un pedido más grande que el máximo no sale. El error no lleva nada del pedido. */
function bounded(send: typeof fetch): typeof fetch {
  return async (input, init) => {
    const body = init?.body;
    const bytes = typeof body === "string" ? Buffer.byteLength(body, "utf8") : body instanceof Uint8Array ? body.byteLength : Number.POSITIVE_INFINITY;
    if (bytes > MAX_REQUEST_BYTES) throw new RequestNotSentError();
    // Sin seguir redirecciones: una redirección llevaría el pedido y la clave a otra dirección.
    return send(input, { ...init, redirect: "error" });
  };
}

function build(env: AgentClientEnv, transport: typeof fetch, timeoutMs: number = MODEL_CALL_TIMEOUT_MS): AgentClientResult {
  if (!modelCallsAllowed(env)) return { ok: false, code: "not_production" };
  if ((env[SDK_LOG_ENV] ?? "") !== "") return { ok: false, code: "sdk_log_enabled" };
  const key = env[API_KEY_ENV];
  if (typeof key !== "string" || key.trim() === "") return { ok: false, code: "no_key" };
  const client = new Anthropic({
    apiKey: key,
    authToken: null,
    baseURL: ANTHROPIC_API_URL,
    maxRetries: 0,
    timeout: timeoutMs,
    logger: SILENT_LOGGER,
    ...AGENT_CLIENT_OPTIONS,
    // Sin trazas: con OpenTelemetry activo, el pedido y la respuesta podrían quedar en una traza.
    openTelemetry: false,
    fetch: bounded(transport),
  });
  // Solo la parte que usa el agente: quien recibe esto no tiene el cliente entero ni sus opciones.
  // El tiempo máximo del SDK se cumple al llegar los encabezados; esta señal sigue vigente
  // hasta terminar de leer la respuesta, así una respuesta que se traba a mitad también se corta.
  return { ok: true, client: { messages: { parse: (params, options) => client.messages.parse(params as never, { ...options, signal: AbortSignal.timeout(timeoutMs) }) as never } } };
}
