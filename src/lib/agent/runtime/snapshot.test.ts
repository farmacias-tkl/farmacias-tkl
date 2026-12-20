/**
 * La foto de una conversación real, armada con lo que está en la base. Sin red y sin base.
 * Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/runtime/snapshot.test.ts
 */
import assert from "node:assert/strict";
import { DEFAULT_PRESCRIPTION_DOMAINS } from "../core/gate-patterns";
import { runGates } from "../core/gates";
import { buildRuntimeSnapshot, type RuntimeConversation, type RuntimeMessage, type RuntimeSettings } from "./snapshot";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const T0 = new Date("2026-12-15T15:00:00.000Z");
const at = (minute: number) => new Date(T0.getTime() + minute * 60_000);
const SCOPE = { provider: "emozion", accountId: "22", inboxId: "53", channel: "whatsapp" };
const settings = (over: Partial<RuntimeSettings> = {}): RuntimeSettings => ({
  accountId: "22", channels: { "53": "whatsapp" }, agentSenderId: "133", masterSwitch: true,
  config: { mode: "reply", enabledTopics: ["horarios"], scopes: [SCOPE], prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS },
  branchNames: { a: "Inventada A", b: "Inventada B" }, ...over,
});
const conversation = (over: Partial<RuntimeConversation> = {}): RuntimeConversation => ({
  id: "conv-1", status: "PENDIENTE", externalAssigneeId: null, externalAssigneeType: null, externalLabels: [], displayName: "Persona Inventada",
  createdAt: at(0), inboxId: "53", reopenedAt: null, closedBeforeReopenAt: null, unconfirmedSend: false, ...over,
});
let n = 0;
const message = (author: string, minute: number, body: string | null, over: Partial<RuntimeMessage> = {}): RuntimeMessage => ({
  id: `msg-${++n}`, author, isPrivate: false, body, sentAt: at(minute), createdAt: at(minute), externalSenderId: null, attachmentType: null, ...over,
});

test("arma la foto: mensajes en orden, el último del cliente como disparador y el alcance del evento", () => {
  const rows = [message("CUSTOMER", 2, "¿a qué hora abren?"), message("BOT", 1, "Hola, soy el menú", { externalSenderId: "1" })];
  const s = buildRuntimeSnapshot(conversation(), rows, settings(), at(3));
  assert.ok(s);
  assert.deepEqual(s.messages.map((m) => m.author), ["bot", "customer"]);
  assert.equal(s.triggerMessageId, rows[0].id);
  assert.deepEqual(s.ref, { ...SCOPE, conversationId: "conv-1" });
  assert.equal(s.status, "pending");
  assert.deepEqual(s.contactNames, ["Persona Inventada"]);
  assert.equal(s.now.getTime(), at(3).getTime());
});

test("sin nada del cliente no hay foto", () => {
  assert.equal(buildRuntimeSnapshot(conversation(), [message("BOT", 1, "Hola")], settings(), at(3)), null);
  assert.equal(buildRuntimeSnapshot(conversation(), [message("CUSTOMER", 1, "nota", { isPrivate: true })], settings(), at(3)), null);
});

test("los mensajes del propio agente se distinguen de los del menú por quién los mandó", () => {
  const rows = [message("CUSTOMER", 1, "hola"), message("BOT", 2, "Respuesta del agente", { externalSenderId: "133" }), message("BOT", 3, "Menú", { externalSenderId: "1" }), message("CUSTOMER", 4, "gracias")];
  const s = buildRuntimeSnapshot(conversation(), rows, settings(), at(5));
  assert.deepEqual(s?.messages.map((m) => m.author), ["customer", "agent", "bot", "customer"]);
  // Sin saber cuál es el agente, ninguno lo es.
  const unknown = buildRuntimeSnapshot(conversation(), rows, settings({ agentSenderId: null }), at(5));
  assert.deepEqual(unknown?.messages.map((m) => m.author), ["customer", "bot", "bot", "customer"]);
});

test("el asignado: una persona, el menú, el agente o nadie", () => {
  const rows = [message("CUSTOMER", 1, "hola")];
  const of = (over: Partial<RuntimeConversation>) => buildRuntimeSnapshot(conversation(over), rows, settings(), at(2))?.assignee;
  assert.deepEqual(of({}), { kind: "none" });
  assert.deepEqual(of({ externalAssigneeId: "165", externalAssigneeType: "USER", status: "ASIGNADA" }), { kind: "human", id: "165" });
  assert.deepEqual(of({ externalAssigneeId: "37", externalAssigneeType: "AGENT_BOT" }), { kind: "bot", id: "37" });
  assert.deepEqual(of({ externalAssigneeId: "133", externalAssigneeType: "AGENT_BOT" }), { kind: "agent" });
  // Un id sin saber de qué es: no se supone que es nadie.
  assert.deepEqual(of({ externalAssigneeId: "9", externalAssigneeType: null }), { kind: "unknown" });
});

test("una persona que tomó la conversación desde la bandeja de la plataforma cuenta como asignada, aunque Emozion no lo sepa", () => {
  const rows = [message("CUSTOMER", 1, "¿a qué hora abren?")];
  const taken = buildRuntimeSnapshot(conversation({ status: "ASIGNADA", assignedToUserId: "u-operador" }), rows, settings(), at(2));
  assert.ok(taken);
  assert.equal(taken.assignee.kind, "human");
  const gate = runGates(taken);
  assert.equal("reason" in gate ? gate.reason : null, "HUMAN_ASSIGNED");
  // Asignada, sin saber a quién: no se supone que no hay nadie.
  const unknown = buildRuntimeSnapshot(conversation({ status: "ASIGNADA" }), rows, settings(), at(2));
  assert.equal(unknown?.assignee.kind, "unknown");
  // Lo que dice Emozion va primero.
  assert.deepEqual(buildRuntimeSnapshot(conversation({ status: "ASIGNADA", assignedToUserId: "u-operador", externalAssigneeId: "165", externalAssigneeType: "USER" }), rows, settings(), at(2))?.assignee, { kind: "human", id: "165" });
  // Salvo que en Emozion siga figurando un bot (el del menú, el propio agente, o algo que no se sabe qué es): la persona que la tomó acá va primero.
  for (const [id, type] of [["37", "AGENT_BOT"], ["133", "AGENT_BOT"], ["9", null]] as const) {
    assert.deepEqual(buildRuntimeSnapshot(conversation({ status: "ASIGNADA", assignedToUserId: "u-operador", externalAssigneeId: id, externalAssigneeType: type }), rows, settings(), at(2))?.assignee, { kind: "human", id: "tkl:u-operador" });
  }
});

test("con una persona asignada el agente calla: la compuerta lo ve en la foto", () => {
  const s = buildRuntimeSnapshot(conversation({ externalAssigneeId: "165", externalAssigneeType: "USER", status: "ASIGNADA" }), [message("CUSTOMER", 1, "¿a qué hora abren?")], settings(), at(2));
  assert.ok(s);
  assert.equal(runGates(s).action, "silent");
});

test("un mensaje saliente sin remitente identificable no es de una persona: queda como de autor desconocido, y el agente calla y lo deja para una persona", () => {
  const clinical = message("CUSTOMER", 1, "¿Cada cuánto le doy el jarabe?");
  const later = message("CUSTOMER", 9, "¿a qué hora abren?");
  // Guardado como de un operador, sin el remitente de Emozion y sin un usuario de la plataforma: no se sabe quién lo mandó.
  const orphan = buildRuntimeSnapshot(conversation(), [clinical, message("OPERATOR", 5, "Mensaje automático"), later], settings(), at(10));
  assert.ok(orphan);
  assert.deepEqual(orphan.messages.map((m) => m.author), ["customer", "unknown", "customer"]);
  // No cuenta como que una persona contestó (no es HUMAN_WROTE), y no sale nada: pasa a una persona.
  const gate = runGates(orphan);
  assert.deepEqual([gate.action, "reason" in gate ? gate.reason : null], ["silent", "UNKNOWN_PARTY"]);
  // También si es una nota privada, o si quedó en la conversación de antes.
  const note = buildRuntimeSnapshot(conversation(), [clinical, message("OPERATOR", 5, "nota", { isPrivate: true }), later], settings(), at(10));
  assert.equal(note?.messages[1].author, "unknown");
  // El control: con el remitente de Emozion, o enviado por un usuario desde la plataforma, es de una persona.
  for (const over of [{ externalSenderId: "165" }, { senderUserId: "user-1" }]) {
    const human = buildRuntimeSnapshot(conversation(), [clinical, message("OPERATOR", 5, "Ya te contesto", over), later], settings(), at(10));
    assert.ok(human);
    assert.deepEqual(human.messages.map((m) => m.author), ["customer", "operator", "customer"]);
    const said = runGates(human);
    assert.equal("reason" in said ? said.reason : null, "HUMAN_WROTE");
  }
  // El menú y el agente, que llegan como BOT, no cambian.
  const bots = buildRuntimeSnapshot(conversation(), [clinical, message("BOT", 5, "menú", { externalSenderId: "1" }), message("BOT", 6, "agente", { externalSenderId: "133" }), later], settings(), at(10));
  assert.deepEqual(bots?.messages.map((m) => m.author), ["customer", "bot", "agent", "customer"]);
});

test("el tramo empieza en la última reapertura; sin reapertura, en el primer mensaje", () => {
  const rows = [message("CUSTOMER", 1, "hola"), message("CUSTOMER", 50, "otra consulta")];
  assert.equal(buildRuntimeSnapshot(conversation(), rows, settings(), at(51))?.segmentStartAt?.getTime(), at(1).getTime());
  assert.equal(buildRuntimeSnapshot(conversation({ reopenedAt: at(40) }), rows, settings(), at(51))?.segmentStartAt?.getTime(), at(40).getTime());
});

test("el mensaje que reabre la conversación llega antes que el cambio de estado: es del tramo nuevo", () => {
  const rows = [message("CUSTOMER", 1, "hola"), message("OPERATOR", 5, "listo", { externalSenderId: "165" }), message("CUSTOMER", 39, "otra consulta")];
  const s = buildRuntimeSnapshot(conversation({ reopenedAt: at(40), closedBeforeReopenAt: at(10) }), rows, settings(), at(41));
  assert.equal(s?.segmentStartAt?.getTime(), at(39).getTime());
  // Sin nada del cliente entre el cierre y la reapertura, vale la reapertura.
  const quiet = buildRuntimeSnapshot(conversation({ reopenedAt: at(40), closedBeforeReopenAt: at(10) }), [...rows.slice(0, 2), message("CUSTOMER", 45, "hola de nuevo")], settings(), at(46));
  assert.equal(quiet?.segmentStartAt?.getTime(), at(40).getTime());
});

test("sin el inbox, o con uno que no está en la lista, la conversación queda fuera del alcance", () => {
  const rows = [message("CUSTOMER", 1, "¿a qué hora abren?")];
  for (const inboxId of [null, "139"]) {
    const s = buildRuntimeSnapshot(conversation({ inboxId }), rows, settings(), at(2));
    assert.ok(s);
    assert.equal(runGates(s).action, "silent");
  }
});

test("la sucursal y la modalidad salen de lo que el cliente eligió en el menú, en este tramo", () => {
  const rows = [message("CUSTOMER", 1, "Inventada B"), message("CUSTOMER", 2, "hola")];
  assert.equal(buildRuntimeSnapshot(conversation(), rows, settings(), at(3))?.branchId, "b");
  // Lo de un tramo anterior no vale para el de ahora.
  assert.equal(buildRuntimeSnapshot(conversation({ reopenedAt: at(2) }), rows, settings(), at(3))?.branchId, null);
});

test("un envío del agente sin confirmar queda en la foto", () => {
  const s = buildRuntimeSnapshot(conversation({ unconfirmedSend: true }), [message("CUSTOMER", 1, "hola")], settings(), at(2));
  assert.equal(s?.pending.unconfirmedAgentSend, true);
});

test("el adjunto de un mensaje llega con su clase", () => {
  const s = buildRuntimeSnapshot(conversation(), [message("CUSTOMER", 1, null, { attachmentType: "image" })], settings(), at(2));
  assert.equal(s?.messages[0].attachment, "image");
  assert.equal(s?.triggerMessageId, s?.messages[0].id);
});

test("el interruptor general y la configuración pasan tal cual", () => {
  const s = buildRuntimeSnapshot(conversation(), [message("CUSTOMER", 1, "hola")], settings({ masterSwitch: false }), at(2));
  assert.equal(s?.masterSwitch, false);
  assert.deepEqual(s?.config.enabledTopics, ["horarios"]);
});

console.log(`\n${passed} ok, ${failures.length} con error`);
if (failures.length > 0) process.exit(1);
