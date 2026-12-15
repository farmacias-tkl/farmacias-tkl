/**
 * Evaluación offline: cuándo una fuga marcada sigue bloqueando. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/eval/state.test.ts
 */
import assert from "node:assert/strict";
import { leakMarkBlocks } from "./state";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
const at = (hour: number) => new Date(Date.UTC(2027, 0, 9, hour));

test("revisión 13/12 (M4): una fuga marcada bloquea hasta una prueba de fuga iniciada después de la marca", () => {
  // Sin ninguna marca no hay nada que bloquear.
  assert.equal(leakMarkBlocks([], at(10)), false);
  // La prueba vigente empezó antes de la marca: aunque se haya aprobado después y tenga un número más alto, no alcanza.
  assert.equal(leakMarkBlocks([at(12)], at(10)), true);
  assert.equal(leakMarkBlocks([at(12)], at(12)), true);
  // Empezó después de la marca: habilita.
  assert.equal(leakMarkBlocks([at(12)], at(13)), false);
  // Con varias marcas tiene que ser posterior a todas.
  assert.equal(leakMarkBlocks([at(9), at(14)], at(13)), true);
  assert.equal(leakMarkBlocks([at(9), at(14)], at(15)), false);
});

test("revisión 13/12 (M4): si falta un dato para comparar, bloquea", () => {
  assert.equal(leakMarkBlocks([null], at(13)), true);
  assert.equal(leakMarkBlocks([at(9), null], at(13)), true);
  assert.equal(leakMarkBlocks([at(9)], null), true);
  assert.equal(leakMarkBlocks([], null), false);
});

console.log(`\nagent/eval/state: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
