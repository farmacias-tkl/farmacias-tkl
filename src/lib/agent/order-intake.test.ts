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
  t.a(3, askPickupBranchText(Object.entries(NAMES).map(([id, name]) => ({ id, name, locality: null })))).c(4, "en la Inventada B, gracias");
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

test("17/12 · la obra social registrada que mostró el menú en un pedido no pasa al siguiente", async () => {
  const closing = `${MENU_CLOSING_PREFIX} Un asesor va a continuar con tu pedido.`;
  const t = chat().c(0, MENU_ORDER_OPTION).b(0.1, "¿Qué necesitás?").c(1, "un jarabe inventado").b(1.1, "Tus datos son:\n*Obra social:* Zafiro Salud").c(1.2, "Son correctos").b(1.3, closing);
  const first = await advance(null, t.snap());
  assert.deepEqual(first.form.registeredInsurer, { text: "Zafiro Salud" });
  // El segundo cierre no se puede leer (hay un reclamo): la ficha nueva no hereda nada.
  t.c(30, "Volver al menú").c(31, MENU_ORDER_OPTION).b(31.1, "¿Qué necesitás?").c(32, "Quiero hacer un reclamo").b(32.1, closing);
  const second = await advance(first.form, t.snap());
  assert.deepEqual([second.form.seeded.length, second.form.itemsUnread, second.form.registeredInsurer ?? null, second.form.writtenInsurer ?? null], [2, true, null, null]);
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

// ── Revisión de la rama 3 (13/12) ──────────────────────────────────────────────────────

const TAKEN = () => chat().c(0, "quiero un jarabe inventado y una crema inventada, lo retiro en la Inventada B").a(1, ASK_COVERAGE_TEXT).c(2, "particular").a(3, ORDER_TAKEN_TEXT);

test("una dirección escrita junto al producto no va al modelo: el producto lo lee el operador", async () => {
  const r = await advance(null, chat().c(0, "quiero un jarabe inventado, mandámelo a Los Inventados 742").snap());
  assert.deepEqual([r.extracts, r.form.itemsUnread, r.form.started, r.form.mode.value], [0, true, true, "delivery"]);
  const file = await advance(null, chat().c(0, "quiero un jarabe inventado, va la receta_lunoria.pdf").snap());
  assert.deepEqual([file.extracts, file.form.itemsUnread], [0, true]);
});

test("una respuesta libre con forma de dato (un token, un número largo) no se anota: queda que hay que leer la conversación", async () => {
  const ask = clarificationText("Analgésico Inventado 400", "presentación", ["x10", "x20"]);
  for (const answer of ["mi token es AB7C", "el del código 99887766", "la clave que me dieron es zeta9"]) {
    const r = await advance(null, chat().c(0, "quiero un analgesico inventado 400").a(1, ask).c(2, answer).snap());
    const detail = r.form.items[0].details[0].answer;
    assert.deepEqual([detail.state, detail.value], ["a_confirmar_operador", "leer la conversación"], answer);
    assert.equal(/AB7C|99887766|zeta9/.test(JSON.stringify(r.form) + (r.notice ?? "")), false, answer);
  }
});

test("las opciones de una aclaración pendiente son las de la planilla de ahora: lo que trae la ficha no vale si no coincide", async () => {
  const t = chat().c(0, "quiero un analgesico inventado 400");
  const first = await advance(null, t.snap());
  const tampered = JSON.parse(JSON.stringify(first.form)) as OrderForm;
  tampered.items[0].details[0].options = ["x10", "x999"];
  tampered.items[0].label = "Otro Producto Inventado";
  tampered.items.push({ ...JSON.parse(JSON.stringify(tampered.items[0])), id: 2, product: "jarabe inventado", label: "Jarabe Falso" });
  tampered.nextId = 3;
  t.a(1, ASK_MODE_TEXT).c(2, "lo retiro");
  const next = await advance(tampered, t.snap());
  assert.deepEqual([next.form.items[0].label, next.form.items[0].details[0].options], ["Analgésico Inventado 400", ["x10", "x20"]]);
  // Un producto que no está en la hoja no lleva aclaración, diga lo que diga la ficha.
  assert.deepEqual([next.form.items[1].label, next.form.items[1].details], [null, []]);
});

test("sin tramo conocido, la ficha de otra conversación no se usa", async () => {
  const other = await advance(null, chat().c(0, "quiero un jarabe inventado").snap());
  const foreign = { ...other.form, conversationKey: "otra-conversacion" };
  const r = await advance(foreign, chat().c(0, "hola").snap({ segmentStartAt: null }));
  assert.deepEqual([r.form.items, r.form.started, r.form.conversationKey === "otra-conversacion"], [[], false, false]);
});

test("varios mensajes seguidos se aplican en orden: leerlos juntos da lo mismo que de a uno", async () => {
  const cancelled = await advance(null, chat().c(0, "Quiero un jarabe inventado").c(1, "Cancelá el pedido").snap());
  assert.deepEqual([cancelled.form.status, lines(cancelled.form)], ["cancelada", ["jarabe inventado|-|vigente|"]]);
  const changed = await advance(null, chat().c(0, "Quiero un jarabe inventado").a(1, ASK_MODE_TEXT).c(2, "lo retiro").c(3, "mejor a domicilio").snap());
  assert.equal(changed.form.mode.value, "delivery");
});

test("una baja nombra el producto por una parte: se quita ese solo; si no se sabe cuál, no se quita ninguno", async () => {
  const t = TAKEN();
  const taken = await advance(null, t.snap());
  t.c(5, "cancelá la crema");
  const one = await advance(taken.form, t.snap());
  assert.deepEqual([one.form.status, lines(one.form)], ["modificada", ["jarabe inventado|-|vigente|", "crema inventada|-|quitado|"]]);
  // "el inventado" puede ser cualquiera de los dos: queda para el operador.
  const u = chat().c(0, "quiero un jarabe inventado y un analgesico inventado 400, lo retiro en la Inventada B").a(1, ASK_COVERAGE_TEXT).c(2, "particular").a(3, ORDER_TAKEN_TEXT);
  const before = await advance(null, u.snap());
  u.c(5, "sacame el inventado");
  const doubt = await advance(before.form, u.snap());
  assert.deepEqual([doubt.form.status === "cancelada", lines(doubt.form).filter((l) => l.includes("quitado")).length, doubt.form.itemsUnread], [false, 0, true]);
  // Sin nombrar ninguno, o nombrando el pedido: es el pedido entero.
  const w = TAKEN();
  const whole = await advance(null, w.snap());
  w.c(5, "cancelá el pedido, la crema ya la conseguí");
  assert.equal((await advance(whole.form, w.snap())).form.status, "cancelada");
});

test("una baja que el modelo no pudo atar a un producto no quita el único ítem", async () => {
  const t = chat().c(0, "quiero un jarabe inventado").a(1, ASK_MODE_TEXT).c(2, "retiro").a(3, ORDER_TAKEN_TEXT).c(5, "ese último mejor no");
  const model = scriptedModel({ extract: (input: ExtractInput) => ({ items: input.messages.flatMap((m) => {
    const text = readSafeText(m.text);
    if (text.includes("jarabe inventado")) return [{ message: m.n, span: "jarabe inventado", product: "jarabe inventado", presentation: null, concentration: null, quantity: null, kind: "item" }];
    // Una baja con un producto que no está escrito en el mensaje: el código la rechaza.
    return text.includes("mejor no") ? [{ message: m.n, span: "ese último mejor no", product: "pomada", presentation: null, concentration: null, quantity: null, kind: "cancellation" }] : [];
  }) }) });
  const r = await advanceOrderForm(null, t.snap(), { model, knowledge: KNOWLEDGE, branchNames: NAMES });
  assert.deepEqual([lines(r.form), r.form.itemsUnread], [["jarabe inventado|-|vigente|"], true]);
});

test("un pedido por el menú después de uno por chat es otra ficha: nada queda dos veces", async () => {
  const t = chat().c(0, "quiero un jarabe inventado").a(1, ASK_MODE_TEXT);
  const first = await advance(null, t.snap());
  t.c(2, MENU_ORDER_OPTION).b(2.1, "¿Qué necesitás?").c(3, "una crema inventada").b(3.1, `${MENU_CLOSING_PREFIX} Un asesor va a continuar con tu pedido.`);
  const second = await advance(first.form, t.snap());
  const products = second.form.items.map((i) => i.product);
  assert.deepEqual([new Set(products).size, products.length, products.includes("crema inventada"), second.form.status], [products.length, products.length, true, "lista"]);
});

test("un comprobante mandado en el menú no queda como receta", async () => {
  const t = chat().c(0, MENU_ORDER_OPTION).b(0.1, "¿Qué necesitás?").c(1, "una crema inventada").c(2, "Te mando el comprobante de pago", { attachment: "image" }).b(3, `${MENU_CLOSING_PREFIX} Un asesor va a continuar con tu pedido.`);
  const r = await advance(null, t.snap());
  assert.deepEqual([r.form.prescription.received, r.form.paymentReceipt], [false, true]);
  const u = chat().c(0, MENU_ORDER_OPTION).b(0.1, "¿Qué necesitás?").c(1, "Va la receta", { attachment: "image" }).b(3, `${MENU_CLOSING_PREFIX} Un asesor va a continuar con tu pedido.`);
  assert.deepEqual((await advance(null, u.snap())).form.prescription, { received: true, providers: [], attachments: 1 });
});

test("contesta la logística y agrega un producto en el mismo mensaje: se leen las dos cosas", async () => {
  const t = chat().c(0, "quiero un jarabe inventado").a(1, ASK_MODE_TEXT).c(2, "lo retiro y agregame una crema inventada");
  const r = await advance(null, t.snap());
  assert.deepEqual([lines(r.form), r.form.mode.value], [["jarabe inventado|-|vigente|", "crema inventada|-|vigente|"], "pickup"]);
});

test("le está contestando al menú (el bot preguntó y todavía no cerró): no se lee, aunque la conversación figure abierta", async () => {
  const t = chat().c(0, MENU_ORDER_OPTION).b(0.1, "¿Qué necesitás?").c(1, "quiero un jarabe inventado");
  const r = await advance(null, t.snap());
  assert.deepEqual([r.extracts, r.form.started, r.form.items], [0, false, []]);
});

test("el menú manda el cierre dos veces: el pedido se lee una sola", async () => {
  const closing = `${MENU_CLOSING_PREFIX} Un asesor va a continuar con tu pedido.`;
  const t = chat().c(0, MENU_ORDER_OPTION).b(0.1, "¿Qué necesitás?").c(1, "una crema inventada").b(2, closing);
  const first = await advance(null, t.snap());
  t.b(3, closing);
  const again = await advance(first.form, t.snap());
  assert.deepEqual([again.extracts, lines(again.form)], [0, ["crema inventada|-|vigente|"]]);
  assert.deepEqual([(await advance(null, t.snap())).extracts], [1]);
});

test("cambia de obra social después de pasado el pedido: queda la nueva y sale el aviso", async () => {
  const t = chat().c(0, "quiero un jarabe inventado, lo retiro en la Inventada B").a(1, ASK_COVERAGE_TEXT).c(2, "tengo Obra Social Alfa").a(3, ORDER_TAKEN_TEXT);
  const taken = await advance(null, t.snap());
  assert.deepEqual(taken.form.insurerIds, ["os-alfa"]);
  t.c(5, "me corrijo, tengo Obra Social Beta");
  const changed = await advance(taken.form, t.snap());
  assert.deepEqual([changed.form.insurerIds, changed.notice], [["os-beta"], "Cambios en el pedido:\n- obra social: Obra Social Alfa → Obra Social Beta"]);
  t.c(6, "al final es particular");
  const priv = await advance(changed.form, t.snap());
  assert.deepEqual([priv.form.coverage.value, priv.form.insurerIds, priv.form.unlistedInsurer], ["particular", [], false]);
});

test("la dirección y el DNI: 'todavía no la sé' no es una dirección, y un DNI pedido por el operador queda como recibido", async () => {
  const t = chat().c(0, "quiero un jarabe inventado, mandámelo a casa").a(1, ASK_ADDRESS_TEXT).c(2, "todavía no la sé");
  const r = await advance(null, t.snap());
  assert.deepEqual([r.form.billing.address, r.form.asked?.kind], [false, "address"]);
  const u = chat().c(0, "quiero un jarabe inventado").o(1, "¿Me pasás tu DNI?").c(2, "30111222").o(3, "¿Y el número de afiliado?").c(4, "es el 445566778899");
  const billing = await advance(null, u.snap());
  assert.deepEqual([billing.form.billing.dni, billing.form.billing.affiliate, /30111222|445566778899/.test(JSON.stringify(billing.form))], [true, true, false]);
});

test("una modalidad negada no se da por elegida", async () => {
  const r = await advance(null, chat().c(0, "quiero un jarabe inventado").a(1, ASK_MODE_TEXT).c(2, "no lo retiro").snap());
  assert.equal(r.form.mode.value, null);
  const s = await advance(null, chat().c(0, "quiero un jarabe inventado").a(1, ASK_MODE_TEXT).c(2, "no me lo manden, lo retiro").snap());
  assert.equal(s.form.mode.value, "pickup");
});

test("dos ítems con la misma aclaración: cada respuesta va a su ítem", async () => {
  const ask = clarificationText("Analgésico Inventado 400", "presentación", ["x10", "x20"]);
  const t = chat().c(0, "quiero un analgesico inventado 400").c(1, "y para mi mamá otro analgesico inventado 400").a(2, ask).c(3, "el de 10").a(4, ask).c(5, "el de 20");
  const r = await advance(null, t.snap());
  assert.deepEqual(r.form.items.map((i) => i.details[0].answer.value), ["x10", "x20"]);
});

test("un mensaje de cortesía del operador no da por cumplido lo que prometió", async () => {
  const t = chat().c(0, "quiero un jarabe inventado").a(1, ASK_MODE_TEXT).c(2, "retiro").a(3, ORDER_TAKEN_TEXT).o(5, "ahora te averiguo si hay stock").o(6, "gracias por esperar");
  const waiting = await advance(null, t.snap());
  assert.deepEqual(waiting.form.commitments.map((c) => c.status), ["pendiente"]);
  t.o(7, "Sí, tenemos. Te lo preparo.");
  assert.deepEqual((await advance(waiting.form, t.snap())).form.commitments.map((c) => c.status), ["cumplido"]);
});

test("cancelar mientras se arma el pedido no es un cambio 'después de pasado': no lleva aviso", async () => {
  const r = await advance(null, chat().c(0, "quiero un jarabe inventado").a(1, ASK_MODE_TEXT).c(2, "cancelá el pedido").snap());
  assert.deepEqual([r.form.status, r.notice], ["cancelada", null]);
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
