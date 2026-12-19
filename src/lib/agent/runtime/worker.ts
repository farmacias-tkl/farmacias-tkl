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
import { buildRuntimeSnapshot, type RuntimeSettings } from "./snapshot";
import { LeaseLost, claim, failTurn, finishTurn, loadConversation, release, renew, type RuntimeRoot, type TurnMode, type TurnRecord } from "./store";
import { readStoredState, runTurn, type StoredState, type TurnResult } from "./turn";

/** Cuánto vale el permiso. Más que lo que puede tardar un turno con sus llamadas al modelo. */
export const LEASE_MS = 120_000;
/** Cuántas veces se decide en una misma corrida si siguen llegando mensajes. Lo que quede lo toma la corrida siguiente. */
export const MAX_ROUNDS = 3;

/** Lo que el motor necesita para un turno, leído en el momento: el conocimiento puede haber cambiado. */
export interface TurnContext {
  deps: DecideDeps;
  settings: RuntimeSettings;
  knowledgeVersion: number | null;
}

export interface WorkerDeps {
  db: RuntimeRoot;
  mode: TurnMode;
  /** El contexto de ahora. Se pide antes de decidir y otra vez antes de revalidar. */
  context(): Promise<TurnContext>;
  now(): Date;
  agentVersion: string | null;
  /** Solo para las pruebas: corre justo después de decidir y antes de guardar. */
  afterDecide?(): Promise<void>;
}

export type WorkerOutcome =
  /** No había trabajo, o la conversación la está decidiendo otro. */
  | { ran: false; reason: "idle_or_busy" }
  | { ran: true; turns: number; skipped: number; failed: boolean; lostLease: boolean };

/** El código fijo de un fallo: el nombre de la clase del error, nunca su mensaje (puede traer datos de la base). */
function failureCode(e: unknown): string {
  const name = e instanceof Error ? e.name : "desconocido";
  return /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(name) ? name : "Error";
}

/** La configuración con que se decidió, sin el alcance ni los dominios: lo que cambia una decisión. */
const configOf = (s: ConversationSnapshot) => ({ mode: s.config.mode, enabledTopics: [...s.config.enabledTopics], replyStyle: s.config.replyStyle ?? null, geolocation: s.config.geolocation ?? null, masterSwitch: s.masterSwitch });

function record(input: {
  mode: TurnMode; snapshot: ConversationSnapshot; decision: Decision; note: string | null; check: Revalidation; redecided: string | null;
  agentVersion: string | null; knowledgeVersion: number | null; ms: number;
}): TurnRecord {
  const d = input.decision;
  return {
    id: randomUUID(), triggerMessageId: input.snapshot.triggerMessageId, segmentStartAt: input.snapshot.segmentStartAt, mode: input.mode,
    status: input.check.action === "discard" ? "DESCARTADO" : "DECIDIDO",
    action: d.action, reason: d.reason, gate: d.gate ?? null, topic: d.topic ?? null, template: d.template ?? null, needsHuman: d.needsHuman === true, priority: d.priority === true,
    text: d.text ?? null, note: input.note, decision: d, checkAction: input.check.action, checkReason: input.check.reason, redecided: input.redecided,
    agentVersion: input.agentVersion, knowledgeVersion: input.knowledgeVersion, config: configOf(input.snapshot), failure: null, ms: input.ms,
  };
}

export async function runConversation(conversationId: string, w: WorkerDeps): Promise<WorkerOutcome> {
  const token = randomUUID();
  let claimed = await claim(w.db, conversationId, token, LEASE_MS);
  if (claimed === null) return { ran: false, reason: "idle_or_busy" };
  let turns = 0, skipped = 0, failed = false, lostLease = false;
  let previous: string | null = null;
  try {
    for (let round = 1; round <= MAX_ROUNDS && claimed !== null; round++) {
      const seq = claimed.dirtySeq;
      const started = Date.now();
      let trigger: string | null = null, segment: Date | null = null;
      try {
        const loaded = await loadConversation(w.db, conversationId);
        const first = await w.context();
        const snapshot = loaded === null ? null : buildRuntimeSnapshot(loaded.conversation, loaded.messages, first.settings, w.now());
        // Nada que decidir: la conversación no está, el cliente no escribió, o ese mensaje ya se decidió (un evento repetido).
        if (snapshot === null || snapshot.triggerMessageId === claimed.lastTriggerMessageId) {
          const { behind } = await finishTurn(w.db, { conversationId, token, seq, stored: null, segmentStartAt: null, turn: null });
          skipped++;
          if (!behind) break;
          claimed = await renew(w.db, conversationId, token, LEASE_MS);
          continue;
        }
        trigger = snapshot.triggerMessageId; segment = snapshot.segmentStartAt;
        // Lo guardado vale solo para el mismo tramo: después de una reapertura la conversación empieza de nuevo.
        const sameSegment = claimed.segmentStartAt !== null && snapshot.segmentStartAt !== null && new Date(claimed.segmentStartAt).getTime() === snapshot.segmentStartAt.getTime();
        const prior: StoredState | null = sameSegment ? readStoredState(claimed.stored) : null;
        let context = first;
        let last: { snapshot: ConversationSnapshot; result: TurnResult } | null = null;
        // Decidir, revalidar contra una foto nueva y, si algo cambió, decidir una vez más: igual que el canal.
        const made = await turnWithCheck<TurnResult>({
          decide: async (n) => {
            let shot = snapshot;
            if (n === 2) {
              context = await w.context();
              const again = await loadConversation(w.db, conversationId);
              shot = (again === null ? null : buildRuntimeSnapshot(again.conversation, again.messages, context.settings, w.now())) ?? snapshot;
            }
            const result = await runTurn(shot, context.deps, prior);
            last = { snapshot: shot, result };
            return { decision: result.decision, form: result.order.form, value: result };
          },
          check: async (decision, form: OrderForm | null) => {
            await w.afterDecide?.();
            const fresh = await w.context();
            const again = await loadConversation(w.db, conversationId);
            const now = again === null ? null : buildRuntimeSnapshot(again.conversation, again.messages, fresh.settings, w.now());
            // La conversación ya no está, o quedó sin nada del cliente: no se ejecuta nada.
            if (now === null) return { action: "discard", reason: "OTHER_CONVERSATION" };
            return revalidate(decision, withOrderForm(now, form), { knowledge: fresh.deps.knowledge, branchNames: fresh.deps.branchNames }, form);
          },
        });
        const done = last as { snapshot: ConversationSnapshot; result: TurnResult } | null;
        if (done === null) throw new Error("sin decisión");
        const turn = record({
          mode: w.mode, snapshot: done.snapshot, decision: made.decision, note: made.check.action === "keep" ? done.result.order.note : null, check: made.check, redecided: made.redecided,
          agentVersion: w.agentVersion, knowledgeVersion: context.knowledgeVersion, ms: Date.now() - started,
        });
        const { behind } = await finishTurn(w.db, { conversationId, token, seq, stored: done.result.stored, segmentStartAt: done.snapshot.segmentStartAt, turn, supersedes: previous });
        previous = turn.id;
        turns++;
        if (!behind) break;
        claimed = await renew(w.db, conversationId, token, LEASE_MS);
      } catch (e) {
        if (e instanceof LeaseLost) { lostLease = true; break; }
        failed = true;
        const turn: TurnRecord | null = trigger === null ? null : {
          id: randomUUID(), triggerMessageId: trigger, segmentStartAt: segment, mode: w.mode, status: "FALLO", action: null, reason: null, gate: null, topic: null, template: null,
          needsHuman: false, priority: false, text: null, note: null, decision: null, checkAction: null, checkReason: null, redecided: null,
          agentVersion: w.agentVersion, knowledgeVersion: null, config: null, failure: failureCode(e), ms: Date.now() - started,
        };
        try { await failTurn(w.db, { conversationId, token, turn }); } catch (again) { if (again instanceof LeaseLost) lostLease = true; }
        break;
      }
    }
  } finally {
    // Si el permiso ya es de otro, esto no toca nada.
    try { await release(w.db, conversationId, token); } catch { /* vence solo */ }
  }
  return { ran: true, turns, skipped, failed, lostLease };
}
