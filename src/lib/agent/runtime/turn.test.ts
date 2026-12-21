/**
 * El contrato entre el motor del agente y quien lo conecta con la operación.
 * Sin red y sin base. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/runtime/turn.test.ts
 */
import assert from "node:assert/strict";
import { decideWithOrder } from "../core/order-agent";
import { rulesModel } from "../model/rules";
import { DEFAULT_BASE, KNOWLEDGE } from "../sim/cases";
import { buildSnapshot, type SimMessage } from "../sim/runner";
import { STORED_STATE_VERSION, readStoredState, runTurn } from "./turn";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

const base = new Date(DEFAULT_BASE);
const knowledge = KNOWLEDGE.muestra();
const deps = () => ({ model: rulesModel(), knowledge: knowledge.source, branchNames: knowledge.branchNames });
const ORDER: SimMessage[] = [{ from: "cliente", minute: 0, text: "Hola, quiero pedir un Analgésico Inventado 400" }];

test("sin estado guardado decide igual que el motor leyendo la conversación entera", async () => {
  const snapshot = buildSnapshot(ORDER, {}, base);
  const direct = await decideWithOrder(snapshot, deps(), null);
  const turn = await runTurn(snapshot, deps(), null);
  assert.deepEqual(turn.decision, direct.decision);
  assert.deepEqual(turn.order.form, direct.order.form);
});

test("devuelve el estado para guardar: la versión, la ficha como quedó y el contexto", async () => {
  const turn = await runTurn(buildSnapshot(ORDER, {}, base), deps(), null);
  assert.equal(turn.stored.v, STORED_STATE_VERSION);
  assert.deepEqual(turn.stored.form, turn.order.form);
  assert.equal(turn.stored.context, null);
});

test("el estado guardado vuelve a entrar: el turno siguiente se decide con la ficha anterior", async () => {
  const first = await runTurn(buildSnapshot(ORDER, {}, base), deps(), null);
  const said = first.decision.text ?? "";
  const next: SimMessage[] = [...ORDER, { from: "agente", minute: 1, text: said }, { from: "cliente", minute: 2, text: "lo retiro" }];
  const snapshot = buildSnapshot(next, {}, base);
  const stored = readStoredState(JSON.parse(JSON.stringify(first.stored)));
  assert.notEqual(stored, null);
  const direct = await decideWithOrder(snapshot, deps(), first.order.form);
  const turn = await runTurn(snapshot, deps(), stored);
  assert.deepEqual(turn.decision, direct.decision);
});

test("el contexto que no se entiende pasa sin tocarse", async () => {
  const context = { algo: ["del", "otro", "frente"] };
  const turn = await runTurn(buildSnapshot(ORDER, {}, base), deps(), { v: STORED_STATE_VERSION, form: null, context });
  assert.deepEqual(turn.stored.context, context);
});

test("el estado guardado sale de un JSON: lo que no tiene la forma no vale", () => {
  assert.equal(readStoredState(null), null);
  assert.equal(readStoredState("texto"), null);
  assert.equal(readStoredState([]), null);
  assert.equal(readStoredState({ form: null, context: null }), null);
  assert.equal(readStoredState({ v: STORED_STATE_VERSION, form: "x", context: null }), null);
  assert.deepEqual(readStoredState({ v: STORED_STATE_VERSION, form: null, context: null }), { v: STORED_STATE_VERSION, form: null, context: null });
});

test("revisión de Codex: una ficha guardada que está dañada no se usa, y una sana vuelve igual", async () => {
  const first = await runTurn(buildSnapshot(ORDER, {}, base), deps(), null);
  const saved = () => JSON.parse(JSON.stringify(first.stored)) as { v: number; form: Record<string, unknown>; context: unknown };
  assert.deepEqual(readStoredState(saved()), saved());
  const damages: Array<(form: Record<string, unknown>) => void> = [
    (form) => { delete form.items; },
    (form) => { form.items = "un jarabe"; },
    (form) => { form.status = "otro"; },
    (form) => { form.mode = "delivery"; },
    (form) => { form.version = 99; },
    (form) => { form.billing = { dni: "sí" }; },
    (form) => { form.delivery = { result: "ok", zone: "Capital", originBranchId: "suc-a", km: 3.2, fare: "6000", messageId: null }; },
    (form) => { form.algoMas = true; },
  ];
  for (const [i, damage] of damages.entries()) {
    const state = saved();
    damage(state.form);
    assert.equal(readStoredState(state), null, `daño ${i + 1}`);
  }
  assert.equal(readStoredState({ v: STORED_STATE_VERSION, form: {}, context: null }), null);
});

test("un estado de otra versión no se usa: la conversación se lee entera", async () => {
  assert.equal(readStoredState({ v: STORED_STATE_VERSION + 1, form: null, context: null }), null);
});

void Promise.all(pending).then(() => {
  console.log(`\n${passed} ok, ${failures.length} con error`);
  if (failures.length > 0) process.exit(1);
});
