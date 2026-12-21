/**
 * El disparo del agente desde un evento, y la separación de la sombra. Sin red y sin base.
 *
 *   npx tsx src/lib/agent/runtime/trigger.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { agentWorkOf, noteAgentWork, noteCustomerMessage, pauseSeenIn, runtimeMode } from "./trigger";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

const fakeDb = (fail?: unknown) => {
  const calls: unknown[][] = [];
  return { calls, $queryRawUnsafe: async () => [] as never, $executeRawUnsafe: async (...args: unknown[]) => { calls.push(args); if (fail !== undefined) throw fail; return 1; } };
};

const PROD = { VERCEL_ENV: "production" };
test("el modo sale de una variable y, sin ella o con cualquier otro valor, es apagado", () => {
  assert.equal(runtimeMode({ ...PROD }), "apagado");
  assert.equal(runtimeMode({ ...PROD, AGENT_RUNTIME_MODE: "" }), "apagado");
  assert.equal(runtimeMode({ ...PROD, AGENT_RUNTIME_MODE: "sombra" }), "sombra");
  // Todavía no existen: no se pueden prender por error.
  for (const value of ["respuestas", "sugerencias", "on", "true", "SOMBRA", " sombra", "reply"]) assert.equal(runtimeMode({ ...PROD, AGENT_RUNTIME_MODE: value }), "apagado");
});

test("fuera del despliegue de producción el modo es apagado, diga lo que diga la variable: el mismo criterio para el disparo, el trabajador y la pantalla", () => {
  for (const env of [undefined, "preview", "development", "PRODUCTION", ""]) assert.equal(runtimeMode({ AGENT_RUNTIME_MODE: "sombra", ...(env === undefined ? {} : { VERCEL_ENV: env }) }), "apagado", String(env));
});

test("qué eventos pueden dejar trabajo: un mensaje público del cliente, un evento que destrabó otros pendientes, y una conversación que se abre", () => {
  const base = { eventType: "message_created", customerMessage: false, openStatus: false, recovered: 0 };
  assert.equal(agentWorkOf({ ...base, customerMessage: true }), "message");
  assert.equal(agentWorkOf(base), null);
  // Un mensaje que llegó antes que el alta de su conversación se procesa cuando llega el alta: ese evento no es un mensaje, pero dejó uno.
  assert.equal(agentWorkOf({ ...base, eventType: "conversation_created", recovered: 1 }), "message");
  assert.equal(agentWorkOf({ ...base, eventType: "conversation_created" }), null);
  // El mensaje que reabre una conversación puede decidirse antes de que llegue el cambio de estado.
  assert.equal(agentWorkOf({ ...base, eventType: "conversation_status_changed", openStatus: true }), "reopening");
  assert.equal(agentWorkOf({ ...base, eventType: "conversation_status_changed", openStatus: false }), null);
  for (const eventType of ["conversation_updated", "message_updated"]) assert.equal(agentWorkOf({ ...base, eventType, openStatus: true }), null);
});

test("una conversación que se abre vuelve a la cola solo si el agente ya la conocía: no se crea nada", async () => {
  const db = fakeDb();
  assert.equal(await noteAgentWork(db, { mode: "sombra", work: "reopening", externalConversationId: "720", inboxId: null }), true);
  assert.equal(db.calls.length, 1);
  assert.match(String(db.calls[0][0]), /^UPDATE "AgentConversationState"/);
  assert.equal(/INSERT/.test(String(db.calls[0][0])), false);
  const off = fakeDb();
  assert.equal(await noteAgentWork(off, { mode: "apagado", work: "reopening", externalConversationId: "720", inboxId: null }), false);
  assert.equal(await noteAgentWork(off, { mode: "sombra", work: null, externalConversationId: "720", inboxId: null }), false);
  assert.equal(off.calls.length, 0);
});

test("apagado: un mensaje del cliente no toca la base", async () => {
  const db = fakeDb();
  assert.equal(await noteCustomerMessage(db, { mode: "apagado", externalConversationId: "720", inboxId: "53" }), false);
  assert.equal(db.calls.length, 0);
});

test("en sombra: un mensaje del cliente deja trabajo anotado para esa conversación, con su inbox", async () => {
  const db = fakeDb();
  assert.equal(await noteCustomerMessage(db, { mode: "sombra", externalConversationId: "720", inboxId: "53" }), true);
  assert.equal(db.calls.length, 1);
  assert.deepEqual(db.calls[0].slice(1), ["720", "53"]);
  assert.match(String(db.calls[0][0]), /INSERT INTO "AgentConversationState"/);
});

test("con el gate sin aplicar no es un error: no hay dónde anotar", async () => {
  const db = fakeDb({ code: "P2010", meta: { code: "42P01", message: 'relation "AgentConversationState" does not exist' } });
  assert.equal(await noteCustomerMessage(db, { mode: "sombra", externalConversationId: "720", inboxId: "53" }), false);
});

test("otro error de la base sí sale", async () => {
  const db = fakeDb(new Error("otra cosa"));
  await assert.rejects(noteCustomerMessage(db, { mode: "sombra", externalConversationId: "720", inboxId: "53" }));
});

// ── La separación de la sombra ───────────────────────────────────────────────────────
const DIR = __dirname;
const sources = fs.readdirSync(DIR).filter((f) => f.endsWith(".ts") && !/\.(test|smoke)\.ts$/.test(f));
const read = (f: string) => fs.readFileSync(path.join(DIR, f), "utf8");

test("nada de lo que corre en sombra puede publicar: no importa un adaptador del canal ni hace pedidos a ningún servicio", () => {
  assert.ok(sources.includes("worker.ts") && sources.includes("store.ts") && sources.includes("trigger.ts"));
  for (const f of sources) {
    const code = read(f).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    for (const line of code.split("\n").filter((l) => /^\s*import\b|\brequire\(/.test(l))) {
      assert.equal(/channel\/(?!types["'])/.test(line), false, `${f}: importa un adaptador del canal`);
      assert.equal(/anthropic|node:https?|undici|axios/.test(line), false, `${f}: importa un cliente de red`);
    }
    assert.equal(/\bfetch\s*\(/.test(code), false, `${f}: hace un pedido a un servicio`);
    assert.equal(/sendMessage|addInternalNote|addLabels|sendTemplate|\.assign\(|\.resolve\(conv/.test(code), false, `${f}: llama a una acción del canal`);
  }
});

test("la pausa que viene en el propio evento se toma tal cual: solo la etiqueta de pausa, y sin etiquetas no hay nada", () => {
  assert.deepEqual(pauseSeenIn(["sucursal-inventada", "ia_pausa"]), ["ia_pausa"]);
  assert.deepEqual(pauseSeenIn([" IA_Pausa "]), ["ia_pausa"]);
  assert.deepEqual(pauseSeenIn(["sucursal-inventada", "ia_derivado"]), []);
  assert.deepEqual(pauseSeenIn([]), []);
  assert.deepEqual(pauseSeenIn(null), []);
});

test("si falla la anotación del trabajo, el webhook imprime un código de la lista cerrada del agente, no el nombre del error", () => {
  const code = fs.readFileSync(path.join(DIR, "..", "..", "..", "app", "api", "call-center", "emozion", "webhook", "[secret]", "route.ts"), "utf8");
  const from = code.indexOf("noteEventWork(prisma");
  const block = code.slice(from, code.indexOf("agent note failed", from) + 120);
  assert.ok(from > 0 && block.includes("agent note failed"));
  assert.match(block, /const code = failureCode\(e\);/);
  assert.equal(/safeErrorCode/.test(block), false);
});

test("el webhook no escribe en los registros el identificador del mensaje: el de WhatsApp trae adentro el teléfono del cliente", () => {
  const code = fs.readFileSync(path.join(DIR, "..", "..", "..", "app", "api", "call-center", "emozion", "webhook", "[secret]", "route.ts"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  const logs = code.split("\n").filter((l) => /console\.(log|warn|error|info)\(/.test(l));
  assert.ok(logs.length > 3);
  for (const l of logs) assert.equal(/externalMessageId(?!\s*!==\s*null)|source_id|phone|payload(?:Json)?\b|\braw\b/.test(l.replace(/"[^"]*"/g, "")), false, l.trim());
});

test("lo que arma al agente con las piezas del servidor tampoco conoce el canal ni a Emozion", () => {
  const code = fs.readFileSync(path.join(DIR, "..", "..", "call-center", "agent-runtime.ts"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  const imports = code.split("\n").filter((l) => /^\s*import\b|\brequire\(|\bimport\(/.test(l));
  assert.ok(imports.length > 0);
  for (const line of imports) assert.equal(/channel\/|emozion|attachment/i.test(line), false, line);
  assert.equal(/\bfetch\s*\(|INSERT INTO "AgentAction"/.test(code), false);
});

test("lo único que escribe en la tabla de acciones es el estado de entrega", () => {
  for (const f of sources) {
    const code = read(f).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.equal(/INSERT INTO "AgentAction"/.test(code), false, `${f}: crea una acción`);
  }
  assert.match(read("store.ts"), /UPDATE "AgentAction" SET "status"/);
});

void Promise.all(pending).then(() => {
  console.log(`\n${passed} ok, ${failures.length} con error`);
  if (failures.length > 0) process.exit(1);
});
