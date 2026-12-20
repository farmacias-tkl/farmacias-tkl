/**
 * La autorización de cada salida al modelo (production.ts, workerFor), con dependencias en memoria.
 * Sin base ni red.
 *   npx tsx src/lib/agent/runtime/production.test.ts
 */
import assert from "node:assert/strict";
import { DEFAULT_RUNTIME_CONFIG } from "./config";
import { workerFor, type ProductionDeps } from "./production";
import { BEHIND_TRIES } from "./store";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void>) {
  pending.push(fn().then(() => { passed++; }, (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }));
}

const NOW = new Date("2026-12-20T15:00:00.000Z");
const DOCUMENT = { ...DEFAULT_RUNTIME_CONFIG, mode: "sombra", topics: ["horarios"], scopes: [{ accountId: "22", inboxId: "53", channel: "whatsapp" }] };
const FREE = { status: "SIN_ASIGNAR", externalAssigneeId: null, externalAssigneeType: null, assignedToUserId: null, externalLabels: [], leaseToken: "permiso", marker: null, held: false };

interface World {
  /** La conversación, como la ve cada lectura del estado (la última se repite). */
  states: Array<Record<string, unknown>>;
  /** Algo que pasa justo después de la lectura número `n` del estado: mientras se espera a que la base se ponga al día. */
  after?(n: number, w: World): void;
  leakOk: boolean; document: unknown; stateReads: number; leakReads: number; modelCalls: number;
}
function world(over: Partial<World>): { w: World; deps: ProductionDeps } {
  const w: World = { states: [{ ...FREE, behind: false }], leakOk: true, document: DOCUMENT, stateReads: 0, leakReads: 0, modelCalls: 0, ...over };
  const db = {
    async $queryRawUnsafe(sql: string) {
      if (/FROM "AgentRuntimeConfig"/.test(sql)) return [{ number: 7, createdAt: NOW, createdById: "u-1", document: w.document }];
      if (/FROM "Conversation" c LEFT JOIN "AgentConversationState"/.test(sql)) {
        const n = ++w.stateReads;
        const row = w.states[Math.min(n, w.states.length) - 1];
        w.after?.(n, w);
        return [row];
      }
      return [];
    },
    async $executeRawUnsafe() { return 0; },
    $transaction<T>(fn: (tx: unknown) => Promise<T>) { return fn(db); },
  };
  const call = async () => { w.modelCalls++; return { ok: true } as never; };
  const deps: ProductionDeps = {
    db: db as never, env: { VERCEL_ENV: "production", AGENT_RUNTIME_MODE: "sombra" }, now: () => NOW, enteredAt: NOW,
    model: () => ({ classify: call, draft: call, verify: call, extract: call }) as never,
    recorder: () => async () => undefined,
    knowledge: async () => ({ source: null, branchNames: {} }),
    geo: () => null,
    leakGate: async () => { w.leakReads++; return { ok: w.leakOk }; },
  };
  return { w, deps };
}
/** Arma el contexto de una decisión y pide una llamada al modelo. Devuelve si salió y por qué se frenó. */
async function oneCall(deps: ProductionDeps) {
  const context = await workerFor("c1", deps).context({ token: "permiso" });
  assert.ok(!("off" in context), "el agente tendría que estar prendido");
  await context.deps.model.classify({} as never);
  return context.stopped();
}

test("el control: con todo en regla la llamada sale, con una sola lectura de cada cosa", async () => {
  const { w, deps } = world({});
  assert.equal(await oneCall(deps), null);
  assert.equal(w.modelCalls, 1); assert.equal(w.stateReads, 1); assert.equal(w.leakReads, 1);
});

test("si la aprobación de la prueba de fuga se retira mientras se espera a que la base se ponga al día, la llamada no sale", async () => {
  // La base está atrasada en la primera lectura; mientras se espera, la aprobación se retira y la base se pone al día.
  const { w, deps } = world({ states: [{ ...FREE, behind: true }, { ...FREE, behind: false }], after: (n, x) => { if (n === 1) x.leakOk = false; } });
  assert.equal(await oneCall(deps), "LEAK_GATE");
  assert.equal(w.modelCalls, 0);
});

test("si Dirección apaga el agente mientras se espera a que la base se ponga al día, la llamada no sale", async () => {
  const { w, deps } = world({ states: [{ ...FREE, behind: true }, { ...FREE, behind: false }], after: (n, x) => { if (n === 1) x.document = { ...DOCUMENT, mode: "apagado" }; } });
  assert.equal(await oneCall(deps), "SWITCHED_OFF");
  assert.equal(w.modelCalls, 0);
});

test("si después de la espera todo sigue en regla, la llamada sale: la autorización se leyó de nuevo, justo antes del estado", async () => {
  const { w, deps } = world({ states: [{ ...FREE, behind: true }, { ...FREE, behind: true }, { ...FREE, behind: false }] });
  assert.equal(await oneCall(deps), null);
  assert.equal(w.modelCalls, 1); assert.equal(w.stateReads, 3);
  // Una lectura de la autorización por cada lectura del estado: entre las dos no hay ninguna espera.
  assert.equal(w.leakReads, 3);
});

test("la pausa que aparece mientras se espera frena, y si la base no se pone al día tampoco sale", async () => {
  const paused = world({ states: [{ ...FREE, behind: true }, { ...FREE, behind: false, externalLabels: ["ia_pausa"] }] });
  assert.equal(await oneCall(paused.deps), "PAUSED");
  assert.equal(paused.w.modelCalls, 0);
  const never = world({ states: [{ ...FREE, behind: true }] });
  assert.equal(await oneCall(never.deps), "BEHIND");
  assert.equal(never.w.modelCalls, 0); assert.equal(never.w.stateReads, BEHIND_TRIES + 1);
});

void Promise.all(pending).then(() => {
  console.log(`\n${passed} ok, ${failures.length} con error`);
  if (failures.length > 0) process.exit(1);
});
