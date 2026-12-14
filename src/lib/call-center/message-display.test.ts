/**
 * Cómo se muestra un mensaje en la conversación. PURO.
 *
 *   npx tsx src/lib/call-center/message-display.test.ts
 */
import assert from "node:assert/strict";
import { NOTE_LABEL, messageLook, messagesTitle } from "./message-display";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

test("mensajes enviados: etiqueta por autor, cliente a la izquierda", () => {
  assert.deepEqual([messageLook("CUSTOMER", false).label, messageLook("CUSTOMER", false).side], ["Cliente", "left"]);
  assert.deepEqual([messageLook("OPERATOR", false).label, messageLook("OPERATOR", false).side], ["Operador", "right"]);
  assert.deepEqual([messageLook("BOT", false).label, messageLook("BOT", false).isNote], ["Bot", false]);
});

test("nota interna: dice \"Nota interna\", no \"Operador\", y no se ve igual que un mensaje enviado", () => {
  const nota = messageLook("OPERATOR", true);
  const enviado = messageLook("OPERATOR", false);
  assert.equal(nota.label, NOTE_LABEL);
  assert.equal(nota.isNote, true);
  assert.notEqual(nota.bg, enviado.bg);
  assert.notEqual(nota.border, enviado.border);
  // Privado de cualquier autor: nunca se muestra como enviado al cliente.
  for (const autor of ["BOT", "CUSTOMER"] as const) assert.equal(messageLook(autor, true).label, NOTE_LABEL);
});

test("título: el total y cuántos son notas", () => {
  assert.equal(messagesTitle(12, 0), "Mensajes (12)");
  assert.equal(messagesTitle(12, 1), "Mensajes (12) · 1 es nota interna");
  assert.equal(messagesTitle(12, 3), "Mensajes (12) · 3 son notas internas");
  assert.equal(messagesTitle(0, 0), "Mensajes (0)");
});

console.log(`\nmessage-display: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
