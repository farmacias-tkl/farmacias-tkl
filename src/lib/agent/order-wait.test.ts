/**
 * La espera al operador (Dirección/Supervisión, 12/12): el pedido ya pasó al equipo y todavía no
 * lo tomó nadie. Con el modelo guionado y el conocimiento de prueba. Sin red y sin base. Todo inventado.
 *
 *   npx tsx src/lib/agent/order-wait.test.ts
 */
import assert from "node:assert/strict";
import { CLAIM_TEXT, HANDOFF_TEXT } from "./core/handoff";
import type { Decision } from "./core/decide";
import { DEFAULT_PRESCRIPTION_DOMAINS, HOME_DELIVERY_OPTION, MENU_CLOSING_PREFIX, MENU_ORDER_FLOW_FRAGMENT, MENU_ORDER_OPTION } from "./core/gate-patterns";
import type { ExtractInput } from "./core/model";
import { decideWithOrder, withOrderForm, type OrderOutcome } from "./core/order-agent";
import { waitNoticeText } from "./core/order-flow";
import type { OrderForm } from "./core/order-form";
import { ORDER_TAKEN_TEXT, TOKEN_REMINDER_TEXT, WAIT_CLOSED_TEXT, WAIT_TEXT, clarificationText } from "./core/order-texts";
import { readSafeText } from "./core/pii-filter";
import { revalidate } from "./core/revalidate";
import type { AgentConfig, ConversationSnapshot, MessageAuthor, SnapshotMessage } from "./core/types";
import { BRANCH_B, BRANCH_A, sampleContent } from "./knowledge/fixture";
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
// La obra social de prueba pide el token de la credencial.
content.obrasSociales = content.obrasSociales.map((o) => (o.id === "os-alfa" ? { ...o, pideToken: true as const } : o));
// El chat atiende de lunes a viernes de 8 a 18.
content.atencionCallCenter = [1, 2, 3, 4, 5].map((dia) => ({ dia, franjas: [{ from: "08:00", to: "18:00" }] }));
const KNOWLEDGE = knowledgeSource(content, 7);
const NAMES = { [BRANCH_A]: "Inventada A", [BRANCH_B]: "Inventada B" };

content.aclaracionesProductos = [{ producto: ["Analgésico Inventado 400"], pregunta: "presentación", opciones: ["x10", "x20"], pregunta2: null, opciones2: [] }];
const PRODUCTS = ["jarabe inventado", "crema inventada", "analgesico inventado 400"];
const extract = (input: ExtractInput) => ({
  items: input.messages.flatMap((m) => PRODUCTS.filter((p) => readSafeText(m.text).includes(p)).map((p) => ({ message: m.n, span: p, product: p, presentation: null, concentration: null, quantity: null, kind: "item" }))),
});

/** Una conversación que avanza, con reloj: el cliente escribe, pasa el tiempo, y el agente decide con la ficha anterior. */
function conversation(o: Partial<ConversationSnapshot> = {}, script: Script = {}, startMinute = 0) {
  const messages: SnapshotMessage[] = [];
  let minute = startMinute;
  let form: OrderForm | null = null;
  let lastModel: ReturnType<typeof scriptedModel> | null = null;
  const tasks: string[] = [];
  const add = (author: MessageAuthor, text: string | null, extra: Partial<SnapshotMessage> = {}) => {
    minute += 1;
    messages.push({ id: `m${messages.length + 1}`, author, isInternalNote: false, at: new Date(T0 + minute * 60_000), text, attachment: null, ...extra });
  };
  const snap = (extra: Partial<ConversationSnapshot> = {}): ConversationSnapshot => ({
    ref: { ...SCOPE, conversationId: "conv-1" }, status: "open", assignee: { kind: "none" }, labels: [], messages: [...messages], triggerMessageId: messages[messages.length - 1].id,
    segmentStartAt: new Date(T0 + (startMinute - 600) * 60_000), pending: { unconfirmedAgentSend: false, errorFlagged: false }, masterSwitch: true, config: CONFIG, branchId: null, orderMode: null,
    ...o, ...extra, now: new Date(T0 + (minute + 0.5) * 60_000),
  });
  async function decideNow(extra: Partial<ConversationSnapshot> = {}): Promise<{ decision: Decision; order: OrderOutcome }> {
    const model = scriptedModel({ extract, ...script });
    lastModel = model;
    const result = await decideWithOrder(snap(extra), { model, knowledge: KNOWLEDGE, branchNames: NAMES }, form);
    tasks.push(...model.calls.map((call) => call.task));
    form = result.order.form;
    if (result.decision.action === "reply" && result.decision.text !== null) add("agent", result.decision.text);
    return result;
  }
  return {
    messages, tasks, add, snap, decideNow,
    form: () => form as OrderForm,
    /** Pasa el tiempo sin que nadie escriba, y se decide de nuevo. */
    wait: async (minutes: number, state: Partial<ConversationSnapshot> = {}) => { minute += minutes; return decideNow({ clock: true, ...state }); },
    /** Pasa el tiempo, sin decidir. */
    pass: (minutes: number) => { minute += minutes; },
    lastModel: () => lastModel,
    say: async (text: string | null, extra: Partial<SnapshotMessage> = {}, state: Partial<ConversationSnapshot> = {}) => { add("customer", text, extra); return decideNow(state); },
    agentTexts: () => messages.filter((m) => m.author === "agent").map((m) => m.text),
  };
}
const short = (d: Decision) => `${d.action}:${d.reason}`;

/** Un pedido tomado por chat, con retiro y particular: queda pasado al equipo. */
async function takenByChat(o: Partial<ConversationSnapshot> = {}, coverage = "particular", startMinute = 0) {
  const t = conversation(o, {}, startMinute);
  await t.say("quiero un jarabe inventado, lo retiro en la Inventada B");
  const r = await t.say(coverage);
  assert.ok(r.decision.text?.startsWith(ORDER_TAKEN_TEXT), `no quedó tomado: ${r.decision.text}`);
  return t;
}

/** Un pedido que cerró el menú, con envío. */
/** El modelo guionado lee un saludo como saludo y lo demás como insistencia. `as`: lo que diga otra cosa. */
const reads = (as?: string): Script => ({
  classify: (input) => {
    const text = readSafeText(input.messages[input.messages.length - 1].text).toLowerCase();
    return { topic: null, intent: as ?? (text.startsWith("hola") ? "saludo" : "insistencia"), clear: true };
  },
});

function closedByMenu(coverage = "Particular", o: Partial<ConversationSnapshot> = {}, script: Script = reads(), product = "jarabe inventado") {
  const t = conversation({ orderMode: "delivery", ...o }, script);
  t.add("customer", MENU_ORDER_OPTION);
  t.add("bot", "¿Qué necesitás?");
  t.add("customer", product);
  t.add("bot", `¿Tenés ${MENU_ORDER_FLOW_FRAGMENT} particular?`);
  t.add("customer", coverage);
  t.add("bot", "¿Cómo lo recibís?");
  t.add("customer", HOME_DELIVERY_OPTION);
  t.add("bot", `${MENU_CLOSING_PREFIX} Un asesor va a continuar con tu pedido.`);
  return t;
}

test("pasan 15 minutos sin operador: un solo aviso de que el pedido está recibido y en proceso, sin prometer un tiempo", async () => {
  const t = await takenByChat();
  let r = await t.wait(10);
  assert.deepEqual([r.decision.action, r.decision.text], ["silent", null]);
  r = await t.wait(5);
  assert.deepEqual([short(r.decision), r.decision.text, r.decision.template, r.decision.needsHuman, r.decision.priority], ["reply:WAIT_NOTICE", WAIT_TEXT, "WAIT_NOTICE", true, false]);
  // El texto aprobado (Dirección/Supervisión, 14/12). Sin una cantidad de tiempo.
  assert.equal(WAIT_TEXT, "Ya recibimos tu pedido y lo estamos preparando. En breve te escribe alguien del equipo por acá.");
  assert.equal(/minuto|hora/i.test(WAIT_TEXT), false);
  // No hay otro aviso automático, pase el tiempo que pase.
  r = await t.wait(30);
  assert.deepEqual([r.decision.action, r.decision.text], ["silent", null]);
  r = await t.wait(120);
  assert.equal(t.agentTexts().filter((x) => x === WAIT_TEXT).length, 1);
  // El aviso no llamó al modelo.
  assert.deepEqual(t.tasks.filter((task) => task !== "extract"), []);
});

test("después del cierre del menú: el aviso sale a los 15 minutos, y si la obra social pide token, lo recuerda", async () => {
  const t = closedByMenu("Tengo Obra Social Alfa");
  let r = await t.decideNow();
  assert.deepEqual([short(r.decision), r.decision.text], ["silent:ORDER_FLOW_CLOSED", null]);
  r = await t.wait(14);
  assert.equal(r.decision.text, null);
  r = await t.wait(1);
  assert.deepEqual([short(r.decision), r.decision.text], ["reply:WAIT_NOTICE", `${WAIT_TEXT} ${TOKEN_REMINDER_TEXT}`]);
  assert.equal(TOKEN_REMINDER_TEXT, "Recordá tener a mano el token de la credencial porque lo vamos a necesitar para validar la orden.");
  // Particular, o una obra social que no lo pide: sin el recordatorio.
  const p = closedByMenu();
  await p.decideNow();
  assert.equal((await p.wait(15)).decision.text, WAIT_TEXT);
});

test("el cliente vuelve a escribir o insiste mientras espera: el mismo aviso, y la conversación queda con prioridad", async () => {
  for (const text of ["Hola", "¿me pueden atender?", "¿me envían el pedido que hice?", "y mi pedido?"]) {
    const t = closedByMenu("Tengo Obra Social Alfa");
    await t.decideNow();
    let r = await t.say(text);
    assert.deepEqual([short(r.decision), r.decision.text, r.decision.priority, r.decision.needsHuman], ["reply:WAIT_NOTICE", `${WAIT_TEXT} ${TOKEN_REMINDER_TEXT}`, true, true], text);
    // Insiste de nuevo: el mismo aviso, sin repetir lo del token.
    r = await t.say("¿me atienden?");
    assert.deepEqual([short(r.decision), r.decision.text, r.decision.priority], ["reply:WAIT_NOTICE", WAIT_TEXT, true], text);
    // El aviso ya se dio: a los 15 minutos no sale otro.
    r = await t.wait(20);
    assert.deepEqual([r.decision.action, r.decision.text], ["silent", null], `${text}: ${short(r.decision)} compuerta ${r.decision.gate}`);
  }
  // Insiste con palabras y el modelo lo leyó como otra cosa: vale lo que escribió.
  const u = closedByMenu("Particular", {}, reads("otro"));
  await u.decideNow();
  const r = await u.say("¿me pueden atender?");
  assert.deepEqual([short(r.decision), r.decision.text, r.decision.priority], ["reply:WAIT_NOTICE", WAIT_TEXT, true]);
});

test("pregunta algo que el agente sabe mientras espera: se le responde con las reglas de siempre", async () => {
  const t = await takenByChat({}, "particular");
  const answer = "Hoy TKL Inventada B abre de 9 a 13.";
  const script: Script = {
    classify: () => ({ topic: "horarios", intent: "consulta", clear: true }),
    draft: { value: { text: answer, citations: ["e1"] } },
    verify: { value: { supported: true } },
  };
  const model = scriptedModel({ extract, ...script });
  t.add("customer", "¿hasta qué hora abre la Inventada B?");
  const { decision } = await decideWithOrder(t.snap(), { model, knowledge: KNOWLEDGE, branchNames: NAMES }, t.form());
  assert.deepEqual([decision.action, decision.text, decision.priority], ["reply", answer, false], `${decision.action}:${decision.reason}`);
  assert.ok(model.calls.some((c) => c.task === "classify"));
});

test("un operador tomó la conversación o escribió: el agente se calla, también cuando pasan los 15 minutos", async () => {
  const t = await takenByChat();
  let r = await t.wait(20, { assignee: { kind: "human", id: "op-1" } });
  assert.deepEqual([short(r.decision), r.decision.text], ["silent:HUMAN_ASSIGNED", null]);
  const u = await takenByChat();
  u.add("operator", "Hola, ya lo estoy preparando.");
  r = await u.wait(20);
  assert.deepEqual([short(r.decision), r.decision.text], ["silent:HUMAN_WROTE", null]);
  r = await u.say("¿me pueden atender?");
  assert.deepEqual([short(r.decision), r.decision.text], ["silent:HUMAN_WROTE", null]);
});

test("un reclamo o una urgencia en la espera: no se responde el tema, se deriva con prioridad", async () => {
  const t = await takenByChat();
  const r = await t.say("quiero hacer un reclamo, me cobraron de más");
  assert.deepEqual([short(r.decision), r.decision.priority, r.decision.text], ["derive:CLAIM", true, CLAIM_TEXT]);
  // Con el reclamo en la conversación tampoco sale el aviso automático.
  const later = await t.wait(20);
  assert.equal(later.decision.text, null);
  const u = await takenByChat();
  const urgent = await u.say("es urgente, si no me voy a otra farmacia");
  assert.deepEqual([short(urgent.decision), urgent.decision.priority, urgent.decision.text], ["derive:URGENT", true, HANDOFF_TEXT]);
});

test("fuera del horario del chat: el aviso dice que el pedido está recibido y cuándo se retoma", async () => {
  // Martes 20:00 de Argentina: el chat cerró a las 18.
  const t = await takenByChat({}, "particular", 480);
  const r = await t.wait(15);
  assert.equal(short(r.decision), "reply:WAIT_NOTICE");
  assert.ok(r.decision.text?.startsWith(`${WAIT_CLOSED_TEXT} En este momento no estamos atendiendo por este chat. Retomamos mañana a las 8`), String(r.decision.text));
  assert.equal(r.decision.text?.includes("preparando"), false);
  // Cerrado y sin el dato de cuándo se retoma: no se dice una hora.
  const day = (offset: number, ranges: { from: string; to: string }[] | null) => ({ offset, date: `2026-12-${15 + offset}`, dayName: "día", ranges });
  const unknown = { ...KNOWLEDGE, callCenter: () => ({ time: "20:00", days: [day(0, [{ from: "08:00", to: "18:00" }]), day(1, null)] }) } as unknown as typeof KNOWLEDGE;
  assert.equal(waitNoticeText(t.form(), unknown, new Date(T0)), "Ya recibimos tu pedido. Te escribimos apenas retomemos la atención.");
});

test("'¿hay alguien?' es una insistencia, no una urgencia: el aviso y prioridad. Una urgencia de verdad se deriva sin texto", async () => {
  for (const text of ["¿Hay alguien?", "hay alguien ahí?", "¿me atienden?"]) {
    const t = closedByMenu("Particular", {}, reads("otro"));
    await t.decideNow();
    const r = await t.say(text);
    assert.deepEqual([short(r.decision), r.decision.text, r.decision.priority, r.decision.needsHuman], ["reply:WAIT_NOTICE", WAIT_TEXT, true, true], text);
  }
  for (const text of ["es urgente", "lo necesito ya", "Es urgente, ¿hay alguien?", "si no me llaman voy a otra farmacia"]) {
    const t = closedByMenu();
    await t.decideNow();
    const r = await t.say(text);
    assert.deepEqual([short(r.decision), r.decision.text, r.decision.priority], ["derive:URGENT", HANDOFF_TEXT, true], text);
  }
  // Sin un pedido esperando, "¿hay alguien?" pasa a una persona con prioridad, como toda insistencia.
  const u = conversation({}, reads("otro"));
  const r = await u.say("¿hay alguien?");
  assert.deepEqual([r.decision.action, r.decision.text, r.decision.priority, r.decision.reason === "URGENT"], ["derive", HANDOFF_TEXT, true, false]);
});

test("sin permiso para responder (solo sugerir, o sin el tema de pedidos): no hay aviso automático, y la insistencia se deriva con prioridad", async () => {
  const t = closedByMenu("Particular", { config: { ...CONFIG, mode: "suggest" } });
  await t.decideNow();
  let r = await t.wait(20);
  assert.deepEqual([r.decision.action, r.decision.text], ["silent", null]);
  r = await t.say("¿me pueden atender?");
  assert.deepEqual([r.decision.action, r.decision.priority, r.decision.needsHuman], ["derive", true, true]);
});

test("solo cuando el pedido pasó al equipo: mientras se arma, o cancelado, no hay aviso", async () => {
  const t = conversation();
  await t.say("quiero un jarabe inventado");
  let r = await t.wait(30);
  assert.deepEqual([r.decision.action, r.decision.text], ["silent", null]);
  const u = await takenByChat();
  await u.say("cancelá el pedido");
  r = await u.wait(30);
  assert.equal(r.decision.text, null);
  // Sin pedido, pasar el tiempo no hace nada ni llama al modelo.
  const v = conversation({}, reads("saludo"));
  await v.say("hola");
  const calls = v.tasks.length;
  r = await v.wait(30);
  assert.deepEqual([r.decision.action, r.decision.text, v.tasks.length], ["silent", null, calls]);
});

test("antes de enviar el aviso: se mantiene con la misma foto, y se decide de nuevo si escribió el cliente, lo tomó un operador o ya no hay permiso", async () => {
  const t = await takenByChat();
  const deps = { model: scriptedModel({ extract }), knowledge: KNOWLEDGE, branchNames: NAMES };
  const form = t.form();
  const base = t.snap();
  const s = { ...base, now: new Date(base.now.getTime() + 16 * 60_000) };
  const { decision, order } = await decideWithOrder(s, deps, form);
  assert.equal(short(decision), "reply:WAIT_NOTICE");
  assert.equal(revalidate(decision, withOrderForm(s, order.form), deps).action, "keep");
  // Con un operador presente no se manda.
  assert.notEqual(revalidate(decision, withOrderForm({ ...s, assignee: { kind: "human", id: "op-1" } }, order.form), deps).action, "keep");
  assert.deepEqual(revalidate(decision, withOrderForm({ ...s, config: { ...CONFIG, enabledTopics: ["horarios"] } }, order.form), deps), { action: "recalculate", reason: "MODE_NO_LONGER_ALLOWS" });
  t.add("customer", "una consulta");
  assert.deepEqual(revalidate(decision, withOrderForm({ ...t.snap(), now: s.now }, order.form), deps), { action: "recalculate", reason: "NEW_CUSTOMER_MESSAGE" });
});

test("con un operador presente la ficha sigue al día: lo que cambia el cliente sale como aviso interno, sin texto para el cliente", async () => {
  const t = await takenByChat();
  const human = { assignee: { kind: "human" as const, id: "op-1" } };
  t.add("operator", "Hola, ahora te averiguo si hay stock.");
  let r = await t.say("agregame una crema inventada", {}, human);
  assert.deepEqual([r.decision.action, r.decision.text, r.order.notice], ["silent", null, "Cambios en el pedido:\n- ítem agregado: crema inventada"]);
  assert.deepEqual(t.form().commitments.map((c) => c.status), ["pendiente"]);
  // El compromiso del operador vence a los 15 minutos: aviso interno, una vez.
  r = await t.wait(16, human);
  assert.deepEqual([r.decision.text, t.form().commitments.map((c) => c.status)], [null, ["pendiente_de_revision"]]);
  assert.ok(r.order.notice !== null && /revis/i.test(r.order.notice), String(r.order.notice));
  r = await t.wait(10, human);
  assert.equal(r.order.notice, null);
});

// ── Revisión de la rama 4 ──────────────────────────────────────────────────────────────

test("lo que trae otra cosa además del saludo o la insistencia no se tapa con el aviso: un pago, una consulta clínica, un adjunto", async () => {
  // Dos mensajes separados por más de diez minutos (insistencia por tiempo), y el segundo avisa un pago.
  const t = closedByMenu();
  await t.decideNow();
  t.add("customer", "¿me atienden?");
  t.pass(11);
  let r = await t.say("ya pagué, te mando el comprobante");
  assert.notEqual(r.decision.reason, "WAIT_NOTICE");
  assert.equal(r.decision.needsHuman, true);
  // Con dos mensajes que solo insisten, sí.
  const u = closedByMenu();
  await u.decideNow();
  u.add("customer", "¿me atienden?");
  u.pass(11);
  r = await u.say("¿me pueden atender?");
  assert.deepEqual([short(r.decision), r.decision.priority], ["reply:WAIT_NOTICE", true]);
  // Una consulta clínica con una insistencia al final: es de una persona.
  const v = await takenByChat();
  r = await v.say("¿Qué dosis tomo? ¿Me atienden?");
  assert.deepEqual([r.decision.action, r.decision.text], ["derive", HANDOFF_TEXT]);
  // Un saludo con un adjunto: no se sabe qué es, lo mira una persona.
  const w = await takenByChat();
  r = await w.say("Hola", { attachment: "image" });
  assert.deepEqual([r.decision.action, r.decision.text], ["derive", HANDOFF_TEXT]);
});

test("con el menú otra vez con la palabra, o sin tramo conocido, no hay aviso", async () => {
  const t = closedByMenu();
  await t.decideNow();
  let r = await t.say("¿me pueden atender?", {}, { status: "pending" });
  assert.equal(r.decision.text, null, "insiste con el menú activo");
  r = await t.wait(20, { status: "pending" });
  assert.equal(r.decision.text, null, "reloj con el menú activo");
  const u = await takenByChat();
  r = await u.wait(20, { segmentStartAt: null });
  assert.equal(r.decision.text, null, "sin tramo");
  // Una ficha lista sin la hora en que pasó al equipo: no hay con qué contar los 15 minutos.
  const v = await takenByChat();
  await v.wait(1);
  assert.equal(v.form().status, "lista");
  const model = scriptedModel({ extract });
  const base = v.snap();
  const late = { ...base, clock: true, now: new Date(base.now.getTime() + 60 * 60_000) };
  const odd = await decideWithOrder(late, { model, knowledge: KNOWLEDGE, branchNames: NAMES }, { ...v.form(), readyAt: null });
  assert.equal(odd.decision.text, null, "sin hora de pase");
});

test("antes de enviar el aviso se mira la ficha de ese momento, la hora, el menú y la ventana de 24 horas", async () => {
  const t = closedByMenu();
  await t.decideNow();
  const deps = { model: scriptedModel({ extract, ...reads() }), knowledge: KNOWLEDGE, branchNames: NAMES };
  t.add("customer", "¿me pueden atender?");
  const s = t.snap();
  const { decision, order } = await decideWithOrder(s, deps, t.form());
  assert.equal(short(decision), "reply:WAIT_NOTICE");
  const withForm = (snap: ConversationSnapshot) => withOrderForm(snap, order.form);
  assert.equal(revalidate(decision, withForm(s), deps, order.form).action, "keep");
  // La ficha quedó cancelada, o la tomó un operador: ya no espera.
  assert.deepEqual(revalidate(decision, withForm(s), deps, { ...order.form, status: "cancelada" }), { action: "recalculate", reason: "ORDER_CHANGED" });
  assert.deepEqual(revalidate(decision, withForm(s), deps, { ...order.form, taken: true }), { action: "recalculate", reason: "ORDER_CHANGED" });
  // A la hora de enviar el chat ya cerró: el texto es otro.
  const night = { ...s, now: new Date(s.now.getTime() + 7 * 3_600_000) };
  assert.equal(revalidate(decision, withForm(night), deps, order.form).action, "recalculate");
  assert.notEqual(revalidate(decision, withForm({ ...s, status: "pending" }), deps, order.form).action, "keep");
  assert.notEqual(revalidate(decision, withForm({ ...s, now: new Date(s.now.getTime() + 25 * 3_600_000) }), deps, order.form).action, "keep");
});

test("el reloj: después de un 'gracias' sin respuesta también sale el aviso, y una consulta ya derivada no se vuelve a leer con el modelo", async () => {
  const t = await takenByChat();
  let r = await t.say("gracias");
  assert.equal(r.decision.text, null);
  r = await t.wait(15);
  assert.deepEqual([short(r.decision), r.decision.text, r.decision.priority], ["reply:WAIT_NOTICE", WAIT_TEXT, false]);
  const u = await takenByChat({}, "particular");
  const v = conversation({}, reads("otro"));
  await v.say("quiero un jarabe inventado, lo retiro en la Inventada B");
  await v.say("particular");
  r = await v.say("tengo una duda con otra cosa");
  assert.equal(r.decision.action, "derive");
  const calls = v.tasks.length;
  r = await v.wait(15);
  assert.deepEqual([short(r.decision), v.tasks.length], ["reply:WAIT_NOTICE", calls]);
  void u;
});

test("sin mensaje nuevo y sin aviso, la receta o el envío del pedido no se derivan otra vez, y esa decisión se mantiene al revalidar", async () => {
  const t = conversation();
  await t.say("quiero un jarabe inventado, mandámelo a domicilio");
  await t.say("Calle Falsa 123");
  let r = await t.say("particular");
  for (let i = 0; i < 4 && !r.decision.text?.startsWith(ORDER_TAKEN_TEXT); i++) r = await t.say(i === 0 ? "sí, para hoy" : "efectivo");
  assert.ok(r.decision.text?.startsWith(ORDER_TAKEN_TEXT), String(r.decision.text));
  const deps = { model: scriptedModel({ extract }), knowledge: KNOWLEDGE, branchNames: NAMES };
  const base = t.snap();
  const s = { ...base, clock: true, now: new Date(base.now.getTime() + 5 * 60_000) };
  const { decision, order } = await decideWithOrder(s, deps, t.form());
  assert.deepEqual([decision.action, decision.text], ["silent", null]);
  assert.equal(revalidate(decision, withOrderForm(s, order.form), deps, order.form).action, "keep");
});

test("el aviso de la espera no pisa una aclaración pendiente: la respuesta tardía se anota en su producto", async () => {
  const t = closedByMenu("Particular", {}, reads(), "analgesico inventado 400");
  let r = await t.decideNow();
  assert.equal(r.decision.text, clarificationText("Analgésico Inventado 400", "presentación", ["x10", "x20"]));
  r = await t.wait(15);
  assert.equal(short(r.decision), "reply:WAIT_NOTICE");
  r = await t.say("la de 20");
  assert.deepEqual([t.form().items[0].details[0].answer.value, t.form().items[0].details[0].answer.state], ["x20", "confirmado"]);
});

test("el recordatorio del token no abre un pedido de datos: la consulta que sigue le llega al modelo, y un token escrito no se anota ni como afiliado", async () => {
  const t = closedByMenu("Tengo Obra Social Alfa", {}, { classify: () => ({ topic: "promociones", intent: "consulta", clear: true }) });
  await t.decideNow();
  let r = await t.wait(15);
  assert.equal(r.decision.text, `${WAIT_TEXT} ${TOKEN_REMINDER_TEXT}`);
  await t.say("¿qué promociones tienen?");
  const seen = JSON.stringify(t.lastModel()?.calls.filter((c) => c.task === "classify").map((c) => c.input));
  assert.ok(seen.includes("promociones"), seen);
  const u = closedByMenu("Tengo Obra Social Alfa");
  await u.decideNow();
  await u.wait(15);
  r = await u.say("mi token es 482913");
  assert.deepEqual([u.form().billing.affiliate, JSON.stringify(u.form()).includes("482913")], [false, false]);
  assert.equal(JSON.stringify(u.lastModel()?.calls.map((c) => c.input)).includes("482913"), false);
});

test("sin el tema de pedidos habilitado tampoco hay aviso", async () => {
  const t = closedByMenu("Particular", { config: { ...CONFIG, enabledTopics: ["horarios"] } });
  await t.decideNow();
  const r = await t.wait(20);
  assert.equal(r.decision.text, null);
});

Promise.all(pending).then(() => {
  console.log(`\norder-wait: ${passed} ok, ${failures.length} fail`);
  if (failures.length > 0) process.exit(1);
});
