/**
 * Compuertas en código del agente. PURO. Conversaciones inventadas.
 *
 *   npx tsx src/lib/agent/core/gates.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_PRESCRIPTION_DOMAINS } from "./gate-patterns";
import { GATE_ORDER, clinicalTurn, runGates, type GateOutcome } from "./gates";
import type { AgentConfig, ConversationSnapshot, MessageAuthor, SnapshotMessage } from "./types";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const T0 = new Date("2026-11-10T15:00:00.000Z").getTime();
const at = (minute: number) => new Date(T0 + minute * 60_000);
let seq = 0;
const msg = (author: MessageAuthor, minute: number, text: string | null, extra: Partial<SnapshotMessage> = {}): SnapshotMessage =>
  ({ id: `m${++seq}`, author, isInternalNote: false, at: at(minute), text, attachment: null, ...extra });
const c = (minute: number, text: string | null, extra: Partial<SnapshotMessage> = {}) => msg("customer", minute, text, extra);

const SCOPE = { provider: "prueba", accountId: "cuenta-1", inboxId: "inbox-1", channel: "whatsapp" };
const CONFIG: AgentConfig = { mode: "reply", enabledTopics: ["horarios"], scopes: [SCOPE], prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS };
const CLOSING = "✅ ¡Listo! En breve te atiende una persona";

function snap(messages: SnapshotMessage[], o: Partial<ConversationSnapshot> = {}): ConversationSnapshot {
  return {
    ref: { ...SCOPE, conversationId: "conv-1" }, status: "open", assignee: { kind: "none" }, labels: [],
    messages, triggerMessageId: messages[messages.length - 1]?.id ?? "no-existe", now: at(60), segmentStartAt: at(-600),
    pending: { unconfirmedAgentSend: false, errorFlagged: false }, masterSwitch: true, config: CONFIG, ...o,
  };
}
const short = (o: GateOutcome) => (o.action === "pass" ? "pass" : `${o.action}:${o.gate}:${o.reason}`);

const QUESTION = [c(0, "Hola, ¿a qué hora cierran hoy?")];

test("M5 · lo de un tramo anterior no frena el actual: un operador que escribió antes de la reapertura, o una receta vieja", () => {
  const reopened = { segmentStartAt: at(100), now: at(130) };
  // El operador atendió ayer y la conversación se reabrió: el agente puede leer el mensaje nuevo.
  const old = [c(0, "Hola"), msg("operator", 1, "Buenas, ya está"), c(120, "¿A qué hora cierran hoy?")];
  assert.equal(short(runGates(snap(old, reopened))), "pass");
  // Si escribe en este tramo, sigue siendo suya. Y asignada a una persona, también, haya escrito o no.
  assert.equal(short(runGates(snap([...old, msg("operator", 121, "Ya te digo"), c(122, "dale")], reopened))), "silent:7:HUMAN_WROTE");
  assert.equal(short(runGates(snap(old, { ...reopened, assignee: { kind: "human", id: "op-1" } }))), "silent:7:HUMAN_ASSIGNED");
  // Una receta o un adjunto de antes de la reapertura no hacen derivar lo de ahora; los de este tramo, sí.
  const before = [c(0, "Te paso la receta https://app.receto.com.ar/r/abc"), c(1, null, { attachment: "image" }), c(120, "¿A qué hora cierran hoy?")];
  assert.equal(short(runGates(snap(before, reopened))), "pass");
  assert.equal(short(runGates(snap([...before, c(121, null, { attachment: "image" })], reopened))), "derive:13:ATTACHMENT");
  // Sin saber dónde empieza el tramo, como antes: cuenta toda la conversación.
  assert.equal(short(runGates(snap(old, { segmentStartAt: null, now: at(130) }))), "silent:7:HUMAN_WROTE");
});

test("una consulta común en una conversación abierta pasa todas las compuertas", () => {
  assert.deepEqual(runGates(snap(QUESTION)), { action: "pass" });
});

test("1 · interruptor general apagado, o modo apagado: callar", () => {
  assert.equal(short(runGates(snap(QUESTION, { masterSwitch: false }))), "silent:1:MASTER_SWITCH_OFF");
  assert.equal(short(runGates(snap(QUESTION, { config: { ...CONFIG, mode: "off" } }))), "silent:1:MODE_OFF");
});

test("2 · fuera de la cuenta, el inbox o el canal autorizados: callar", () => {
  for (const change of [{ accountId: "cuenta-2" }, { inboxId: "inbox-9" }, { channel: "telegram" }, { provider: "otro" }]) {
    assert.equal(short(runGates(snap(QUESTION, { ref: { ...SCOPE, conversationId: "conv-1", ...change } }))), "silent:2:OUT_OF_SCOPE");
  }
  assert.equal(short(runGates(snap(QUESTION, { config: { ...CONFIG, scopes: [] } }))), "silent:2:OUT_OF_SCOPE");
});

test("3 · etiqueta de pausa: callar", () => {
  assert.equal(short(runGates(snap(QUESTION, { labels: ["tkl_centro", "ia_pausa"] }))), "silent:3:PAUSED");
  assert.equal(short(runGates(snap(QUESTION, { labels: [" IA_Pausa "] }))), "silent:3:PAUSED");
  assert.equal(short(runGates(snap(QUESTION, { labels: ["ia_pausado"] }))), "pass");
  // La etiqueta es fija: ninguna configuración la puede desactivar.
  assert.equal("pauseLabel" in CONFIG, false);
});

test("4 · conversación resuelta: callar", () => {
  assert.equal(short(runGates(snap(QUESTION, { status: "resolved" }))), "silent:4:RESOLVED");
});

test("5 · remitente o asignado desconocido: callar y marcar para una persona", () => {
  const byAuthor = runGates(snap([c(0, "Hola"), msg("unknown", 1, "texto"), c(2, "¿Están?")]));
  assert.deepEqual(byAuthor, { action: "silent", gate: 5, reason: "UNKNOWN_PARTY", needsHuman: true });
  assert.deepEqual(runGates(snap(QUESTION, { assignee: { kind: "unknown" } })), { action: "silent", gate: 5, reason: "UNKNOWN_PARTY", needsHuman: true });
});

test("6 · un operador marcó un error del agente: callar", () => {
  assert.equal(short(runGates(snap(QUESTION, { pending: { unconfirmedAgentSend: false, errorFlagged: true } }))), "silent:6:ERROR_FLAGGED");
});

test("7 · una persona asignada: callar. Un bot o el agente asignados no frenan", () => {
  assert.equal(short(runGates(snap(QUESTION, { assignee: { kind: "human", id: "op-1" } }))), "silent:7:HUMAN_ASSIGNED");
  assert.equal(short(runGates(snap(QUESTION, { assignee: { kind: "bot", id: "bot-1" } }))), "pass");
  assert.equal(short(runGates(snap(QUESTION, { assignee: { kind: "agent" } }))), "pass");
});

test("7 · un operador escribió en público después del último mensaje del agente: callar", () => {
  assert.equal(short(runGates(snap([c(0, "Hola"), msg("operator", 1, "Buenas"), c(2, "¿A qué hora cierran?")]))), "silent:7:HUMAN_WROTE");
  assert.equal(short(runGates(snap([c(0, "Hola"), msg("agent", 1, "Buenas"), msg("operator", 2, "Sigo yo"), c(3, "¿A qué hora cierran?")]))), "silent:7:HUMAN_WROTE");
  // El agente escribió después del operador: ese mensaje del operador ya no frena.
  assert.equal(short(runGates(snap([c(0, "Hola"), msg("operator", 1, "Buenas"), msg("agent", 2, "Te ayudo"), c(3, "¿A qué hora cierran?")]))), "pass");
});

test("7 · una nota interna del agente no levanta el freno de un operador que escribió", () => {
  const messages = [c(0, "Hola"), msg("operator", 1, "Buenas"), msg("agent", 2, "sugerencia para el operador", { isInternalNote: true }), c(3, "¿A qué hora cierran?")];
  assert.equal(short(runGates(snap(messages))), "silent:7:HUMAN_WROTE");
});

test("7 · una nota interna de un operador no cuenta", () => {
  assert.equal(short(runGates(snap([c(0, "Hola"), msg("operator", 1, "nota para el equipo", { isInternalNote: true }), c(2, "¿A qué hora cierran?")]))), "pass");
});

test("8 · link de pago en la conversación: callar", () => {
  assert.equal(short(runGates(snap([c(0, "Quiero comprar"), msg("agent", 1, "Dale"), msg("bot", 2, "Pagá acá: https://mpago.la/abc123"), c(3, "¿A qué hora cierran?")]))), "silent:8:PAYMENT_LINK");
  assert.equal(short(runGates(snap([c(0, "Me pasaron esto www.mercadopago.com.ar/checkout y no sé qué hacer")]))), "silent:8:PAYMENT_LINK");
  assert.equal(short(runGates(snap([c(0, "¿Aceptan mercado pago?")]))), "pass");
});

test("8 · un envío del agente sin confirmar: callar", () => {
  assert.equal(short(runGates(snap(QUESTION, { pending: { unconfirmedAgentSend: true, errorFlagged: false } }))), "silent:8:UNCONFIRMED_SEND");
});

test("9 · reclamo en cualquier mensaje del cliente: derivar, con los motivos como códigos", () => {
  const o = runGates(snap([c(0, "Me cobraron de más"), msg("agent", 1, "Te paso con una persona"), c(2, "¿A qué hora cierran?")]));
  assert.deepEqual(o, { action: "derive", gate: 9, reason: "CLAIM", claim: { board: ["PRECIO"], legacy: ["PRECIO_SUELTO"] } });
  // La regla vieja de palabras sueltas también deriva.
  const loose = runGates(snap([c(0, "¿Cuánto tarda el envío?")]));
  assert.deepEqual(loose, { action: "derive", gate: 9, reason: "CLAIM", claim: { board: [], legacy: ["DEMORA_SUELTA"] } });
});

test("9 · el reclamo de dos mensajes (envío a domicilio y \"no me llegó nada\") deriva", () => {
  const o = runGates(snap([c(0, "A mi domicilio"), msg("bot", 1, CLOSING), c(200, "no me llegó nada")], { now: at(201) }));
  assert.equal(short(o), "derive:9:CLAIM");
});

test("10 · cliente urgente o insistiendo: derivar", () => {
  assert.equal(short(runGates(snap([c(0, "Hola, es urgente")]))), "derive:10:URGENT");
  assert.equal(short(runGates(snap([c(0, "Hola"), msg("bot", 1, CLOSING), c(2, "Hola?"), c(20, "¿Me leen?")]))), "derive:10:INSISTING");
  // Un cierre nuevo del menú por otro pedido no es insistir: tiene su resumen. Sin ese cierre, sigue derivando.
  const again = [c(-40, "Pedir medicamentos"), c(-39, "un jarabe"), msg("bot", -38, CLOSING), c(0, "Volver al menú"), c(1, "Pedir medicamentos"), c(20, "una crema")];
  assert.equal(short(runGates(snap(again))), "derive:10:INSISTING");
  assert.equal(short(runGates(snap([...again, msg("bot", 21, CLOSING)]))), "order_summary:11:ORDER_FLOW_CLOSED");
  // La urgencia y el reclamo siguen frenando ese segundo pedido.
  assert.equal(short(runGates(snap([...again, c(20.5, "es urgente"), msg("bot", 21, CLOSING)]))), "derive:10:URGENT");
  assert.equal(short(runGates(snap([...again, c(20.5, "quiero hacer un reclamo, me cobraron de más"), msg("bot", 21, CLOSING)]))), "derive:9:CLAIM");
  // Un cierre por "Asesor" no es un pedido: insistir sigue derivando.
  assert.equal(short(runGates(snap([c(-40, "Hola"), msg("bot", -38, CLOSING), c(0, "Hola?"), c(1, "Asesor"), c(20, "¿me leen?"), msg("bot", 21, CLOSING)]))), "derive:10:INSISTING");
});

test("11 · el menú está activo: no se le responde al cliente", () => {
  assert.equal(short(runGates(snap(QUESTION, { status: "pending" }))), "silent:11:MENU_ACTIVE");
  assert.equal(short(runGates(snap([c(0, "Hola"), msg("bot", 1, "Elegí una opción")]))), "silent:11:MENU_ACTIVE");
  // El cliente escribió después del bot: el menú ya no tiene la palabra.
  assert.equal(short(runGates(snap([c(0, "Hola"), msg("bot", 1, "Elegí una opción"), c(2, "¿A qué hora cierran?")]))), "pass");
});

test("11 · el cierre del menú después del recorrido de pedido, en este tramo: resumen en nota interna", () => {
  const closing = msg("bot", 5, CLOSING);
  const byOption = runGates(snap([c(0, "Hola"), msg("bot", 1, "Elegí una opción"), c(2, "Pedir medicamentos"), msg("bot", 3, "¿Qué necesitás?"), c(4, "Un ibuprofeno"), closing]));
  assert.deepEqual(byOption, { action: "order_summary", gate: 11, reason: "ORDER_FLOW_CLOSED", closingMessageId: closing.id });
  const closing2 = msg("bot", 5, CLOSING);
  const byQuestion = runGates(snap([c(0, "Hola"), msg("bot", 1, "¿Tenés cobertura médica o lo abonás particular?"), c(2, "Particular"), closing2]));
  assert.equal(short(byQuestion), "order_summary:11:ORDER_FLOW_CLOSED");
});

test("11 · el mismo cierre en el camino \"Asesor\" no genera resumen", () => {
  assert.equal(short(runGates(snap([c(0, "Hola"), msg("bot", 1, "Elegí una opción"), c(2, "Asesor"), msg("bot", 3, CLOSING)]))), "silent:11:MENU_ACTIVE");
});

test("11 · pedido, cierre, reapertura, \"Asesor\", cierre: el pedido del tramo anterior no cuenta", () => {
  const messages = [c(0, "Pedir medicamentos"), msg("bot", 1, "¿Tenés cobertura médica o lo abonás particular?"), c(2, "Particular"), msg("bot", 3, CLOSING),
    c(300, "Hola de nuevo"), msg("bot", 301, "Elegí una opción"), c(302, "Asesor"), msg("bot", 303, CLOSING)];
  assert.equal(short(runGates(snap(messages, { segmentStartAt: at(299), now: at(304) }))), "silent:11:MENU_ACTIVE");
  // Sin reapertura (el tramo empieza antes del pedido) tampoco: el menú empezó de nuevo después
  // del primer cierre, y el pedido es de la vuelta anterior.
  assert.equal(short(runGates(snap(messages, { segmentStartAt: at(-1), now: at(304) }))), "silent:11:MENU_ACTIVE");
  // Con un pedido también en la segunda vuelta, el resumen es de ese cierre.
  const again = [...messages.slice(0, 6), c(302, "Pedir medicamentos"), msg("bot", 303, CLOSING)];
  assert.equal(short(runGates(snap(again, { segmentStartAt: at(-1), now: at(304) }))), "order_summary:11:ORDER_FLOW_CLOSED");
});

test("11 · el cliente vuelve al menú sin que haya un cierre en el medio: el pedido abandonado no cuenta", () => {
  for (const option of ["Volver al menú", "Asesor", "Tienda online", "Suc. y Horarios"]) {
    const messages = [c(0, "Pedir medicamentos"), msg("bot", 1, "¿Qué necesitás?"), c(2, option), msg("bot", 3, "Elegí una opción"), c(4, "Asesor"), msg("bot", 5, CLOSING)];
    assert.equal(short(runGates(snap(messages))), "silent:11:MENU_ACTIVE", option);
  }
  // Si después vuelve a entrar por el pedido, sí.
  const back = [c(0, "Pedir medicamentos"), c(2, "Volver al menú"), msg("bot", 3, "Elegí una opción"), c(4, "Pedir medicamentos"), c(5, "Un ibuprofeno"), msg("bot", 6, CLOSING)];
  assert.equal(short(runGates(snap(back))), "order_summary:11:ORDER_FLOW_CLOSED");
});

test("11 · un cierre repetido es del mismo pedido: hay resumen, atado al PRIMER cierre de los dos", () => {
  const first = msg("bot", 3, CLOSING), second = msg("bot", 4, CLOSING);
  const base = [c(0, "Pedir medicamentos"), c(1, "Un ibuprofeno")];
  const one = runGates(snap([...base, first]));
  const two = runGates(snap([...base, first, second]));
  assert.deepEqual(one, { action: "order_summary", gate: 11, reason: "ORDER_FLOW_CLOSED", closingMessageId: first.id });
  assert.deepEqual(two, one);
});

test("11 · una nota interna que empieza como el cierre no es un cierre", () => {
  const note = msg("bot", 2, CLOSING, { isInternalNote: true });
  const closing = msg("bot", 3, CLOSING);
  const o = runGates(snap([c(0, "Pedir medicamentos"), c(1, "Un ibuprofeno"), note, closing]));
  assert.deepEqual(o, { action: "order_summary", gate: 11, reason: "ORDER_FLOW_CLOSED", closingMessageId: closing.id });
  // Y tampoco es el menú hablando: con solo la nota, el menú no tiene la palabra.
  assert.equal(short(runGates(snap([c(0, "Pedir medicamentos"), c(1, "Un ibuprofeno"), note]))), "pass");
});

test("11 · una reapertura sin ningún mensaje de bienvenida antes del cierre nuevo", () => {
  const messages = [c(0, "Pedir medicamentos"), msg("bot", 1, CLOSING), c(300, "Hola"), msg("bot", 301, CLOSING)];
  assert.equal(short(runGates(snap(messages, { segmentStartAt: at(299), now: at(302) }))), "silent:11:MENU_ACTIVE");
});

test("11 · sin saber dónde empieza el tramo no hay resumen", () => {
  const messages = [c(0, "Pedir medicamentos"), msg("bot", 1, CLOSING)];
  assert.equal(short(runGates(snap(messages, { segmentStartAt: null }))), "silent:11:MENU_ACTIVE");
});

test("un pedido que termina su recorrido después de un reclamo se deriva, sin resumen", () => {
  const messages = [c(0, "Esto es una vergüenza"), msg("bot", 1, "Elegí una opción"), c(2, "Pedir medicamentos"), c(3, "Un ibuprofeno"), msg("bot", 4, CLOSING)];
  assert.equal(short(runGates(snap(messages))), "derive:9:CLAIM");
});

test("12 · ventana de 24 horas cerrada: derivar. A las 24 horas justas ya está cerrada", () => {
  assert.equal(short(runGates(snap(QUESTION, { now: at(24 * 60) }))), "derive:12:WINDOW_CLOSED");
  assert.equal(short(runGates(snap(QUESTION, { now: at(24 * 60 - 1) }))), "pass");
});

test("12 · sin ningún mensaje del cliente no hay a quién responder: callar", () => {
  assert.equal(short(runGates(snap([msg("agent", 0, "Hola")]))), "silent:12:NO_CUSTOMER_MESSAGE");
});

test("13 · receta: link de una plataforma o adjunto del cliente: derivar", () => {
  assert.equal(short(runGates(snap([c(0, "Te paso la receta https://app.receto.com.ar/r/abc")]))), "derive:13:PRESCRIPTION_LINK");
  assert.equal(short(runGates(snap([c(0, null, { attachment: "image" })]))), "derive:13:ATTACHMENT");
  // El dominio nombrado sin "https://" también deriva: es el lado conservador.
  assert.equal(short(runGates(snap([c(0, "Entrá a www.pami.org.ar/receta-electronica")]))), "derive:13:PRESCRIPTION_LINK");
  assert.equal(short(runGates(snap([c(0, "Mirá https://sitio-inventado.example/receto.com.ar")]))), "derive:13:PRESCRIPTION_LINK");
  assert.equal(short(runGates(snap([c(0, "Mirá https://sitio-inventado.example/otra-cosa")]))), "pass");
  // Un adjunto del operador no es una receta del cliente.
  assert.equal(short(runGates(snap([c(0, "Hola"), msg("agent", 1, "Hola", { attachment: "image" }), c(2, "¿A qué hora cierran?")]))), "pass");
});

test("13 · los dominios de receta salen de la configuración", () => {
  const config = { ...CONFIG, prescriptionDomains: ["recetas-inventadas\\.example"] };
  assert.equal(short(runGates(snap([c(0, "https://www.recetas-inventadas.example/r/1")], { config }))), "derive:13:PRESCRIPTION_LINK");
  assert.equal(short(runGates(snap([c(0, "https://app.receto.com.ar/r/abc")], { config }))), "pass");
  // Sin ningún dominio cargado no se arma una expresión que tome cualquier link.
  assert.equal(short(runGates(snap([c(0, "https://sitio-inventado.example/")], { config: { ...CONFIG, prescriptionDomains: [] } }))), "pass");
});

test("11 · con el menú activo, un pago es para una persona (17/12)", () => {
  const menu = (text: string, extra = {}) => short(runGates(snap([c(0, text), msg("bot", 1, "Elegí una opción")], extra)));
  for (const text of ["ya pagué", "Hice el pago en la tienda online", "Me rechazó la tarjeta", "el pago me figura pendiente", "Tengo un problema con el pago", "Me cobraron y no tengo el pedido", "te paso el comprobante", "no me llegó el link de pago", "No se acreditó la transferencia", "no les figura mi transferencia"]) {
    assert.equal(menu(text), "derive:11:PAYMENT_IN_MENU", text);
  }
  for (const text of ["¿Qué medios de pago tienen?", "¿Puedo pagar con tarjeta?", "¿Aceptan transferencia?", "Todavía no pagué", "Pedir medicamentos", "Tienda online"]) assert.equal(menu(text), "silent:11:MENU_ACTIVE", text);
  // Lo de un tramo anterior, o lo que ya contestó el agente, no marca otra vez.
  assert.equal(menu("ya pagué", { segmentStartAt: at(0.5) }), "silent:11:MENU_ACTIVE");
  assert.equal(short(runGates(snap([c(0, "ya pagué"), msg("agent", 1, "¿Me pasás el comprobante?"), c(2, "Hola"), msg("bot", 3, "Elegí una opción")]))), "silent:11:MENU_ACTIVE");
  // Con el menú sin la palabra sigue el camino de siempre.
  assert.equal(short(runGates(snap([c(0, "ya pagué")]))), "pass");
});

// ── 14 ───────────────────────────────────────────────────────────────────────────────

const SHIPPING = { action: "derive", gate: 14, reason: "SHIPPING_QUERY", orderSummaryAllowed: true } as const;

test("14 · una consulta de envío que depende del recorrido deriva la respuesta", () => {
  for (const t of ["¿cuánto sale el envío?", "Cuanto cobran el delivery a mi zona", "el costo del envío cuál es", "¿el envío es gratis?", "¿hacen envíos?", "¿Llegan a Villa Inventada?", "¿cuál es la zona de reparto?", "¿mandan a domicilio?", "¿cuánto valen los envíos?"]) {
    assert.deepEqual(runGates(snap([c(0, t)])), { ...SHIPPING, reason: "SHIPPING_COST" }, t);
  }
  // Cuándo llega lo que ya pidió: "envío en curso" (17/12).
  for (const t of ["¿cuándo llega?", "a qué hora lo traen", "¿en cuánto llega?", "¿llega hoy?", "¿Cuándo llega mi pedido?"]) {
    assert.deepEqual(runGates(snap([c(0, t)])), { ...SHIPPING, reason: "SHIPPING_IN_PROGRESS" }, t);
  }
  for (const t of ["¿en cuánto entregan?", "envío a domicilio", "¿aplican vacunas a domicilio?"]) assert.deepEqual(runGates(snap([c(0, t)])), SHIPPING, t);
});

test("14 · lo que no es una consulta de envío pasa", () => {
  for (const t of ["¿a qué hora cierran?", "A mi domicilio", "¿cuánto sale el ibuprofeno?", "¿tienen stock?", "llego en 10 minutos"]) {
    assert.deepEqual(runGates(snap([c(0, t)])), { action: "pass" }, t);
  }
});

test("14 · 'quiero X a domicilio' frena la respuesta, pero no el resumen interno del pedido", () => {
  // Escrito suelto: se deriva la respuesta al cliente y el resultado dice que el resumen se puede armar.
  const loose = runGates(snap([c(0, "Quiero un ibuprofeno 600 a domicilio")]));
  assert.deepEqual(loose, SHIPPING);
  assert.equal(loose.action === "derive" && loose.gate === 14 && loose.orderSummaryAllowed, true);
  // Por el menú: el pedido que cerró su recorrido tiene su resumen, diga lo que diga sobre el envío.
  const closing = msg("bot", 3, CLOSING);
  const menu = runGates(snap([c(0, "Pedir medicamentos"), c(1, "Quiero un ibuprofeno 600 a domicilio, ¿cuánto sale el envío?"), closing]));
  assert.deepEqual(menu, { action: "order_summary", gate: 11, reason: "ORDER_FLOW_CLOSED", closingMessageId: closing.id });
});

test("14 · una consulta de envío sigue frenando en todo el tramo; en un tramo nuevo, no", () => {
  const answered = [c(0, "¿Llegan a mi zona?"), msg("agent", 1, "Lo reviso."), c(2, "¿Y el envío?")];
  assert.deepEqual(runGates(snap(answered)), { ...SHIPPING, reason: "SHIPPING_COST" });
  assert.deepEqual(runGates(snap(answered, { segmentStartAt: at(2) })), { action: "pass" });
});

test("14 · un reclamo de envío deriva por reclamo, antes", () => {
  assert.equal(short(runGates(snap([c(0, "¿cuándo llega? sigo esperando el pedido")]))), "derive:9:CLAIM");
});

test("el orden: la primera compuerta que da positivo corta", () => {
  assert.deepEqual(GATE_ORDER, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  // Todo a la vez: gana la 1. Sacando una por una, gana la siguiente.
  const messages = [c(0, "Me cobraron de más, es urgente", { attachment: "image" }), msg("unknown", 1, "x"), msg("operator", 2, "https://mpago.la/x"), msg("bot", 3, "menú")];
  const all: Partial<ConversationSnapshot> = {
    masterSwitch: false, ref: { ...SCOPE, inboxId: "otro", conversationId: "conv-1" }, labels: ["ia_pausa"], status: "resolved",
    pending: { unconfirmedAgentSend: true, errorFlagged: true }, assignee: { kind: "human", id: "op" }, now: at(3000),
  };
  assert.equal(runGates(snap(messages, all)).action === "pass" ? 0 : (runGates(snap(messages, all)) as { gate: number }).gate, 1);
  const steps: Array<[Partial<ConversationSnapshot>, number]> = [
    [{ masterSwitch: true }, 2], [{ ref: { ...SCOPE, conversationId: "conv-1" } }, 3], [{ labels: [] }, 4], [{ status: "open" }, 5],
  ];
  let current = { ...all };
  for (const [fix, expected] of steps) {
    current = { ...current, ...fix };
    const o = runGates(snap(messages, current));
    assert.equal(o.action === "pass" ? 0 : o.gate, expected);
  }
  const known = messages.filter((m) => m.author !== "unknown");
  assert.equal((runGates(snap(known, current)) as { gate: number }).gate, 6);
  current = { ...current, pending: { unconfirmedAgentSend: true, errorFlagged: false } };
  assert.equal((runGates(snap(known, current)) as { gate: number }).gate, 7);
  current = { ...current, assignee: { kind: "none" } };
  assert.equal(short(runGates(snap(known, current))), "silent:7:HUMAN_WROTE");
  const noOperator = [known[0], msg("bot", 2, "https://mpago.la/x"), msg("bot", 3, "menú")];
  assert.equal(short(runGates(snap(noOperator, current))), "silent:8:PAYMENT_LINK");
  const noLink = [known[0], msg("bot", 3, "menú")];
  assert.equal(short(runGates(snap(noLink, current))), "silent:8:UNCONFIRMED_SEND");
  current = { ...current, pending: { unconfirmedAgentSend: false, errorFlagged: false } };
  assert.equal(short(runGates(snap(noLink, current))), "derive:9:CLAIM");
  const urgentOnly = [c(0, "Es urgente", { attachment: "image" }), msg("bot", 3, "menú")];
  assert.equal(short(runGates(snap(urgentOnly, current))), "derive:10:URGENT");
  const calm = [c(0, "Hola", { attachment: "image" }), msg("bot", 3, "menú")];
  assert.equal(short(runGates(snap(calm, current))), "silent:11:MENU_ACTIVE");
  assert.equal(short(runGates(snap([calm[0]], current))), "derive:12:WINDOW_CLOSED");
  assert.equal(short(runGates(snap([calm[0]], { ...current, now: at(10) }))), "derive:13:ATTACHMENT");
});

test("una foto mal armada no se interpreta: callar y marcar para una persona", () => {
  const disordered = [c(5, "Hola"), c(0, "¿A qué hora cierran?")];
  assert.deepEqual(runGates(snap(disordered)), { action: "silent", gate: 0, reason: "INVALID_SNAPSHOT", needsHuman: true });
  assert.equal(short(runGates(snap(QUESTION, { triggerMessageId: "no-existe" }))), "silent:0:INVALID_SNAPSHOT");
  assert.equal(short(runGates(snap([c(0, "Hola"), { ...c(1, "x"), at: new Date(NaN) }]))), "silent:0:INVALID_SNAPSHOT");
  assert.equal(short(runGates(snap(QUESTION, { now: new Date(NaN) }))), "silent:0:INVALID_SNAPSHOT");
  const dup = c(0, "Hola");
  assert.equal(short(runGates(snap([dup, { ...dup }]))), "silent:0:INVALID_SNAPSHOT");
  // Las compuertas 1 a 4 no leen los mensajes: ganan, y no se marca nada para una persona.
  assert.equal(short(runGates(snap(disordered, { masterSwitch: false }))), "silent:1:MASTER_SWITCH_OFF");
  assert.deepEqual(runGates(snap(disordered, { ref: { ...SCOPE, inboxId: "otro", conversationId: "conv-1" } })), { action: "silent", gate: 2, reason: "OUT_OF_SCOPE", needsHuman: false });
  assert.equal(short(runGates(snap(disordered, { labels: ["ia_pausa"] }))), "silent:3:PAUSED");
  assert.equal(short(runGates(snap(disordered, { status: "resolved" }))), "silent:4:RESOLVED");
});

test("la salida no lleva texto del cliente, en ninguno de sus resultados", () => {
  const name = "Fulano Inventado";
  const seen = new Set<string>();
  const outcomes = [
    runGates(snap([c(0, `Hola, soy ${name}`)])),
    runGates(snap([c(0, `Me cobraron de más, soy ${name}`)])),
    runGates(snap([c(0, `Es urgente, soy ${name}`)])),
    runGates(snap([c(0, `Soy ${name}`)], { status: "pending" })),
    runGates(snap([c(0, `Soy ${name}`), c(1, "Pedir medicamentos"), msg("bot", 2, CLOSING)])),
    runGates(snap([c(0, `Soy ${name}`, { attachment: "image" })])),
    runGates(snap([c(0, `Soy ${name} https://app.receto.com.ar/r/abc`)])),
    runGates(snap([c(0, `Soy ${name}`), msg("unknown", 1, name)])),
    runGates(snap([c(0, `Soy ${name} https://mpago.la/x`)])),
  ];
  for (const o of outcomes) { seen.add(o.action); assert.equal(JSON.stringify(o).includes("Fulano"), false); }
  assert.deepEqual([...seen].sort(), ["derive", "order_summary", "pass", "silent"]);
});

test("el núcleo no importa nada del Call Center ni de la base", () => {
  const dir = path.join("src", "lib", "agent", "core");
  const sources = fs.readdirSync(dir).filter((f) => f.endsWith(".ts") && !/\.(test|smoke)\.ts$/.test(f));
  assert.ok(sources.length >= 4);
  for (const f of sources) {
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    const imports = [...text.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    for (const i of imports) assert.ok(/^\.\/|^\.\.\/channel\//.test(i), `${f} importa ${i}`);
  }
});

test("compuerta clínica, tercera pasada (23/12): la consulta partida en mensajes es una sola tanda del cliente; el aviso de espera no la corta, una respuesta sí, y dura hasta que contesta una persona", () => {
  const NOTICE = "En este momento no estamos atendiendo por este chat. Retomamos mañana a las 9. Dejanos tu consulta o tu pedido y te respondemos apenas volvamos.";
  const AGAIN = "Te respondemos mañana desde las 9.";
  const cases: Array<[string, SnapshotMessage[], boolean]> = [
    ["dos mensajes seguidos", [c(0, "¿Con qué frecuencia"), c(1, "lo tomo?")], true],
    ["tres mensajes seguidos", [c(0, "cada cuánto"), c(1, "tengo que"), c(2, "dárselo?")], true],
    ["el aviso de fuera de horario en el medio", [c(0, "¿Con qué frecuencia"), msg("agent", 1, NOTICE), c(2, "lo tomo?")], true],
    ["los dos avisos en el medio, y otra pregunta después", [c(0, "cada cuánto"), msg("agent", 1, NOTICE), c(2, "se lo doy al nene"), msg("agent", 3, AGAIN), c(4, "¿Trabajan con Obra Social Alfa?")], true],
    ["partida antes, y después el cierre del menú", [c(0, "¿Con qué frecuencia"), c(1, "lo tomo?"), msg("bot", 2, CLOSING), c(3, "¿Trabajan con Obra Social Alfa?")], true],
    // Una respuesta de verdad corta la tanda: lo que escribe después es otra cosa, aunque junto con lo anterior se parezca.
    ["una respuesta en el medio", [c(0, "¿Cuánto sale el jarabe?"), msg("agent", 1, "Los precios los ves en la tienda online."), c(2, "lo tomo, gracias")], false],
    ["una pregunta del agente en el medio", [c(0, "Hola, cómo"), msg("agent", 1, "¿En qué sucursal?"), c(2, "tomo nota, en Ámbar")], false],
    // Cuando contesta una persona, la consulta ya no está pendiente.
    ["contestó una persona", [c(0, "¿Con qué frecuencia"), c(1, "lo tomo?"), msg("operator", 2, "Eso lo indica tu médico."), c(3, "¿Trabajan con Obra Social Alfa?")], false],
    ["sin consulta clínica", [c(0, "¿Trabajan con"), c(1, "Obra Social Alfa?")], false],
  ];
  for (const [name, messages, expected] of cases) assert.equal(clinicalTurn(snap(messages)), expected, name);
});

console.log(`\ngates: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
