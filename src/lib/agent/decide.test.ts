/**
 * La decisión del agente de punta a punta, con el modelo guionado y el conocimiento de prueba.
 * Sin red y sin base. Todo inventado.
 *
 *   npx tsx src/lib/agent/decide.test.ts
 */
import assert from "node:assert/strict";
import { decide, effectiveAction, type Decision } from "./core/decide";
import { DEFAULT_PRESCRIPTION_DOMAINS } from "./core/gate-patterns";
import type { DraftInput, KnowledgeSource } from "./core/model";
import { readSafeText } from "./core/pii-filter";
import type { AgentConfig, ConversationSnapshot, MessageAuthor, SnapshotMessage } from "./core/types";
import { BRANCH_A, BRANCH_B, sampleContent } from "./knowledge/fixture";
import { PRICE_DISCLAIMER } from "./knowledge/offer-text";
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

// Martes 15/12/2026, 12:00 de Argentina. Sin feriados en los siete días que siguen.
const T0 = new Date("2026-12-15T15:00:00.000Z").getTime();
const at = (minute: number) => new Date(T0 + minute * 60_000);
let seq = 0;
const msg = (author: MessageAuthor, minute: number, text: string | null, extra: Partial<SnapshotMessage> = {}): SnapshotMessage =>
  ({ id: `m${++seq}`, author, isInternalNote: false, at: at(minute), text, attachment: null, ...extra });
const c = (minute: number, text: string) => msg("customer", minute, text);

const SCOPE = { provider: "prueba", accountId: "cuenta-1", inboxId: "inbox-1", channel: "whatsapp" };
const CONFIG: AgentConfig = { mode: "reply", enabledTopics: ["horarios", "promociones", "obras_sociales"], scopes: [SCOPE], prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS };
function snap(messages: SnapshotMessage[], o: Partial<ConversationSnapshot> = {}): ConversationSnapshot {
  return {
    ref: { ...SCOPE, conversationId: "conv-1" }, status: "open", assignee: { kind: "none" }, labels: [],
    messages, triggerMessageId: messages[messages.length - 1]?.id ?? "no-existe", now: at(60), segmentStartAt: at(-600),
    pending: { unconfirmedAgentSend: false, errorFlagged: false }, masterSwitch: true, config: CONFIG, branchId: BRANCH_A, ...o,
  };
}

const KNOWLEDGE = knowledgeSource(sampleContent(), 7);
const HOURS_KEY = `horarios/${BRANCH_A}/2`; // martes
const CLASSIFY_HOURS = { value: { topic: "horarios", intent: "consulta", clear: true } };
const HOURS_ANSWER = { value: { text: "Hoy abrimos de 08:00 a 20:00.", citations: [HOURS_KEY] } };
const SUPPORTED = { value: { supported: true } };
const HAPPY: Script = { classify: CLASSIFY_HOURS, draft: HOURS_ANSWER, verify: SUPPORTED };
const QUESTION = () => [c(0, "Hola, ¿a qué hora cierran hoy?")];

async function run(messages: SnapshotMessage[], script: Script, o: Partial<ConversationSnapshot> = {}, knowledge: KnowledgeSource | null = KNOWLEDGE) {
  const model = scriptedModel(script);
  const decision = await decide(snap(messages, o), { model, knowledge });
  return { decision, model, tasks: model.calls.map((call) => call.task) };
}
const short = (d: Decision) => `${d.action}:${d.reason}`;

// ── El camino completo ───────────────────────────────────────────────────────────────

test("una consulta de horarios se responde, con su cita, su versión y el uso del modelo", async () => {
  const { decision: d, tasks } = await run(QUESTION(), HAPPY);
  assert.equal(short(d), "reply:ANSWERED");
  assert.equal(d.text, "Hoy abrimos de 08:00 a 20:00.");
  assert.deepEqual(d.usedKeys, [HOURS_KEY]);
  assert.equal(d.knowledgeVersion, 7);
  assert.deepEqual([d.topic, d.intent, d.gate, d.needsHuman], ["horarios", "consulta", null, false]);
  assert.deepEqual(d.verification, { failedRule: null, secondReading: "supported" });
  assert.deepEqual(tasks, ["classify", "draft", "verify"]);
  assert.deepEqual(d.modelUsage.map((u) => u.task), ["classify", "draft", "verify"]);
  assert.equal(d.branchId, BRANCH_A);
});

test("al modelo le llegan solo las entradas de esa sucursal y esa fecha", async () => {
  const a = await run(QUESTION(), HAPPY);
  const draftA = a.model.calls[1].input as DraftInput;
  assert.equal(draftA.entries.length, 7);
  assert.ok(draftA.entries.every((e) => e.key.startsWith(`horarios/${BRANCH_A}/`)));
  assert.equal(readSafeText(draftA.entries[0].fields.dia), "hoy, martes");
  assert.equal(readSafeText(draftA.entries[0].fields.franjas), "de 08:00 a 20:00");
  // La otra sucursal tiene otro horario y no tiene fila del domingo: llegan seis, todas suyas.
  const b = await run(QUESTION(), { ...HAPPY, draft: { value: { text: "Hoy abrimos de 09:00 a 13:00.", citations: [`horarios/${BRANCH_B}/2`] } } }, { branchId: BRANCH_B });
  const draftB = b.model.calls[1].input as DraftInput;
  assert.equal(draftB.entries.length, 6);
  assert.ok(draftB.entries.every((e) => e.key.startsWith(`horarios/${BRANCH_B}/`)));
  assert.equal(short(b.decision), "reply:ANSWERED");
});

test("una cita de la otra sucursal no respalda nada: no se mandó", async () => {
  const { decision: d, tasks } = await run(QUESTION(), { ...HAPPY, draft: { value: { text: "Hoy abrimos de 09:00 a 13:00.", citations: [`horarios/${BRANCH_B}/2`] } } });
  assert.equal(short(d), "derive:DRAFT_REJECTED");
  assert.equal(d.verification.failedRule, "UNKNOWN_CITATION");
  assert.equal(d.text, null);
  assert.deepEqual(tasks, ["classify", "draft"]);
});

// ── Compuertas antes del modelo ──────────────────────────────────────────────────────

test("una compuerta que frena no llama al modelo", async () => {
  const off = await run(QUESTION(), {}, { masterSwitch: false });
  assert.deepEqual([short(off.decision), off.decision.gate, off.tasks.length], ["silent:MASTER_SWITCH_OFF", 1, 0]);
  const claim = await run([c(0, "Me cobraron de más")], {});
  assert.deepEqual([short(claim.decision), claim.decision.gate, claim.decision.needsHuman, claim.tasks.length], ["derive:CLAIM", 9, true, 0]);
  assert.ok(claim.decision.claim !== null);
});

test("14 · una consulta de envío deriva sin llamar al modelo, ni para clasificar", async () => {
  const { decision: d, tasks } = await run([c(0, "¿cuánto sale el envío?")], {});
  assert.deepEqual([short(d), d.gate, d.needsHuman, tasks.length], ["derive:SHIPPING_QUERY", 14, true, 0]);
});

test("14 · 'quiero X a domicilio' frena la respuesta al cliente y deja armar el resumen interno", async () => {
  const loose = await run([c(0, "Quiero un ibuprofeno 600 a domicilio")], {});
  assert.deepEqual([short(loose.decision), loose.decision.gate, loose.tasks.length], ["derive:SHIPPING_QUERY", 14, 0]);
  assert.deepEqual(loose.decision.orderSummary, { closingMessageId: null });
  // Por el menú, el pedido cerrado tiene su resumen atado al mensaje de cierre.
  const closing = msg("bot", 3, "✅ ¡Listo! En breve te atiende una persona");
  const menu = await run([c(0, "Pedir medicamentos"), c(1, "Quiero un ibuprofeno 600 a domicilio"), closing], {});
  assert.deepEqual([short(menu.decision), menu.decision.gate, menu.tasks.length], ["silent:ORDER_FLOW_CLOSED", 11, 0]);
  assert.deepEqual(menu.decision.orderSummary, { closingMessageId: closing.id });
});

test("15 · una obra social que no está en la lista deriva con el aviso de revisión, sin modelo", async () => {
  const { decision: d, tasks } = await run([c(0, "¿Trabajan con la obra social Mutual de la Nube?")], {});
  assert.deepEqual([short(d), d.gate, d.template, d.needsHuman, tasks.length], ["derive:INSURER_NOT_LISTED", 15, "INSURER_UNDER_REVIEW", true, 0]);
  assert.equal(d.text, null);
});

test("15 · sin conocimiento cargado o sin sucursal, una obra social nombrada deriva", async () => {
  const noKnowledge = await run([c(0, "¿Trabajan con la obra social Mutual de la Nube?")], {}, {}, null);
  assert.deepEqual([short(noKnowledge.decision), noKnowledge.decision.gate, noKnowledge.decision.template, noKnowledge.tasks.length], ["derive:INSURER_NO_DATA", 15, null, 0]);
  const noBranch = await run([c(0, "¿Trabajan con Obra Social Alfa?")], {}, { branchId: null });
  assert.deepEqual([short(noBranch.decision), noBranch.decision.gate, noBranch.tasks.length], ["derive:INSURER_NO_DATA", 15, 0]);
  // La sucursal existe pero no tiene fila para esa obra social: sin dato, no "no se trabaja".
  const content = sampleContent();
  content.obrasSocialesSiaf = content.obrasSocialesSiaf.filter((r) => r.branchId !== BRANCH_A);
  const noRow = await run([c(0, "¿Trabajan con Obra Social Alfa?")], {}, {}, knowledgeSource(content, 7));
  assert.equal(short(noRow.decision), "derive:INSURER_NO_DATA");
});

test("15 · el agente nunca responde que una obra social no se trabaja: deriva", async () => {
  // Suspendida: manda sobre la sucursal, que la tiene como trabajada.
  const suspended = await run([c(0, "¿Trabajan con Obra Social Beta?")], {});
  assert.deepEqual([short(suspended.decision), suspended.decision.gate, suspended.tasks.length], ["derive:INSURER_NOT_ACCEPTED", 15, 0]);
  assert.deepEqual([suspended.decision.text, suspended.decision.template], [null, null]);
  // No se trabaja en esta sucursal.
  const content = sampleContent();
  content.obrasSocialesManual = [{ branchId: BRANCH_A, obraSocialId: "os-alfa", seTrabaja: false }];
  const notHere = await run([c(0, "¿Trabajan con Obra Social Alfa?")], {}, {}, knowledgeSource(content, 7));
  assert.deepEqual([short(notHere.decision), notHere.decision.text, notHere.decision.template], ["derive:INSURER_NOT_ACCEPTED", null, null]);
});

test("una obra social que se trabaja la responde el código; el modelo solo clasifica y no ve el nombre", async () => {
  const { decision: d, model, tasks } = await run([c(0, "¿Trabajan con Alfa Salud?")], { classify: { value: { topic: "obras_sociales", intent: "consulta", clear: true } } });
  assert.deepEqual([short(d), d.template, d.text], ["reply:INSURER_ACCEPTED", "INSURER_ACCEPTED", null]);
  assert.deepEqual(tasks, ["classify"]);
  const sent = (model.calls[0].input as DraftInput).messages.map((m) => readSafeText(m.text)).join(" ");
  assert.ok(!/alfa/i.test(sent) && sent.includes("[OBRA SOCIAL]"));
});

test("sin conocimiento cargado, cualquier consulta deriva sin llamar al modelo", async () => {
  const { decision: d, tasks } = await run(QUESTION(), {}, {}, null);
  assert.deepEqual([short(d), d.knowledgeVersion, tasks.length], ["derive:KNOWLEDGE_NOT_LOADED", null, 0]);
});

// ── Filtro y control final ───────────────────────────────────────────────────────────

test("el modelo recibe el texto filtrado y la decisión cuenta lo reemplazado, sin el dato", async () => {
  const { decision: d, model } = await run([c(0, "Hola, soy Persona Inventada, mi dni es 30.555.000. ¿A qué hora cierran hoy?")], HAPPY, { contactNames: ["Persona Inventada"] });
  assert.equal(short(d), "reply:ANSWERED");
  const sent = (model.calls[0].input as DraftInput).messages.map((m) => readSafeText(m.text)).join(" ");
  assert.ok(!sent.includes("30") && !sent.includes("Inventada"));
  assert.ok((d.replaced?.DNI ?? 0) >= 1 && (d.replaced?.NOMBRE ?? 0) >= 1);
  assert.ok(!JSON.stringify(d).includes("30.555") && !JSON.stringify(d).includes("Inventada"));
});

test("control final: si queda algo con forma de dato, calla, marca para una persona y no llama al modelo", async () => {
  const { decision: d, tasks } = await run([c(0, "mi código es 12345, ¿a qué hora cierran?")], {});
  assert.deepEqual([short(d), d.needsHuman, tasks.length], ["silent:FINAL_CHECK", true, 0]);
  assert.deepEqual(d.leakCodes, ["DIGITS"]);
  assert.ok(!JSON.stringify(d).includes("12345"));
});

test("una entrada del conocimiento con forma de dato personal no se manda: deriva", async () => {
  const content = sampleContent();
  content.retiro = [{ branchId: "todas", texto: "Preguntá por Lunoria al 11-5555-0000." }];
  const { decision: d, tasks } = await run([c(0, "¿cómo retiro?")], { classify: { value: { topic: "retiro", intent: "consulta", clear: true } } }, {}, knowledgeSource(content, 7));
  assert.equal(short(d), "derive:KNOWLEDGE_ENTRY_REJECTED");
  assert.deepEqual(tasks, ["classify"]);
});

// ── Fallas del modelo: siempre derivar, sin texto ────────────────────────────────────

test("negativa, salida inválida, error y excepción del modelo derivan", async () => {
  const cases: [Script, string][] = [
    [{ classify: { failure: "refusal" } }, "derive:MODEL_REFUSAL"],
    [{ classify: { failure: "invalid_output" } }, "derive:MODEL_INVALID_OUTPUT"],
    [{ classify: { failure: "error" } }, "derive:MODEL_ERROR"],
    [{ classify: { throws: "se cayó" } }, "derive:MODEL_ERROR"],
    [{ classify: { value: null } }, "derive:MODEL_INVALID_OUTPUT"],
    [{ classify: { value: { topic: "farmacias_de_turno", intent: "consulta", clear: true } } }, "derive:MODEL_INVALID_OUTPUT"],
    [{ classify: { value: { topic: "horarios", intent: "queja", clear: true } } }, "derive:MODEL_INVALID_OUTPUT"],
    [{ classify: { value: { topic: "horarios", intent: "consulta", clear: "sí" } } }, "derive:MODEL_INVALID_OUTPUT"],
    [{ classify: CLASSIFY_HOURS, draft: { failure: "refusal" } }, "derive:MODEL_REFUSAL"],
    [{ classify: CLASSIFY_HOURS, draft: { throws: "se cayó" } }, "derive:MODEL_ERROR"],
    [{ classify: CLASSIFY_HOURS, draft: { value: null } }, "derive:DRAFT_REJECTED"],
    [{ classify: CLASSIFY_HOURS, draft: HOURS_ANSWER, verify: { failure: "error" } }, "derive:MODEL_ERROR"],
    [{ classify: CLASSIFY_HOURS, draft: HOURS_ANSWER, verify: { value: { supported: "true" } } }, "derive:NOT_SUPPORTED"],
    [{ classify: CLASSIFY_HOURS, draft: HOURS_ANSWER, verify: { value: { supported: false } } }, "derive:NOT_SUPPORTED"],
  ];
  for (const [script, expected] of cases) {
    const { decision: d } = await run(QUESTION(), script);
    assert.equal(short(d), expected, JSON.stringify(script));
    assert.deepEqual([d.text, d.needsHuman], [null, true]);
  }
});

test("sin tema claro o con una intención que no es consulta, deriva", async () => {
  const unclear = await run(QUESTION(), { classify: { value: { topic: null, intent: "consulta", clear: false } } });
  assert.equal(short(unclear.decision), "derive:NO_CLEAR_TOPIC");
  const order = await run([c(0, "Quiero un ibuprofeno")], { classify: { value: { topic: null, intent: "pedido", clear: true } } });
  assert.equal(short(order.decision), "derive:NO_CLEAR_TOPIC");
  const greeting = await run([c(0, "Hola")], { classify: { value: { topic: "horarios", intent: "saludo", clear: true } } });
  assert.equal(short(greeting.decision), "derive:INTENT_NOT_HANDLED");
});

// ── Reglas sobre la respuesta ────────────────────────────────────────────────────────

test("una respuesta sin cita, con un importe o con una promesa de entrega no se envía", async () => {
  const drafts: [unknown, string][] = [
    [{ text: "Hoy abrimos de 08:00 a 20:00.", citations: [] }, "NO_CITATION"],
    [{ text: "Hoy abrimos de 08:00 a 20:00 y el envío sale $ 1000.", citations: [HOURS_KEY] }, "AMOUNT"],
    [{ text: "Hoy abrimos hasta las 20:00 y te lo llevamos enseguida.", citations: [HOURS_KEY] }, "DELIVERY_PROMISE"],
    [{ text: "Abrimos hasta las 20:00. Tomá un ibuprofeno.", citations: [HOURS_KEY] }, "INDICATION"],
    [{ text: "", citations: [HOURS_KEY] }, "EMPTY"],
  ];
  for (const [value, rule] of drafts) {
    const { decision: d, tasks } = await run(QUESTION(), { classify: CLASSIFY_HOURS, draft: { value } });
    assert.deepEqual([short(d), d.verification.failedRule, d.text], ["derive:DRAFT_REJECTED", rule, null], rule);
    assert.deepEqual(tasks, ["classify", "draft"]);
  }
});

test("la segunda lectura recibe solo el texto y las entradas citadas", async () => {
  const { model } = await run(QUESTION(), HAPPY);
  const verify = model.calls[2].input as unknown as { text: unknown; entries: Array<{ key: string }>; messages?: unknown };
  assert.deepEqual(verify.entries.map((e) => e.key), [HOURS_KEY]);
  assert.equal(verify.messages, undefined);
});

// ── Sucursal y fecha ─────────────────────────────────────────────────────────────────

test("sin sucursal, o con una que no atiende público, una consulta de horarios deriva", async () => {
  for (const branchId of [null, "suc-inventada-deposito", "no-existe"]) {
    const { decision: d, tasks } = await run(QUESTION(), { classify: CLASSIFY_HOURS }, { branchId });
    assert.equal(short(d), "derive:NO_BRANCH", String(branchId));
    assert.deepEqual(tasks, ["classify"]);
  }
});

test("un feriado sin fila para la sucursal deriva; con fila, se manda la del feriado", async () => {
  const christmas = { now: new Date("2026-12-25T15:00:00.000Z"), segmentStartAt: new Date("2026-12-25T05:00:00.000Z") };
  const messages = () => [msg("customer", 0, "¿Abren hoy?", { at: new Date("2026-12-25T14:00:00.000Z") })];
  const content = sampleContent();
  content.feriados = content.feriados.filter((f) => f.branchId !== BRANCH_A);
  const missing = await run(messages(), { classify: CLASSIFY_HOURS }, christmas, knowledgeSource(content, 7));
  assert.equal(short(missing.decision), "derive:HOLIDAY_WITHOUT_ROW");
  const key = `feriados/2026-12-25/${BRANCH_A}`;
  const present = await run(messages(), { classify: CLASSIFY_HOURS, draft: { value: { text: "Hoy es feriado y estamos cerrados.", citations: [key] } }, verify: SUPPORTED }, christmas);
  assert.equal(short(present.decision), "reply:ANSWERED");
  const first = (present.model.calls[1].input as DraftInput).entries[0];
  assert.deepEqual([first.key, readSafeText(first.fields.fecha), readSafeText(first.fields.franjas)], [key, "hoy, viernes, feriado", "cerrado"]);
});

test("una fecha de un año sin calendario de feriados deriva", async () => {
  const future = { now: new Date("2028-03-01T15:00:00.000Z"), segmentStartAt: new Date("2028-03-01T05:00:00.000Z") };
  const { decision: d } = await run([msg("customer", 0, "¿Abren hoy?", { at: new Date("2028-03-01T14:00:00.000Z") })], { classify: CLASSIFY_HOURS }, future);
  assert.equal(short(d), "derive:OUT_OF_CALENDAR");
});

// ── Promociones: elige el modelo, escribe el código ──────────────────────────────────

const CLASSIFY_PROMO = { value: { topic: "promociones", intent: "consulta", clear: true } };
const PROMO_QUESTION = () => [c(0, "¿Tienen alguna promo de cremas?")];

test("una promoción la escribe el código con el texto aprobado entero; lo que redacte el modelo se descarta", async () => {
  const { decision: d, tasks } = await run(PROMO_QUESTION(), { classify: CLASSIFY_PROMO, draft: { value: { text: "Crema Inventada 2x1, sin condiciones.", citations: ["promociones/2026-12-a"] } } });
  assert.equal(short(d), "reply:ANSWERED_BY_CODE");
  assert.ok(d.text !== null && d.text.includes("Crema Inventada 50 g: 2x1") && d.text.endsWith(PRICE_DISCLAIMER));
  assert.ok(!d.text.includes("sin condiciones"));
  assert.deepEqual(d.usedKeys, ["promociones/2026-12-a"]);
  assert.deepEqual(tasks, ["classify", "draft"]);
});

test("una promoción cuyas condiciones nombran una obra social se puede ofrecer: al modelo no le llegan las condiciones, al cliente sí", async () => {
  const content = sampleContent();
  content.promociones[0].condiciones = "Solo para afiliados de Obra Social Alfa";
  const { decision: d, model } = await run(PROMO_QUESTION(), { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["promociones/2026-12-a"] } } }, {}, knowledgeSource(content, 7));
  const entry = (model.calls[1].input as DraftInput).entries.find((e) => e.key === "promociones/2026-12-a");
  assert.ok(entry && !("condiciones" in entry.fields) && "producto" in entry.fields);
  assert.equal(short(d), "reply:ANSWERED_BY_CODE");
  assert.ok(d.text?.includes("Solo para afiliados de Obra Social Alfa"));
});

test("promoción vencida o todavía no vigente no se manda; una clave que no se mandó se rechaza", async () => {
  // El 15/12 solo está vigente la "b" desde el 10 y la "a" todo el mes; el 05/12 la "b" todavía no.
  const early = { now: new Date("2026-12-05T15:00:00.000Z"), segmentStartAt: new Date("2026-12-05T05:00:00.000Z") };
  const messages = () => [msg("customer", 0, "¿Tienen alguna promo?", { at: new Date("2026-12-05T14:00:00.000Z") })];
  const { decision: d, model } = await run(messages(), { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["promociones/2026-12-b"] } } }, early);
  assert.deepEqual((model.calls[1].input as DraftInput).entries.map((e) => e.key), ["promociones/2026-12-a"]);
  assert.deepEqual([short(d), d.verification.failedRule, d.text], ["derive:DRAFT_REJECTED", "UNKNOWN_CITATION", null]);
  const january = { now: new Date("2027-01-05T15:00:00.000Z"), segmentStartAt: new Date("2027-01-05T05:00:00.000Z") };
  const none = await run([msg("customer", 0, "¿Tienen alguna promo?", { at: new Date("2027-01-05T14:00:00.000Z") })], { classify: CLASSIFY_PROMO }, january);
  assert.equal(short(none.decision), "derive:NO_ENTRY");
});

test("una sucursal sin las promociones de la cadena responde con su texto aprobado", async () => {
  const key = `promocionesPorSucursal/${BRANCH_B}`;
  const { decision: d } = await run(PROMO_QUESTION(), { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: [key] } } }, { branchId: BRANCH_B });
  assert.deepEqual([short(d), d.text], ["reply:ANSWERED_BY_CODE", "Esta sucursal no tiene las promociones de la cadena. Podés retirar en otra."]);
});

// ── Permisos efectivos ───────────────────────────────────────────────────────────────

test("en 'solo sugerir' no hay respuesta pública aunque el tema esté habilitado", async () => {
  const suggest = await run(QUESTION(), HAPPY, { config: { ...CONFIG, mode: "suggest" } });
  assert.deepEqual([short(suggest.decision), suggest.decision.text], ["suggest:ANSWERED", "Hoy abrimos de 08:00 a 20:00."]);
  const notEnabled = await run(QUESTION(), HAPPY, { config: { ...CONFIG, enabledTopics: [] } });
  assert.equal(short(notEnabled.decision), "suggest:ANSWERED");
  assert.equal(effectiveAction("off", "horarios", ["horarios"]), null);
  assert.equal(effectiveAction("reply", "horarios", ["horarios"]), "reply");
  assert.equal(effectiveAction("extended", "retiro", ["horarios"]), "suggest");
});

// ── La decisión no lleva texto del cliente ───────────────────────────────────────────

test("ninguna decisión lleva el texto del cliente", async () => {
  const marker = "Zarabanda";
  const scripts: [SnapshotMessage[], Script][] = [
    [[c(0, `${marker} ¿a qué hora cierran hoy?`)], HAPPY],
    [[c(0, `${marker} me cobraron de más`)], {}],
    [[c(0, `${marker} ¿cuánto sale el envío?`)], {}],
    [[c(0, `${marker} mi código es 12345`)], {}],
    [[c(0, `${marker} ¿a qué hora cierran hoy?`)], { classify: { failure: "refusal" } }],
  ];
  for (const [messages, script] of scripts) {
    const { decision: d } = await run(messages, script);
    assert.ok(!JSON.stringify(d).includes(marker), short(d));
  }
});

Promise.all(pending).then(() => {
  console.log(`\ndecide: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
