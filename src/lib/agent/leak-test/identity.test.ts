/**
 * Prueba de fuga: con qué filtro se hizo una corrida. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/leak-test/identity.test.ts
 */
import assert from "node:assert/strict";
import { insurersFingerprint, sameIdentity } from "./identity";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const ALFA = { id: "os-alfa", names: ["Obra Social Alfa", "Alfa Salud"] };
const BETA = { id: "os-beta", names: ["Prepaga Beta"] };

test("la huella de la lista de obras sociales es un sha256 y no lleva ningún nombre", () => {
  const fp = insurersFingerprint([ALFA, BETA]);
  assert.match(fp, /^[0-9a-f]{64}$/);
  assert.equal(fp, insurersFingerprint([{ ...ALFA, names: [...ALFA.names] }, { ...BETA }]));
});

test("cambia si se agrega o se saca una obra social, un alias, o cambia una letra", () => {
  const base = insurersFingerprint([ALFA, BETA]);
  assert.notEqual(insurersFingerprint([ALFA]), base);
  assert.notEqual(insurersFingerprint([ALFA, BETA, { id: "os-gama", names: ["Gama"] }]), base);
  assert.notEqual(insurersFingerprint([{ ...ALFA, names: ["Obra Social Alfa"] }, BETA]), base);
  assert.notEqual(insurersFingerprint([{ ...ALFA, names: ["Obra Social Alfa", "Alfa salud"] }, BETA]), base);
  assert.notEqual(insurersFingerprint([{ ...ALFA, id: "os-otra" }, BETA]), base);
  assert.notEqual(insurersFingerprint([]), base);
});

test("cambia también con el orden: el filtro recibe la lista en ese orden, y ante la duda la corrida deja de valer", () => {
  assert.notEqual(insurersFingerprint([BETA, ALFA]), insurersFingerprint([ALFA, BETA]));
  assert.notEqual(insurersFingerprint([{ ...ALFA, names: [...ALFA.names].reverse() }, BETA]), insurersFingerprint([ALFA, BETA]));
});

test("un nombre no se puede hacer pasar por dos: la lista se escribe sin ambigüedad", () => {
  assert.notEqual(insurersFingerprint([{ id: "a", names: ["uno", "dos"] }]), insurersFingerprint([{ id: "a", names: ["uno\",\"dos"] }]));
  assert.notEqual(insurersFingerprint([{ id: "a", names: ["x"] }, { id: "b", names: [] }]), insurersFingerprint([{ id: "a", names: ["x", "b"] }]));
});

test("una corrida es del filtro de ahora si coinciden las dos huellas; sin conocimiento vigente, ninguna lo es", () => {
  const now = { code: "c".repeat(64), insurers: "i".repeat(64) };
  assert.equal(sameIdentity({ code: now.code, insurers: now.insurers }, now), true);
  assert.equal(sameIdentity({ code: "x".repeat(64), insurers: now.insurers }, now), false);
  assert.equal(sameIdentity({ code: now.code, insurers: "x".repeat(64) }, now), false);
  assert.equal(sameIdentity({ code: now.code, insurers: now.insurers }, { code: now.code, insurers: null }), false);
});

console.log(`\nleak-test/identity: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
