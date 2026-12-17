/**
 * Registro de consumo del modelo: el costo estimado, la fila que se guarda y el resumen del mes.
 * El modelo es el de Anthropic con un cliente falso: sin red y sin base.
 *
 *   npx tsx src/lib/agent/usage/usage.test.ts
 */
import assert from "node:assert/strict";
import { TOPICS, type ModelMessage } from "../core/model";
import { DEFAULT_PII_FILTER_CONFIG, filterConversation, filterKnowledgeText } from "../core/pii-filter";
import type { SnapshotMessage } from "../core/types";
import { anthropicModel, DEFAULT_TASKS, type ParseClient, type ParseResponse } from "../model/anthropic";
import { UserRole } from "@prisma/client";
import { canViewAgentUsage } from "../../permissions";
import { usageAccess } from "./access";
import { MODEL_PRICES, PRICES_AS_OF, estimateCostMicroUsd } from "./pricing";
import { MODEL_CALL_RESULTS, modelCallRecorder, modelCallRow, type ModelCallRecord, type ModelCallStore } from "./record";
import { monthRange, summarizeUsage, type UsageGroup } from "./report";

const USER_ROLES = Object.values(UserRole);

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

const raw = (text: string): SnapshotMessage => ({ id: "m1", author: "customer", isInternalNote: false, at: new Date("2026-12-15T15:00:00.000Z"), text, attachment: null });
const safeMessages = (text: string): ModelMessage[] =>
  filterConversation([raw(text)], DEFAULT_PII_FILTER_CONFIG).messages.map((m, i) => ({ n: i + 1, author: "cliente", text: m.text }));
const QUESTION = "¿A qué hora cierran hoy?";
const response = (parsed_output: unknown, usage: ParseResponse["usage"] = { input_tokens: 1200, output_tokens: 300 }, stop_reason: string | null = "end_turn"): ParseResponse =>
  ({ parsed_output, stop_reason, usage });
const client = (respond: () => ParseResponse | Promise<ParseResponse>): ParseClient => ({ messages: { parse: async () => respond() } });
const clock = () => { let t = 1000; return () => (t += 250); };

// ── Precios ──────────────────────────────────────────────────────────────────────────

test("la tabla de precios tiene fecha y cubre los modelos que usa el agente", () => {
  assert.match(PRICES_AS_OF, /^\d{4}-\d{2}-\d{2}$/);
  for (const { model } of Object.values(DEFAULT_TASKS)) assert.ok(MODEL_PRICES[model], model);
});

test("costo estimado: tokens por precio, en millonésimas de dólar; un modelo sin precio no tiene costo", () => {
  const prices = { "modelo-a": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } };
  // 1.000.000 de entrada a USD 2 y 100.000 de salida a USD 10 por millón: 2 + 1 = USD 3.
  assert.equal(estimateCostMicroUsd({ model: "modelo-a", inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0 }, prices), 3_000_000);
  assert.equal(estimateCostMicroUsd({ model: "modelo-a", inputTokens: 1200, outputTokens: 300, cacheReadTokens: 1000, cacheWriteTokens: 400 }, prices), 2400 + 3000 + 100 + 1000);
  assert.equal(estimateCostMicroUsd({ model: "otro", inputTokens: 1200, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 }, prices), null);
  // Un precio que cambia según el tamaño del pedido: cuenta todo lo que entró, también lo leído de caché.
  const tiered = { "modelo-b": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, above: { inputTokens: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } } };
  assert.equal(estimateCostMicroUsd({ model: "modelo-b", inputTokens: 100_000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 }, tiered), 10_000 + 500);
  assert.equal(estimateCostMicroUsd({ model: "modelo-b", inputTokens: 60_000, outputTokens: 1000, cacheReadTokens: 50_000, cacheWriteTokens: 0 }, tiered), 30_000 + 2500 + 2500);
  // Redondea a la millonésima.
  assert.equal(estimateCostMicroUsd({ model: "modelo-b", inputTokens: 7, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, tiered), 1);
});

// ── El registro, donde se hace la llamada ────────────────────────────────────────────

test("cada llamada al modelo deja un registro: modelo, tokens, conversación, función, resultado y duración; ningún texto", async () => {
  const records: ModelCallRecord[] = [];
  const model = anthropicModel({
    client: client(() => response({ topic: "horarios", intent: "consulta", clear: true, matter: null, contraceptive: false }, { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 1000, cache_creation_input_tokens: 400 })),
    conversationId: "conv-1", record: async (r) => { records.push(r); }, now: clock(),
  });
  const r = await model.classify({ messages: safeMessages(QUESTION), topics: TOPICS });
  assert.equal(r.ok, true);
  assert.deepEqual(records, [{
    conversationId: "conv-1", task: "classify", model: DEFAULT_TASKS.classify.model, result: "ok", failure: null,
    inputTokens: 1200, outputTokens: 300, cacheReadTokens: 1000, cacheWriteTokens: 400, ms: 250,
  }]);
  assert.ok(!JSON.stringify(records).includes("cierran"));
});

test("una llamada que falla también se registra: negativa, salida inválida o error del servicio", async () => {
  const run = async (respond: () => ParseResponse) => {
    const records: ModelCallRecord[] = [];
    const r = await anthropicModel({ client: client(respond), conversationId: null, record: async (x) => { records.push(x); }, now: clock() })
      .classify({ messages: safeMessages(QUESTION), topics: TOPICS });
    return { r, record: records[0], count: records.length };
  };
  const refusal = await run(() => response(null, { input_tokens: 900, output_tokens: 5 }, "refusal"));
  assert.deepEqual([refusal.count, refusal.record.result, refusal.record.failure, refusal.record.inputTokens, refusal.record.conversationId], [1, "error", "refusal", 900, null]);
  const invalid = await run(() => response({ cualquier: "cosa" }));
  assert.deepEqual([invalid.count, invalid.record.result, invalid.record.failure, invalid.record.outputTokens], [1, "error", "invalid_output", 300]);
  // El servicio tiró: no hay tokens, pero la llamada se hizo y queda anotada. El mensaje del error no se guarda.
  const thrown = await run(() => { throw new Error(`el pedido decía: ${QUESTION}`); });
  assert.deepEqual(thrown.r, { ok: false, failure: "error", usage: null });
  assert.deepEqual([thrown.count, thrown.record.result, thrown.record.failure, thrown.record.inputTokens, thrown.record.outputTokens], [1, "error", "error", 0, 0]);
  assert.ok(!JSON.stringify(thrown.record).includes("cierran"));
  // No se sabe cuánto consumió (pudo haberse facturado): la fila no dice "costo cero", dice "sin costo estimado".
  assert.equal(thrown.record.tokensUnknown, true);
  assert.deepEqual([modelCallRow(thrown.record).costMicroUsd, modelCallRow(thrown.record).pricesAsOf], [null, null]);
  assert.notEqual(modelCallRow(refusal.record).costMicroUsd, null);
});

test("sin dónde registrar no se arma el modelo, tampoco desde código sin tipos", () => {
  for (const record of [undefined, null, "registro", {}]) {
    assert.throws(() => anthropicModel({ client: client(() => response({})), conversationId: null, record: record as never }), /registr/);
  }
});

test("si el control final frena el pedido no hay llamada, y entonces no hay registro", async () => {
  let calls = 0;
  const records: ModelCallRecord[] = [];
  const text = filterKnowledgeText("Código 12345.", DEFAULT_PII_FILTER_CONFIG);
  assert.ok(text.ok);
  const r = await anthropicModel({ client: client(() => { calls++; return response({}); }), conversationId: "conv-1", record: async (x) => { records.push(x); } })
    .verify({ text: text.text, entries: [] });
  assert.deepEqual([r.ok, calls, records.length], [false, 0, 0]);
});

test("si no se puede escribir el registro, la respuesta no se pierde, la llamada no se repite y el error se reporta", async () => {
  let calls = 0;
  const reported: unknown[] = [];
  const model = anthropicModel({
    client: client(() => { calls++; return response({ topic: "horarios", intent: "consulta", clear: true, matter: null, contraceptive: false }); }),
    conversationId: "conv-1", record: async () => { throw new Error("la base no responde"); },
    onRecordError: (task) => { reported.push(task); },
  });
  const r = await model.classify({ messages: safeMessages(QUESTION), topics: TOPICS });
  assert.deepEqual([r.ok, r.ok && r.value.topic, calls, reported], [true, "horarios", 1, ["classify"]]);
  // Aunque el aviso también falle, la respuesta sale.
  const worse = anthropicModel({
    client: client(() => response({ topic: "horarios", intent: "consulta", clear: true, matter: null, contraceptive: false })), conversationId: "conv-1",
    record: async () => { throw new Error("x"); }, onRecordError: () => { throw new Error("y"); },
  });
  assert.equal((await worse.classify({ messages: safeMessages(QUESTION), topics: TOPICS })).ok, true);
});

test("la fila que se guarda: los datos de la llamada, el costo estimado y la fecha de los precios", async () => {
  const row = modelCallRow({ conversationId: "conv-1", task: "draft", model: "claude-sonnet-5-5", result: "ok", failure: null, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, ms: 800 });
  assert.deepEqual(row, {
    conversationId: "conv-1", task: "draft", model: "claude-sonnet-5-5", result: "ok", failure: null,
    inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, ms: 800,
    costMicroUsd: estimateCostMicroUsd({ model: "claude-sonnet-5-5", inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 }), pricesAsOf: PRICES_AS_OF,
    source: null,
  });
  // Un modelo sin precio cargado se guarda igual, sin costo.
  const unknown = modelCallRow({ conversationId: null, task: "verify", model: "modelo-nuevo", result: "error", failure: "error", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, ms: 10 });
  assert.deepEqual([unknown.costMicroUsd, unknown.pricesAsOf, unknown.conversationId], [null, null, null]);
  // Valores fuera de lo esperado no entran tal cual: la tabla no guarda texto libre.
  const odd = modelCallRow({ conversationId: "c", task: "otra cosa" as never, model: "m".repeat(200), result: "raro" as never, failure: "texto libre del modelo" as never, inputTokens: -5, outputTokens: 1.7, cacheReadTokens: NaN, cacheWriteTokens: 3, ms: -1 });
  assert.deepEqual([odd.task, odd.result, odd.failure, odd.inputTokens, odd.outputTokens, odd.cacheReadTokens, odd.ms, odd.model.length], ["other", "error", "error", 0, 1, 0, 0, 80]);
  assert.deepEqual([...MODEL_CALL_RESULTS], ["ok", "error"]);
  // Un texto en el lugar del identificador de la conversación o del modelo no se guarda.
  const base = { task: "draft" as const, result: "ok" as const, failure: null, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, ms: 1 };
  for (const bad of ["nota inventada de prueba", "hola, ¿a qué hora cierran?", "a".repeat(65), "con\nsalto", ""]) {
    assert.equal(modelCallRow({ ...base, model: "claude-sonnet-5-5", conversationId: bad }).conversationId, null, bad);
  }
  assert.equal(modelCallRow({ ...base, model: "claude-sonnet-5-5", conversationId: "cmabc123_XY-9" }).conversationId, "cmabc123_XY-9");
  for (const bad of ["etiqueta inventada", "¿a qué hora cierran?", "", "modelo\nnuevo"]) {
    const row = modelCallRow({ ...base, conversationId: null, model: bad });
    assert.deepEqual([row.model, row.costMicroUsd], ["unknown", null], bad);
  }
  // El que escribe en la base recibe esa fila.
  const created: unknown[] = [];
  const selects: unknown[] = [];
  const store: ModelCallStore = { agentModelCall: { create: async (args) => { created.push(args.data); selects.push(args.select); return {}; } } };
  await modelCallRecorder(store)({ conversationId: "conv-1", task: "draft", model: "claude-sonnet-5-5", result: "ok", failure: null, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, ms: 800 });
  const { source: _none, ...withoutSource } = row;
  assert.equal(_none, null);
  assert.deepEqual(created, [withoutSource]);
  // Tampoco al leer lo escrito: de la fila creada se pide solo el identificador.
  assert.deepEqual(selects, [{ id: true }]);
});

test("la marca de origen la pone quien arma el registrador: sin marca es el agente, y un valor fuera de la lista no entra", async () => {
  const call: ModelCallRecord = { conversationId: null, task: "classify", model: "claude-haiku-5-5", result: "ok", failure: null, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, ms: 3 };
  const created: Array<{ source?: unknown }> = [];
  const store: ModelCallStore = { agentModelCall: { create: async (args) => { created.push(args.data); return {}; } } };
  await modelCallRecorder(store)(call);
  await modelCallRecorder(store, "probar")(call);
  await modelCallRecorder(store, "evaluacion")(call);
  await modelCallRecorder(store, "un texto cualquiera" as never)(call);
  // Lo que venga en la llamada no cambia el origen.
  await modelCallRecorder(store)({ ...call, source: "probar" } as never);
  // Sin marca, la fila no nombra la columna: así funciona contra una base que todavía no la tiene.
  assert.deepEqual(created.map((r) => ("source" in r ? r.source : "sin columna")), ["sin columna", "probar", "evaluacion", "sin columna", "sin columna"]);
});

test("la corrida de evaluación se anota solo en una llamada marcada como de evaluación, y solo si es un identificador", async () => {
  const call = { conversationId: null, task: "draft" as const, model: "claude-sonnet-5-5", result: "ok" as const, failure: null, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, ms: 1 };
  const created: Array<{ evalRunId?: unknown }> = [];
  const store: ModelCallStore = { agentModelCall: { create: async (args) => { created.push(args.data); return {}; } } };
  await modelCallRecorder(store, "evaluacion", "corrida-1")(call);
  await modelCallRecorder(store, "evaluacion")(call);
  await modelCallRecorder(store, "probar", "corrida-1")(call);
  await modelCallRecorder(store, null, "corrida-1")(call);
  await modelCallRecorder(store, "evaluacion", "un texto con espacios")(call);
  assert.deepEqual(created.map((r) => ("evalRunId" in r ? r.evalRunId : "sin columna")), ["corrida-1", "sin columna", "sin columna", "sin columna", "sin columna"]);
});

// ── El resumen ───────────────────────────────────────────────────────────────────────

test("el mes es el calendario de Argentina", () => {
  const { from, to, previousFrom } = monthRange(new Date("2026-12-01T01:30:00.000Z")); // 30/11 22:30 en Argentina
  assert.deepEqual([from.toISOString(), to.toISOString(), previousFrom.toISOString()], ["2026-11-01T03:00:00.000Z", "2026-12-01T03:00:00.000Z", "2026-10-01T03:00:00.000Z"]);
  const jan = monthRange(new Date("2027-01-15T15:00:00.000Z"));
  assert.deepEqual([jan.from.toISOString(), jan.to.toISOString(), jan.previousFrom.toISOString()], ["2027-01-01T03:00:00.000Z", "2027-02-01T03:00:00.000Z", "2026-12-01T03:00:00.000Z"]);
});

test("resumen del mes: total, por modelo, por función y costo promedio por conversación", () => {
  const g = (model: string, task: string, calls: number, inputTokens: number, outputTokens: number, costMicroUsd: number | null, unpriced = 0): UsageGroup =>
    ({ model, task, calls, errors: 0, inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, costMicroUsd: costMicroUsd ?? 0, unpricedCalls: unpriced });
  const s = summarizeUsage([g("haiku", "classify", 10, 10_000, 1000, 1500), g("sonnet", "draft", 4, 8000, 2000, 36_000), g("haiku", "verify", 4, 4000, 400, 600), g("nuevo", "draft", 1, 100, 10, null, 1)],
    { conversations: 5, costMicroUsd: 30_000 });
  assert.deepEqual([s.total.calls, s.total.inputTokens, s.total.outputTokens, s.total.costMicroUsd, s.total.unpricedCalls], [19, 22_100, 3410, 38_100, 1]);
  assert.deepEqual(s.byModel.map((r) => [r.key, r.calls, r.costMicroUsd]), [["sonnet", 4, 36_000], ["haiku", 14, 2100], ["nuevo", 1, 0]]);
  assert.deepEqual(s.byTask.map((r) => [r.key, r.calls, r.costMicroUsd]), [["draft", 5, 36_000], ["classify", 10, 1500], ["verify", 4, 600]]);
  assert.deepEqual([s.conversations, s.averagePerConversationMicroUsd], [5, 6000]);
  // Sin conversaciones no hay promedio.
  assert.equal(summarizeUsage([], { conversations: 0, costMicroUsd: 0 }).averagePerConversationMicroUsd, null);
});

test("el consumo lo ven Supervisión, Administrador y Dirección; el usuario se lee de la base, y uno inactivo no entra", async () => {
  for (const role of USER_ROLES) assert.equal(canViewAgentUsage({ role }), ["OWNER", "ADMIN", "SUPERVISOR"].includes(role), role);
  assert.equal(canViewAgentUsage(null), false);
  const db = (user: unknown) => ({ user: { findUnique: async () => user } }) as never;
  assert.deepEqual(await usageAccess(db({ id: "u1", active: true, role: "SUPERVISOR" }), "u1"), { status: 200, userId: "u1" });
  assert.deepEqual(await usageAccess(db({ id: "u1", active: false, role: "OWNER" }), "u1"), { status: 401 });
  assert.deepEqual(await usageAccess(db(null), "u1"), { status: 401 });
  assert.deepEqual(await usageAccess(db({ id: "u1", active: true, role: "OWNER" }), null), { status: 401 });
  const other = USER_ROLES.find((role) => !["OWNER", "ADMIN", "SUPERVISOR"].includes(role));
  assert.ok(other);
  assert.deepEqual(await usageAccess(db({ id: "u1", active: true, role: other }), "u1"), { status: 403 });
});

Promise.all(pending).then(() => {
  console.log(`\nagent/usage: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
