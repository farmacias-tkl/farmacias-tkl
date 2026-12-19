/**
 * Lo que un evento de Emozion trae sobre la pausa y la persona asignada, para el agente. Sin red y sin base.
 *
 *   npx tsx src/lib/call-center/agent-seen.test.ts
 */
import assert from "node:assert/strict";
import { seenInEventOf } from "./agent-seen";
import { hasPersonAssignee } from "./emozion-mappers";
import type { EmozionConversation } from "./emozion-types";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const conv = (meta: unknown, labels?: unknown): EmozionConversation => ({ id: 1, meta, labels } as unknown as EmozionConversation);

test("un asignado sin tipo cuenta como una persona: lo mismo que entiende la ingesta", () => {
  const untyped = conv({ assignee: { id: 7 } });
  assert.equal(hasPersonAssignee(untyped), true);
  assert.equal(seenInEventOf(untyped, "e-1").human, true);
});

test("una persona asignada cuenta; un bot asignado, o nadie, no", () => {
  assert.equal(seenInEventOf(conv({ assignee: { id: 7, type: "user" } }), "e-1").human, true);
  assert.equal(seenInEventOf(conv({ assignee: { id: 7 }, assignee_type: "User" }), "e-1").human, true);
  assert.equal(seenInEventOf(conv({ assignee: { id: 133, type: "agent_bot" } }), "e-1").human, false);
  assert.equal(seenInEventOf(conv({ assignee: { id: 133 }, assignee_type: "AgentBot" }), "e-1").human, false);
  assert.equal(seenInEventOf(conv({}), "e-1").human, false);
  assert.equal(seenInEventOf(null, "e-1").human, false);
});

test("la pausa sale de la lista cruda de etiquetas, entera; y de las etiquetas no pasa ninguna otra", () => {
  const many = Array.from({ length: 60 }, (_, i) => `etiqueta-${i}`);
  assert.deepEqual(seenInEventOf(conv({}, [...many, " IA_Pausa "]), "e-1").labels, ["ia_pausa"]);
  assert.deepEqual(seenInEventOf(conv({}, many), "e-1").labels, []);
  assert.deepEqual(seenInEventOf(conv({}, "ia_pausa"), "e-1").labels, []);
});

test("lleva el mensaje del evento: la pausa o la persona valen para ese mensaje, no para otro", () => {
  assert.equal(seenInEventOf(conv({}, ["ia_pausa"]), "e-9").messageId, "e-9");
  assert.equal(seenInEventOf(conv({}), null).messageId, null);
  assert.deepEqual(Object.keys(seenInEventOf(conv({}), "e-9")).sort(), ["human", "labels", "messageId"]);
});

console.log(`\n${passed} ok, ${failures.length} con error`);
if (failures.length > 0) process.exit(1);
