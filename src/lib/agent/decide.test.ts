/**
 * La decisión del agente de punta a punta, con el modelo guionado y el conocimiento de prueba.
 * Sin red y sin base. Todo inventado.
 *
 *   npx tsx src/lib/agent/decide.test.ts
 */
import assert from "node:assert/strict";
import { decide, effectiveAction, type Decision } from "./core/decide";
import { DEFAULT_PRESCRIPTION_DOMAINS } from "./core/gate-patterns";
import type { ClassifyInput, DraftInput, KnowledgeSource, VerifyInput } from "./core/model";
import type { KnowledgeContent } from "./knowledge/schema";
import { readSafeText } from "./core/pii-filter";
import { revalidate } from "./core/revalidate";
import type { AgentConfig, ConversationSnapshot, MessageAuthor, SnapshotMessage } from "./core/types";
import { INSURER_UNDER_REVIEW_ORDER_TEXT, INSURER_UNDER_REVIEW_TEXT, insurerTexts, programTexts } from "./core/insurer-reply";
import { CLAIM_TEXT as CLAIM_NOTICE_TEXT, HANDOFF_TEXT, claimClosedText } from "./core/handoff";
import { SERVICE_PRODUCT_TEXT } from "./core/service-flow";
import { ASSISTANT_IDENTITY_PREFIX, ASSISTANT_IDENTITY_TEXT } from "./core/tone-rules";
import { asksClinical, COMPOUNDED_TEXT, PAYMENT_RECEIPT_TEXT } from "./core/operator-matters";
import { BRANCH_A, BRANCH_B, BRANCH_DEPOSITO, sampleContent } from "./knowledge/fixture";

const BRANCH_C = "suc-inventada-c";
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
const CONFIG: AgentConfig = { mode: "reply", enabledTopics: ["horarios", "medios_de_pago", "promociones", "obras_sociales", "pedidos_y_pagos"], scopes: [SCOPE], prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS };
function snap(messages: SnapshotMessage[], o: Partial<ConversationSnapshot> = {}): ConversationSnapshot {
  return {
    ref: { ...SCOPE, conversationId: "conv-1" }, status: "open", assignee: { kind: "none" }, labels: [],
    messages, triggerMessageId: messages[messages.length - 1]?.id ?? "no-existe", now: at(60), segmentStartAt: at(-600),
    pending: { unconfirmedAgentSend: false, errorFlagged: false }, masterSwitch: true, config: CONFIG, branchId: BRANCH_A, ...o,
  };
}

const KNOWLEDGE = knowledgeSource(sampleContent(), 7);
/** Nombres inventados; uno ya trae "TKL" adelante, para ver que no se repite. */
const ALL_NAMES: Record<string, string> = { [BRANCH_A]: "Inventada A", [BRANCH_B]: "TKL Inventada B", [BRANCH_C]: "Inventada C", [BRANCH_DEPOSITO]: "Depósito" };
const NAMES = { [BRANCH_A]: ALL_NAMES[BRANCH_A], [BRANCH_B]: ALL_NAMES[BRANCH_B] };
/** Quien llama pasa los nombres de las sucursales que existen: acá, las del conocimiento de la prueba. */
const namesFor = (knowledge: KnowledgeSource | null) => Object.fromEntries(Object.entries(ALL_NAMES).filter(([id]) => knowledge?.allBranchIds.includes(id)));
const PICKUP = { orderMode: "pickup" } as const;
const DELIVERY = { orderMode: "delivery" } as const;
const CLASSIFY_INSURER = { value: { topic: "obras_sociales", intent: "consulta", clear: true } };
const CLASSIFY_PROMO = { value: { topic: "promociones", intent: "consulta", clear: true } };
const ASK_ALFA = () => [c(0, "¿Trabajan con Obra Social Alfa?")];
const HOURS_KEY = `horarios/${BRANCH_A}/2`; // martes
const CLASSIFY_HOURS = { value: { topic: "horarios", intent: "consulta", clear: true } };
const HOURS_ANSWER = { value: { text: "Hoy TKL Inventada A abre de 08:00 a 20:00.", citations: ["e1"] } };
const SUPPORTED = { value: { supported: true } };
const HAPPY: Script = { classify: CLASSIFY_HOURS, draft: HOURS_ANSWER, verify: SUPPORTED };
const QUESTION = () => [c(0, "Hola, ¿a qué hora cierran hoy?")];
// El horario lo escribe siempre el código (16/12). Lo que redacta el modelo, con sus controles, se prueba con los medios de pago.
const CLASSIFY_PAY = { value: { topic: "medios_de_pago", intent: "consulta", clear: true } };
const PAY_ANSWER = { value: { text: "Aceptamos tarjeta de débito.", citations: ["e1"] } };
const PAY: Script = { classify: CLASSIFY_PAY, draft: PAY_ANSWER, verify: { value: { supported: true } } };
const PAY_QUESTION = () => [c(0, "Hola, ¿aceptan tarjeta de débito?")];
const PAY_KEY = (() => { const r = KNOWLEDGE.select("medios_de_pago", BRANCH_A, new Date(T0)); return r.ok ? r.entries[0].key : ""; })();

async function run(messages: SnapshotMessage[], script: Script, o: Partial<ConversationSnapshot> = {}, knowledge: KnowledgeSource | null = KNOWLEDGE) {
  const model = scriptedModel(script);
  const decision = await decide(snap(messages, o), { model, knowledge, branchNames: namesFor(knowledge) });
  return { decision, model, tasks: model.calls.map((call) => call.task) };
}
const short = (d: Decision) => `${d.action}:${d.reason}`;

// ── Tono e identidad ─────────────────────────────────────────────────────────────────

test("identidad · mezclada con otra consulta: el código antepone qué es a la respuesta del modelo", async () => {
  const answer = "Aceptamos tarjeta de débito.";
  assert.equal(ASSISTANT_IDENTITY_PREFIX, "Soy el asistente de TKL.");
  for (const messages of [
    [c(0, "¿Sos un bot? ¿Aceptan tarjeta de débito?")], [c(0, "¿Aceptan tarjeta de débito?"), c(1, "¿Sos un bot?")], [c(0, "¿Hablo con una persona?"), c(1, "¿Aceptan tarjeta de débito?")],
    [c(0, "Hola, antes que nada quería saber si estoy hablando con una persona o con una máquina, y después si me pueden decir si aceptan tarjeta de débito")],
  ]) {
    const { decision: d, tasks } = await run(messages, PAY);
    assert.deepEqual([short(d), d.text, d.usedKeys, d.verification.secondReading], ["reply:ANSWERED", `Soy el asistente de TKL. ${answer}`, [PAY_KEY], "supported"], messages[0].text ?? "");
    assert.deepEqual(tasks, ["classify", "draft", "verify"]);
  }
  // Sin la pregunta no se antepone nada, y una pregunta ya contestada no cuenta.
  assert.equal((await run(PAY_QUESTION(), PAY)).decision.text, answer);
  const answered = await run([c(0, "¿Sos un bot?"), msg("agent", 1, ASSISTANT_IDENTITY_TEXT), c(2, "¿Aceptan tarjeta de débito?")], PAY);
  assert.equal(answered.decision.text, answer);
  // Lo que se revisa es lo que redactó el modelo: si no pasa, no sale nada, tampoco la frase del código.
  const rejected = await run([c(0, "¿Sos un bot? ¿Aceptan tarjeta de débito?")], { ...PAY, draft: { value: { text: "Soy una persona. Aceptamos tarjeta de débito.", citations: ["e1"] } } });
  assert.deepEqual([short(rejected.decision), rejected.decision.text], ["derive:DRAFT_REJECTED", null]);
  // Si el modelo ya lo dijo, no se repite.
  const said = await run([c(0, "¿Sos un bot? ¿Aceptan tarjeta de débito?")], { ...PAY, draft: { value: { text: "Soy el asistente de TKL. Aceptamos tarjeta de débito.", citations: ["e1"] } } });
  assert.equal(said.decision.text, "Soy el asistente de TKL. Aceptamos tarjeta de débito.");
  // Con un espacio de más no se duplica.
  const spaced = await run([c(0, "¿Sos un bot? ¿Aceptan tarjeta de débito?")], { ...PAY, draft: { value: { text: "Soy  el asistente de TKL. Aceptamos tarjeta de débito.", citations: ["e1"] } } });
  assert.equal(spaced.decision.text, "Soy  el asistente de TKL. Aceptamos tarjeta de débito.");
  // Negarlo, o decir que es la operadora, no sale.
  for (const text of ["No soy el asistente de TKL. Aceptamos tarjeta de débito.", "Soy la operadora de la farmacia. Aceptamos tarjeta de débito."]) {
    const d = (await run([c(0, "¿Sos un bot? ¿Aceptan tarjeta de débito?")], { ...PAY, draft: { value: { text, citations: ["e1"] } } })).decision;
    assert.deepEqual([short(d), d.text, d.verification.failedRule], ["derive:DRAFT_REJECTED", null, "IDENTITY_CLAIM"], text);
  }
  // Una segunda consulta de una palabra no se pierde: no es solo la pregunta.
  assert.equal(short((await run([c(0, "¿Sos un bot? ¿Tarjetas?")], PAY)).decision), "reply:ANSWERED");
  // El largo de lo que redacta el modelo se mide sin la frase del código.
  const long = `Aceptamos tarjeta de débito.${" Te esperamos.".repeat(18)}`;
  const atLimit = await run([c(0, "¿Sos un bot? ¿Aceptan tarjeta de débito?")], { ...PAY, draft: { value: { text: long, citations: ["e1"] } } });
  assert.ok(long.length > 250 && long.length <= 300);
  assert.equal(atLimit.decision.text, `Soy el asistente de TKL. ${long}`);
});

test("tono · una respuesta con una frase que no va, o con dos preguntas, no se envía: deriva", async () => {
  for (const [text, rule] of [
    ["Estimado cliente, aceptamos tarjeta de débito.", "TONE_PHRASE"], ["Según el sistema, aceptamos tarjeta de débito.", "TONE_PHRASE"],
    ["Soy una persona. Aceptamos tarjeta de débito.", "IDENTITY_CLAIM"], ["¿Venís hoy? ¿Te lo guardo? Aceptamos tarjeta de débito.", "MULTIPLE_QUESTIONS"],
  ] as const) {
    const { decision: d, tasks } = await run(PAY_QUESTION(), { ...PAY, draft: { value: { text, citations: ["e1"] } } });
    assert.deepEqual([short(d), d.text, d.needsHuman, d.verification.failedRule], ["derive:DRAFT_REJECTED", null, true, rule], text);
    // No llega a la segunda lectura.
    assert.deepEqual(tasks, ["classify", "draft"]);
  }
});

test("identidad · '¿sos un bot?' se responde con el texto fijo, sin llamar al modelo", async () => {
  for (const text of ["¿Sos un bot?", "Hola, ¿hablo con una persona?", "Disculpe, ¿usted es una persona o una máquina?"]) {
    const { decision: d, tasks } = await run([c(0, text)], HAPPY);
    assert.deepEqual([short(d), d.text, d.template, d.topic, d.needsHuman], ["reply:IDENTITY_QUESTION", ASSISTANT_IDENTITY_TEXT, "ASSISTANT_IDENTITY", null, false], text);
    assert.deepEqual([tasks, d.usedKeys], [[], []]);
  }
  // Un saludo antes no cambia nada.
  const greeted = await run([c(0, "Hola"), c(1, "¿Sos un robot?")], HAPPY);
  assert.equal(short(greeted.decision), "reply:IDENTITY_QUESTION");
  // Tampoco hace falta el conocimiento ni la sucursal.
  const bare = await run([c(0, "¿Sos un bot?")], HAPPY, { branchId: null }, null);
  assert.equal(short(bare.decision), "reply:IDENTITY_QUESTION");
});

test("identidad · en 'solo sugerir', o sin ningún tema habilitado, queda como sugerencia", async () => {
  const suggest = await run([c(0, "¿Sos un bot?")], HAPPY, { config: { ...CONFIG, mode: "suggest" } });
  assert.deepEqual([short(suggest.decision), suggest.decision.text], ["suggest:IDENTITY_QUESTION", ASSISTANT_IDENTITY_TEXT]);
  const noTopics = await run([c(0, "¿Sos un bot?")], HAPPY, { config: { ...CONFIG, enabledTopics: [] } });
  assert.equal(short(noTopics.decision), "suggest:IDENTITY_QUESTION");
  const extended = await run([c(0, "¿Sos un bot?")], HAPPY, { config: { ...CONFIG, mode: "extended" } });
  assert.equal(short(extended.decision), "reply:IDENTITY_QUESTION");
});

test("identidad · junto con una consulta que responde el código, la frase también va adelante", async () => {
  const insurer = await run([c(0, "¿Sos un bot? ¿Trabajan con Obra Social Alfa?")], { classify: CLASSIFY_INSURER });
  assert.deepEqual([short(insurer.decision), insurer.decision.text], ["reply:INSURER_ACCEPTED", "Soy el asistente de TKL. Sí, en TKL Inventada A trabajamos con Obra Social Alfa, como en todas nuestras sucursales."]);
  const promo = await run([c(0, "¿Hablo con una persona? ¿Tienen alguna promo de cremas?")], { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e1"] } } });
  assert.equal(short(promo.decision), "reply:ANSWERED_BY_CODE");
  assert.ok(promo.decision.text!.startsWith("Soy el asistente de TKL. Este mes Crema Inventada 50 g está 2x1"));
  // Sin la pregunta, nada adelante.
  assert.equal((await run([c(0, "¿Trabajan con Obra Social Alfa?")], { classify: CLASSIFY_INSURER })).decision.text, "Sí, en TKL Inventada A trabajamos con Obra Social Alfa, como en todas nuestras sucursales.");
});

test("identidad · una obra social ya contestada no frena la pregunta por quién atiende", async () => {
  const { decision: d, tasks } = await run([c(0, "¿Trabajan con Obra Social Alfa?"), msg("agent", 1, "Sí, trabajamos con Obra Social Alfa en todas nuestras sucursales."), c(2, "¿Sos un bot?")], HAPPY);
  assert.deepEqual([short(d), d.text, tasks.length], ["reply:IDENTITY_QUESTION", ASSISTANT_IDENTITY_TEXT, 0]);
  // Si la pregunta nombra una obra social, no es solo la pregunta: sigue el camino de la obra social, con la frase adelante.
  const named = await run([c(0, "¿Sos un bot? ¿Trabajan con Obra Social Alfa?")], { classify: CLASSIFY_INSURER });
  assert.deepEqual([short(named.decision), named.decision.text], ["reply:INSURER_ACCEPTED", "Soy el asistente de TKL. Sí, en TKL Inventada A trabajamos con Obra Social Alfa, como en todas nuestras sucursales."]);
});

test("identidad · las compuertas van antes, y con otra consulta en el medio sigue el camino normal", async () => {
  // Un reclamo deriva aunque después pregunte si es un bot.
  const claim = await run([c(0, "Me llegó el pedido equivocado, quiero hacer un reclamo"), c(1, "¿Sos un bot?")], HAPPY);
  assert.deepEqual([claim.decision.action, claim.decision.reason, claim.decision.text], ["derive", "CLAIM", null]);
  // Dos mensajes sin contestar: la consulta de horarios y la pregunta. No es solo la pregunta.
  const both = await run([c(0, "¿A qué hora cierran hoy?"), c(1, "¿Sos un bot?")], HAPPY);
  assert.equal(short(both.decision), "reply:ANSWERED_BY_CODE");
  const bothReversed = await run([c(0, "¿Sos un bot?"), c(1, "¿A qué hora cierran hoy?")], HAPPY);
  assert.equal(short(bothReversed.decision), "reply:ANSWERED_BY_CODE");
  // Pedir una persona no es preguntar quién atiende.
  const asks = await run([c(0, "Quiero hablar con una persona")], { classify: { value: { topic: null, intent: "otro", clear: false } } });
  assert.equal(short(asks.decision), "derive:NO_CLEAR_TOPIC");
  // Una pregunta ya contestada por el agente no se vuelve a contestar.
  const answered = await run([c(0, "¿Sos un bot?"), msg("agent", 1, ASSISTANT_IDENTITY_TEXT), c(2, "¿A qué hora cierran hoy?")], HAPPY);
  assert.equal(short(answered.decision), "reply:ANSWERED_BY_CODE");
});

// ── El camino completo ───────────────────────────────────────────────────────────────

test("una consulta que redacta el modelo se responde, con su cita, su versión y el uso del modelo", async () => {
  const { decision: d, tasks } = await run(PAY_QUESTION(), PAY);
  assert.equal(short(d), "reply:ANSWERED");
  assert.equal(d.text, "Aceptamos tarjeta de débito.");
  assert.deepEqual(d.usedKeys, [PAY_KEY]);
  assert.equal(d.knowledgeVersion, 7);
  assert.deepEqual([d.topic, d.intent, d.gate, d.needsHuman], ["medios_de_pago", "consulta", null, false]);
  assert.deepEqual(d.verification, { failedRule: null, secondReading: "supported" });
  assert.deepEqual(tasks, ["classify", "draft", "verify"]);
  assert.deepEqual(d.modelUsage.map((u) => u.task), ["classify", "draft", "verify"]);
  assert.equal(d.branchId, BRANCH_A);
});

test("el horario sale de las filas de esa sucursal y esa fecha, sin pasar por el modelo que redacta (16/12)", async () => {
  const a = await run(QUESTION(), { classify: CLASSIFY_HOURS });
  assert.deepEqual([short(a.decision), a.decision.template, a.decision.text, a.decision.usedKeys, a.tasks, a.decision.usedBranchNames],
    ["reply:ANSWERED_BY_CODE", "HOURS", "Hoy TKL Inventada A abre de 8 a 20.", [HOURS_KEY], ["classify"], { [BRANCH_A]: "Inventada A" }]);
  const b = await run(QUESTION(), { classify: CLASSIFY_HOURS }, { branchId: BRANCH_B });
  assert.deepEqual([b.decision.text, b.decision.usedKeys], ["Hoy TKL Inventada B abre de 9 a 13.", [`horarios/${BRANCH_B}/2`]]);
  // El domingo de la sucursal B no tiene fila: no se contesta con otro día.
  const sunday = await run([c(0, "¿Abren el domingo?")], { classify: CLASSIFY_HOURS }, { branchId: BRANCH_B });
  assert.deepEqual([short(sunday.decision), sunday.decision.text], ["derive:NO_ENTRY", null]);
});

test("una cita de la otra sucursal no respalda nada: no se mandó", async () => {
  const { decision: d, tasks } = await run(PAY_QUESTION(), { ...PAY, draft: { value: { text: "Hoy TKL Inventada A abre de 09:00 a 13:00.", citations: [`horarios/${BRANCH_B}/2`] } } });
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
  assert.deepEqual([short(d), d.gate, d.needsHuman, tasks.length], ["derive:SHIPPING_COST", 14, true, 0]);
  // El motivo es el de la última consulta de envío: el costo (o si llegan, que es la misma consulta), o cuándo.
  const why = async (...texts: string[]) => (await run(texts.map((t, i) => c(i, t)), {})).decision.reason;
  assert.deepEqual([await why("¿Hacen envíos?"), await why("¿Hacen envíos?", "¿Cuánto cuesta el delivery?"), await why("¿Cuánto cuesta el delivery?", "¿Llegan hasta Barrio Imaginario?")], ["SHIPPING_COST", "SHIPPING_COST", "SHIPPING_COST"]);
  // "Envío en curso" es solo de un pedido ya hecho (17/12).
  assert.deepEqual([await why("¿Cuándo llega mi pedido?"), await why("¿Cuándo llega mi pedido?", "¿Cuánto sale el envío?"), await why("¿En cuánto entregan?")], ["SHIPPING_IN_PROGRESS", "SHIPPING_COST", "SHIPPING_QUERY"]);
  for (const texts of [["¿El envío a domicilio cuánto sale?"], ["¿Hacen envíos?", "¿Y cuánto sale?"], ["¿Cuánto sale el envío a Barrio Imaginario?"], ["¿El envío es gratis?"], ["costo del envío"]]) assert.equal(await why(...texts), "SHIPPING_COST", texts.join(" | "));
  // El precio que pregunta es el de un producto.
  assert.equal(await why("¿Aplican vacunas a domicilio?", "¿Cuánto sale el ibuprofeno?"), "SHIPPING_QUERY");
});

test("14 · 'quiero X a domicilio' frena la respuesta al cliente y deja armar el resumen interno", async () => {
  const loose = await run([c(0, "Quiero un ibuprofeno 600 a domicilio")], {});
  assert.deepEqual([short(loose.decision), loose.decision.gate, loose.tasks.length], ["derive:SHIPPING_QUERY", 14, 0]);
  // No dice que haya un pedido (eso es del 7b): dice que esta decisión no frena su resumen.
  assert.deepEqual([loose.decision.orderSummaryAllowed, loose.decision.orderSummary], [true, null]);
  const unknownSegment = await run([c(0, "Quiero un ibuprofeno 600 a domicilio")], {}, { segmentStartAt: null });
  assert.equal(unknownSegment.decision.orderSummaryAllowed, false);
  // Por el menú, el pedido cerrado tiene su resumen atado al mensaje de cierre.
  const closing = msg("bot", 3, "✅ ¡Listo! En breve te atiende una persona");
  const menu = await run([c(0, "Pedir medicamentos"), c(1, "Quiero un ibuprofeno 600 a domicilio"), closing], {});
  assert.deepEqual([short(menu.decision), menu.decision.gate, menu.tasks.length], ["silent:ORDER_FLOW_CLOSED", 11, 0]);
  assert.deepEqual(menu.decision.orderSummary, { closingMessageId: closing.id });
});

test("15 · una obra social que no está en la lista deriva con el aviso de revisión, sin modelo", async () => {
  const { decision: d, tasks } = await run([c(0, "¿Trabajan con la obra social Mutual de la Nube?")], {});
  assert.deepEqual([short(d), d.gate, d.template, d.needsHuman, tasks.length], ["derive:INSURER_NOT_LISTED", 15, "INSURER_UNDER_REVIEW", true, 0]);
  // Una consulta sin pedido: el texto aprobado para la consulta.
  assert.equal(d.text, "Gracias por tu consulta. Vamos a revisar si podemos atender tu obra social y te respondemos a la brevedad.");
  assert.equal(d.text, INSURER_UNDER_REVIEW_TEXT);
});

test("15 · el aviso de revisión no se repite si ya está en la conversación: deriva sin texto", async () => {
  const ask = c(0, "¿Trabajan con la obra social Mutual de la Nube?");
  for (const notice of [INSURER_UNDER_REVIEW_TEXT, INSURER_UNDER_REVIEW_ORDER_TEXT]) {
    // Ya se mandó, y el cliente pregunta otra cosa o lo mismo.
    for (const next of ["¿Sos un bot?", "¿Y entonces?", "¿Trabajan con la obra social Mutual de la Nube?"]) {
      const { decision: d } = await run([ask, msg("agent", 1, notice), c(2, next)], {});
      assert.deepEqual([short(d), d.gate, d.text, d.needsHuman], ["derive:INSURER_NOT_LISTED", 15, null, true], next);
    }
  }
  // Tampoco después de una reapertura: lo nombró en el tramo anterior y ya tuvo su aviso.
  const reopened = await run([msg("customer", -700, "¿Aceptan el bono Zeta?"), msg("agent", -699, INSURER_UNDER_REVIEW_TEXT), c(0, "¿A qué hora cierran hoy?")], HAPPY);
  assert.deepEqual([short(reopened.decision), reopened.decision.text], ["derive:INSURER_NOT_LISTED", null]);
  // Con la pregunta por quién atiende en el mismo mensaje, la frase va adelante; y así tampoco se repite.
  const identity = await run([c(0, "¿Sos un bot? ¿Aceptan el bono Zeta?")], {});
  assert.deepEqual([short(identity.decision), identity.decision.text], ["derive:INSURER_NOT_LISTED", `Soy el asistente de TKL. ${INSURER_UNDER_REVIEW_TEXT}`]);
  const repeated = await run([c(0, "¿Sos un bot? ¿Aceptan el bono Zeta?"), msg("agent", 1, `Soy el asistente de TKL. ${INSURER_UNDER_REVIEW_TEXT}`), c(2, "¿Y entonces?")], {});
  assert.deepEqual([short(repeated.decision), repeated.decision.text], ["derive:INSURER_NOT_LISTED", null]);
  // Otro mensaje del agente no es el aviso.
  const other = await run([c(-5, "Hola"), msg("agent", -4, "Hola, ¿en qué te ayudamos?"), ask], {});
  assert.equal(other.decision.text, INSURER_UNDER_REVIEW_TEXT);
});

test("un pedido siempre termina en manos de una persona: si el cliente está pidiendo, la respuesta sale y la conversación queda marcada", async () => {
  const promo = { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e1"] } } };
  const insurer = { classify: CLASSIFY_INSURER };
  const cases: [string, SnapshotMessage[], Script, Partial<ConversationSnapshot>, string, boolean][] = [
    // Eligió retiro o envío en el menú.
    ["obra social, retiro", [c(0, "¿Trabajan con Obra Social Alfa?")], insurer, PICKUP, "reply:INSURER_ACCEPTED", true],
    ["obra social, envío", [c(0, "¿Trabajan con Obra Social Alfa?")], insurer, { orderMode: "delivery" }, "reply:INSURER_ACCEPTED", true],
    ["programa, retiro", [c(0, "¿Trabajan con Programa Gamma?")], insurer, PICKUP, "reply:PROGRAM_ACCEPTED", true],
    ["programa, envío", [c(0, "¿Trabajan con Programa Gamma?")], insurer, { orderMode: "delivery" }, "reply:PROGRAM_ACCEPTED", true],
    ["horario, retiro", [c(0, "¿A qué hora cierran hoy?")], HAPPY, PICKUP, "reply:ANSWERED_BY_CODE", true],
    ["promoción, retiro", [c(0, "¿Tienen alguna promo de cremas?")], promo, PICKUP, "reply:ANSWERED_BY_CODE", true],
    ["quién atiende, retiro", [c(0, "¿Sos un bot?")], {}, PICKUP, "reply:IDENTITY_QUESTION", true],
    // Escribió el pedido, sin pasar por el menú.
    ["programa, pedido escrito", [c(0, "Quiero una crema hidratante. ¿Trabajan con Programa Gamma?")], insurer, {}, "reply:PROGRAM_ACCEPTED", true],
    ["horario, pedido escrito", [c(0, "Quiero una crema hidratante. ¿A qué hora cierran hoy?")], HAPPY, {}, "reply:ANSWERED_BY_CODE", true],
    ["programa, pedido con 'guardame'", [c(0, "Guardame una crema, ¿trabajan con Programa Gamma?")], insurer, {}, "reply:PROGRAM_ACCEPTED", true],
    // El pedido quedó unos mensajes atrás, ya con una respuesta en el medio.
    ["programa, pedido de varios mensajes", [c(0, "Quiero una crema"), msg("agent", 1, "¿Cuál crema querés?"), c(2, "La hidratante. ¿Trabajan con Programa Gamma?")], insurer, {}, "reply:PROGRAM_ACCEPTED", true],
    // Entró al pedido por el menú y todavía no eligió cómo lo recibe.
    ["programa, pedido por el menú", [c(0, "Pedir medicamentos"), msg("bot", 1, "¿Qué necesitás?"), c(2, "¿Trabajan con Programa Gamma?")], insurer, {}, "reply:PROGRAM_ACCEPTED", true],
    // Una consulta sin pedido no hace falta marcarla.
    ["obra social, consulta", [c(0, "¿Trabajan con Obra Social Alfa?")], insurer, {}, "reply:INSURER_ACCEPTED", false],
    ["programa, consulta", [c(0, "¿Trabajan con Programa Gamma?")], insurer, {}, "reply:PROGRAM_ACCEPTED", false],
    ["horario, consulta", [c(0, "¿A qué hora cierran hoy?")], HAPPY, {}, "reply:ANSWERED_BY_CODE", false],
    ["promoción, consulta", [c(0, "¿Tienen alguna promo de cremas?")], promo, {}, "reply:ANSWERED_BY_CODE", false],
    ["quién atiende, consulta", [c(0, "¿Sos un bot?")], {}, {}, "reply:IDENTITY_QUESTION", false],
  ];
  for (const [name, messages, script, o, outcome, needsHuman] of cases) {
    const { decision: d } = await run(messages, script, o, withProgram());
    assert.deepEqual([short(d), d.needsHuman, d.text !== null], [outcome, needsHuman, true], name);
  }
});

test("si lo último que hay es la respuesta del agente, no hay nada que contestar: no responde otra vez", async () => {
  const { decision: d, tasks } = await run([c(0, "¿A qué hora cierran hoy?"), msg("agent", 1, "Hoy TKL Inventada A abre de 08:00 a 20:00.")], HAPPY);
  assert.deepEqual([short(d), d.text, d.needsHuman, tasks], ["silent:NO_CUSTOMER_MESSAGE", null, false, []]);
  // Con un mensaje nuevo del cliente, sí.
  assert.equal(short((await run([c(0, "¿A qué hora cierran hoy?"), msg("agent", 1, "Hoy TKL Inventada A abre de 08:00 a 20:00."), c(2, "¿Y mañana a qué hora abren?")], HAPPY)).decision), "reply:ANSWERED_BY_CODE");
});

test("15 · un bono o programa fuera de la lista: el mismo aviso que una obra social, y deriva", async () => {
  for (const text of ["¿Trabajan con el bono Zeta?", "Tengo el programa de descuentos Zeta, ¿lo toman?", "tengo un bono del laboratorio zeta"]) {
    const { decision: d, tasks } = await run([c(0, text)], {}, {}, withProgram());
    assert.deepEqual([short(d), d.gate, d.text, d.needsHuman, tasks], ["derive:INSURER_NOT_LISTED", 15, INSURER_UNDER_REVIEW_TEXT, true, []], text);
    const order = await run([c(0, text)], {}, PICKUP, withProgram());
    assert.deepEqual([short(order.decision), order.decision.text], ["derive:INSURER_NOT_LISTED", INSURER_UNDER_REVIEW_ORDER_TEXT], text);
  }
  const written = await run([c(0, "Quiero una crema hidratante con el bono Zeta")], {}, {}, withProgram());
  assert.deepEqual([short(written.decision), written.decision.text], ["derive:INSURER_NOT_LISTED", INSURER_UNDER_REVIEW_ORDER_TEXT]);
  // Uno que sí está en la lista se confirma, también dicho con "bono" adelante.
  assert.equal(short((await run([c(0, "¿Trabajan con el bono del Programa Gamma?")], { classify: CLASSIFY_INSURER }, {}, withProgram())).decision), "reply:PROGRAM_ACCEPTED");
  // Sin un nombre no hay aviso: sigue el camino normal.
  for (const text of ["¿Tienen programa de puntos?", "¿Tienen algún programa de descuentos?"]) {
    assert.notEqual((await run([c(0, text)], HAPPY, {}, withProgram())).decision.reason, "INSURER_NOT_LISTED", text);
  }
});

test("15 · fuera de la lista y haciendo un pedido: el aviso agradece el pedido, y deriva igual", async () => {
  const ORDER = "Gracias por tu pedido. Vamos a revisar si podemos atender tu obra social y te respondemos a la brevedad.";
  assert.equal(INSURER_UNDER_REVIEW_ORDER_TEXT, ORDER);
  const ask = "¿Trabajan con la obra social Mutual de la Nube?";
  const closing = msg("bot", 3, "✅ ¡Listo! En breve te atiende una persona");
  const cases: [string, SnapshotMessage[], Partial<ConversationSnapshot>][] = [
    // Ya eligió retiro o envío.
    ["retiro", [c(0, ask)], PICKUP], ["envío", [c(0, ask)], DELIVERY],
    // Pide un producto en el mismo mensaje, o en uno anterior sin contestar.
    ["pedido en el mensaje", [c(0, "Quiero una crema hidratante. Tengo la obra social Mutual de la Nube")], {}],
    ["pedido antes", [c(0, "Quiero un ibuprofeno 600"), c(1, ask)], {}],
    // Entró al pedido por el menú en este tramo.
    ["pedido por el menú", [c(0, "Pedir medicamentos"), c(1, "una crema"), closing, c(5, ask)], {}],
  ];
  for (const [name, messages, o] of cases) {
    const { decision: d, tasks } = await run(messages, {}, o);
    assert.deepEqual([short(d), d.gate, d.template, d.text, d.needsHuman, tasks.length], ["derive:INSURER_NOT_LISTED", 15, "INSURER_UNDER_REVIEW_ORDER", ORDER, true, 0], name);
  }
  // Nombrar un producto sin pedirlo sigue siendo una consulta.
  for (const text of ["Quiero saber si trabajan con la obra social Mutual de la Nube", "¿Puedo comprar una crema con la obra social Mutual de la Nube?"]) {
    const { decision: d } = await run([c(0, text)], {});
    assert.deepEqual([short(d), d.template, d.text], ["derive:INSURER_NOT_LISTED", "INSURER_UNDER_REVIEW", INSURER_UNDER_REVIEW_TEXT], text);
  }
  // Sin permiso para responder el tema, deriva sin texto, también con pedido.
  const silent = await run([c(0, ask)], {}, { ...PICKUP, config: { ...CONFIG, mode: "suggest" as const } });
  assert.deepEqual([short(silent.decision), silent.decision.template, silent.decision.text], ["derive:INSURER_NOT_LISTED", "INSURER_UNDER_REVIEW_ORDER", null]);
});

// ── Programas de descuento de un laboratorio ─────────────────────────────────────────

/** Un programa inventado, cargado en la lista de obras sociales. `only`: las sucursales que lo tienen. */
function withProgram(only: string[] = [BRANCH_A, BRANCH_B], row: Partial<KnowledgeContent["obrasSociales"][number]> = {}) {
  const content = sampleContent();
  content.obrasSociales.push({ id: "prog-gamma", nombre: "Programa Gamma", estado: "se_trabaja", nota: "Descuento del 40%", ...row });
  const id = row.id ?? "prog-gamma";
  for (const branchId of [BRANCH_A, BRANCH_B]) content.obrasSocialesManual.push({ branchId, obraSocialId: id, seTrabaja: only.includes(branchId) });
  return knowledgeSource(content, 7);
}
const PROGRAM_TEXT = "Sí, trabajamos con Programa Gamma. Al armar tu pedido validamos el descuento y te lo confirmamos.";
const ASK_PROGRAM = () => [c(0, "¿Trabajan con Programa Gamma?")];

test("programa · se confirma con su texto, sin sucursal y sin porcentaje, en retiro, envío o consulta", async () => {
  assert.equal(programTexts.accepted("Programa Gamma"), PROGRAM_TEXT);
  for (const o of [{}, PICKUP, DELIVERY, { ...PICKUP, branchId: BRANCH_B }]) {
    const { decision: d, tasks } = await run(ASK_PROGRAM(), { classify: CLASSIFY_INSURER }, o, withProgram());
    assert.deepEqual([short(d), d.template, d.text, d.topic, tasks], ["reply:PROGRAM_ACCEPTED", "PROGRAM_ACCEPTED", PROGRAM_TEXT, "obras_sociales", ["classify"]], JSON.stringify(o));
    // No nombra sucursales ni dice "todas": no depende de sus nombres.
    assert.deepEqual([d.usedBranchNames, d.branchSet], [{}, null]);
    // Ni el porcentaje ni la nota para el operador.
    assert.equal(/\p{Nd}|%/u.test(d.text ?? ""), false);
  }
});

test("programa · no hace falta saber si es retiro o envío: se confirma, igual que una obra social sin modalidad", async () => {
  const messages = () => [c(0, "¿A qué hora cierran?"), msg("agent", 1, "Hoy TKL Inventada A abre de 08:00 a 20:00."), c(2, "¿Y trabajan con Programa Gamma?")];
  const program = await run(messages(), { classify: CLASSIFY_INSURER }, {}, withProgram());
  assert.deepEqual([short(program.decision), program.decision.text], ["reply:PROGRAM_ACCEPTED", PROGRAM_TEXT]);
  const insurer = await run([c(0, "¿A qué hora cierran?"), msg("agent", 1, "Hoy TKL Inventada A abre de 08:00 a 20:00."), c(2, "¿Y trabajan con Obra Social Alfa?")], { classify: CLASSIFY_INSURER }, {}, withProgram());
  assert.equal(short(insurer.decision), "reply:INSURER_ACCEPTED");
});

test("programa · si la sucursal de retiro no lo tiene, se ofrecen las otras; suspendido o sin ninguna, deriva", async () => {
  const onlyB = withProgram([BRANCH_B]);
  const other = await run(ASK_PROGRAM(), { classify: CLASSIFY_INSURER }, PICKUP, onlyB);
  assert.deepEqual([short(other.decision), other.decision.template, other.decision.text],
    ["reply:INSURER_OTHER_BRANCHES", "INSURER_OTHER_BRANCHES", "Con Programa Gamma podés retirar en TKL Inventada B. ¿Te queda cómodo?"]);
  // En una consulta, si no están todas, dice en cuáles.
  const some = await run(ASK_PROGRAM(), { classify: CLASSIFY_INSURER }, {}, onlyB);
  assert.deepEqual([short(some.decision), some.decision.text, some.decision.usedBranchNames],
    ["reply:PROGRAM_ACCEPTED", "Sí, trabajamos con Programa Gamma en TKL Inventada B. Al armar tu pedido validamos el descuento y te lo confirmamos.", { [BRANCH_B]: "TKL Inventada B" }]);
  for (const knowledge of [withProgram([]), withProgram([BRANCH_A, BRANCH_B], { estado: "suspendida" })]) {
    const { decision: d, tasks } = await run(ASK_PROGRAM(), { classify: CLASSIFY_INSURER }, PICKUP, knowledge);
    assert.deepEqual([short(d), d.gate, d.text, d.needsHuman, tasks.length], ["derive:INSURER_NOT_ACCEPTED", 15, null, true, 0]);
  }
});

test("programa · lo dice la columna 'tipo'; sin ella, el prefijo del identificador", async () => {
  const kind = (k: KnowledgeSource, id: string) => k.insurers.find((i) => i.id === id)?.kind;
  assert.deepEqual([kind(withProgram(), "prog-gamma"), kind(withProgram(), "os-alfa")], ["programa", "obra_social"]);
  // Con la columna, el identificador no importa.
  const byColumn = withProgram([BRANCH_A, BRANCH_B], { id: "lab-gamma", tipo: "programa" });
  assert.equal(kind(byColumn, "lab-gamma"), "programa");
  assert.equal((await run(ASK_PROGRAM(), { classify: CLASSIFY_INSURER }, PICKUP, byColumn)).decision.text, PROGRAM_TEXT);
  // Y manda sobre el prefijo: una obra social cuyo identificador empieza con prog- se trata como obra social.
  const insurer = withProgram([BRANCH_A, BRANCH_B], { tipo: "obra_social" });
  assert.equal(kind(insurer, "prog-gamma"), "obra_social");
  assert.equal((await run(ASK_PROGRAM(), { classify: CLASSIFY_INSURER }, PICKUP, insurer)).decision.text, insurerTexts.pickup("Inventada A", "Programa Gamma"));
});

test("programa · preguntar por el descuento no trae una promoción ajena: responde el texto del programa", async () => {
  // El modelo lo pone en promociones; el cliente nombró un programa.
  const { decision: d, tasks } = await run([c(0, "¿Qué descuento tengo con Programa Gamma?")], { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e1"] } } }, {}, withProgram());
  assert.deepEqual([short(d), d.topic, d.text, tasks], ["reply:PROGRAM_ACCEPTED", "obras_sociales", PROGRAM_TEXT, ["classify"]]);
  // Solo si el mensaje es esa pregunta y nada más. Con otra frase al lado no se sabe cuál de las dos
  // cosas pide: ni el texto del programa ni una oferta. Deriva.
  for (const text of ["No tengo Programa Gamma. ¿Qué promociones tienen en cremas?", "Tengo Programa Gamma. ¿Qué descuento me hacen?", "No tengo Programa Gamma, ¿qué promociones tienen en cremas?", "Sin Programa Gamma qué descuento hay"]) {
    const mixed = await run([c(0, text)], { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e1"] } } }, {}, withProgram());
    assert.deepEqual([short(mixed.decision), mixed.decision.text, mixed.tasks], ["derive:TOPIC_NOT_DRAFTED", null, ["classify"]], text);
  }
  // Un saludo adelante no es otra frase.
  const greeted = await run([c(0, "Hola. ¿Qué descuento tengo con Programa Gamma?")], { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e1"] } } }, {}, withProgram());
  assert.deepEqual([short(greeted.decision), greeted.decision.text], ["reply:PROGRAM_ACCEPTED", PROGRAM_TEXT]);
  // Con una obra social no cambia nada: una consulta de promociones sigue siéndolo.
  const insurer = await run([c(0, "Tengo Obra Social Alfa, ¿qué promos tienen?")], { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e1"] } } }, PICKUP, withProgram());
  assert.equal(short(insurer.decision), "reply:ANSWERED_BY_CODE");
});

test("programa · el nombre de la planilla se confirma tal cual, aunque diga 'descuento'", async () => {
  for (const nombre of ["Bonos Gamma Descuento", "Programa de descuentos Gamma", "Bonos de descuento Gamma", "Programa Gamma 40"]) {
    const knowledge = withProgram([BRANCH_A, BRANCH_B], { nombre });
    const { decision: d } = await run([c(0, `¿Trabajan con ${nombre}?`)], { classify: CLASSIFY_INSURER }, PICKUP, knowledge);
    assert.deepEqual([short(d), d.text], ["reply:PROGRAM_ACCEPTED", `Sí, trabajamos con ${nombre}. Al armar tu pedido validamos el descuento y te lo confirmamos.`], nombre);
  }
});

test("programa · si el cliente escribe de cuánto es el descuento, no se confirma: deriva sin texto y sin llamar al modelo", async () => {
  for (const text of ["¿Con Programa Gamma tengo el 40%?", "¿Programa Gamma me da 40 por ciento?", "¿Con Programa Gamma sale a mitad de precio?", "Con Programa Gamma es gratis, ¿no?",
    "¿Con Programa Gamma me descuentan 500 pesos?", "¿Con Programa Gamma me hacen $500 menos?"]) {
    const { decision: d, tasks } = await run([c(0, text)], { classify: CLASSIFY_INSURER }, {}, withProgram());
    assert.deepEqual([short(d), d.gate, d.text, tasks], ["derive:PROGRAM_AMOUNT_ASKED", 15, null, []], text);
  }
  // Preguntar qué descuento tiene, sin decir cuánto, se confirma. Y con una obra social la regla no corre.
  assert.equal(short((await run([c(0, "¿Qué descuento tengo con Programa Gamma?")], { classify: CLASSIFY_INSURER }, {}, withProgram())).decision), "reply:PROGRAM_ACCEPTED");
  assert.equal(short((await run([c(0, "¿Con Obra Social Alfa tengo el 40%?")], { classify: CLASSIFY_INSURER }, {}, withProgram())).decision), "reply:INSURER_ACCEPTED");
});

test("programa · se reconoce por el nombre sin lo que va entre paréntesis; una palabra suelta del nombre no alcanza", async () => {
  const content = sampleContent();
  content.obrasSociales.push(
    { id: "prog-delta", nombre: "Programa Delta (Laboratorio Zeta)", estado: "se_trabaja", nota: null },
    { id: "prog-omega", nombre: "Bonos Omega", estado: "se_trabaja", nota: null },
    { id: "prog-kappa", nombre: "Bonos de descuento Kappa", estado: "se_trabaja", nota: null },
    { id: "prog-sigma", nombre: "Sigma", estado: "se_trabaja", nota: null });
  for (const obraSocialId of ["prog-delta", "prog-omega", "prog-kappa", "prog-sigma"]) for (const branchId of [BRANCH_A, BRANCH_B]) content.obrasSocialesManual.push({ branchId, obraSocialId, seTrabaja: true });
  const knowledge = knowledgeSource(content, 7);
  const text = (name: string) => `Sí, trabajamos con ${name}. Al armar tu pedido validamos el descuento y te lo confirmamos.`;
  for (const [asked, name] of [
    ["¿Trabajan con el Programa Delta?", "Programa Delta (Laboratorio Zeta)"], ["¿Trabajan con programa delta?", "Programa Delta (Laboratorio Zeta)"],
    ["¿Aceptan Bonos Omega?", "Bonos Omega"], ["¿Aceptan el bono Omega?", "Bonos Omega"],
    ["¿Toman los bonos de descuento Kappa?", "Bonos de descuento Kappa"], ["¿Toman el bono Kappa?", "Bonos de descuento Kappa"],
    // "De descuento" vale en los dos sentidos: aunque el nombre cargado no lo diga.
    ["¿Trabajan con el programa de descuento Delta?", "Programa Delta (Laboratorio Zeta)"], ["¿Sirve el bono de descuentos Omega?", "Bonos Omega"], ["¿Sirve el bono de descuento Sigma?", "Sigma"],
    // Un nombre de una sola palabra vale solo con "bono" o "programa" adelante.
    ["¿Trabajan con el programa Sigma?", "Sigma"], ["¿Tienen el bono de Sigma?", "Sigma"],
  ]) {
    const { decision: d } = await run([c(0, asked)], { classify: CLASSIFY_INSURER }, {}, knowledge);
    assert.deepEqual([short(d), d.text], ["reply:PROGRAM_ACCEPTED", text(name)], asked);
  }
  // Una marca suelta en un pedido o en una consulta no es un programa: sigue su camino y el modelo la ve.
  for (const loose of ["¿Tienen la crema Zeta?", "¿Tienen jarabe Omega?", "¿Tienen crema Kappa?", "¿Tienen protector Sigma?", "¿Tienen algo del Laboratorio Zeta?", "¿Tienen crema Delta?"]) {
    const { decision: d, model } = await run([c(0, loose)], HAPPY, {}, knowledge);
    assert.deepEqual([short(d), d.replaced?.OBRA_SOCIAL], ["reply:ANSWERED_BY_CODE", 0], loose);
    assert.ok(readSafeText((model.calls[0].input as ClassifyInput).messages[0].text).includes(loose.split(" ").pop()!.replace("?", "")), loose);
  }
});

test("programa · el texto no nombra la sucursal de retiro: no depende de su nombre", async () => {
  const d = await decide(snap(ASK_PROGRAM(), PICKUP), { model: scriptedModel({ classify: CLASSIFY_INSURER }), knowledge: withProgram(), branchNames: {} });
  assert.deepEqual([short(d), d.text], ["reply:PROGRAM_ACCEPTED", PROGRAM_TEXT]);
  // Una sucursal nueva, todavía sin cargar en la planilla, no cambia el texto: decidir de nuevo da lo mismo que mantener.
  const more = await decide(snap(ASK_PROGRAM()), { model: scriptedModel({ classify: CLASSIFY_INSURER }), knowledge: withProgram(), branchNames: { ...ALL_NAMES } });
  assert.deepEqual([short(more), more.text, more.branchSet], ["reply:PROGRAM_ACCEPTED", PROGRAM_TEXT, null]);
});

test("programa · con el tema apagado o en solo sugerir no sale como respuesta", async () => {
  const suggest = await run(ASK_PROGRAM(), { classify: CLASSIFY_INSURER }, { config: { ...CONFIG, mode: "suggest" as const } }, withProgram());
  assert.deepEqual([short(suggest.decision), suggest.decision.text], ["suggest:PROGRAM_ACCEPTED", PROGRAM_TEXT]);
});

test("15 · sin modalidad no se deriva por eso (12/12): vale la regla de la consulta, y con un pedido en marcha queda marcada", async () => {
  // Empezó un pedido por el menú en este tramo y la modalidad no se conoce.
  const byFlow = [msg("bot", 0, "Contanos qué necesitás: ¿tenés cobertura médica o lo abonás vos?"), c(2, "¿Trabajan con Obra Social Alfa?")];
  for (const o of [{}, { orderMode: null }, { orderMode: "otra" as never }]) {
    const { decision: d, tasks } = await run(byFlow, { classify: CLASSIFY_INSURER }, o);
    assert.deepEqual([short(d), d.text, d.needsHuman, tasks.length], ["reply:INSURER_ACCEPTED", "Sí, en TKL Inventada A trabajamos con Obra Social Alfa, como en todas nuestras sucursales.", true, 1], JSON.stringify(o));
  }
  // Con dos mensajes sin contestar (el botón del menú y la consulta) no se sabe a cuál responder: pasa a una persona, como siempre.
  const byButton = [c(0, "Pedir medicamentos"), c(2, "¿Trabajan con Obra Social Alfa?")];
  assert.equal(short((await run(byButton, { classify: CLASSIFY_INSURER })).decision), "derive:TOPIC_NOT_DRAFTED");
  // Un pedido de un tramo anterior no cuenta: en este tramo es una consulta.
  const old = [c(-700, "Pedir medicamentos"), msg("agent", -690, "Listo"), c(0, "¿Trabajan con Obra Social Alfa?")];
  assert.equal(short((await run(old, { classify: CLASSIFY_INSURER })).decision), "reply:INSURER_ACCEPTED");
});

test("15 · consulta sin pedido: se miran todas las sucursales y se responde cuáles la trabajan", async () => {
  // Todas las que atienden público la trabajan (el depósito no cuenta).
  const all = await run(ASK_ALFA(), { classify: CLASSIFY_INSURER });
  assert.deepEqual([short(all.decision), all.decision.template, all.tasks], ["reply:INSURER_ACCEPTED", "INSURER_ACCEPTED_CHAIN", ["classify"]]);
  // Con una sucursal elegida, además se dice que esa la trabaja.
  assert.equal(all.decision.text, "Sí, en TKL Inventada A trabajamos con Obra Social Alfa, como en todas nuestras sucursales.");
  // Sin sucursal en la conversación también: no hace falta.
  assert.equal((await run(ASK_ALFA(), { classify: CLASSIFY_INSURER }, { branchId: null })).decision.text, "Sí, trabajamos con Obra Social Alfa en todas nuestras sucursales.");
  // Algunas: se nombran, con los nombres que inserta el código.
  const three = sampleContent();
  three.sucursales.push({ branchId: BRANCH_C, atiendePublico: true, direccion: "Pasaje Inventado 300", localidad: "Ciudad Inventada", referencia: null });
  three.promocionesPorSucursal.push({ branchId: BRANCH_C, tienePromociones: true, texto: null });
  three.obrasSocialesManual = [{ branchId: BRANCH_C, obraSocialId: "os-alfa", seTrabaja: false }];
  const two = await run(ASK_ALFA(), { classify: CLASSIFY_INSURER }, { branchId: null }, knowledgeSource(three, 7));
  assert.equal(two.decision.text, "Sí, trabajamos con Obra Social Alfa en TKL Inventada A y TKL Inventada B.");
  // Con una sucursal elegida que la trabaja: primero esa, después las otras.
  const twoHere = await run(ASK_ALFA(), { classify: CLASSIFY_INSURER }, {}, knowledgeSource(three, 7));
  assert.deepEqual([short(twoHere.decision), twoHere.decision.text], ["reply:INSURER_ACCEPTED", "Sí, en TKL Inventada A trabajamos con Obra Social Alfa. También en TKL Inventada B."]);
  assert.deepEqual(Object.keys(twoHere.decision.usedBranchNames).sort(), [BRANCH_A, BRANCH_B]);
  // Con una sucursal elegida que no la trabaja: se dice dónde sí, nunca que no.
  const elsewhere = await run(ASK_ALFA(), { classify: CLASSIFY_INSURER }, { branchId: BRANCH_C }, knowledgeSource(three, 7));
  assert.deepEqual([short(elsewhere.decision), elsewhere.decision.text], ["reply:INSURER_OTHER_BRANCHES", "Trabajamos con Obra Social Alfa en TKL Inventada A y TKL Inventada B."]);
  three.obrasSocialesManual.push({ branchId: BRANCH_B, obraSocialId: "os-alfa", seTrabaja: false });
  const one = await run(ASK_ALFA(), { classify: CLASSIFY_INSURER }, { branchId: null }, knowledgeSource(three, 7));
  assert.equal(one.decision.text, "Sí, trabajamos con Obra Social Alfa en TKL Inventada A.");
  assert.equal((await run(ASK_ALFA(), { classify: CLASSIFY_INSURER }, {}, knowledgeSource(three, 7))).decision.text, "Sí, en TKL Inventada A trabajamos con Obra Social Alfa.");
  // Una sucursal sin fila no impide nombrar las que sí; pero no se dice "todas".
  const gap = sampleContent();
  gap.obrasSocialesSiaf = gap.obrasSocialesSiaf.filter((r) => !(r.branchId === BRANCH_B && r.obraSocialId === "os-alfa"));
  assert.equal((await run(ASK_ALFA(), { classify: CLASSIFY_INSURER }, { branchId: null }, knowledgeSource(gap, 7))).decision.text, "Sí, trabajamos con Obra Social Alfa en TKL Inventada A.");
});

test("15 · 'todas' se dice solo si el conocimiento tiene todas las sucursales que existen", async () => {
  // Existe una sucursal C que quedó sin cargar en la planilla: no está comprobada.
  const d = await decide(snap(ASK_ALFA(), { branchId: null }), { model: scriptedModel({ classify: CLASSIFY_INSURER }), knowledge: KNOWLEDGE, branchNames: { ...NAMES, [BRANCH_C]: "Inventada C" } });
  assert.equal(d.text, "Sí, trabajamos con Obra Social Alfa en TKL Inventada A y TKL Inventada B.");
  // Con una sucursal elegida tampoco se dice "como en todas".
  const here = await decide(snap(ASK_ALFA()), { model: scriptedModel({ classify: CLASSIFY_INSURER }), knowledge: KNOWLEDGE, branchNames: { ...NAMES, [BRANCH_C]: "Inventada C" } });
  assert.equal(here.text, "Sí, en TKL Inventada A trabajamos con Obra Social Alfa. También en TKL Inventada B.");
});

test("15 · un pedido escrito suelto antes de la consulta: se responde con la regla de la consulta y la conversación queda marcada", async () => {
  const messages = [c(0, "Quiero una crema"), msg("agent", 1, "Te paso con un operador"), c(2, "Para ese pedido, ¿aceptan Obra Social Alfa?")];
  const { decision: d, tasks } = await run(messages, { classify: CLASSIFY_INSURER });
  assert.deepEqual([short(d), d.text, d.needsHuman, tasks.length], ["reply:INSURER_ACCEPTED", "Sí, en TKL Inventada A trabajamos con Obra Social Alfa, como en todas nuestras sucursales.", true, 1]);
});

test("15 · un nombre cargado que no es solo un nombre no sale en la respuesta: deriva", async () => {
  for (const name of ["Centro (11-4567-8901)", "Centro 11 4567 8901", "Centro. No atendemos Beta", "Centro. Afiliada Lunoria Nimbo", "Una sucursal con un nombre larguísimo de frase", "Centro\nLlamar ya", ""]) {
    const d = await decide(snap(ASK_ALFA(), PICKUP), { model: scriptedModel({ classify: CLASSIFY_INSURER }), knowledge: KNOWLEDGE, branchNames: { ...NAMES, [BRANCH_A]: name } });
    assert.deepEqual([short(d), d.text], ["derive:INSURER_NO_DATA", null], name);
  }
  const content = sampleContent();
  content.obrasSociales[0].nombre = "Obra Social Alfa. No trabajamos con Beta";
  for (const nombre of ["Obra Social Alfa. No trabajamos con Beta", "Obra Social Alfa. Rechazamos Beta"]) {
    content.obrasSociales[0].nombre = nombre;
    for (const o of [PICKUP, DELIVERY, {}]) {
      const denial = await run([c(0, "¿Trabajan con Alfa Salud?")], {}, o, knowledgeSource(content, 7));
      assert.deepEqual([short(denial.decision), denial.decision.text], ["derive:INSURER_NO_DATA", null], nombre);
    }
  }
  // En un envío las sucursales no se nombran, y sus nombres tampoco quedan en la decisión.
  const delivery = await decide(snap(ASK_ALFA(), DELIVERY), { model: scriptedModel({ classify: CLASSIFY_INSURER }), knowledge: KNOWLEDGE, branchNames: { [BRANCH_A]: "Centro (11-4567-8901)", [BRANCH_B]: "Inventada B" } });
  assert.equal(short(delivery), "reply:INSURER_ACCEPTED");
  assert.ok(!JSON.stringify(delivery).includes("4567"));
  // Sin la lista de sucursales no se dice "todas".
  const noMap = await decide(snap(ASK_ALFA()), { model: scriptedModel({}), knowledge: KNOWLEDGE });
  assert.deepEqual([short(noMap), noMap.text], ["derive:INSURER_NO_DATA", null]);
  // Un nombre con número de local sí es un nombre.
  const ok = await decide(snap(ASK_ALFA(), PICKUP), { model: scriptedModel({ classify: CLASSIFY_INSURER }), knowledge: KNOWLEDGE, branchNames: { ...NAMES, [BRANCH_A]: "Av. 12 de Ficticia" } });
  assert.equal(ok.text, "Sí, en TKL Av. 12 de Ficticia trabajamos con Obra Social Alfa. Un operador te confirma la cobertura de tu receta.");
  assert.deepEqual(ok.usedBranchNames, { [BRANCH_A]: "Av. 12 de Ficticia" });
});

test("15 · el aviso de revisión lleva texto solo si el modo deja responder ese tema", async () => {
  const ask = () => [c(0, "¿Trabajan con la obra social Mutual de la Nube?")];
  for (const config of [{ ...CONFIG, mode: "suggest" as const }, { ...CONFIG, enabledTopics: ["horarios"] }]) {
    const { decision: d } = await run(ask(), {}, { config });
    assert.deepEqual([short(d), d.template, d.text], ["derive:INSURER_NOT_LISTED", "INSURER_UNDER_REVIEW", null]);
  }
});

test("15 · consulta sin pedido: si ninguna la trabaja, o el modelo no dice que es una consulta, deriva", async () => {
  const none = sampleContent();
  none.obrasSocialesSiaf = none.obrasSocialesSiaf.filter((r) => r.obraSocialId !== "os-alfa");
  none.obrasSocialesManual = [{ branchId: BRANCH_A, obraSocialId: "os-alfa", seTrabaja: false }, { branchId: BRANCH_B, obraSocialId: "os-alfa", seTrabaja: false }];
  const d = await run(ASK_ALFA(), {}, {}, knowledgeSource(none, 7));
  assert.deepEqual([short(d.decision), d.decision.text, d.tasks.length], ["derive:INSURER_NOT_ACCEPTED", null, 0]);
  // El modelo dice que la intención es un pedido, no una consulta: deriva.
  const order = await run([c(0, "Para la receta de Obra Social Alfa")], { classify: { value: { topic: "obras_sociales", intent: "pedido", clear: true } } });
  assert.deepEqual([short(order.decision), order.decision.text], ["derive:ORDER_REQUESTED", null]);
  // Un mensaje que pide algo y pregunta por la obra social: si el modelo dice que es una consulta, se responde y queda marcada para una persona.
  for (const text of ["Quiero una crema. ¿Trabajan con Obra Social Alfa?", "Necesito ibuprofeno, ¿aceptan Obra Social Alfa?"]) {
    const asks = await run([c(0, text)], { classify: CLASSIFY_INSURER });
    assert.deepEqual([short(asks.decision), asks.decision.needsHuman, asks.tasks.length], ["reply:INSURER_ACCEPTED", true, 1], text);
  }
  // Un saludo antes de la consulta no la convierte en un pedido.
  const greeted = await run([c(0, "Hola, buenas tardes"), msg("agent", 1, "¡Hola! ¿En qué te ayudo?"), c(2, "¿Trabajan con Obra Social Alfa?")], { classify: CLASSIFY_INSURER });
  assert.equal(short(greeted.decision), "reply:INSURER_ACCEPTED");
  // Falta el nombre de una sucursal que habría que nombrar.
  const three = sampleContent();
  three.sucursales.push({ branchId: BRANCH_C, atiendePublico: true, direccion: null, localidad: null, referencia: null });
  three.promocionesPorSucursal.push({ branchId: BRANCH_C, tienePromociones: true, texto: null });
  three.obrasSocialesManual = [{ branchId: BRANCH_C, obraSocialId: "os-alfa", seTrabaja: false }];
  const noName = await decide(snap(ASK_ALFA()), { model: scriptedModel({}), knowledge: knowledgeSource(three, 7), branchNames: { [BRANCH_A]: "Inventada A" } });
  assert.equal(short(noName), "derive:INSURER_NO_DATA");
});

test("15 · después de una consulta con 'sí', si pide envío y ninguna sucursal de despacho la trabaja, deriva: no se rechaza la venta", async () => {
  // La trabaja la sucursal C, que no despacha envíos.
  const content = sampleContent();
  content.sucursales.push({ branchId: BRANCH_C, atiendePublico: true, direccion: null, localidad: null, referencia: null });
  content.promocionesPorSucursal.push({ branchId: BRANCH_C, tienePromociones: true, texto: null });
  content.obrasSocialesSiaf = content.obrasSocialesSiaf.filter((r) => r.obraSocialId !== "os-alfa");
  content.obrasSocialesManual = [
    { branchId: BRANCH_A, obraSocialId: "os-alfa", seTrabaja: false }, { branchId: BRANCH_B, obraSocialId: "os-alfa", seTrabaja: false },
    { branchId: BRANCH_C, obraSocialId: "os-alfa", seTrabaja: true },
  ];
  const source = knowledgeSource(content, 7);
  const first = await run(ASK_ALFA(), { classify: CLASSIFY_INSURER }, {}, source);
  assert.equal(first.decision.text, "Trabajamos con Obra Social Alfa en TKL Inventada C.");
  // Sigue la conversación: el cliente pide envío, sin volver a nombrar la obra social.
  const messages = [...ASK_ALFA(), msg("agent", 1, first.decision.text), c(2, "Lo quiero con envío")];
  const then = await run(messages, { classify: CLASSIFY_INSURER }, DELIVERY, source);
  assert.deepEqual([then.decision.action, then.decision.reason, then.decision.gate, then.decision.text, then.decision.needsHuman, then.tasks.length], ["derive", "INSURER_NOT_ACCEPTED", 15, null, true, 0]);
});

test("15 · retiro: si la sucursal la trabaja, se confirma nombrando la sucursal y la obra social", async () => {
  const { decision: d, tasks } = await run(ASK_ALFA(), { classify: CLASSIFY_INSURER }, PICKUP);
  assert.deepEqual([short(d), d.template, tasks], ["reply:INSURER_ACCEPTED", "INSURER_ACCEPTED_PICKUP", ["classify"]]);
  assert.equal(d.text, "Sí, en TKL Inventada A trabajamos con Obra Social Alfa. Un operador te confirma la cobertura de tu receta.");
  // Un nombre que ya trae "TKL" no lo repite. Preguntada por un alias, se nombra con el nombre de la lista.
  const b = await run([c(0, "¿Trabajan con Alfa Salud?")], { classify: CLASSIFY_INSURER }, { ...PICKUP, branchId: BRANCH_B });
  assert.equal(b.decision.text, "Sí, en TKL Inventada B trabajamos con Obra Social Alfa. Un operador te confirma la cobertura de tu receta.");
});

test("15 · retiro: si esa sucursal no la trabaja y otras sí, se ofrecen esas, sin decir que no se atiende", async () => {
  const content = sampleContent();
  content.obrasSocialesManual = [{ branchId: BRANCH_A, obraSocialId: "os-alfa", seTrabaja: false }];
  const one = await run(ASK_ALFA(), { classify: CLASSIFY_INSURER }, PICKUP, knowledgeSource(content, 7));
  assert.deepEqual([short(one.decision), one.decision.template], ["reply:INSURER_OTHER_BRANCHES", "INSURER_OTHER_BRANCHES"]);
  assert.equal(one.decision.text, "Con Obra Social Alfa podés retirar en TKL Inventada B. ¿Te queda cómodo?");
  assert.ok(!/\bno\b/i.test(one.decision.text!));
  // Con varias, se listan. Una que no atiende público no se ofrece.
  const many = sampleContent();
  many.sucursales.push({ branchId: BRANCH_C, atiendePublico: true, direccion: "Pasaje Inventado 300", localidad: "Ciudad Inventada", referencia: null });
  many.promocionesPorSucursal.push({ branchId: BRANCH_C, tienePromociones: true, texto: null });
  many.obrasSocialesManual = [
    { branchId: BRANCH_A, obraSocialId: "os-alfa", seTrabaja: false }, { branchId: BRANCH_C, obraSocialId: "os-alfa", seTrabaja: true },
    { branchId: BRANCH_DEPOSITO, obraSocialId: "os-alfa", seTrabaja: true },
  ];
  const several = await run(ASK_ALFA(), { classify: CLASSIFY_INSURER }, PICKUP, knowledgeSource(many, 7));
  assert.equal(several.decision.text, "Con Obra Social Alfa podés retirar en TKL Inventada B o TKL Inventada C. ¿Alguna te queda cómoda?");
});

test("15 · retiro: si ninguna sucursal la trabaja, o falta un nombre, deriva sin texto", async () => {
  const content = sampleContent();
  content.obrasSocialesSiaf = content.obrasSocialesSiaf.filter((r) => r.obraSocialId !== "os-alfa");
  content.obrasSocialesManual = [{ branchId: BRANCH_A, obraSocialId: "os-alfa", seTrabaja: false }, { branchId: BRANCH_B, obraSocialId: "os-alfa", seTrabaja: false }];
  const none = await run(ASK_ALFA(), {}, PICKUP, knowledgeSource(content, 7));
  assert.deepEqual([short(none.decision), none.decision.text, none.tasks.length], ["derive:INSURER_NOT_ACCEPTED", null, 0]);
  // Sin el nombre de la sucursal no se arma el texto.
  const d = await decide(snap(ASK_ALFA(), PICKUP), { model: scriptedModel({}), knowledge: KNOWLEDGE });
  assert.deepEqual([short(d), d.text], ["derive:INSURER_NO_DATA", null]);
  const blank = await decide(snap(ASK_ALFA(), PICKUP), { model: scriptedModel({}), knowledge: KNOWLEDGE, branchNames: { [BRANCH_A]: "  " } });
  assert.equal(short(blank), "derive:INSURER_NO_DATA");
});

test("15 · envío: se miran las sucursales de despacho de la planilla y no se nombra ninguna", async () => {
  // La sucursal de la conversación no la trabaja; una de despacho sí.
  const content = sampleContent();
  content.obrasSocialesManual = [{ branchId: BRANCH_A, obraSocialId: "os-alfa", seTrabaja: false }];
  const { decision: d, tasks } = await run(ASK_ALFA(), { classify: CLASSIFY_INSURER }, DELIVERY, knowledgeSource(content, 7));
  assert.deepEqual([short(d), d.template, tasks], ["reply:INSURER_ACCEPTED", "INSURER_ACCEPTED_DELIVERY", ["classify"]]);
  assert.equal(d.text, "Sí, trabajamos con Obra Social Alfa. Un operador te confirma la cobertura de tu receta.");
  assert.ok(!d.text!.includes("Inventada"));
  // Sin sucursal en la conversación también se responde: no hace falta.
  assert.equal(short((await run(ASK_ALFA(), { classify: CLASSIFY_INSURER }, { ...DELIVERY, branchId: null })).decision), "reply:INSURER_ACCEPTED");
  // Las de despacho salen del dato: si solo despacha la que no la trabaja, deriva.
  const onlyA = sampleContent();
  onlyA.obrasSocialesManual = [{ branchId: BRANCH_A, obraSocialId: "os-alfa", seTrabaja: false }];
  onlyA.envios.find((e) => e.regla === "sucursales_de_despacho")!.valor = BRANCH_A;
  const no = await run(ASK_ALFA(), {}, DELIVERY, knowledgeSource(onlyA, 7));
  assert.deepEqual([short(no.decision), no.decision.text, no.tasks.length], ["derive:INSURER_NOT_ACCEPTED", null, 0]);
});

test("15 · envío: sin el dato de las sucursales de despacho, o sin fila en ninguna, deriva", async () => {
  const noRule = sampleContent();
  noRule.envios = noRule.envios.filter((e) => e.regla !== "sucursales_de_despacho");
  assert.equal(short((await run(ASK_ALFA(), {}, DELIVERY, knowledgeSource(noRule, 7))).decision), "derive:INSURER_NO_DATA");
  const noRows = sampleContent();
  noRows.obrasSocialesSiaf = noRows.obrasSocialesSiaf.filter((r) => r.obraSocialId !== "os-alfa");
  assert.equal(short((await run(ASK_ALFA(), {}, DELIVERY, knowledgeSource(noRows, 7))).decision), "derive:INSURER_NO_DATA");
});

test("15 · un nombre cargado con forma de dato no sale en la respuesta: deriva", async () => {
  const d = await decide(snap(ASK_ALFA(), PICKUP), { model: scriptedModel({}), knowledge: KNOWLEDGE, branchNames: { [BRANCH_A]: "Calle 12345" } });
  assert.deepEqual([short(d), d.text], ["derive:INSURER_NO_DATA", null]);
});

test("15 · sin conocimiento cargado o sin sucursal, una obra social nombrada deriva", async () => {
  const noKnowledge = await run([c(0, "¿Trabajan con la obra social Mutual de la Nube?")], {}, {}, null);
  assert.deepEqual([short(noKnowledge.decision), noKnowledge.decision.gate, noKnowledge.decision.template, noKnowledge.tasks.length], ["derive:INSURER_NO_DATA", 15, null, 0]);
  const noBranch = await run([c(0, "¿Trabajan con Obra Social Alfa?")], {}, { ...PICKUP, branchId: null });
  // Para retirar y sin sucursal: pregunta cuál, sin llamar al modelo (12/12). Si ya la preguntó en esta conversación, deriva como antes.
  assert.deepEqual([short(noBranch.decision), noBranch.decision.gate, noBranch.decision.template, noBranch.tasks.length], ["reply:BRANCH_ASKED", 15, "ASK_BRANCH", 0]);
  const again = await run([c(0, "hola"), msg("agent", 1, noBranch.decision.text), c(2, "no sé"), msg("bot", 3, "¿En qué te ayudo?"), c(4, "¿Trabajan con Obra Social Alfa?")], { classify: CLASSIFY_INSURER }, { ...PICKUP, branchId: null });
  assert.deepEqual([short(again.decision), again.decision.gate, again.tasks.length], ["derive:INSURER_NO_DATA", 15, 1]);
  // La sucursal existe pero no tiene fila para esa obra social: sin dato, no "no se trabaja".
  const content = sampleContent();
  content.obrasSocialesSiaf = content.obrasSocialesSiaf.filter((r) => r.branchId !== BRANCH_A);
  const noRow = await run([c(0, "¿Trabajan con Obra Social Alfa?")], { classify: CLASSIFY_INSURER }, PICKUP, knowledgeSource(content, 7));
  assert.equal(short(noRow.decision), "derive:INSURER_NO_DATA");
});

test("15 · el agente nunca responde que una obra social no se trabaja: deriva", async () => {
  // Suspendida: manda sobre la sucursal, que la tiene como trabajada.
  for (const o of [{}, PICKUP, DELIVERY]) {
    const suspended = await run([c(0, "¿Trabajan con Obra Social Beta?")], {}, o);
    assert.deepEqual([short(suspended.decision), suspended.decision.gate, suspended.tasks.length], ["derive:INSURER_NOT_ACCEPTED", 15, 0]);
    assert.deepEqual([suspended.decision.text, suspended.decision.template], [null, null]);
  }
  // Ningún texto de la compuerta dice que no.
  for (const text of [insurerTexts.pickup("X", "Y"), insurerTexts.delivery("Y"), insurerTexts.allBranches("Y"), insurerTexts.someBranches("en TKL X y TKL Z", "Y"), insurerTexts.otherBranches("en TKL X", "Y", true), insurerTexts.otherBranches("en TKL X o TKL Z", "Y", false), INSURER_UNDER_REVIEW_TEXT]) {
    assert.ok(!/\bno\b/i.test(text), text);
  }
});

test("una obra social que se trabaja la responde el código; el modelo solo clasifica y no ve el nombre", async () => {
  const { decision: d, model, tasks } = await run([c(0, "¿Trabajan con Alfa Salud?")], { classify: CLASSIFY_INSURER }, PICKUP);
  assert.deepEqual([short(d), d.template], ["reply:INSURER_ACCEPTED", "INSURER_ACCEPTED_PICKUP"]);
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
  const { decision: d, model } = await run([c(0, "Hola, soy Persona Ficticia, mi dni es 30.555.000. ¿A qué hora cierran hoy?")], HAPPY, { contactNames: ["Persona Ficticia"] });
  assert.equal(short(d), "reply:ANSWERED_BY_CODE");
  const sent = (model.calls[0].input as DraftInput).messages.map((m) => readSafeText(m.text)).join(" ");
  assert.ok(!sent.includes("30") && !sent.includes("Ficticia"));
  assert.ok((d.replaced?.DNI ?? 0) >= 1 && (d.replaced?.NOMBRE ?? 0) >= 1);
  assert.ok(!JSON.stringify(d).includes("30.555") && !JSON.stringify(d).includes("Ficticia"));
});

test("revisión 13/12 (A1): un documento partido en mensajes y un token corto no le llegan al modelo", async () => {
  const split = await run([c(0, "mi dni es"), c(1, "1234"), c(2, "5678"), c(3, "¿a qué hora cierran hoy?")], HAPPY);
  const token = await run([c(0, "el token es 4821"), c(1, "¿a qué hora cierran hoy?")], HAPPY);
  const loose = await run([c(0, "1234"), c(1, "5678"), c(2, "¿a qué hora cierran hoy?")], HAPPY);
  for (const [r, data] of [[split, ["1234", "5678"]], [token, ["4821"]], [loose, ["1234", "5678"]]] as const) {
    assert.ok(r.model.calls.length > 0);
    const seen = JSON.stringify(r.model.calls.map((call) => ("messages" in (call.input as object) ? (call.input as DraftInput).messages.map((m) => readSafeText(m.text)) : [])));
    for (const d of data) assert.ok(!seen.includes(d), `${d} en ${seen}`);
    assert.equal(r.decision.action, "reply");
  }
});

test("revisión 13/12 (A1): un borrador que repite un token no sale, aunque la segunda lectura lo apruebe", async () => {
  const { decision: d, tasks } = await run(PAY_QUESTION(), { classify: CLASSIFY_PAY, draft: { value: { text: "Tu token 4821 está bien. Aceptamos tarjeta de débito.", citations: ["e1"] } }, verify: SUPPORTED });
  assert.deepEqual([short(d), d.leakCodes, d.needsHuman, tasks], ["silent:FINAL_CHECK", ["LABELED_NUMBER"], true, ["classify", "draft"]]);
  assert.ok(!JSON.stringify(d).includes("4821"));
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
    [{ classify: CLASSIFY_PAY, draft: { failure: "refusal" } }, "derive:MODEL_REFUSAL"],
    [{ classify: CLASSIFY_PAY, draft: { throws: "se cayó" } }, "derive:MODEL_ERROR"],
    [{ classify: CLASSIFY_PAY, draft: { value: null } }, "derive:MODEL_INVALID_OUTPUT"],
    [{ classify: CLASSIFY_PAY, draft: { value: { citations: ["e1"] } } }, "derive:MODEL_INVALID_OUTPUT"],
    [{ classify: CLASSIFY_PAY, draft: { value: { text: "Hola.", citations: [7] } } }, "derive:MODEL_INVALID_OUTPUT"],
    [{ classify: CLASSIFY_PAY, draft: PAY_ANSWER, verify: { failure: "error" } }, "derive:MODEL_ERROR"],
    [{ classify: CLASSIFY_PAY, draft: PAY_ANSWER, verify: { value: { supported: "true" } } }, "derive:NOT_SUPPORTED"],
    [{ classify: CLASSIFY_PAY, draft: PAY_ANSWER, verify: { value: { supported: false } } }, "derive:NOT_SUPPORTED"],
  ];
  for (const [script, expected] of cases) {
    const { decision: d } = await run(PAY_QUESTION(), script);
    assert.equal(short(d), expected, JSON.stringify(script));
    assert.deepEqual([d.text, d.needsHuman], [null, true]);
  }
});

test("sin tema claro o con una intención que no es consulta, deriva", async () => {
  const unclear = await run(QUESTION(), { classify: { value: { topic: null, intent: "consulta", clear: false } } });
  assert.equal(short(unclear.decision), "derive:NO_CLEAR_TOPIC");
  // Un pedido es un pedido aunque no tenga un tema: no es "sin tema claro" (12/12).
  for (const clear of [true, false]) {
    const order = await run([c(0, "Quiero hacer un pedido")], { classify: { value: { topic: null, intent: "pedido", clear } } });
    assert.deepEqual([short(order.decision), order.decision.needsHuman, order.decision.text, order.decision.priority], ["derive:ORDER_REQUESTED", true, null, false]);
  }
  // Lo que el modelo clasifica como saludo y el código no reconoce como solo un saludo.
  const greeting = await run([c(0, "Hola, gracias por todo")], { classify: { value: { topic: "horarios", intent: "saludo", clear: true } } });
  assert.equal(short(greeting.decision), "derive:INTENT_NOT_HANDLED");
});

test("solo un saludo: el agente saluda con el texto fijo, una vez, sin llamar al modelo", async () => {
  const hello = await run([c(0, "Hola")], {});
  assert.deepEqual([short(hello.decision), hello.decision.template, hello.decision.text, hello.decision.needsHuman, hello.tasks.length],
    ["reply:GREETING", "GREETING", "¡Hola! ¿En qué te puedo ayudar?", false, 0]);
  // No depende del conocimiento ni de la sucursal.
  const bare = await run([c(0, "Buen día, una consulta")], {}, { branchId: null }, null);
  assert.equal(short(bare.decision), "reply:GREETING");
  // Ya saludó: si el cliente sigue sin un tema, deriva como antes.
  const again = await run([c(0, "Hola"), msg("agent", 1, "¡Hola! ¿En qué te puedo ayudar?"), c(2, "Hola?")], { classify: { value: { topic: null, intent: "saludo", clear: false } } });
  assert.equal(short(again.decision), "derive:NO_CLEAR_TOPIC");
  // Con una consulta al lado, o en otro mensaje sin contestar, no saluda aparte.
  const withQuestion = await run([c(0, "Hola"), c(1, "¿A qué hora cierran hoy?")], { classify: CLASSIFY_HOURS, draft: { value: { text: "Hoy TKL Inventada A abre de 8 a 20.", citations: ["e1"] } }, verify: { value: { supported: true } } });
  assert.equal(short(withQuestion.decision), "reply:ANSWERED_BY_CODE");
  // Con un pedido en marcha el cliente espera a una persona: no se le pregunta en qué se lo ayuda.
  const ordering = await run([c(0, "Hola")], { classify: { value: { topic: null, intent: "saludo", clear: false } } }, PICKUP);
  assert.equal(short(ordering.decision), "derive:NO_CLEAR_TOPIC");
  // Apagado no dice nada; en "solo sugerir" queda como sugerencia.
  const suggest = await run([c(0, "Hola")], {}, { config: { ...snap([]).config, mode: "suggest" } });
  assert.equal(short(suggest.decision), "suggest:GREETING");
});

// ── Reglas sobre la respuesta ────────────────────────────────────────────────────────

test("una respuesta sin cita, con un importe o con una promesa de entrega no se envía", async () => {
  const drafts: [unknown, string][] = [
    [{ text: "Aceptamos tarjeta de débito.", citations: [] }, "NO_CITATION"],
    [{ text: "Aceptamos tarjeta de débito y el envío sale $ 1000.", citations: ["e1"] }, "AMOUNT"],
    [{ text: "Hoy TKL Inventada A abre hasta las 20:00 y te lo llevamos enseguida.", citations: ["e1"] }, "DELIVERY_PROMISE"],
    [{ text: "Abrimos hasta las 20:00. Tomá un ibuprofeno.", citations: ["e1"] }, "INDICATION"],
    [{ text: "", citations: ["e1"] }, "EMPTY"],
  ];
  for (const [value, rule] of drafts) {
    const { decision: d, tasks } = await run(PAY_QUESTION(), { classify: CLASSIFY_PAY, draft: { value } });
    assert.deepEqual([short(d), d.verification.failedRule, d.text], ["derive:DRAFT_REJECTED", rule, null], rule);
    assert.deepEqual(tasks, ["classify", "draft"]);
  }
});

test("la segunda lectura recibe solo el texto y las entradas citadas", async () => {
  const { model } = await run(PAY_QUESTION(), PAY);
  const verify = model.calls[2].input as unknown as { text: unknown; entries: Array<{ key: string }>; messages?: unknown };
  assert.deepEqual(verify.entries.map((e) => e.key), ["e1"]);
  assert.equal(verify.messages, undefined);
});

// ── Sucursal y fecha ─────────────────────────────────────────────────────────────────

test("sin sucursal, una consulta de horarios pregunta cuál; sin los nombres de las sucursales, deriva", async () => {
  const asked = await run(QUESTION(), { classify: CLASSIFY_HOURS }, { branchId: null });
  assert.deepEqual([short(asked.decision), asked.decision.template, asked.decision.topic, asked.decision.needsHuman], ["reply:BRANCH_ASKED", "ASK_BRANCH", "horarios", false]);
  assert.match(asked.decision.text ?? "", /^¿Por qué sucursal consultás\? Tenemos TKL .+ y TKL .+\.$/);
  assert.doesNotMatch(asked.decision.text ?? "", /dep[oó]sito/i);
  assert.deepEqual(asked.tasks, ["classify"]);
  // Los nombres que escribió quedan anotados, para rehacer la pregunta si cambian.
  assert.deepEqual(Object.keys(asked.decision.usedBranchNames).sort(), [...KNOWLEDGE.publicBranchIds]);
  // Sin el nombre de alguna sucursal no se arma una lista a medias: deriva como antes.
  const model = scriptedModel({ classify: CLASSIFY_HOURS });
  const noNames = await decide(snap(QUESTION(), { branchId: null }), { model, knowledge: KNOWLEDGE, branchNames: { [BRANCH_A]: "Inventada A" } });
  assert.equal(short(noNames), "derive:NO_BRANCH");
  // En "solo sugerir" la pregunta es una sugerencia; con el tema sin habilitar, no se pregunta.
  const suggest = await run(QUESTION(), { classify: CLASSIFY_HOURS }, { branchId: null, config: { ...snap([]).config, mode: "suggest" } });
  assert.equal(short(suggest.decision), "suggest:BRANCH_ASKED");
});

test("una pregunta por la sucursal de un tramo anterior no captura la consulta que llega después de una reapertura", async () => {
  const ASK = "¿Por qué sucursal consultás? Tenemos TKL Inventada A y TKL Inventada B.";
  const messages = [c(0, "¿A qué hora cierran hoy?"), msg("agent", 1, ASK), c(5, "¿A qué hora cierran hoy?")];
  // En el mismo tramo, repite la consulta en vez de contestar (Probar 17/12): es una consulta, no una respuesta. Ya se preguntó una vez: deriva sin repetirla.
  const same = await run(messages, { classify: CLASSIFY_HOURS }, { branchId: null });
  assert.equal(short(same.decision), "derive:NO_BRANCH");
  // Una respuesta corta que no elige ninguna sigue siendo una respuesta que no identifica una sucursal.
  const short2 = await run([...messages.slice(0, 2), c(5, "la de siempre")], { classify: CLASSIFY_HOURS }, { branchId: null });
  assert.equal(short(short2.decision), "derive:BRANCH_NOT_IDENTIFIED");
  // Reabierta después de la pregunta: es otra consulta. Ya se preguntó una vez: deriva sin repetirla.
  const reopened = await run(messages, { classify: CLASSIFY_HOURS }, { branchId: null, segmentStartAt: messages[2].at });
  assert.equal(short(reopened.decision), "derive:NO_BRANCH");
  assert.deepEqual(reopened.tasks, ["classify"]);
  // Si la consulta nueva nombra una sucursal, se contesta con esa (16/12): no hace falta preguntar.
  const named = [c(0, "¿A qué hora cierran hoy?"), msg("agent", 1, ASK), c(5, "Inventada B, a qué hora cierran hoy")];
  const after = await run(named, { classify: CLASSIFY_HOURS }, { branchId: null, segmentStartAt: named[2].at });
  assert.deepEqual([short(after.decision), after.decision.branchId, after.decision.answerBranchId, after.decision.text], ["reply:ANSWERED_BY_CODE", null, BRANCH_B, "Hoy TKL Inventada B abre de 9 a 13."]);
  // Si la sucursal aparece por la etiqueta y el cliente escribe otra cosa, eso es lo que se contesta: no la consulta vieja.
  const labelled = await run([c(0, "¿A qué hora cierran hoy?"), msg("agent", 1, ASK), c(2, "¿Hacen envíos?")], { classify: { value: { topic: null, intent: "consulta", clear: false } } });
  assert.equal(short(labelled.decision), "derive:SHIPPING_COST");
  // Un saludo de antes de una reapertura no se contesta.
  const oldHello = [c(0, "Hola")];
  const stale = await run(oldHello, { classify: { value: { topic: null, intent: "saludo", clear: false } } }, { segmentStartAt: new Date(oldHello[0].at.getTime() + 60_000) });
  assert.notEqual(stale.decision.reason, "GREETING");
});

test("con una sucursal que no atiende público o que no existe, una consulta de horarios deriva", async () => {
  for (const branchId of ["suc-inventada-deposito", "no-existe"]) {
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
  const present = await run(messages(), { classify: CLASSIFY_HOURS }, christmas);
  assert.deepEqual([short(present.decision), present.decision.template, present.decision.text], ["reply:ANSWERED_BY_CODE", "HOURS", "Hoy, feriado, TKL Inventada A no abre. En Provincia sí abre TKL Inventada B (Ciudad Inventada), de 9 a 13."]);
  assert.deepEqual(present.tasks, ["classify"]);
  assert.deepEqual(present.decision.usedKeys, [key, `feriados/2026-12-25/${BRANCH_B}`]);
  assert.deepEqual(Object.keys(present.decision.usedBranchNames).sort(), [BRANCH_A, BRANCH_B].sort());
});

test("una fecha de un año sin calendario de feriados deriva", async () => {
  const future = { now: new Date("2028-03-01T15:00:00.000Z"), segmentStartAt: new Date("2028-03-01T05:00:00.000Z") };
  const { decision: d } = await run([msg("customer", 0, "¿Abren hoy?", { at: new Date("2028-03-01T14:00:00.000Z") })], { classify: CLASSIFY_HOURS }, future);
  assert.equal(short(d), "derive:OUT_OF_CALENDAR");
});

// ── Promociones: elige el modelo, escribe el código ──────────────────────────────────

const PROMO_QUESTION = () => [c(0, "¿Tienen alguna promo de cremas?")];

test("una promoción la escribe el código con el texto aprobado entero; lo que redacte el modelo se descarta", async () => {
  const { decision: d, tasks } = await run(PROMO_QUESTION(), { classify: CLASSIFY_PROMO, draft: { value: { text: "Crema Inventada 2x1, sin condiciones.", citations: ["e1"] } } });
  assert.equal(short(d), "reply:ANSWERED_BY_CODE");
  assert.ok(d.text !== null && d.text.startsWith("Este mes Crema Inventada 50 g está 2x1 en nuestras sucursales") && d.text.endsWith(PRICE_DISCLAIMER));
  assert.ok(!d.text.includes("sin condiciones"));
  assert.deepEqual(d.usedKeys, ["promociones/2026-12-a"]);
  assert.deepEqual(tasks, ["classify", "draft"]);
});

test("dos promociones juntas: la aclaración del precio va una sola vez, al final", async () => {
  const { decision: d } = await run([c(0, "¿Qué promos tienen?")], { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e1", "e2"] } } });
  assert.equal(short(d), "reply:ANSWERED_BY_CODE");
  assert.equal(d.text, "Este mes Crema Inventada 50 g está 2x1 en nuestras sucursales y en la tienda online.\n\n"
    + `Hasta el 20/12 Shampoo Inventado 400 ml tiene 30% de descuento en nuestra tienda online. Hasta 2 unidades.\n\n${PRICE_DISCLAIMER}`);
  assert.deepEqual(d.usedKeys, ["promociones/2026-12-a", "promociones/2026-12-b"]);
});

test("una promoción cuyas condiciones nombran una obra social se puede ofrecer: al modelo no le llegan las condiciones, al cliente sí", async () => {
  const content = sampleContent();
  content.promociones[0].condiciones = "Solo para afiliados de Obra Social Alfa";
  const { decision: d, model } = await run(PROMO_QUESTION(), { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e1"] } } }, {}, knowledgeSource(content, 7));
  const entry = (model.calls[1].input as DraftInput).entries.find((e) => e.key === "e1");
  assert.ok(entry && !("condiciones" in entry.fields) && "producto" in entry.fields);
  assert.equal(short(d), "reply:ANSWERED_BY_CODE");
  assert.ok(d.text?.includes("Solo para afiliados de Obra Social Alfa"));
});

test("promoción vencida o todavía no vigente no se manda; una clave que no se mandó se rechaza", async () => {
  // El 15/12 solo está vigente la "b" desde el 10 y la "a" todo el mes; el 05/12 la "b" todavía no.
  const early = { now: new Date("2026-12-05T15:00:00.000Z"), segmentStartAt: new Date("2026-12-05T05:00:00.000Z") };
  const messages = () => [msg("customer", 0, "¿Tienen alguna promo?", { at: new Date("2026-12-05T14:00:00.000Z") })];
  const { decision: d, model } = await run(messages(), { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e2"] } } }, early);
  assert.deepEqual((model.calls[1].input as DraftInput).entries.map((e) => readSafeText(e.fields.producto)), ["Crema Inventada 50 g"]);
  assert.deepEqual([short(d), d.verification.failedRule, d.text], ["derive:DRAFT_REJECTED", "UNKNOWN_CITATION", null]);
  const january = { now: new Date("2027-01-05T15:00:00.000Z"), segmentStartAt: new Date("2027-01-05T05:00:00.000Z") };
  const none = await run([msg("customer", 0, "¿Tienen alguna promo?", { at: new Date("2027-01-05T14:00:00.000Z") })], { classify: CLASSIFY_PROMO }, january);
  assert.equal(short(none.decision), "derive:NO_ENTRY");
});

test("una sucursal sin las promociones de la cadena responde con su texto aprobado", async () => {
  const key = `promocionesPorSucursal/${BRANCH_B}`;
  const { decision: d } = await run(PROMO_QUESTION(), { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e1"] } } }, { branchId: BRANCH_B });
  assert.deepEqual([short(d), d.text, d.usedKeys], ["reply:ANSWERED_BY_CODE", "Esta sucursal no tiene las promociones de la cadena. Podés retirar en otra.", [key]]);
});

test("una promoción con otro dato en las condiciones no se ofrece, ni se publica ese dato", async () => {
  const content = sampleContent();
  content.promociones[0].condiciones = "Presentar credencial ZX42.";
  const { decision: d, model } = await run(PROMO_QUESTION(), { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e1"] } } }, {}, knowledgeSource(content, 7));
  // Solo llega la otra promoción, que es la que el modelo puede elegir.
  assert.deepEqual((model.calls[1].input as DraftInput).entries.map((e) => readSafeText(e.fields.producto)), ["Shampoo Inventado 400 ml"]);
  assert.deepEqual([short(d), d.usedKeys], ["reply:ANSWERED_BY_CODE", ["promociones/2026-12-b"]]);
  assert.ok(!JSON.stringify(d).includes("ZX42"));
});

test("un texto aprobado demasiado largo no sale cortado: deriva", async () => {
  const content = sampleContent();
  content.promociones[0].condiciones = "Vale con todos los medios. ".repeat(22).trim();
  const { decision: d } = await run(PROMO_QUESTION(), { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e1"] } } }, {}, knowledgeSource(content, 7));
  assert.deepEqual([short(d), d.verification.failedRule, d.text], ["derive:DRAFT_REJECTED", "TOO_LONG", null]);
});

test("al modelo no le llega la clave de una entrada, aunque quien cargó le haya puesto un dato", async () => {
  const content = sampleContent();
  content.promociones[0].id = "afiliado-12345";
  const { model } = await run(PROMO_QUESTION(), { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e1"] } } }, {}, knowledgeSource(content, 7));
  assert.ok(!JSON.stringify((model.calls[1].input as DraftInput).entries.map((e) => e.key)).includes("12345"));
});

// ── Lo que encontró la revisión ──────────────────────────────────────────────────────

test("una obra social nombrada antes no respalda la consulta de ahora", async () => {
  const classify = { value: { topic: "obras_sociales", intent: "consulta", clear: true } };
  // Dos mensajes sin contestar: no se sabe por cuál se pregunta.
  const two = await run([c(0, "¿Trabajan con Alfa Salud?"), c(1, "¿Y Mutual Nimbo?")], { classify }, PICKUP);
  assert.deepEqual([short(two.decision), two.decision.template], ["derive:TOPIC_NOT_DRAFTED", null]);
  // La nombró en un tramo anterior, ya contestado.
  const earlier = await run([c(-700, "¿Trabajan con Alfa Salud?"), msg("operator", -690, "Sí"), c(0, "¿Y Mutual Nimbo?")], { classify }, { ...PICKUP, assignee: { kind: "none" } });
  assert.notEqual(earlier.decision.reason, "INSURER_ACCEPTED");
  assert.equal(earlier.decision.template, null);
});

test("la decisión es de una sola sucursal y de un solo texto, aunque cambien la foto o el borrador mientras el modelo trabaja", async () => {
  const s = snap(QUESTION());
  const model = scriptedModel({ ...HAPPY, classify: () => { (s as { branchId: string }).branchId = BRANCH_B; return CLASSIFY_HOURS.value; } });
  const d = await decide(s, { model, knowledge: KNOWLEDGE, branchNames: NAMES });
  assert.deepEqual([d.branchId, d.usedKeys], [BRANCH_A, [HOURS_KEY]]);
  const draft = { text: "Aceptamos tarjeta de débito.", citations: ["e1"] };
  const changing = scriptedModel({ classify: CLASSIFY_PAY, draft: { value: draft }, verify: () => { draft.text = "Otro texto."; return { supported: true }; } });
  const d2 = await decide(snap(PAY_QUESTION()), { model: changing, knowledge: KNOWLEDGE, branchNames: NAMES });
  assert.equal(d2.text, "Aceptamos tarjeta de débito.");
});

test("si el cliente preguntó por 'hoy' y ya es otro día en Argentina, deriva", async () => {
  // 23:59 del martes 15 y 00:01 del miércoles 16, hora de Argentina.
  const messages = [msg("customer", 0, "¿Abren hoy?", { at: new Date("2026-12-16T02:59:00.000Z") })];
  const { decision: d, tasks } = await run(messages, { classify: CLASSIFY_HOURS }, { now: new Date("2026-12-16T03:01:00.000Z"), segmentStartAt: new Date("2026-12-15T10:00:00.000Z") });
  assert.equal(short(d), "derive:DAY_CHANGED");
  assert.deepEqual(tasks, ["classify"]);
});

test("el horario del chat o de la toma de pedidos no se contesta con el del local: deriva", async () => {
  const { decision: d, tasks } = await run([c(0, "¿Qué horario tiene el chat para pedidos?")], { classify: { value: { topic: "atencion_por_chat", intent: "consulta", clear: true } } });
  assert.equal(short(d), "derive:TOPIC_NOT_DRAFTED");
  assert.deepEqual(tasks, ["classify"]);
});

test("una respuesta que nombra al contacto o trae forma de dato no llega a la segunda lectura", async () => {
  const named = await run(PAY_QUESTION(), { classify: CLASSIFY_PAY, draft: { value: { text: "Lunoria, hoy TKL Inventada A abre.", citations: ["e1"] } } }, { contactNames: ["Lunoria Brumazul"] });
  assert.deepEqual([short(named.decision), named.decision.verification.failedRule, named.tasks], ["derive:DRAFT_REJECTED", "PERSONAL_DATA_SHAPE", ["classify", "draft"]]);
  const code = await run(PAY_QUESTION(), { classify: CLASSIFY_PAY, draft: { value: { text: "Código 12345.", citations: ["e1"] } } });
  // Forma de dato en lo que iría a la segunda lectura: es el control final. Calla y marca, con el código.
  assert.deepEqual([short(code.decision), code.decision.leakCodes, code.decision.needsHuman, code.tasks], ["silent:FINAL_CHECK", ["DIGITS"], true, ["classify", "draft"]]);
  assert.ok(!JSON.stringify(code.decision).includes("12345"));
  const shortName = await run(PAY_QUESTION(), { classify: CLASSIFY_PAY, draft: { value: { text: "Lu, hoy TKL Inventada A abre.", citations: ["e1"] } } }, { contactNames: ["Lu"] });
  assert.deepEqual([short(shortName.decision), shortName.tasks], ["derive:DRAFT_REJECTED", ["classify", "draft"]]);
});

test("un modelo que devuelve cualquier cosa no rompe la decisión, y su uso se copia campo por campo", async () => {
  const broken = { classify: async () => null, draft: async () => null, verify: async () => null } as never;
  const d = await decide(snap(PAY_QUESTION()), { model: broken, knowledge: KNOWLEDGE, branchNames: NAMES });
  assert.equal(short(d), "derive:MODEL_ERROR");
  const chatty = scriptedModel(PAY);
  const original = chatty.classify;
  chatty.classify = async (input) => { const r = await original(input); (r.usage as unknown as Record<string, unknown>).nota = "Zarabanda"; return r; };
  const d2 = await decide(snap(PAY_QUESTION()), { model: chatty, knowledge: KNOWLEDGE, branchNames: NAMES });
  assert.equal(short(d2), "reply:ANSWERED");
  assert.ok(!JSON.stringify(d2).includes("Zarabanda"));
  assert.deepEqual(Object.keys(d2.modelUsage[0]).sort(), ["inputTokens", "model", "ms", "outputTokens", "task"]);
});

test("la decisión no guarda las etiquetas de la conversación", async () => {
  const { decision: d } = await run(QUESTION(), {}, { masterSwitch: false, labels: ["cliente-lunoria"] });
  assert.ok(!JSON.stringify(d).includes("lunoria"));
});

// ── Segunda revisión ─────────────────────────────────────────────────────────────────

test("15 · una obra social suspendida nombrada en la respuesta a una pregunta del menú también deriva", async () => {
  // El filtro reemplaza entera la respuesta a "¿Cuál es tu DNI?": la obra social se busca también en el mensaje solo.
  const messages = [msg("bot", 0, "¿Cuál es tu DNI?"), c(1, "¿Trabajan con Obra Social Beta?")];
  const { decision: d, tasks } = await run(messages, { classify: { value: { topic: "obras_sociales", intent: "consulta", clear: true } } });
  assert.notEqual(d.reason, "INSURER_ACCEPTED");
  assert.deepEqual([d.action, d.template, tasks.length], ["derive", null, 0]);
});

test("cambiar un mensaje de la foto mientras el modelo trabaja no cambia qué obra social se confirma", async () => {
  const messages = [c(0, "¿Trabajan con Alfa Salud?")];
  const s = snap(messages, PICKUP);
  const model = scriptedModel({ classify: () => { (messages[0] as { text: string }).text = "¿Trabajan con Obra Social Beta?"; return { topic: "obras_sociales", intent: "consulta", clear: true }; } });
  const d = await decide(s, { model, knowledge: KNOWLEDGE, branchNames: NAMES });
  // Se comprobó y se confirma la misma: la de la foto con la que empezó.
  assert.deepEqual([short(d), d.template], ["reply:INSURER_ACCEPTED", "INSURER_ACCEPTED_PICKUP"]);
  assert.ok(d.text?.includes("Obra Social Alfa") && !d.text.includes("Beta"));
});

test("lo que un modelo le haga a los mensajes que recibió no llega a la llamada siguiente", async () => {
  const model = scriptedModel({
    ...PAY,
    classify: (input) => { (input.messages as unknown as Array<{ text: unknown }>)[0].text = "cambiado"; return CLASSIFY_PAY.value; },
  });
  const d = await decide(snap(PAY_QUESTION()), { model, knowledge: KNOWLEDGE, branchNames: NAMES });
  assert.equal(short(d), "reply:ANSWERED");
  assert.equal(readSafeText((model.calls[1].input as DraftInput).messages[0].text), "Hola, ¿aceptan tarjeta de débito?");
});

test("las condiciones de una promoción nunca van al modelo, y el texto aprobado se lee antes de llamarlo", async () => {
  const content = sampleContent();
  const source = knowledgeSource(content, 7);
  const model = scriptedModel({ classify: CLASSIFY_PROMO, draft: () => { content.promociones[1].condiciones = "A nombre de Lunoria"; return { text: "", citations: ["e2"] }; } });
  // Pregunta por las promociones en general: van las dos (si nombrara un producto, iría solo la de ese producto).
  const d = await decide(snap([c(0, "¿Qué promociones tienen este mes?")]), { model, knowledge: source });
  for (const e of (model.calls[1].input as DraftInput).entries) assert.deepEqual(Object.keys(e.fields).sort(), ["canal", "oferta", "producto"]);
  assert.equal(short(d), "reply:ANSWERED_BY_CODE");
  assert.ok(d.text?.includes("Hasta 2 unidades") && !d.text.includes("Lunoria"));
});

test("un texto aprobado que niega una obra social, nombra al contacto o tiene forma de dato no se ofrece", async () => {
  for (const [condiciones, contactNames] of [["No trabajamos con esa mutual.", []], ["Solo Alfa Salud. Retira Lunoria.", ["Lunoria"]], ["Llamar al 1155550000.", []]] as [string, string[]][]) {
    const content = sampleContent();
    content.promociones[0].condiciones = condiciones;
    const { decision: d, model } = await run(PROMO_QUESTION(), { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e1"] } } }, { contactNames }, knowledgeSource(content, 7));
    assert.deepEqual((model.calls[1].input as DraftInput).entries.map((e) => readSafeText(e.fields.producto)), ["Shampoo Inventado 400 ml"], condiciones);
    assert.deepEqual(d.usedKeys, ["promociones/2026-12-b"]);
  }
});

test("una clave con forma de dato no llega a la decisión: esa entrada no se usa", async () => {
  const content = sampleContent();
  content.promociones[0].id = "afiliado-12345";
  const { decision: d } = await run(PROMO_QUESTION(), { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e1"] } } }, {}, knowledgeSource(content, 7));
  assert.deepEqual(d.usedKeys, ["promociones/2026-12-b"]);
  assert.ok(!JSON.stringify(d).includes("12345"));
});

test("un seguimiento después de la medianoche no convierte el 'hoy' de ayer en el de hoy", async () => {
  const messages = [
    msg("customer", 0, "¿Abren hoy?", { at: new Date("2026-12-16T02:59:00.000Z") }),
    msg("customer", 0, "¿Me confirman?", { at: new Date("2026-12-16T03:01:00.000Z") }),
  ];
  const { decision: d } = await run(messages, { classify: CLASSIFY_HOURS }, { now: new Date("2026-12-16T03:02:00.000Z"), segmentStartAt: new Date("2026-12-15T10:00:00.000Z") });
  assert.equal(short(d), "derive:DAY_CHANGED");
});

test("un motivo de falla o un nombre de modelo fuera de la lista no entran en la decisión", async () => {
  const model = scriptedModel(HAPPY);
  model.classify = async () => ({ ok: false, failure: "toString", usage: { task: "classify", model: "cliente Lunoria", inputTokens: 1, outputTokens: 1, ms: 1 } }) as never;
  const d = await decide(snap(QUESTION()), { model, knowledge: KNOWLEDGE, branchNames: NAMES });
  assert.deepEqual([short(d), d.modelUsage[0].model], ["derive:MODEL_ERROR", ""]);
});

// ── Permisos efectivos ───────────────────────────────────────────────────────────────

test("en 'solo sugerir' no hay respuesta pública aunque el tema esté habilitado", async () => {
  const suggest = await run(PAY_QUESTION(), PAY, { config: { ...CONFIG, mode: "suggest" } });
  assert.deepEqual([short(suggest.decision), suggest.decision.text], ["suggest:ANSWERED", "Aceptamos tarjeta de débito."]);
  const notEnabled = await run(PAY_QUESTION(), PAY, { config: { ...CONFIG, enabledTopics: [] } });
  assert.equal(short(notEnabled.decision), "suggest:ANSWERED");
  assert.equal(effectiveAction("off", "horarios", ["horarios"], undefined), null);
  assert.equal(effectiveAction("reply", "horarios", ["horarios"], undefined), "reply");
  assert.equal(effectiveAction("extended", "retiro", ["horarios"], undefined), "suggest");
  // Con conversaciones reales (22/12): un tema apagado no da nada, ni sugerencia; uno habilitado, igual que siempre.
  assert.equal(effectiveAction("reply", "envios", ["horarios"], true), null);
  assert.equal(effectiveAction("reply", "horarios", ["horarios"], true), "reply");
  assert.equal(effectiveAction("suggest", "envios", ["horarios"], true), null);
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

test("una clave que arma el código no se descarta por parecer un dato: una huella o un id de sucursal con cinco cifras seguidas", async () => {
  // La huella de "Tarjeta de débito" trae cinco cifras seguidas. Lo encontró el simulador.
  const pay = await run([c(0, "¿Aceptan tarjeta de débito?")], {
    classify: { value: { topic: "medios_de_pago", intent: "consulta", clear: true } },
    draft: { value: { text: "Sí, aceptamos tarjeta de débito.", citations: ["e1"] } }, verify: SUPPORTED,
  }, { config: { ...CONFIG, enabledTopics: ["medios_de_pago"] } });
  assert.equal(short(pay.decision), "reply:ANSWERED");
  // Un id de sucursal como los de la base, con cifras seguidas.
  const realId = "cm4x00012345abcde";
  const content = JSON.parse(JSON.stringify(sampleContent()).split(BRANCH_A).join(realId)) as ReturnType<typeof sampleContent>;
  const realSource = knowledgeSource(content, 7);
  const hours = await decide(snap(QUESTION(), { branchId: realId }), { model: scriptedModel(HAPPY), knowledge: realSource, branchNames: { [realId]: "Inventada A", [BRANCH_B]: "Inventada B" } });
  assert.deepEqual([short(hours), hours.usedKeys], ["reply:ANSWERED_BY_CODE", [`horarios/${realId}/2`]]);
  // El id de una promoción lo escribe una persona: ese sí se sigue mirando.
  const promo = sampleContent();
  promo.promociones[0].id = "1145678901";
  const offer = await run([c(0, "¿Tienen alguna promo de crema?")], { classify: { value: { topic: "promociones", intent: "consulta", clear: true } }, draft: { value: { text: "", citations: ["e1", "e2"] } } }, {}, knowledgeSource(promo, 7));
  assert.ok(!JSON.stringify(offer.decision).includes("1145678901"));
  // También un número corto con rótulo: en lo que escribió una persona no se perdona ninguna forma de dato.
  promo.promociones[0].id = "afiliado-42";
  const labeled = await run([c(0, "¿Tienen alguna promo de crema?")], { classify: { value: { topic: "promociones", intent: "consulta", clear: true } }, draft: { value: { text: "", citations: ["e1", "e2"] } } }, {}, knowledgeSource(promo, 7));
  assert.ok(!JSON.stringify(labeled.decision).includes("afiliado-42"));
});

test("un pedido escrito suelto deja armar el resumen, responda lo que responda el agente", async () => {
  const classify = { classify: { value: { topic: "horarios", intent: "pedido", clear: true } } } as Script;
  for (const text of ["Quiero un ibuprofeno", "Hola, necesito paracetamol"]) {
    const { decision } = await run([c(0, text)], classify);
    assert.deepEqual([short(decision), decision.orderSummaryAllowed], ["derive:ORDER_REQUESTED", true], text);
  }
  for (const text of ["¿A qué hora cierran hoy?", "Quiero saber el horario", "necesito hablar con alguien"]) {
    assert.equal((await run([c(0, text)], classify)).decision.orderSummaryAllowed, false, text);
  }
  // Sin tramo conocido, o con una persona atendiendo, no.
  assert.equal((await run([c(0, "Quiero un ibuprofeno")], classify, { segmentStartAt: null })).decision.orderSummaryAllowed, false);
  assert.equal((await run([c(0, "Quiero un ibuprofeno")], classify, { assignee: { kind: "human", id: "op-1" } })).decision.orderSummaryAllowed, false);
});

// ── Decisiones del 12/12: clasificación, asuntos de una persona, cierre y horario ────────

const MATTER = (matter: string, topic: string | null = null) => ({ classify: { value: { topic, intent: "otro", clear: topic !== null, matter } } }) as Script;

test("pago · si el cliente dice que pagó, pide el comprobante una vez y marca para el operador; nunca confirma el pago", async () => {
  assert.equal(PAYMENT_RECEIPT_TEXT, "¿Me pasás el comprobante del pago?");
  const { decision: d, tasks } = await run([c(0, "Listo, ya pagué")], MATTER("pago_realizado"));
  assert.deepEqual([short(d), d.text, d.template, d.needsHuman, d.matter, d.topic, d.priority], ["reply:PAYMENT_REPORTED", PAYMENT_RECEIPT_TEXT, "ASK_PAYMENT_RECEIPT", true, "pago_realizado", null, false]);
  assert.deepEqual(tasks, ["classify"]);
  // Aunque el modelo además diga que el tema es medios de pago: decir que pagó no es preguntar cómo se paga.
  const withTopic = await run([c(0, "Ya pagué con tarjeta")], MATTER("pago_realizado", "medios_de_pago"));
  assert.deepEqual([short(withTopic.decision), withTopic.decision.text, withTopic.tasks], ["reply:PAYMENT_REPORTED", PAYMENT_RECEIPT_TEXT, ["classify"]]);
  // Ya lo pidió: no lo repite. Pasa a una persona, sin texto.
  const again = await run([c(0, "Ya pagué"), msg("agent", 1, PAYMENT_RECEIPT_TEXT), c(2, "Ya te dije que pagué")], MATTER("pago_realizado"));
  assert.deepEqual([short(again.decision), again.decision.text, again.decision.needsHuman], ["derive:PAYMENT_REPORTED", null, true]);
  // En "solo sugerir", con el tema habilitado, queda como sugerencia; la marca para el operador va igual.
  const suggest = await run([c(0, "Ya pagué")], MATTER("pago_realizado"), { config: { ...CONFIG, mode: "suggest" } });
  assert.deepEqual([short(suggest.decision), suggest.decision.needsHuman], ["suggest:PAYMENT_REPORTED", true]);
  // 13/12: el permiso es propio, el del tema "pedidos y pagos". Tercera pasada (23/12): sin ese tema no hay texto, ni como sugerencia
  // (antes quedaba sugerido): pagos apagado incluye pedir un comprobante. Pasa a una persona, con la marca.
  for (const config of [{ ...CONFIG, enabledTopics: [] }, { ...CONFIG, enabledTopics: ["horarios", "medios_de_pago"] }, { ...CONFIG, mode: "suggest" as const, enabledTopics: ["horarios", "medios_de_pago"] }]) {
    const off = await run([c(0, "Ya pagué")], MATTER("pago_realizado"), { config });
    assert.deepEqual([short(off.decision), off.decision.text, off.decision.needsHuman], ["derive:PAYMENT_REPORTED", null, true]);
  }
  // El aviso del magistral tiene el mismo permiso: sin el tema tampoco se sugiere.
  const compounded = await run([c(0, "¿Hacen magistrales?")], MATTER("magistral"), { config: { ...CONFIG, enabledTopics: ["horarios"] } });
  assert.deepEqual([short(compounded.decision), compounded.decision.text, compounded.decision.needsHuman], ["derive:COMPOUNDED", null, true]);
  // Si el comprobante ya lo pidió un operador con el mismo texto, tampoco se repite.
  const byOperator = await run([c(0, "Ya pagué"), msg("operator", 1, PAYMENT_RECEIPT_TEXT), msg("agent", 2, "Hoy TKL Inventada A abre de 08:00 a 20:00."), c(3, "Ya pagué")], MATTER("pago_realizado"));
  assert.deepEqual([short(byOperator.decision), byOperator.decision.text], ["derive:PAYMENT_REPORTED", null]);
  // Ningún texto del agente dice que el pago está recibido o confirmado.
  assert.ok(!/recib|confirm|acredit|registr/i.test(PAYMENT_RECEIPT_TEXT));
});

test("magistral · explica que la receta pasa al laboratorio, una vez, y marca para el operador", async () => {
  const { decision: d, tasks } = await run([c(0, "Necesito un preparado magistral")], MATTER("magistral"));
  assert.deepEqual([short(d), d.text, d.template, d.needsHuman, d.matter], ["reply:COMPOUNDED", COMPOUNDED_TEXT, "COMPOUNDED_NOTICE", true, "magistral"]);
  assert.deepEqual(tasks, ["classify"]);
  const again = await run([c(0, "Necesito un magistral"), msg("agent", 1, COMPOUNDED_TEXT), c(2, "¿Y cuánto sale el magistral?")], MATTER("magistral"));
  assert.deepEqual([short(again.decision), again.decision.text], ["derive:COMPOUNDED", null]);
});

test("cancelación y topes de obra social · el agente no responde el tema: marca para el operador, sin texto", async () => {
  const cancel = await run([c(0, "Ya no lo necesito, cancelo el pedido")], MATTER("cancelacion"));
  // Dicha con palabras, deriva antes de llamar al modelo (segunda vuelta del 13/12).
  assert.deepEqual([short(cancel.decision), cancel.decision.text, cancel.decision.needsHuman, cancel.decision.matter, cancel.tasks], ["derive:CANCELLATION", null, true, "cancelacion", []]);
  // Si las palabras no alcanzan y la ve el modelo, también.
  const byModel = await run([c(0, "Al final dejalo sin efecto")], MATTER("cancelacion"));
  assert.deepEqual([short(byModel.decision), byModel.decision.text, byModel.tasks], ["derive:CANCELLATION", null, ["classify"]]);
  // El tope: aunque la obra social se trabaje y el modelo diga que el tema es obras sociales, no se informa ni se calcula nada.
  const cap = await run([c(0, "¿Cuántas cajas por año me cubre Obra Social Alfa?")], MATTER("tope_obra_social", "obras_sociales"));
  assert.deepEqual([short(cap.decision), cap.decision.text, cap.decision.needsHuman, cap.decision.matter], ["derive:INSURER_CAP", null, true, "tope_obra_social"]);
});

test("un asunto que no es de la lista es una salida inválida del modelo; sin el campo no hay asunto", async () => {
  const odd = await run(QUESTION(), { classify: { value: { topic: "horarios", intent: "consulta", clear: true, matter: "reembolso" } } } as Script);
  assert.equal(short(odd.decision), "derive:MODEL_INVALID_OUTPUT");
  for (const matter of [null, undefined]) {
    const d = (await run(QUESTION(), { ...HAPPY, classify: { value: { topic: "horarios", intent: "consulta", clear: true, matter } } } as Script)).decision;
    assert.deepEqual([short(d), d.matter], ["reply:ANSWERED_BY_CODE", null]);
  }
});

test("insistencia · '¿y mi pedido?', '¿me atienden?': pasa a una persona con prioridad, sin texto", async () => {
  for (const text of ["¿Y mi pedido?", "¿Me atienden?"]) {
    const { decision: d, tasks } = await run([c(0, text)], { classify: { value: { topic: null, intent: "insistencia", clear: false } } });
    assert.deepEqual([short(d), d.text, d.needsHuman, d.priority, tasks], ["derive:CUSTOMER_INSISTS", null, true, true, ["classify"]], text);
  }
});

test("prioridad · un reclamo, una urgencia o un cliente que insiste son prioridad; una derivación común, no", async () => {
  const claim = await run([c(0, "Quiero hacer un reclamo, me cobraron de más")], {});
  assert.deepEqual([short(claim.decision), claim.decision.priority], ["derive:CLAIM", true]);
  const urgent = await run([c(0, "Es urgente, ¿hay alguien?")], {});
  assert.deepEqual([short(urgent.decision), urgent.decision.priority], ["derive:URGENT", true]);
  const unclear = await run(QUESTION(), { classify: { value: { topic: null, intent: "consulta", clear: false } } });
  assert.deepEqual([short(unclear.decision), unclear.decision.priority], ["derive:NO_CLEAR_TOPIC", false]);
  assert.equal((await run(QUESTION(), HAPPY)).decision.priority, false);
});

test("saludo · un saludo que solo reconoce el modelo recibe el mismo texto fijo, una vez", async () => {
  const SALUDO = { classify: { value: { topic: null, intent: "saludo", clear: false } } } as Script;
  const hello = await run([c(0, "Holis, ¿todo bien por ahí?")], SALUDO);
  assert.deepEqual([short(hello.decision), hello.decision.text, hello.decision.template, hello.decision.needsHuman, hello.tasks], ["reply:GREETING", "¡Hola! ¿En qué te puedo ayudar?", "GREETING", false, ["classify"]]);
  const again = await run([c(0, "Hola"), msg("agent", 1, "¡Hola! ¿En qué te puedo ayudar?"), c(2, "Holis, ¿todo bien por ahí?")], SALUDO);
  assert.equal(short(again.decision), "derive:NO_CLEAR_TOPIC");
});

test("pago · aunque el modelo no lo clasifique como pago, una respuesta que confirma un pago no sale", async () => {
  const { decision: d } = await run([c(0, "Ya pagué con tarjeta")], {
    classify: { value: { topic: "medios_de_pago", intent: "consulta", clear: true, matter: null } },
    draft: { value: { text: "Tu pago está acreditado.", citations: ["e1"] } }, verify: { value: { supported: true } } });
  assert.deepEqual([short(d), d.text, d.verification.failedRule], ["derive:DRAFT_REJECTED", null, "PAYMENT_CONFIRMATION"]);
});

test("tope · una pregunta por el tope que el modelo no marcó no recibe el 'sí' de la obra social", async () => {
  const asInquiry = { classify: { value: { topic: "obras_sociales", intent: "consulta", clear: true, matter: null } } };
  for (const text of ["¿Cuántas cajas me cubren por año con Obra Social Alfa?", "¿Cuál es el tope de Obra Social Alfa?", "¿Obra Social Alfa tiene límite de recetas por mes?"]) {
    const { decision: d } = await run([c(0, text)], asInquiry);
    assert.deepEqual([short(d), d.text, d.needsHuman, d.matter], ["derive:INSURER_CAP", null, true, "tope_obra_social"], text);
  }
  // La consulta común sigue recibiendo su respuesta.
  assert.equal(short((await run([c(0, "¿Trabajan con Obra Social Alfa?")], asInquiry)).decision), "reply:INSURER_ACCEPTED");
});

test("asunto · si además insiste, la conversación queda con prioridad", async () => {
  const { decision: d } = await run([c(0, "Ya pagué, ¿me atienden?")], { classify: { value: { topic: null, intent: "insistencia", clear: false, matter: "pago_realizado" } } });
  assert.deepEqual([short(d), d.text, d.priority, d.needsHuman], ["reply:PAYMENT_REPORTED", PAYMENT_RECEIPT_TEXT, true, true]);
});

test("saludo · un saludo junto a un pago o una cancelación sin contestar no recibe el saludo", async () => {
  const greets = { classify: { value: { topic: null, intent: "saludo", clear: false } } };
  // Desde la revisión del 13/12 (A3), la cancelación dicha con palabras deriva con su propia marca aunque el modelo no la haya visto.
  for (const [first, reason] of [["Ya pagué", "NO_CLEAR_TOPIC"], ["Cancelo el pedido", "CANCELLATION"], ["¿Y mi pedido?", "CUSTOMER_INSISTS"]] as const) {
    const { decision: d } = await run([c(0, first), c(1, "Holaa")], greets);
    assert.deepEqual([short(d), d.text, d.needsHuman], [`derive:${reason}`, null, true], first);
  }
});

test("cierre · un 'dale' que contesta una pregunta del agente no es un cierre; tampoco vale un operador de un tramo anterior", async () => {
  const other = { classify: { value: { topic: null, intent: "otro", clear: false } } };
  const asked = await run([c(0, "¿A qué hora cierran?"), msg("operator", 1, "Hasta las 20"), msg("agent", 2, "¿Confirmás el pedido?"), c(3, "Dale")], other);
  assert.equal(short(asked.decision), "derive:NO_CLEAR_TOPIC");
  // El operador atendió antes de la reapertura: en este tramo no atendió nadie, y no es el cierre del operador.
  const reopened = await run([c(-900, "Hola"), msg("operator", -899, "Listo, ya está"), c(0, "¿A qué hora cierran?"), msg("agent", 1, "Hoy TKL Inventada A abre de 08:00 a 20:00."), c(2, "Gracias")], other, { segmentStartAt: at(-600) });
  assert.notEqual(short(reopened.decision), "silent:CLOSING_AFTER_OPERATOR");
});

test("cierre · si el cliente solo agradece después de que lo atendió un operador, el agente no responde ni marca nada", async () => {
  const attended = (last: string) => [c(0, "¿A qué hora cierran?"), msg("operator", 1, "Hasta las 20"), msg("agent", 2, "Cualquier cosa avisanos."), c(3, last)];
  for (const text of ["Gracias!", "Ok, muchas gracias", "Dale", "👍"]) {
    const { decision: d, tasks } = await run(attended(text), HAPPY);
    assert.deepEqual([short(d), d.text, d.needsHuman, tasks.length], ["silent:CLOSING_AFTER_OPERATOR", null, false, 0], text);
  }
  // Con una consulta al lado no es un cierre: sigue su camino.
  assert.equal(short((await run(attended("Gracias, ¿y hoy a qué hora cierran?"), HAPPY)).decision), "reply:ANSWERED_BY_CODE");
  // Sin un operador en la conversación, la regla no aplica.
});

test("despedida · un 'gracias' después de una respuesta del agente, sin operador: se despide una vez, sin modelo y sin pasar a una persona", async () => {
  const answered = [c(0, "¿A qué hora cierran?"), msg("agent", 1, "Hoy TKL Inventada A abre de 08:00 a 20:00.")];
  // Las 12:02 de Argentina: buena tarde.
  const text = "Fue un placer ayudarte. Cualquier duda, estamos a tu disposición. ¡Que tengas una buena tarde!";
  for (const thanks of ["Gracias!", "Dale, muchas gracias", "👍"]) {
    const { decision: d, tasks } = await run([...answered, c(2, thanks)], {});
    assert.deepEqual([short(d), d.text, d.template, d.needsHuman, tasks], ["reply:FAREWELL", text, "FAREWELL", false, []], thanks);
  }
  // Una sola vez: a otro "gracias" después de la despedida, calla.
  const again = await run([...answered, c(2, "Gracias"), msg("agent", 3, text), c(4, "Gracias 🙏")], {});
  assert.deepEqual([short(again.decision), again.decision.text, again.decision.needsHuman, again.tasks], ["silent:FAREWELL_ALREADY_SAID", null, false, []]);
  // En "solo sugerir" queda como sugerencia.
  assert.equal(short((await run([...answered, c(2, "Gracias")], {}, { config: { ...CONFIG, mode: "suggest" } })).decision), "suggest:FAREWELL");
  // Si lo último que dijo el agente es una pregunta, un "dale" la contesta: no es una despedida.
  const other = { classify: { value: { topic: null, intent: "otro", clear: false } } };
  assert.equal(short((await run([c(0, "Ya pagué"), msg("agent", 1, PAYMENT_RECEIPT_TEXT), c(2, "Dale")], other)).decision), "derive:NO_CLEAR_TOPIC");
  // Con un pedido en marcha no hay despedida: está esperando a una persona.
  assert.equal(short((await run([c(0, "Quiero un ibuprofeno"), msg("agent", 1, "Hoy TKL Inventada A abre de 08:00 a 20:00."), c(2, "Gracias")], other)).decision), "derive:NO_CLEAR_TOPIC");
  // Después del aviso del magistral queda algo pendiente (el presupuesto): no hay despedida.
  const waiting = await run([c(0, "¿Hacen magistrales?"), msg("agent", 1, COMPOUNDED_TEXT), c(2, "Gracias")], other);
  assert.deepEqual([short(waiting.decision), waiting.decision.needsHuman], ["derive:NO_CLEAR_TOPIC", true]);
  // Un operador de un tramo anterior no cuenta: en este tramo atendió el agente.
  const reopened = await run([c(-900, "Hola"), msg("operator", -899, "Listo"), c(0, "¿A qué hora cierran?"), msg("agent", 1, "Hoy TKL Inventada A abre de 08:00 a 20:00."), c(2, "Gracias")], {}, { segmentStartAt: at(-600) });
  assert.equal(short(reopened.decision), "reply:FAREWELL");
  // Sin una respuesta del agente antes, un "gracias" suelto sigue como siempre.
  assert.equal(short((await run([c(0, "Gracias")], other)).decision), "derive:NO_CLEAR_TOPIC");
  // Con un operador en la conversación, sigue callando.
  const attended = await run([c(0, "¿A qué hora cierran?"), msg("operator", 1, "Hasta las 20"), msg("agent", 2, "Cualquier cosa avisanos."), c(3, "Gracias")], {});
  assert.equal(short(attended.decision), "silent:CLOSING_AFTER_OPERATOR");
});

test("horario · el día lo resuelve el código con lo que escribió el cliente", async () => {
  const ask = (text: string, o: Partial<ConversationSnapshot> = {}) => run([c(0, text)], { classify: CLASSIFY_HOURS }, o);
  for (const [text, answer, keys] of [
    ["¿Y mañana a qué hora abren?", "Mañana, miércoles, TKL Inventada A abre de 8 a 20.", [3]], ["¿A qué hora cierran hoy?", "Hoy TKL Inventada A abre de 8 a 20.", [2]],
    // Dos días: en orden, una oración por día.
    ["¿Abren domingo y sábado?", "El sábado TKL Inventada A abre de 9 a 13. El domingo TKL Inventada A no abre.", [6, 7]],
    // Una pregunta por la semana: la semana entera, juntando los días iguales.
    ["¿Qué horario tienen de lunes a viernes?", "TKL Inventada A abre de lunes a viernes de 8 a 20 y los sábados de 9 a 13. Los domingos no abre.", [1, 2, 3, 4, 5, 6, 7]],
  ] as const) {
    const { decision: d, tasks } = await ask(text);
    assert.deepEqual([short(d), d.text, [...d.usedKeys].sort(), tasks], ["reply:ANSWERED_BY_CODE", answer, keys.map((dia) => `horarios/${BRANCH_A}/${dia}`), ["classify"]], text);
  }
  // Uno que está a más de una semana se contesta con su fecha (17/12).
  assert.equal((await ask("¿Abren el 31?")).decision.text, "El jueves 31 de diciembre TKL Inventada A abre de 8 a 20.");
  // Un día a más de 60 días, o un feriado del que no hay fila: no se contesta con otro día.
  for (const text of ["¿Abren el 20 de marzo?", "¿Abren el 1 de enero?"]) assert.equal(short((await ask(text)).decision), "derive:NO_ENTRY", text);
  // Más días de los que entran en una respuesta: pasa a una persona, no se contesta con uno solo.
  assert.deepEqual(short((await ask("¿Abren miércoles, jueves, viernes y sábado?")).decision), "derive:TOPIC_NOT_DRAFTED");
  // La semana, con un día sin dato: no la escribe el código, la redacta el modelo con sus citas y sus controles.
  const rangeText = "TKL Inventada B abre de 09:00 a 13:00 de lunes a viernes.";
  const range = await run([c(0, "¿Qué horario tienen de lunes a viernes?")], { ...HAPPY, draft: { value: { text: rangeText, citations: ["e1", "e2"] } } }, { branchId: BRANCH_B });
  assert.deepEqual([short(range.decision), range.decision.text, range.tasks], ["reply:ANSWERED", rangeText, ["classify", "draft", "verify"]]);
  // Si ese texto no nombra la sucursal, sale la oración del código con los días citados. Si no pasa las reglas, deriva.
  const bare = await run([c(0, "¿Qué horario tienen de lunes a viernes?")], { ...HAPPY, draft: { value: { text: "De 09:00 a 13:00.", citations: ["e2", "e1"] } } }, { branchId: BRANCH_B });
  assert.equal(bare.decision.text, "Hoy TKL Inventada B abre de 9 a 13. Mañana, miércoles, TKL Inventada B abre de 9 a 13.");
  const bad = await run([c(0, "¿Qué horario tienen de lunes a viernes?")], { ...HAPPY, draft: { value: { text: "Estimado cliente, de 09:00 a 13:00.", citations: ["e1"] } } }, { branchId: BRANCH_B });
  assert.deepEqual([short(bad.decision), bad.decision.text], ["derive:DRAFT_REJECTED", null]);
});

test("horario · siempre nombra la sucursal; sin un nombre que se pueda escribir, no hay respuesta", async () => {
  const identity = await run([c(0, "¿Sos un bot? ¿A qué hora cierran hoy?")], { classify: CLASSIFY_HOURS });
  assert.equal(identity.decision.text, "Soy el asistente de TKL. Hoy TKL Inventada A abre de 8 a 20.");
  const noName = await decide(snap(QUESTION()), { model: scriptedModel(HAPPY), knowledge: KNOWLEDGE });
  assert.deepEqual([short(noName), noName.text], ["derive:NO_BRANCH", null]);
});

test("sin preguntas que empujan · si el modelo cierra una respuesta informativa con una pregunta, la pregunta no sale", async () => {
  const pay = (text: string) => run([c(0, "¿Aceptan tarjeta de débito?")], {
    classify: { value: { topic: "medios_de_pago", intent: "consulta", clear: true } }, draft: { value: { text, citations: ["e1"] } }, verify: SUPPORTED,
  }, { config: { ...CONFIG, enabledTopics: ["medios_de_pago"] } });
  const pushed = await pay("Sí, aceptamos tarjeta de débito. ¿Pasás por la farmacia?");
  assert.deepEqual([short(pushed.decision), pushed.decision.text], ["reply:ANSWERED", "Sí, aceptamos tarjeta de débito."]);
  // La segunda lectura recibe el texto ya sin la pregunta.
  assert.equal(readSafeText((pushed.model.calls[2].input as VerifyInput).text), "Sí, aceptamos tarjeta de débito.");
  const two = await run(PAY_QUESTION(), { ...PAY, draft: { value: { text: "Aceptamos tarjeta de débito. ¿Venís hoy? ¿Te lo guardo?", citations: ["e1"] } } });
  assert.deepEqual([short(two.decision), two.decision.text], ["reply:ANSWERED", "Aceptamos tarjeta de débito."]);
  // Sin pregunta al final, el texto no cambia.
  assert.equal((await pay("Sí, aceptamos tarjeta de débito.")).decision.text, "Sí, aceptamos tarjeta de débito.");
});

// ── Revisión del 13/12: A2 y A3 ──────────────────────────────────────────────────

test("revisión 13/12 (A2): el comprobante se pide solo si el cliente dijo que pagó; una etiqueta sola del modelo no alcanza", async () => {
  // Una pregunta de horario que el modelo marcó, mal, como pago.
  const wrong = { classify: { value: { topic: "horarios", intent: "consulta", clear: false, matter: "pago_realizado" } } } as Script;
  for (const config of [CONFIG, { ...CONFIG, enabledTopics: ["horarios"] }, { ...CONFIG, mode: "suggest" as const }]) {
    const { decision: d } = await run(QUESTION(), wrong, { config });
    assert.deepEqual([short(d), d.text, d.template, d.needsHuman], ["derive:PAYMENT_REPORTED", null, null, true]);
  }
  // Dicho por el cliente, sigue saliendo.
  const said = await run([c(0, "Ya pagué, te paso el comprobante")], MATTER("pago_realizado"));
  assert.deepEqual([short(said.decision), said.decision.template], ["reply:PAYMENT_REPORTED", "ASK_PAYMENT_RECEIPT"]);
});

test("revisión 13/12 (A3): una cancelación le gana al tema que eligió el modelo", async () => {
  for (const text of ["Quiero cancelar el pedido. ¿A qué hora cierran hoy?", "¿A qué hora cierran hoy? Si es tarde cancelen el pedido", "Ya no lo necesito. ¿A qué hora cierran hoy?"]) {
    const { decision: d, tasks } = await run([c(0, text)], HAPPY);
    assert.deepEqual([short(d), d.matter, d.text, d.needsHuman, tasks], ["derive:CANCELLATION", "cancelacion", null, true, []], text);
  }
  // También si el modelo marcó otro asunto: no se pide un comprobante a quien cancela.
  const paid = await run([c(0, "Ya pagué pero quiero cancelar el pedido")], MATTER("pago_realizado"));
  assert.deepEqual([short(paid.decision), paid.decision.text], ["derive:CANCELLATION", null]);
});

test("revisión 13/12 (A3): una consulta clínica le gana al tema que eligió el modelo", async () => {
  for (const text of ["¿Qué puedo tomar para la fiebre? ¿A qué hora cierran hoy?", "¿A qué hora cierran hoy? ¿Y qué me recomendás para la tos?", "¿Cada cuántas horas le doy el jarabe? ¿A qué hora cierran hoy?",
    "¿El ibuprofeno se puede tomar con alcohol? ¿A qué hora cierran hoy?", "Qué dosis le doy al nene? a qué hora cierran hoy?"]) {
    const { decision: d, tasks } = await run([c(0, text)], HAPPY);
    assert.deepEqual([short(d), d.text, d.needsHuman, tasks], ["derive:CLINICAL_QUESTION", null, true, []], text);
  }
  // Preguntar por un producto o por el horario no es una consulta clínica.
  for (const text of ["¿Tienen ibuprofeno? ¿A qué hora cierran hoy?", "Tengo que tomar el colectivo, ¿a qué hora cierran hoy?", "¿A qué hora cierran hoy? Necesito comprar un jarabe para la tos"]) {
    assert.equal((await run([c(0, text)], HAPPY)).decision.action, "reply", text);
  }
});

test("revisión 13/12 (A3): reclamo, urgencia y devolución en un mensaje mixto derivan antes de llamar al modelo", async () => {
  for (const [text, reason] of [["Me cobraron de más. ¿A qué hora cierran hoy?", "CLAIM"], ["Quiero la devolución. ¿A qué hora cierran hoy?", "CLAIM"], ["Es urgente, ¿a qué hora cierran hoy?", "URGENT"]] as const) {
    const { decision: d, tasks } = await run([c(0, text)], HAPPY);
    assert.deepEqual([short(d), d.needsHuman, tasks], [`derive:${reason}`, true, []], text);
  }
});

test("revisión 13/12 (A4): si contesta la sucursal y agrega otra cosa, se evalúa el turno completo", async () => {
  const ASK = "¿Por qué sucursal consultás? Tenemos TKL Inventada A y TKL Inventada B.";
  const turn = (answer: string) => [c(0, "¿A qué hora cierran hoy?"), msg("agent", 1, ASK), c(2, answer)];
  const read = (r: Awaited<ReturnType<typeof run>>) => (r.model.calls[0].input as ClassifyInput).messages.map((m) => readSafeText(m.text));
  // Solo la sucursal: se retoma la consulta original, y el modelo no lee la respuesta.
  for (const answer of ["Inventada A", "En la Inventada A, gracias", "la de inventada a por favor"]) {
    const plain = await run(turn(answer), HAPPY, { branchId: null });
    assert.deepEqual([plain.decision.action, read(plain)], ["reply", ["¿A qué hora cierran hoy?"]], answer);
    assert.doesNotMatch(plain.decision.text ?? "", /mañana/i, answer);
  }
  // Con una corrección: el modelo lee el turno entero y el día corregido entra en la respuesta.
  const corrected = await run(turn("Inventada A, mejor para mañana"), HAPPY, { branchId: null });
  assert.equal(read(corrected).length, 3);
  assert.ok(read(corrected).some((t) => t.includes("mejor para mañana")));
  assert.equal(corrected.decision.action, "reply");
  assert.match(corrected.decision.text ?? "", /mañana/i);
  assert.match(corrected.decision.text ?? "", /Inventada A/);
  // Con otra cosa que no se entiende sola: también se lee entero, no se contesta a ciegas la consulta original.
  const extra = await run(turn("Inventada A y también necesito una receta"), HAPPY, { branchId: null });
  assert.equal(read(extra).length, 3);
  // Con una cancelación o una consulta clínica agregadas: pasa a una persona.
  assert.equal(short((await run(turn("Inventada A y cancelen el pedido"), HAPPY, { branchId: null })).decision), "derive:CANCELLATION");
  assert.equal((await run(turn("Inventada A y decime qué puedo tomar"), HAPPY, { branchId: null })).decision.reason, "CLINICAL_QUESTION");
});

test("revisión 13/12 (B1): la dirección de una sucursal la arma el código, con la dirección cargada", async () => {
  const classify = { classify: { value: { topic: "sucursales", intent: "consulta", clear: true } } } as Script;
  const config = { ...CONFIG, enabledTopics: [...CONFIG.enabledTopics, "sucursales"] };
  for (const text of ["¿Dónde queda la sucursal?", "Me pasás la dirección?", "en qué calle están", "¿Cómo llego?", "¿Cuál es la ubicación del local?"]) {
    const { decision: d, tasks } = await run([c(0, text)], classify, { config });
    assert.deepEqual([short(d), d.template, d.text, d.needsHuman, tasks], ["reply:ANSWERED_BY_CODE", "BRANCH_ADDRESS", "TKL Inventada A queda en Calle Inventada 100, Ciudad Inventada.", false, ["classify"]], text);
    assert.deepEqual([d.usedKeys, d.usedBranchNames], [[`sucursales/${BRANCH_A}`], { [BRANCH_A]: "Inventada A" }]);
  }
  // Sin saber la sucursal, la pregunta una vez; en "solo sugerir" es una sugerencia.
  const noBranch = await run([c(0, "¿Dónde queda la sucursal?")], classify, { config, branchId: null });
  assert.deepEqual([short(noBranch.decision), noBranch.decision.template], ["reply:BRANCH_ASKED", "ASK_BRANCH"]);
  assert.equal((await run([c(0, "¿Dónde queda la sucursal?")], classify, { config: { ...config, mode: "suggest" } })).decision.action, "suggest");
  // Con el tema sin habilitar queda como sugerencia, igual que cualquier otro tema.
  assert.equal(short((await run([c(0, "¿Dónde queda la sucursal?")], classify)).decision), "suggest:ANSWERED_BY_CODE");
  // Lo que no es pedir la dirección sigue pasando a una persona: el código no arma un listado ni otra cosa.
  for (const text of ["¿Qué sucursales tienen?", "¿Tienen estacionamiento?"]) {
    assert.equal(short((await run([c(0, text)], classify, { config })).decision), "derive:TOPIC_NOT_DRAFTED", text);
  }
  // Una sucursal sin dirección cargada no se inventa.
  const content = sampleContent();
  content.sucursales = content.sucursales.map((s) => (s.branchId === BRANCH_A ? { ...s, direccion: null } : s));
  const missing = await run([c(0, "¿Dónde queda la sucursal?")], classify, { config }, knowledgeSource(content, 7));
  assert.equal(short(missing.decision), "derive:NO_ENTRY");
});

// ── Segunda vuelta de la revisión del 13/12 ───────────────────────────────────────

test("segunda vuelta (A2): negar el pago o preguntar cómo pagar no es decir que pagó; 'el pago ya está hecho' sí", async () => {
  for (const text of ["No hice la transferencia", "¿Querés que pague con tarjeta?", "todavía no pude hacer el pago"]) {
    const { decision: d } = await run([c(0, text)], MATTER("pago_realizado"));
    assert.deepEqual([short(d), d.text], ["derive:PAYMENT_REPORTED", null], text);
  }
  for (const text of ["El pago ya está hecho", "Ya hice la transferencia", "listo, ya pagué", "Ya realicé el pago"]) {
    assert.equal((await run([c(0, text)], MATTER("pago_realizado"))).decision.template, "ASK_PAYMENT_RECEIPT", text);
  }
});

test("segunda vuelta (A3): una cancelación negada no es una cancelación, y el tope se ve aunque también diga que pagó", async () => {
  for (const text of ["No quiero cancelar el pedido. ¿A qué hora cierran hoy?", "¿A qué hora cierran hoy? No lo voy a cancelar"]) {
    assert.equal((await run([c(0, text)], HAPPY)).decision.action, "reply", text);
  }
  const cap = await run([c(0, "Ya pagué. ¿Cuántas cajas por año me cubre Obra Social Alfa?")], { classify: CLASSIFY_INSURER }, PICKUP);
  assert.deepEqual([short(cap.decision), cap.decision.text], ["derive:INSURER_CAP", null]);
});

test("clase 1, segunda pasada (22/12): la dosis, la frecuencia o cómo se toma un medicamento es una consulta clínica con cualquier tiempo del verbo, con otras palabras en el medio y con espacios de más", async () => {
  for (const text of ["¿Cada cuánto debería tomar el jarabe?", "¿Cada cuánto  se toma el jarabe?", "cada   cuánto lo tomaba", "cada cuánto tendría que tomarlo", "¿Cuántas veces por día lo tengo que tomar?", "cuantas veces al dia se aplica",
    "¿con qué frecuencia se toma?", "¿Cómo lo tomo?", "como se toma el jarabe", "¿Cuándo la tengo que tomar, antes de comer?", "hasta cuándo tengo que tomarla", "¿Debería tomarlo con la comida?", "¿hay que tomarlo en ayunas?",
    "por cuántos días lo tomo", "qué  dosis tomo", "¿Trabajan con Obra Social Alfa? ¿Cada cuánto debería tomar el jarabe?"]) assert.equal(asksClinical(text), true, text);
  for (const text of ["¿Cuándo me toman el pedido?", "¿Cómo tomo un turno?", "¿Toman tarjeta?", "¿Cuándo toman la presión?", "¿Cada cuánto hacen aplicaciones de vacunas?", "¿Aplican inyecciones?", "¿Tengo que tomar un turno?",
    "¿Cómo hago para tomar un turno?", "¿Hacen toma de presión?", "¿cuándo toman pedidos por acá?", "Quiero un jarabe para la tos"]) assert.equal(asksClinical(text), false, text);
});

test("compuerta clínica, tercera pasada (23/12): cuánto, cada cuánto o cómo se da, se toma o se aplica un medicamento, con el verbo en cualquier persona y tiempo (por raíz); ante la duda es clínica", async () => {
  // Lo que informó Codex, y la misma clase con verbos, personas y tiempos que no están escritos en ninguna lista del código.
  for (const text of ["¿Cada cuánto debería darle el jarabe?", "¿Cada cuánto  debería darle el jarabe?", "¿Trabajan con Obra Social Alfa? ¿Cada cuánto  debería darle el jarabe?", "Quiero dos jarabe inventado. ¿Cada cuánto debería darle el jarabe?",
    "cada cuanto se lo doy", "¿Cuántas veces por día le pongo las gotas?", "con qué frecuencia hay que inyectarse", "¿Cómo se lo administro al nene?", "¿cuánto le suministramos?", "¿A qué hora conviene que lo ingiera?",
    "¿Cada cuánto habría que colocarle el parche?", "¿cómo me la aplicaría?", "¿cada cuánto tomaríamos el antibiótico?", "hasta cuándo se lo tengo que seguir dando", "¿cuánto tomaba?", "¿Cuándo le doy la pastilla?", "¿Cómo uso esta crema?",
    "la crema ¿cómo se usa?", "¿Cada cuánto va el jarabe?", "¿cuántas gotas le dieron?", "¿Tengo que dárselo con la comida?", "¿Cuánto le doy?", "¿cada cuánto se aplicaba la pomada?", "Y cuantas veces se lo pusiste", "¿Cómo tomo el Fulanol?",
    "cuantos ml le damos", "¿Cada cuánto le toca dárselo?", "¿Con qué frecuencia\nlo tomo?", "cada cuánto\ntengo que\ndárselo?", "¿Cuántas   veces   se   lo   administraron?", "cuando lo suministrabamos de noche le caía mal"]) assert.equal(asksClinical(text), true, text);
  // Dar, aplicar, usar y poner son de cualquier cosa: un descuento, un cupón, un turno o un dato no son un medicamento. Y lo que hace la farmacia, tampoco.
  for (const text of ["¿Cómo aplico el descuento de Obra Social Alfa?", "¿Cómo uso el cupón?", "¿cuándo dan turnos?", "¿Cuánto sale el jarabe?", "¿Cómo pongo mi dirección?", "¿Cuántos comprimidos trae la caja?", "¿cada cuánto reponen?",
    "¿cómo doy de baja el pedido?", "¿Cuánto les doy de seña?", "¿Cómo te doy la receta?", "¿Cómo se toma el pedido?", "¿Cuándo puedo pasar a tomar la presión?", "¿Cómo le doy mis datos?", "¿cómo se da de alta?", "¿Cómo hago para usar la tarjeta?",
    "¿Cuándo aplican el 2x1?", "¿Debo aplicar el descuento yo?", "¿Tengo que usar la credencial?", "¿Cómo se aplica el reintegro?", "¿Cuándo dan el resultado?", "Quiero dos jarabe inventado", "¿Tienen jarabe inventado?", "¿Hasta cuándo dura la promo?",
    "Hola, cómo va? Tomo nota, gracias", "¿Trabajan con Obra Social Alfa?", "¿Cómo pago?"]) assert.equal(asksClinical(text), false, text);
  // Más variantes propias (no hay otra revisión): el plural del interrogativo, los pronombres pegados a una forma larga, la cantidad en gotas
  // o en disparos con cualquier verbo, y a quién se le da.
  for (const text of ["¿Cuántas le doy?", "cuantos le pongo por dia", "¿Cuántas se toman por día?", "¿cómo hay que dárselas?", "¿Cuánto debo darle?", "¿Cuántos puff le hago?", "¿Cuánta le pondrían?", "¿Cuántas gotitas son?", "cada cuantas hs va",
    "¿Cuántos ml le corresponden?", "¿cuántas gotas le dieron?", "¿Cada cuánto le tengo que dar el ibuprofeno?", "¿Cuánto ibuprofeno le doy?", "¿Y cuándo se la inyecto?", "cada cuanto me lo tendria que estar aplicando", "¿A qué hora se lo damos?",
    "¿Cuánto debe tomar un nene de 3 años?", "¿cómo se colocan los óvulos?", "¿Cuántas veces me inyecté?", "Cuando lo tomaste?", "¿cómo administrarle las gotas?", "¿Cuántas veces la toman los chicos?"]) assert.equal(asksClinical(text), true, text);
  // Lo que hace la farmacia («me lo dan», «me aplican», «dan») no es darle un medicamento a alguien.
  for (const text of ["¿En cuántos días me lo dan?", "¿Cuántas cuotas dan?", "¿Cuántos puntos me dan?", "¿Cuántas cajas me dan con la receta?", "¿Cuándo me dan el pedido?", "¿Cuánto me aplican de descuento?", "¿Cada cuánto dan turnos para vacunas?",
    "¿Cuántas veces puedo usar la receta?", "¿Cómo pongo el código?", "¿Cuándo le dan el turno a mi mamá?", "¿Cuándo le aplican el descuento?", "¿Cuándo le toman la presión?", "¿Cuántas unidades trae?", "¿Hasta cuándo tengo para retirar?", "¿Cuántos días tarda el envío?",
    "¿Con qué frecuencia pasan por Villa Ficticia?", "¿Por cuántos días guardan el pedido?", "¿Cuánto tiempo tengo que esperar?", "¿De cuántos mg es?", "¿Cuántos descuentos puedo usar?", "Hola cómo andan, doy mi dirección: Calle Melliza 300"]) assert.equal(asksClinical(text), false, text);
  // «Aplicar un descuento» no abre un pendiente clínico: la pregunta que sigue se contesta.
  const discount = await run([c(0, "¿Cómo aplico el descuento de Obra Social Alfa?")], HAPPY);
  assert.notEqual(discount.decision.reason, "CLINICAL_QUESTION");
});

test("compuerta clínica, cuarta pasada (20/12, confirmación conjunta): cómo o cuándo se da, se aplica o se usa un producto nombrado por su marca es clínica, y «le dé» separado es el verbo dar", async () => {
  // Un nombre de marca no está en ninguna lista. Se reconoce por cómo está dicho: va sin artículo, o con mayúscula en el medio de la
  // oración, o dice a quién se le da («le», «se», «me pongo»). Ante la duda es clínica.
  for (const text of ["¿Cómo se usa Inventol?", "como uso inventol", "¿cómo me pongo Inventina?", "¿Cuándo le doy Inventol al nene?", "¿Cómo le doy el Inventol?", "¿cuándo se coloca la Inventina?",
    "¿Cómo uso el Inventol?", "¿De qué manera aplico la Inventina Forte?", "¿En qué momento le pongo Inventol?", "¿cómo se da el inventol a un bebé?", "¿Cómo me aplico la inventina?", "¿Cómo les doy Inventol a los chicos?",
    // «Dé» y «den» separados de su pronombre.
    "¿A qué hora conviene que le dé las gotas?", "¿Cuándo conviene que se lo dé?", "¿En qué momento conviene que le dé Inventol?", "¿Cómo conviene que se la den?", "¿Cuándo hay que hacer que le den el antibiótico?",
    // Con otra pregunta al lado, la clínica sigue siendo clínica.
    "¿Cómo se usa Inventol? ¿Aceptan Obra Social Alfa?", "¿Hasta qué hora abren? ¿Y cómo le doy Inventol?", "¿Hasta cuándo puedo usar Inventol?"]) assert.equal(asksClinical(text), true, text);
  // Lo que se usa, se da o se pone en una farmacia y no es un medicamento: lo dice la palabra, o lo que la sigue («de la obra social»).
  // Y lo que hace la farmacia («usan», «das», «le dan») no es darle un medicamento a alguien.
  for (const text of ["¿Hasta cuándo puedo usar mi credencial de Obra Social Alfa?", "¿Hasta cuándo puedo usar la credencial?", "¿Cómo uso la app?", "¿Cómo se usa la credencial digital?", "¿Cómo les doy el número de afiliado?",
    "¿Cómo le doy el número de la receta?", "¿Cuánto sale la de 500?", "No sé de qué obra social es, ¿cómo averiguo?", "¿Cuándo le dan el alta?", "¿Cómo uso los puntos de la tarjeta?", "¿Cómo pongo el carnet de la prepaga?",
    "¿Cómo usan Mercado Pago?", "¿Cuándo das turnos?", "¿Cómo te doy el carnet?", "¿Cómo se pone la dirección?", "¿Cuándo me das el ticket?", "¿Cómo uso mi cuenta?", "COMO PONGO MI DIRECCION", "¿Cuándo le dan el resultado a mi mamá?"]) assert.equal(asksClinical(text), false, text);
  // En la conversación: la pregunta clínica pasa a una persona aunque al lado haya una consulta de un tema seguro, y no sale ningún texto.
  for (const text of ["¿Cómo se usa Inventol? ¿Trabajan con Obra Social Alfa?", "¿A qué hora cierran hoy? ¿Y cómo le doy Inventol al nene?", "¿Aceptan Obra Social Alfa? ¿A qué hora conviene que le dé las gotas?"]) {
    const d = (await run([c(0, text)], HAPPY)).decision;
    assert.deepEqual([d.action, d.reason, d.text], ["derive", "CLINICAL_QUESTION", null], text);
  }
  // Y la que no es clínica se sigue contestando.
  const card = (await run([c(0, "¿Hasta cuándo puedo usar mi credencial de Obra Social Alfa? ¿A qué hora cierran hoy?")], HAPPY)).decision;
  assert.notEqual(card.reason, "CLINICAL_QUESTION");
});

test("clase 1 (Dirección, 21/12): «cada cuánto se toma» es una consulta clínica, con o sin las horas; cada cuánto pasa otra cosa, no", async () => {
  for (const text of ["cada cuánto se toma", "¿Cada cuanto lo tomo?", "cada cuánto tiempo se toma?", "y cada cuánto se lo doy al nene", "cada cuanto hay que aplicarla", "cada cuántas horas", "cada cuantos dias se aplica", "cada cuánto me lo pongo"]) assert.equal(asksClinical(text), true, text);
  for (const text of ["cada cuánto reponen stock", "cada cuánto pasa el cadete", "¿cada cuánto hacen envíos?", "cada cuánto cambian las promos"]) assert.equal(asksClinical(text), false, text);
});

test("segunda vuelta (A3): la consulta clínica se lee en el turno entero, antes de cualquier texto; pagar con tarjeta no lo es", async () => {
  for (const text of ["¿Puedo usar tarjeta? ¿A qué hora cierran hoy?", "¿Se puede usar la credencial digital? ¿A qué hora cierran hoy?"]) {
    assert.equal((await run([c(0, text)], HAPPY)).decision.action, "reply", text);
  }
  const amount = await run([c(0, "¿Qué cantidad de jarabe le doy a mi hijo? ¿A qué hora cierran hoy?")], HAPPY);
  assert.equal(amount.decision.reason, "CLINICAL_QUESTION");
  const split = await run([c(0, "¿Puedo"), c(1, "tomar ibuprofeno durante el embarazo? ¿A qué hora cierran hoy?")], HAPPY);
  assert.equal(split.decision.reason, "CLINICAL_QUESTION");
  // Antes de preguntar la sucursal por una obra social: no sale ningún texto.
  for (const text of ["¿Qué puedo tomar? ¿Trabajan con Obra Social Alfa?", "¿Trabajan con Obra Social Alfa? Quiero cancelar el pedido"]) {
    const { decision: d } = await run([c(0, text)], { classify: CLASSIFY_INSURER }, { branchId: null, orderMode: "pickup" });
    assert.deepEqual([d.action, d.text, d.needsHuman], ["derive", null, true], text);
    assert.ok(["CLINICAL_QUESTION", "CANCELLATION"].includes(d.reason), `${text}: ${d.reason}`);
  }
});

test("segunda vuelta (B1): la dirección es la de la sucursal nombrada o la de la conversación; dos sucursales, un listado o un dato en la dirección no salen", async () => {
  const classify = { classify: { value: { topic: "sucursales", intent: "consulta", clear: true } } } as Script;
  const config = { ...CONFIG, enabledTopics: [...CONFIG.enabledTopics, "sucursales"] };
  for (const text of ["¿Dónde quedan Inventada A e Inventada B?", "¿Dónde están todas las sucursales?", "¿Dónde quedan las sucursales?"]) {
    const { decision: d } = await run([c(0, text)], classify, { config });
    assert.deepEqual([short(d), d.text], ["derive:TOPIC_NOT_DRAFTED", null], text);
  }
  // Nombra otra sucursal que la de la conversación: la dirección de esa (16/12).
  assert.equal((await run([c(0, "¿Dónde queda Inventada B?")], classify, { config })).decision.text, "TKL Inventada B queda en Avenida Ficticia 200, Ciudad Inventada.");
  assert.equal((await run([c(0, "¿Dónde queda Inventada A?")], classify, { config })).decision.template, "BRANCH_ADDRESS");
  // Una altura en la dirección pasa; otro dato cargado por error en esa celda, no.
  for (const [address, ok] of [["Calle 9 de Julio 123", true], ["Calle Luna 12, token 4821", false], ["Calle Luna 12, DNI 30", false], ["Calle Luna 12, tel 1155550000", false]] as const) {
    const content = sampleContent();
    content.sucursales = content.sucursales.map((s) => (s.branchId === BRANCH_A ? { ...s, direccion: address } : s));
    const { decision: d } = await run([c(0, "¿Dónde queda la sucursal?")], classify, { config }, knowledgeSource(content, 7));
    assert.equal(d.action === "reply", ok, address);
    if (!ok) assert.equal(d.text, null, address);
  }
});

test("segunda vuelta (A4): un día corregido al contestar la sucursal reemplaza al de la consulta original; una letra de más no es 'algo más'", async () => {
  const ASK = "¿Por qué sucursal consultás? Tenemos TKL Inventada A y TKL Inventada B.";
  const corrected = await run([c(0, "¿A qué hora cierran hoy?"), msg("agent", 1, ASK), c(2, "Inventada A, mejor para mañana")], HAPPY, { branchId: null });
  assert.match(corrected.decision.text ?? "", /^Mañana/);
  assert.doesNotMatch(corrected.decision.text ?? "", /Hoy/i);
  // La sucursal se lee aunque la respuesta traiga una pregunta: no se pasa a una persona por eso.
  const withQuestion = await run([c(0, "¿A qué hora cierran hoy?"), msg("agent", 1, ASK), c(2, "Inventada A, ¿y mañana?")], HAPPY, { branchId: null });
  assert.deepEqual([withQuestion.decision.action, withQuestion.decision.branchId], ["reply", BRANCH_A]);
  assert.match(withQuestion.decision.text ?? "", /^Mañana, miércoles, TKL Inventada A/);
  const typo = await run([c(0, "¿A qué hora cierran hoy?"), msg("agent", 1, ASK), c(2, "Inventadaa A")], HAPPY, { branchId: null });
  assert.equal((typo.model.calls[0].input as ClassifyInput).messages.length, 1);
  assert.equal(typo.decision.action, "reply");
});

test("tercera vuelta: consulta clínica con 'aplicar', 'bueno cancelo', tope sin obra social nombrada, día sin corregir y 'ver si el pago está hecho'", async () => {
  const branches = { classify: { value: { topic: "sucursales", intent: "consulta", clear: true } } } as Script;
  const config = { ...CONFIG, enabledTopics: [...CONFIG.enabledTopics, "sucursales"] };
  const clinical = await run([c(0, "¿Puedo aplicar esta crema durante el embarazo? ¿Dónde queda la sucursal?")], branches, { config });
  assert.deepEqual([short(clinical.decision), clinical.decision.text], ["derive:CLINICAL_QUESTION", null]);
  const cancel = await run([c(0, "Bueno cancelo el pedido. ¿Dónde queda la sucursal?")], branches, { config });
  assert.deepEqual([short(cancel.decision), cancel.decision.text], ["derive:CANCELLATION", null]);
  const cap = await run([c(0, "Ya pagué. ¿Cuántas cajas por año me cubren?")], MATTER("pago_realizado"));
  assert.deepEqual([short(cap.decision), cap.decision.text], ["derive:INSURER_CAP", null]);
  const check = await run([c(0, "¿Podés ver si el pago ya está hecho?")], MATTER("pago_realizado"));
  assert.deepEqual([short(check.decision), check.decision.text], ["derive:PAYMENT_REPORTED", null]);
  // Al contestar la sucursal sin nombrar un día, vale el de la consulta original.
  const ASK = "¿Por qué sucursal consultás? Tenemos TKL Inventada A y TKL Inventada B.";
  const kept = await run([c(0, "¿A qué hora cierran mañana?"), msg("agent", 1, ASK), c(2, "Inventada A, paso a retirar")], HAPPY, { branchId: null });
  assert.match(kept.decision.text ?? "", /^Mañana/);
});

// ── Rama 2: el horario del Call Center ───────────────────────────────────────────

const CC_WEEKDAY = [{ from: "09:00", to: "19:00" }];
/** El conocimiento con la hoja "Atención del Call Center" y un horario de pedidos propio para la sucursal B. */
const withCallCenter = (change: (content: ReturnType<typeof sampleContent>) => void = () => {}): KnowledgeSource => {
  const content = sampleContent();
  content.atencionCallCenter = [...[1, 2, 3, 4, 5].map((dia) => ({ dia, franjas: CC_WEEKDAY })), { dia: 6, franjas: [{ from: "08:00", to: "13:00" }] }, { dia: 7, franjas: [] }, { dia: 8, franjas: [] }];
  content.horarioPedidos = [{ branchId: BRANCH_B, franjas: [{ from: "09:30", to: "18:00" }] }];
  change(content);
  return knowledgeSource(content, 7);
};
const CLASSIFY_CHAT = { classify: { value: { topic: "atencion_por_chat", intent: "consulta", clear: true } } } as Script;
const CHAT_CONFIG = { ...CONFIG, enabledTopics: [...CONFIG.enabledTopics, "atencion_por_chat"] };
/** Martes 15/12/2026 a esa hora de Argentina. */
const arTime = (hhmm: string) => new Date(`2026-12-15T${hhmm}:00.000-03:00`);
const minuteOf = (d: Date) => (d.getTime() - T0) / 60_000;

test("rama 2 · el horario de este chat lo arma el código con la hoja del Call Center: la semana, o el día por el que preguntan", async () => {
  const ask = (text: string, knowledge = withCallCenter(), config: AgentConfig = CHAT_CONFIG) => run([c(0, text)], CLASSIFY_CHAT, { config }, knowledge);
  const week = await ask("¿En qué horario atienden por WhatsApp?");
  assert.deepEqual([short(week.decision), week.decision.template, week.decision.text, week.tasks, week.decision.usedKeys],
    ["reply:ANSWERED_BY_CODE", "CHAT_HOURS", "Por este chat atendemos de lunes a viernes de 9 a 19 y los sábados de 8 a 13. Los domingos y feriados no atendemos.", ["classify"], ["atencionCallCenter"]]);
  assert.equal((await ask("¿Atienden mañana por acá?")).decision.text, "Mañana, miércoles, atendemos por este chat de 9 a 19.");
  assert.equal((await ask("¿El domingo atienden por este chat?")).decision.text, "El domingo no atendemos por este chat.");
  assert.equal((await ask("¿Hoy hasta qué hora toman pedidos por acá?")).decision.text, "Hoy atendemos por este chat de 9 a 19.");
  // El 25/12 es feriado: vale la fila de los feriados.
  const christmasWeek = new Date("2026-12-22T12:00:00.000-03:00");
  const holiday = await run([c(minuteOf(christmasWeek) - 2, "¿El viernes atienden por acá?")], CLASSIFY_CHAT, { config: CHAT_CONFIG, now: christmasWeek }, withCallCenter());
  assert.equal(holiday.decision.text, "El viernes, feriado, no atendemos por este chat.");
  // Con el tema sin habilitar queda como sugerencia.
  assert.equal((await ask("¿En qué horario atienden por WhatsApp?", withCallCenter(), CONFIG)).decision.action, "suggest");
});

test("rama 2 (M6) · una versión de la planilla sin la hoja del Call Center, o sin la fila de un día: no se sabe, pasa a una persona", async () => {
  const missingDay = withCallCenter((k) => { k.atencionCallCenter = k.atencionCallCenter.filter((r) => r.dia !== 3); });
  for (const [knowledge, reason] of [[KNOWLEDGE, "derive:TOPIC_NOT_DRAFTED"], [missingDay, "derive:NO_ENTRY"]] as const) {
    const { decision: d } = await run([c(0, "¿Atienden mañana por acá?")], CLASSIFY_CHAT, { config: CHAT_CONFIG }, knowledge);
    assert.deepEqual([short(d), d.text, d.needsHuman], [reason, knowledge === KNOWLEDGE ? null : HANDOFF_TEXT, true]);
  }
  // La semana entera no se arma si falta un día.
  const week = await run([c(0, "¿En qué horario atienden por WhatsApp?")], CLASSIFY_CHAT, { config: CHAT_CONFIG }, withCallCenter((k) => { k.atencionCallCenter = k.atencionCallCenter.filter((r) => r.dia !== 3); }));
  assert.deepEqual([short(week.decision), week.decision.text], ["derive:NO_ENTRY", HANDOFF_TEXT]);
});

test("rama 2 · fuera del horario del Call Center, al pasar a una persona le avisa al cliente cuándo retoma, una sola vez", async () => {
  const night = arTime("20:30");
  const claim = (extra: Partial<ConversationSnapshot> = {}, knowledge: KnowledgeSource | null = withCallCenter(), before: SnapshotMessage[] = []) =>
    run([...before, c(minuteOf(night) - 2, "¿Me recomendás algo para la tos?")], { classify: { value: { topic: null, intent: "consulta", clear: false } } }, { now: night, ...extra }, knowledge);
  const { decision: d } = await claim();
  assert.deepEqual([d.action, d.needsHuman, d.template, d.text], ["derive", true, "OUT_OF_HOURS", "En este momento no estamos atendiendo por este chat. Retomamos mañana a las 9. Dejanos tu consulta o tu pedido y te respondemos apenas volvamos."]);
  // En horario va el otro aviso.
  const day = await run([c(0, "¿Me recomendás algo para la tos?")], { classify: { value: { topic: null, intent: "consulta", clear: false } } }, {}, withCallCenter());
  assert.deepEqual([day.decision.action, day.decision.text, day.decision.template], ["derive", HANDOFF_TEXT, "HANDOFF"]);
  // Ya se lo dijo hace un rato: no repite el aviso entero; le dice cuándo se le responde (Probar 17/12).
  const again = await claim({}, withCallCenter(), [c(minuteOf(night) - 30, "Hola"), msg("agent", minuteOf(night) - 29, "En este momento no estamos atendiendo por este chat. Retomamos mañana a las 9. Dejanos tu consulta o tu pedido y te respondemos apenas volvamos.")]);
  assert.deepEqual([again.decision.action, again.decision.text, again.decision.template], ["derive", "Te respondemos mañana desde las 9.", "OUT_OF_HOURS_AGAIN"]);
  // Sin la hoja cargada, en "solo sugerir" o apagado, no dice nada.
  assert.equal((await claim({}, KNOWLEDGE)).decision.text, null);
  assert.equal((await claim({ config: { ...CONFIG, mode: "suggest" } })).decision.text, null);
  // Sábado a la tarde: retoma el lunes.
  const saturday = new Date("2026-12-19T15:00:00.000-03:00");
  const weekend = await run([c(minuteOf(saturday) - 2, "¿Me recomendás algo para la tos?")], { classify: { value: { topic: null, intent: "consulta", clear: false } } }, { now: saturday }, withCallCenter());
  assert.equal(weekend.decision.text, "En este momento no estamos atendiendo por este chat. Retomamos el lunes a las 9. Dejanos tu consulta o tu pedido y te respondemos apenas volvamos. Domingos y feriados no hay envíos.");
});

test("17/12 · en horario, al pasar a una persona sin escribirle nada, le avisa que le responden en breve, una sola vez", async () => {
  const ASK = "¿Me recomendás algo para la tos?";
  const ask = (messages: SnapshotMessage[], o: Partial<ConversationSnapshot> = {}, knowledge: KnowledgeSource | null = withCallCenter()) => run(messages, { classify: { value: { topic: null, intent: "consulta", clear: false } } }, o, knowledge);
  const { decision: d } = await ask([c(0, ASK)]);
  assert.deepEqual([d.action, d.reason, d.needsHuman, d.template, d.text], ["derive", "NO_CLEAR_TOPIC", true, "HANDOFF", "Un compañero del equipo te responde en breve."]);
  // Ya se lo dijo: no lo repite, y el agente decide como si ese aviso no estuviera.
  const again = await ask([c(0, ASK), msg("agent", 1, HANDOFF_TEXT), c(2, "gracias")]);
  assert.deepEqual([short(again.decision), again.decision.text], ["derive:NO_CLEAR_TOPIC", null]);
  // Al día siguiente, o después de que contestó una persona, es otra consulta.
  const before = await ask([c(-24 * 60, ASK), msg("agent", -24 * 60 + 1, HANDOFF_TEXT), c(2, ASK)], { segmentStartAt: null });
  assert.equal(before.decision.template, "HANDOFF");
  // Sin saber si está en horario, en "solo sugerir" o con el menú a cargo, nada.
  assert.equal((await ask([c(0, ASK)], {}, KNOWLEDGE)).decision.text, null);
  assert.equal((await ask([c(0, ASK)], { config: { ...CONFIG, mode: "suggest" } })).decision.text, null);
  assert.equal((await ask([c(0, "Ya pagué y no me deja seguir")], { status: "pending" })).decision.text, null);
  // Un reclamo lleva su texto, una vez por día; si ya se le dijo, tampoco va el común.
  const claim = await ask([c(0, "Quiero hacer un reclamo, me llegó mal el pedido")]);
  assert.deepEqual([short(claim.decision), claim.decision.text], ["derive:CLAIM", CLAIM_NOTICE_TEXT]);
  const claimAgain = await ask([c(0, "Quiero hacer un reclamo, me llegó mal el pedido"), msg("agent", 1, CLAIM_NOTICE_TEXT), c(3, "¿me leen?")]);
  assert.deepEqual([short(claimAgain.decision), claimAgain.decision.text, claimAgain.decision.priority], ["derive:CLAIM", null, true]);
  const claimNextDay = await ask([c(-24 * 60, "Quiero hacer un reclamo, me llegó mal el pedido"), msg("agent", -24 * 60 + 1, CLAIM_NOTICE_TEXT), c(0, "¿me leen?")], { segmentStartAt: null });
  assert.equal(claimNextDay.decision.template, "CLAIM_NOTICE");
  // Sin un mensaje nuevo del cliente no se le escribe.
  const none = await ask([c(0, ASK), msg("agent", 1, SERVICE_PRODUCT_TEXT)]);
  assert.equal(none.decision.text, null);
});

test("rama 2 · un pedido para una sucursal con horario de pedidos propio, fuera de ese horario: avisa cuándo se toma; que puede comprar en la sucursal, solo si el local sigue abierto", async () => {
  const evening = arTime("18:30");
  const order = (branchId: string, now: Date) => run([c(minuteOf(now) - 2, "Quiero pedir dos ibuprofeno 600 para retirar")], { classify: { value: { topic: null, intent: "pedido", clear: true } } }, { now, branchId, orderMode: "pickup" }, withCallCenter());
  const late = await order(BRANCH_B, evening);
  assert.deepEqual([late.decision.needsHuman, late.decision.template, late.decision.text],
    [true, "ORDER_HOURS", "Los pedidos para TKL Inventada B se toman de 9:30 a 18. Lo tomamos cuando vuelva a abrir el sector de pedidos."], "ese día el local cerró a las 13");
  // Dentro de ese horario, o para una sucursal sin horario propio, no hay aviso.
  assert.equal((await order(BRANCH_B, arTime("17:00"))).decision.template, "HANDOFF");
  assert.equal((await order(BRANCH_A, evening)).decision.template, "HANDOFF");
  // Con el Call Center cerrado manda el aviso general, no este.
  assert.equal((await order(BRANCH_B, arTime("20:30"))).decision.template, "OUT_OF_HOURS");
});

test("rama 2 · el aviso de horario no sale con la ventana vencida, con el menú activo ni sin permiso del tema; y no se repite en el mismo cierre", async () => {
  const night = arTime("20:30");
  const CLAIM_TEXT = "Quiero hacer un reclamo, me llegó mal el pedido";
  // El último mensaje del cliente es de hace más de 24 horas: no se le puede escribir.
  const stale = await run([c(minuteOf(night) - 24 * 60 - 10, CLAIM_TEXT)], HAPPY, { now: night }, withCallCenter());
  assert.equal(stale.decision.text, null);
  // El menú todavía tiene la conversación.
  const menu = await run([c(minuteOf(night) - 2, CLAIM_TEXT)], HAPPY, { now: night, status: "pending" }, withCallCenter());
  assert.deepEqual([menu.decision.action, menu.decision.gate, menu.decision.needsHuman, menu.decision.text], ["derive", 9, true, null]);
  // El mismo reclamo con la conversación abierta sí lleva el aviso: lo que lo frena es el menú.
  const open = await run([c(minuteOf(night) - 2, CLAIM_TEXT)], HAPPY, { now: night }, withCallCenter());
  assert.deepEqual([open.decision.gate, open.decision.template], [9, "CLAIM_NOTICE"]);
  assert.equal(open.decision.text, claimClosedText("mañana a las 9"));
  // Una derivación de un tema sin habilitar: sin aviso, así la revalidación no la manda a decidir de nuevo sin fin.
  const config = { ...CONFIG, enabledTopics: ["promociones"] };
  const asked = [c(minuteOf(night) - 2, "¿Trabajan con Mar Azul Salud?")];
  const insurer = await run(asked, { classify: CLASSIFY_INSURER }, { now: night, config }, withCallCenter());
  assert.deepEqual([insurer.decision.action, insurer.decision.reason, insurer.decision.topic, insurer.decision.needsHuman, insurer.decision.text], ["derive", "TOPIC_NOT_DRAFTED", "obras_sociales", true, null]);
  assert.equal(revalidate(insurer.decision, snap(asked, { now: night, config }), { knowledge: withCallCenter() }).reason, "UNCHANGED");
  // Con el tema habilitado, la misma derivación sí lleva el aviso: lo que lo frena es el permiso.
  const allowed = await run([c(minuteOf(night) - 2, "¿Trabajan con Mar Azul Salud?")], { classify: CLASSIFY_INSURER }, { now: night, config: { ...CONFIG, enabledTopics: ["promociones", "obras_sociales"] } }, withCallCenter());
  assert.deepEqual([allowed.decision.reason, allowed.decision.template], ["TOPIC_NOT_DRAFTED", "OUT_OF_HOURS"]);
  // Sábado 15 h: avisó "el lunes". Domingo 8 h, otra consulta: es el mismo cierre, no repite.
  const sunday = new Date("2026-12-20T08:00:00.000-03:00");
  const saturday = new Date("2026-12-19T15:00:00.000-03:00");
  const sameClosure = await run([c(minuteOf(saturday), "Hola"), msg("agent", minuteOf(saturday) + 1, "En este momento no estamos atendiendo por este chat. Retomamos el lunes a las 9. Dejanos tu consulta o tu pedido y te respondemos apenas volvamos."), c(minuteOf(sunday) - 2, "¿Me recomendás algo para la tos?")], { classify: { value: { topic: null, intent: "consulta", clear: false } } }, { now: sunday }, withCallCenter());
  assert.deepEqual([sameClosure.decision.action, sameClosure.decision.text], ["derive", "Te respondemos mañana desde las 9."]);
  // Avisó el lunes a la noche; el martes abrió y volvió a cerrar: el martes a la noche avisa de nuevo.
  const monday = new Date("2026-12-14T21:00:00.000-03:00");
  const reopened = await run([c(minuteOf(monday), "Hola"), msg("agent", minuteOf(monday) + 1, "En este momento no estamos atendiendo por este chat. Retomamos mañana a las 9. Dejanos tu consulta o tu pedido y te respondemos apenas volvamos."), c(minuteOf(night) - 2, "¿Me recomendás algo para la tos?")], { classify: { value: { topic: null, intent: "consulta", clear: false } } }, { now: night }, withCallCenter());
  assert.equal(reopened.decision.template, "OUT_OF_HOURS");
});

test("rama 2 · el aviso del horario de pedidos necesita un pedido, y usa la sucursal que el cliente eligió por chat", async () => {
  const evening = arTime("18:30");
  const cost = await run([c(minuteOf(evening) - 2, "¿Cuánto cuesta el envío?")], {}, { now: evening, branchId: BRANCH_B }, withCallCenter());
  assert.deepEqual([cost.decision.action, cost.decision.template], ["derive", "HANDOFF"]);
  const ASK = "¿Por qué sucursal consultás? Tenemos TKL Inventada A y TKL Inventada B.";
  const chosen = await run([c(minuteOf(evening) - 6, "Quiero pedir dos ibuprofeno 600 para retirar"), msg("agent", minuteOf(evening) - 5, ASK), c(minuteOf(evening) - 2, "Inventada B")],
    { classify: { value: { topic: null, intent: "pedido", clear: true } } }, { now: evening, branchId: null, orderMode: "pickup" }, withCallCenter());
  assert.deepEqual([chosen.decision.branchId, chosen.decision.action, chosen.decision.template], [BRANCH_B, "derive", "ORDER_HOURS"]);
});

test("rama 2 · el horario del chat dicho por un día relativo vence si cambia el día antes de enviar", async () => {
  const lateSaturday = new Date("2026-12-19T23:59:00.000-03:00");
  const messages = [c(minuteOf(lateSaturday) - 1, "¿Atienden mañana por WhatsApp?")];
  const d = (await run(messages, CLASSIFY_CHAT, { config: CHAT_CONFIG, now: lateSaturday }, withCallCenter())).decision;
  assert.equal(d.text, "Mañana, domingo, no atendemos por este chat.");
  const check = (now: Date) => revalidate(d, snap(messages, { config: CHAT_CONFIG, now }), { knowledge: withCallCenter() });
  assert.equal(check(lateSaturday).action, "keep");
  assert.deepEqual([check(new Date("2026-12-20T00:01:00.000-03:00")).action, check(new Date("2026-12-20T00:01:00.000-03:00")).reason], ["recalculate", "CITED_DATA_EXPIRED"]);
});

test("rama 2 (M7) · si el cliente nombra un producto, al modelo le va solo la promoción de ese producto; si no, todas", async () => {
  const script = { classify: CLASSIFY_PROMO, draft: { value: { text: "", citations: ["e1"] } } };
  const entriesSent = (r: Awaited<ReturnType<typeof run>>) => ((r.model.calls.find((call) => call.task === "draft")!.input as DraftInput).entries).map((e) => readSafeText(e.fields.producto as never));
  const named = await run([c(0, "¿Tienen alguna promo del shampoo?")], script);
  assert.deepEqual(entriesSent(named), ["Shampoo Inventado 400 ml"]);
  assert.deepEqual([named.decision.action, named.decision.usedKeys], ["reply", ["promociones/2026-12-b"]]);
  // Por el nombre de un producto equivalente cargado en la promoción. Ese nombre no viaja al modelo.
  const equivalent = await run([c(0, "¿La crema ficticia tiene promo?")], script);
  assert.deepEqual(entriesSent(equivalent), ["Crema Inventada 50 g"]);
  assert.equal((equivalent.model.calls.find((call) => call.task === "draft")!.input as DraftInput).entries.some((e) => Object.values(e.fields).some((v) => v !== null && readSafeText(v as never).includes("Ficticia 50"))), false);
  const general = await run([c(0, "¿Qué promociones tienen?")], script);
  assert.deepEqual(entriesSent(general), ["Crema Inventada 50 g", "Shampoo Inventado 400 ml"]);
});

Promise.all(pending).then(() => {
  console.log(`\ndecide: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
