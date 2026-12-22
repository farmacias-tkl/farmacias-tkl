/**
 * Decide los turnos pendientes de UNA conversación real (19/12).
 *
 * Toma el permiso de la conversación, arma la foto con lo que hay en la base, corre el motor por la
 * única entrada del contrato (turn.ts), revalida contra una foto nueva como lo va a hacer el canal
 * (core/turn.ts) y deja la decisión registrada. Si mientras decidía llegó otro mensaje, decide de
 * nuevo con todo. Al final suelta el permiso.
 *
 * NO PUBLICA NADA. Este archivo no conoce el canal: no importa ningún adaptador ni hace pedidos a
 * ningún servicio. Deja la decisión en AgentTurn y nada más. Publicar es de otra pieza, que lee
 * AgentAction; acá no se escribe ninguna acción.
 *
 * Lo que el motor necesita (modelo, conocimiento, mapas, configuración) lo trae quien llama.
 */
import { randomUUID } from "node:crypto";
import type { Decision, DecideDeps } from "../core/decide";
import { withOrderForm } from "../core/order-agent";
import type { OrderForm } from "../core/order-form";
import { revalidate, type Revalidation } from "../core/revalidate";
import { runTurn as turnWithCheck } from "../core/turn";
import type { ConversationSnapshot } from "../core/types";
import { buildRuntimeSnapshot, type RuntimeMessage, type RuntimeSettings } from "./snapshot";
import { noteAfterCheck, storedNote } from "./stored-note";
import { failureCode } from "./failure-code";
import {
  ConfigChanged, LeaseLost, MAX_FAILURES, beginAttempt, claim, decidedAsResolved, enteredAt, failTurn, finishTurn, loadConversation, noteUnrecordedCalls, pendingHold, postpone, release, renew, sameAsLoaded, settled, undoAttempt,
  type Behind, type Hold, type RuntimeRoot, type TurnMode, type TurnRecord,
} from "./store";
import { readStoredState, runTurn, type StoredState, type TurnResult } from "./turn";

/** Cuánto vale el permiso. Más que lo que puede tardar un turno con sus llamadas al modelo. */
export const LEASE_MS = 120_000;
/** Cuántas veces se decide en una misma corrida si siguen llegando mensajes. Lo que quede lo toma la corrida siguiente. */
export const MAX_ROUNDS = 3;

/** Lo que el motor necesita para un turno, leído en el momento: el conocimiento y la configuración pueden haber cambiado. */
export interface TurnContext {
  /** El modo que vale ahora (config.ts). */
  mode: TurnMode;
  deps: DecideDeps;
  settings: RuntimeSettings;
  knowledgeVersion: number | null;
  /** La versión de la configuración con que se decide. */
  configVersion: number | null;
  /**
   * Si viene, la decisión se guarda solo si esa sigue siendo la última versión guardada: se
   * comprueba en la misma transacción que la guarda (store.ts, finishTurn).
   */
  lockedConfigVersion?: number | null;
  /** Un mensaje más viejo que esto no se decide. */
  maxAgeMs: number;
  /**
   * Un mensaje anterior a esto tampoco: es desde cuándo vale la configuración con que se decide.
   * Lo que entró antes de prender el agente (o de cambiarle la configuración) no se decide después.
   */
  notBefore?: Date | null;
  /**
   * Si lo que quedó de un turno se usa en el siguiente. Solo cuando el cliente recibió de verdad
   * lo que el agente decidió: en sombra no, porque una pregunta que el agente "hizo" nunca le
   * llegó, y lo que el cliente escriba después no la contesta.
   */
  carryState: boolean;
  /** ¿Queda margen en el tope de gasto del día para decidir una vez más? Se pregunta antes de cada decisión, también de un reintento. */
  canSpend(): Promise<boolean>;
  /**
   * ¿La prueba de fuga está aprobada y vigente para el filtro de este contexto (el código del
   * filtro y la lista de obras sociales que recibe el motor)? Se pregunta antes de cada decisión,
   * también de decidir de nuevo: sin eso no sale ninguna conversación real al modelo, tampoco en
   * sombra. `LEAK_GATE`: no está aprobada o dejó de valer. `LEAK_GATE_ERROR`: no se pudo
   * comprobar, y entonces tampoco sale. `SWITCHED_OFF`: el agente se apagó.
   */
  leakGate(): Promise<LeakState>;
  /**
   * Si en el medio de la decisión una salida (al modelo o al mapa) quedó frenada porque el agente
   * se apagó o la prueba dejó de valer, el motivo. La decisión que salió así no vale: se descarta.
   */
  stopped(): Stop | null;
  /** Cuántas llamadas al modelo de este contexto salieron y no se pudieron anotar en el registro de consumo. */
  unrecorded?(): number;
}

export type LeakState = "ok" | "LEAK_GATE" | "LEAK_GATE_ERROR" | "SWITCHED_OFF";
/**
 * Por qué quedó frenada una salida en el medio de una decisión: lo de la prueba de fuga y el
 * apagado, o que la conversación dejó de ser del agente (`PAUSED`: el operador la pausó;
 * `HUMAN_ASSIGNED`: la tomó una persona; `GONE`: ya no se puede leer). `BEHIND`: la base quedó
 * atrasada respecto de lo que ya se recibió de esa conversación; no es un motivo para descartar el
 * mensaje: no se guarda nada y el trabajo queda anotado para después.
 */
export type Stop = Exclude<LeakState, "ok"> | "PAUSED" | "HUMAN_ASSIGNED" | "GONE" | Behind;

/** El agente está apagado: por la variable del servidor, por la configuración, o porque no hay una configuración válida. */
export type Off = { off: true };
const isOff = (c: TurnContext | Off): c is Off => "off" in c;

export interface WorkerDeps {
  db: RuntimeRoot;
  /**
   * El contexto de ahora. Se pide antes de decidir y otra vez antes de revalidar. Con el permiso
   * tomado se le pasa, para que cada salida compruebe que sigue siendo de esta corrida.
   */
  context(lease?: { token: string }): Promise<TurnContext | Off>;
  now(): Date;
  agentVersion: string | null;
  /** Hasta cuándo puede empezar una decisión nueva. Lo que no entra queda pendiente para la corrida siguiente. */
  deadline?: Date;
  /**
   * El evento que disparó esta corrida traía la pausa del operador o una persona asignada, y la
   * base puede no tenerlo todavía. Vale para ESE mensaje (`externalMessageId`, su id en Emozion;
   * `null`: no se sabe cuál es, y vale para el que se decidiría): no se decide, pese a lo que diga
   * la base, y queda registrado el motivo. A un mensaje posterior, que entró sin eso, no se le aplica.
   */
  held?: { why: Hold; externalMessageId: string | null };
  /** Cuántas llamadas llegaron al servicio y cuántas lecturas de control fallaron en toda la corrida, hasta ahora. */
  outcomes?(): { sent: number; failedReads: number };
  /**
   * `false`: si la base está atrasada al empezar, no se espera a que se ponga al día; el trabajo
   * queda para la pasada siguiente. Es lo que usa el barrido, que vuelve solo. Por defecto se
   * espera un instante: después de un mensaje, lo normal es que la ingesta termine enseguida.
   */
  patient?: boolean;
  /** Solo para las pruebas: corre justo después de decidir y antes de guardar. */
  afterDecide?(): Promise<void>;
}

export type WorkerOutcome =
  /** No había trabajo, o la conversación la está decidiendo otro. */
  | { ran: false; reason: "idle_or_busy" }
  /** El agente está apagado: no se tocó nada y el trabajo sigue anotado. */
  | { ran: false; reason: "off" }
  /** `behind`: la base estaba atrasada respecto de lo ya recibido y el trabajo quedó para después, sin guardar nada. */
  | { ran: true; turns: number; skipped: number; failed: boolean; lostLease: boolean; behind?: true };

/** La configuración con que se decidió, sin el alcance ni los dominios: lo que cambia una decisión. */
const configOf = (s: ConversationSnapshot, configVersion: number | null) => ({
  version: configVersion, mode: s.config.mode, enabledTopics: [...s.config.enabledTopics], replyStyle: s.config.replyStyle ?? null, geolocation: s.config.geolocation ?? null,
  geoUses: (s.config as { geoUses?: unknown }).geoUses ?? null, masterSwitch: s.masterSwitch,
});

/**
 * Por qué una conversación con trabajo no se decidió. `ATTEMPTS`: ese mensaje ya tuvo sus intentos
 * y ninguno terminó. `GONE`: al decidir de nuevo, la conversación ya no se pudo leer.
 */
export type Skip = "STALE" | "BUDGET" | "SWITCHED_OFF" | "LEAK_GATE" | "LEAK_GATE_ERROR" | "ATTEMPTS" | "GONE" | "PAUSED" | "HUMAN_ASSIGNED" | "UNRECORDED";
/** Después de estos no se sigue en la misma corrida: lo que quede pendiente lo toma la siguiente. */
const STOPS: ReadonlySet<Skip> = new Set(["SWITCHED_OFF", "LEAK_GATE", "LEAK_GATE_ERROR"]);
class Skipped extends Error { constructor(readonly why: Skip) { super(why); this.name = "Skipped"; } }
/** La base está atrasada respecto de lo ya recibido: no se decide ni se guarda nada ahora. El trabajo sigue anotado. */
class NotSettled extends Error { constructor() { super("BEHIND"); this.name = "NotSettled"; } }

/** El momento del mensaje que dispara el trabajo, según Emozion. */
const triggerAt = (s: ConversationSnapshot): Date | null => s.messages.find((m) => m.id === s.triggerMessageId)?.at ?? null;

/**
 * Un mensaje que no se decide con ese contexto: es viejo (quedó de una caída larga), o entró antes
 * de que valiera la configuración con que se decide (lo que estaba de antes de prender el agente,
 * o de cambiarle la configuración). La antigüedad se mide con la hora que le puso Emozion. Desde
 * cuándo vale la configuración se compara con la hora en que el mensaje entró a la plataforma
 * (`entered`: la primera recepción de su evento, no cuándo quedó guardado): un mensaje enviado un
 * instante antes y recibido después sí se decide; uno recibido antes y guardado después, no.
 */
function stale(c: TurnContext, s: ConversationSnapshot, entered: Date | null, now: Date): boolean {
  const sent = triggerAt(s);
  if (sent !== null && now.getTime() - sent.getTime() > c.maxAgeMs) return true;
  if (c.notBefore == null) return false;
  const at = entered ?? sent;
  return at !== null && at.getTime() < c.notBefore.getTime();
}

/** El último mensaje público del cliente con algo adentro: el mismo que la foto toma como disparador. Las filas vienen en orden. */
const lastCustomer = (rows: readonly RuntimeMessage[]): string | null =>
  [...rows].reverse().find((m) => m.author === "CUSTOMER" && !m.isPrivate && ((m.body ?? "").trim() !== "" || m.attachmentType !== null))?.id ?? null;

function record(input: {
  unrecordedCalls: number; mode: TurnMode; snapshot: ConversationSnapshot; decision: Decision; note: string | null; check: Revalidation; redecided: string | null;
  agentVersion: string | null; knowledgeVersion: number | null; configVersion: number | null; ms: number;
}): TurnRecord {
  const d = input.decision;
  return {
    id: randomUUID(), triggerMessageId: input.snapshot.triggerMessageId, segmentStartAt: input.snapshot.segmentStartAt, mode: input.mode,
    status: input.check.action === "discard" ? "DESCARTADO" : "DECIDIDO",
    action: d.action, reason: d.reason, gate: d.gate ?? null, topic: d.topic ?? null, template: d.template ?? null, needsHuman: d.needsHuman === true, priority: d.priority === true,
    text: d.text ?? null, note: storedNote(input.note), decision: d, checkAction: input.check.action, checkReason: input.check.reason, redecided: input.redecided,
    agentVersion: input.agentVersion, knowledgeVersion: input.knowledgeVersion, config: configOf(input.snapshot, input.configVersion), failure: null, ms: input.ms, unrecordedCalls: input.unrecordedCalls,
  };
}

export async function runConversation(conversationId: string, w: WorkerDeps): Promise<WorkerOutcome> {
  // Apagado no se toma nada: el trabajo sigue anotado y, si vuelve a prenderse, lo viejo vence solo.
  let off = false;
  // Si el contexto no se puede leer, el fallo se registra más abajo, con el permiso tomado.
  try { off = isOff(await w.context()); } catch { /* sigue */ }
  if (off) return { ran: false, reason: "off" };
  const token = randomUUID();
  let claimed = await claim(w.db, conversationId, token, LEASE_MS);
  if (claimed === null) return { ran: false, reason: "idle_or_busy" };
  let turns = 0, skipped = 0, failed = false, lostLease = false, behind = false;
  let previous: string | null = null;
  const shotOf = (loaded: NonNullable<Awaited<ReturnType<typeof loadConversation>>>, settings: RuntimeSettings) => buildRuntimeSnapshot(loaded.conversation, loaded.messages, settings, w.now());
  /**
   * ¿Ese mensaje no se decide por lo que traía un evento y la base todavía no tiene? O el evento que
   * disparó esta corrida (si es el de ese mensaje, o el del último que entró aunque venga vacío), o
   * el de un mensaje cuyo aviso todavía no quedó anotado. Y si la base está atrasada respecto de lo
   * ya recibido, tampoco se decide ahora. Se pregunta con CADA foto: antes de decidir, antes de
   * decidir de nuevo y antes de guardar.
   */
  const holdOn = async (rows: readonly RuntimeMessage[], triggerId: string, wait: boolean): Promise<Hold | Behind | null> => {
    const lastAny = [...rows].reverse().find((m) => m.author === "CUSTOMER" && !m.isPrivate);
    const ids = [rows.find((m) => m.id === triggerId)?.externalMessageId, lastAny?.externalMessageId].filter((id): id is string => typeof id === "string");
    if (w.held !== undefined && (w.held.externalMessageId === null || ids.includes(w.held.externalMessageId))) return w.held.why;
    return wait ? settled(() => pendingHold(w.db, conversationId, ids)) : pendingHold(w.db, conversationId, ids);
  };
  /**
   * Lo mismo, cortando: la pausa o la persona descartan ese mensaje y queda el motivo; la base atrasada lo deja para después.
   * Devuelve si hubo que ESPERAR a que la base se pusiera al día: en ese caso lo que se leyó antes de la espera quedó viejo.
   */
  const guard = async (rows: readonly RuntimeMessage[], triggerId: string, wait = true): Promise<boolean> => {
    let hold = await holdOn(rows, triggerId, false);
    const waited = hold === "BEHIND" && wait;
    if (waited) hold = await holdOn(rows, triggerId, true);
    if (hold === "BEHIND") throw new NotSettled();
    if (hold !== null) throw new Skipped(hold);
    return waited;
  };
  /** Cuántas veces se lee la conversación de nuevo si cada lectura quedó vieja. Después, queda para la corrida siguiente. */
  const REREADS = 3;
  /**
   * Lee la conversación (`read`) y comprueba que lo ya recibido no la frena. Si para eso hubo que esperar a que la base se
   * pusiera al día, lo leído antes de la espera quedó viejo (la ingesta pudo aplicar una pausa, una persona, otro mensaje):
   * se lee de nuevo, así entre la foto que se usa y esa comprobación no queda ninguna espera. Con `loaded`, además, la
   * conversación tiene que seguir como en esa lectura: un cambio que la ingesta recibió y procesó entero mientras tanto no
   * deja ningún evento pendiente, pero la foto ya no vale.
   */
  type Read<T> = { value: T; rows: null } | { value: T; rows: readonly RuntimeMessage[]; trigger: string; loaded?: NonNullable<Awaited<ReturnType<typeof loadConversation>>> };
  const upToDate = async <T>(read: () => Promise<Read<T>>, wait = true): Promise<T> => {
    for (let reads = 1; ; reads++) {
      const got = await read();
      if (got.rows === null) return got.value;
      const waited = await guard(got.rows, got.trigger, wait);
      if (!waited && (got.loaded === undefined || await sameAsLoaded(w.db, conversationId, got.loaded))) return got.value;
      if (reads >= REREADS) throw new NotSettled();
    }
  };
  /** Cuándo entró el mensaje que se decide, si el contexto lo necesita. */
  const enteredOf = (c: TurnContext, s: ConversationSnapshot) => (c.notBefore == null ? null : enteredAt(w.db, s.triggerMessageId));
  try {
    for (let round = 1; round <= MAX_ROUNDS && claimed !== null; round++) {
      const seq = claimed.dirtySeq;
      const started = Date.now();
      let trigger: string | null = null, segment: Date | null = null, mode: TurnMode = "sombra";
      // El mensaje sobre el que se cuentan los intentos de esta vuelta, y si este ya quedó contado.
      let attemptOn: string | null = null, counted = false;
      // Los contextos con que se llamó al modelo en esta vuelta: de ellos sale cuántas llamadas no se pudieron anotar.
      const used: TurnContext[] = [];
      // Lo de este mensaje: desde acá.
      let since = w.outcomes?.() ?? { sent: 0, failedReads: 0 };
      const unrecordedOf = () => used.reduce((sum, c) => sum + (c.unrecorded?.() ?? 0), 0);
      // Esta vuelta no guarda su turno. Pero una llamada suya que no se pudo anotar en el consumo queda contada igual.
      const keepCount = async () => {
        const calls = unrecordedOf();
        if (calls === 0 || trigger === null) return;
        try { await noteUnrecordedCalls(w.db, { conversationId, triggerMessageId: trigger, segmentStartAt: segment, mode, agentVersion: w.agentVersion, calls }); }
        catch { console.error("[agent-runtime] no se pudo dejar contada una llamada sin anotar"); }
      };
      // El permiso ya no es de esta corrida: no guarda nada.
      const lost = async () => { lostLease = true; await keepCount(); };
      // Sin tiempo para una decisión más: queda pendiente para la corrida siguiente.
      if (w.deadline !== undefined && w.now().getTime() >= w.deadline.getTime()) break;
      try {
        const loaded = await loadConversation(w.db, conversationId);
        // El último mensaje público del cliente: si el contexto no se puede armar, el fallo queda anotado contra ese mensaje.
        trigger = lastCustomer(loaded?.messages ?? []);
        attemptOn = trigger;
        const first = await w.context({ token });
        // Se apagó: no se decide nada más. Lo pendiente queda anotado.
        if (isOff(first)) break;
        mode = first.mode;
        // La pausa o la persona que traía el evento de ese mensaje pesan más que todo lo demás (que la conversación
        // figure resuelta, que ya se haya decidido, que la respuesta no necesite al modelo): no se decide, y queda el motivo.
        // Y si la base está atrasada respecto de lo que ya se recibió, no se decide ahora: el trabajo queda anotado. Si
        // se puso al día mientras se esperaba, la conversación se lee de nuevo: la foto de antes quedó vieja.
        let firstRead = true;
        const snapshot = await upToDate<ConversationSnapshot | null>(async () => {
          const now = firstRead ? loaded : await loadConversation(w.db, conversationId);
          firstRead = false;
          const shot = now === null ? null : shotOf(now, first.settings);
          if (shot === null || now === null) return { value: null, rows: null };
          trigger = shot.triggerMessageId; attemptOn = trigger; segment = shot.segmentStartAt;
          return { value: shot, rows: now.messages, trigger: shot.triggerMessageId };
        }, w.patient !== false);
        // Ese mensaje ya se decidió (un evento repetido)... salvo que se haya decidido cuando la conversación todavía
        // figuraba resuelta y ahora esté abierta: el mensaje que reabre puede llegar antes que el cambio de estado.
        const repeated = snapshot !== null && snapshot.triggerMessageId === claimed.lastTriggerMessageId
          && !(snapshot.status !== "resolved" && await decidedAsResolved(w.db, conversationId, snapshot.triggerMessageId));
        // Nada que decidir: la conversación no está, el cliente no escribió, o ese mensaje ya se decidió.
        if (snapshot === null || repeated) {
          const { behind } = await finishTurn(w.db, { conversationId, token, seq, stored: null, segmentStartAt: null, turn: null });
          skipped++;
          if (!behind) break;
          claimed = await renew(w.db, conversationId, token, LEASE_MS);
          continue;
        }
        // De acá en más, el disparador es el de la foto: contra ese se cuentan el intento y un fallo.
        trigger = snapshot.triggerMessageId; attemptOn = trigger; segment = snapshot.segmentStartAt;
        // Lo guardado vale solo para el mismo tramo: después de una reapertura la conversación empieza de nuevo.
        const sameSegment = claimed.segmentStartAt !== null && snapshot.segmentStartAt !== null && new Date(claimed.segmentStartAt).getTime() === snapshot.segmentStartAt.getTime();
        const prior: StoredState | null = first.carryState && sameSegment ? readStoredState(claimed.stored) : null;
        // Un mensaje viejo (quedó de antes de prender el agente, o de una caída larga) no se decide.
        if (stale(first, snapshot, await enteredOf(first, snapshot), w.now())) throw new Skipped("STALE");
        // Sin la prueba de fuga aprobada y vigente no sale nada al modelo. Va antes del tope: no reserva gasto.
        const leak = await first.leakGate();
        if (leak !== "ok") throw new Skipped(leak);
        if (!(await first.canSpend())) throw new Skipped("BUDGET");
        // El intento queda contado antes de la primera llamada: si este proceso muere en el medio, la cuenta ya está.
        const attempts = await beginAttempt(w.db, conversationId, token, attemptOn);
        counted = true;
        if (attempts > MAX_FAILURES) throw new Skipped("ATTEMPTS");
        let context: TurnContext = first;
        used.push(first);
        // La conversación tal como estaba en la última revalidación.
        let checked: ConversationSnapshot | null = null;
        let last: { snapshot: ConversationSnapshot; result: TurnResult } | null = null;
        // Decidir, revalidar contra una foto nueva y, si algo cambió, decidir una vez más: igual que el canal.
        const made = await turnWithCheck<TurnResult>({
          decide: async (n) => {
            let shot = snapshot;
            if (n === 2) {
              // Una llamada de esta corrida no se pudo anotar en el consumo: no sale otra sin dejar eso contado. El
              // turno se cierra con esa cuenta, y lo que quede pendiente se decide después, con el tope ya al día.
              if (unrecordedOf() > 0) throw new Skipped("UNRECORDED");
              const next = await w.context({ token });
              if (isOff(next)) throw new Skipped("SWITCHED_OFF");
              // Decidir de nuevo vuelve a mandar la conversación al modelo y a gastar: la prueba de fuga y el tope se miran otra vez.
              const leakNow = await next.leakGate();
              if (leakNow !== "ok") throw new Skipped(leakNow);
              if (!(await next.canSpend())) throw new Skipped("BUDGET");
              context = next;
              used.push(next);
              const before = trigger;
              // La foto es otra: la pausa o la persona que traía el evento del mensaje nuevo frenan igual que al empezar,
              // también a una respuesta que no necesita al modelo. Si hubo que esperar a la base, se lee de nuevo.
              const fresh = await upToDate<ConversationSnapshot>(async () => {
                const again = await loadConversation(w.db, conversationId);
                const shotNow = again === null ? null : shotOf(again, next.settings);
                // La conversación ya no se puede leer (no está, o pasó el máximo de mensajes): no se decide con la foto vieja.
                if (shotNow === null || again === null) throw new Skipped("GONE");
                trigger = shotNow.triggerMessageId; segment = shotNow.segmentStartAt;
                return { value: shotNow, rows: again.messages, trigger: shotNow.triggerMessageId };
              });
              // Si mientras tanto entró otro mensaje, la decisión nueva es sobre ese: el registro y el intento van contra él.
              const moved = fresh.triggerMessageId !== before;
              // La configuración pudo cambiar entre la revalidación y esta vuelta: lo que entró antes de la nueva no se decide con ella.
              if (stale(next, fresh, await enteredOf(next, fresh), w.now())) throw new Skipped("STALE");
              if (moved) {
                // Antes de pagar por un mensaje distinto queda contado su intento: si el proceso muere acá, no vuelve con la tanda entera.
                attemptOn = trigger;
                // Lo gastado hasta acá fue por el mensaje anterior: no se le cuenta a este.
                since = w.outcomes?.() ?? since;
                if ((await beginAttempt(w.db, conversationId, token, attemptOn)) > MAX_FAILURES) throw new Skipped("ATTEMPTS");
              }
              shot = fresh;
            }
            const result = await runTurn(shot, context.deps, prior);
            // Alguna salida quedó frenada en el medio: lo que el motor armó con esa falla no es una decisión.
            const stopped = context.stopped();
            if (stopped === "BEHIND") throw new NotSettled();
            if (stopped !== null) throw new Skipped(stopped);
            last = { snapshot: shot, result };
            return { decision: result.decision, form: result.order.form, value: result };
          },
          check: async (decision, form: OrderForm | null) => {
            await w.afterDecide?.();
            const fresh = await w.context({ token });
            // Se apagó mientras decidía: lo decidido no vale, y no se guarda (tampoco su texto).
            if (isOff(fresh)) throw new Skipped("SWITCHED_OFF");
            // Dirección guardó otra configuración mientras se decidía: lo decidido con la anterior no vale, y el
            // mensaje entró antes de la nueva. No se guarda el texto ni se decide de nuevo.
            if (fresh.configVersion !== context.configVersion) throw new Skipped("STALE");
            return upToDate<Revalidation>(async () => {
              const again = await loadConversation(w.db, conversationId);
              const now = again === null ? null : shotOf(again, fresh.settings);
              // La conversación ya no está, o quedó sin nada del cliente: no se ejecuta nada.
              if (now === null || again === null) return { value: { action: "discard", reason: "OTHER_CONVERSATION" }, rows: null };
              checked = now;
              const verdict = revalidate(decision, withOrderForm(now, form), { knowledge: fresh.deps.knowledge, branchNames: fresh.deps.branchNames }, form);
              // Lo que se va a guardar tal cual: se mira una vez más lo que ya se recibió de esa conversación. Una decisión que no
              // llamó al modelo (o cuya última salida fue antes) no pasó por el control de cada salida. Y la revalidación vale
              // solo si la foto con que se hizo sigue siendo la conversación: si la base se puso al día mientras se esperaba, o
              // la ingesta aplicó un cambio entero mientras tanto (la pausa del operador, una persona), se revalida de nuevo.
              return verdict.action === "keep" || verdict.action === "derive" ? { value: verdict, rows: again.messages, trigger: now.triggerMessageId, loaded: again } : { value: verdict, rows: null };
            });
          },
        });
        const done = last as { snapshot: ConversationSnapshot; result: TurnResult } | null;
        if (done === null) throw new Error("sin decisión");
        const turn = record({
          unrecordedCalls: unrecordedOf(), mode, snapshot: done.snapshot, decision: made.decision, note: noteAfterCheck(done.result.order.note, made.check.action, checked), check: made.check, redecided: made.redecided,
          agentVersion: w.agentVersion, knowledgeVersion: context.knowledgeVersion, configVersion: context.configVersion, ms: Date.now() - started,
        });
        let closed: { behind: boolean; turnId: string | null };
        try {
          closed = await finishTurn(w.db, {
            conversationId, token, seq, stored: context.carryState ? done.result.stored : null, segmentStartAt: done.snapshot.segmentStartAt, turn, supersedes: previous,
            configVersion: context.lockedConfigVersion ?? null,
          });
        } catch (e) {
          // Dirección guardó otra configuración justo antes de que esto quedara guardado: lo decidido con la anterior no vale, ni queda su texto.
          if (e instanceof ConfigChanged) throw new Skipped("STALE");
          throw e;
        }
        const { behind, turnId } = closed;
        // La fila que quedó: si reemplazó a un fallo anterior, conserva el id de aquel.
        previous = turnId;
        turns++;
        if (!behind) break;
        claimed = await renew(w.db, conversationId, token, LEASE_MS);
      } catch (e) {
        if (e instanceof LeaseLost) { await lost(); break; }
        // La base estaba atrasada: no se guarda nada y el trabajo sigue anotado, al final de la cola.
        if (e instanceof NotSettled) {
          behind = true;
          await keepCount();
          // Postergar no es fallar: el intento que se había contado se devuelve. Así un mensaje que se posterga varias veces
          // no termina descartado por intentos sin haberse decidido. La cuenta de intentos corta a un mensaje que hace caer
          // al proceso una y otra vez; una postergación no se repite sola: mientras la base siga atrasada la corrida siguiente
          // frena antes de llamar al modelo, y para postergarse otra vez después de llamarlo tiene que entrar otro evento en
          // el medio de esa decisión. Lo que se gastó queda anotado y cuenta contra el tope del día.
          // Salvo que la postergación venga de una lectura de control que falló después de gastar: eso sí se puede repetir
          // solo, sin otro evento. Queda contado, y termina en el límite de intentos en vez de gastar de nuevo sin fin.
          const now = w.outcomes?.() ?? since;
          const spent = now.sent > since.sent && now.failedReads > since.failedReads;
          if (counted && !spent) { try { await undoAttempt(w.db, conversationId, token, attemptOn); } catch { /* queda contado */ } }
          try { await postpone(w.db, conversationId, token); } catch { /* queda donde estaba */ }
          break;
        }
        const blank = { action: null, reason: null, gate: null, topic: null, template: null, needsHuman: false, priority: false, text: null, note: null, decision: null, redecided: null, knowledgeVersion: null, config: null };
        // No se decidió y no se llamó al modelo (vencido, sin la prueba de fuga, sin margen en el tope, o apagado en el medio): queda registrado y el mensaje se da por visto.
        if (e instanceof Skipped && trigger !== null) {
          try {
            const { behind } = await finishTurn(w.db, {
              conversationId, token, seq, stored: null, segmentStartAt: segment, supersedes: previous,
              turn: { ...blank, id: randomUUID(), triggerMessageId: trigger, segmentStartAt: segment, mode, status: "DESCARTADO", checkAction: "discard", checkReason: e.why, agentVersion: w.agentVersion, failure: null, ms: Date.now() - started, unrecordedCalls: unrecordedOf() },
            });
            skipped++;
            if (behind && !STOPS.has(e.why)) { claimed = await renew(w.db, conversationId, token, LEASE_MS); continue; }
          } catch (again) { if (again instanceof LeaseLost) await lost(); else failed = true; }
          break;
        }
        failed = true;
        const turn: TurnRecord | null = trigger === null ? null : {
          id: randomUUID(), triggerMessageId: trigger, segmentStartAt: segment, mode, status: "FALLO", action: null, reason: null, gate: null, topic: null, template: null,
          needsHuman: false, priority: false, text: null, note: null, decision: null, checkAction: null, checkReason: null, redecided: null,
          agentVersion: w.agentVersion, knowledgeVersion: null, config: null, failure: failureCode(e), ms: Date.now() - started, unrecordedCalls: unrecordedOf(),
        };
        try { await failTurn(w.db, { conversationId, token, seq, messageId: attemptOn, counted, turn }); } catch (again) { if (again instanceof LeaseLost) await lost(); }
        break;
      }
    }
  } finally {
    // Si el permiso ya es de otro, esto no toca nada.
    try { await release(w.db, conversationId, token); } catch { /* vence solo */ }
  }
  return { ran: true, turns, skipped, failed, lostLease, ...(behind ? { behind: true as const } : {}) };
}
