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
 * filtro que recibe ese turno: el código de ahora y la lista de obras sociales del conocimiento que
 * se le pasó al motor, no la que esté vigente al preguntar (21/12). Y lo comprueba, junto con que
 * el agente siga prendido, antes de CADA salida al modelo o al mapa: si se marca una fuga o
 * Dirección apaga el agente entre una llamada y la siguiente, la siguiente no sale. Si no se puede
 * comprobar, tampoco. El mensaje queda registrado con el motivo. Es la misma regla que frena la
 * evaluación. Antes de cada consulta al mapa se mira además que los usos del mapa sigan como cuando
 * empezó la decisión: si Dirección apagó alguno en el medio, esa decisión no consulta más el mapa.
 *
 * La pausa del operador (la etiqueta `ia_pausa`) y una persona asignada frenan igual: se leen de la
 * base antes de CADA salida al modelo o al mapa, no solo al empezar. Con una persona asignada no
 * sale nada, tampoco para leer un pedido. Y si el mensaje que disparó la decisión ya traía la
 * pausa y la base todavía no la tiene (el aviso de la etiqueta llega aparte), vale la del mensaje.
 * Lo que no se ve desde acá es una pausa que todavía no llegó a la plataforma por ningún evento:
 * eso lo cubre la consulta en vivo a Emozion, que es condición para publicar.
 */
import type { AgentModel } from "../core/model";
import type { GeoClient } from "../core/geo";
import { insurersFingerprint } from "../leak-test/identity";
import type { ModelCallRecorder, ModelCallSource } from "../usage/record";
import type { SimKnowledge } from "../sim/runner";
import { loadRuntimeSpend, runtimeBudget } from "./budget";
import { EMOZION_ACCOUNT_ID, effectiveMode, engineConfig, geoUsesOf, retentionDaysOf, type ConfigMode } from "./config";
import { loadCurrentConfig, purgeTurnText } from "./config-store";
import { ENGINE_READS_GEO_SWITCHES } from "./engine-geo";
import { guardModel } from "./guard";
import type { RuntimeRoot } from "./store";
import { heldBack, isMissingAgentTables, pendingConversations, requeueUnnoted } from "./store";
import { runtimeMode } from "./trigger";
import { runConversation, type LeakState, type Off, type Stop, type TurnContext, type WorkerDeps, type WorkerOutcome } from "./worker";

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
   * ¿La prueba de fuga está aprobada y vigente para el código del filtro de ahora y para ESA lista
   * de obras sociales (su huella; `null`: el turno no tiene conocimiento, y nunca está aprobada)?
   * Si no se puede comprobar, tira: se toma como que no.
   */
  leakGate(insurers: string | null): Promise<{ ok: boolean }>;
}

const OFF: Off = { off: true };

/** El modo que vale ahora. Con la variable apagada o fuera de producción no se toca la base. */
export async function currentMode(p: Pick<ProductionDeps, "db" | "env">): Promise<{ mode: ConfigMode; current: Awaited<ReturnType<typeof loadCurrentConfig>> }> {
  const envMode = runtimeMode(p.env);
  if (envMode === "apagado") return { mode: "apagado", current: null };
  const current = await loadCurrentConfig(p.db);
  return { mode: effectiveMode(envMode, current?.config ?? null), current };
}

/** Lo que traía el propio evento que disparó la decisión y puede no estar todavía en la base: la etiqueta de pausa. */
export interface SeenInEvent { labels?: readonly string[] }

export function workerFor(conversationId: string, p: ProductionDeps, seen?: SeenInEvent): WorkerDeps {
  const deadline = new Date(p.enteredAt.getTime() + RUN_BUDGET_MS);
  const context = async (): Promise<TurnContext | Off> => {
    const { mode, current } = await currentMode(p);
    const config = current?.config ?? null;
    if (mode === "apagado" || current === null || config === null) return OFF;
    const knowledge = await p.knowledge();
    if (knowledge === null) throw new KnowledgeUnavailable();
    let recordFailed = false;
    let unrecorded = 0;
    const write = p.recorder(mode === "sombra" ? "sombra" : null);
    // Un error al registrar no corta la decisión en curso, pero no sale ninguna llamada más: no se gasta sin dejar registro.
    // Una llamada que salió y no se pudo anotar: no sale ninguna más, y queda contada en la decisión para el tope del día.
    const record: ModelCallRecorder = async (call) => { try { await write(call); } catch { recordFailed = true; unrecorded++; } };
    const inner = p.model(conversationId, record);
    if (inner === null) throw new ModelUnavailable();
    // La lista de obras sociales que recibe el filtro en este turno: la aprobación se pide para esta, no para la que esté vigente al preguntar.
    const insurers = knowledge.source === null ? null : insurersFingerprint(knowledge.source.insurers);
    const leakGate = async (): Promise<LeakState> => {
      try {
        if ((await currentMode(p)).mode === "apagado") return "SWITCHED_OFF";
        return (await p.leakGate(insurers)).ok === true ? "ok" : "LEAK_GATE";
      } catch { console.error("[agent-runtime] no se pudo comprobar la prueba de fuga"); return "LEAK_GATE_ERROR"; }
    };
    // Se pregunta antes de cada salida, al modelo o al mapa. La primera vez que dice que no, no sale nada más en este contexto.
    let stopped: Stop | null = null;
    const allowed = async (): Promise<boolean> => {
      if (stopped !== null) return false;
      let state: Stop | "ok" = await leakGate();
      // Y que la conversación siga siendo del agente: si el operador la pausó o la tomó una persona mientras se
      // decidía, no sale nada más. Si no se puede leer, tampoco.
      if (state === "ok") { try { state = (await heldBack(p.db, conversationId, config.agentSenderId)) ?? "ok"; } catch { state = "GONE"; } }
      if (state !== "ok") stopped = state;
      return state === "ok";
    };
    const model = guardModel(inner, { now: p.now, deadline, callMaxMs: CALL_MAX_MS, recordFailed: () => recordFailed, allowed });
    const uses = geoUsesOf(config, mode, ENGINE_READS_GEO_SWITCHES);
    const maps = uses !== null ? p.geo() : null;
    // Los usos del mapa, como están ahora en la configuración vigente: si Dirección apagó alguno mientras esta
    // decisión corría, ya no son los de este contexto. Si no se puede leer, se toma como que cambiaron.
    const sameGeoUses = async (): Promise<boolean> => {
      try {
        const now = await currentMode(p);
        if (now.mode === "apagado" || now.current?.config == null) return false;
        const current = geoUsesOf(now.current.config, now.mode, ENGINE_READS_GEO_SWITCHES);
        return current !== null && uses !== null && current.nearness === uses.nearness && current.zone === uses.zone && current.fare === uses.fare;
      } catch { return false; }
    };
    // Antes de cada consulta al mapa: lo mismo que antes de cada llamada al modelo y, además, que los usos del mapa
    // sigan como cuando empezó la decisión. El contexto no sabe para qué uso es cada consulta: si alguno cambió, no sale ninguna.
    const mapAllowed = async (): Promise<boolean> => (await allowed()) && (await sameGeoUses());
    // Lo que no puede salir vuelve como una falla del servicio: el motor sigue sin el mapa.
    const geo: GeoClient | null = maps === null ? null : {
      locate: async (place, around) => ((await mapAllowed()) ? maps.locate(place, around) : { ok: false, reason: "error" }),
      drivingKm: async (from, to) => ((await mapAllowed()) ? maps.drivingKm(from, to) : null),
    };
    const style = config.replyStyle === "redactado" ? "redactado" as const : undefined;
    return {
      mode,
      deps: { model, knowledge: knowledge.source, branchNames: knowledge.branchNames, ...(geo ? { geo } : {}) },
      settings: {
        // La cuenta es la que comprobó la ingesta, no la que diga la configuración.
        accountId: EMOZION_ACCOUNT_ID,
        channels: Object.fromEntries(config.scopes.map((s) => [s.inboxId, s.channel])),
        agentSenderId: config.agentSenderId, masterSwitch: true, config: engineConfig(config, mode, ENGINE_READS_GEO_SWITCHES), branchNames: knowledge.branchNames,
      },
      knowledgeVersion: knowledge.source?.version ?? null,
      configVersion: current.number,
      maxAgeMs: config.maxAgeMinutes * 60_000,
      notBefore: current.createdAt,
      // El cliente recibe lo que el agente decide solo cuando el agente publica respuestas.
      carryState: mode === "respuestas",
      canSpend: async () => runtimeBudget(await loadRuntimeSpend(p.db, p.now()), config.dailyCapMicroUsd, style).canRun,
      leakGate,
      stopped: () => stopped,
      unrecorded: () => unrecorded,
    };
  };
  const sha = p.env.VERCEL_GIT_COMMIT_SHA;
  // Una decisión empieza solo si le quedan, al menos, dos llamadas enteras de margen: no se decide a medias.
  const startBy = new Date(deadline.getTime() - 2 * CALL_MAX_MS);
  return { db: p.db, context, now: p.now, deadline: startBy, agentVersion: typeof sha === "string" && /^[0-9a-f]{7,40}$/.test(sha) ? sha.slice(0, 12) : null, ...(seen?.labels?.length ? { eventLabels: [...seen.labels] } : {}) };
}

/** Llegó un mensaje del cliente a esa conversación (ya anotado): se decide ahora. Apagado, no hace nada. */
export async function runAfterMessage(externalConversationId: string, p: ProductionDeps, seen?: SeenInEvent): Promise<WorkerOutcome | null> {
  if ((await currentMode(p)).mode === "apagado") return null;
  const rows = await p.db.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id FROM "Conversation" WHERE "externalConversationId" = $1 LIMIT 1`, externalConversationId);
  if (rows[0] === undefined) return null;
  return runConversation(rows[0].id, workerFor(rows[0].id, p, seen));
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
    return { current, purged: await purgeTurnText(p.db, retentionDaysOf(current), p.now()) };
  } catch (e) {
    if (isMissingAgentTables(e)) return null;
    throw e;
  }
}

/**
 * El barrido periódico: vacía el texto vencido y decide lo que quedó pendiente (un proceso que se
 * cayó, un pico de mensajes, un aviso que se perdió entre la ingesta y la cola). Una conversación que otro está decidiendo no se toca, y un mensaje ya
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
  // Un mensaje del cliente cuyo aviso se perdió entre la ingesta y la cola: se encuentra acá.
  if (current?.config) await requeueUnnoted(p.db, current.config.maxAgeMinutes);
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
