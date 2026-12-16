/**
 * Un turno entero: decidir, revalidar y, si hace falta, decidir otra vez (16/12). Datos inventados.
 *
 *   npx tsx src/lib/agent/core/turn.test.ts
 */
import assert from "node:assert/strict";
import { sampleContent, BRANCH_A, BRANCH_B } from "../knowledge/fixture";
import { knowledgeSource } from "../knowledge/source";
import { scriptedModel, type Script } from "../model/scripted";
import { buildSnapshot, type SimMessage, type SimState } from "../sim/runner";
import { decideWithOrder, withOrderForm } from "./order-agent";
import { revalidate, type Revalidation } from "./revalidate";
import { runTurn } from "./turn";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void>) {
  pending.push(fn().then(() => { passed++; console.log(`  ✓ ${name}`); }, (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }));
}

const BASE = new Date("2026-12-15T15:00:00.000Z");
const NAMES = { [BRANCH_A]: "Inventada A", [BRANCH_B]: "Inventada B" };
const KNOWLEDGE = knowledgeSource(sampleContent(), 7);
const ORDER: Script = { classify: { value: { topic: null, intent: "pedido", clear: true, services: [], place: null } }, extract: { value: { items: [] } } };
const HOURS: Script = { classify: { value: { topic: "horarios", intent: "consulta", clear: true, services: [], place: null } } };
const said = (text: string): SimMessage[] => [{ from: "cliente", minute: 0, text }];

/** Un turno sobre esas fotos: la primera es con la que se decide, y las siguientes, las de cada revalidación. */
async function turn(script: Script, shots: Array<{ messages: SimMessage[]; state?: SimState }>) {
  const model = scriptedModel(script);
  let seen = 0;
  const snap = (i: number) => { const s = shots[Math.min(i, shots.length - 1)]; return buildSnapshot(s.messages, s.state ?? {}, BASE); };
  const rounds: number[] = [];
  const result = await runTurn({
    decide: async (round) => { rounds.push(round); const r = await decideWithOrder(snap(seen), { model, knowledge: KNOWLEDGE, branchNames: NAMES }, null); return { decision: r.decision, form: r.order.form, value: r }; },
    check: async (decision, form) => { seen++; return revalidate(decision, withOrderForm(snap(seen), form), { knowledge: KNOWLEDGE, branchNames: NAMES }, form); },
  });
  return { ...result, rounds };
}

test("un pedido que nombra la sucursal en el mismo mensaje sale en la primera vuelta: no se descarta por esa sucursal", async () => {
  const r = await turn(ORDER, [{ messages: said("Hola, quiero hacer un pedido para retirar en Inventada B") }]);
  assert.deepEqual([r.decision.action, r.decision.reason, r.check.action, r.redecided, r.rounds], ["reply", "ORDER_QUESTION", "keep", null, [1]]);
});
test("si mientras decidía cambió algo, decide de nuevo en el mismo turno y sale la respuesta nueva", async () => {
  const before = said("¿A qué hora cierran hoy?");
  const after: SimMessage[] = [...before, { from: "cliente", minute: 1, text: "perdón, ¿y mañana?" }];
  const state = { branchId: BRANCH_A };
  const r = await turn(HOURS, [{ messages: before, state }, { messages: after, state }]);
  assert.deepEqual([r.decision.action, r.check.action, r.redecided, r.rounds], ["reply", "keep", "NEW_CUSTOMER_MESSAGE", [1, 2]]);
  assert.ok(r.decision.text?.includes("Mañana"), r.decision.text ?? "");
});
test("un freno no decide de nuevo: si lo tomó una persona, no sale nada", async () => {
  const messages = said("¿A qué hora cierran hoy?");
  const r = await turn(HOURS, [{ messages, state: { branchId: BRANCH_A } }, { messages, state: { branchId: BRANCH_A, assignee: "persona" } }]);
  assert.deepEqual([r.check.action, r.rounds], ["discard", [1]]);
});
test("si vuelve a vencer, o se cerró la ventana, pasa a una persona sin texto: nunca queda en silencio", async () => {
  const form = null, value = null;
  const first = (await turn(HOURS, [{ messages: said("¿A qué hora cierran hoy?"), state: { branchId: BRANCH_A } }])).decision;
  const run = async (checks: Revalidation[], again?: () => Promise<boolean>) => {
    const rounds: number[] = [];
    const r = await runTurn({ decide: async (round) => { rounds.push(round); return { decision: first, form, value }; }, check: async () => checks.shift() as Revalidation, mayDecideAgain: again });
    return [r.decision.action, r.decision.reason, r.decision.text, r.decision.needsHuman, rounds.length];
  };
  const stale: Revalidation = { action: "recalculate", reason: "CITED_DATA_EXPIRED" };
  assert.deepEqual(await run([stale, stale]), ["derive", "DECISION_EXPIRED", null, true, 2]);
  assert.deepEqual(await run([{ action: "derive", reason: "WINDOW_CLOSED" }]), ["derive", "WINDOW_CLOSED", null, true, 1]);
  // Sin margen para otra vuelta (el tope de gasto de la prueba): tampoco queda en silencio.
  assert.deepEqual(await run([stale], async () => false), ["derive", "DECISION_EXPIRED", null, true, 1]);
});

Promise.all(pending).then(() => { console.log(`\ncore/turn: ${passed} ok, ${failures.length} fail`); if (failures.length > 0) process.exit(1); });
