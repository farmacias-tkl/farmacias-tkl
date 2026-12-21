/**
 * Los frenos del modelo en una decisión sobre una conversación real. Sin red.
 *
 *   npx tsx src/lib/agent/runtime/guard.test.ts
 */
import assert from "node:assert/strict";
import type { AgentModel } from "../core/model";
import { MODEL_CALL_TIMEOUT_MS } from "../model/client";
import { TRY_CALL_MAX_MS } from "../try/service";
import { guardModel } from "./guard";
import { CALL_MAX_MS, RUN_BUDGET_MS } from "./production";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

function fake() {
  const calls: string[] = [];
  const ok = (task: string) => async () => { calls.push(task); return { ok: true, value: {}, usage: null } as never; };
  const model: AgentModel = { classify: ok("classify"), draft: ok("draft"), verify: ok("verify"), extract: ok("extract"), understand: ok("understand"), compose: ok("compose") };
  return { calls, model };
}
const T0 = new Date("2026-12-15T15:00:00.000Z");
const options = (over: Partial<Parameters<typeof guardModel>[1]> = {}) => ({ now: () => T0, deadline: new Date(T0.getTime() + 45_000), callMaxMs: 12_000, recordFailed: () => false, ...over });

test("una llamada de cada tarea por decisión: la segunda no sale y es una falla para el motor", async () => {
  const { calls, model } = fake();
  const blocked: string[] = [];
  const g = guardModel(model, options({ onBlocked: (task, why) => blocked.push(`${task}:${why}`) }));
  assert.equal((await g.classify({} as never)).ok, true);
  assert.deepEqual(await g.classify({} as never), { ok: false, failure: "error", usage: null });
  await g.draft({} as never); await g.verify({} as never); await g.extract({} as never);
  assert.deepEqual(calls, ["classify", "draft", "verify", "extract"]);
  assert.deepEqual(blocked, ["classify:repetida"]);
});

test("el reintento de redacción del modo redactado sale una vez más, y no dos", async () => {
  const { calls, model } = fake();
  const g = guardModel(model, options());
  await g.compose!({} as never);
  await g.compose!({ rejected: { rule: "x" } } as never);
  assert.equal((await g.compose!({ rejected: { rule: "x" } } as never)).ok, false);
  assert.deepEqual(calls, ["compose", "compose"]);
});

test("una llamada que no puede terminar antes del plazo no arranca", async () => {
  const { calls, model } = fake();
  let now = T0;
  const g = guardModel(model, options({ now: () => now }));
  now = new Date(T0.getTime() + 33_000);
  assert.equal((await g.classify({} as never)).ok, true);
  now = new Date(T0.getTime() + 33_001);
  assert.equal((await g.draft({} as never)).ok, false);
  assert.deepEqual(calls, ["classify"]);
});

test("si una llamada no se pudo registrar, no sale ninguna más", async () => {
  const { calls, model } = fake();
  let failed = false;
  const g = guardModel(model, options({ recordFailed: () => failed }));
  await g.classify({} as never);
  failed = true;
  assert.equal((await g.draft({} as never)).ok, false);
  assert.deepEqual(calls, ["classify"]);
});

test("sin autorización no sale ninguna llamada, de ninguna tarea, y se avisa por qué", async () => {
  const { calls, model } = fake();
  let allowed = false;
  const why: string[] = [];
  const g = guardModel(model, options({ allowed: async () => allowed, onBlocked: (_task, w) => { why.push(w); } }));
  for (const task of ["classify", "draft", "verify", "extract", "understand", "compose"] as const) assert.equal(((await g[task]!({} as never)) as { ok: boolean }).ok, false);
  assert.deepEqual(calls, []);
  assert.deepEqual([...new Set(why)], ["no_autorizada"]);
  // Una llamada frenada no gasta su turno: con la autorización, sale.
  allowed = true;
  assert.equal((await g.classify({} as never)).ok, true);
  assert.deepEqual(calls, ["classify"]);
});

test("la autorización se pregunta antes de cada llamada: la que valía para la primera no vale para la segunda", async () => {
  const { calls, model } = fake();
  let asked = 0;
  const g = guardModel(model, options({ allowed: async () => ++asked <= 1 }));
  assert.equal((await g.classify({} as never)).ok, true);
  assert.equal((await g.draft({} as never)).ok, false);
  assert.equal((await g.verify({} as never)).ok, false);
  assert.deepEqual(calls, ["classify"]); assert.equal(asked, 3);
});

test("si la autorización no se puede comprobar, la llamada no sale", async () => {
  const { calls, model } = fake();
  const g = guardModel(model, options({ allowed: async () => { throw new Error("la base no respondió"); } }));
  assert.equal((await g.classify({} as never)).ok, false);
  assert.deepEqual(calls, []);
});

test("un modelo sin las tareas del modo redactado sigue sin tenerlas", () => {
  const { model } = fake();
  const g = guardModel({ classify: model.classify, draft: model.draft, verify: model.verify, extract: model.extract }, options());
  assert.equal(g.understand, undefined); assert.equal(g.compose, undefined);
});

test("los plazos son los del cliente del modelo y entran en los 60 segundos de la función", () => {
  assert.equal(CALL_MAX_MS, MODEL_CALL_TIMEOUT_MS);
  assert.equal(CALL_MAX_MS, TRY_CALL_MAX_MS);
  assert.ok(RUN_BUDGET_MS + CALL_MAX_MS <= 60_000);
});

void Promise.all(pending).then(() => {
  console.log(`\n${passed} ok, ${failures.length} con error`);
  if (failures.length > 0) process.exit(1);
});
