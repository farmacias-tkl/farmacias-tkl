/**
 * La toma de pedido por conversación, de punta a punta: la decisión y la ficha, turno por turno.
 * Con el modelo guionado y el conocimiento de prueba. Sin red y sin base. Todo inventado.
 *
 *   npx tsx src/lib/agent/order-agent.test.ts
 */
import assert from "node:assert/strict";
import { CLAIM_TEXT, HANDOFF_TEXT } from "./core/handoff";
import type { Decision } from "./core/decide";
import { DEFAULT_PRESCRIPTION_DOMAINS, HOME_DELIVERY_OPTION, MENU_CLOSING_PREFIX, MENU_ORDER_FLOW_FRAGMENT, MENU_ORDER_OPTION } from "./core/gate-patterns";
import type { ExtractInput } from "./core/model";
import { decideWithOrder, withOrderForm, type OrderOutcome } from "./core/order-agent";
import type { OrderForm } from "./core/order-form";
import {
  ASK_ADDRESS_TEXT, ASK_COVERAGE_TEXT, ASK_ITEMS_TEXT, ASK_MODE_PRESCRIPTION_TEXT, ASK_MODE_TEXT, ASK_TODAY_TEXT, NONE_OPEN_TODAY_TEXT, ORDER_TAKEN_TEXT, ORDER_UPDATED_TEXT,
} from "./core/order-texts";
import { readSafeText } from "./core/pii-filter";
import { revalidate } from "./core/revalidate";
import type { AgentConfig, ConversationSnapshot, MessageAuthor, SnapshotMessage } from "./core/types";
import { BRANCH_A, BRANCH_B, sampleContent } from "./knowledge/fixture";
import { knowledgeSource } from "./knowledge/source";
import { scriptedModel, type Script } from "./model/scripted";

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
const SCOPE = { provider: "prueba", accountId: "cuenta-1", inboxId: "inbox-1", channel: "whatsapp" };
const CONFIG: AgentConfig = { mode: "reply", enabledTopics: ["horarios", "obras_sociales", "pedidos_y_pagos"], scopes: [SCOPE], prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS };

const content = sampleContent();
content.aclaracionesProductos = [
  { producto: ["Analgésico Inventado 400"], pregunta: "presentación", opciones: ["x10", "x20"], pregunta2: null, opciones2: [] },
  { producto: ["venda inventada"], pregunta: "tipo", opciones: ["elástica", "de gasa"], pregunta2: "ancho", opciones2: ["5 cm", "10 cm"] },
];
content.mediosDePago = [...content.mediosDePago, { medio: "Efectivo", valeEn: ["sucursal", "envio"], condiciones: null }];
content.promociones = [...content.promociones, { id: "2026-12-c", ean: null, producto: "Analgésico Inventado 400 x10", oferta: "2x1", canal: "ambos", desde: "2026-12-01", hasta: "2026-12-31", condiciones: null, equivaleA: [] }];
// El chat atiende de lunes a viernes de 8 a 18.
content.atencionCallCenter = [1, 2, 3, 4, 5].map((dia) => ({ dia, franjas: [{ from: "08:00", to: "18:00" }] }));
const KNOWLEDGE = knowledgeSource(content, 7);
const NAMES = { [BRANCH_A]: "Inventada A", [BRANCH_B]: "Inventada B" };

const PRODUCTS = ["analgesico inventado 400", "jarabe inventado", "venda inventada"];
const extract = (input: ExtractInput) => ({
  items: input.messages.flatMap((m) => PRODUCTS.filter((p) => readSafeText(m.text).includes(p)).map((p) => ({ message: m.n, span: p, product: p, presentation: null, concentration: null, quantity: null, kind: "item" }))),
});

/** Una conversación que avanza: el cliente escribe, el agente decide con la ficha anterior, y lo que responde queda en la conversación. */
function conversation(o: Partial<ConversationSnapshot> = {}, script: Script = {}) {
  const messages: SnapshotMessage[] = [];
  let minute = (o.now ? (new Date(o.now).getTime() - T0) / 60_000 : 0);
  let form: OrderForm | null = null;
  const tasks: string[] = [];
  const add = (author: MessageAuthor, text: string | null, extra: Partial<SnapshotMessage> = {}) => {
    minute += 1;
    messages.push({ id: `m${messages.length + 1}`, author, isInternalNote: false, at: new Date(T0 + minute * 60_000), text, attachment: null, ...extra });
  };
  const snap = (extra: Partial<ConversationSnapshot> = {}): ConversationSnapshot => ({
    ref: { ...SCOPE, conversationId: "conv-1" }, status: "open", assignee: { kind: "none" }, labels: [], messages: [...messages], triggerMessageId: messages[messages.length - 1].id,
    segmentStartAt: new Date(T0 - 600 * 60_000), pending: { unconfirmedAgentSend: false, errorFlagged: false }, masterSwitch: true, config: CONFIG, branchId: null, orderMode: null,
    ...o, ...extra, now: new Date(T0 + (minute + 0.5) * 60_000),
  });
  async function decideNow(extra: Partial<ConversationSnapshot> = {}): Promise<{ decision: Decision; order: OrderOutcome }> {
    const model = scriptedModel({ extract, ...script });
    const result = await decideWithOrder(snap(extra), { model, knowledge: KNOWLEDGE, branchNames: NAMES }, form);
    tasks.push(...model.calls.map((call) => call.task));
    form = result.order.form;
    // Lo que el agente responde le llega al cliente.
    if (result.decision.action === "reply" && result.decision.text !== null) add("agent", result.decision.text);
    return result;
  }
  return {
    messages, tasks, add, snap, decideNow,
    form: () => form as OrderForm,
    /** El cliente escribe y el agente decide. */
    say: async (text: string | null, extra: Partial<SnapshotMessage> = {}, state: Partial<ConversationSnapshot> = {}) => { add("customer", text, extra); return decideNow(state); },
  };
}
const short = (d: Decision) => `${d.action}:${d.reason}`;

test("pedido con retiro: una pregunta por vez, solo lo que falta, y al final pasa al equipo con la ficha en una nota", async () => {
  const t = conversation();
  let r = await t.say("Hola, quiero un jarabe inventado");
  assert.deepEqual([short(r.decision), r.decision.text, r.decision.needsHuman], ["reply:ORDER_QUESTION", ASK_MODE_TEXT, false]);
  r = await t.say("lo retiro");
  assert.equal(r.decision.text, "¿En qué sucursal lo retirás? Tenemos TKL Inventada A y TKL Inventada B.");
  assert.deepEqual(r.decision.usedBranchNames, NAMES);
  r = await t.say("en Inventada B");
  assert.equal(r.decision.text, ASK_COVERAGE_TEXT);
  r = await t.say("particular");
  assert.deepEqual([short(r.decision), r.decision.text, r.decision.needsHuman, r.decision.template], ["reply:ORDER_TAKEN", ORDER_TAKEN_TEXT, true, "ORDER_TAKEN"]);
  assert.deepEqual((r.order.note ?? "").split("\n"), [
    "Ficha del pedido, armada por el agente. Revisar contra la conversación.",
    // La nota que acompaña al aviso ya dice que el pedido pasó al equipo.
    "Estado: lista",
    "Modalidad: retiro en sucursal",
    "Sucursal: Inventada B",
    "Cobertura: particular",
    "Pedido:",
    "1. jarabe inventado · presentación: falta confirmar · cantidad: falta confirmar",
    "Lo necesita para hoy: no se preguntó",
    "Medio de pago preferido: no se preguntó",
  ]);
  // El modelo solo leyó el primer mensaje, para los productos. Las respuestas las leyó el código.
  assert.deepEqual(t.tasks, ["extract"]);
  // El cliente agradece: el pedido ya está en manos del equipo. Ni otra respuesta ni otra llamada.
  r = await t.say("gracias!");
  assert.deepEqual([short(r.decision), t.form().status, t.tasks.length], ["silent:ORDER_HANDED", "lista", 1]);
});

test("después de pasado el pedido, cambia de retiro a envío: avisa el cambio, pide la dirección y la conversación sigue marcada", async () => {
  const t = conversation();
  await t.say("Quiero un jarabe inventado, lo retiro en la Inventada B");
  let r = await t.say("particular");
  assert.equal(short(r.decision), "reply:ORDER_TAKEN");
  r = await t.say("mejor mandámelo a domicilio");
  assert.deepEqual([short(r.decision), r.decision.text, r.decision.needsHuman, r.order.notice], ["reply:ORDER_QUESTION", ASK_ADDRESS_TEXT, true, "Cambios en el pedido:\n- modalidad: retiro en sucursal → envío a domicilio"]);
  r = await t.say("Calle Falsa 742");
  assert.deepEqual([short(r.decision), r.decision.text, r.decision.needsHuman], ["reply:ORDER_UPDATED", ORDER_UPDATED_TEXT, true]);
  assert.ok((r.order.note ?? "").includes("Dirección: recibida"));
});

test("un reclamo en medio del pedido: pasa a una persona con prioridad y con su texto, y la ficha conserva lo que se juntó", async () => {
  const t = conversation();
  await t.say("Quiero un jarabe inventado");
  const r = await t.say("Quiero hacer un reclamo, la última vez me cobraron de más");
  assert.deepEqual([short(r.decision), r.decision.text, r.decision.priority, t.tasks], ["derive:CLAIM", CLAIM_TEXT, true, ["extract"]]);
  assert.ok((r.order.note ?? "").includes("1. jarabe inventado"));
});

test("pedido con envío: la dirección la toma el código, y pregunta si es para hoy y cómo prefiere pagar", async () => {
  const t = conversation();
  let r = await t.say("necesito un jarabe inventado");
  r = await t.say("enviámelo");
  assert.equal(r.decision.text, ASK_ADDRESS_TEXT);
  r = await t.say("Calle Falsa 742, 3 B");
  assert.equal(r.decision.text, ASK_COVERAGE_TEXT);
  r = await t.say("Tengo Obra Social Alfa");
  assert.equal(r.decision.text, ASK_TODAY_TEXT);
  r = await t.say("sí");
  assert.equal(r.decision.text, "¿Cómo preferís pagar? Tenemos tarjeta de débito y efectivo.");
  r = await t.say("efectivo");
  assert.deepEqual([short(r.decision), r.decision.text], ["reply:ORDER_TAKEN", ORDER_TAKEN_TEXT]);
  const note = r.order.note ?? "";
  for (const line of ["Modalidad: envío a domicilio", "Dirección: recibida", "Cobertura: obra social (nombró: Obra Social Alfa)", "Lo necesita para hoy: sí", "Medio de pago preferido: Efectivo"]) assert.ok(note.includes(line), line);
  // La dirección no está en la nota, ni en la ficha, ni en ninguna decisión.
  assert.equal(/Falsa|742/.test(note + JSON.stringify(t.form()) + JSON.stringify(r.decision)), false);
});

test("aclaración de un producto: pregunta las opciones de la hoja, nombra la promoción de una de ellas, y la segunda pregunta va después de la primera", async () => {
  const t = conversation({ branchId: BRANCH_A, orderMode: "pickup" });
  let r = await t.say("quiero un analgesico inventado 400 y una venda inventada");
  assert.equal(r.decision.text, ASK_COVERAGE_TEXT);
  r = await t.say("particular");
  assert.deepEqual([short(r.decision), r.decision.text], ["reply:ORDER_QUESTION", "¿Qué presentación querés de Analgésico Inventado 400? Tenemos x10 o x20. Este mes x10 está 2x1."]);
  assert.deepEqual(r.decision.usedKeys, ["promociones/2026-12-c"]);
  r = await t.say("el de 10");
  assert.equal(r.decision.text, "¿Qué tipo querés de venda inventada? Tenemos elástica o de gasa.");
  assert.deepEqual(t.form().offer, { key: "promociones/2026-12-c", messageId: "m4" });
  r = await t.say("elástica");
  assert.equal(r.decision.text, "¿Qué ancho querés de venda inventada? Tenemos 5 cm o 10 cm.");
  r = await t.say("uh, ni idea, la común");
  assert.equal(r.decision.text, ORDER_TAKEN_TEXT);
  assert.ok((r.order.note ?? "").includes("2. venda inventada · tipo: elástica · ancho: \"uh, ni idea, la común\" (a confirmar por el operador) · cantidad: falta confirmar"));
});

test("el menú cerró un pedido con un producto sin definir: el agente pregunta mientras el cliente espera, y la respuesta actualiza la ficha", async () => {
  const t = conversation();
  t.add("customer", MENU_ORDER_OPTION);
  t.add("bot", `¿Tenés ${MENU_ORDER_FLOW_FRAGMENT} particular?`);
  t.add("customer", "Particular");
  t.add("bot", "¿Qué necesitás?");
  t.add("customer", "analgesico inventado 400 y jarabe inventado");
  t.add("bot", "¿Cómo lo recibís?");
  t.add("customer", HOME_DELIVERY_OPTION);
  t.add("bot", `${MENU_CLOSING_PREFIX} Un asesor va a continuar con tu pedido.`);
  let r = await t.decideNow();
  assert.deepEqual([short(r.decision), r.decision.gate, r.decision.orderSummary?.closingMessageId], ["reply:ORDER_QUESTION", 11, "m8"]);
  assert.ok(r.decision.text?.startsWith("¿Qué presentación querés de Analgésico Inventado 400?"));
  // El resumen del pedido se armó una vez, al leer el cierre, y es el que se entrega.
  assert.deepEqual([r.order.summary?.ok, t.tasks], [true, ["extract"]]);
  r = await t.say("x20");
  assert.deepEqual([short(r.decision), r.decision.text, r.decision.needsHuman], ["reply:ORDER_UPDATED", ORDER_UPDATED_TEXT, true]);
  assert.ok((r.order.note ?? "").includes("1. analgesico inventado 400 · presentación: x20"));
  // El jarabe no está en la hoja: no se pregunta, y queda para confirmar.
  assert.ok((r.order.note ?? "").includes("2. jarabe inventado · presentación: falta confirmar"));
  assert.deepEqual(t.tasks, ["extract"]);
});

test("receta sola: recibe la receta y pregunta la logística, una por vez; la marca para una persona va siempre. Un adjunto sin identificar sigue pasando a una persona", async () => {
  const t = conversation();
  let r = await t.say("Buenas, les paso la receta https://app.receto.com.ar/r/inventada123");
  assert.deepEqual([short(r.decision), r.decision.text, r.decision.needsHuman, r.decision.gate], ["reply:ORDER_QUESTION", ASK_MODE_PRESCRIPTION_TEXT, true, 13]);
  r = await t.say("la retiro");
  assert.ok(r.decision.text?.startsWith("¿En qué sucursal lo retirás?"));
  r = await t.say("Inventada A");
  assert.equal(r.decision.text, ASK_COVERAGE_TEXT);
  r = await t.say("Obra Social Alfa");
  assert.deepEqual([short(r.decision), r.decision.needsHuman], ["reply:ORDER_TAKEN", true]);
  assert.ok((r.order.note ?? "").includes("Pedido: según la receta.") && (r.order.note ?? "").includes("Receta: recibida (receto.com.ar)"));
  // Ni el link ni nada de la receta fue al modelo.
  assert.deepEqual(t.tasks, []);
  const u = conversation();
  const bare = await u.say(null, { attachment: "image" });
  assert.deepEqual([short(bare.decision), bare.decision.text], ["derive:ATTACHMENT", HANDOFF_TEXT]);
});

test("'quiero hacer un pedido': el agente pregunta qué necesita; si no puede seguir, pasa a una persona con lo que juntó", async () => {
  const classify = { value: { topic: null, intent: "pedido", clear: true } };
  const t = conversation({}, { classify });
  let r = await t.say("Hola, quería hacer un pedido");
  assert.deepEqual([short(r.decision), r.decision.text, r.decision.intent], ["reply:ORDER_QUESTION", ASK_ITEMS_TEXT, "pedido"]);
  r = await t.say("un jarabe inventado");
  assert.equal(r.decision.text, ASK_MODE_TEXT);
  // No se entiende qué eligió: no insiste con la misma pregunta. Pasa a una persona, con la ficha.
  const u = conversation({}, { classify: { value: { topic: null, intent: "otro", clear: false } } });
  await u.say("quiero un jarabe inventado");
  r = await u.say("y... no sé todavía");
  assert.deepEqual([short(r.decision), r.decision.needsHuman, r.decision.text], ["derive:NO_CLEAR_TOPIC", true, HANDOFF_TEXT]);
  assert.ok((r.order.note ?? "").includes("1. jarabe inventado"));
});

test("fuera de horario: dice cuándo retoma, sigue con el pedido y, si lo necesita hoy, nombra las sucursales abiertas", async () => {
  // 19:00 del martes: el chat cerró a las 18 y la sucursal A sigue abierta hasta las 20.
  const t = conversation({ now: new Date(T0 + 7 * 60 * 60_000) });
  let r = await t.say("quiero un jarabe inventado");
  assert.equal(r.decision.text, `En este momento no estamos atendiendo por este chat. Retomamos mañana a las 8. ${ASK_MODE_TEXT}`);
  r = await t.say("lo retiro");
  assert.equal(r.decision.text, ASK_TODAY_TEXT);
  r = await t.say("si, hoy");
  assert.equal(r.decision.text, "Hoy sigue abierta TKL Inventada A hasta las 20. ¿En qué sucursal lo retirás? Tenemos TKL Inventada A y TKL Inventada B.");
  // De noche no queda ninguna.
  const u = conversation({ now: new Date(T0 + 11 * 60 * 60_000) });
  await u.say("quiero un jarabe inventado");
  await u.say("lo retiro");
  r = await u.say("sí");
  assert.ok(r.decision.text?.startsWith(NONE_OPEN_TODAY_TEXT));
});

test("con un operador presente el agente no le escribe al cliente; la ficha sigue al día y solo avisa un cambio importante", async () => {
  const t = conversation();
  await t.say("quiero un jarabe inventado");
  await t.say("lo retiro");
  t.add("operator", "Hola, ya te atiendo");
  const human = { assignee: { kind: "human" as const, id: "op-1" } };
  let r = await t.say("en Inventada A", {}, human);
  assert.deepEqual([short(r.decision), r.decision.text, t.form().branch.value, t.form().status, r.order.notice], ["silent:HUMAN_ASSIGNED", null, BRANCH_A, "tomada", null]);
  r = await t.say("al final mandámelo a domicilio", {}, human);
  assert.deepEqual([short(r.decision), r.order.notice], ["silent:HUMAN_ASSIGNED", "Cambios en el pedido:\n- modalidad: retiro en sucursal → envío a domicilio"]);
});

test("en modo 'solo sugerir' las preguntas salen como sugerencia para el operador, con la marca; sin el tema 'pedidos y pagos' la toma no corre", async () => {
  const suggest = conversation({ config: { ...CONFIG, mode: "suggest" } });
  const s = await suggest.say("quiero un jarabe inventado");
  assert.deepEqual([short(s.decision), s.decision.text, s.decision.needsHuman], ["suggest:ORDER_QUESTION", ASK_MODE_TEXT, true]);
  const off = conversation({ config: { ...CONFIG, enabledTopics: ["horarios"] } }, { classify: { value: { topic: null, intent: "pedido", clear: true } } });
  const d = await off.say("quiero un jarabe inventado");
  // Segunda pasada (22/12): con el tema apagado no se leen los productos ni se arma la ficha. Lo toma una persona.
  assert.deepEqual([short(d.decision), d.decision.needsHuman, d.decision.text === ASK_MODE_TEXT], ["derive:ORDER_REQUESTED", true, false]);
  assert.deepEqual([d.order.note, d.order.form.items.length, d.order.modelUsage.length], [null, 0, 0]);
});

test("antes de enviar: la pregunta se mantiene con la misma foto y se decide de nuevo si el cliente escribió otra cosa o ya no hay permiso", async () => {
  const t = conversation();
  t.add("customer", "quiero un jarabe inventado");
  const model = scriptedModel({ extract });
  const deps = { model, knowledge: KNOWLEDGE, branchNames: NAMES };
  const s = t.snap();
  const { decision, order } = await decideWithOrder(s, deps, null);
  assert.equal(revalidate(decision, withOrderForm(s, order.form), deps).action, "keep");
  assert.deepEqual(revalidate(decision, withOrderForm({ ...s, config: { ...CONFIG, enabledTopics: ["horarios"] } }, order.form), deps), { action: "recalculate", reason: "MODE_NO_LONGER_ALLOWS" });
  t.add("customer", "y una venda inventada");
  assert.deepEqual(revalidate(decision, withOrderForm(t.snap(), order.form), deps), { action: "recalculate", reason: "NEW_CUSTOMER_MESSAGE" });
});

// ── Revisión de la rama 3 (13/12) ──────────────────────────────────────────────────────

function menuOrder(products = "analgesico inventado 400") {
  const t = conversation();
  t.add("customer", MENU_ORDER_OPTION);
  t.add("bot", `¿Tenés ${MENU_ORDER_FLOW_FRAGMENT} particular?`);
  t.add("customer", "Particular");
  t.add("bot", "¿Qué necesitás?");
  t.add("customer", products);
  t.add("bot", "¿Cómo lo recibís?");
  t.add("customer", HOME_DELIVERY_OPTION);
  t.add("bot", `${MENU_CLOSING_PREFIX} Un asesor va a continuar con tu pedido.`);
  return t;
}

test("la pregunta que sigue al cierre del menú no se manda si el menú volvió a tener la palabra o pasaron 24 horas", async () => {
  const t = menuOrder();
  const deps = { model: scriptedModel({ extract }), knowledge: KNOWLEDGE, branchNames: NAMES };
  const s = t.snap();
  const { decision, order } = await decideWithOrder(s, deps, null);
  assert.equal(short(decision), "reply:ORDER_QUESTION");
  assert.equal(revalidate(decision, withOrderForm(s, order.form), deps).action, "keep");
  assert.deepEqual(revalidate(decision, withOrderForm({ ...s, status: "pending" }, order.form), deps), { action: "recalculate", reason: "GATE_CHANGED" });
  const later = { ...s, now: new Date(s.now.getTime() + 25 * 3_600_000) };
  assert.deepEqual(revalidate(decision, withOrderForm(later, order.form), deps), { action: "recalculate", reason: "GATE_CHANGED" });
  // Y al decidir de nuevo, un día después, no pregunta: queda el resumen para el operador.
  const again = await decideWithOrder(later, deps, order.form);
  assert.deepEqual([short(again.decision), again.decision.text], ["silent:ORDER_FLOW_CLOSED", null]);
});

test("sin mensaje nuevo del cliente no se avanza ni se repregunta: decidir dos veces da una sola pregunta", async () => {
  // Con la pregunta todavía sin enviar: decidir de nuevo da la misma.
  const t = menuOrder();
  t.add("customer", "y una venda inventada");
  const deps = { model: scriptedModel({ extract }), knowledge: KNOWLEDGE, branchNames: NAMES };
  const s = t.snap();
  const first = await decideWithOrder(s, deps, null);
  const same = await decideWithOrder(s, deps, first.order.form);
  assert.deepEqual([short(same.decision), same.decision.text], [short(first.decision), first.decision.text]);
  // Con la pregunta ya enviada y sin respuesta: no sale la siguiente ni se repite.
  const u = conversation();
  let r = await u.say("quiero un analgesico inventado 400 y una venda inventada, lo retiro en la Inventada B y es particular");
  assert.ok(r.decision.text?.startsWith("¿Qué presentación querés de Analgésico Inventado 400?"));
  r = await u.decideNow();
  assert.deepEqual([r.decision.action === "reply" || r.decision.action === "suggest", r.decision.text], [false, null]);
  r = await u.decideNow();
  assert.deepEqual([r.decision.action === "reply" || r.decision.action === "suggest", u.messages.filter((m) => m.author === "agent").length], [false, 1]);
  // Cuando contesta, sigue con la que falta.
  r = await u.say("x20");
  assert.ok(r.decision.text?.startsWith("¿Qué tipo querés de venda inventada?"));
  // Lo mismo después del cierre del menú, con dos productos sin definir.
  const m = menuOrder("analgesico inventado 400 y venda inventada");
  r = await m.decideNow();
  assert.ok(r.decision.text?.startsWith("¿Qué presentación querés de Analgésico Inventado 400?"));
  r = await m.decideNow();
  assert.deepEqual([r.decision.action, r.decision.text, m.messages.filter((x) => x.author === "agent").length], ["silent", null, 1]);
  r = await m.say("x10");
  assert.ok(r.decision.text?.startsWith("¿Qué tipo querés de venda inventada?"));
});

test("lo que el cliente eligió por chat vale más que la etiqueta: la foto con la ficha lleva su modalidad y su sucursal", async () => {
  const t = conversation({ orderMode: "pickup", branchId: BRANCH_B });
  await t.say("quiero un jarabe inventado, lo retiro en la Inventada A");
  assert.deepEqual([t.form().mode.value, t.form().branch.value], ["pickup", BRANCH_A]);
  const withForm = withOrderForm(t.snap(), t.form());
  assert.deepEqual([withForm.orderMode, withForm.branchId], ["pickup", BRANCH_A]);
  const u = conversation({ orderMode: "pickup", branchId: BRANCH_B });
  await u.say("quiero un jarabe inventado, mandámelo a domicilio");
  assert.deepEqual([withOrderForm(u.snap(), u.form()).orderMode, withOrderForm(u.snap(), u.form()).branchId], ["delivery", null]);
});

test("cancela mientras se arma el pedido: se deriva, y la ficha queda cancelada", async () => {
  const t = conversation();
  await t.say("quiero un jarabe inventado");
  const r = await t.say("cancelá el pedido");
  assert.deepEqual([short(r.decision), t.form().status], ["derive:CANCELLATION", "cancelada"]);
});

Promise.all(pending).then(() => {
  console.log(`\norder-agent: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
