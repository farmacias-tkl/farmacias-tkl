/**
 * El nombre de un error que puede ir a la consola: de una lista cerrada (revisión del 13/12, B3).
 *
 *   npx tsx src/lib/agent/error-code.test.ts
 */
import assert from "node:assert/strict";
import { ERROR_CODES, errorCode } from "./error-code";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const MARK = "MARCA-INVENTADA-30555000";

test("un error conocido sale con su nombre", () => {
  assert.equal(errorCode(new Error("x")), "Error");
  assert.equal(errorCode(new TypeError("x")), "TypeError");
  const prisma = Object.assign(new Error("x"), { name: "PrismaClientKnownRequestError" });
  assert.equal(errorCode(prisma), "PrismaClientKnownRequestError");
});

test("un nombre que no está en la lista no sale, tenga la forma que tenga", () => {
  for (const name of [MARK, "Error30555000", `Error ${MARK}`, "", "desconocido_pero_prolijo", "toString", "constructor"]) {
    assert.equal(errorCode(Object.assign(new Error(MARK), { name })), "desconocido", name);
  }
  // Ni el mensaje ni la causa salen nunca.
  const e = Object.assign(new Error(MARK, { cause: new Error(MARK) }), { name: MARK });
  assert.ok(!errorCode(e).includes("MARCA"));
  for (const thrown of [MARK, 42, null, undefined, { name: "Error" }, { name: MARK }]) assert.equal(errorCode(thrown), "desconocido");
});

test("la lista es cerrada y no trae nada con forma de dato", () => {
  assert.ok(Object.isFrozen(ERROR_CODES));
  for (const code of ERROR_CODES) assert.match(code, /^[A-Za-z]{1,40}$/);
});

console.log(`\nagent/error-code: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
