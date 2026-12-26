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
 * Eso, el modo y la pausa salen juntos de la última lectura antes de la salida (heldBack).
 *
 * La pausa del operador (la etiqueta `ia_pausa`) y una persona asignada frenan igual: se leen de la
 * base antes de CADA salida al modelo o al mapa, no solo al empezar. Con una persona asignada no
 * sale nada, tampoco para leer un pedido. Y si el mensaje que disparó la decisión ya traía la
 * pausa o una persona asignada y la base todavía no lo tiene (el aviso llega aparte), vale lo del
 * mensaje, para ESE mensaje: la corrida inmediata lo recibe (SeenInEvent) y no lo decide; para la
 * que no lo recibe (el barrido, si la inmediata no llegó) el aviso ya dejó ese mensaje como visto
 * (store.ts, markHeldByExternalId); y mientras ese aviso no quedó anotado, la marca de su evento
 * frena igual (heldBack, pendingHold). A un mensaje posterior que entró sin eso no se le aplica.
 * Además, antes de cada salida se mira que el permiso siga siendo de quien decide: si un mensaje
 * que llegó con la pausa se lo sacó, o lo tomó otro, no sale nada más.
 * Lo que no se ve desde acá es una pausa que todavía no llegó a la plataforma por ningún evento:
 * eso lo cubre la consulta en vivo a Emozion, que es condición para publicar.
 */
import type { AgentModel } from "../core/model";
import type { GeoClient } from "../core/geo";
import { insurersFingerprint } from "../leak-test/identity";
import type { ModelCallRecorder, ModelCallSource } from "../usage/record";
import type { SimKnowledge } from "../sim/runner";
import { loadRuntimeSpend, runtimeBudget } from "./budget";
import { EMOZION_ACCOUNT_ID, effectiveMode, engineConfig, geoUsesOf, parseRuntimeConfig, retentionDaysOf, type ConfigMode } from "./config";
import { loadCurrentConfig, purgeTurnText } from "./config-store";
import { ENGINE_READS_GEO_SWITCHES } from "./engine-geo";
import { guardModel } from "./guard";
import { boundedDb, isOutOfTime } from "./bounded-db";
import { recoverLostNotes } from "./lost-notes";
import type { RuntimeRoot } from "./store";
import { heldBack, hasPause, isMissingAgentTables, pendingConversations, requeueUnnoted, settledAfter, type Hold } from "./store";
import { raiseAlert } from "./sweep-alert";
import { claimSweep, finishSweep } from "./sweep-turn";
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

/**
 * Lo que traía el propio evento que disparó la decisión y puede no estar todavía en la base: la
 * etiqueta de pausa, y si tenía una persona asignada. `messageId`: el id en Emozion del mensaje de
 * ese evento; lo que traía vale para ese mensaje.
 */
export interface SeenInEvent { labels?: readonly string[]; human?: boolean; messageId?: string | null }

export function workerFor(conversationId: string, p: ProductionDeps, seen?: SeenInEvent): WorkerDeps {
  // De toda la corrida, no de un contexto: una decisión que se recalcula arma otro. El trabajador toma una
  // referencia al empezar cada mensaje (worker.ts, outcomes): lo de un mensaje no se le cuenta al siguiente.
  let sent = 0;
  let failedReads = 0;
  const deadline = new Date(p.enteredAt.getTime() + RUN_BUDGET_MS);
  // Lo que frena por lo que traía el evento, aunque la base todavía no lo tenga. Lo aplica el trabajador, al mensaje de ese evento.
  const seenHeld: Hold | null = hasPause(seen?.labels) ? "PAUSED" : seen?.human === true ? "HUMAN_ASSIGNED" : null;
  const context = async (lease?: { token: string }): Promise<TurnContext | Off> => {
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
    // Cada llamada que llegó al servicio se anota (model/anthropic.ts); un pedido que no llegó a salir, no. Esa es la cuenta.
    const record: ModelCallRecorder = async (call) => { sent++; try { await write(call); } catch { recordFailed = true; unrecorded++; } };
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
    const uses = geoUsesOf(config, mode, ENGINE_READS_GEO_SWITCHES);
    // Una configuración guardada después de la de esta decisión, ¿deja los usos del mapa como estaban?
    const keepsGeoUses = (document: unknown): boolean => {
      const later = parseRuntimeConfig(document);
      if (later === null || uses === null) return false;
      const now = geoUsesOf(later, effectiveMode(runtimeMode(p.env), later), ENGINE_READS_GEO_SWITCHES);
      return now !== null && now.nearness === uses.nearness && now.zone === uses.zone && now.fare === uses.fare;
    };
    // Si algún uso del mapa cambió desde que empezó esta decisión, aunque después haya vuelto a como estaba: no lo consulta más.
    let geoChanged = false;
    const allowed = async (): Promise<boolean> => {
      if (stopped !== null) return false;
      // La autorización (el agente prendido y la prueba de fuga aprobada) y, enseguida, que la conversación siga siendo
      // del agente y de esta corrida: si el operador la pausó, la tomó una persona, entró un mensaje con la pausa cuyo
      // aviso todavía no quedó anotado, o el permiso ya no es de quien decide, no sale nada más. Si no se puede leer,
      // tampoco. Es lo último que se mira antes de salir, y trae en la misma lectura la configuración que se haya
      // guardado desde que empezó la decisión: apagar el agente, o un uso del mapa, mientras se hacían las demás
      // comprobaciones también frena.
      // Si la base está atrasada respecto de lo ya recibido (un evento sin procesar, una marca pendiente con la pausa), espera
      // un instante a que se ponga al día y comprueba TODO de nuevo: la autorización pudo retirarse mientras esperaba.
      // Si no se pone al día, tampoco sale nada, y la decisión no se guarda.
      let state: Stop | "ok";
      try {
        state = (await settledAfter<Stop, Hold | "GONE" | "SWITCHED_OFF" | null>(
          async () => { const leak = await leakGate(); return leak === "ok" ? null : leak; },
          async () => {
            const last = await heldBack(p.db, conversationId, config.agentSenderId, lease?.token, current.number);
            if (last.newerConfigs.some((d) => !keepsGeoUses(d))) geoChanged = true;
            if (last.held !== null) return last.held;
            // Apagado en cualquiera de esas versiones, aunque ya esté prendido de nuevo: esta decisión empezó antes.
            return last.newerConfigs.some((d) => effectiveMode(runtimeMode(p.env), parseRuntimeConfig(d)) === "apagado") ? "SWITCHED_OFF" : null;
          },
        )) ?? "ok";
        // Una lectura que falló no dice nada de la conversación: no sale nada, y el mensaje queda pendiente (no se da por visto).
      } catch { state = "BEHIND"; failedReads++; }
      if (state !== "ok") stopped = state;
      return state === "ok";
    };
    const model = guardModel(inner, { now: p.now, deadline, callMaxMs: CALL_MAX_MS, recordFailed: () => recordFailed, allowed });
    const maps = uses !== null ? p.geo() : null;
    // Antes de cada consulta al mapa, lo mismo que antes de cada llamada al modelo y que los usos del mapa sigan como
    // cuando empezó la decisión. Los usos, el agente prendido, la pausa y el permiso salen de una sola lectura, la
    // última: nada se lee entre eso y la salida. El contexto no sabe para qué uso es cada consulta: si alguno cambió, no
    // sale ninguna, y ya no sale ninguna más en esta decisión aunque Dirección lo vuelva a prender.
    const mapAllowed = async (): Promise<boolean> => !geoChanged && (await allowed()) && !geoChanged;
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
      lockedConfigVersion: current.number,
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
  return {
    db: p.db, context, now: p.now, deadline: startBy, agentVersion: typeof sha === "string" && /^[0-9a-f]{7,40}$/.test(sha) ? sha.slice(0, 12) : null,
    ...(seenHeld !== null ? { held: { why: seenHeld, externalMessageId: seen?.messageId ?? null } } : {}),
    outcomes: () => ({ sent, failedReads }),
  };
}

/** Llegó un mensaje del cliente a esa conversación (ya anotado): se decide ahora. Apagado, no hace nada. */
export async function runAfterMessage(externalConversationId: string, p: ProductionDeps, seen?: SeenInEvent): Promise<WorkerOutcome | null> {
  if ((await currentMode(p)).mode === "apagado") return null;
  const rows = await p.db.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id FROM "Conversation" WHERE "externalConversationId" = $1 LIMIT 1`, externalConversationId);
  if (rows[0] === undefined) return null;
  return runConversation(rows[0].id, workerFor(rows[0].id, p, seen));
}

/**
 * `recovered`: avisos de mensajes del cliente que se habían perdido y esta pasada anotó (lost-notes.ts).
 * `behind`: conversaciones que quedaron para después porque la base estaba atrasada respecto de lo ya recibido.
 */
export interface SweepResult { mode: ConfigMode; pending: number; ran: number; turns: number; failed: number; purged: number; recovered: number; behind: number; recoveryFailed?: true }

const NOTHING: SweepResult = { mode: "apagado", pending: 0, ran: 0, turns: 0, failed: 0, purged: 0, recovered: 0, behind: 0 };
/** Cuántas marcas mira una pasada, como mucho. */
const MARKERS_PER_SWEEP = 200;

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
 * El barrido periódico: vacía el texto vencido, recupera los avisos que se perdieron (también el
 * primero de una conversación que el agente no conocía) y decide lo que quedó pendiente (un proceso
 * que se cayó, un pico de mensajes, un aviso que se perdió entre la ingesta y la cola). Una conversación que otro está decidiendo no se toca, y un mensaje ya
 * decidido no se decide de nuevo: el barrido no duplica decisiones ni gasto. El texto vencido se
 * vacía también con el agente apagado, por la variable del servidor o por la configuración.
 * Fuera del despliegue de producción no se toca la base.
 */
export async function sweep(p: ProductionDeps, options: { limit: number }): Promise<SweepResult> {
  return (await sweepCounting(p, options)).result;
}

/** El barrido, y de las conversaciones que miró cuántas siguen con trabajo al terminar, por cualquier motivo. */
async function sweepCounting(p: ProductionDeps, options: { limit: number }): Promise<{ result: SweepResult; left: number; incomplete: boolean }> {
  if (p.env.VERCEL_ENV !== "production") return { result: NOTHING, left: 0, incomplete: false };
  // Las consultas de preparación tienen el plazo en la base (bounded-db.ts): pasado el momento de empezar una
  // decisión, PostgreSQL las cancela y no queda ninguna corriendo ni escribiendo después de que el barrido volvió.
  const clock = () => p.now().getTime();
  const decideBy = decideDeadline(p);
  const prep = boundedDb(p.db, decideBy, clock);
  let cleaned: Awaited<ReturnType<typeof purgeExpired>>;
  try { cleaned = await purgeExpired({ db: prep, now: p.now }); }
  catch (e) { if (!isOutOfTime(e)) throw e; return { result: { ...NOTHING, mode: runtimeMode(p.env) }, left: 0, incomplete: true }; }
  if (cleaned === null) return { result: NOTHING, left: 0, incomplete: false };
  const { purged, current } = cleaned;
  const mode = effectiveMode(runtimeMode(p.env), current?.config ?? null);
  // Los avisos que se perdieron entre la ingesta y la cola: se anotan los que están dentro del plazo. Apagado por la
  // configuración no se anota nada, pero la marca no queda guardada. Si esto falla, el barrido sigue: lo intenta la
  // pasada siguiente. Con la variable del servidor apagada no hay marcas nuevas, y no se miran los eventos.
  let recovered = 0;
  // La recuperación falló, o dejó avisos sin anotar: el turno no puede figurar como completo.
  let incomplete = false;
  // Falló de verdad (no solo quedaron más avisos detrás del lote): lo tiene que ver la tarea programada.
  let recoveryFailed = false;
  if (runtimeMode(p.env) !== "apagado") {
    try {
      // La recuperación no se come el tiempo de decidir lo que ya estaba pendiente: corta cuando queda solo la reserva para el resto.
      // Una lectura lenta (o la espera de un bloqueo) tampoco: pasado su plazo no se la espera más, y queda para la pasada siguiente.
      // Vencido el plazo, la base cancela la sentencia y deshace la toma de la marca: la marca queda para la pasada siguiente.
      const timeLeft = () => canStillDecide(p.enteredAt, new Date(p.now().getTime() + RECOVERY_RESERVE_MS));
      const r = await recoverLostNotes(boundedDb(p.db, decideBy - RECOVERY_RESERVE_MS, clock), { maxAgeMinutes: mode === "apagado" || !current?.config ? null : current.config.maxAgeMinutes, limit: MARKERS_PER_SWEEP, timeLeft });
      recovered = r.noted; incomplete = r.stuck > 0 || r.more; recoveryFailed = r.stuck > 0;
    } catch (e) {
      // Sin tiempo o con un error, la recuperación no terminó: lo ve la tarea programada.
      incomplete = true; recoveryFailed = true;
      // Solo un texto fijo: el error no se imprime (src/lib/no-raw-error-log.test.ts).
      const late = isOutOfTime(e);
      console.error(late ? "[agent-runtime] la recuperación de avisos se quedó sin tiempo" : "[agent-runtime] no se pudieron mirar los avisos perdidos");
    }
  }
  if (mode === "apagado") return { result: { ...NOTHING, purged, ...(recoveryFailed ? { recoveryFailed } : {}) }, left: 0, incomplete };
  const deadline = decideBy;
  // Un mensaje del cliente cuyo aviso se perdió entre la ingesta y la cola: se encuentra acá.
  try { if (current?.config) await requeueUnnoted(prep, current.config.maxAgeMinutes); }
  catch (e) { if (!isOutOfTime(e)) throw e; incomplete = true; }
  let ids: string[] = [];
  try { ids = await pendingConversations(prep, options.limit); }
  catch (e) { if (!isOutOfTime(e)) throw e; incomplete = true; }
  let ran = 0, turns = 0, failed = 0, behind = 0;
  for (const id of ids) {
    if (p.now().getTime() >= deadline) break;
    // El barrido no espera a una base atrasada: vuelve solo en la pasada siguiente.
    const outcome = await runConversation(id, { ...workerFor(id, p), patient: false });
    if (!outcome.ran) { if (outcome.reason === "off") break; continue; }
    ran++; turns += outcome.turns; if (outcome.failed) failed++; if (outcome.behind === true) behind++;
  }
  // Las que siguen con trabajo después de esta pasada, por el motivo que sea (atrasada, sin tiempo, una falla, otro mensaje).
  // Con el plazo del cierre. Si no alcanza, se cuentan todas como pendientes: el turno no figura completo.
  let left = 0;
  if (ids.length > 0) {
    try {
      left = Number((await boundedDb(p.db, closeDeadline(p), clock).$queryRawUnsafe<Array<{ n: unknown }>>(
        `SELECT count(*) AS n FROM "AgentConversationState" WHERE "conversationId" = ANY($1::text[]) AND "dirtySeq" > "doneSeq"`, ids))[0]?.n ?? 0);
    } catch (e) { if (!isOutOfTime(e)) throw e; left = ids.length; incomplete = true; }
  }
  return { result: { mode, pending: ids.length, ran, turns, failed, purged, recovered, behind, ...(recoveryFailed ? { recoveryFailed } : {}) }, left, incomplete };
}

const countsOf = ({ mode: _mode, recoveryFailed, ...counts }: SweepResult): Record<string, number> => ({ ...counts, ...(recoveryFailed ? { recoveryFailed: 1 } : {}) });

/** ¿A un pedido que entró en ese momento le queda tiempo para empezar una decisión? */
export const canStillDecide = (enteredAt: Date, now: Date): boolean => now.getTime() < enteredAt.getTime() + RUN_BUDGET_MS - 2 * CALL_MAX_MS;
/** Lo que se reserva para preparar un barrido (limpiar, recuperar avisos, armar la cola) antes de la primera decisión. */
const SWEEP_PREP_MS = 5_000;
/** Lo que la recuperación de avisos deja libre para armar la cola, antes de la primera decisión. */
const RECOVERY_RESERVE_MS = 2_000;
/** Hasta cuándo este pedido puede empezar una decisión: también el plazo de la preparación del barrido (tomar el turno, limpiar, recuperar, armar la cola). */
const decideDeadline = (p: Pick<ProductionDeps, "enteredAt">): number => p.enteredAt.getTime() + RUN_BUDGET_MS - 2 * CALL_MAX_MS;
/** Hasta cuándo se puede cerrar el barrido (contar lo que quedó, leer el aviso pendiente, anotar el turno): el presupuesto entero del pedido. */
const closeDeadline = (p: Pick<ProductionDeps, "enteredAt">): number => p.enteredAt.getTime() + RUN_BUDGET_MS;
/** Toma el turno con el plazo de la preparación. Sin tiempo para tomarlo, es como si no tocara. */
async function claimTurn(p: ProductionDeps, by: "CRON" | "WEBHOOK"): Promise<string | null> {
  try { return await claimSweep(boundedDb(p.db, decideDeadline(p), () => p.now().getTime()), by); }
  catch (e) { if (isOutOfTime(e)) return null; throw e; }
}
/** ¿A un pedido le queda tiempo para tomar el turno del barrido: preparar y, además, empezar una decisión? */
export const canStillSweep = (enteredAt: Date, now: Date): boolean => canStillDecide(enteredAt, new Date(now.getTime() + SWEEP_PREP_MS));

/**
 * Barre con el turno tomado y deja anotado cómo terminó. Que esa anotación falle no cambia el resultado.
 * Si quedó trabajo sin cerrar (no llegó, o lo postergó) queda en PARTIAL: lo pendiente lo decide el turno
 * siguiente, cinco minutos después. No se adelanta: la limpieza y la recuperación ya se hicieron.
 */
async function sweepWithTurn(p: ProductionDeps, turn: string, limit: number, by: "CRON" | "WEBHOOK"): Promise<SweepResult> {
  try {
    const counted = await sweepCounting(p, { limit });
    const { left, incomplete } = counted;
    // El cierre también tiene plazo: sin tiempo, el turno lo cierra el siguiente.
    const close = boundedDb(p.db, closeDeadline(p), () => p.now().getTime());
    // Una falla de la recuperación deja el aviso pendiente hasta que la tarea programada confirme que lo recibió
    // (sweep-alert.ts): la vea un evento o la tarea. Si no se puede dejar, la tarea igual la ve en su respuesta.
    if (counted.result.recoveryFailed) await raiseAlert(close, by).catch(() => { console.error("[agent-runtime] no se pudo dejar el aviso de la falla"); });
    await finishSweep(close, turn, { ...countsOf(counted.result), left, ...(incomplete ? { incomplete: 1 } : {}) }, left > 0 || counted.result.failed > 0 || incomplete).catch(() => {});
    return counted.result;
  } catch (e) { await finishSweep(boundedDb(p.db, closeDeadline(p), () => p.now().getTime()), turn, null).catch(() => {}); throw e; }
}

/**
 * El barrido que pide la tarea programada, con el mismo límite que los eventos. `"busy"`: ya hubo uno
 * hace menos de cinco minutos. Con la variable del servidor apagada no hay turnos: solo se
 * vacía el texto vencido, y no se escribe nada más.
 */
export async function sweepOnSchedule(p: ProductionDeps, options: { limit: number }): Promise<SweepResult | "busy"> {
  if (runtimeMode(p.env) === "apagado") return sweep(p, options);
  // Igual que un evento: sin margen para decidir, no se toma el turno.
  if (!canStillSweep(p.enteredAt, p.now())) return "busy";
  const turn = await claimTurn(p, "CRON");
  return turn === null ? "busy" : sweepWithTurn(p, turn, options.limit, "CRON");
}

/**
 * El barrido que dispara un evento de Emozion, ya contestado: como máximo uno cada cinco minutos entre
 * todos los procesos. `null`: no tocaba, o a este pedido ya no le queda tiempo para decidir nada.
 * Apagado por la variable del servidor no toca la base.
 */
export async function sweepOnEvent(p: ProductionDeps, options: { limit: number }): Promise<SweepResult | null> {
  if (runtimeMode(p.env) === "apagado") return null;
  // Sin margen no se toma el turno: lo gastaría sin recuperar nada. Lo toma el evento siguiente.
  if (!canStillSweep(p.enteredAt, p.now())) return null;
  const turn = await claimTurn(p, "WEBHOOK");
  return turn === null ? null : sweepWithTurn(p, turn, options.limit, "WEBHOOK");
}
