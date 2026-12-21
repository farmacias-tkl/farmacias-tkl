/**
 * El tope de gasto del día del agente. Sin red y sin base.
 *
 *   npx tsx src/lib/agent/runtime/budget.test.ts
 */
import assert from "node:assert/strict";
import { worstSingleCallMicroUsd, worstTurnMicroUsd } from "../try/budget";
import { runtimeBudget } from "./budget";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const turn = worstTurnMicroUsd();

test("con tope 0 no se decide nada", () => {
  assert.equal(runtimeBudget({ pricedMicroUsd: 0, unpricedCalls: 0 }, 0).canRun, false);
});

test("se decide solo si entra el costo máximo de una decisión entera", () => {
  assert.equal(runtimeBudget({ pricedMicroUsd: 0, unpricedCalls: 0 }, turn).canRun, true);
  assert.equal(runtimeBudget({ pricedMicroUsd: 1, unpricedCalls: 0 }, turn).canRun, false);
  assert.equal(runtimeBudget({ pricedMicroUsd: 0, unpricedCalls: 0 }, turn - 1).canRun, false);
});

test("una llamada que falló sin informar su consumo cuenta por su máximo: los reintentos gastan tope", () => {
  const cap = turn + worstSingleCallMicroUsd();
  assert.equal(runtimeBudget({ pricedMicroUsd: 0, unpricedCalls: 1 }, cap).canRun, true);
  assert.equal(runtimeBudget({ pricedMicroUsd: 0, unpricedCalls: 2 }, cap).canRun, false);
  assert.equal(runtimeBudget({ pricedMicroUsd: 0, unpricedCalls: 1 }, cap).spentMicroUsd, worstSingleCallMicroUsd());
});

test("el modo redactado reserva más por decisión", () => {
  assert.ok(worstTurnMicroUsd(undefined, "redactado") > turn);
  assert.equal(runtimeBudget({ pricedMicroUsd: 0, unpricedCalls: 0 }, turn, "redactado").canRun, false);
});

test("un modelo sin precio cargado: no hay tope que valga y no se decide", () => {
  assert.equal(runtimeBudget({ pricedMicroUsd: 0, unpricedCalls: 0 }, 50_000_000, undefined, {}).canRun, false);
});

test("valores que no son números no abren el tope", () => {
  assert.equal(runtimeBudget({ pricedMicroUsd: Number.NaN, unpricedCalls: 0 }, Number.NaN).canRun, false);
});

console.log(`\n${passed} ok, ${failures.length} con error`);
if (failures.length > 0) process.exit(1);
