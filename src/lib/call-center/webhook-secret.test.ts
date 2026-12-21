/**
 * Qué secreto trae la dirección del webhook, durante una rotación. Sin red y sin base; datos inventados.
 *
 *   npx tsx src/lib/call-center/webhook-secret.test.ts
 */
import assert from "node:assert/strict";
import { webhookKeyOf } from "./webhook-secret";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const CURRENT = "inventado-vigente", NEXT = "inventado-nuevo-".padEnd(40, "0");
const both = { EMOZION_WEBHOOK_SECRET: CURRENT, EMOZION_WEBHOOK_SECRET_NEXT: NEXT };

test("sin rotación vale solo el vigente", () => {
  const env = { EMOZION_WEBHOOK_SECRET: CURRENT };
  assert.equal(webhookKeyOf(CURRENT, env), "vigente");
  for (const other of [NEXT, "", CURRENT.slice(0, -1), `${CURRENT}x`, CURRENT.toUpperCase(), "undefined", "null"]) assert.equal(webhookKeyOf(other, env), null, other);
});
test("durante la rotación valen los dos, y se distingue cuál llegó", () => {
  assert.equal(webhookKeyOf(CURRENT, both), "vigente");
  assert.equal(webhookKeyOf(NEXT, both), "nuevo");
  assert.equal(webhookKeyOf(`${CURRENT}${NEXT}`, both), null);
});
test("retirado el viejo, el que era nuevo es el vigente y el viejo no entra", () => {
  assert.equal(webhookKeyOf(NEXT, { EMOZION_WEBHOOK_SECRET: NEXT }), "vigente");
  assert.equal(webhookKeyOf(CURRENT, { EMOZION_WEBHOOK_SECRET: NEXT }), null);
  // Mientras las dos variables tienen el mismo valor (el paso intermedio del retiro), tampoco.
  assert.equal(webhookKeyOf(CURRENT, { EMOZION_WEBHOOK_SECRET: NEXT, EMOZION_WEBHOOK_SECRET_NEXT: NEXT }), null);
});
test("un nuevo vacío, corto o que no viaja entero en una dirección no habilita nada, y el vigente sigue", () => {
  for (const bad of ["", " ", "corto", `${"a".repeat(40)} `, `${"a".repeat(40)}/b`, "ñ".repeat(40)]) {
    const env = { EMOZION_WEBHOOK_SECRET: CURRENT, EMOZION_WEBHOOK_SECRET_NEXT: bad };
    assert.equal(webhookKeyOf(bad, env), null, bad); assert.equal(webhookKeyOf(CURRENT, env), "vigente");
  }
});
test("sin el vigente cargado no se acepta nada, aunque esté el nuevo", () => {
  for (const env of [{}, { EMOZION_WEBHOOK_SECRET: "" }, { EMOZION_WEBHOOK_SECRET_NEXT: NEXT }]) assert.equal(webhookKeyOf(NEXT, env), "sin-configurar");
});

console.log(`\n${passed} ok, ${failures.length} con error`);
if (failures.length > 0) process.exit(1);
