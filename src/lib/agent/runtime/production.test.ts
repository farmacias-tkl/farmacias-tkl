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
  /** Algo que pasa justo ANTES de la lectura número `n` del estado: después de todo lo demás que se comprobó. */
  before?(n: number, w: World): void;
  /** Versiones de la configuración guardadas después de la que usa la decisión, de la más vieja a la más nueva. */
  newer: unknown[]; mapCalls: number;
  leakOk: boolean; document: unknown; stateReads: number; leakReads: number; modelCalls: number;
}
function world(over: Partial<World>): { w: World; deps: ProductionDeps } {
  const w: World = { states: [{ ...FREE, behind: false }], leakOk: true, document: DOCUMENT, newer: [], mapCalls: 0, stateReads: 0, leakReads: 0, modelCalls: 0, ...over };
  const db = {
    async $queryRawUnsafe(sql: string) {
      if (/FROM "Conversation" c LEFT JOIN "AgentConversationState"/.test(sql)) {
        const n = ++w.stateReads;
        w.before?.(n, w);
        // Las versiones de la configuración posteriores a la 7, solo si esa misma lectura las pide.
        const newer = /FROM "AgentRuntimeConfig" g WHERE g\."number" > \$2/.test(sql) ? (w.newer.length === 0 ? null : [...w.newer]) : undefined;
        const row = { ...w.states[Math.min(n, w.states.length) - 1], ...(newer === undefined ? {} : { newer }) };
        w.after?.(n, w);
        return [row];
      }
      if (/FROM "AgentRuntimeConfig"/.test(sql)) return [{ number: 7 + w.newer.length, createdAt: NOW, createdById: "u-1", document: w.newer.at(-1) ?? w.document }];
      return [];
    },
    async $executeRawUnsafe() { return 0; },
    $transaction<T>(fn: (tx: unknown) => Promise<T>) { return fn(db); },
  };
  const call = async () => { w.modelCalls++; return { ok: true } as never; };
  const deps: ProductionDeps = {
    db: db as never, env: { VERCEL_ENV: "production", AGENT_RUNTIME_MODE: "sombra" }, now: () => NOW, enteredAt: NOW,
    // Cada llamada que sale queda anotada, como hace el modelo real; una que no llegó a salir, no.
    model: (_id, record) => { const sent = async () => { await record({} as never); return call(); }; return { classify: sent, draft: sent, verify: sent, extract: sent } as never; },
    recorder: () => async () => undefined,
    knowledge: async () => ({ source: null, branchNames: {} }),
    geo: () => ({
      locate: async () => { w.mapCalls++; return { ok: false, reason: "not_found" } as const; },
      drivingKm: async () => { w.mapCalls++; return 1; },
    }),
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

// ── Un permiso que se retira en el último instante ─────────────────────────────────────────────
const ALL_USES = { nearness: true, zone: true, fare: true };
const MAPS = { ...DOCUMENT, geo: { ...DEFAULT_RUNTIME_CONFIG.geo, sombra: ALL_USES } };
const PLACE = { kind: "area", text: "Villa Ficticia" } as never;
async function mapOf(deps: ProductionDeps) {
  const context = await workerFor("c1", deps).context({ token: "permiso" });
  assert.ok(!("off" in context) && context.deps.geo, "el mapa tendría que estar prendido");
  return { geo: context.deps.geo, stopped: context.stopped };
}

for (const use of ["nearness", "zone", "fare"] as const) {
  test(`si Dirección apaga ${use} después de todas las demás comprobaciones, justo antes de la última lectura, el mapa no recibe nada`, async () => {
    const off = { ...MAPS, geo: { ...MAPS.geo, sombra: { ...ALL_USES, [use]: false } } };
    const { w, deps } = world({ document: MAPS, before: (n, x) => { if (n === 1) x.newer.push(off); } });
    const { geo, stopped } = await mapOf(deps);
    assert.deepEqual(await geo.locate(PLACE), { ok: false, reason: "error" });
    assert.equal(await geo.drivingKm({ lat: 0, lng: 0 }, { lat: 0, lng: 0 }), null);
    assert.equal(w.mapCalls, 0);
    // Para el motor es un mapa que no contestó: no descarta la decisión.
    assert.equal(stopped(), null);
  });
}

test("si el agente se apagó y se volvió a prender entre dos salidas, esa decisión no llama más al modelo ni al mapa", async () => {
  const { w, deps } = world({ document: MAPS });
  const context = await workerFor("c1", deps).context({ token: "permiso" });
  assert.ok(!("off" in context) && context.deps.geo);
  await context.deps.model.classify({} as never);
  assert.equal(w.modelCalls, 1);
  w.newer.push({ ...MAPS, mode: "apagado" }, MAPS);
  await context.deps.model.classify({} as never);
  await context.deps.geo.locate(PLACE);
  assert.equal(w.modelCalls, 1); assert.equal(w.mapCalls, 0); assert.equal(context.stopped(), "SWITCHED_OFF");
});

test("un pedido que no llegó a salir no cuenta como gasto aunque después falle la lectura", async () => {
  const { w, deps } = world({});
  deps.model = () => ({ classify: async () => { w.modelCalls++; return { ok: false, failure: "error", usage: null }; } }) as never;
  const worker = workerFor("c1", deps);
  const first = await worker.context({ token: "permiso" });
  assert.ok(!("off" in first));
  await first.deps.model.classify({} as never);
  const second = await worker.context({ token: "permiso" });
  assert.ok(!("off" in second));
  const db = deps.db as unknown as { $queryRawUnsafe(sql: string): Promise<unknown> };
  const read = db.$queryRawUnsafe.bind(db);
  db.$queryRawUnsafe = async (sql: string) => { if (/LEFT JOIN "AgentConversationState"/.test(sql)) throw new Error("se cortó"); return read(sql); };
  await second.deps.model.classify({} as never);
  assert.deepEqual(worker.outcomes?.(), { sent: 0, failedReads: 1 }, "no salió nada: no hay gasto que contar");
});

test("la lectura de control falla en el recálculo después de que la primera vuelta gastó: queda a la vista para contar el intento", async () => {
  const { w, deps } = world({});
  const worker = workerFor("c1", deps);
  const first = await worker.context({ token: "permiso" });
  assert.ok(!("off" in first));
  await first.deps.model.classify({} as never);
  assert.equal(w.modelCalls, 1);
  const second = await worker.context({ token: "permiso" });
  assert.ok(!("off" in second));
  const db = deps.db as unknown as { $queryRawUnsafe(sql: string): Promise<unknown> };
  const read = db.$queryRawUnsafe.bind(db);
  // Solo la última lectura antes de salir: la de la conversación.
  db.$queryRawUnsafe = async (sql: string) => { if (/LEFT JOIN "AgentConversationState"/.test(sql)) throw new Error("se cortó"); return read(sql); };
  await second.deps.model.classify({} as never);
  assert.equal(w.modelCalls, 1);
  assert.equal(second.stopped(), "BEHIND");
  assert.deepEqual(worker.outcomes?.(), { sent: 1, failedReads: 1 });
});

test("si entre dos consultas un uso se apagó y se volvió a prender, esa decisión no consulta más el mapa", async () => {
  const { w, deps } = world({ document: MAPS });
  const { geo } = await mapOf(deps);
  await geo.locate(PLACE);
  assert.equal(w.mapCalls, 1);
  w.newer.push({ ...MAPS, geo: { ...MAPS.geo, sombra: { ...ALL_USES, fare: false } } }, MAPS);
  assert.deepEqual(await geo.locate(PLACE), { ok: false, reason: "error" });
  assert.equal(w.mapCalls, 1);
});

test("una versión nueva que no toca los usos del mapa no lo frena; una que no tiene la forma esperada, sí", async () => {
  const same = world({ document: MAPS });
  const a = await mapOf(same.deps);
  same.w.newer.push({ ...MAPS, dailyCapMicroUsd: 3_000_000 });
  await a.geo.locate(PLACE);
  assert.equal(same.w.mapCalls, 1);
  const broken = world({ document: MAPS, before: (_n, x) => { if (x.newer.length === 0) x.newer.push({ cualquiera: 1 }); } });
  const b = await mapOf(broken.deps);
  assert.deepEqual(await b.geo.locate(PLACE), { ok: false, reason: "error" });
  assert.equal(broken.w.mapCalls, 0);
});

test("si Dirección apaga el agente justo antes de la última lectura, no sale nada: ni al modelo ni al mapa", async () => {
  const turnOff = (n: number, x: World) => { if (n === 1) x.newer.push({ ...MAPS, mode: "apagado" }); };
  const model = world({ document: MAPS, before: turnOff });
  assert.equal(await oneCall(model.deps), "SWITCHED_OFF");
  assert.equal(model.w.modelCalls, 0);
  const map = world({ document: MAPS, before: turnOff });
  const { geo, stopped } = await mapOf(map.deps);
  assert.deepEqual(await geo.locate(PLACE), { ok: false, reason: "error" });
  assert.equal(map.w.mapCalls, 0); assert.equal(stopped(), "SWITCHED_OFF");
});

void Promise.all(pending).then(() => {
  console.log(`\n${passed} ok, ${failures.length} con error`);
  if (failures.length > 0) process.exit(1);
});
