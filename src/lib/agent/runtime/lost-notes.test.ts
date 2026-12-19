/**
 * La marca que deja un mensaje del cliente en su evento hasta que el aviso al agente quedó
 * anotado. Sin red y sin base.
 *
 *   npx tsx src/lib/agent/runtime/lost-notes.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AGENT_MARKER_KEY, agentMarkerOf, keptAgentMarker, readAgentMarker, withAgentMarker } from "./lost-notes";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

const MESSAGE = { mode: "sombra" as const, eventType: "message_created", customerMessage: true, inboxId: "53", paused: false, human: false };

test("solo deja marca un mensaje público del cliente, y solo con el agente prendido por la variable del servidor", () => {
  assert.deepEqual(agentMarkerOf(MESSAGE), { inbox: "53", paused: false, human: false });
  assert.equal(agentMarkerOf({ ...MESSAGE, mode: "apagado" }), null);
  assert.equal(agentMarkerOf({ ...MESSAGE, customerMessage: false }), null);
  for (const eventType of ["conversation_created", "conversation_updated", "conversation_status_changed", "message_updated", "unknown"]) {
    assert.equal(agentMarkerOf({ ...MESSAGE, eventType }), null, eventType);
  }
});

test("la marca lleva el inbox y si el evento traía la pausa o una persona asignada: nada más", () => {
  assert.deepEqual(agentMarkerOf({ ...MESSAGE, paused: true }), { inbox: "53", paused: true, human: false });
  assert.deepEqual(agentMarkerOf({ ...MESSAGE, human: true, inboxId: null }), { inbox: null, paused: false, human: true });
  // Un inbox que no es un identificador técnico corto no se guarda.
  assert.deepEqual(agentMarkerOf({ ...MESSAGE, inboxId: "Fulano Detal <fulano@example.com>" }), { inbox: null, paused: false, human: false });
  assert.deepEqual(Object.keys(agentMarkerOf(MESSAGE) ?? {}).sort(), ["human", "inbox", "paused"]);
});

test("la marca se lee con su forma exacta: cualquier otra cosa no es una marca", () => {
  const ok = { [AGENT_MARKER_KEY]: { inbox: "53", paused: true, human: false } };
  assert.deepEqual(readAgentMarker(ok), { inbox: "53", paused: true, human: false });
  assert.deepEqual(readAgentMarker({ [AGENT_MARKER_KEY]: { inbox: null, paused: false, human: false } }), { inbox: null, paused: false, human: false });
  for (const bad of [null, undefined, "x", 3, [], {}, { [AGENT_MARKER_KEY]: null }, { [AGENT_MARKER_KEY]: "53" }, { [AGENT_MARKER_KEY]: { inbox: 53, paused: false, human: false } },
    { [AGENT_MARKER_KEY]: { inbox: "53", paused: "sí", human: false } }, { [AGENT_MARKER_KEY]: { inbox: "53", paused: false } }, { [AGENT_MARKER_KEY]: { inbox: "con espacios", paused: false, human: false } },
    { [AGENT_MARKER_KEY]: { inbox: "53", paused: false, human: false, body: "texto del cliente" } }]) {
    assert.equal(readAgentMarker(bad), null, JSON.stringify(bad));
  }
});

test("al quedar procesado el evento, de su contenido queda solo la marca: ni el mensaje, ni el contacto, ni las etiquetas", () => {
  const payload = withAgentMarker({ event: "message_created", externalConversationId: "900", message: { body: "texto inventado del cliente", externalSenderId: "7" }, conversation: { phone: "+000000", externalLabels: ["x"] } },
    { inbox: "53", paused: false, human: true });
  const kept = keptAgentMarker(payload);
  assert.deepEqual(kept, { [AGENT_MARKER_KEY]: { inbox: "53", paused: false, human: true } });
  assert.equal(/texto inventado|\+000000|externalLabels|message|conversation/.test(JSON.stringify(kept)), false);
  // Sin marca (el agente apagado, u otro evento) no queda nada, como hasta ahora.
  assert.equal(keptAgentMarker({ event: "message_created", message: { body: "x" } }), null);
  assert.equal(keptAgentMarker(null), null);
  // Una marca mal formada tampoco queda.
  assert.equal(keptAgentMarker({ [AGENT_MARKER_KEY]: { inbox: "53", texto: "algo" } }), null);
  // Sin marca que poner, el contenido no cambia.
  const same = { event: "message_created" };
  assert.equal(withAgentMarker(same, null), same);
});

const ROUTE = fs.readFileSync(path.join(__dirname, "..", "..", "..", "app", "api", "call-center", "emozion", "webhook", "[secret]", "route.ts"), "utf8");
const PROCESSOR = fs.readFileSync(path.join(__dirname, "..", "..", "call-center", "processor.ts"), "utf8");

test("el receptor pone la marca solo en un evento recibido y sin la captura de diagnóstico, y la saca cuando el aviso quedó anotado", () => {
  assert.match(ROUTE, /agentMarkerOf\(/);
  // La marca se arma con el modo del servidor: apagado, el evento se guarda como hasta ahora.
  assert.match(ROUTE, /agentMarkerOf\(\{\s*mode(: runtimeMode\(process\.env\))?,/);
  assert.match(ROUTE, /status === "RECEIVED" && !debugCaptureOn/);
  // El aviso y el retiro de la marca van juntos (noteEventWork). Que la saque solo si anotó, y solo las que leyó, lo
  // comprueba la prueba contra la base (runtime.smoke.ts).
  assert.match(ROUTE, /noteEventWork\(prisma/);
  assert.equal(/noteAgentWork\(/.test(ROUTE), false, "el receptor no anota sin sacar la marca");
});

test("el receptor toma la pausa y la persona del evento de un solo lugar, y la persona se entiende como en la ingesta", () => {
  assert.match(ROUTE, /seenInEventOf\(env\.conversation, /);
  assert.equal(/normalizeExternalAssigneeType\(env\.conversation\) === "USER"/.test(ROUTE), false);
  // La marca y el aviso usan lo mismo que recibe la corrida inmediata.
  assert.match(ROUTE, /human: seenInEvent\.human/);
});

test("el procesador de la ingesta deja la marca al dar el evento por procesado, y nada más del contenido", () => {
  assert.match(PROCESSOR, /payload: keptAgentMarker\(ev\.payload\) \?\? Prisma\.JsonNull/);
});

void Promise.all(pending).then(() => {
  console.log(`\n${passed} ok, ${failures.length} con error`);
  if (failures.length > 0) process.exit(1);
});
