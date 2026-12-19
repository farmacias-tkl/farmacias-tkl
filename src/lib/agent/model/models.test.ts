/**
 * Los modelos: el de Anthropic con un cliente falso (sin red), el de reglas y el guionado.
 *
 *   npx tsx src/lib/agent/model/models.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { decide } from "../core/decide";
import { DEFAULT_PRESCRIPTION_DOMAINS } from "../core/gate-patterns";
import { TOPICS, type ModelMessage } from "../core/model";
import { DEFAULT_PII_FILTER_CONFIG, filterConversation, filterKnowledgeText, type SafeText } from "../core/pii-filter";
import type { ConversationSnapshot, SnapshotMessage } from "../core/types";
import { BRANCH_A, sampleContent } from "../knowledge/fixture";
import { knowledgeSource } from "../knowledge/source";
import { anthropicModel, DEFAULT_TASKS, SYSTEM_PROMPTS, TONE_GUIDE, type ParseClient, type ParseParams, type ParseResponse } from "./anthropic";
import { checkDraft } from "../core/post-rules";
import { rulesModel } from "./rules";
import { scriptedModel } from "./scripted";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

// El cliente real del SDK tiene la forma que usa el adaptador. Solo el tipo: no se construye.
const typeCheck = (client: Anthropic): ParseClient => client;
void typeCheck;

const at = (minute: number) => new Date(Date.UTC(2026, 11, 15, 15, minute));
const raw = (text: string, minute = 0): SnapshotMessage => ({ id: `m${minute}`, author: "customer", isInternalNote: false, at: at(minute), text, attachment: null });
const safeMessages = (...texts: string[]): ModelMessage[] =>
  filterConversation(texts.map((t, i) => raw(t, i)), DEFAULT_PII_FILTER_CONFIG).messages.map((m, i) => ({ n: i + 1, author: "cliente", text: m.text }));
const safe = (text: string): SafeText => {
  const r = filterKnowledgeText(text, DEFAULT_PII_FILTER_CONFIG);
  if (!r.ok) throw new Error("texto de prueba rechazado");
  return r.text;
};
const ENTRY = { key: "horarios/suc-a/2", fields: { dia: safe("hoy, martes"), franjas: safe("de 08:00 a 20:00") } };

function fakeClient(respond: (params: ParseParams) => ParseResponse | Promise<ParseResponse>) {
  const requests: ParseParams[] = [];
  const options: unknown[] = [];
  const client: ParseClient = { messages: { parse: async (params, o) => { requests.push(params); options.push(o); return respond(params); } } };
  return { client, requests, options };
}
const response = (parsed_output: unknown, stop_reason: string | null = "end_turn"): ParseResponse => ({ parsed_output, stop_reason, usage: { input_tokens: 120, output_tokens: 30 } });

/** Estas pruebas no miran el registro de consumo (usage/usage.test.ts): se descarta. */
const NO_LOG = { conversationId: null, record: async () => {} };

// ── Anthropic, con cliente falso ─────────────────────────────────────────────────────

test("clasificar: arma el pedido con el texto ya filtrado, la lista de temas y salida estructurada", async () => {
  const { client, requests, options } = fakeClient(() => response({ topic: "horarios", intent: "consulta", clear: true, matter: null, contraceptive: false }));
  let clock = 1000;
  const model = anthropicModel({ ...NO_LOG, client, now: () => (clock += 250) });
  const r = await model.classify({ messages: safeMessages("Hola, mi dni es 30.555.000. ¿A qué hora cierran?"), topics: TOPICS });
  assert.deepEqual(r, { ok: true, value: { topic: "horarios", intent: "consulta", clear: true, matter: null, contraceptive: false }, usage: { task: "classify", model: DEFAULT_TASKS.classify.model, inputTokens: 120, outputTokens: 30, ms: 250 } });
  assert.equal(requests.length, 1);
  // Sin reintentos del SDK: ante una falla el agente deriva.
  assert.deepEqual(options, [{ maxRetries: 0 }]);
  const req = requests[0];
  assert.deepEqual([req.model, req.max_tokens, req.system, req.output_config.effort], [DEFAULT_TASKS.classify.model, DEFAULT_TASKS.classify.maxTokens, SYSTEM_PROMPTS.classify, "low"]);
  assert.equal(req.output_config.format.type, "json_schema");
  assert.deepEqual(req.messages.map((m) => m.role), ["user"]);
  const data = JSON.parse(req.messages[0].content);
  assert.deepEqual(data.temas, [...TOPICS]);
  assert.deepEqual(data.mensajes, [{ n: 1, autor: "cliente", texto: "Hola, mi dni es [DNI]. ¿A qué hora cierran?" }]);
  assert.ok(!JSON.stringify(req).includes("30.555"));
  // Sin temperatura ni herramientas: los modelos de la familia 5.5 no las admiten forzadas.
  assert.ok(!("temperature" in req) && !("tools" in req) && !("tool_choice" in req));
});

test("clasificar con las listas cerradas: manda las opciones, y solo se puede devolver una de ellas (16/12)", async () => {
  const services = [{ id: "aplicacion_de_vacunas", name: safe("Aplicación de vacunas") }, { id: "aplicaciones_en_general", name: safe("Aplicaciones en general, sin decir cuál") }];
  const places = [{ id: "sucursal_tilo", kind: "sucursal" as const, name: safe("Tilo") }, { id: "zona_loma_falsa", kind: "barrio" as const, name: safe("Loma Falsa") }];
  const base = { topic: "servicios", intent: "consulta", clear: true, matter: null, contraceptive: false };
  const ask = async (value: unknown) => {
    const { client, requests } = fakeClient(() => response(value));
    const r = await anthropicModel({ ...NO_LOG, client }).classify({ messages: safeMessages("Hola, ¿hacen aplicaciones?"), topics: TOPICS, services, places });
    return { r, request: requests[0] };
  };
  const { r, request } = await ask({ ...base, services: ["aplicaciones_en_general"], place: "sucursal_tilo" });
  assert.deepEqual(r.ok && r.value, { ...base, services: ["aplicaciones_en_general"], place: "sucursal_tilo" });
  const data = JSON.parse(request.messages[0].content);
  assert.deepEqual(data.servicios, [{ opcion: "aplicacion_de_vacunas", nombre: "Aplicación de vacunas" }, { opcion: "aplicaciones_en_general", nombre: "Aplicaciones en general, sin decir cuál" }]);
  assert.deepEqual(data.lugares, [{ opcion: "sucursal_tilo", tipo: "sucursal", nombre: "Tilo" }, { opcion: "zona_loma_falsa", tipo: "barrio", nombre: "Loma Falsa" }]);
  // "Ninguno" es una opción más: al núcleo le llega como vacío.
  const none = await ask({ ...base, services: ["ninguno"], place: "ninguno" });
  assert.deepEqual(none.r.ok && none.r.value, { ...base, services: [], place: null });
  // Fuera de la lista, o sin el dato, no es una salida válida.
  for (const bad of [{ services: ["tatuajes"], place: "ninguno" }, { services: [], place: "Tilo" }, { services: [] }]) {
    const res = await ask({ ...base, ...bad });
    assert.deepEqual([res.r.ok, !res.r.ok && res.r.failure], [false, "invalid_output"], JSON.stringify(bad));
  }
  // Las instrucciones dicen cuándo va cada una, y no nombran ninguna sucursal ni servicio de la planilla.
  assert.ok(SYSTEM_PROMPTS.classify.includes("services") && SYSTEM_PROMPTS.classify.includes("place") && !SYSTEM_PROMPTS.classify.includes("TKL"));
});

test("redactar y verificar: mandan las entradas con su clave; verificar no manda la conversación", async () => {
  const draft = fakeClient(() => response({ text: "Hoy TKL Inventada A abre de 08:00 a 20:00.", citations: [ENTRY.key] }));
  const d = await anthropicModel({ ...NO_LOG, client: draft.client }).draft({ messages: safeMessages("¿A qué hora cierran?"), topic: "horarios", entries: [ENTRY] });
  assert.equal(d.ok && d.value.text, "Hoy TKL Inventada A abre de 08:00 a 20:00.");
  const draftData = JSON.parse(draft.requests[0].messages[0].content);
  assert.deepEqual(draftData.entradas, [{ clave: ENTRY.key, campos: { dia: "hoy, martes", franjas: "de 08:00 a 20:00" } }]);
  assert.equal(draft.requests[0].model, DEFAULT_TASKS.draft.model);

  const verify = fakeClient(() => response({ supported: true }));
  const v = await anthropicModel({ ...NO_LOG, client: verify.client }).verify({ text: safe("Hoy TKL Inventada A abre de 08:00 a 20:00."), entries: [ENTRY] });
  assert.deepEqual(v.ok && v.value, { supported: true });
  assert.deepEqual(Object.keys(JSON.parse(verify.requests[0].messages[0].content)).sort(), ["entradas", "texto"]);
});

test("extraer el pedido: manda solo los mensajes, y una respuesta fuera del esquema no da un valor", async () => {
  const items = [{ message: 1, span: "dos ibuprofeno", product: "ibuprofeno", presentation: null, concentration: null, quantity: "dos", kind: "item", contraceptive: false }];
  const { client, requests } = fakeClient(() => response({ items }));
  const r = await anthropicModel({ ...NO_LOG, client }).extract({ messages: safeMessages("quiero dos ibuprofeno") });
  assert.deepEqual(r.ok && r.value, { items });
  assert.deepEqual([requests[0].model, requests[0].system], [DEFAULT_TASKS.extract.model, SYSTEM_PROMPTS.extract]);
  assert.deepEqual(JSON.parse(requests[0].messages[0].content), { mensajes: [{ n: 1, autor: "cliente", texto: "quiero dos ibuprofeno" }] });
  for (const bad of [{ items: [{ ...items[0], kind: "otra" }] }, { items: [{ ...items[0], quantity: 2 }] }, { items: "no" }, {}]) {
    const res = await anthropicModel({ ...NO_LOG, client: fakeClient(() => response(bad)).client }).extract({ messages: safeMessages("quiero dos ibuprofeno") });
    assert.deepEqual([res.ok, !res.ok && res.failure], [false, "invalid_output"]);
  }
  // El modelo por reglas no entiende un pedido: no inventa ítems.
  assert.deepEqual((await rulesModel().extract({ messages: safeMessages("quiero dos ibuprofeno") })), { ok: true, value: { items: [] }, usage: { task: "extract", model: "reglas", inputTokens: 0, outputTokens: 0, ms: 0 } });
});

test("una negativa, una respuesta cortada, vacía o que no cumple el esquema no dan un valor", async () => {
  const cases: [ParseResponse, string][] = [
    [response(null, "refusal"), "refusal"],
    [response({ topic: "horarios", intent: "consulta", clear: true, matter: null, contraceptive: false }, "refusal"), "refusal"],
    [response({ topic: "horarios", intent: "consulta", clear: true, matter: null, contraceptive: false }, "max_tokens"), "invalid_output"],
    [response(null), "invalid_output"],
    [response({ topic: "farmacias_de_turno", intent: "consulta", clear: true, matter: null, contraceptive: false }), "invalid_output"],
    [response({ topic: "horarios", intent: "consulta" }), "invalid_output"],
    [response("horarios"), "invalid_output"],
  ];
  for (const [res, failure] of cases) {
    const r = await anthropicModel({ ...NO_LOG, client: fakeClient(() => res).client }).classify({ messages: safeMessages("¿A qué hora cierran?"), topics: TOPICS });
    assert.deepEqual([r.ok, !r.ok && r.failure, r.usage?.inputTokens], [false, failure, 120], JSON.stringify(res));
  }
});

test("si el cliente tira, es un error: no se propaga ni se guarda el mensaje", async () => {
  const { client } = fakeClient(() => { throw new Error("el pedido decía: texto del cliente"); });
  const r = await anthropicModel({ ...NO_LOG, client }).classify({ messages: safeMessages("¿A qué hora cierran?"), topics: TOPICS });
  assert.deepEqual(r, { ok: false, failure: "error", usage: null });
});

test("una respuesta que no informa cuánto consumió queda sin costo estimado, no con costo cero", async () => {
  const value = { topic: "horarios", intent: "consulta", clear: true, matter: null, contraceptive: false };
  const recorded = async (res: ParseResponse) => {
    const calls: Array<{ tokensUnknown?: boolean; inputTokens: number }> = [];
    await anthropicModel({ conversationId: null, record: async (call) => { calls.push(call); }, client: fakeClient(() => res).client }).classify({ messages: safeMessages("¿A qué hora cierran?"), topics: TOPICS });
    assert.equal(calls.length, 1);
    return calls[0];
  };
  // Con el consumo informado, se anota tal cual.
  const known = await recorded(response(value));
  assert.equal(known.tokensUnknown, undefined); assert.equal(known.inputTokens, 120);
  // Sin el bloque de consumo, o con algo que no es un número: la llamada se hizo y se pagó, pero no se sabe cuánto.
  for (const usage of [undefined, null, {}, { input_tokens: "muchos", output_tokens: 30 }, { input_tokens: 120 }, { input_tokens: -1, output_tokens: 30 }]) {
    const call = await recorded({ parsed_output: value, stop_reason: "end_turn", usage } as never);
    assert.equal(call.tokensUnknown, true, JSON.stringify(usage));
  }
});

test("un texto que no salió del filtro no se puede mandar", async () => {
  const { client, requests } = fakeClient(() => response({ supported: true }));
  await assert.rejects(async () => anthropicModel({ ...NO_LOG, client }).verify({ text: { text: "sin filtrar" } as never, entries: [] }), /no salió del filtro/);
  assert.equal(requests.length, 0);
});

test("el control final corre también en el adaptador: un texto con forma de dato no llega al cliente", async () => {
  const { client, requests } = fakeClient(() => response({ supported: true }));
  const r = await anthropicModel({ ...NO_LOG, client }).verify({ text: safe("Código 12345."), entries: [] });
  assert.deepEqual(r, { ok: false, failure: "error", usage: null });
  assert.equal(requests.length, 0);
});

test("el modelo y el esfuerzo de cada tarea se pueden cambiar", async () => {
  const { client, requests } = fakeClient(() => response({ supported: false }));
  await anthropicModel({ ...NO_LOG, client, tasks: { verify: { model: "modelo-de-prueba", effort: "medium", maxTokens: 500 } } }).verify({ text: safe("Hola."), entries: [] });
  assert.deepEqual([requests[0].model, requests[0].output_config.effort, requests[0].max_tokens], ["modelo-de-prueba", "medium", 500]);
});

// ── En la etapa 0 nada construye un cliente de red ───────────────────────────────────

test("el núcleo no construye un cliente del SDK ni con una clave en el entorno: solo lo hace model/client.ts", async () => {
  const before = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "clave-falsa-de-prueba";
  try {
    // Con la clave cargada, el camino completo corre con el modelo por reglas y no sale a la red.
    const realFetch = globalThis.fetch;
    let networkCalls = 0;
    globalThis.fetch = (async () => { networkCalls++; throw new Error("sin red en las pruebas"); }) as typeof fetch;
    try {
      const d = await decide(snapshot("¿A qué hora cierran hoy?"), { model: rulesModel(), knowledge: knowledgeSource(sampleContent(), 1), branchNames: { [BRANCH_A]: "Inventada A" } });
      assert.equal(d.action, "reply");
      assert.equal(networkCalls, 0);
    } finally { globalThis.fetch = realFetch; }
  } finally {
    if (before === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = before;
  }
  // Y en el código: el SDK se importa en el adaptador (solo su ayudante de esquemas) y en el
  // archivo que construye el cliente (model/client.ts, desde el 12/12), que es además el único
  // que nombra la clave. Sus propias pruebas lo comprueban con más detalle (client.test.ts).
  const root = path.resolve(__dirname, "../../..");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) files.push(full);
    }
  };
  walk(root);
  const importing = files.filter((f) => /from\s+["']@anthropic-ai\/sdk/.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(root, f).replace(/\\/g, "/"));
  assert.deepEqual(importing.sort(), ["lib/agent/model/anthropic.ts", "lib/agent/model/client.ts", "lib/agent/model/models.test.ts"]);
  const adapter = fs.readFileSync(path.join(root, "lib/agent/model/anthropic.ts"), "utf8");
  assert.deepEqual([...adapter.matchAll(/from\s+"(@anthropic-ai\/sdk[^"]*)"/g)].map((m) => m[1]), ["@anthropic-ai/sdk/helpers/zod"]);
  for (const f of files) {
    if (/[.]test[.]tsx?$/.test(f) || f.endsWith(path.join("model", "client.ts"))) continue;
    const text = fs.readFileSync(f, "utf8");
    assert.ok(!/new\s+Anthropic\s*\(/.test(text) && !/ANTHROPIC_API_KEY/.test(text), path.relative(root, f));
  }
});

// ── Modelo por reglas ────────────────────────────────────────────────────────────────

function snapshot(text: string): ConversationSnapshot {
  const scope = { provider: "prueba", accountId: "cuenta-1", inboxId: "inbox-1", channel: "whatsapp" };
  const message = raw(text);
  return {
    ref: { ...scope, conversationId: "conv-1" }, status: "open", assignee: { kind: "none" }, labels: [], messages: [message], triggerMessageId: message.id,
    now: at(30), segmentStartAt: at(-600), pending: { unconfirmedAgentSend: false, errorFlagged: false }, masterSwitch: true, branchId: BRANCH_A,
    config: { mode: "reply", enabledTopics: [...TOPICS, "pedidos_y_pagos"], scopes: [scope], prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS },
  };
}

test("reglas: clasifica por palabras, siempre igual", async () => {
  const model = rulesModel();
  const cases: [string, string | null, string][] = [
    ["¿A qué hora cierran hoy?", "horarios", "consulta"], ["¿Tienen alguna promo?", "promociones", "consulta"], ["¿cómo retiro el pedido?", "retiro", "consulta"],
    ["¿aceptan tarjeta?", "medios_de_pago", "consulta"], ["Quiero un ibuprofeno", null, "pedido"], ["Hola", null, "saludo"], ["asdf", null, "otro"],
    // Una marca del filtro ("[DIRECCIÓN]") no es una palabra del cliente: no decide el tema.
    ["Vivo en Calle Falsa 1234, piso 2. ¿A qué hora cierran hoy?", null, "otro"],
    // Pero unos corchetes que escribió el cliente no son una marca.
    ["¿[LINKS de horarios]?", "horarios", "consulta"],
  ];
  for (const [text, topic, intent] of cases) {
    const a = await model.classify({ messages: safeMessages(text), topics: TOPICS });
    const b = await model.classify({ messages: safeMessages(text), topics: TOPICS });
    assert.deepEqual(a, b);
    assert.deepEqual(a.ok && [a.value.topic, a.value.intent, a.value.clear], [topic, intent, topic !== null], text);
  }
});

test("reglas: recorre el camino completo con el conocimiento de prueba", async () => {
  const knowledge = knowledgeSource(sampleContent(), 1);
  const hours = await decide(snapshot("¿A qué hora cierran hoy?"), { model: rulesModel(), knowledge, branchNames: { [BRANCH_A]: "Inventada A" } });
  assert.deepEqual([hours.action, hours.reason, hours.text], ["reply", "ANSWERED_BY_CODE", "Hoy TKL Inventada A abre de 8 a 20."]);
  const pickup = await decide(snapshot("¿cómo retiro el pedido?"), { model: rulesModel(), knowledge });
  assert.deepEqual([pickup.action, pickup.text], ["reply", "Se retira en el mostrador con el número de pedido."]);
  const promo = await decide(snapshot("¿Tienen alguna promo?"), { model: rulesModel(), knowledge });
  assert.deepEqual([promo.action, promo.reason, promo.usedKeys], ["reply", "ANSWERED_BY_CODE", ["promociones/2026-12-a"]]);
  const order = await decide(snapshot("Quiero un ibuprofeno"), { model: rulesModel(), knowledge });
  assert.deepEqual([order.action, order.reason], ["derive", "ORDER_REQUESTED"]);
  // 12/12: los asuntos que resuelve una persona y la insistencia, por palabras.
  const said = async (text: string) => { const d = await decide(snapshot(text), { model: rulesModel(), knowledge }); return [d.action, d.reason, d.matter, d.priority]; };
  assert.deepEqual(await said("Ya pagué"), ["reply", "PAYMENT_REPORTED", "pago_realizado", false]);
  assert.deepEqual(await said("Cancelo el pedido"), ["derive", "CANCELLATION", "cancelacion", false]);
  assert.deepEqual(await said("¿Hacen preparados magistrales?"), ["reply", "COMPOUNDED", "magistral", false]);
  assert.deepEqual(await said("¿Cuál es el tope de mi cobertura?"), ["derive", "INSURER_CAP", "tope_obra_social", false]);
  assert.deepEqual(await said("¿Y mi pedido?"), ["derive", "CUSTOMER_INSISTS", null, true]);
  assert.deepEqual(await said("Quiero hablar con una persona"), ["derive", "NO_CLEAR_TOPIC", null, false]);
  // Lo que se parece y no es: preguntar si se puede transferir, decir que no pagó, preguntar si atienden un día, un cupo que no es de la cobertura.
  for (const text of ["¿Puedo transferir?", "No pagué todavía, ¿aceptan tarjeta?", "¿Me atienden los sábados?", "¿Hay cupos para vacunarse?"]) {
    const [, reason, matter, priority] = await said(text);
    assert.ok(!["PAYMENT_REPORTED", "CUSTOMER_INSISTS", "INSURER_CAP"].includes(reason as string) && matter === null && priority === false, `${text}: ${reason}`);
  }
  // Preguntar cómo se paga no es decir que pagó.
  assert.deepEqual((await said("¿Puedo pagar con tarjeta de débito?")).slice(1, 3), ["ANSWERED", null]);
});

// ── Modelo guionado ──────────────────────────────────────────────────────────────────

test("guionado: una tarea que el guion no espera tira, y queda anotada", async () => {
  const model = scriptedModel({});
  await assert.rejects(async () => model.classify({ messages: [], topics: TOPICS }), /no se esperaba/);
  assert.deepEqual(model.calls.map((call) => call.task), ["classify"]);
});

test("la guía de tono va en las instrucciones de quien redacta, y en ninguna otra", async () => {
  assert.ok(SYSTEM_PROMPTS.draft.includes(TONE_GUIDE));
  for (const task of ["classify", "verify", "extract"] as const) assert.ok(!SYSTEM_PROMPTS[task].includes(TONE_GUIDE), task);
  // Cada punto de la guía está dicho.
  for (const part of [
    "De vos", "rioplatense", "mostrador", "primera persona del plural", "una o dos oraciones", "una sola pregunta", "un emoji", "un signo de exclamación",
    "estimado cliente", "su solicitud", "asistirle", "el sistema", "base de datos", "procesando", "derivando a un agente",
    "más formal, sin dejar el voseo", "Nunca digas que sos una persona", "no lo contestes",
  ]) assert.ok(TONE_GUIDE.includes(part), part);
  // Los ejemplos de la guía pasan el control: no se le pide al modelo una frase que después no sale.
  const examples = [...TONE_GUIDE.matchAll(/\"([^\"]+)\"/g)].map((m) => m[1]).filter((e) => /[.?]$|^Dale/.test(e));
  assert.ok(examples.length >= 2, String(examples.length));
  for (const example of examples) assert.equal(checkDraft({ text: example, citations: ["e1"] }, ["e1"]), null, example);
  // Y llega al servicio tal cual.
  const { client, requests } = fakeClient(() => response({ text: "Hoy TKL Inventada A abre de 08:00 a 20:00.", citations: [ENTRY.key] }));
  await anthropicModel({ ...NO_LOG, client }).draft({ messages: safeMessages("¿A qué hora cierran?"), topic: "horarios", entries: [ENTRY] });
  assert.ok(requests[0].system.includes(TONE_GUIDE));
});

Promise.all(pending).then(() => {
  console.log(`\nmodels: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
