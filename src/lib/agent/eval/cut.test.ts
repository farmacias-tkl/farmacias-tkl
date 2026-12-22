/**
 * Evaluación offline: el corte de una conversación y la foto que ve el agente. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/eval/cut.test.ts
 */
import assert from "node:assert/strict";
import { HOME_DELIVERY_OPTION, MENU_CLOSING_PREFIX, PICKUP_OPTION } from "../core/gate-patterns";
import { runGates } from "../core/gates";
import { TOPICS } from "../core/model";
import { ORDERS_AND_PAYMENTS_TOPIC, matterAction, takesOrders } from "../core/operator-matters";
import { EVAL_TOPICS } from "./marks";
import { attachmentKind, branchOf, cutConversation, evalSnapshot, frameOf, orderModeOf, type EvalStoredMessage } from "./cut";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const BASE = new Date("2026-11-10T14:00:00.000Z").getTime();
let n = 0;
const row = (author: "CUSTOMER" | "BOT" | "OPERATOR", second: number, body: string | null, extra: Partial<EvalStoredMessage> = {}): EvalStoredMessage => {
  const at = new Date(BASE + second * 1000);
  return { id: `m${++n}`, author, isPrivate: false, body, sentAt: at, createdAt: at, attachmentType: null, ...extra };
};
const BRANCHES = { b1: "TKL Inventada Norte", b2: "TKL Inventada Sur" };

test("se corta antes del primer mensaje público de un operador: lo de después no entra en la foto", () => {
  const rows = [row("CUSTOMER", 0, "Hola"), row("CUSTOMER", 20, "¿A qué hora cierran?"), row("OPERATOR", 300, "Hola, cerramos a las 20"), row("CUSTOMER", 360, "Gracias")];
  const cut = cutConversation(rows)!;
  assert.deepEqual(cut.before.map((m) => m.text), ["Hola", "¿A qué hora cierran?"]);
  assert.deepEqual(cut.after.map((m) => m.text), ["Hola, cerramos a las 20", "Gracias"]);
  assert.equal(cut.triggerMessageId, rows[1].id);
  assert.equal(cut.cutAt.getTime(), BASE + 21_000);
  assert.deepEqual(cut.reference, { operatorReplied: true, minutesToReply: 5 });
});

test("si ningún operador escribió, la foto es la conversación entera", () => {
  const cut = cutConversation([row("CUSTOMER", 0, "Hola"), row("BOT", 1, "¿Qué necesitás?"), row("CUSTOMER", 30, "Un ibuprofeno")])!;
  assert.equal(cut.before.length, 3);
  assert.deepEqual([cut.after.length, cut.reference.operatorReplied, cut.reference.minutesToReply], [0, false, null]);
  assert.equal(cut.cutAt.getTime(), BASE + 31_000);
});

test("la hora de la decisión nunca pasa el mensaje del operador ni queda antes del último mensaje", () => {
  const cut = cutConversation([row("CUSTOMER", 0, "Hola"), { ...row("OPERATOR", 0, "Hola"), sentAt: new Date(BASE + 400), createdAt: new Date(BASE + 400) }])!;
  assert.equal(cut.cutAt.getTime(), BASE + 399);
  assert.ok(cut.before.every((m) => m.at <= cut.cutAt));
});

test("si lo último antes del corte es el cierre del menú, ese es el mensaje que dispara la decisión", () => {
  const rows = [row("CUSTOMER", 0, "Pedir medicamentos"), row("BOT", 1, "¿Qué necesitás?"), row("CUSTOMER", 30, "una crema"), row("CUSTOMER", 40, HOME_DELIVERY_OPTION), row("BOT", 41, `${MENU_CLOSING_PREFIX} En breve te atienden`), row("OPERATOR", 500, "Hola")];
  const cut = cutConversation(rows)!;
  assert.equal(cut.triggerMessageId, rows[4].id);
  // Si el bot escribió otra cosa después del cliente, dispara el último mensaje del cliente.
  const other = [row("CUSTOMER", 0, "Hola"), row("BOT", 1, "Elegí una opción")];
  assert.equal(cutConversation(other)!.triggerMessageId, other[0].id);
});

test("no se evalúa una conversación donde el operador escribió primero o el cliente no dijo nada antes", () => {
  assert.equal(cutConversation([row("OPERATOR", 0, "Hola, te escribo por tu pedido"), row("CUSTOMER", 60, "Hola")]), null);
  assert.equal(cutConversation([row("BOT", 0, "Bienvenido"), row("OPERATOR", 60, "Hola")]), null);
  assert.equal(cutConversation([row("CUSTOMER", 0, "   "), row("OPERATOR", 60, "Hola")]), null);
  assert.equal(cutConversation([]), null);
});

test("un adjunto sin texto cuenta como mensaje del cliente y llega a la foto con su tipo", () => {
  const rows = [row("CUSTOMER", 0, null, { attachmentType: "image/jpeg" }), row("OPERATOR", 60, "Recibido")];
  const cut = cutConversation(rows)!;
  assert.deepEqual(cut.before.map((m) => [m.text, m.attachment]), [[null, "image"]]);
  assert.deepEqual(["application/pdf", "IMAGE/PNG", "audio/ogg", "video/mp4", "", null].map(attachmentKind), ["file", "image", "audio", "video", "other", null]);
});

test("una nota interna anterior al corte queda marcada como nota; no dispara nada y no figura en lo de después", () => {
  const rows = [row("CUSTOMER", 0, "Hola"), row("OPERATOR", 30, "ojo con este cliente", { isPrivate: true }), row("OPERATOR", 60, "Hola"), row("OPERATOR", 90, "otra nota", { isPrivate: true })];
  const cut = cutConversation(rows)!;
  assert.deepEqual(cut.before.map((m) => m.isInternalNote), [false, true]);
  assert.equal(cut.triggerMessageId, rows[0].id);
  assert.deepEqual(cut.after.map((m) => m.text), ["Hola"]);
});

test("la modalidad y la sucursal salen de lo que el cliente eligió en el menú antes del corte", () => {
  const rows = [row("CUSTOMER", 0, "una crema"), row("CUSTOMER", 10, HOME_DELIVERY_OPTION), row("CUSTOMER", 20, PICKUP_OPTION), row("CUSTOMER", 30, "tkl inventada  SUR"), row("OPERATOR", 60, "Hola"), row("CUSTOMER", 90, "TKL Inventada Norte")];
  const cut = cutConversation(rows)!;
  assert.equal(orderModeOf(cut.before), "pickup");
  assert.equal(branchOf(cut.before, BRANCHES), "b2");
  assert.deepEqual(frameOf(cut, BRANCHES), { branchId: "b2", orderMode: "pickup" });
  const none = cutConversation([row("CUSTOMER", 0, "quiero retirar en la sucursal del sur")])!;
  assert.deepEqual(frameOf(none, BRANCHES), { branchId: null, orderMode: null });
});

test("la sucursal también sale de lo que informó el bot al ubicar al cliente, y de un nombre escrito con signos alrededor; vale lo último", () => {
  const bot = cutConversation([row("CUSTOMER", 0, "Hola"), row("BOT", 5, "Tu sucursal más cerca es: *TKL Inventada Sur*. ¿Qué necesitás?"), row("CUSTOMER", 30, "una crema")])!;
  assert.equal(branchOf(bot.before, BRANCHES), "b2");
  const signs = cutConversation([row("CUSTOMER", 0, "¡TKL Inventada Norte!")])!;
  assert.equal(branchOf(signs.before, BRANCHES), "b1");
  const later = cutConversation([row("BOT", 0, "La sucursal mas cerca es TKL Inventada Sur"), row("CUSTOMER", 30, "TKL Inventada Norte")])!;
  assert.equal(branchOf(later.before, BRANCHES), "b1");
  // Un mensaje del bot que nombra una sucursal sin esa frase no dice cuál es la del cliente; uno del operador, tampoco.
  const other = cutConversation([row("CUSTOMER", 0, "Hola"), row("BOT", 5, "Tenemos TKL Inventada Sur y TKL Inventada Norte"), row("OPERATOR", 9, "La sucursal más cerca es TKL Inventada Sur", { isPrivate: true })])!;
  assert.equal(branchOf(other.before, BRANCHES), null);
});

test("la foto: abierta, sin asignar, todos los temas, y las compuertas la dejan pasar", () => {
  const rows = [row("CUSTOMER", 0, "Hola, ¿a qué hora cierran?"), row("OPERATOR", 300, "A las 20")];
  const cut = cutConversation(rows)!;
  const s = evalSnapshot({ conversationId: "conv-inventada", cut, frame: { branchId: "b1", orderMode: null }, displayName: " Persona Inventada " });
  assert.deepEqual([s.status, s.assignee.kind, s.masterSwitch, s.config.mode, s.branchId, s.now.getTime()], ["open", "none", true, "reply", "b1", cut.cutAt.getTime()]);
  assert.deepEqual(s.contactNames, ["Persona Inventada"]);
  assert.equal(s.segmentStartAt?.getTime(), BASE);
  assert.ok(s.messages.every((m) => m.at <= s.now));
  assert.equal(runGates(s).action, "pass");
  // "Todos los temas" es todo lo que el motor consulta como permiso: los temas que mide la evaluación y el de pedidos y pagos.
  // Sin ese, el motor no toma el pedido y la evaluación no tendría fichas ni resúmenes que medir.
  for (const topic of EVAL_TOPICS) assert.ok(s.config.enabledTopics.includes(topic), topic);
  assert.equal(takesOrders(s.config), true);
  assert.equal(matterAction(s.config.mode, s.config.enabledTopics), "reply");
  // Y nada que el motor no conozca.
  for (const topic of s.config.enabledTopics) assert.ok(topic === ORDERS_AND_PAYMENTS_TOPIC || (TOPICS as readonly string[]).includes(topic), topic);
  // En la medición del modo redactado la foto lo lleva; en las demás no.
  const redacted = evalSnapshot({ conversationId: "conv-inventada", cut, frame: { branchId: "b1", orderMode: null }, displayName: null, replyStyle: "redactado" });
  assert.deepEqual([s.config.replyStyle, redacted.config.replyStyle], [undefined, "redactado"]);
});

console.log(`\nagent/eval/cut: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
