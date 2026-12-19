/**
 * Revalidación de una decisión contra una foto nueva. Un caso por fila de la tabla de la Fase A
 * (5.2). Sin red y sin base. Todo inventado.
 *
 *   npx tsx src/lib/agent/revalidate.test.ts
 */
import assert from "node:assert/strict";
import { decide, type Decision } from "./core/decide";
import { DEFAULT_PRESCRIPTION_DOMAINS } from "./core/gate-patterns";
import type { KnowledgeSource } from "./core/model";
import { emptyForm } from "./core/order-form";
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

// Martes 15/12/2026, 12:00 de Argentina. La sucursal A abre de 08:00 a 20:00.
const T0 = new Date("2026-12-15T15:00:00.000Z").getTime();
const at = (minute: number) => new Date(T0 + minute * 60_000);
let seq = 0;
const msg = (author: MessageAuthor, minute: number, text: string): SnapshotMessage =>
  ({ id: `m${++seq}`, author, isInternalNote: false, at: at(minute), text, attachment: null });

const SCOPE = { provider: "prueba", accountId: "cuenta-1", inboxId: "inbox-1", channel: "whatsapp" };
const CONFIG: AgentConfig = { mode: "reply", enabledTopics: ["horarios", "promociones", "pedidos_y_pagos"], scopes: [SCOPE], prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS };
const plainSnap = (messages: SnapshotMessage[], o: Partial<ConversationSnapshot> = {}): ConversationSnapshot => snap(messages, o);
function snap(messages: SnapshotMessage[], o: Partial<ConversationSnapshot> = {}): ConversationSnapshot {
  return {
    ref: { ...SCOPE, conversationId: "conv-1" }, status: "open", assignee: { kind: "none" }, labels: [],
    messages, triggerMessageId: messages[messages.length - 1].id, now: at(1), segmentStartAt: at(-600),
    pending: { unconfirmedAgentSend: false, errorFlagged: false }, masterSwitch: true, config: CONFIG, branchId: BRANCH_A, metricsConfigVersion: 4, ...o,
  };
}

const KNOWLEDGE = knowledgeSource(sampleContent(), 7);
/** Los nombres de las sucursales: el horario siempre nombra la suya. */
const BN = { [BRANCH_A]: "Inventada A", [BRANCH_B]: "Inventada B" };
const HOURS: Script = {
  classify: { value: { topic: "horarios", intent: "consulta", clear: true } },
  draft: { value: { text: "Hoy TKL Inventada A abre de 08:00 a 20:00.", citations: ["e1"] } },
  verify: { value: { supported: true } },
};
const PROMO: Script = {
  classify: { value: { topic: "promociones", intent: "consulta", clear: true } },
  draft: { value: { text: "", citations: ["e2"] } },
};

/** Una respuesta lista, y la conversación tal como estaba al decidir. */
async function answered(script: Script = HOURS, text = "¿A qué hora cierran hoy?") {
  const messages = [msg("customer", 0, text)];
  const decision = await decide(snap(messages), { model: scriptedModel(script), knowledge: KNOWLEDGE, branchNames: BN });
  assert.equal(decision.action, "reply");
  return { decision, messages };
}
const check = (decision: Decision, s: ConversationSnapshot, knowledge: KnowledgeSource | null = KNOWLEDGE) => {
  const r = revalidate(decision, s, { knowledge, branchNames: BN });
  return `${r.action}:${r.reason}`;
};

test("nada cambió: mantener", async () => {
  const { decision, messages } = await answered();
  assert.equal(check(decision, snap(messages, { now: at(2) })), "keep:UNCHANGED");
});

test("llegó otro mensaje del cliente: recalcular con todo el contexto", async () => {
  const { decision, messages } = await answered();
  assert.equal(check(decision, snap([...messages, msg("customer", 2, "¿Y mañana?")], { now: at(3) })), "recalculate:NEW_CUSTOMER_MESSAGE");
});

test("un freno descarta: persona que escribió o tomó el caso, pausa, cierre, inbox, apagado, envío sin confirmar, marca de error", async () => {
  const { decision, messages } = await answered();
  const cases: [Partial<ConversationSnapshot> | SnapshotMessage[], string][] = [
    [[...messages, msg("operator", 2, "Hola, te ayudo")], "discard:HUMAN_WROTE"],
    [{ assignee: { kind: "human", id: "op-1" } }, "discard:HUMAN_ASSIGNED"],
    [{ labels: ["ia_pausa"] }, "discard:PAUSED"],
    [{ status: "resolved" }, "discard:RESOLVED"],
    [{ config: { ...CONFIG, scopes: [{ ...SCOPE, inboxId: "otro" }] } }, "discard:OUT_OF_SCOPE"],
    [{ config: { ...CONFIG, mode: "off" } }, "discard:MODE_OFF"],
    [{ pending: { unconfirmedAgentSend: true, errorFlagged: false } }, "discard:UNCONFIRMED_SEND"],
    [{ pending: { unconfirmedAgentSend: false, errorFlagged: true } }, "discard:ERROR_FLAGGED"],
  ];
  for (const [change, expected] of cases) {
    const s = Array.isArray(change) ? snap(change, { now: at(3) }) : snap(messages, { now: at(3), ...change });
    assert.equal(check(decision, s), expected);
  }
});

test("el interruptor general apagado descarta aunque el modo siga activo", async () => {
  const { decision, messages } = await answered();
  assert.equal(check(decision, snap(messages, { masterSwitch: false })), "discard:MASTER_SWITCH_OFF");
});

test("si coinciden un freno y un mensaje nuevo, manda el freno", async () => {
  const { decision, messages } = await answered();
  const s = snap([...messages, msg("customer", 2, "¿Y mañana?")], { now: at(3), labels: ["ia_pausa"] });
  assert.equal(check(decision, s), "discard:PAUSED");
});

test("un envío ya incierto al empezar: la decisión es callar, y sigue siendo callar", async () => {
  const messages = [msg("customer", 0, "¿A qué hora cierran hoy?")];
  const uncertain = { pending: { unconfirmedAgentSend: true, errorFlagged: false } };
  const decision = await decide(snap(messages, uncertain), { model: scriptedModel({}), knowledge: KNOWLEDGE, branchNames: BN });
  assert.deepEqual([decision.action, decision.reason], ["silent", "UNCONFIRMED_SEND"]);
  assert.equal(check(decision, snap(messages, uncertain)), "keep:UNCHANGED");
  // Una respuesta lista, en cambio, se descarta si aparece un envío incierto (ver el caso de los frenos).
});

test("se cerró la ventana de 24 horas: derivar", async () => {
  const { decision, messages } = await answered();
  assert.equal(check(decision, snap(messages, { now: at(24 * 60 + 5) })), "derive:WINDOW_CLOSED");
});

test("un dato citado dejó de valer: recalcular", async () => {
  const { decision, messages } = await answered();
  // Cambió la versión del conocimiento (así llega también una obra social que pasó a suspendida).
  assert.equal(check(decision, snap(messages), knowledgeSource(sampleContent(), 8)), "recalculate:KNOWLEDGE_VERSION_CHANGED");
  assert.equal(check(decision, snap(messages), null), "recalculate:KNOWLEDGE_VERSION_CHANGED");
  // Cambió la configuración de métricas.
  assert.equal(check(decision, snap(messages, { metricsConfigVersion: 5 })), "recalculate:METRICS_CONFIG_CHANGED");
  // Cambió la etiqueta de sucursal.
  assert.equal(check(decision, snap(messages, { branchId: BRANCH_B })), "recalculate:BRANCH_CHANGED");
  // Terminó el horario que la respuesta daba por abierto: las 20:00 de Argentina son 8 horas después.
  assert.equal(check(decision, snap(messages, { now: at(8 * 60 - 1) })), "keep:UNCHANGED");
  assert.equal(check(decision, snap(messages, { now: at(8 * 60) })), "recalculate:CITED_DATA_EXPIRED");
  // Cambió el día: "hoy" ya no es hoy.
  assert.equal(check(decision, snap(messages, { now: at(12 * 60 + 1) })), "recalculate:CITED_DATA_EXPIRED");
});

test("venció la promoción que se iba a ofrecer: recalcular", async () => {
  const { decision, messages } = await answered(PROMO, "¿Tienen alguna promo?");
  assert.equal(decision.reason, "ANSWERED_BY_CODE");
  assert.equal(check(decision, snap(messages, { now: at(5) })), "keep:UNCHANGED");
  // La "b" vale hasta el 20/12 inclusive. Una foto del 21, con la ventana abierta por un mensaje reciente no existe:
  // se prueba la regla del dato, con la misma conversación y la hora corrida dentro de la ventana.
  const content = sampleContent();
  content.promociones[1].hasta = "2026-12-14";
  assert.equal(check(decision, snap(messages, { now: at(5) }), knowledgeSource(content, 7)), "recalculate:CITED_DATA_EXPIRED");
});

test("17/12 · una respuesta de ayer no vale en un día especial de envíos: se arma de nuevo, con el aviso de ese día", async () => {
  const { decision, messages } = await answered(PROMO, "¿Tienen alguna promo?");
  const nextDay = snap(messages, { now: at(13 * 60) });
  const content = sampleContent();
  const plain = check(decision, nextDay, knowledgeSource(content, 7));
  content.enviosDiasEspeciales = [{ fecha: "2026-12-16", hasta: null, sinEnvios: true }];
  assert.notEqual(plain, "recalculate:CITED_DATA_EXPIRED");
  assert.equal(check(decision, nextDay, knowledgeSource(content, 7)), "recalculate:CITED_DATA_EXPIRED");
  assert.equal(check(decision, snap(messages, { now: at(5) }), knowledgeSource(content, 7)), plain === "keep:UNCHANGED" ? "keep:UNCHANGED" : check(decision, snap(messages, { now: at(5) })));
});

test("el modo ya no permite esa acción: se descarta esa acción", async () => {
  const { decision, messages } = await answered();
  // Pasó a "solo sugerir" con una respuesta pública lista.
  assert.equal(check(decision, snap(messages, { config: { ...CONFIG, mode: "suggest" } })), "discard:MODE_NO_LONGER_ALLOWS");
  // El tema se deshabilitó.
  assert.equal(check(decision, snap(messages, { config: { ...CONFIG, enabledTopics: ["promociones"] } })), "discard:MODE_NO_LONGER_ALLOWS");
  // Una sugerencia sigue valiendo si el modo pasa a responder.
  const suggested = await decide(snap(messages, { config: { ...CONFIG, mode: "suggest" } }), { model: scriptedModel(HOURS), knowledge: KNOWLEDGE, branchNames: BN });
  assert.equal(suggested.action, "suggest");
  assert.equal(check(suggested, snap(messages)), "keep:UNCHANGED");
});

test("el paso a 'solo sugerir' durante la redacción: la respuesta pública no sale", async () => {
  const messages = [msg("customer", 0, "¿A qué hora cierran hoy?")];
  // La foto con la que se decide es de antes del cambio; la de la revalidación, de después.
  const decision = await decide(snap(messages), { model: scriptedModel(HOURS), knowledge: KNOWLEDGE, branchNames: BN });
  assert.equal(decision.action, "reply");
  assert.equal(check(decision, snap(messages, { now: at(2), config: { ...CONFIG, mode: "suggest" } })), "discard:MODE_NO_LONGER_ALLOWS");
});

test("una derivación se mantiene si nada cambió, y se recalcula si una compuerta ahora da otra cosa", async () => {
  const messages = [msg("customer", 0, "¿cuánto sale el envío?")];
  const decision = await decide(snap(messages), { model: scriptedModel({}), knowledge: KNOWLEDGE, branchNames: BN });
  assert.deepEqual([decision.action, decision.gate], ["derive", 14]);
  assert.equal(check(decision, snap(messages, { now: at(2) })), "keep:UNCHANGED");
  // El agente avisó que deriva: la consulta de envío sigue siendo de una persona.
  const replied = [...messages, msg("agent", 2, "Te derivo con un operador.")];
  assert.equal(check(decision, snap(replied, { now: at(3) })), "keep:UNCHANGED");
  // La conversación se reabrió después: ese mensaje ya no es del tramo y la compuerta no frena.
  assert.equal(check(decision, snap(messages, { now: at(3), segmentStartAt: at(1) })), "recalculate:SEGMENT_CHANGED");
});

test("17/12 · si el menú retoma la palabra después de un pago, se decide de nuevo para que quede marcado", async () => {
  const messages = [msg("customer", 0, "Ya pagué")];
  const config = { ...CONFIG, enabledTopics: ["pedidos_y_pagos"] };
  const model = scriptedModel({ classify: { value: { topic: null, intent: "otro", clear: false, matter: "pago_realizado" } } });
  const decision = await decide(snap(messages, { config }), { model, knowledge: KNOWLEDGE, branchNames: BN });
  assert.deepEqual([decision.action, decision.reason], ["reply", "PAYMENT_REPORTED"]);
  assert.equal(check(decision, snap([...messages, msg("bot", 1, "Elegí una opción")], { config, now: at(2) })), "recalculate:GATE_CHANGED");
});

test("17/12 · la respuesta a una consulta de envío vale mientras diga lo de ese momento y el tema siga habilitado", async () => {
  const config = { ...CONFIG, enabledTopics: ["envios"] };
  const messages = [msg("customer", 0, "¿Hacen envíos?")];
  const decision = await decide(snap(messages, { config }), { model: scriptedModel({}), knowledge: KNOWLEDGE, branchNames: BN });
  assert.deepEqual([decision.action, decision.reason, decision.gate], ["reply", "SHIPPING_INFO", 14]);
  assert.equal(check(decision, snap(messages, { config, now: at(2) })), "keep:UNCHANGED");
  // Ya es domingo: ese día no hay envíos, y se arma de nuevo.
  const sunday = new Date(at(2)); while (new Date(sunday.getTime() - 3 * 3_600_000).getUTCDay() !== 0) sunday.setUTCDate(sunday.getUTCDate() + 1);
  const late = [msg("customer", 0, "¿Hacen envíos?")].map((m) => ({ ...m, id: messages[0].id, at: new Date(sunday.getTime() - 60_000) }));
  assert.equal(check({ ...decision, segmentStartAt: decision.segmentStartAt }, snap(late, { config, now: sunday })), "recalculate:CITED_DATA_EXPIRED");
  // Sin el tema, la consulta es de una persona: se decide de nuevo, no se descarta.
  assert.equal(check(decision, snap(messages, { now: at(2), config: { ...CONFIG, enabledTopics: ["horarios"] } })), "recalculate:MODE_NO_LONGER_ALLOWS");
});

test("el modo o el tema ganan a un mensaje nuevo: se descarta, no se recalcula", async () => {
  const { decision, messages } = await answered();
  const more = [...messages, msg("customer", 2, "¿Y el sábado?")];
  assert.equal(check(decision, snap(more, { now: at(3), config: { ...CONFIG, mode: "suggest" } })), "discard:MODE_NO_LONGER_ALLOWS");
  assert.equal(check(decision, snap(more, { now: at(3), config: { ...CONFIG, enabledTopics: [] } })), "discard:MODE_NO_LONGER_ALLOWS");
  // Una sugerencia de un tema que estaba habilitado y se deshabilitó también se descarta.
  const suggested = await decide(snap(messages, { config: { ...CONFIG, mode: "suggest" } }), { model: scriptedModel(HOURS), knowledge: KNOWLEDGE, branchNames: BN });
  assert.equal(check(suggested, snap(messages, { config: { ...CONFIG, mode: "suggest", enabledTopics: [] } })), "discard:MODE_NO_LONGER_ALLOWS");
});

test("una decisión no vale para otra conversación ni para otro tramo", async () => {
  const { decision, messages } = await answered();
  assert.equal(check(decision, snap(messages, { ref: { ...SCOPE, conversationId: "conv-2" } })), "discard:OTHER_CONVERSATION");
  // Una reapertura sin mensaje: el tramo empieza después de lo que se había contestado.
  assert.equal(check(decision, snap(messages, { segmentStartAt: at(0.5) })), "recalculate:SEGMENT_CHANGED");
  assert.equal(check(decision, snap(messages, { segmentStartAt: null })), "recalculate:SEGMENT_CHANGED");
});

test("una decisión de callar que marcaba para una persona no se descarta al revalidar", async () => {
  const messages = [msg("customer", 0, "¿A qué hora cierran hoy?")];
  const unknown = { assignee: { kind: "unknown" } } as Partial<ConversationSnapshot>;
  const decision = await decide(snap(messages, unknown), { model: scriptedModel({}), knowledge: KNOWLEDGE, branchNames: BN });
  assert.deepEqual([decision.action, decision.needsHuman], ["silent", true]);
  assert.equal(check(decision, snap(messages, unknown)), "keep:UNCHANGED");
});

test("un horario de mañana no vence cuando pasa la hora de cierre de hoy", async () => {
  const tomorrow: Script = { ...HOURS, draft: { value: { text: "Mañana abrimos de 08:00 a 20:00.", citations: ["e2"] } } };
  const { decision, messages } = await answered(tomorrow, "¿Abren mañana?");
  assert.equal(check(decision, snap(messages, { now: at(8 * 60) })), "keep:UNCHANGED");
  assert.equal(check(decision, snap(messages, { now: at(12 * 60 + 1) })), "recalculate:CITED_DATA_EXPIRED");
});

test("si cambia la modalidad del pedido, se decide de nuevo", async () => {
  const messages = [msg("customer", 0, "¿Trabajan con Obra Social Alfa?")];
  const pickup = { orderMode: "pickup" } as const;
  const decision = await decide(snap(messages, pickup), { model: scriptedModel({ classify: { value: { topic: "obras_sociales", intent: "consulta", clear: true } } }), knowledge: KNOWLEDGE, branchNames: { [BRANCH_A]: "Inventada A" } });
  assert.equal(decision.reason, "INSURER_ACCEPTED");
  const names = { [BRANCH_A]: "Inventada A" };
  const r = (branchNames: Record<string, string> | undefined, o: Partial<ConversationSnapshot> = pickup) => { const v = revalidate(decision, snap(messages, o), { knowledge: KNOWLEDGE, branchNames }); return `${v.action}:${v.reason}`; };
  assert.equal(r(names), "keep:UNCHANGED");
  assert.equal(r(names, { orderMode: "delivery" }), "recalculate:ORDER_MODE_CHANGED");
  assert.equal(r(names, {}), "recalculate:ORDER_MODE_CHANGED");
  // Si la sucursal cambió de nombre, o no se pasa la lista de hoy, el texto ya no vale.
  assert.equal(r(undefined), "recalculate:BRANCH_NAME_CHANGED");
  assert.equal(r({ [BRANCH_A]: "Inventada A" }), "keep:UNCHANGED");
  assert.equal(r({ [BRANCH_A]: "Otro Nombre" }), "recalculate:BRANCH_NAME_CHANGED");
  assert.equal(r({}), "recalculate:BRANCH_NAME_CHANGED");
});

test("una modalidad que no es ninguna de las dos se lee igual al decidir y al revalidar", async () => {
  const messages = [msg("customer", 0, "¿A qué hora cierran hoy?")];
  const odd = { orderMode: "otra" as never };
  const decision = await decide(snap(messages, odd), { model: scriptedModel(HOURS), knowledge: KNOWLEDGE, branchNames: BN });
  assert.equal(check(decision, snap(messages, odd)), "keep:UNCHANGED");
});

test("el permiso para armar el resumen de un pedido suelto se vence cuando alguien ya contestó", async () => {
  const messages = [msg("customer", 0, "Quiero una crema")];
  const decision = await decide(snap(messages), { model: scriptedModel({ classify: { value: { topic: "horarios", intent: "pedido", clear: true } } }), knowledge: KNOWLEDGE, branchNames: BN });
  assert.equal(decision.orderSummaryAllowed, true);
  assert.equal(check(decision, snap(messages)), "keep:UNCHANGED");
  assert.equal(check(decision, snap([...messages, msg("agent", 1, "Te derivo con un operador")])), "recalculate:ORDER_SUMMARY_CHANGED");
});

test("'todas nuestras sucursales' deja de valer si aparece una sucursal nueva", async () => {
  const messages = [msg("customer", 0, "¿Trabajan con Obra Social Alfa?")];
  const names = { [BRANCH_A]: "Inventada A", [BRANCH_B]: "Inventada B" };
  const decision = await decide(snap(messages), { model: scriptedModel({ classify: { value: { topic: "obras_sociales", intent: "consulta", clear: true } } }), knowledge: KNOWLEDGE, branchNames: names });
  assert.ok(decision.text?.includes("todas nuestras sucursales"));
  const r = (branchNames?: Record<string, string>) => { const v = revalidate(decision, snap(messages), { knowledge: KNOWLEDGE, branchNames }); return `${v.action}:${v.reason}`; };
  assert.equal(r(names), "keep:UNCHANGED");
  assert.equal(r({ ...names, "suc-inventada-nueva": "Inventada Nueva" }), "recalculate:BRANCH_NAME_CHANGED");
  assert.equal(r(undefined), "recalculate:BRANCH_NAME_CHANGED");
});

test("el aviso de obra social fuera de la lista: si el modo deja de permitirlo se decide de nuevo, y el pase a una persona no se pierde", async () => {
  const messages = [msg("customer", 0, "¿Trabajan con la obra social Mutual de la Nube?")];
  const config = { ...CONFIG, enabledTopics: [...CONFIG.enabledTopics, "obras_sociales"] };
  const decision = await decide(snap(messages, { config }), { model: scriptedModel({}), knowledge: KNOWLEDGE, branchNames: BN });
  assert.ok(decision.action === "derive" && decision.text !== null);
  assert.equal(check(decision, snap(messages, { config })), "keep:UNCHANGED");
  assert.equal(check(decision, snap(messages, { config: { ...config, mode: "suggest" } })), "recalculate:MODE_NO_LONGER_ALLOWS");
  assert.equal(check(decision, snap(messages, { config: { ...config, enabledTopics: [] } })), "recalculate:MODE_NO_LONGER_ALLOWS");
  const again = await decide(snap(messages, { config: { ...config, mode: "suggest" } }), { model: scriptedModel({}), knowledge: KNOWLEDGE, branchNames: BN });
  assert.deepEqual([again.action, again.needsHuman, again.text], ["derive", true, null]);
});

test("una respuesta que ya salió no se manda otra vez: si el agente ya contestó ese mensaje, se descarta", async () => {
  for (const [script, text] of [[HOURS, "¿A qué hora cierran hoy?"], [HOURS, "¿Sos un bot?"]] as const) {
    const { decision, messages } = await answered(script, text);
    assert.equal(check(decision, snap(messages)), "keep:UNCHANGED", text);
    // La misma conversación, con la respuesta del agente ya publicada después del mensaje del cliente.
    const sent = snap([...messages, msg("agent", 1, decision.text as string)], { now: at(2) });
    assert.equal(check(decision, sent), "discard:ALREADY_ANSWERED", text);
  }
  // Y decidir sobre una conversación donde el agente ya contestó no arma otra respuesta.
  const alreadyReplied = [msg("customer", 0, "¿A qué hora cierran hoy?"), msg("agent", 0.5, "Hoy TKL Inventada A abre de 08:00 a 20:00.")];
  const second = await decide(snap(alreadyReplied), { model: scriptedModel(HOURS), knowledge: KNOWLEDGE, branchNames: BN });
  assert.deepEqual([second.action, second.reason, second.text], ["silent", "NO_CUSTOMER_MESSAGE", null]);
  // Un mensaje público que ya estaba cuando se decidió no es una respuesta nueva: la decisión se mantiene.
  const kept = { ...second, action: "reply" as const, reason: "ANSWERED" as const, text: "Hoy TKL Inventada A abre de 08:00 a 20:00." };
  assert.notEqual(check(kept, snap(alreadyReplied)), "discard:ALREADY_ANSWERED");
});

test("un aviso de obra social que ya salió: se decide de nuevo, y sale el pase a una persona sin repetir el aviso", async () => {
  const config = { ...CONFIG, enabledTopics: ["horarios", "obras_sociales"] };
  const messages = [msg("customer", 0, "¿Trabajan con la obra social Mutual de la Nube?")];
  const decision = await decide(snap(messages, { config }), { model: scriptedModel({}), knowledge: KNOWLEDGE, branchNames: BN });
  assert.deepEqual([decision.action, decision.reason, decision.text !== null], ["derive", "INSURER_NOT_LISTED", true]);
  assert.equal(check(decision, snap(messages, { config })), "keep:UNCHANGED");
  const sent = [...messages, msg("agent", 1, decision.text as string)];
  assert.equal(check(decision, snap(sent, { config, now: at(2) })), "recalculate:ALREADY_ANSWERED");
  const again = await decide(snap(sent, { config, now: at(2) }), { model: scriptedModel({}), knowledge: KNOWLEDGE, branchNames: BN });
  assert.deepEqual([again.action, again.reason, again.text, again.needsHuman], ["derive", "INSURER_NOT_LISTED", null, true]);
});

test("la revalidación no devuelve texto", async () => {
  const { decision, messages } = await answered(HOURS, "Zarabanda ¿a qué hora cierran hoy?");
  const r = revalidate(decision, snap([...messages, msg("customer", 2, "Zarabanda de nuevo")], { now: at(3) }), { knowledge: KNOWLEDGE, branchNames: BN });
  assert.deepEqual(Object.keys(r).sort(), ["action", "reason"]);
  assert.ok(!JSON.stringify(r).includes("Zarabanda"));
});

test("identidad · la respuesta fija se mantiene; con el modo que ya no deja responder se descarta; sin conocimiento no se recalcula", async () => {
  const messages = [msg("customer", 0, "¿Sos un bot?")];
  const decision = await decide(snap(messages), { model: scriptedModel(HOURS), knowledge: KNOWLEDGE, branchNames: BN });
  assert.deepEqual([decision.action, decision.reason], ["reply", "IDENTITY_QUESTION"]);
  assert.deepEqual(revalidate(decision, snap(messages), { knowledge: KNOWLEDGE, branchNames: BN }), { action: "keep", reason: "UNCHANGED" });
  assert.deepEqual(revalidate(decision, snap(messages, { config: { ...CONFIG, mode: "suggest" } }), { knowledge: KNOWLEDGE, branchNames: BN }), { action: "discard", reason: "MODE_NO_LONGER_ALLOWS" });
  assert.deepEqual(revalidate(decision, snap(messages, { config: { ...CONFIG, enabledTopics: [] } }), { knowledge: KNOWLEDGE, branchNames: BN }), { action: "discard", reason: "MODE_NO_LONGER_ALLOWS" });
  assert.deepEqual(revalidate(decision, snap([...messages, msg("customer", 1, "¿A qué hora cierran?")]), { knowledge: KNOWLEDGE, branchNames: BN }), { action: "recalculate", reason: "NEW_CUSTOMER_MESSAGE" });
  const bare = await decide(snap(messages), { model: scriptedModel(HOURS), knowledge: null, branchNames: BN });
  assert.deepEqual(revalidate(bare, snap(messages), { knowledge: null, branchNames: BN }), { action: "keep", reason: "UNCHANGED" });
});

test("el saludo: se mantiene si nada cambió; con otro mensaje se decide de nuevo, y sin permiso del modo no sale", async () => {
  const messages = [msg("customer", 0, "Hola")];
  const decision = await decide(snap(messages), { model: scriptedModel({}), knowledge: KNOWLEDGE, branchNames: BN });
  assert.equal(`${decision.action}:${decision.reason}`, "reply:GREETING");
  assert.equal(check(decision, snap(messages)), "keep:UNCHANGED");
  assert.equal(check(decision, snap([...messages, msg("customer", 1, "¿A qué hora cierran?")])), "recalculate:NEW_CUSTOMER_MESSAGE");
  assert.equal(check(decision, snap(messages, { config: { ...CONFIG, mode: "suggest" } })), "discard:MODE_NO_LONGER_ALLOWS");
  // El menú tomó la palabra mientras tanto: el saludo lo da el menú.
  assert.equal(check(decision, snap([...messages, msg("bot", 1, "¡Hola! Elegí una opción")])), "discard:MENU_ACTIVE");
});

test("la pregunta por la sucursal: se mantiene si nada cambió, y se rehace si cambia un nombre o el modo", async () => {
  const names = { [BRANCH_A]: "Inventada A", [BRANCH_B]: "Inventada B" };
  const messages = [msg("customer", 0, "¿A qué hora cierran hoy?")];
  const none = { branchId: null };
  const decision = await decide(snap(messages, none), { model: scriptedModel(HOURS), knowledge: KNOWLEDGE, branchNames: names });
  assert.equal(`${decision.action}:${decision.reason}`, "reply:BRANCH_ASKED");
  const r = (s: ConversationSnapshot, branchNames: Record<string, string> | null = names, knowledge: KnowledgeSource | null = KNOWLEDGE) => { const v = revalidate(decision, s, { knowledge, branchNames: branchNames ?? undefined }); return `${v.action}:${v.reason}`; };
  assert.equal(r(snap(messages, none)), "keep:UNCHANGED");
  assert.equal(r(snap(messages, none), { ...names, [BRANCH_B]: "Otro Nombre" }), "recalculate:BRANCH_NAME_CHANGED");
  assert.equal(r(snap(messages, none), null), "recalculate:BRANCH_NAME_CHANGED");
  assert.equal(r(snap(messages, none), names, knowledgeSource(sampleContent(), 8)), "recalculate:KNOWLEDGE_VERSION_CHANGED");
  assert.equal(r(snap(messages, { ...none, config: { ...CONFIG, mode: "suggest" } })), "discard:MODE_NO_LONGER_ALLOWS");
  // "¿A qué hora cierran hoy?" y pasó la medianoche: la pregunta ya no sirve.
  assert.equal(r(snap(messages, { ...none, now: new Date(new Date(decision.decidedAt).getTime() + 13 * 60 * 60 * 1000) })), "recalculate:CITED_DATA_EXPIRED");
  // Mientras tanto la conversación quedó con sucursal: ya no hay que preguntar.
  assert.equal(r(snap(messages)), "recalculate:BRANCH_CHANGED");
});

test("una respuesta dada con la sucursal que contestó el cliente se mantiene: la sucursal sale de la conversación", async () => {
  const names = { [BRANCH_A]: "Inventada A", [BRANCH_B]: "Inventada B" };
  const none = { branchId: null };
  const messages = [msg("customer", 0, "¿A qué hora cierran hoy?"), msg("agent", 1, "¿Por qué sucursal consultás? Tenemos TKL Inventada A y TKL Inventada B."), msg("customer", 2, "la inventada a")];
  const decision = await decide(snap(messages, none), { model: scriptedModel(HOURS), knowledge: KNOWLEDGE, branchNames: names });
  assert.deepEqual([`${decision.action}:${decision.reason}`, decision.branchId], ["reply:ANSWERED_BY_CODE", BRANCH_A]);
  const r = (s: ConversationSnapshot, branchNames: Record<string, string> = names) => { const v = revalidate(decision, s, { knowledge: KNOWLEDGE, branchNames }); return `${v.action}:${v.reason}`; };
  assert.equal(r(snap(messages, none)), "keep:UNCHANGED");
  // Si la sucursal cambia de nombre, lo que dijo el cliente ya no la identifica: se decide de nuevo.
  assert.equal(r(snap(messages, none), { ...names, [BRANCH_A]: "Otro Nombre" }), "recalculate:BRANCH_CHANGED");
});

test("12/12 · el pedido del comprobante y el aviso del magistral: textos fijos, sin tema; se mantienen, y el modo los puede frenar", async () => {
  for (const matter of ["pago_realizado", "magistral"]) {
    const { decision, messages } = await answered({ classify: { value: { topic: null, intent: "otro", clear: false, matter } } } as Script, "Ya pagué");
    const r = (o: Partial<ConversationSnapshot> = {}, knowledge: KnowledgeSource | null = KNOWLEDGE) => { const v = revalidate(decision, snap(messages, o), { knowledge, branchNames: BN }); return `${v.action}:${v.reason}`; };
    assert.equal(r(), "keep:UNCHANGED", matter);
    // No cita nada del conocimiento: pasan las horas del mismo tramo y sigue valiendo.
    assert.equal(r({ now: at(300) }), "keep:UNCHANGED", matter);
    // En "solo sugerir", o sin ningún tema habilitado, ya no sale como respuesta. No se descarta:
    // la marca para el operador sigue haciendo falta. Se decide de nuevo.
    assert.equal(r({ config: { ...CONFIG, mode: "suggest" } }), "recalculate:MODE_NO_LONGER_ALLOWS", matter);
    assert.equal(r({ config: { ...CONFIG, enabledTopics: [] } }), "recalculate:MODE_NO_LONGER_ALLOWS", matter);
    // 13/12: el permiso es el de "pedidos y pagos". Si se apaga ese, aunque queden otros temas, se decide de nuevo.
    assert.equal(r({ config: { ...CONFIG, enabledTopics: ["horarios"] } }), "recalculate:MODE_NO_LONGER_ALLOWS", matter);
    // Si escribió un operador, se descarta: ya lo atiende una persona.
    const taken = revalidate(decision, snap([...messages, msg("operator", 1, "Hola, te ayudo")]), { knowledge: KNOWLEDGE, branchNames: BN });
    assert.deepEqual(taken, { action: "discard", reason: "HUMAN_WROTE" }, matter);
  }
});

test("12/12 · un horario escrito por el código cita su día: vence como cualquier horario, y si la sucursal cambia de nombre se arma de nuevo", async () => {
  const { decision, messages } = await answered({ ...HOURS, draft: { value: { text: "De 08:00 a 20:00.", citations: ["e1"] } } });
  assert.deepEqual([decision.reason, decision.text], ["ANSWERED_BY_CODE", "Hoy TKL Inventada A abre de 8 a 20."]);
  const r = (o: Partial<ConversationSnapshot> = {}, branchNames: Record<string, string> = BN) => { const v = revalidate(decision, snap(messages, o), { knowledge: KNOWLEDGE, branchNames }); return `${v.action}:${v.reason}`; };
  assert.equal(r(), "keep:UNCHANGED");
  // Pasó la hora de cierre (20:00 de Argentina): lo que dice ya no vale.
  assert.equal(r({ now: new Date("2026-12-15T23:30:00.000Z") }), "recalculate:CITED_DATA_EXPIRED");
  assert.equal(r({}, { ...BN, [BRANCH_A]: "Otro Nombre" }), "recalculate:BRANCH_NAME_CHANGED");
});

test("13/12 · la despedida no depende del conocimiento; si cambió la parte del día, se arma de nuevo", async () => {
  const messages = [msg("customer", 0, "¿A qué hora cierran hoy?"), msg("agent", 1, "Hoy TKL Inventada A abre de 08:00 a 20:00."), msg("customer", 2, "Gracias")];
  const decision = await decide(snap(messages), { model: scriptedModel({}), knowledge: KNOWLEDGE, branchNames: BN });
  assert.equal(decision.reason, "FAREWELL");
  const r = (o: Partial<ConversationSnapshot> = {}, knowledge: KnowledgeSource | null = KNOWLEDGE) => { const v = revalidate(decision, snap(messages, o), { knowledge, branchNames: BN }); return `${v.action}:${v.reason}`; };
  assert.equal(r(), "keep:UNCHANGED");
  // Las 20:30 de Argentina: ya no es "buena tarde".
  assert.equal(r({ now: new Date("2026-12-15T23:30:00.000Z") }), "recalculate:CITED_DATA_EXPIRED");
});

test("rama 2 · el aviso de fuera de horario, acá el de un reclamo, se mantiene mientras siga cerrado; si ya abrió, o cambió lo cargado, se decide de nuevo", async () => {
  const content = sampleContent();
  content.atencionCallCenter = [...[1, 2, 3, 4, 5].map((dia) => ({ dia, franjas: [{ from: "09:00", to: "19:00" }] })), { dia: 6, franjas: [{ from: "08:00", to: "13:00" }] }, { dia: 7, franjas: [] }, { dia: 8, franjas: [] }];
  const withSheet = knowledgeSource(content, 7);
  const night = new Date("2026-12-15T23:30:00.000Z");
  const messages = [{ ...msg("customer", 0, "Quiero hacer un reclamo, el pedido llegó mal"), at: new Date(night.getTime() - 60_000) }];
  const decision = await decide(snap(messages, { now: night }), { model: scriptedModel({}), knowledge: withSheet, branchNames: BN });
  assert.deepEqual([decision.action, decision.template], ["derive", "CLAIM_NOTICE"]);
  const r = (now: Date, knowledge: KnowledgeSource | null = withSheet, o: Partial<ConversationSnapshot> = {}) => { const v = revalidate(decision, snap(messages, { now, ...o }), { knowledge, branchNames: BN }); return `${v.action}:${v.reason}`; };
  assert.equal(r(new Date(night.getTime() + 60_000)), "keep:UNCHANGED");
  // A las 9:05 del día siguiente ya está atendiendo: "retomamos mañana a las 9" no va.
  assert.equal(r(new Date("2026-12-16T12:05:00.000Z")), "recalculate:CITED_DATA_EXPIRED");
  // Pasó la medianoche: "mañana" ya es hoy.
  assert.equal(r(new Date("2026-12-16T04:00:00.000Z")), "recalculate:CITED_DATA_EXPIRED");
  // Sin la hoja, o con el agente en "solo sugerir", el aviso no sale.
  assert.equal(r(new Date(night.getTime() + 60_000), KNOWLEDGE), "recalculate:CITED_DATA_EXPIRED");
  assert.equal(r(new Date(night.getTime() + 60_000), withSheet, { config: { ...CONFIG, mode: "suggest" } }), "recalculate:MODE_NO_LONGER_ALLOWS");
});

test("17/12 · el aviso de que responde una persona se mantiene en horario; si cerró el chat o ya se dijo, se decide de nuevo", async () => {
  const content = sampleContent();
  content.atencionCallCenter = [1, 2, 3, 4, 5].map((dia) => ({ dia, franjas: [{ from: "09:00", to: "19:00" }] }));
  const withSheet = knowledgeSource(content, 7);
  const messages = [msg("customer", 0, "¿Me recomendás algo para la tos?")];
  const decision = await decide(snap(messages), { model: scriptedModel({}), knowledge: withSheet, branchNames: BN });
  assert.deepEqual([decision.action, decision.template], ["derive", "HANDOFF"]);
  const r = (list: SnapshotMessage[], o: Partial<ConversationSnapshot> = {}) => { const v = revalidate(decision, snap(list, o), { knowledge: withSheet, branchNames: BN }); return `${v.action}:${v.reason}`; };
  assert.equal(r(messages), "keep:UNCHANGED");
  assert.equal(r(messages, { now: new Date("2026-12-15T22:30:00.000Z") }), "recalculate:CITED_DATA_EXPIRED");
  const said = [...messages, msg("agent", 1, "Un compañero del equipo te responde en breve.")];
  assert.equal(r(said), "recalculate:CITED_DATA_EXPIRED");
  // Decidido de nuevo, sigue pasando a una persona, sin el texto, y esa decisión se mantiene.
  const next = await decide(snap(said), { model: scriptedModel({}), knowledge: withSheet, branchNames: BN });
  assert.deepEqual([next.action, next.text], ["derive", null]);
  const kept = revalidate(next, snap(said), { knowledge: withSheet, branchNames: BN });
  assert.equal(`${kept.action}:${kept.reason}`, "keep:UNCHANGED");
});

test("precisión de Dirección · el aviso fijo de una derivación dice lo del momento en que se manda: «a la brevedad» no sale con el chat cerrado, ni «apenas retomemos» con el chat atendiendo", async () => {
  const content = sampleContent();
  content.atencionCallCenter = [1, 2, 3, 4, 5].map((dia) => ({ dia, franjas: [{ from: "09:00", to: "19:00" }] }));
  const withSheet = knowledgeSource(content, 7);
  const night = new Date("2026-12-15T23:30:00.000Z"), morning = new Date("2026-12-16T12:05:00.000Z");
  const messages = [msg("customer", 0, "¿Trabajan con la obra social Nebulosa?")];
  const config = { ...CONFIG, enabledTopics: [...CONFIG.enabledTopics, "obras_sociales"] };
  const snap = (list: SnapshotMessage[], o: Partial<ConversationSnapshot> = {}) => plainSnap(list, { config, ...o });
  const check = (d: Awaited<ReturnType<typeof decide>>, now: Date, knowledge: KnowledgeSource | null = withSheet) => { const v = revalidate(d, snap(messages, { now }), { knowledge, branchNames: BN }); return `${v.action}:${v.reason}`; };
  const day = await decide(snap(messages), { model: scriptedModel({}), knowledge: withSheet, branchNames: BN });
  assert.deepEqual([day.action, day.template, day.text], ["derive", "INSURER_UNDER_REVIEW", "Gracias por tu consulta. Vamos a revisar si podemos atender tu obra social y te respondemos a la brevedad."]);
  assert.equal(check(day, new Date(snap(messages).now.getTime() + 60_000)), "keep:UNCHANGED");
  assert.equal(check(day, night), "recalculate:CITED_DATA_EXPIRED");
  const closed = await decide(snap(messages, { now: night }), { model: scriptedModel({}), knowledge: withSheet, branchNames: BN });
  assert.equal(closed.text, "Gracias por tu consulta. Vamos a revisar si podemos atender tu obra social y te respondemos apenas retomemos, mañana a las 9.");
  assert.equal(check(closed, new Date(night.getTime() + 60_000)), "keep:UNCHANGED");
  // A la mañana siguiente ya está atendiendo, y pasada la medianoche «mañana» ya es hoy.
  assert.equal(check(closed, morning), "recalculate:CITED_DATA_EXPIRED");
  assert.equal(check(closed, new Date("2026-12-16T04:00:00.000Z")), "recalculate:CITED_DATA_EXPIRED");
  // Sin la hoja no se sabe si atiende: el texto de siempre se mantiene.
  const plain = await decide(snap(messages), { model: scriptedModel({}), knowledge: KNOWLEDGE, branchNames: BN });
  assert.equal(check(plain, night, KNOWLEDGE), "keep:UNCHANGED");
});

test("regla general de fuera de horario · lo que una respuesta dice de cuándo se retoma tiene que ser lo del instante en que se manda", async () => {
  const content = sampleContent();
  content.atencionCallCenter = [1, 2, 3, 4, 5].map((dia) => ({ dia, franjas: [{ from: "09:00", to: "19:00" }] }));
  const withSheet = knowledgeSource(content, 7);
  const COMPOUNDED = "La receta del preparado magistral pasa a nuestro laboratorio y te avisamos con el presupuesto.";
  const LEAD = "En este momento no estamos atendiendo por este chat.";
  // De Argentina: martes 18:58, 19:02, 23:52 y 23:58; miércoles 00:02 y 09:05.
  const [evening, closing, late, later, midnight, morning] = ["2026-12-15T21:58:00.000Z", "2026-12-15T22:02:00.000Z", "2026-12-16T02:52:00.000Z", "2026-12-16T02:58:00.000Z", "2026-12-16T03:02:00.000Z", "2026-12-16T12:05:00.000Z"].map((iso) => new Date(iso));
  const written = (when: Date, text: string): SnapshotMessage => ({ id: `m${++seq}`, author: "customer", isInternalNote: false, at: new Date(when.getTime() - 60_000), text, attachment: null });
  const scripts: Array<[string, Script, string]> = [
    ["¿Hacen preparados magistrales?", { classify: { value: { topic: null, intent: "otro", clear: false, matter: "magistral" } } } as Script, `${COMPOUNDED} `],
    ["Listo, ya pagué", { classify: { value: { topic: null, intent: "otro", clear: false, matter: "pago_realizado" } } } as Script, ""],
  ];
  for (const [text, script, start] of scripts) {
    const decideAt = async (now: Date, knowledge: KnowledgeSource = withSheet) => { const messages = [written(now, text)]; return { messages, d: await decide(plainSnap(messages, { now }), { model: scriptedModel(script), knowledge, branchNames: BN }) }; };
    const check = (turn: Awaited<ReturnType<typeof decideAt>>, now: Date, knowledge: KnowledgeSource = withSheet) => { const v = revalidate(turn.d, plainSnap(turn.messages, { now }), { knowledge, branchNames: BN }); return `${v.action}:${v.reason}`; };
    // El caso de la revisión de Codex: decidida un martes a las 23:52, «mañana a las 9» ya no vale a las 00:02 del miércoles.
    const night = await decideAt(late);
    assert.ok(night.d.text !== null && night.d.text.startsWith(start) && night.d.text.includes(`${LEAD} Retomamos mañana a las 9.`), `${text}: ${night.d.text}`);
    assert.equal(check(night, later), "keep:UNCHANGED", text);
    assert.equal(check(night, midnight), "recalculate:CITED_DATA_EXPIRED", text);
    assert.ok((await decideAt(midnight)).d.text?.includes(`${LEAD} Retomamos hoy a las 9.`), text);
    // A la mañana ya atiende: tampoco vale.
    assert.equal(check(night, morning), "recalculate:CITED_DATA_EXPIRED", text);
    // Decidida con el chat atendiendo y mandada con el chat cerrado: le falta el aviso.
    const day = await decideAt(evening);
    assert.ok(day.d.text !== null && !day.d.text.includes(LEAD), text);
    assert.equal(check(day, new Date(evening.getTime() + 60_000)), "keep:UNCHANGED", text);
    assert.equal(check(day, closing), "recalculate:CITED_DATA_EXPIRED", text);
    // Sin la hoja no se sabe si atiende: no dice nada del horario, y se mantiene a cualquier hora.
    const plain = await decideAt(late, KNOWLEDGE);
    assert.ok(plain.d.text !== null && !plain.d.text.includes(LEAD), text);
    assert.equal(check(plain, midnight, KNOWLEDGE), "keep:UNCHANGED", text);
  }
});

test("adjunto con pregunta (15/12): la respuesta se mantiene con la compuerta 13 por detrás; una respuesta común no vale si después aparece un adjunto", async () => {
  const withFile: SnapshotMessage[] = [{ ...msg("customer", 0, "¿A qué hora cierran hoy?"), attachment: "image" }];
  const decision = await decide(snap(withFile), { model: scriptedModel(HOURS), knowledge: KNOWLEDGE, branchNames: BN });
  assert.deepEqual([decision.action, decision.reason, decision.gate, decision.needsHuman], ["reply", "ANSWERED_BY_CODE", 13, true]);
  assert.equal(check(decision, snap(withFile, { now: at(2) })), "keep:UNCHANGED");
  // El tema se apagó, o el modo ya no deja responder: no se descarta, porque el adjunto tiene que quedar para una persona. Se decide de nuevo.
  assert.equal(check(decision, snap(withFile, { now: at(2), config: { ...CONFIG, enabledTopics: ["promociones"] } })), "recalculate:MODE_NO_LONGER_ALLOWS");
  assert.equal(check(decision, snap(withFile, { now: at(2), config: { ...CONFIG, mode: "suggest" } })), "recalculate:MODE_NO_LONGER_ALLOWS");
  // Ahora hay un pedido en la ficha: con un pedido la excepción no corre.
  const withOrder = revalidate(decision, snap(withFile, { now: at(2) }), { knowledge: KNOWLEDGE, branchNames: BN }, { ...emptyForm("conv-1", at(-600).getTime()), started: true });
  assert.equal(`${withOrder.action}:${withOrder.reason}`, "recalculate:GATE_CHANGED");
  // Una respuesta decidida sin adjunto no se mantiene si la conversación ahora trae uno.
  const { decision: plain, messages } = await answered();
  assert.equal(check(plain, snap(messages.map((m) => ({ ...m, attachment: "image" as const })), { now: at(2) })), "recalculate:GATE_CHANGED");
});

Promise.all(pending).then(() => {
  console.log(`\nrevalidate: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
