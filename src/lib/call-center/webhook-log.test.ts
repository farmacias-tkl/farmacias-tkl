/**
 * Lo que el webhook escribe en los registros. Sin red y sin base; datos inventados.
 *
 *   npx tsx src/lib/call-center/webhook-log.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { receivedLogLine } from "./webhook-log";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const TYPES = ["message_created", "conversation_updated"];
const PHONE = "5490000000000";
const base = { eventId: "ev-1", eventType: "message_created", externalConversationId: "9001", externalMessageId: `wamid.${PHONE}`, status: "ERROR" as const };

test("el identificador del mensaje no sale, solo si hay uno", () => {
  assert.deepEqual(JSON.parse(receivedLogLine(base, TYPES)), { eventId: "ev-1", eventType: "message_created", conversation: "9001", hasMessageId: true, status: "ERROR" });
  assert.equal(JSON.parse(receivedLogLine({ ...base, externalMessageId: null }, TYPES)).hasMessageId, false);
});

test("un tipo de evento que no es de la lista, o un número de conversación que no es un número, no se copia", () => {
  const line = receivedLogLine({ ...base, eventType: `otro ${PHONE}`, externalConversationId: `+${PHONE}` }, TYPES);
  assert.equal(line.includes(PHONE), false);
  assert.deepEqual([JSON.parse(line).eventType, JSON.parse(line).conversation], ["unknown", null]);
});

test("el webhook escribe esa línea, y ningún registro suyo copia el motivo, el identificador del mensaje, el teléfono ni lo recibido", () => {
  const code = fs.readFileSync(path.join(__dirname, "..", "..", "app", "api", "call-center", "emozion", "webhook", "[secret]", "route.ts"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.match(code, /console\.log\("\[emozion-webhook\]", receivedLogLine\(/);
  const logs = code.split("\n").filter((l) => /console\.(log|warn|error|info)\(/.test(l) && !l.includes("receivedLogLine("));
  assert.ok(logs.length > 3);
  for (const l of logs) assert.equal(/externalMessageId|source_id|phone|payload(?:Json)?\b|\braw\b|\berror\b|\bwarnings\b|\.message\b/.test(l.replace(/"[^"]*"/g, "").replace(/console\.error/g, "")), false, l.trim());
});

console.log(`\n${passed} ok, ${failures.length} con error`);
if (failures.length > 0) process.exit(1);
