/**
 * La configuración del agente conectado a la operación (20/12). PURO.
 *
 * Dos frenos, a propósito:
 *  - la variable del servidor AGENT_RUNTIME_MODE (trigger.ts): el tope. Sin ella, apagado.
 *  - el modo de esta configuración, que se guarda en la base con versiones y se cambia al instante.
 * Vale el más bajo de los dos. Sin configuración, o con una que no tiene exactamente esta forma,
 * el agente queda APAGADO: no se completa lo que falta con valores por defecto.
 */
import { TOPICS } from "../core/model";
import { ORDERS_AND_PAYMENTS_TOPIC } from "../core/operator-matters";
import { DEFAULT_PRESCRIPTION_DOMAINS } from "../core/gate-patterns";
import type { AgentConfig } from "../core/types";
import { EMOZION_ACCOUNT_ID, type RuntimeMode } from "./trigger";

export { EMOZION_ACCOUNT_ID };

export const RUNTIME_CONFIG_VERSION = 1;

export const CONFIG_MODES = ["apagado", "sombra", "sugerencias", "respuestas"] as const;
export type ConfigMode = (typeof CONFIG_MODES)[number];
/** Los modos en que el agente decide. */
export type ActiveMode = Exclude<ConfigMode, "apagado">;
const ACTIVE_MODES: readonly ActiveMode[] = ["sombra", "sugerencias", "respuestas"];

/** Lo que se puede habilitar: los temas del conocimiento, y los pedidos y pagos (que no son un tema del conocimiento). */
export const CONFIG_TOPICS: readonly string[] = [...TOPICS, ORDERS_AND_PAYMENTS_TOPIC];

export const CONFIG_CHANNELS = ["whatsapp", "telegram"] as const;

/** Los tres usos del servicio de mapas, cada uno con su interruptor: sucursales cercanas, zona de envío y costo del envío. */
export interface GeoUses { nearness: boolean; zone: boolean; fare: boolean }

export interface RuntimeConfig {
  v: typeof RUNTIME_CONFIG_VERSION;
  mode: ConfigMode;
  /** Los temas en que el agente puede contestar. En el resto, pasa a una persona. */
  topics: string[];
  replyStyle: "actual" | "redactado";
  /** Dónde puede actuar: cuenta, inbox y canal de Emozion. La cuenta es siempre la que acepta la ingesta, y cada inbox figura una vez. */
  scopes: Array<{ accountId: string; inboxId: string; channel: (typeof CONFIG_CHANNELS)[number] }>;
  /** El id del bot del agente en Emozion: sus mensajes se distinguen de los del menú por el remitente. `null`: todavía no publica. */
  agentSenderId: string | null;
  geo: Record<ActiveMode, GeoUses>;
  /** Tope de gasto del día en el modelo, en millonésimas de dólar. Con 0 no se llama al modelo. */
  dailyCapMicroUsd: number;
  /** Un mensaje más viejo que esto no se decide: queda registrado como vencido, sin llamar al modelo. */
  maxAgeMinutes: number;
  /** Cuántos días se guarda el texto que generó el agente en cada decisión. */
  retentionDays: number;
}

const NO_GEO: GeoUses = { nearness: false, zone: false, fare: false };
/** La configuración inicial de producción: apagado, sin temas, sin alcance y sin mapas. */
export const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = {
  v: RUNTIME_CONFIG_VERSION, mode: "apagado", topics: [], replyStyle: "actual", scopes: [], agentSenderId: null,
  geo: { sombra: { ...NO_GEO }, sugerencias: { ...NO_GEO }, respuestas: { ...NO_GEO } },
  dailyCapMicroUsd: 2_000_000, maxAgeMinutes: 30, retentionDays: 7,
};

export const MAX_DAILY_CAP_MICRO_USD = 50_000_000;
export const MAX_AGE_MINUTES = 120;
export const MIN_RETENTION_DAYS = 1;
export const MAX_RETENTION_DAYS = 30;

/**
 * Cuántos días se guarda el texto que generó el agente. Es lo que dice la configuración vigente.
 * Si la última versión no se puede leer, o no hay ninguna, vale el plazo más corto: no saber el
 * plazo no puede hacer que un texto se guarde, o se muestre, más de lo que eligió Dirección.
 */
export function retentionDaysOf(current: { config: RuntimeConfig | null } | null): number {
  return current?.config?.retentionDays ?? MIN_RETENTION_DAYS;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const hasExactly = (o: Record<string, unknown>, keys: readonly string[]) => Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));
const int = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const EXTERNAL_ID = /^[0-9]{1,12}$/;

function parseGeoUses(v: unknown): GeoUses | null {
  if (!isObject(v) || !hasExactly(v, ["nearness", "zone", "fare"])) return null;
  const { nearness, zone, fare } = v;
  return typeof nearness === "boolean" && typeof zone === "boolean" && typeof fare === "boolean" ? { nearness, zone, fare } : null;
}

/** La configuración, si lo que hay tiene exactamente su forma. `null`: no vale, y el agente queda apagado. */
export function parseRuntimeConfig(value: unknown): RuntimeConfig | null {
  if (!isObject(value) || !hasExactly(value, Object.keys(DEFAULT_RUNTIME_CONFIG))) return null;
  if (value.v !== RUNTIME_CONFIG_VERSION) return null;
  const mode = CONFIG_MODES.find((m) => m === value.mode);
  if (mode === undefined) return null;
  const topics = value.topics;
  if (!Array.isArray(topics) || new Set(topics).size !== topics.length || !topics.every((t): t is string => CONFIG_TOPICS.includes(t as string))) return null;
  if (value.replyStyle !== "actual" && value.replyStyle !== "redactado") return null;
  if (!Array.isArray(value.scopes) || value.scopes.length > 10) return null;
  const scopes: RuntimeConfig["scopes"] = [];
  for (const s of value.scopes) {
    if (!isObject(s) || !hasExactly(s, ["accountId", "inboxId", "channel"])) return null;
    const channel = CONFIG_CHANNELS.find((c) => c === s.channel);
    if (typeof s.accountId !== "string" || !EXTERNAL_ID.test(s.accountId) || typeof s.inboxId !== "string" || !EXTERNAL_ID.test(s.inboxId) || channel === undefined) return null;
    // Otra cuenta no vale: la ingesta solo recibe esta. Y un inbox es de un solo canal.
    if (s.accountId !== EMOZION_ACCOUNT_ID || scopes.some((other) => other.inboxId === s.inboxId)) return null;
    scopes.push({ accountId: s.accountId, inboxId: s.inboxId, channel });
  }
  const agentSenderId = value.agentSenderId;
  if (agentSenderId !== null && (typeof agentSenderId !== "string" || !EXTERNAL_ID.test(agentSenderId))) return null;
  if (!isObject(value.geo) || !hasExactly(value.geo, ACTIVE_MODES)) return null;
  const sombra = parseGeoUses(value.geo.sombra), sugerencias = parseGeoUses(value.geo.sugerencias), respuestas = parseGeoUses(value.geo.respuestas);
  if (!sombra || !sugerencias || !respuestas) return null;
  if (!int(value.dailyCapMicroUsd, 0, MAX_DAILY_CAP_MICRO_USD) || !int(value.maxAgeMinutes, 1, MAX_AGE_MINUTES) || !int(value.retentionDays, MIN_RETENTION_DAYS, MAX_RETENTION_DAYS)) return null;
  return {
    v: RUNTIME_CONFIG_VERSION, mode, topics: [...topics], replyStyle: value.replyStyle, scopes, agentSenderId, geo: { sombra, sugerencias, respuestas },
    dailyCapMicroUsd: value.dailyCapMicroUsd, maxAgeMinutes: value.maxAgeMinutes, retentionDays: value.retentionDays,
  };
}

const RANK: Record<ConfigMode, number> = { apagado: 0, sombra: 1, sugerencias: 2, respuestas: 3 };

/** El modo que vale: el más bajo entre la variable del servidor y la configuración. Sin configuración, apagado. */
export function effectiveMode(envMode: RuntimeMode, config: RuntimeConfig | null): ConfigMode {
  if (config === null) return "apagado";
  return RANK[config.mode] <= RANK[envMode] ? config.mode : envMode;
}

/**
 * Los usos del mapa prendidos en ese modo. `null`: ninguno, y no se arma ningún servicio de mapas.
 * `perUse`: si el motor que va a decidir lee cada interruptor por separado (engine-geo.ts). Si no
 * los lee, lo único que puede cumplir es todo o nada: con una combinación parcial no hay mapa.
 */
export function geoUsesOf(config: RuntimeConfig, mode: ConfigMode, perUse = true): GeoUses | null {
  if (mode === "apagado") return null;
  const uses = config.geo[mode];
  if (!perUse) return uses.nearness && uses.zone && uses.fare ? { ...uses } : null;
  return uses.nearness || uses.zone || uses.fare ? { ...uses } : null;
}

/**
 * La configuración del motor con los tres interruptores del mapa (los lee core; sin el campo, no hay mapas) y la
 * marca de que un tema que no está habilitado no se redacta (la lee core: `effectiveAction`).
 */
export type EngineConfig = AgentConfig & { geoUses?: GeoUses; draftOnlyEnabledTopics?: boolean };

/**
 * Lo que recibe el motor en ese modo. Decide como si fuera a contestar en los temas habilitados:
 * en sombra eso es lo que se quiere evaluar, y lo que se hace con la decisión no depende de él.
 * El servicio de mapas es Georef, el único autorizado para conversaciones reales.
 */
export function engineConfig(config: RuntimeConfig, mode: ActiveMode, perUse = true): EngineConfig {
  const geoUses = geoUsesOf(config, mode, perUse);
  return {
    mode: "reply",
    enabledTopics: [...config.topics],
    // Con conversaciones reales, un tema que no está habilitado pasa a una persona: no se redacta ni queda como sugerencia.
    draftOnlyEnabledTopics: true,
    scopes: config.scopes.map((s) => ({ provider: "emozion", ...s })),
    prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS,
    ...(geoUses ? { geolocation: "georef" as const, geoUses } : {}),
    ...(config.replyStyle === "redactado" ? { replyStyle: "redactado" as const } : {}),
  };
}
