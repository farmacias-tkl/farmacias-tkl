/**
 * La ficha de pedido, actualizada mensaje por mensaje: cada mensaje se lee una vez.
 * Con el modelo guionado y el conocimiento de prueba. Sin red y sin base. Todo inventado.
 *
 *   npx tsx src/lib/agent/order-intake.test.ts
 */
import assert from "node:assert/strict";
import { DEFAULT_PRESCRIPTION_DOMAINS, MENU_CLOSING_PREFIX, MENU_ORDER_FLOW_FRAGMENT, MENU_ORDER_OPTION, HOME_DELIVERY_OPTION } from "./core/gate-patterns";
import type { ExtractInput } from "./core/model";
import { missingStep, type OrderForm } from "./core/order-form";
import { advanceOrderForm } from "./core/order-intake";
import { ASK_ADDRESS_TEXT, ASK_COVERAGE_TEXT, ASK_ITEMS_TEXT, ASK_MODE_TEXT, ASK_TODAY_TEXT, ORDER_TAKEN_TEXT, askPickupBranchText, clarificationText } from "./core/order-texts";
import { readSafeText } from "./core/pii-filter";
import type { AgentConfig, ConversationSnapshot, MessageAuthor, SnapshotMessage } from "./core/types";
import { BRANCH_A, BRANCH_B, sampleContent } from "./knowledge/fixture";
import { knowledgeSource } from "./knowledge/source";
import { scriptedModel } from "./model/scripted";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void>) {
  pending.push(fn().then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

// Martes 15/12/2026, 12:00 de Argentina.
const T0 = new Date("2026-12-15T15:00:00.000Z").getTime();
const at = (minute: number) => new Date(T0 + minute * 60_000);
const SCOPE = { provider: "prueba", accountId: "cuenta-1", inboxId: "inbox-1", channel: "whatsapp" };
const CONFIG: AgentConfig = { mode: "reply", enabledTopics: ["horarios", "obras_sociales", "pedidos_y_pagos"], scopes: [SCOPE], prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS };

/** Una conversación que se va armando: cada mensaje con su número de orden como identificador. */
function chat() {
  const messages: SnapshotMessage[] = [];
  const add = (author: MessageAuthor, minute: number, text: string | null, extra: Partial<SnapshotMessage> = {}) => {
    messages.push({ id: `m${messages.length + 1}`, author, isInternalNote: false, at: at(minute), text, attachment: null, ...extra });
    return api;
  };
  const api = {
    messages,
    c: (minute: number, text: string | null, extra: Partial<SnapshotMessage> = {}) => add("customer", minute, text, extra),
    a: (minute: number, text: string) => add("agent", minute, text),
    o: (minute: number, text: string) => add("operator", minute, text),
    b: (minute: number, text: string) => add("bot", minute, text),
    snap: (o: Partial<ConversationSnapshot> = {}): ConversationSnapshot => ({
      ref: { ...SCOPE, conversationId: "conv-1" }, status: "open", assignee: { kind: "none" }, labels: [],
      messages: [...messages], triggerMessageId: messages[messages.length - 1]?.id ?? "no-existe", now: at((messages[messages.length - 1]?.at.getTime() ?? T0) / 60_000 - T0 / 60_000 + 1),
      segmentStartAt: at(-600), pending: { unconfirmedAgentSend: false, errorFlagged: false }, masterSwitch: true, config: CONFIG, branchId: null, orderMode: null, ...o,
    }),
  };
  return api;
}

const content = sampleContent();
content.aclaracionesProductos = [
  { producto: ["Analgésico Inventado 400"], pregunta: "presentación", opciones: ["x10", "x20"], pregunta2: null, opciones2: [] },
];
const KNOWLEDGE = knowledgeSource(content, 7);
const NAMES = { [BRANCH_A]: "Inventada A", [BRANCH_B]: "Inventada B" };

/** El modelo guionado: de cada mensaje que recibe saca los productos de esta lista que estén escritos en él. */
const PRODUCTS = ["analgesico inventado 400", "jarabe inventado", "crema inventada"];
function extractor(products: readonly string[] = PRODUCTS) {
  return (input: ExtractInput) => ({
    items: input.messages.flatMap((m) => {
      const text = readSafeText(m.text);
      return products.filter((p) => text.includes(p)).map((p) => {
        const quantity = new RegExp(`(\\d+) ${p}`).exec(text);
        return { message: m.n, span: quantity ? quantity[0] : p, product: p, presentation: null, concentration: null, quantity: quantity ? quantity[1] : null, kind: "item" };
      });
    }),
  });
}
async function advance(prior: OrderForm | null, s: ConversationSnapshot, products?: readonly string[]) {
  const model = scriptedModel({ extract: extractor(products) });
  const result = await advanceOrderForm(prior, s, { model, knowledge: KNOWLEDGE, branchNames: NAMES });
  return { ...result, extracts: model.calls.filter((call) => call.task === "extract").length, received: model.calls.flatMap((call) => (call.input as ExtractInput).messages.map((m) => readSafeText(m.text))) };
}
const lines = (form: OrderForm) => form.items.map((i) => `${i.product}|${i.quantity.value ?? "-"}|${i.status}|${i.details.map((d) => `${d.ask}=${d.answer.value ?? d.answer.state}`).join(",")}`);

test("cada mensaje se lee una sola vez: la misma foto otra vez no llama al modelo, y una lectura distinta de un mensaje viejo no cambia la ficha", async () => {
  const t = chat().c(0, "Hola, quiero 1 analgesico inventado 400");
  const first = await advance(null, t.snap());
  assert.deepEqual([first.extracts, lines(first.form), first.form.started, first.consumed], [1, ["analgesico inventado 400|1|vigente|presentación=a_confirmar"], true, true]);
  assert.equal(first.form.cursor, "m1");
  const again = await advance(first.form, t.snap());
  assert.deepEqual([again.extracts, again.events, again.consumed], [0, [], true]);
  // Llega otro mensaje, y esta vez el modelo leería el primero de otra manera: no se le vuelve a mandar.
  t.a(1, ASK_MODE_TEXT).c(2, "lo paso a buscar");
  const next = await advance(first.form, t.snap(), ["analgesico inventado"]);
  assert.deepEqual([next.extracts, lines(next.form), next.form.mode.value], [0, ["analgesico inventado 400|1|vigente|presentación=a_confirmar"], "pickup"]);
  assert.deepEqual(next.events.map((e) => [e.field, e.after, e.important, e.messageId]), [["modalidad", "retiro en sucursal", false, "m3"]]);
});

test("la respuesta a cada pregunta del agente la lee el código: modalidad, sucursal, cobertura y dirección, con el mensaje del que salió", async () => {
  const t = chat().c(0, "quiero un jarabe inventado").a(1, ASK_MODE_TEXT).c(2, "Retiro");
  let r = await advance(null, t.snap());
  assert.deepEqual([r.form.mode.value, r.form.mode.source, r.form.mode.messageId, r.form.asked], ["pickup", "cliente", "m3", null]);
  t.a(3, askPickupBranchText(Object.values(NAMES))).c(4, "en la Inventada B, gracias");
  r = await advance(r.form, t.snap());
  assert.deepEqual([r.form.branch.value, r.form.branch.state, r.consumed], [BRANCH_B, "confirmado", true]);
  t.a(5, ASK_COVERAGE_TEXT).c(6, "Obra Social Alfa");
  r = await advance(r.form, t.snap());
  assert.deepEqual([r.form.coverage.value, r.form.insurerIds, r.extracts], ["obra_social", ["os-alfa"], 0]);
  // Cambia a envío: la sucursal ya no corre y hace falta la dirección.
  t.c(7, "mejor mandamelo a domicilio");
  r = await advance(r.form, t.snap());
  assert.deepEqual([r.form.mode.value, r.form.branch.state, r.form.billing.address], ["delivery", "no_aplica", false]);
  t.a(8, ASK_ADDRESS_TEXT).c(9, "Calle Falsa 742, piso 3");
  r = await advance(r.form, t.snap());
  assert.equal(r.form.billing.address, true);
  // La dirección no está en la ficha ni se le mandó al modelo.
  assert.equal(/Falsa|742/.test(JSON.stringify(r.form)), false);
  assert.equal(r.received.some((text) => /Falsa|742/.test(text)), false);
});

test("dice varias cosas juntas: se incorpora todo lo que no deja dudas, en un solo paso", async () => {
  const t = chat().c(0, "Quiero 2 jarabe inventado, lo retiro en Inventada B y es particular");
  const r = await advance(null, t.snap());
  assert.deepEqual([lines(r.form), r.form.mode.value, r.form.branch.value, r.form.coverage.value], [["jarabe inventado|2|vigente|"], "pickup", BRANCH_B, "particular"]);
});

test("aclaración de un producto: una opción la confirma; otra respuesta se anota tal cual, a confirmar por el operador", async () => {
  const ask = clarificationText("Analgésico Inventado 400", "presentación", ["x10", "x20"]);
  const t = chat().c(0, "quiero un analgesico inventado 400").a(1, ask).c(2, "el de 20");
  const r = await advance(null, t.snap());
  assert.deepEqual([lines(r.form), r.form.items[0].details[0].answer.state, r.extracts], [["analgesico inventado 400|-|vigente|presentación=x20"], "confirmado", 1]);
  const u = chat().c(0, "quiero un analgesico inventado 400").a(1, ask).c(2, "el más grande que tengan");
  const other = await advance(null, u.snap());
  assert.deepEqual([other.form.items[0].details[0].answer.value, other.form.items[0].details[0].answer.state], ["el más grande que tengan", "a_confirmar_operador"]);
  // Lo que ya se preguntó queda anotado: no se pregunta dos veces.
  assert.deepEqual(other.form.askedKinds, ["clarification:1:0"]);
});

test("el pedido que cerró el menú se lee una vez, con su resumen, y la ficha queda lista; con el menú en curso no se lee nada", async () => {
  const t = chat().c(0, MENU_ORDER_OPTION).b(0.1, `Contame, ¿tenés ${MENU_ORDER_FLOW_FRAGMENT} particular?`).c(1, "Particular").b(1.1, "¿Qué necesitás?").c(2, "1 analgesico inventado 400 y 1 jarabe inventado");
  const during = await advance(null, t.snap({ status: "pending" }));
  assert.deepEqual([during.extracts, during.form.items.length, during.form.status], [0, 0, "en_armado"]);
  t.b(2.1, "¿Cómo lo recibís?").c(3, HOME_DELIVERY_OPTION).b(3.1, `${MENU_CLOSING_PREFIX} Un asesor va a continuar con tu pedido.`);
  const closed = await advance(during.form, t.snap());
  assert.deepEqual([closed.extracts, closed.form.status, closed.form.mode.value, closed.form.mode.source, closed.form.coverage.value], [1, "lista", "delivery", "menu", "particular"]);
  assert.deepEqual(lines(closed.form), ["analgesico inventado 400|1|vigente|presentación=a_confirmar", "jarabe inventado|1|vigente|"]);
  assert.equal(closed.seededSummary?.ok, true);
  assert.equal(closed.form.readyAt, at(3.1).getTime());
  // Nada de lo que cargó el menú es un "cambio" para avisar.
  assert.equal(closed.notice, null);
  const again = await advance(closed.form, t.snap());
  assert.deepEqual([again.extracts, again.seededSummary], [0, null]);
});

test("después de pasado el pedido, lo que el cliente agrega es un cambio importante, con su aviso; el aviso sale una vez", async () => {
  const t = chat().c(0, "quiero un jarabe inventado").a(1, ASK_MODE_TEXT).c(2, "retiro").a(3, ORDER_TAKEN_TEXT);
  const ready = await advance(null, t.snap());
  assert.equal(ready.form.status, "lista");
  t.c(9, "agregame una crema inventada");
  const changed = await advance(ready.form, t.snap());
  assert.deepEqual([changed.form.status, changed.notice], ["modificada", "Cambios en el pedido:\n- ítem agregado: crema inventada"]);
  assert.deepEqual(changed.events.filter((e) => e.important).map((e) => [e.by, e.messageId]), [["cliente", "m5"]]);
  const after = await advance(changed.form, t.snap());
  assert.deepEqual([after.form.status, after.notice, after.extracts], ["lista", null, 0]);
});

test("con un operador presente la ficha se sigue actualizando: queda tomada, se anotan sus compromisos y se avisa el vencido", async () => {
  const t = chat().c(0, "quiero un jarabe inventado").a(1, ASK_MODE_TEXT).c(2, "retiro").a(3, ORDER_TAKEN_TEXT).o(5, "Hola, ahora te averiguo si hay stock");
  let r = await advance(null, t.snap({ assignee: { kind: "human", id: "op-1" } }));
  assert.deepEqual([r.form.status, r.form.commitments.map((c) => [c.kind, c.status]), r.notice], ["tomada", [["averiguar", "pendiente"]], null]);
  // El cliente cambia la modalidad con el operador presente: se anota y se avisa.
  t.c(8, "al final mandamelo a domicilio");
  r = await advance(r.form, t.snap({ assignee: { kind: "human", id: "op-1" } }));
  assert.deepEqual([r.form.mode.value, r.notice], ["delivery", "Cambios en el pedido:\n- modalidad: retiro en sucursal → envío a domicilio"]);
  // Pasan los 15 minutos sin respuesta del operador.
  r = await advance(r.form, t.snap({ assignee: { kind: "human", id: "op-1" }, now: at(21) }));
  assert.deepEqual([r.form.commitments[0].status, r.notice], ["pendiente_de_revision", "Cambios en el pedido:\n- compromiso del operador (averiguar): pendiente → pendiente de revisión"]);
  t.o(25, "Sí, hay stock");
  r = await advance(r.form, t.snap({ assignee: { kind: "human", id: "op-1" }, now: at(26) }));
  assert.deepEqual([r.form.commitments[0].status, r.notice, r.form.status], ["cumplido", null, "tomada"]);
});

test("cancela: la ficha queda cancelada, con aviso, y los compromisos pendientes se cancelan; quitar un producto entre varios no cancela el pedido", async () => {
  const t = chat().c(0, "quiero un jarabe inventado y una crema inventada").a(1, ASK_MODE_TEXT).c(2, "retiro").a(3, ORDER_TAKEN_TEXT).o(4, "en un rato te confirmo").c(6, "cancelá la crema inventada");
  let r = await advance(null, t.snap());
  assert.deepEqual([lines(r.form), r.form.status, r.notice], [["jarabe inventado|-|vigente|", "crema inventada|-|quitado|"], "modificada", "Cambios en el pedido:\n- ítem quitado: crema inventada"]);
  t.c(7, "mejor cancelo el pedido, ya no lo necesito");
  r = await advance(r.form, t.snap());
  assert.deepEqual([r.form.status, r.form.commitments.map((c) => c.status), r.notice], ["cancelada", ["cancelado"], "Cambios en el pedido:\n- pedido: cancelado por el cliente"]);
});

test("un segundo pedido por el menú es otra ficha: lo del primero no se vuelve a leer ni se mezcla", async () => {
  const round = (t: ReturnType<typeof chat>, minute: number, order: string) => t.c(minute, MENU_ORDER_OPTION).b(minute + 0.1, "¿Qué necesitás?").c(minute + 1, order).b(minute + 1.1, `${MENU_CLOSING_PREFIX} Un asesor va a continuar con tu pedido.`);
  const t = round(chat(), 0, "un jarabe inventado");
  const first = await advance(null, t.snap());
  assert.deepEqual(lines(first.form), ["jarabe inventado|-|vigente|"]);
  round(t.c(30, "Volver al menú"), 31, "una crema inventada");
  // Con la ficha anterior: el cierre nuevo la reemplaza.
  const second = await advance(first.form, t.snap());
  assert.deepEqual([lines(second.form), second.form.status, second.received], [["crema inventada|-|vigente|"], "lista", ["Pedir medicamentos", "una crema inventada"]]);
  // Sin ficha anterior (se lee la conversación entera): lo del primer pedido tampoco va al modelo.
  const fresh = await advance(null, t.snap());
  assert.deepEqual([lines(fresh.form), fresh.extracts, fresh.received.some((text) => text.includes("jarabe"))], [["crema inventada|-|vigente|"], 1, false]);
});

test("pide algo y la lectura no encuentra ningún producto: se le pregunta qué necesita una vez; si tampoco, queda para el operador", async () => {
  const t = chat().c(0, "Necesito un medicamento");
  const first = await advance(null, t.snap());
  assert.deepEqual([first.form.items.length, first.form.itemsUnread, first.form.started, first.consumed, first.replaced?.DNI], [0, false, true, true, 0]);
  assert.equal(missingStep(first.form, { closed: false, paymentMethods: 0, branches: 2 }).kind, "items");
  t.a(1, ASK_ITEMS_TEXT).c(2, "el de siempre");
  const second = await advance(first.form, t.snap());
  assert.deepEqual([second.form.items.length, second.form.itemsUnread], [0, true]);
  assert.notEqual(missingStep(second.form, { closed: false, paymentMethods: 0, branches: 2 }).kind, "items");
});

test("cambia de sucursal después de pasado el pedido: el aviso nombra las dos sucursales", async () => {
  const t = chat().c(0, "quiero un jarabe inventado, lo retiro en la Inventada B").a(1, ASK_COVERAGE_TEXT).c(2, "particular").a(3, ORDER_TAKEN_TEXT);
  const taken = await advance(null, t.snap());
  t.c(5, "mejor lo retiro en la Inventada A");
  const changed = await advance(taken.form, t.snap());
  assert.equal(changed.notice, "Cambios en el pedido:\n- sucursal: TKL Inventada B → TKL Inventada A");
});

test("al leer la conversación entera, lo que se pidió antes de un reclamo se lee igual que si se hubiera leído en su momento", async () => {
  const t = chat().c(0, "quiero un jarabe inventado").a(1, ASK_MODE_TEXT).c(2, "quiero hacer un reclamo, me cobraron de más");
  const whole = await advance(null, t.snap());
  assert.deepEqual([lines(whole.form), whole.extracts], [["jarabe inventado|-|vigente|"], 1]);
});

test("vuelve en otro tramo: la ficha empieza de nuevo, y la compra anterior no se da por válida", async () => {
  const t = chat().c(0, "quiero un jarabe inventado").a(1, ASK_MODE_TEXT).c(2, "retiro").a(3, ORDER_TAKEN_TEXT);
  const before = await advance(null, t.snap());
  t.c(1500, "hola, buen día");
  const after = await advance(before.form, t.snap({ segmentStartAt: at(1490) }));
  assert.deepEqual([after.form.status, after.form.items, after.form.mode.value, after.form.started, after.extracts], ["en_armado", [], null, false, 0]);
});

test("una receta: el link de una plataforma o un adjunto que el cliente llama receta. Ni el link ni el archivo van a la ficha ni al modelo", async () => {
  const link = chat().c(0, "Hola, les mando la receta https://app.receto.com.ar/r/abc123inventado");
  const r = await advance(null, link.snap());
  assert.deepEqual([r.form.prescription, r.extracts, r.consumed], [{ received: true, providers: ["receto.com.ar"], attachments: 0 }, 0, true]);
  assert.equal(JSON.stringify(r.form).includes("abc123"), false);
  const photo = chat().c(0, "te paso la receta", { attachment: "image" });
  assert.deepEqual((await advance(null, photo.snap())).form.prescription, { received: true, providers: [], attachments: 1 });
  // Un adjunto sin nada que diga qué es no se toma por receta.
  const bare = chat().c(0, null, { attachment: "image" });
  const unknown = await advance(null, bare.snap());
  assert.deepEqual([unknown.form.prescription.received, unknown.consumed], [false, false]);
});

test("con un reclamo o una urgencia no se llama al modelo; apagado, la ficha no se toca", async () => {
  const t = chat().c(0, "quiero un jarabe inventado, es urgente");
  const urgent = await advance(null, t.snap());
  assert.deepEqual([urgent.extracts, urgent.form.started, urgent.form.itemsUnread], [0, true, true]);
  const off = await advance(null, t.snap({ masterSwitch: false }));
  assert.deepEqual([off.extracts, off.form.cursor, off.form.started], [0, null, false]);
});

test("'para hoy' se lee de la respuesta a su pregunta; lo que no se entiende queda sin contestar", async () => {
  const t = chat().c(0, "quiero un jarabe inventado").a(1, ASK_TODAY_TEXT).c(2, "sí, por favor");
  assert.deepEqual([(await advance(null, t.snap())).form.forToday.value], [true]);
  const u = chat().c(0, "quiero un jarabe inventado").a(1, ASK_TODAY_TEXT).c(2, "no, mañana está bien");
  assert.deepEqual([(await advance(null, u.snap())).form.forToday.value], [false]);
  const v = chat().c(0, "quiero un jarabe inventado").a(1, ASK_TODAY_TEXT).c(2, "depende");
  const unclear = await advance(null, v.snap());
  assert.deepEqual([unclear.form.forToday.value, unclear.form.forToday.state, unclear.form.askedKinds], [null, "no_se_pregunto", ["today"]]);
});

Promise.all(pending).then(() => {
  console.log(`\norder-intake: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
