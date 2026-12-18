/**
 * Página "Agente IA → Probar": la situación de partida, el tope de gasto y un mensaje entero,
 * con el cliente REAL del SDK y un transporte falso (sin red) y con conocimiento inventado.
 *
 *   npx tsx src/lib/agent/try/try.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { UserRole } from "@prisma/client";
import { canTryAgent } from "../../permissions";
import { BRANCH_A, BRANCH_B, sampleContent } from "../knowledge/fixture";
import { knowledgeSource } from "../knowledge/source";
import { anthropicModel } from "../model/anthropic";
import { API_KEY_ENV, buildAgentClientForTest } from "../model/client";
import { fakeTransport, type FakeReply, type FakeRequest } from "../model/fake-transport";
import { SERVICE_ASK_TEXT } from "../core/service-flow";
import { scriptedGeoClient } from "../geo/scripted";
import { KNOWLEDGE } from "../sim/cases";
import { canRecordModelCalls, modelCallRecorder, type ModelCallData } from "../usage/record";
import { tryPost, type TryPostDeps } from "./handler";
import { tryAccess } from "./access";
import { TRY_DAILY_CAP_MICRO_USD, arDayStart, loadTrySpend, tryBudget, worstCallMicroUsd, worstSingleCallMicroUsd, worstTurnMicroUsd, type TrySpend } from "./budget";
import { choiceLabel, REASON_LABELS } from "./display";
import { ASK_COVERAGE_TEXT, ASK_ITEMS_TEXT, ASK_MODE_PRESCRIPTION_TEXT, ASK_MODE_TEXT, ORDER_TAKEN_TEXT, ORDER_UPDATED_TEXT, TOKEN_REMINDER_TEXT, WAIT_TEXT } from "../core/order-texts";
import { emptyForm } from "../core/order-form";
import { stylesOf, withStyle, buildTryConversation, CLOCK_STEP_MS, MAX_CHAT_MESSAGES, MAX_MESSAGE_CHARS, MAX_SESSION_MS, MENU_TEXTS, chatPayload, parseTryRequest, presetMessages, type TryOptions, type TryScenario } from "./scenario";
import { TRY_CALL_MAX_MS, TRY_TURN_BUDGET_MS, runTryTurn, tryOptionsOf, type TryDeps, type TryResult } from "./service";
import { MODEL_CALL_TIMEOUT_MS } from "../model/client";

let passed = 0;
const failures: string[] = [];
let chain: Promise<void> = Promise.resolve();
function test(name: string, fn: () => Promise<void> | void) {
  chain = chain.then(fn).then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  );
}

const FAKE_KEY = "zq9-KLAVEFALSADEPRUEBA-0123456789-abcdefXYZ77";
/** Martes 15/12/2026, 12:00 de Argentina. */
const NOW = new Date("2026-12-15T15:00:00.000Z");
const STARTED = NOW.getTime() - 60_000;
const knowledge = KNOWLEDGE.muestra();
const OPTIONS: TryOptions = tryOptionsOf(knowledge);
const NEW = { kind: "nueva", branchId: BRANCH_A, coverage: { type: "sin_contestar" }, order: null };
const msg = (text: string | null, extra: Record<string, unknown> = {}) => ({ from: "cliente", text, attachment: null, at: STARTED + 30_000, ...extra });
const request = (scenario: unknown, messages: unknown[]) => ({ startedAt: STARTED, scenario, messages });

/** El modelo falso: clasifica horarios, redacta con el horario de la entrada, verifica que sí y lee un pedido de un ítem. */
const goodReply = (q: FakeRequest): FakeReply => {
  if (q.task === "classify") return { output: { topic: "horarios", intent: "consulta", clear: true, matter: null, contraceptive: false } };
  if (q.task === "verify") return { output: { supported: true } };
  const data = JSON.parse(String((q.body.messages as Array<{ content: string }>)[0].content));
  if (q.task === "draft") {
    const entry = data.entradas.find((e: { campos: Record<string, string> }) => typeof e.campos.franjas === "string") ?? data.entradas[0];
    return { output: { text: `Hoy ${entry.campos.sucursal} abre ${entry.campos.franjas}.`, citations: [entry.clave] } };
  }
  const first = data.mensajes.find((m: { texto: string }) => m.texto.includes("crema"));
  return { output: { items: first ? [{ message: first.n, span: "una crema hidratante", product: "crema hidratante", presentation: null, concentration: null, quantity: "una", kind: "item", contraceptive: false }] : [] } };
};

/** Al clasificar, el modelo elige además de las listas de servicios y de lugares que recibe. Si la prueba no dice nada, "ninguno". */
const choosing = (reply: (q: FakeRequest) => FakeReply) => (q: FakeRequest): FakeReply => {
  const r = reply(q) as { output?: Record<string, unknown> };
  if (q.task !== "classify" || r.output === undefined) return r as FakeReply;
  const data = JSON.parse(String((q.body.messages as Array<{ content: string }>)[0].content));
  return { ...r, output: { ...(data.servicios ? { services: ["ninguno"] } : {}), ...(data.lugares ? { place: "ninguno" } : {}), ...r.output } } as FakeReply;
};

/** El modelo falso con otra clasificación; lo demás, como `goodReply`. */
const classifying = (output: Record<string, unknown>, draft?: (entry: { clave: string; campos: Record<string, string> }) => string) => (q: FakeRequest): FakeReply => {
  if (q.task === "classify") return { output: { topic: null, intent: "consulta", clear: false, matter: null, contraceptive: false, ...output } };
  if (q.task === "draft" && draft) {
    const data = JSON.parse(String((q.body.messages as Array<{ content: string }>)[0].content));
    return { output: { text: draft(data.entradas[0]), citations: [data.entradas[0].clave] } };
  }
  return goodReply(q);
};

/** Los medios de pago los redacta el modelo: el horario ya no (16/12). */
const PAY = { topic: "medios_de_pago", clear: true };
const payReply = classifying(PAY, () => "Aceptamos tarjeta de débito.");

function setup(reply: (q: FakeRequest) => FakeReply = goodReply, spend: TrySpend = { pricedMicroUsd: 0, unpricedCalls: 0 }) {
  const transport = fakeTransport(choosing(reply));
  const built = buildAgentClientForTest({ VERCEL_ENV: "production", [API_KEY_ENV]: FAKE_KEY }, transport.fetch);
  assert.ok(built.ok);
  const rows: ModelCallData[] = [];
  const recorder = modelCallRecorder({ agentModelCall: { create: async ({ data }) => { rows.push(data); return {}; } } }, "probar");
  const deps: TryDeps = {
    knowledge, options: OPTIONS, now: NOW,
    model: (record, onNotSent) => anthropicModel({ client: built.client, conversationId: null, record, onNotSent }),
    record: recorder,
    // Lo gastado hoy es lo que había más lo que esta prueba fue registrando.
    loadSpend: async () => ({ pricedMicroUsd: spend.pricedMicroUsd + rows.reduce((sum, r) => sum + (r.costMicroUsd ?? 0), 0), unpricedCalls: spend.unpricedCalls + rows.filter((r) => r.costMicroUsd === null).length }),
  };
  return { transport, rows, deps, built };
}
const sent = (transport: { requests: FakeRequest[] }) => JSON.stringify(transport.requests.map((q) => q.body));
function turnOf(r: TryResult) { assert.ok(r.ok, JSON.stringify(r)); return r.turn; }

// ── Lo que manda la pantalla ─────────────────────────────────────────────────────────

test("las opciones salen del conocimiento: sucursales que atienden público y obras sociales cargadas", () => {
  assert.ok(OPTIONS.branches.some((b) => b.id === BRANCH_A));
  assert.ok(OPTIONS.insurers.some((i) => i.id === "os-alfa" && i.name === "Obra Social Alfa"));
  assert.deepEqual(tryOptionsOf(KNOWLEDGE.ninguno()), { branches: [], insurers: [] });
});

test("un pedido bien armado se acepta; lo que no es de la forma esperada, no", () => {
  const ok = parseTryRequest(request(NEW, [msg("Hola")]), OPTIONS, NOW);
  assert.ok(ok.ok);
  const bad: unknown[] = [
    null, "texto", [], {}, { ...request(NEW, [msg("Hola")]), extra: 1 },
    request({ ...NEW, kind: "otra" }, [msg("Hola")]),
    request({ ...NEW, branchId: "suc-que-no-existe" }, [msg("Hola")]),
    request({ ...NEW, order: "una crema" }, [msg("Hola")]),
    request({ ...NEW, coverage: { type: "particular" } }, [msg("Hola")]),
    request({ kind: "retiro", branchId: null, coverage: { type: "particular" }, order: "una crema" }, []),
    request({ kind: "envio", branchId: BRANCH_A, coverage: { type: "particular" }, order: "una crema" }, []),
    request({ kind: "envio", branchId: null, coverage: { type: "particular" }, order: null }, []),
    request({ kind: "envio", branchId: null, coverage: { type: "obra_social", insurerId: "os-que-no-existe" }, order: "una crema" }, []),
    request({ kind: "envio", branchId: null, coverage: { type: "particular", insurerId: "os-alfa" }, order: "una crema" }, []),
    request(NEW, []),
    request(NEW, [msg("Hola"), { from: "agente", text: "Hola, ¿en qué te ayudo?", attachment: null, at: STARTED + 40_000 }]),
    request(NEW, [msg(null)]),
    request(NEW, [msg("   ")]),
    request(NEW, [msg("x".repeat(MAX_MESSAGE_CHARS + 1))]),
    request(NEW, [msg("Hola", { attachment: "video" })]),
    request(NEW, [msg("Hola", { from: "operador" })]),
    request(NEW, [msg("Hola", { at: STARTED - 1 })]),
    request(NEW, [msg("Hola", { at: NOW.getTime() + 600_000 })]),
    request(NEW, [msg("Hola", { at: "ahora" })]),
    request(NEW, [msg("Hola", { nota: true })]),
    request(NEW, [{ from: "agente", text: "Hola", attachment: "image", at: STARTED + 1 }, msg("Hola")]),
    request(NEW, [msg("segundo"), msg("primero", { at: STARTED + 10_000 })]),
    { startedAt: NOW.getTime() + 600_000, scenario: NEW, messages: [msg("Hola")] },
  ];
  for (const body of bad) assert.deepEqual(parseTryRequest(body, OPTIONS, NOW), { ok: false, code: "invalid" }, JSON.stringify(body)?.slice(0, 120));
  assert.deepEqual(parseTryRequest({ startedAt: NOW.getTime() - MAX_SESSION_MS - 1, scenario: NEW, messages: [msg("Hola", { at: NOW.getTime() - 1000 })] }, OPTIONS, NOW), { ok: false, code: "expired" });
  const many = Array.from({ length: MAX_CHAT_MESSAGES + 1 }, (_, i) => msg("Hola", { at: STARTED + i }));
  assert.deepEqual(parseTryRequest(request(NEW, many), OPTIONS, NOW), { ok: false, code: "too_long" });
  // Un adjunto sin texto vale: es un mensaje del cliente.
  assert.ok(parseTryRequest(request(NEW, [msg(null, { attachment: "file" })]), OPTIONS, NOW).ok);
});

test("la situación de partida arma el recorrido del menú con las frases que el agente reconoce", () => {
  const envio = presetMessages({ kind: "envio", branchId: null, coverage: { type: "obra_social", insurerId: "os-alfa" }, order: "una crema hidratante" }, OPTIONS);
  assert.deepEqual(envio.map((m) => `${m.from}: ${m.text}`), [
    "cliente: Pedir medicamentos", `menu: ${MENU_TEXTS.askOrder}`, "cliente: una crema hidratante", `menu: ${MENU_TEXTS.askCoverage}`, "cliente: Tengo Obra Social Alfa",
    `menu: ${MENU_TEXTS.askMode}`, "cliente: A mi domicilio", `menu: ${MENU_TEXTS.closing}`,
  ]);
  // Todo el menú es anterior al comienzo de la prueba, en orden.
  assert.ok(envio.every((m, i) => m.minute < 0 && (i === 0 || m.minute > envio[i - 1].minute)));
  const retiro = presetMessages({ kind: "retiro", branchId: BRANCH_A, coverage: { type: "particular" }, order: "una crema hidratante" }, OPTIONS);
  assert.deepEqual(retiro.slice(3).map((m) => m.text), [MENU_TEXTS.askCoverage, "Particular", MENU_TEXTS.askMode, "Retiro en sucursal", MENU_TEXTS.askBranch, "Inventada A", MENU_TEXTS.closing]);
  assert.deepEqual(presetMessages({ kind: "nueva", branchId: null, coverage: { type: "sin_contestar" }, order: null }, OPTIONS), []);
});

// ── Un mensaje entero ────────────────────────────────────────────────────────────────

test("una consulta que redacta el modelo: el modelo real clasifica, redacta y verifica, y el detalle dice qué pasó", async () => {
  const { transport, rows, deps } = setup(payReply);
  const r = await runTryTurn(request(NEW, [msg("Hola, ¿aceptan tarjeta de débito?")]), deps);
  const turn = turnOf(r);
  assert.equal(turn.action, "reply");
  assert.equal(turn.reason, "ANSWERED");
  assert.equal(turn.topic, "medios_de_pago");
  assert.equal(turn.reply, "Aceptamos tarjeta de débito.");
  assert.equal(turn.suggestion, null);
  assert.equal(turn.writtenBy, "modelo");
  assert.equal(turn.usedKeys.length, 1);
  assert.deepEqual(transport.requests.map((q) => q.task), ["classify", "draft", "verify"]);
  assert.deepEqual(turn.modelCalls.map((c) => [c.task, c.ok]), [["classify", true], ["draft", true], ["verify", true]]);
  assert.ok(turn.modelCalls.every((c) => (c.costMicroUsd ?? 0) > 0));
  // Cada llamada quedó en el registro de consumo, marcada como prueba y sin conversación.
  assert.deepEqual(rows.map((row) => [row.task, row.source, row.conversationId]), [["classify", "probar", null], ["draft", "probar", null], ["verify", "probar", null]]);
  // Lo que recibió el modelo se muestra: no tenía nada frenado.
  assert.ok(turn.modelInput && turn.modelInput.length === 3);
  assert.ok(r.ok && r.budget.spentMicroUsd === rows.reduce((sum, row) => sum + (row.costMicroUsd ?? 0), 0) && r.budget.canRun);
});

test("un dato escrito en la prueba pasa por el filtro igual: el modelo no lo recibe", async () => {
  const { transport, deps } = setup();
  const turn = turnOf(await runTryTurn(request(NEW, [msg("Mi DNI es 30111222, ¿a qué hora cierran hoy?")]), deps));
  assert.equal(turn.action, "reply");
  assert.deepEqual(turn.replaced, [{ label: "DNI", count: 1 }]);
  assert.ok(transport.requests.length > 0);
  assert.ok(!sent(transport).includes("30111222"));
  assert.ok(!JSON.stringify(turn.modelInput).includes("30111222"));
});

test("si el control final frena algo, no hay ninguna llamada y no se muestra lo que iba al modelo", async () => {
  const { transport, rows, deps } = setup();
  const turn = turnOf(await runTryTurn(request(NEW, [msg("Mi código es 12345, ¿a qué hora cierran hoy?")]), deps));
  assert.equal(turn.reason, "FINAL_CHECK");
  assert.equal(turn.reply, null);
  assert.deepEqual(turn.stopped, ["DIGITS"]);
  assert.equal(turn.modelInput, null);
  assert.equal(transport.requests.length, 0);
  assert.equal(rows.length, 0);
});

test("un adjunto o un link de receta derivan sin llamar al modelo, y el archivo nunca llega al servidor", async () => {
  const a = setup();
  const attachment = turnOf(await runTryTurn(request(NEW, [msg(null, { attachment: "image" })]), a.deps));
  assert.deepEqual([attachment.action, attachment.reason, a.transport.requests.length], ["derive", "ATTACHMENT", 0]);
  // Un adjunto que el cliente llama receta: el agente pregunta la logística con un texto del código, y queda marcada para una persona.
  const b = setup();
  const pdf = turnOf(await runTryTurn(request(NEW, [msg("Te mando la receta", { attachment: "file" })]), b.deps));
  assert.deepEqual([pdf.action, pdf.reason, pdf.reply, pdf.needsHuman, pdf.writtenBy, b.transport.requests.length], ["reply", "ORDER_QUESTION", ASK_MODE_PRESCRIPTION_TEXT, true, "codigo", 0]);
  assert.ok(pdf.note !== null && pdf.note.includes("Receta: recibida (1 adjunto)"));
  // El pedido solo admite el tipo de adjunto: no hay dónde mandar el contenido ni el nombre del archivo.
  assert.deepEqual(parseTryRequest(request(NEW, [msg("x", { attachment: "image", file: "AAAA", name: "receta.pdf" })]), OPTIONS, NOW), { ok: false, code: "invalid" });
});

test("terminó el bot con un pedido de envío: sin escribir nada sale la nota para el operador", async () => {
  const { transport, deps } = setup();
  const scenario = { kind: "envio", branchId: null, coverage: { type: "obra_social", insurerId: "os-alfa" }, order: "una crema hidratante" };
  const turn = turnOf(await runTryTurn(request(scenario, []), deps));
  assert.equal(turn.reason, "ORDER_FLOW_CLOSED");
  assert.equal(turn.reply, null);
  assert.ok(turn.note && turn.note.includes("crema hidratante"), turn.noteState);
  assert.deepEqual(transport.requests.map((q) => q.task), ["extract"]);
});

test("terminó el bot con retiro en una sucursal: la nota sale con esa sucursal", async () => {
  const { deps } = setup();
  const scenario = { kind: "retiro", branchId: BRANCH_A, coverage: { type: "particular" }, order: "una crema hidratante" };
  const turn = turnOf(await runTryTurn(request(scenario, []), deps));
  assert.equal(turn.reason, "ORDER_FLOW_CLOSED");
  assert.ok(turn.note && turn.note.includes("Inventada A") && turn.note.includes("particular"), turn.note ?? turn.noteState);
});

test("una respuesta que escribe el código se informa como tal", async () => {
  const { deps } = setup();
  const turn = turnOf(await runTryTurn(request(NEW, [msg("¿Sos un bot?")]), deps));
  assert.equal(turn.reason, "IDENTITY_QUESTION");
  assert.equal(turn.writtenBy, "codigo");
  assert.match(turn.reply ?? "", /asistente de TKL/);
});

test("sin sucursal elegida: pregunta cuál con el texto del código, y con la respuesta sigue con la consulta", async () => {
  const NO_BRANCH = { ...NEW, branchId: null };
  const first = setup();
  const asked = turnOf(await runTryTurn(request(NO_BRANCH, [msg("Hola, ¿a qué hora cierran hoy?")]), first.deps));
  assert.equal(asked.action, "reply");
  assert.equal(asked.reason, "BRANCH_ASKED");
  assert.equal(asked.writtenBy, "codigo");
  assert.equal(asked.reply, "¿Por qué sucursal consultás? Tenemos TKL Inventada A y TKL Inventada B.");
  // La pantalla manda de vuelta lo que el agente contestó: con la respuesta del cliente, sigue con el horario.
  const second = setup();
  const chat = [msg("Hola, ¿a qué hora cierran hoy?"), msg(asked.reply, { from: "agente", at: STARTED + 31_000 }), msg("la inventada b", { at: STARTED + 32_000 })];
  const answered = turnOf(await runTryTurn(request(NO_BRANCH, chat), second.deps));
  assert.equal(answered.reason, "ANSWERED_BY_CODE");
  assert.match(answered.reply ?? "", /de 9 a 13/);
  assert.deepEqual(answered.usedKeys, [`horarios/${BRANCH_B}/2`]);
  // Si contesta algo que no es una sucursal, pasa a una persona sin llamar al modelo.
  const third = setup();
  const other = turnOf(await runTryTurn(request(NO_BRANCH, [chat[0], chat[1], msg("no sé", { at: STARTED + 32_000 })]), third.deps));
  assert.equal(other.action, "derive");
  assert.equal(other.reason, "BRANCH_NOT_IDENTIFIED");
  assert.equal(third.transport.requests.length, 0);
});

test("en una conversación nueva (sin bot) un saludo solo recibe el saludo del código, sin llamar al modelo", async () => {
  const { transport, deps } = setup();
  const turn = turnOf(await runTryTurn(request({ ...NEW, branchId: null }, [msg("Buenas")]), deps));
  assert.deepEqual([turn.action, turn.reason, turn.writtenBy, turn.reply], ["reply", "GREETING", "codigo", "¡Hola! ¿En qué te puedo ayudar?"]);
  assert.equal(transport.requests.length, 0);
});

// ── Decisiones del 12/12, de punta a punta: lo que escribe el cliente, el modelo (falso) y lo que se muestra ──

test("12/12 · obra social sin saber si retira o es con envío: responde con la regla de la consulta, no deriva", async () => {
  const { deps } = setup(classifying({ topic: "obras_sociales", clear: true }));
  const chosen = turnOf(await runTryTurn(request(NEW, [msg("¿Atienden Obra Social Alfa?")]), deps));
  assert.deepEqual([chosen.action, chosen.reason, chosen.writtenBy, chosen.reply], ["reply", "INSURER_ACCEPTED", "codigo", "Sí, en TKL Inventada A trabajamos con Obra Social Alfa, como en todas nuestras sucursales."]);
  const none = turnOf(await runTryTurn(request({ ...NEW, branchId: null }, [msg("¿Atienden Obra Social Alfa?")]), deps));
  assert.deepEqual([none.action, none.reply], ["reply", "Sí, trabajamos con Obra Social Alfa en todas nuestras sucursales."]);
});

test("12/12 · el horario siempre nombra la sucursal: la oración la escribe siempre el código", async () => {
  const { transport, deps } = setup(classifying({ topic: "horarios", clear: true }, (entry) => `Sí, ${entry.campos.franjas}.`));
  const turn = turnOf(await runTryTurn(request(NEW, [msg("¿Están atendiendo hoy?")]), deps));
  assert.deepEqual([turn.action, turn.reason, turn.writtenBy, turn.reply], ["reply", "ANSWERED_BY_CODE", "codigo", "Hoy TKL Inventada A abre de 8 a 20."]);
  // Solo clasificó: el texto no es del modelo (16/12).
  assert.deepEqual(transport.requests.map((q) => q.task), ["classify"]);
});

test("12/12 · una pregunta que empuja al final de la respuesta del modelo no le llega al cliente", async () => {
  const { deps } = setup(classifying(PAY, () => "Aceptamos tarjeta de débito. ¿Pasás por la farmacia?"));
  const turn = turnOf(await runTryTurn(request(NEW, [msg("¿Aceptan tarjeta de débito?")]), deps));
  assert.deepEqual([turn.action, turn.reason, turn.reply], ["reply", "ANSWERED", "Aceptamos tarjeta de débito."]);
});

test("12/12 · dice que pagó: pide el comprobante, queda marcada para el operador y nunca confirma el pago", async () => {
  const { transport, deps } = setup(classifying({ intent: "otro", matter: "pago_realizado" }));
  const turn = turnOf(await runTryTurn(request(NEW, [msg("Listo, ya pagué")]), deps));
  assert.deepEqual([turn.action, turn.reason, turn.writtenBy, turn.reply, turn.needsHuman, turn.priority], ["reply", "PAYMENT_REPORTED", "codigo", "¿Me pasás el comprobante del pago?", true, false]);
  assert.equal(transport.requests.length, 1);
  // Ya lo pidió: no lo repite.
  const again = turnOf(await runTryTurn(request(NEW, [msg("Listo, ya pagué"), { from: "agente", text: "¿Me pasás el comprobante del pago?", at: STARTED + 40_000 }, msg("Ya pagué te digo", { at: STARTED + 50_000 })]), deps));
  assert.deepEqual([again.action, again.reason, again.reply, again.needsHuman], ["derive", "PAYMENT_REPORTED", null, true]);
});

test("12/12 · magistral, cancelación y tope de obra social: no los resuelve, quedan para el operador", async () => {
  const run = async (matter: string, text: string) => turnOf(await runTryTurn(request(NEW, [msg(text)]), setup(classifying({ intent: "otro", matter })).deps));
  const compounded = await run("magistral", "¿Hacen preparados magistrales?");
  assert.deepEqual([compounded.action, compounded.reason, compounded.reply, compounded.needsHuman],
    ["reply", "COMPOUNDED", "La receta del preparado magistral pasa a nuestro laboratorio y te avisamos con el presupuesto.", true]);
  const cancel = await run("cancelacion", "Ya no lo necesito, cancelo");
  assert.deepEqual([cancel.action, cancel.reason, cancel.reply, cancel.needsHuman], ["derive", "CANCELLATION", null, true]);
  const cap = await run("tope_obra_social", "¿Cuántas cajas me cubren por año?");
  assert.deepEqual([cap.action, cap.reason, cap.reply, cap.needsHuman], ["derive", "INSURER_CAP", null, true]);
});

test("12/12 · 'quiero hacer un pedido' es un pedido y '¿y mi pedido?' es insistencia, con prioridad", async () => {
  const order = turnOf(await runTryTurn(request(NEW, [msg("Quiero hacer un pedido")]), setup(classifying({ intent: "pedido" })).deps));
  assert.deepEqual([order.action, order.reason, order.reply, order.needsHuman, order.priority], ["reply", "ORDER_QUESTION", ASK_ITEMS_TEXT, false, false]);
  const insists = turnOf(await runTryTurn(request(NEW, [msg("¿Y mi pedido?")]), setup(classifying({ intent: "insistencia" })).deps));
  assert.deepEqual([insists.action, insists.reason, insists.reply, insists.needsHuman, insists.priority], ["derive", "CUSTOMER_INSISTS", null, true, true]);
  assert.ok(insists.reasonLabel.includes("prioridad"));
});

test("todos los motivos de una decisión tienen su explicación", () => {
  for (const [code, label] of Object.entries(REASON_LABELS)) assert.ok(label.length > 5 && !/[A-Z]{4,}_/.test(label), code);
});

// ── La ficha del pedido (rama 3) ──────────────────────────────────────────────────────

/** El modelo falso de la toma de pedido: no reconoce ningún tema y lee los productos inventados que estén escritos. */
const TAKE_PRODUCTS = ["analgesico inventado 400", "venda inventada", "crema hidratante"];
const takeReply = (q: FakeRequest): FakeReply => {
  if (q.task === "classify") return { output: { topic: null, intent: "otro", clear: false, matter: null } };
  if (q.task !== "extract") return { output: {} };
  const data = JSON.parse(String((q.body.messages as Array<{ content: string }>)[0].content));
  return { output: { items: (data.mensajes as Array<{ n: number; texto: string }>).flatMap((m) => TAKE_PRODUCTS.filter((p) => m.texto.includes(p))
    .map((p) => ({ message: m.n, span: p, product: p, presentation: null, concentration: null, quantity: null, kind: "item", contraceptive: false }))) } };
};
/** Una prueba que avanza como en la pantalla: manda la conversación y la ficha que devolvió el servidor, y agrega lo que contesta el agente. */
function session(scenario: unknown, deps: TryDeps, keepForm = true) {
  const messages: unknown[] = [];
  let form: unknown = null;
  let at = STARTED + 1000;
  const run = async () => {
    const turn = turnOf(await runTryTurn({ ...request(scenario, messages), ...(keepForm ? { form } : {}) }, deps));
    form = turn.form;
    if (turn.reply !== null) messages.push({ from: "agente", text: turn.reply, attachment: null, at: (at += 1000) });
    return turn;
  };
  return { start: run, say: (text: string) => { messages.push({ from: "cliente", text, attachment: null, at: (at += 1000) }); return run(); } };
}

test("toma de pedido en Probar: la ficha va y vuelve, cada mensaje se lee una sola vez, y al final pasa al equipo", async () => {
  const { deps, transport } = setup(takeReply);
  const s = session(NEW, deps);
  let turn = await s.say("Quiero una crema hidratante");
  assert.deepEqual([turn.action, turn.reason, turn.reply, turn.writtenBy], ["reply", "ORDER_QUESTION", ASK_MODE_TEXT, "codigo"]);
  assert.ok(turn.form !== null && turn.note !== null && turn.note.includes("1. crema hidratante"));
  turn = await s.say("lo retiro");
  // La sucursal ya está elegida en la situación de partida: sigue con la cobertura.
  assert.equal(turn.reply, ASK_COVERAGE_TEXT);
  turn = await s.say("particular");
  assert.deepEqual([turn.reason, turn.reply, turn.needsHuman], ["ORDER_TAKEN", ORDER_TAKEN_TEXT, true]);
  assert.ok(turn.note !== null && turn.note.includes("Estado: lista") && turn.note.includes("Sucursal: Inventada A") && turn.note.includes("Cobertura: particular"));
  // El modelo leyó los productos una sola vez, en el primer mensaje. Las respuestas las leyó el código.
  assert.deepEqual(transport.requests.map((q) => q.task), ["extract"]);
  // Después cambia a envío: sale el aviso para el operador y el agente pide la dirección.
  turn = await s.say("mejor mandámelo a domicilio");
  assert.deepEqual([turn.reason, turn.orderNotice, turn.needsHuman], ["ORDER_QUESTION", "Cambios en el pedido:\n- modalidad: retiro en sucursal → envío a domicilio", true]);
  turn = await s.say("Avenida Falsa 1234");
  assert.equal(turn.reply, ORDER_UPDATED_TEXT);
  // La dirección no vuelve en la respuesta: ni en la ficha, ni en la nota.
  assert.ok(turn.note !== null && turn.note.includes("Dirección: recibida"), turn.note ?? turn.noteState);
  assert.ok(!/Falsa|Avenida/.test(JSON.stringify(turn)));
});

test("sin la ficha anterior se lee la conversación entera de nuevo; con una ficha que no tiene la forma exacta, el pedido se rechaza", async () => {
  const { deps, transport } = setup(takeReply);
  const s = session(NEW, deps, false);
  await s.say("Quiero una crema hidratante");
  const turn = await s.say("lo retiro");
  assert.equal(turn.reply, ASK_COVERAGE_TEXT);
  assert.deepEqual(transport.requests.map((q) => q.task), ["extract", "extract"]);
  const base = request(NEW, [msg("Hola")]);
  assert.ok(parseTryRequest({ ...base, form: null }, OPTIONS, NOW).ok);
  assert.ok(parseTryRequest({ ...base, form: emptyForm("otra", 0) }, OPTIONS, NOW).ok);
  for (const form of [{}, "ficha", 7, { ...emptyForm("otra", 0), extra: 1 }, { ...emptyForm("otra", 0), status: "inventado" }]) {
    assert.deepEqual(parseTryRequest({ ...base, form }, OPTIONS, NOW), { ok: false, code: "invalid" });
  }
  // Una ficha de otra conversación no se usa: se arranca de cero.
  const other = turnOf(await runTryTurn({ ...request(NEW, [msg("Quiero una crema hidratante")]), form: { ...emptyForm("otra", 0), started: true, itemsUnread: true } }, setup(takeReply).deps));
  assert.deepEqual([other.reply, other.note?.includes("1. crema hidratante")], [ASK_MODE_TEXT, true]);
});

test("terminó el bot con pedido de envío y dos productos sin definir: pregunta de a uno con las opciones de la hoja y la promoción, y la respuesta actualiza la ficha", async () => {
  const { deps, transport } = setup(takeReply);
  deps.knowledge = KNOWLEDGE.con_aclaraciones();
  deps.options = tryOptionsOf(deps.knowledge);
  const s = session({ kind: "envio", branchId: null, coverage: { type: "particular" }, order: "1 analgesico inventado 400 1 venda inventada" }, deps);
  let turn = await s.start();
  assert.deepEqual([turn.action, turn.reason, turn.reply, turn.needsHuman, turn.writtenBy],
    ["reply", "ORDER_QUESTION", "¿Qué presentación querés de Analgésico Inventado 400? Tenemos x10 o x20. Este mes x10 está 2x1.", true, "codigo"]);
  assert.ok(turn.usedKeys.some((k) => k.startsWith("promociones/")), turn.usedKeys.join(","));
  turn = await s.say("el de 10");
  assert.equal(turn.reply, "¿Qué tipo querés de venda inventada? Tenemos elástica o de gasa.");
  turn = await s.say("de gasa");
  assert.equal(turn.reply, "¿Qué ancho querés de venda inventada? Tenemos 5 cm o 10 cm.");
  turn = await s.say("no sé, la más ancha");
  assert.deepEqual([turn.reason, turn.reply], ["ORDER_UPDATED", ORDER_UPDATED_TEXT]);
  const note = turn.note ?? "";
  for (const line of ["Estado: lista", "Modalidad: envío a domicilio", "1. analgesico inventado 400 · presentación: x10", 'tipo: de gasa · ancho: "no sé, la más ancha" (a confirmar por el operador)']) assert.ok(note.includes(line), `${line}\n${note}`);
  // El pedido del menú se leyó una vez. Las respuestas a las aclaraciones las leyó el código.
  assert.deepEqual(transport.requests.map((q) => q.task), ["extract"]);
});

test("el tope cuenta una llamada por tarea y por mensaje: sin la ficha, una segunda lectura de productos en el mismo mensaje no sale", async () => {
  const { deps, transport } = setup(takeReply);
  const s = session(NEW, deps, false);
  await s.say("Quiero una crema hidratante");
  const turn = await s.say("y también quiero una venda inventada");
  // Sin la ficha se lee todo de nuevo: son dos tandas del cliente, y solo la primera lectura sale.
  assert.deepEqual([transport.requests.filter((q) => q.task === "extract").length, turn.repeated], [2, ["extract"]]);
  assert.ok(turn.note !== null && turn.note.includes("1. crema hidratante") && turn.note.includes("no pudo leer"), turn.note ?? "");
  // Con la ficha, cada mensaje lleva una sola lectura y no se frena nada.
  const kept = setup(takeReply);
  const k = session(NEW, kept.deps);
  await k.say("Quiero una crema hidratante");
  const next = await k.say("y también quiero una venda inventada");
  assert.deepEqual([kept.transport.requests.filter((q) => q.task === "extract").length, next.repeated, next.note?.includes("2. venda inventada")], [2, [], true]);
});

test("lo que manda la pantalla lleva la ficha del último turno", () => {
  const form = emptyForm("clave", 5);
  const payload = chatPayload(STARTED, NEW as TryScenario, [
    { type: "cliente", text: "Hola", file: null, at: STARTED + 1000 }, { type: "turno", turn: { form: emptyForm("vieja", 1) } }, { type: "agente", text: "Hola", at: STARTED + 2000 },
    { type: "cliente", text: "Quiero algo", file: null, at: STARTED + 3000 }, { type: "turno", turn: { form } }, { type: "cliente", text: "otra cosa", file: null, at: STARTED + 4000 },
  ]);
  assert.deepEqual(payload.form, form);
  assert.equal(chatPayload(STARTED, NEW as TryScenario, [{ type: "cliente", text: "Hola", file: null, at: STARTED + 1000 }]).form, null);
});

// ── El tope de gasto ─────────────────────────────────────────────────────────────────

test("el día del tope es el calendario de Argentina", () => {
  assert.equal(arDayStart(new Date("2026-12-15T02:59:00.000Z")).toISOString(), "2026-12-14T03:00:00.000Z");
  assert.equal(arDayStart(new Date("2026-12-15T03:00:00.000Z")).toISOString(), "2026-12-15T03:00:00.000Z");
});

test("el máximo de un mensaje es chico frente al tope, y un modelo sin precio no deja correr", () => {
  assert.equal(TRY_DAILY_CAP_MICRO_USD, 2_000_000);
  assert.ok(worstTurnMicroUsd() > 0 && worstTurnMicroUsd() < TRY_DAILY_CAP_MICRO_USD / 4, String(worstTurnMicroUsd()));
  assert.ok(worstSingleCallMicroUsd() >= worstCallMicroUsd("classify"));
  assert.equal(worstCallMicroUsd("draft", {}), Number.POSITIVE_INFINITY);
  assert.equal(tryBudget({ pricedMicroUsd: 0, unpricedCalls: 0 }, {}).canRun, false);
});

test("el tope: corre mientras lo gastado más el máximo de un mensaje no lo pase; una llamada sin costo cuenta por su máximo", () => {
  const worst = worstTurnMicroUsd();
  assert.equal(tryBudget({ pricedMicroUsd: 0, unpricedCalls: 0 }).canRun, true);
  assert.equal(tryBudget({ pricedMicroUsd: TRY_DAILY_CAP_MICRO_USD - worst, unpricedCalls: 0 }).canRun, true);
  assert.equal(tryBudget({ pricedMicroUsd: TRY_DAILY_CAP_MICRO_USD - worst + 1, unpricedCalls: 0 }).canRun, false);
  assert.equal(tryBudget({ pricedMicroUsd: 0, unpricedCalls: 3 }).spentMicroUsd, 3 * worstSingleCallMicroUsd());
  assert.equal(tryBudget({ pricedMicroUsd: 0, unpricedCalls: 1000 }).canRun, false);
});

test("pasado el tope el mensaje no se procesa: ninguna llamada", async () => {
  const { transport, deps } = setup(goodReply, { pricedMicroUsd: TRY_DAILY_CAP_MICRO_USD, unpricedCalls: 0 });
  const r = await runTryTurn(request(NEW, [msg("Hola, ¿a qué hora cierran hoy?")]), deps);
  assert.ok(!r.ok && r.code === "budget" && r.budget.canRun === false);
  assert.equal(transport.requests.length, 0);
});

test("un pedido mal armado no consulta el gasto ni llama al modelo", async () => {
  const { transport, deps } = setup();
  let asked = 0;
  const r = await runTryTurn({ cualquier: "cosa" }, { ...deps, loadSpend: async () => { asked++; return { pricedMicroUsd: 0, unpricedCalls: 0 }; } });
  assert.deepEqual(r, { ok: false, code: "invalid" });
  assert.deepEqual([asked, transport.requests.length], [0, 0]);
});

test("lo gastado se lee de las llamadas de hoy marcadas como prueba", async () => {
  const asked: unknown[] = [];
  const spend = await loadTrySpend({
    agentModelCall: {
      aggregate: async (args) => { asked.push(args.where); return { _sum: { costMicroUsd: 1234 } }; },
      count: async (args) => { asked.push(args.where); return 2; },
    },
  }, NOW);
  assert.deepEqual(spend, { pricedMicroUsd: 1234, unpricedCalls: 2 });
  const from = arDayStart(NOW);
  assert.deepEqual(asked, [{ source: "probar", createdAt: { gte: from } }, { source: "probar", createdAt: { gte: from }, costMicroUsd: null }]);
});

// ── Hallazgos de la revisión ─────────────────────────────────────────────────────────

test("una derivación con aviso para el cliente: el aviso se muestra como texto que le llega", async () => {
  const { deps, transport } = setup();
  const turn = turnOf(await runTryTurn(request(NEW, [msg("¿Trabajan con la obra social Nebulosa?")]), deps));
  assert.deepEqual([turn.action, turn.reason, transport.requests.length], ["derive", "INSURER_NOT_LISTED", 0]);
  assert.ok(turn.reply !== null && turn.reply.includes("Vamos a revisar si podemos atender tu obra social"));
  assert.equal(turn.writtenBy, "codigo");
});

test("la hora de la decisión es la del servidor: un reloj adelantado no la corre", () => {
  const ahead = NOW.getTime() + 30_000;
  const parsed = parseTryRequest({ startedAt: ahead, scenario: NEW, messages: [msg("hola", { at: ahead + 10_000 })] }, OPTIONS, NOW);
  assert.ok(parsed.ok);
  assert.ok(parsed.request.startedAt <= NOW.getTime() && parsed.request.messages.every((m) => m.at <= NOW.getTime()));
});

test("si una llamada no se pudo registrar, no se hace ninguna más en ese mensaje", async () => {
  const { deps, transport } = setup();
  const r = await runTryTurn(request(NEW, [msg("Hola, ¿a qué hora cierran hoy?")]), { ...deps, record: async () => { throw new Error("la base no deja escribir"); } });
  assert.equal(transport.requests.length, 1);
  assert.deepEqual(r, { ok: false, code: "record_failed" });
});

test("un pedido más grande que el máximo no sale, no gasta y no figura como recibido por el modelo", async () => {
  const { deps, transport, rows } = setup();
  // Letras de dos bytes: 30 mensajes del largo máximo pasan los 60.000 bytes. Con texto común no se llega.
  const long = "ññññññññññ ".repeat(100).slice(0, MAX_MESSAGE_CHARS);
  const messages = Array.from({ length: MAX_CHAT_MESSAGES }, (_, i) => msg(long, { at: STARTED + 1000 + i }));
  const r = await runTryTurn(request(NEW, messages), deps);
  assert.ok(r.ok);
  assert.deepEqual(r.turn.notSent, ["classify"]);
  assert.deepEqual([transport.requests.length, rows.length, r.budget.spentMicroUsd], [0, 0, 0]);
  assert.ok(r.turn.modelInput !== null && r.turn.modelInput.every((c) => c.task !== "classify"));
  assert.equal(r.turn.action, "derive");
});

test("una sucursal dada de baja no se ofrece ni se acepta, aunque siga en el conocimiento", () => {
  const { [BRANCH_A]: _gone, ...active } = knowledge.branchNames;
  const options = tryOptionsOf({ ...knowledge, branchNames: active });
  assert.ok(_gone !== undefined && !options.branches.some((b) => b.id === BRANCH_A) && options.branches.length === OPTIONS.branches.length - 1);
  assert.deepEqual(parseTryRequest(request(NEW, [msg("hola")]), options, NOW), { ok: false, code: "invalid" });
});

test("si algo cambió mientras se armaba la respuesta, decide de nuevo en el mismo turno con lo nuevo; si vuelve a cambiar, pasa a una persona (16/12)", async () => {
  const ask = request(NEW, [msg("Hola, ¿a qué hora cierran hoy?")]);
  const version = (n: number) => ({ ...knowledge, source: knowledgeSource(sampleContent(), (knowledge.source?.version ?? 0) + n) });
  // Se cargó otra versión, una vez: la segunda vuelta contesta con esa.
  const once = setup();
  const turn = turnOf(await runTryTurn(ask, { ...once.deps, reloadKnowledge: async () => version(1) }));
  assert.deepEqual([turn.redecided, turn.expired, turn.reply, turn.repeated], ["KNOWLEDGE_VERSION_CHANGED", null, "Hoy TKL Inventada A abre de 8 a 20.", []]);
  assert.deepEqual([once.transport.requests.map((q) => q.task), turn.modelCalls.length], [["classify", "classify"], 2]);
  // Cambia cada vez que se mira: pasa a una persona, sin texto y sin una tercera vuelta.
  let n = 0;
  const always = setup();
  const given = turnOf(await runTryTurn(ask, { ...always.deps, reloadKnowledge: async () => version(++n) }));
  assert.deepEqual([given.action, given.reason, given.reply, given.needsHuman, always.transport.requests.length], ["derive", "DECISION_EXPIRED", null, true, 2]);
  // Lo que no se llegó a mandar no cambia la ficha: no se muestra una nota que diga otra cosa.
  assert.deepEqual([given.note, given.orderNotice, given.noteState], [null, null, "La respuesta no se llegó a mandar: no hay nota"]);
  // No se pudo leer el conocimiento: no hay con qué decidir de nuevo.
  const unread = setup();
  const blind = turnOf(await runTryTurn(ask, { ...unread.deps, reloadKnowledge: async () => null }));
  assert.deepEqual([blind.action, blind.reply, blind.needsHuman, unread.transport.requests.length], ["derive", null, true, 1]);
  // Ya no queda margen en el tope del día para otra vuelta: tampoco se queda en silencio.
  const poor = setup();
  let looks = 0;
  const capped = turnOf(await runTryTurn(ask, { ...poor.deps, reloadKnowledge: async () => version(1), loadSpend: async () => ({ pricedMicroUsd: ++looks === 1 ? 0 : 1_999_999, unpricedCalls: 0 }) }));
  assert.deepEqual([capped.action, capped.reason, capped.reply, poor.transport.requests.length], ["derive", "DECISION_EXPIRED", null, 1]);
});

test("el detalle muestra el servicio y la sucursal que eligió el modelo, y la sucursal con la que se contestó (16/12)", async () => {
  const { deps } = setup(classifying({ topic: "horarios", clear: true, place: "sucursal_inventada_b" }));
  const turn = turnOf(await runTryTurn(request(NEW, [msg("¿A qué hora cierra hoy Inventada B?")]), deps));
  assert.deepEqual([turn.reply, turn.choice, turn.branch], ["Hoy TKL Inventada B abre de 9 a 13.", { services: [], place: "Inventada B (sucursal)" }, "Inventada B"]);
  assert.equal(turn.choice && choiceLabel(turn.choice), "Servicio: ninguno · Sucursal o zona: Inventada B (sucursal)");
  // Sin llamar al modelo no hay nada elegido.
  const hello = turnOf(await runTryTurn(request(NEW, [msg("Quiero hablar con una persona, tengo un reclamo")]), setup().deps));
  assert.equal(hello.choice, null);
});

test("un link de una plataforma de recetas conocida deriva sin llamar al modelo; uno de otro sitio no se reconoce como receta", async () => {
  const { deps, transport } = setup();
  const turn = turnOf(await runTryTurn(request(NEW, [msg("Te paso la receta https://app.receto.com.ar/r/inventada")]), deps));
  // El link no va al modelo: el agente pregunta si la envía o la retira, con el texto del código.
  assert.deepEqual([turn.action, turn.reason, turn.reply, turn.needsHuman, transport.requests.length], ["reply", "ORDER_QUESTION", ASK_MODE_PRESCRIPTION_TEXT, true, 0]);
  assert.ok(!JSON.stringify(turn).includes("inventada"));
  const other = setup();
  const unknown = turnOf(await runTryTurn(request(NEW, [msg("Te paso la receta https://recetas.example.com/r/abc123")]), other.deps));
  assert.notEqual(unknown.reason, "PRESCRIPTION_LINK");
});

test("de un archivo elegido en la pantalla viaja solo el tipo: ni el nombre ni el contenido", () => {
  const scenario = NEW as TryScenario;
  const payload = chatPayload(STARTED, scenario, [
    { type: "cliente", text: null, file: { name: "receta-de-ejemplo.pdf", kind: "file", previewUrl: null }, at: STARTED + 1000 },
    { type: "turno" },
    { type: "agente", text: "Te paso con una persona", at: STARTED + 2000 },
    { type: "cliente", text: "gracias", file: { name: "foto.png", kind: "image", previewUrl: "blob:vista-previa" }, at: STARTED + 3000 },
  ]);
  const sentText = JSON.stringify(payload);
  for (const hidden of ["receta-de-ejemplo", "foto.png", "blob:", "previewUrl", "name"]) assert.ok(!sentText.includes(hidden), hidden);
  assert.deepEqual(payload.messages.map((m) => m.attachment), ["file", null, "image"]);
  assert.ok(parseTryRequest(payload, OPTIONS, NOW).ok);
});

test("si el control final frena el texto del pedido del menú, el detalle lo dice y no muestra lo que iba al modelo", async () => {
  const { deps, transport } = setup();
  const turn = turnOf(await runTryTurn(request({ kind: "envio", branchId: null, coverage: { type: "sin_contestar" }, order: "una crema hidratante, mi código es 12345" }, []), deps));
  // Sale la nota, sin los productos: el texto del pedido no fue al modelo.
  assert.ok(turn.note !== null && turn.noteState.includes("control final"));
  assert.deepEqual(turn.stopped, ["DIGITS"]);
  assert.equal(turn.modelInput, null);
  assert.equal(transport.requests.length, 0);
});

test("la decisión se revalida al terminar: si no cambió nada, se mantiene", async () => {
  const { deps } = setup();
  const turn = turnOf(await runTryTurn(request(NEW, [msg("Hola, ¿a qué hora cierran hoy?")]), { ...deps, clock: () => new Date(NOW.getTime() + 20_000) }));
  assert.equal(turn.expired, null);
  assert.ok(turn.reply !== null);
});

// ── La respuesta del servidor, entera ────────────────────────────────────────────────

const MARKER = "zzmarcadorzz crema de caléndula inventada";
function httpDeps(reply: (q: FakeRequest) => FakeReply, over: Partial<TryPostDeps> = {}) {
  const { built, transport } = setup(reply);
  const rows: ModelCallData[] = [];
  const logged: string[] = [];
  const deps: TryPostDeps = {
    access: { status: 200 }, client: built,
    body: request(NEW, [msg(`Hola, ¿a qué hora cierran hoy? ${MARKER}`)]),
    loadKnowledge: async () => ({ ok: true, knowledge }),
    store: { agentModelCall: {
      create: async ({ data }) => { rows.push(data); return {}; },
      aggregate: async () => ({ _sum: { costMicroUsd: rows.reduce((sum, r) => sum + (r.costMicroUsd ?? 0), 0) } }),
      count: async () => rows.filter((r) => r.costMicroUsd === null).length,
    } },
    canRecord: async () => true,
    clock: () => NOW, log: (name) => { logged.push(name); },
    ...over,
  };
  return { deps, rows, logged, transport };
}

for (const [name, reply] of [
  ["todo sale bien", goodReply],
  ["el servicio contesta 401 con la clave en el mensaje", () => ({ status: 401, message: `invalid key ${FAKE_KEY}` })],
  ["se corta la conexión con la clave en el error", () => ({ throws: `ECONNRESET ${FAKE_KEY}` })],
] as Array<[string, (q: FakeRequest) => FakeReply]>) {
  test(`la respuesta del servidor no trae la clave, y la consola tampoco: ${name}`, async () => {
    const { deps, rows, logged } = httpDeps(reply);
    const { value, written } = await capturing(() => tryPost(deps));
    assert.equal(value.status, 200);
    for (const [where, text] of [["el cuerpo", JSON.stringify(value)], ["la consola", written], ["el registro de errores", logged.join(" ")], ["el registro de consumo", JSON.stringify(rows)]]) assertNoKey(text, where);
    // Lo escrito no queda en la consola ni en el registro de consumo.
    assert.ok(!written.includes("zzmarcadorzz") && !JSON.stringify(rows).includes("zzmarcadorzz"));
    assert.ok(rows.length > 0 && rows.every((r) => r.source === "probar"));
  });
}

test("un error inesperado: texto fijo, sin la clave ni lo escrito, y del error solo el nombre", async () => {
  const boom = async () => { throw new Error(`falló la base ${FAKE_KEY} ${MARKER}`); };
  for (const over of [{ loadKnowledge: boom }, { store: { agentModelCall: { create: boom, aggregate: boom, count: boom } } }] as Array<Partial<TryPostDeps>>) {
    const { deps, logged, transport } = httpDeps(goodReply, over);
    const { value, written } = await capturing(() => tryPost(deps));
    assert.deepEqual(value, { status: 500, body: { error: "Error interno" } });
    assert.deepEqual(logged, ["Error"]);
    assert.equal(written, "");
    assert.equal(transport.requests.length, 0);
  }
  // Un error con un nombre armado a mano (revisión del 13/12, B3): a la consola va un código de la lista, no ese nombre.
  const named = async () => { throw Object.assign(new Error("x"), { name: `Fallo ${MARKER}` }); };
  const { deps, logged } = httpDeps(goodReply, { loadKnowledge: named });
  await capturing(() => tryPost(deps));
  assert.deepEqual(logged, ["desconocido"]);
});

test("quien no entra, un despliegue sin clave y una base sin el cambio aplicado: ninguna llamada", async () => {
  const none = async (over: Partial<TryPostDeps>) => {
    const { deps, transport } = httpDeps(goodReply, over);
    const out = await tryPost(deps);
    assert.equal(transport.requests.length, 0);
    return [out.status, out.body.code ?? null];
  };
  assert.deepEqual(await none({ access: { status: 401 } }), [401, null]);
  assert.deepEqual(await none({ access: { status: 403 } }), [403, null]);
  assert.deepEqual(await none({ client: { ok: false, code: "not_production" } }), [409, "not_production"]);
  assert.deepEqual(await none({ client: { ok: false, code: "no_key" } }), [409, "no_key"]);
  const missing = async () => { throw Object.assign(new Error("column does not exist"), { code: "P2022" }); };
  assert.deepEqual(await none({ store: { agentModelCall: { create: missing, aggregate: missing, count: missing } } }), [409, "gate_missing"]);
  assert.deepEqual(await none({ body: { cualquier: "cosa" } }), [400, null]);
  // Si no se puede escribir en el registro de consumo, no se llama al modelo.
  assert.deepEqual(await none({ canRecord: async () => false }), [503, "record_failed"]);
});

test("si el registro falla en la primera llamada, el servidor contesta 503 y no hace ninguna más", async () => {
  const failing = async () => { throw new Error(`no se pudo guardar ${FAKE_KEY}`); };
  const { deps, transport } = httpDeps(goodReply, { store: { agentModelCall: { create: failing, aggregate: async () => ({ _sum: { costMicroUsd: 0 } }), count: async () => 0 } } });
  const { value, written } = await capturing(() => tryPost(deps));
  assert.deepEqual([value.status, value.body.code, transport.requests.length], [503, "record_failed", 1]);
  assertNoKey(JSON.stringify(value) + written, "la respuesta o la consola");
});

test("probar si se puede registrar no deja ninguna fila, y dice que no cuando la escritura falla", async () => {
  const kept: unknown[] = [];
  const store = (fails: boolean) => ({
    $transaction: async <T>(fn: (tx: { agentModelCall: { create(args: { data: ModelCallData }): Promise<unknown> } }) => Promise<T>): Promise<T> => {
      const pending: unknown[] = [];
      const out = await fn({ agentModelCall: { create: async ({ data }) => { if (fails) throw new Error("sin permiso"); pending.push(data); return {}; } } });
      kept.push(...pending);
      return out;
    },
  });
  assert.equal(await canRecordModelCalls(store(false), "probar"), true);
  assert.equal(await canRecordModelCalls(store(true), "probar"), false);
  assert.equal(kept.length, 0);
});

// ── La clave ─────────────────────────────────────────────────────────────────────────

async function capturing<T>(fn: () => Promise<T>): Promise<{ value: T; written: string }> {
  const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
  const saved = methods.map((m) => console[m]);
  const out: string[] = [];
  const show = (a: unknown) => (typeof a === "string" ? a : a instanceof Error ? `${a.name} ${a.message} ${a.stack ?? ""}` : JSON.stringify(a));
  for (const m of methods) console[m] = (...args: unknown[]) => { out.push(args.map(show).join(" ")); };
  try { return { value: await fn(), written: out.join("\n") }; } finally { methods.forEach((m, i) => { console[m] = saved[i]; }); }
}
function assertNoKey(text: string, where: string) {
  for (let i = 0; i + 8 <= FAKE_KEY.length; i++) assert.ok(!text.includes(FAKE_KEY.slice(i, i + 8)), `${where}: aparece un tramo de la clave`);
}

const KEY_REPLIES: Array<[string, (q: FakeRequest) => FakeReply]> = [
  ["todo sale bien", goodReply],
  ["el servicio contesta 401 con la clave en el mensaje", () => ({ status: 401, message: `invalid key ${FAKE_KEY}` })],
  ["el servicio contesta 500 con la clave en el mensaje", () => ({ status: 500, message: `fallo ${FAKE_KEY}` })],
  ["se corta la conexión con la clave en el error", () => ({ throws: `ECONNRESET ${FAKE_KEY}` })],
];
for (const [name, reply] of KEY_REPLIES) {
  test(`la clave no aparece en la respuesta de la página ni en la consola: ${name}`, async () => {
    const { rows, deps } = setup(reply);
    const { value, written } = await capturing(() => runTryTurn(request(NEW, [msg("Hola, ¿a qué hora cierran hoy?")]), deps));
    assert.ok(value.ok);
    assertNoKey(JSON.stringify(value), "la respuesta");
    assertNoKey(written, "la consola");
    assertNoKey(JSON.stringify(rows), "el registro de consumo");
  });
}

test("si no se puede registrar una llamada, la respuesta lo avisa sin mostrar el error", async () => {
  const { deps } = setup();
  const { value, written } = await capturing(() => runTryTurn(request(NEW, [msg("Hola, ¿a qué hora cierran hoy?")]), { ...deps, record: async () => { throw new Error(`no se pudo guardar ${FAKE_KEY}`); } }));
  assert.deepEqual(value, { ok: false, code: "record_failed" });
  assertNoKey(JSON.stringify(value), "la respuesta");
  assertNoKey(written, "la consola");
});

// ── Quién entra y qué toca el código ─────────────────────────────────────────────────

test("entran Supervisión, Administrador y Dirección, con el usuario leído de la base", async () => {
  const allowed = Object.values(UserRole).filter((role) => canTryAgent({ role }));
  assert.deepEqual([...allowed].sort(), ["ADMIN", "OWNER", "SUPERVISOR"].filter((r) => (Object.values(UserRole) as string[]).includes(r)).sort());
  const prisma = (user: unknown) => ({ user: { findUnique: async () => user } }) as never;
  assert.deepEqual(await tryAccess(prisma(null), "u1"), { status: 401 });
  assert.deepEqual(await tryAccess(prisma({ id: "u1", active: true, role: allowed[0] }), null), { status: 401 });
  assert.deepEqual(await tryAccess(prisma({ id: "u1", active: false, role: allowed[0] }), "u1"), { status: 401 });
  assert.deepEqual(await tryAccess(prisma({ id: "u1", active: true, role: allowed[0] }), "u1"), { status: 200, userId: "u1" });
  const other = Object.values(UserRole).find((role) => !canTryAgent({ role }));
  if (other) assert.deepEqual(await tryAccess(prisma({ id: "u1", active: true, role: other }), "u1"), { status: 403 });
});

test("el código de la página no importa el canal ni Emozion, no guarda la conversación y no escribe en la consola", () => {
  const dir = __dirname;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  assert.ok(files.includes("service.ts") && files.includes("scenario.ts"));
  for (const file of files) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    for (const spec of imports) assert.ok(!/channel|emozion|chatwoot|leak-test|call-center|node:https?|undici|axios/i.test(spec), `${file} importa ${spec}`);
    assert.ok(!/console[.]|auditLog|syncLog|process[.]std(out|err)|fetch\(/.test(source), `${file} escribe en un registro o llama a la red`);
    // Lo único que se escribe en la base es el registro de consumo, y no desde acá.
    assert.ok(!/[.](create|createMany|update|updateMany|upsert|delete|deleteMany|[$]executeRaw)\(/.test(source), `${file} escribe en la base`);
  }
});

test("revisión 13/12 (M8): el mensaje tiene un plazo total; una llamada que no entra no arranca", async () => {
  assert.equal(TRY_CALL_MAX_MS, MODEL_CALL_TIMEOUT_MS);
  // Queda margen dentro de los 60 segundos de la función para registrar, revalidar y derivar.
  assert.ok(TRY_TURN_BUDGET_MS <= 60_000 - MODEL_CALL_TIMEOUT_MS);
  const { deps, transport, rows } = setup(payReply);
  // Cada vez que se mira la hora pasaron 20 segundos: la primera llamada entra, la segunda ya no.
  let looks = 0;
  const r = await runTryTurn(request(NEW, [msg("¿Aceptan tarjeta de débito?")]), { ...deps, clock: () => new Date(NOW.getTime() + ++looks * 20_000) });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual([transport.requests.length, rows.length, r.turn.outOfTime], [1, 1, ["draft"]]);
  assert.equal(r.turn.action, "derive");
  // El plazo cuenta desde que el pedido entró a la función: si antes de llegar acá ya se fueron 30 segundos, ni la primera llamada entra.
  const late = setup(payReply);
  const slow = await runTryTurn(request(NEW, [msg("¿Aceptan tarjeta de débito?")]), { ...late.deps, enteredAt: new Date(NOW.getTime() - 30_000), clock: () => new Date(NOW.getTime() + 5_000) });
  assert.ok(slow.ok);
  assert.deepEqual([late.transport.requests.length, slow.turn.outOfTime, slow.turn.action], [0, ["classify"], "derive"]);
  // Con tiempo de sobra no cambia nada.
  const calm = setup(payReply);
  const ok = await runTryTurn(request(NEW, [msg("¿Aceptan tarjeta de débito?")]), { ...calm.deps, clock: () => new Date(NOW.getTime() + 1000) });
  assert.ok(ok.ok);
  assert.deepEqual([ok.turn.outOfTime, ok.turn.action], [[], "reply"]);
});

// ── Rama 4: espera al operador ───────────────────────────────────────────────────────

const WAIT_ENVIO = { kind: "envio", branchId: null, coverage: { type: "particular" }, order: "una crema hidratante" };

test("espera · adelantar el reloj 15 minutos: sin mensaje nuevo, el agente manda el aviso de que el pedido está recibido, una sola vez", async () => {
  const { deps, transport } = setup();
  // Al cierre del menú no dice nada.
  const first = turnOf(await runTryTurn(request(WAIT_ENVIO, []), deps));
  assert.deepEqual([first.reply, first.reason], [null, "ORDER_FLOW_CLOSED"]);
  const calls = transport.requests.length;
  // Se adelanta el reloj 15 minutos: no hay mensaje nuevo, y sale el aviso sin llamar al modelo.
  const tick = turnOf(await runTryTurn({ ...request(WAIT_ENVIO, []), form: first.form, advancedMs: CLOCK_STEP_MS, tick: true }, deps));
  assert.deepEqual([tick.reason, tick.reply, tick.writtenBy, tick.needsHuman, tick.priority, tick.expired, transport.requests.length], ["WAIT_NOTICE", WAIT_TEXT, "codigo", true, false, null, calls]);
  // Otros 15 minutos, con el aviso ya en la conversación: no hay otro.
  const agent = { from: "agente", text: WAIT_TEXT, attachment: null, at: STARTED + CLOCK_STEP_MS + 30_000 };
  const again = turnOf(await runTryTurn({ ...request(WAIT_ENVIO, [agent]), form: tick.form, advancedMs: 2 * CLOCK_STEP_MS, tick: true }, deps));
  assert.deepEqual([again.reply, again.action], [null, "silent"]);
});

test("espera · situación de partida 'esperando operador': el menú cerró hace más de 15 minutos y el aviso sale al empezar, con el token si la obra social lo pide", async () => {
  const withToken = sampleContent();
  withToken.obrasSociales = withToken.obrasSociales.map((o) => (o.id === "os-alfa" ? { ...o, pideToken: true as const } : o));
  const { deps } = setup();
  const k = { ...knowledge, source: knowledgeSource(withToken, 9) };
  const scenario = { ...WAIT_ENVIO, coverage: { type: "obra_social", insurerId: "os-alfa" }, waiting: true };
  const turn = turnOf(await runTryTurn(request(scenario, []), { ...deps, knowledge: k }));
  assert.deepEqual([turn.reason, turn.reply], ["WAIT_NOTICE", `${WAIT_TEXT} ${TOKEN_REMINDER_TEXT}`]);
  // El recorrido del menú queda 15 minutos antes.
  const parsed = parseTryRequest(request(scenario, []), OPTIONS, NOW);
  assert.ok(parsed.ok);
  const preset = presetMessages(parsed.request.scenario, OPTIONS);
  assert.ok(preset[preset.length - 1].minute <= -15);
  // "Esperando operador" es de un pedido que cerró el menú: en una conversación nueva no va.
  assert.equal(parseTryRequest(request({ ...NEW, waiting: true }, [msg("Hola")]), OPTIONS, NOW).ok, false);
  assert.equal(parseTryRequest(request({ ...WAIT_ENVIO, waiting: "si" }, []), OPTIONS, NOW).ok, false);
});

test("espera · el cliente insiste mientras espera: el mismo aviso y prioridad para el operador", async () => {
  const { deps } = setup((q) => (q.task === "classify" ? { output: { topic: null, intent: "insistencia", clear: true, matter: null, contraceptive: false } } : goodReply(q)));
  const first = turnOf(await runTryTurn(request(WAIT_ENVIO, []), deps));
  const turn = turnOf(await runTryTurn({ ...request(WAIT_ENVIO, [msg("¿me pueden atender?")]), form: first.form }, deps));
  assert.deepEqual([turn.reason, turn.reply, turn.priority, turn.needsHuman], ["WAIT_NOTICE", WAIT_TEXT, true, true]);
});

test("espera · el reloj adelantado: los mensajes pueden llevar esa hora, y sin adelantarlo no; el adelanto tiene tope y la decisión sin mensaje nuevo se pide aparte", () => {
  const future = msg("Hola", { at: NOW.getTime() + CLOCK_STEP_MS });
  assert.equal(parseTryRequest(request(NEW, [future]), OPTIONS, NOW).ok, false);
  const ok = parseTryRequest({ ...request(NEW, [future]), advancedMs: CLOCK_STEP_MS }, OPTIONS, NOW);
  assert.ok(ok.ok);
  assert.deepEqual([ok.request.advancedMs, ok.request.tick, ok.request.messages[0].at], [CLOCK_STEP_MS, false, NOW.getTime() + CLOCK_STEP_MS]);
  for (const advancedMs of [-1, 1.5, "15", MAX_SESSION_MS + 1, null]) assert.equal(parseTryRequest({ ...request(NEW, [msg("Hola")]), advancedMs }, OPTIONS, NOW).ok, false, String(advancedMs));
  assert.equal(parseTryRequest({ ...request(NEW, [msg("Hola")]), tick: "si" }, OPTIONS, NOW).ok, false);
  // Sin mensaje nuevo se decide solo si se pidió así (pasó el tiempo), y tiene que haber una conversación.
  const agent = { from: "agente", text: "¿Lo retirás o te lo enviamos?", attachment: null, at: STARTED + 40_000 };
  assert.equal(parseTryRequest(request(NEW, [msg("Hola"), agent]), OPTIONS, NOW).ok, false);
  assert.equal(parseTryRequest({ ...request(NEW, [msg("Hola"), agent]), tick: true }, OPTIONS, NOW).ok, true);
  assert.equal(parseTryRequest({ ...request(NEW, []), tick: true }, OPTIONS, NOW).ok, false);
});

test("espera · revisión: el reloj avanza de a 15 minutos y la prueba simulada dura un día como mucho; adelantar el reloj no llama al modelo", async () => {
  assert.equal(parseTryRequest({ ...request(NEW, [msg("Hola")]), advancedMs: CLOCK_STEP_MS + 1 }, OPTIONS, NOW).ok, false);
  // Empezó hace 23 horas reales: otras 2 horas de reloj pasan del día.
  const old = NOW.getTime() - 23 * 3_600_000;
  const late = { startedAt: old, scenario: NEW, messages: [{ from: "cliente", text: "Hola", attachment: null, at: old + 1000 }] };
  assert.equal(parseTryRequest({ ...late, advancedMs: 4 * CLOCK_STEP_MS }, OPTIONS, NOW).ok, true);
  assert.equal(parseTryRequest({ ...late, advancedMs: 8 * CLOCK_STEP_MS }, OPTIONS, NOW).ok, false);
  // Una consulta que quedó derivada: adelantar el reloj no la vuelve a mandar al modelo.
  const { deps, transport } = setup((q) => (q.task === "classify" ? { output: { topic: null, intent: "otro", clear: false, matter: null } } : goodReply(q)));
  const first = turnOf(await runTryTurn(request(NEW, [msg("tengo una duda con otra cosa")]), deps));
  assert.equal(first.action, "derive");
  const calls = transport.requests.length;
  const tick = turnOf(await runTryTurn({ ...request(NEW, [msg("tengo una duda con otra cosa")]), form: first.form, advancedMs: CLOCK_STEP_MS, tick: true }, deps));
  assert.deepEqual([tick.reply, transport.requests.length], [null, calls]);
});

test("espera · lo que manda la pantalla lleva el adelanto del reloj y si es una decisión sin mensaje nuevo", () => {
  const scenario = WAIT_ENVIO as TryScenario;
  const payload = chatPayload(STARTED, scenario, [{ type: "cliente", text: "Hola", file: null, at: STARTED + 1 }, { type: "reloj", minutes: 15 }], CLOCK_STEP_MS, true);
  assert.deepEqual([payload.advancedMs, payload.tick, payload.messages.length], [CLOCK_STEP_MS, true, 1]);
  assert.deepEqual([chatPayload(STARTED, scenario, []).advancedMs, chatPayload(STARTED, scenario, []).tick], [0, false]);
  assert.equal(CLOCK_STEP_MS, 15 * 60_000);
});

// ── Geolocalización (15/12) ──────────────────────────────────────────────────────────

test("la geolocalización arranca apagada: con la casilla y un servicio de mapas, sale solo el lugar; sin alguno de los dos, nada", async () => {
  const geoKnowledge = KNOWLEDGE.geo();
  const options = tryOptionsOf(geoKnowledge);
  const near = { ok: true as const, point: { lat: -34.551, lng: -58.501 }, precise: false, areas: ["Villa Ficticia"] };
  const chat = [
    msg("¿toman la presión?", { at: STARTED + 10_000 }), { from: "agente", text: SERVICE_ASK_TEXT, attachment: null, at: STARTED + 20_000 },
    msg("estoy cerca del Hospital Inventado, soy Juan Inventado, cel 1155550000"),
  ];
  const scenarioOf = (geolocation?: unknown) => ({ kind: "nueva", branchId: null, coverage: { type: "sin_contestar" }, order: null, ...(geolocation === undefined ? {} : { geolocation }) });
  const asked: string[] = [];
  const run = async (geolocation: unknown, withClient: boolean) => {
    const { deps, transport } = setup();
    const maps = scriptedGeoClient({ places: { "Hospital Inventado": near } });
    const turn = turnOf(await runTryTurn(request(scenarioOf(geolocation), chat), { ...deps, knowledge: geoKnowledge, options, ...(withClient ? { geo: (p: string) => { asked.push(p); return maps.client; } } : {}) }));
    return { turn, calls: maps.calls, transport };
  };
  const on = await run("georef", true);
  assert.deepEqual(on.calls, [{ kind: "locate", text: "Hospital Inventado", as: "area" }]);
  assert.match(on.turn.reply ?? "", /La sucursal más cercana donde tomamos la presión es TKL Inventada B\./);
  assert.equal(on.turn.writtenBy, "codigo");
  // Al modelo solo se le pregunta de qué servicio hablaba, con lo que el cliente escribió antes de la pregunta (16/12): la zona no le llega.
  assert.deepEqual(on.transport.requests.map((q) => q.task), ["classify"]);
  for (const hidden of ["Hospital", "Juan", "1155550000"]) assert.ok(!sent(on.transport).includes(hidden), hidden);
  // Sin la casilla, o sin la clave en el servidor (no hay servicio de mapas): no sale nada, y contesta como siempre.
  // Una pantalla abierta de antes mandaba sí o no.
  assert.equal((await run(true, true), asked.at(-1)), "google");
  for (const [geolocation, withClient] of [[undefined, true], [false, true], ["google", false]] as const) {
    const off = await run(geolocation, withClient);
    assert.deepEqual(off.calls, []);
    assert.doesNotMatch(off.turn.reply ?? "", /más cercana/);
  }
  assert.deepEqual(asked, ["georef", "google"], "apagada no se arma ningún servicio");
  for (const bad of ["si", null]) assert.deepEqual(parseTryRequest(request(scenarioOf(bad), chat), options, NOW), { ok: false, code: "invalid" });
  assert.deepEqual(chatPayload(STARTED, { kind: "nueva", branchId: null, coverage: { type: "sin_contestar" }, order: null, geolocation: "georef" }, []).scenario.geolocation, "georef");
});

// ── El modo redactado (17/12) ────────────────────────────────────────────────────────

test("el interruptor: cada modo manda lo suyo, y con los dos salen dos pedidos", () => {
  const scenario = { kind: "nueva" as const, branchId: null, coverage: { type: "sin_contestar" as const }, order: null };
  assert.deepEqual([stylesOf("actual"), stylesOf("redactado"), stylesOf("los_dos")], [["actual"], ["redactado"], ["actual", "redactado"]]);
  assert.deepEqual([withStyle(scenario, "actual"), withStyle(scenario, "redactado").replyStyle], [scenario, "redactado"]);
  const parsed = (replyStyle: unknown) => parseTryRequest(request({ ...scenario, replyStyle }, [msg("Hola")]), OPTIONS, NOW);
  const ok = parsed("redactado");
  assert.ok(ok.ok && ok.request.scenario.replyStyle === "redactado" && buildTryConversation(ok.request, OPTIONS, NOW).state.replyStyle === "redactado");
  for (const bad of ["actual", "los_dos", true, null]) assert.deepEqual(parsed(bad), { ok: false, code: "invalid" }, String(bad));
});

test("el modo redactado con el cliente real: entiende, redacta con los datos y verifica, y la marca la completa el código", async () => {
  const reply = (q: FakeRequest): FakeReply => {
    if (q.task === "understand") return { output: { intent: "consulta", matter: null, more: false, contraceptive: false, queries: [{ kind: "horarios", place: "ninguno", days: ["dia_0"], services: [], product: false }] } };
    if (q.task === "compose") return { output: { sentences: [{ text: "Hoy TKL Inventada A abre {h1}.", facts: ["h1"] }], unanswered: [] } };
    return { output: { supported: true } };
  };
  const { transport, deps, rows } = setup(reply);
  const chat = [msg("¿a qué hora cierran hoy?")];
  const turn = turnOf(await runTryTurn(request({ ...NEW, replyStyle: "redactado" }, chat), deps));
  assert.equal(turn.reply, "Hoy TKL Inventada A abre de 8 a 20.");
  assert.deepEqual([turn.reason, turn.writtenBy], ["REDACTED", "modelo"]);
  assert.deepEqual(transport.requests.map((q) => [q.task, q.body.model]), [["understand", "claude-haiku-5-5"], ["compose", "claude-sonnet-5-5"], ["verify", "claude-haiku-5-5"]]);
  assert.deepEqual(rows.map((r) => r.task), ["understand", "compose", "verify"]);
  // Al redactar van los datos de la consulta, con la marca y sin el valor.
  const composed = JSON.parse(String((transport.requests[1].body.messages as Array<{ content: string }>)[0].content));
  assert.deepEqual(composed.datos.map((d: { id: string; campos: { abre: string } }) => [d.id, d.campos.abre]), [["h1", "{h1}"]]);
  // Un lugar que no es de la lista no es una salida válida: el cliente la rechaza y deriva.
  const { deps: other } = setup((q) => (q.task === "understand" ? { output: { intent: "consulta", matter: null, more: false, contraceptive: false, queries: [{ kind: "horarios", place: "Inventada A", days: [], services: [], product: false }] } } : reply(q)));
  const wrong = turnOf(await runTryTurn(request({ ...NEW, replyStyle: "redactado" }, chat), other));
  assert.deepEqual([wrong.action, wrong.reason], ["derive", "MODEL_ERROR"]);
});

test("17/12, caso 5: en Probar el segundo intento de redacción sale, una vez, y el detalle muestra la oración rechazada y la regla", async () => {
  let composed = 0;
  const reply = (second: string) => (q: FakeRequest): FakeReply => {
    if (q.task === "understand") return { output: { intent: "consulta", matter: null, more: false, contraceptive: false, queries: [{ kind: "horarios", place: "ninguno", days: ["dia_0"], services: [], product: false }] } };
    if (q.task === "compose") return { output: { sentences: [{ text: ++composed === 1 ? "Hoy TKL Inventada A abre {h1}, y el envío es gratis." : second, facts: ["h1"] }], unanswered: [] } };
    return { output: { supported: true } };
  };
  const chat = [msg("¿a qué hora cierran hoy?")];
  const { transport, deps } = setup(reply("Hoy TKL Inventada A abre {h1}."));
  const turn = turnOf(await runTryTurn(request({ ...NEW, replyStyle: "redactado" }, chat), deps));
  assert.equal(turn.reply, "Hoy TKL Inventada A abre de 8 a 20.");
  assert.deepEqual(transport.requests.map((q) => q.task), ["understand", "compose", "compose", "verify"]);
  assert.deepEqual(turn.rejections.map((r) => [r.rule, r.sentence]), [["NO_BACKING", "Hoy TKL Inventada A abre {h1}, y el envío es gratis."]]);
  assert.match(turn.rejections[0].ruleText, /no está en los datos/);
  assert.equal(turn.failedRule, null);
  // Si el segundo tampoco pasa, deriva, y quedan los dos. No hay un tercero.
  composed = 0;
  const { transport: twice, deps: again } = setup(reply("¿Querés que te lo enviemos? Hoy TKL Inventada A abre {h1}."));
  const failed = turnOf(await runTryTurn(request({ ...NEW, replyStyle: "redactado" }, chat), again));
  assert.deepEqual([failed.action, failed.reason, failed.failedRule], ["derive", "DRAFT_REJECTED", "QUESTION"]);
  assert.deepEqual(failed.rejections.map((r) => r.rule), ["NO_BACKING", "QUESTION"]);
  assert.deepEqual(twice.requests.map((q) => q.task), ["understand", "compose", "compose"]);
});

test("el tope reserva el máximo del modo que se prueba", () => {
  // El modo redactado puede redactar dos veces (17/12, caso 5): la reserva cuenta las dos.
  assert.equal(worstTurnMicroUsd(undefined, "redactado"), ["understand", "compose", "compose", "verify", "extract"].reduce((sum, t) => sum + worstCallMicroUsd(t as never), 0));
  // Con el reintento reservado, un mensaje del modo redactado reserva hasta un tercio del tope del día.
  assert.ok(worstTurnMicroUsd(undefined, "redactado") > 0 && worstTurnMicroUsd(undefined, "redactado") < TRY_DAILY_CAP_MICRO_USD / 3);
  assert.equal(tryBudget({ pricedMicroUsd: TRY_DAILY_CAP_MICRO_USD - worstTurnMicroUsd(undefined, "redactado") + 1, unpricedCalls: 0 }, undefined, "redactado").canRun, false);
});

chain.then(() => {
  console.log(`\nagent/try: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
