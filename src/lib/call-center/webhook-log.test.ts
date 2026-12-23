/**
 * Lo que el webhook escribe en los registros. Sin red y sin base; datos inventados.
 *
 *   npx tsx src/lib/call-center/webhook-log.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { receivedLogLine, signatureSeen } from "./webhook-log";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const TYPES = ["message_created", "conversation_updated"];
const PHONE = "5490000000000";
const NO_SIGNATURE = { signature: "ausente", signatureTime: "ausente" } as const;
const base = { eventId: "ev-1", eventType: "message_created", externalMessageId: `wamid.${PHONE}`, status: "ERROR" as const, key: "nuevo" as const, signed: NO_SIGNATURE };
// Encabezados inventados, como los de Chatwoot: un resumen de 64 hexadecimales con su prefijo, y la hora en segundos.
const SIGNATURE = `sha256=${"ab12".repeat(16)}`;
const TIME = "1766400000";
const headers = (h: Record<string, string>) => ({ get: (name: string) => h[name.toLowerCase()] ?? null });

test("el identificador del mensaje no sale, solo si hay uno", () => {
  assert.deepEqual(JSON.parse(receivedLogLine(base, TYPES)), { eventId: "ev-1", eventType: "message_created", hasMessageId: true, status: "ERROR", key: "nuevo", signature: "ausente", signatureTime: "ausente" });
  assert.equal(JSON.parse(receivedLogLine({ ...base, externalMessageId: null }, TYPES)).hasMessageId, false);
});

test("un tipo de evento que no es de la lista no se copia", () => {
  const line = receivedLogLine({ ...base, eventType: `otro ${PHONE}` }, TYPES);
  assert.equal(line.includes(PHONE), false);
  assert.equal(JSON.parse(line).eventType, "unknown");
});

test("el webhook escribe esa línea, y ningún registro suyo copia el motivo, el identificador del mensaje, el teléfono ni lo recibido", () => {
  const code = fs.readFileSync(path.join(__dirname, "..", "..", "app", "api", "call-center", "emozion", "webhook", "[secret]", "route.ts"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.match(code, /console\.log\("\[emozion-webhook\]", receivedLogLine\(/);
  const logs = code.split("\n").filter((l) => /console\.(log|warn|error|info)\(/.test(l) && !l.includes("receivedLogLine("));
  assert.ok(logs.length > 3);
  for (const l of logs) assert.equal(/externalMessageId|externalConversationId|accountId|source_id|phone|payload(?:Json)?\b|\braw\b|\berror\b|\bwarnings\b|\.message\b/.test(l.replace(/"[^"]*"/g, "").replace(/console\.error/g, "")), false, l.trim());
});

test("la firma de Chatwoot: se registra solo si llegó y si tiene la forma esperada, nunca su valor ni la hora", () => {
  assert.deepEqual(signatureSeen(headers({})), NO_SIGNATURE);
  assert.deepEqual(signatureSeen(headers({ "x-chatwoot-signature": SIGNATURE, "x-chatwoot-timestamp": TIME })), { signature: "presente", signatureTime: "presente" });
  // Otra forma: se dice que llegó algo, sin copiarlo.
  assert.deepEqual(signatureSeen(headers({ "x-chatwoot-signature": `md5=${PHONE}`, "x-chatwoot-timestamp": `ayer ${PHONE}` })), { signature: "otro formato", signatureTime: "otro formato" });
  assert.deepEqual(signatureSeen(headers({ "x-chatwoot-signature": "", "x-chatwoot-timestamp": "" })), { signature: "otro formato", signatureTime: "otro formato" });
  const line = receivedLogLine({ ...base, signed: signatureSeen(headers({ "x-chatwoot-signature": SIGNATURE, "x-chatwoot-timestamp": TIME })) }, TYPES);
  assert.equal(line.includes("ab12"), false);
  assert.equal(line.includes(TIME), false);
  assert.deepEqual(JSON.parse(line), { eventId: "ev-1", eventType: "message_created", hasMessageId: true, status: "ERROR", key: "nuevo", signature: "presente", signatureTime: "presente" });
  // Un encabezado que no se puede leer no corta la ingesta: se registra como ausente.
  assert.deepEqual(signatureSeen({ get: () => { throw new Error("no se pudo leer"); } }), NO_SIGNATURE);
});

test("el webhook pasa la firma solo al registro: no rechaza, no guarda y no cambia el estado por ella", () => {
  const code = fs.readFileSync(path.join(__dirname, "..", "..", "app", "api", "call-center", "emozion", "webhook", "[secret]", "route.ts"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  const uses = code.match(/signatureSeen\(|\bsigned\b/g) ?? [];
  assert.match(code, /const signed = signatureSeen\(req\.headers\);/);
  assert.match(code, /receivedLogLine\(\{[^}]*\bsigned\b[^}]*\}/);
  // Solo esas dos apariciones (más la importación): ni en el estado, ni en lo que se guarda, ni en una respuesta.
  assert.equal(uses.length, 3, uses.join(","));
  assert.equal(/x-chatwoot/i.test(code), false);
});

console.log(`\n${passed} ok, ${failures.length} con error`);
if (failures.length > 0) process.exit(1);
