/**
 * El agente sobre conversaciones reales: lo que arma cada decisión (20/12).
 *
 * Junta la configuración vigente, el conocimiento, el modelo con sus frenos, el servicio de mapas
 * y el tope de gasto, y se lo pasa al trabajador (worker.ts). Lo que sale a la red (el modelo y
 * los mapas) lo trae quien llama: este archivo no arma ningún cliente.
 *
 * NO PUBLICA NADA: no importa ningún adaptador del canal. En sombra y en sugerencias, además, lo
 * que queda de un turno no entra al siguiente (TurnContext.carryState).
 *
 * Apagado si: la variable del servidor no dice "sombra"; el despliegue no es producción; no hay
 * configuración, o la última no es válida; o la configuración dice apagado. Apagado no se llama
 * al modelo, no se leen conversaciones y no se escribe nada.
 *
 * Prendido, cada decisión comprueba además que la prueba de fuga esté aprobada y vigente para el
 * filtro de ahora (21/12): si no lo está, o no se puede comprobar, la conversación no sale al
 * modelo y el mensaje queda registrado con ese motivo. Es la misma regla que frena la evaluación.
 */
import type { AgentModel } from "../core/model";
import type { GeoClient } from "../core/geo";
import type { ModelCallRecorder, ModelCallSource } from "../usage/record";
import type { SimKnowledge } from "../sim/runner";
import { loadRuntimeSpend, runtimeBudget } from "./budget";
import { effectiveMode, engineConfig, geoUsesOf, type ConfigMode } from "./config";
import { DEFAULT_RETENTION_DAYS, loadCurrentConfig, purgeTurnText } from "./config-store";
import { guardModel } from "./guard";
import type { RuntimeRoot } from "./store";
import { isMissingAgentTables, pendingConversations } from "./store";
import { runtimeMode } from "./trigger";
import { runConversation, type LeakState, type Off, type TurnContext, type WorkerDeps, type WorkerOutcome } from "./worker";

/** El plazo de una corrida entera, desde que entra el pedido: lo que queda hasta los 60 segundos de la función es para registrar. */
export const RUN_BUDGET_MS = 45_000;
/** Lo que puede tardar una llamada al modelo, como mucho (model/client.ts; una prueba comprueba que es el mismo). */
export const CALL_MAX_MS = 12_000;

class ModelUnavailable extends Error { constructor() { super("MODEL_UNAVAILABLE"); this.name = "ModelUnavailable"; } }
class KnowledgeUnavailable extends Error { constructor() { super("KNOWLEDGE_UNAVAILABLE"); this.name = "KnowledgeUnavailable"; } }

export interface ProductionDeps {
  db: RuntimeRoot;
  env: Readonly<Record<string, string | undefined>>;
  now(): Date;
  /** Cuándo entró el pedido a la función. */
  enteredAt: Date;
  /** El modelo real para esa conversación, con ese registrador. `null`: en este servidor no se puede llamar al modelo. */
  model(conversationId: string, record: ModelCallRecorder): AgentModel | null;
  /** Dónde queda cada llamada, con esa marca. */
  recorder(source: ModelCallSource | null): ModelCallRecorder;
  /** El conocimiento vigente. `null`: no se pudo leer o no es válido. */
  knowledge(): Promise<SimKnowledge | null>;
  /** El servicio de mapas (Georef). `null`: no se puede usar. */
  geo(): GeoClient | null;
  /**
   * ¿La prueba de fuga está aprobada y vigente para el filtro de ahora (el código del filtro, el
   * control final y la lista de obras sociales)? Si no se puede comprobar, tira: se toma como que no.
   */
  leakGate(): Promise<{ ok: boolean }>;
}

const OFF: Off = { off: true };

/** El modo que vale ahora. Con la variable apagada o fuera de producción no se toca la base. */
export async function currentMode(p: Pick<ProductionDeps, "db" | "env">): Promise<{ mode: ConfigMode; current: Awaited<ReturnType<typeof loadCurrentConfig>> }> {
  const envMode = runtimeMode(p.env);
  if (envMode === "apagado" || p.env.VERCEL_ENV !== "production") return { mode: "apagado", current: null };
  const current = await loadCurrentConfig(p.db);
  return { mode: effectiveMode(envMode, current?.config ?? null), current };
}

export function workerFor(conversationId: string, p: ProductionDeps): WorkerDeps {
  const deadline = new Date(p.enteredAt.getTime() + RUN_BUDGET_MS);
  const context = async (): Promise<TurnContext | Off> => {
    const { mode, current } = await currentMode(p);
    const config = current?.config ?? null;
    if (mode === "apagado" || current === null || config === null) return OFF;
    const knowledge = await p.knowledge();
    if (knowledge === null) throw new KnowledgeUnavailable();
    let recordFailed = false;
    const write = p.recorder(mode === "sombra" ? "sombra" : null);
    // Un error al registrar no corta la decisión en curso, pero no sale ninguna llamada más: no se gasta sin dejar registro.
    const record: ModelCallRecorder = async (call) => { try { await write(call); } catch { recordFailed = true; } };
    const inner = p.model(conversationId, record);
    if (inner === null) throw new ModelUnavailable();
    // La prueba de fuga se comprueba una vez por contexto, cuando el trabajador la pide. Hasta que diga que sí, el modelo no deja salir nada.
    let cleared = false;
    let asked: Promise<LeakState> | null = null;
    const leakGate = () => (asked ??= (async (): Promise<LeakState> => {
      try { cleared = (await p.leakGate()).ok === true; return cleared ? "ok" : "LEAK_GATE"; }
      catch { console.error("[agent-runtime] no se pudo comprobar la prueba de fuga"); return "LEAK_GATE_ERROR"; }
    })());
    const model = guardModel(inner, { now: p.now, deadline, callMaxMs: CALL_MAX_MS, recordFailed: () => recordFailed, cleared: () => cleared });
    const geo = geoUsesOf(config, mode) !== null ? p.geo() : null;
    const style = config.replyStyle === "redactado" ? "redactado" as const : undefined;
    return {
      mode,
      deps: { model, knowledge: knowledge.source, branchNames: knowledge.branchNames, ...(geo ? { geo } : {}) },
      settings: {
        accountId: config.scopes[0]?.accountId ?? "0",
        channels: Object.fromEntries(config.scopes.map((s) => [s.inboxId, s.channel])),
        agentSenderId: config.agentSenderId, masterSwitch: true, config: engineConfig(config, mode), branchNames: knowledge.branchNames,
      },
      knowledgeVersion: knowledge.source?.version ?? null,
      configVersion: current.number,
      maxAgeMs: config.maxAgeMinutes * 60_000,
      // El cliente recibe lo que el agente decide solo cuando el agente publica respuestas.
      carryState: mode === "respuestas",
      canSpend: async () => runtimeBudget(await loadRuntimeSpend(p.db, p.now()), config.dailyCapMicroUsd, style).canRun,
      leakGate,
    };
  };
  const sha = p.env.VERCEL_GIT_COMMIT_SHA;
  // Una decisión empieza solo si le quedan, al menos, dos llamadas enteras de margen: no se decide a medias.
  const startBy = new Date(deadline.getTime() - 2 * CALL_MAX_MS);
  return { db: p.db, context, now: p.now, deadline: startBy, agentVersion: typeof sha === "string" && /^[0-9a-f]{7,40}$/.test(sha) ? sha.slice(0, 12) : null };
}

/** Llegó un mensaje del cliente a esa conversación (ya anotado): se decide ahora. Apagado, no hace nada. */
export async function runAfterMessage(externalConversationId: string, p: ProductionDeps): Promise<WorkerOutcome | null> {
  if ((await currentMode(p)).mode === "apagado") return null;
  const rows = await p.db.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id FROM "Conversation" WHERE "externalConversationId" = $1 LIMIT 1`, externalConversationId);
  if (rows[0] === undefined) return null;
  return runConversation(rows[0].id, workerFor(rows[0].id, p));
}

export interface SweepResult { mode: ConfigMode; pending: number; ran: number; turns: number; failed: number; purged: number }

const NOTHING: SweepResult = { mode: "apagado", pending: 0, ran: 0, turns: 0, failed: 0, purged: 0 };

/**
 * Vacía el texto vencido. No depende de que el agente esté prendido: apagarlo —por la variable del
 * servidor o por la configuración— no deja textos guardados más allá del plazo (21/12). Lee solo
 * la configuración, para saber el plazo, y escribe solo sobre las decisiones vencidas: no lee
 * ninguna conversación, no toma trabajo y no arma el modelo.
 * `null`: las tablas todavía no existen (un despliegue anterior al cambio de base); no hay nada que vaciar.
 */
async function purgeExpired(p: Pick<ProductionDeps, "db" | "now">): Promise<{ purged: number; current: Awaited<ReturnType<typeof loadCurrentConfig>> } | null> {
  try {
    // Se pregunta por las tablas sin provocar un error: antes del cambio de base, el barrido no deja ruido en el registro.
    const there = await p.db.$queryRawUnsafe<Array<{ ok: boolean }>>(`SELECT to_regclass('public."AgentTurn"') IS NOT NULL AND to_regclass('public."AgentRuntimeConfig"') IS NOT NULL AS ok`);
    if (there[0]?.ok !== true) return null;
    const current = await loadCurrentConfig(p.db);
    return { current, purged: await purgeTurnText(p.db, current?.config?.retentionDays ?? DEFAULT_RETENTION_DAYS, p.now()) };
  } catch (e) {
    if (isMissingAgentTables(e)) return null;
    throw e;
  }
}

/**
 * El barrido periódico: vacía el texto vencido y decide lo que quedó pendiente (un proceso que se
 * cayó, un pico de mensajes). Una conversación que otro está decidiendo no se toca, y un mensaje ya
 * decidido no se decide de nuevo: el barrido no duplica decisiones ni gasto. El texto vencido se
 * vacía también con el agente apagado, por la variable del servidor o por la configuración.
 * Fuera del despliegue de producción no se toca la base.
 */
export async function sweep(p: ProductionDeps, options: { limit: number }): Promise<SweepResult> {
  if (p.env.VERCEL_ENV !== "production") return NOTHING;
  const cleaned = await purgeExpired(p);
  if (cleaned === null) return NOTHING;
  const { purged, current } = cleaned;
  const mode = effectiveMode(runtimeMode(p.env), current?.config ?? null);
  if (mode === "apagado") return { ...NOTHING, purged };
  const deadline = p.enteredAt.getTime() + RUN_BUDGET_MS - 2 * CALL_MAX_MS;
  const ids = await pendingConversations(p.db, options.limit);
  let ran = 0, turns = 0, failed = 0;
  for (const id of ids) {
    if (p.now().getTime() >= deadline) break;
    const outcome = await runConversation(id, workerFor(id, p));
    if (!outcome.ran) { if (outcome.reason === "off") break; continue; }
    ran++; turns += outcome.turns; if (outcome.failed) failed++;
  }
  return { mode, pending: ids.length, ran, turns, failed, purged };
}
