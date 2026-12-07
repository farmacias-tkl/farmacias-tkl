/**
 * Adaptador de canal en memoria. PURO: sin red ni base. Conversaciones y textos inventados.
 *
 *   npx tsx src/lib/agent/channel/memory-adapter.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryChannelAdapter } from "./memory-adapter";
import { conversationKey, type ChannelAdapter, type ConversationRef } from "./types";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  pending.push(
    (async () => {
      try { await fn(); passed++; console.log(`  ✓ ${name}`); }
      catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
    })(),
  );
}

const SCOPE = { provider: "prueba", accountId: "1", inboxId: "10", channel: "whatsapp" };
const CONV: ConversationRef = { ...SCOPE, conversationId: "100" };
const OTHER_INBOX: ConversationRef = { ...SCOPE, inboxId: "99", conversationId: "200" };

function adapter() {
  const a = new MemoryChannelAdapter({ authorized: [SCOPE] });
  a.seed(CONV, { status: "open", labels: ["tkl_centro"] });
  a.seed(OTHER_INBOX, { status: "open" });
  return a;
}

test("la identidad de la conversación es compuesta: mismo número en otro inbox es otra conversación", () => {
  assert.notEqual(conversationKey(CONV), conversationKey({ ...CONV, inboxId: "11" }));
  assert.notEqual(conversationKey(CONV), conversationKey({ ...CONV, provider: "otro" }));
  assert.notEqual(conversationKey(CONV), conversationKey({ ...CONV, channel: "telegram" }));
  assert.equal(conversationKey(CONV), conversationKey({ ...CONV }));
});

test("la identidad no se confunde cuando un campo trae el separador", () => {
  assert.notEqual(
    conversationKey({ provider: "a", accountId: "b|1:c", inboxId: "d", channel: "w", conversationId: "e" }),
    conversationKey({ provider: "a", accountId: "b", inboxId: "c|1:d", channel: "w", conversationId: "e" }),
  );
});

test("cumple la interfaz de canal y declara lo que soporta", () => {
  const a: ChannelAdapter = adapter();
  const caps = a.capabilities();
  assert.equal(caps.internalNotes, true);
  assert.equal(caps.labels, true);
});

test("un envío devuelve un estado y un identificador, y queda en la salida", async () => {
  const a = adapter();
  const r = await a.sendMessage(CONV, "Hola, texto inventado", { dedupeKey: "k1" });
  assert.ok(r.status === "sent" && r.providerMessageId);
  assert.deepEqual(a.outbox(CONV).map((m) => [m.kind, m.text, m.status]), [["message", "Hola, texto inventado", "sent"]]);
});

test("la misma clave no envía dos veces: devuelve el resultado anterior", async () => {
  const a = adapter();
  const r1 = await a.sendMessage(CONV, "uno", { dedupeKey: "k1" });
  const r2 = await a.sendMessage(CONV, "uno", { dedupeKey: "k1" });
  assert.deepEqual(r2, r1);
  assert.equal(a.outbox(CONV).length, 1);
});

test("la misma clave en dos conversaciones son dos envíos", async () => {
  const a = adapter();
  const other: ConversationRef = { ...CONV, conversationId: "101" };
  a.seed(other, { status: "open" });
  await a.sendMessage(CONV, "uno", { dedupeKey: "k1" });
  await a.sendMessage(other, "uno", { dedupeKey: "k1" });
  assert.equal(a.outbox(CONV).length, 1);
  assert.equal(a.outbox(other).length, 1);
});

test("falla programada: el próximo envío queda incierto, y solo ese", async () => {
  // El segundo envío va a otra conversación: en la misma, el agente no vuelve a escribir
  // mientras haya un incierto. Ese freno es del núcleo, no del adaptador.
  const a = adapter();
  const other: ConversationRef = { ...CONV, conversationId: "101" };
  a.seed(other, { status: "open" });
  a.failNext("sendMessage", "uncertain");
  const r1 = await a.sendMessage(CONV, "uno", { dedupeKey: "k1" });
  const r2 = await a.sendMessage(other, "dos", { dedupeKey: "k2" });
  assert.deepEqual(r1, { status: "uncertain" });
  assert.equal(r2.status, "sent");
});

test("el mismo disparador admite una nota y una respuesta, cada una con su resultado", async () => {
  const a = adapter();
  const note = await a.addInternalNote(CONV, "nota inventada", { dedupeKey: "k1" });
  const msg = await a.sendMessage(CONV, "respuesta inventada", { dedupeKey: "k1" });
  assert.ok(note.status === "sent" && msg.status === "sent");
  assert.notEqual(note.providerMessageId, msg.providerMessageId);
  assert.deepEqual(a.outbox(CONV).map((m) => m.kind), ["note", "message"]);
  assert.deepEqual(await a.addInternalNote(CONV, "nota inventada", { dedupeKey: "k1" }), note);
  assert.deepEqual(await a.sendMessage(CONV, "respuesta inventada", { dedupeKey: "k1" }), msg);
  assert.equal(a.outbox(CONV).length, 2);
});

test("mismo proveedor, cuenta e inbox pero otro canal: no autorizada", async () => {
  const a = adapter();
  const telegram: ConversationRef = { ...CONV, channel: "telegram", conversationId: "300" };
  a.seed(telegram, { status: "open" });
  assert.equal(await a.isAuthorized(telegram), false);
  assert.deepEqual(await a.sendMessage(telegram, "uno", { dedupeKey: "k1" }), { status: "failed", reason: "unauthorized" });
});

test("después de un envío aceptado, el último mensaje es el del agente", async () => {
  const a = adapter();
  const sent = await a.sendMessage(CONV, "uno", { dedupeKey: "k1" });
  let st = await a.getConversationState(CONV);
  assert.ok(st.ok && sent.status === "sent");
  assert.equal(st.state.lastMessage?.providerMessageId, sent.providerMessageId);
  assert.equal(st.state.lastMessage?.author, "agent");
  assert.equal(st.state.lastMessage?.isInternalNote, false);
  const note = await a.addInternalNote(CONV, "nota", { dedupeKey: "n1" });
  st = await a.getConversationState(CONV);
  assert.ok(st.ok && note.status === "sent");
  assert.equal(st.state.lastMessage?.providerMessageId, note.providerMessageId);
  assert.equal(st.state.lastMessage?.isInternalNote, true);
});

test("un envío fallido o incierto no cambia el último mensaje", async () => {
  const a = adapter();
  a.failNext("sendMessage", "failed");
  await a.sendMessage(CONV, "uno", { dedupeKey: "k1" });
  a.failNext("sendMessage", "uncertain");
  await a.sendMessage(CONV, "dos", { dedupeKey: "k2" });
  const st = await a.getConversationState(CONV);
  assert.ok(st.ok);
  assert.equal(st.state.lastMessage, null);
});

test("un cambio programado antes de la próxima lectura se ve en esa lectura", async () => {
  const a = adapter();
  a.beforeNextRead(CONV, (s) => { s.assignee = { kind: "human", id: "op-1" }; });
  const st = await a.getConversationState(CONV);
  assert.ok(st.ok);
  assert.deepEqual(st.state.assignee, { kind: "human", id: "op-1" });
});

test("un incierto no se reintenta solo: repetir la clave devuelve incierto y no agrega otro envío", async () => {
  const a = adapter();
  a.failNext("sendMessage", "uncertain");
  await a.sendMessage(CONV, "uno", { dedupeKey: "k1" });
  const again = await a.sendMessage(CONV, "uno", { dedupeKey: "k1" });
  assert.equal(again.status, "uncertain");
  assert.equal(a.outbox(CONV).length, 1);
});

test("falla programada: envío fallido no deja un mensaje enviado", async () => {
  const a = adapter();
  a.failNext("sendMessage", "failed");
  const r = await a.sendMessage(CONV, "uno", { dedupeKey: "k1" });
  assert.equal(r.status, "failed");
  assert.deepEqual(a.outbox(CONV).map((m) => m.status), ["failed"]);
});

test("una conversación fuera de lo autorizado no recibe ninguna acción", async () => {
  const a = adapter();
  assert.equal(await a.isAuthorized(OTHER_INBOX), false);
  assert.equal(await a.isAuthorized(CONV), true);
  const sent = await a.sendMessage(OTHER_INBOX, "uno", { dedupeKey: "k1" });
  assert.deepEqual(sent, { status: "failed", reason: "unauthorized" });
  const note = await a.addInternalNote(OTHER_INBOX, "nota", { dedupeKey: "k2" });
  assert.equal(note.status, "failed");
  assert.deepEqual(await a.addLabels(OTHER_INBOX, ["ia_derivado"]), { ok: false, reason: "unauthorized" });
  assert.deepEqual(await a.resolve(OTHER_INBOX), { ok: false, reason: "unauthorized" });
  assert.deepEqual(await a.assign(OTHER_INBOX, "op-1"), { ok: false, reason: "unauthorized" });
  assert.deepEqual(await a.unassign(OTHER_INBOX), { ok: false, reason: "unauthorized" });
  assert.equal(a.outbox(OTHER_INBOX).length, 0);
  // Tampoco se lee: las etiquetas y el asignado de una conversación ajena no salen del adaptador.
  assert.deepEqual(await a.getConversationState(OTHER_INBOX), { ok: false, reason: "unauthorized" });
  const intact = a.inspect(OTHER_INBOX);
  assert.equal(intact?.status, "open");
  assert.deepEqual(intact?.labels, []);
});

test("fuera del ámbito no se dice si la conversación existe", async () => {
  const a = adapter();
  const missing: ConversationRef = { ...OTHER_INBOX, conversationId: "201" };
  assert.deepEqual(await a.getConversationState(OTHER_INBOX), { ok: false, reason: "unauthorized" });
  assert.deepEqual(await a.getConversationState(missing), { ok: false, reason: "unauthorized" });
  assert.deepEqual(await a.sendMessage(missing, "uno", { dedupeKey: "k1" }), { status: "failed", reason: "unauthorized" });
});

test("un pedido del mismo envío en el medio de otro encuentra la clave reservada", async () => {
  const a = adapter();
  let inner: unknown;
  a.beforeNextWrite(CONV, () => { inner = a.sendMessage(CONV, "uno", { dedupeKey: "k1" }); });
  const outer = await a.sendMessage(CONV, "uno", { dedupeKey: "k1" });
  assert.deepEqual(await inner, { status: "prepared" });
  assert.equal(outer.status, "sent");
  assert.equal(a.outbox(CONV).length, 1);
});

test("falla programada: la autorización responde que no esa vez, y solo esa", async () => {
  const a = adapter();
  a.failNext("isAuthorized", "failed");
  assert.equal(await a.isAuthorized(CONV), false);
  assert.equal(await a.isAuthorized(CONV), true);
});

test("una conversación que no existe: no_encontrada, sin crearla", async () => {
  const a = adapter();
  const ghost: ConversationRef = { ...CONV, conversationId: "999" };
  assert.deepEqual(await a.sendMessage(ghost, "uno", { dedupeKey: "k1" }), { status: "failed", reason: "not_found" });
  assert.deepEqual(await a.getConversationState(ghost), { ok: false, reason: "not_found" });
  assert.equal(await a.isAuthorized(ghost), false);
});

test("una nota interna no es un mensaje al cliente", async () => {
  const a = adapter();
  await a.addInternalNote(CONV, "Resumen inventado", { dedupeKey: "n1" });
  assert.deepEqual(a.outbox(CONV).map((m) => m.kind), ["note"]);
  assert.equal(a.customerVisible(CONV).length, 0);
});

test("agregar etiquetas une con las que hay y no repite", async () => {
  const a = adapter();
  assert.deepEqual(await a.addLabels(CONV, ["ia_derivado", "tkl_centro"]), { ok: true });
  const st = await a.getConversationState(CONV);
  assert.ok(st.ok);
  assert.deepEqual([...st.state.labels].sort(), ["ia_derivado", "tkl_centro"]);
});

test("una etiqueta que un operador pone entre la lectura y la escritura no se pierde", async () => {
  const a = adapter();
  a.beforeNextWrite(CONV, (s) => { s.labels.push("ia_pausa"); });
  await a.addLabels(CONV, ["ia_derivado"]);
  const st = await a.getConversationState(CONV);
  assert.ok(st.ok);
  assert.deepEqual([...st.state.labels].sort(), ["ia_derivado", "ia_pausa", "tkl_centro"]);
});

test("el estado puede cambiar entre la lectura y la escritura, y la lectura siguiente lo ve", async () => {
  const a = adapter();
  const before = await a.getConversationState(CONV);
  a.beforeNextWrite(CONV, (s) => { s.status = "resolved"; });
  await a.sendMessage(CONV, "uno", { dedupeKey: "k1" });
  const after = await a.getConversationState(CONV);
  assert.ok(before.ok && after.ok);
  assert.equal(before.state.status, "open");
  assert.equal(after.state.status, "resolved");
});

test("el estado que se lee es una copia: modificarlo no cambia la conversación", async () => {
  const a = adapter();
  const st = await a.getConversationState(CONV);
  assert.ok(st.ok);
  st.state.labels.push("ia_pausa");
  const again = await a.getConversationState(CONV);
  assert.ok(again.ok);
  assert.deepEqual(again.state.labels, ["tkl_centro"]);
});

test("asignar, soltar y resolver cambian el estado", async () => {
  const a = adapter();
  await a.assign(CONV, "op-1");
  let st = await a.getConversationState(CONV);
  assert.ok(st.ok);
  assert.deepEqual(st.state.assignee, { kind: "human", id: "op-1" });
  await a.unassign(CONV);
  st = await a.getConversationState(CONV);
  assert.ok(st.ok);
  assert.deepEqual(st.state.assignee, { kind: "none" });
  await a.resolve(CONV);
  st = await a.getConversationState(CONV);
  assert.ok(st.ok);
  assert.equal(st.state.status, "resolved");
});

test("sin plantillas: sendTemplate falla con 'unsupported' y no envía", async () => {
  const a = adapter();
  assert.equal(a.capabilities().templates, false);
  const r = await a.sendTemplate(CONV, "empezar", {}, { dedupeKey: "t1" });
  assert.deepEqual(r, { status: "failed", reason: "unsupported" });
  assert.equal(a.outbox(CONV).length, 0);
});

test("falla programada: la lectura del estado puede fallar", async () => {
  const a = adapter();
  a.failNext("getConversationState", "failed");
  assert.deepEqual(await a.getConversationState(CONV), { ok: false, reason: "unavailable" });
  assert.equal((await a.getConversationState(CONV)).ok, true);
});

test("el registro de llamadas guarda la operación y la conversación, en orden y sin textos", async () => {
  const a = adapter();
  await a.sendMessage(CONV, "texto inventado", { dedupeKey: "k1" });
  await a.addLabels(CONV, ["ia_derivado"]);
  await a.isAuthorized(CONV);
  assert.deepEqual(a.calls.map((c) => c.op), ["sendMessage", "addLabels", "isAuthorized"]);
  assert.equal(JSON.stringify(a.calls).includes("texto inventado"), false);
});

test("el adaptador no puede escribirle a nadie: sus dependencias son una lista cerrada", () => {
  // Lista exacta. Sumar una dependencia obliga a tocar esta prueba y a revisar el aislamiento.
  // Límite: se mira el texto del archivo, no el árbol de sintaxis.
  const allowed: Record<string, string[]> = { "memory-adapter.ts": ["./types"], "types.ts": [] };
  for (const [f, expected] of Object.entries(allowed)) {
    const src = readFileSync(join(__dirname, f), "utf8");
    const imports = [...src.matchAll(/(?:\bfrom|\bimport)\s*["']([^"']+)["']/g)].map((m) => m[1]);
    assert.deepEqual(imports, expected, f);
    assert.equal(/\bfetch\s*\(|\brequire\s*\(|\bimport\s*\(|XMLHttpRequest|WebSocket|process\.env/.test(src), false, f);
  }
});

Promise.all(pending).then(() => {
  console.log(`\nagent/channel/memory-adapter: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
