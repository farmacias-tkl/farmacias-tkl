/**
 * El cliente del modelo: cuándo se construye, y que la clave no aparece en ningún registro ni en
 * ningún resultado. Corre el cliente REAL del SDK con un transporte falso: sin red.
 *
 *   npx tsx src/lib/agent/model/client.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { TOPICS, type ModelMessage } from "../core/model";
import { DEFAULT_PII_FILTER_CONFIG, filterConversation, filterKnowledgeText } from "../core/pii-filter";
import { modelCallRow, type ModelCallRecord } from "../usage/record";
import { MODEL_PRICES } from "../usage/pricing";
import { anthropicModel, DEFAULT_TASKS } from "./anthropic";
import { DEFAULT_TASKS as TASKS_FOR_BOUND, MAX_REQUEST_BYTES } from "./anthropic";
import { ANTHROPIC_API_URL, API_KEY_ENV, MODEL_CALL_TIMEOUT_MS, SDK_LOG_ENV, buildAgentClient as buildRealClient, buildAgentClientForTest, modelCallsAllowed } from "./client";
import { fakeTransport, type FakeReply } from "./fake-transport";

let passed = 0;
const failures: string[] = [];
// En serie: las pruebas capturan la consola.
let chain: Promise<void> = Promise.resolve();
function test(name: string, fn: () => Promise<void> | void) {
  chain = chain.then(fn).then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  );
}

/** Una clave falsa, con un valor que se reconoce si aparece en algún lado. */
const FAKE_KEY = "zq9-KLAVEFALSADEPRUEBA-0123456789-abcdefXYZ77";
const PROD = { VERCEL_ENV: "production", [API_KEY_ENV]: FAKE_KEY };

const messages = (text: string): ModelMessage[] =>
  filterConversation([{ id: "m1", author: "customer", isInternalNote: false, at: new Date("2026-12-15T15:00:00.000Z"), text, attachment: null }], DEFAULT_PII_FILTER_CONFIG)
    .messages.map((m, i) => ({ n: i + 1, author: "cliente", text: m.text }));
const QUESTION = "¿A qué hora cierran hoy?";

/** Todo lo que se escribe en la consola mientras corre `fn`. */
async function capturing<T>(fn: () => Promise<T>): Promise<{ value: T; written: string }> {
  const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
  const saved = methods.map((m) => console[m]);
  const out: string[] = [];
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  const show = (a: unknown) => (typeof a === "string" ? a : a instanceof Error ? `${a.name} ${a.message} ${a.stack ?? ""} ${JSON.stringify(a, Object.getOwnPropertyNames(a))}` : JSON.stringify(a));
  for (const m of methods) console[m] = (...args: unknown[]) => { out.push(args.map(show).join(" ")); };
  process.stdout.write = ((chunk: unknown) => { out.push(String(chunk)); return true; }) as never;
  process.stderr.write = ((chunk: unknown) => { out.push(String(chunk)); return true; }) as never;
  try { return { value: await fn(), written: out.join("\n") }; }
  finally {
    methods.forEach((m, i) => { console[m] = saved[i]; });
    process.stdout.write = stdout as never;
    process.stderr.write = stderr as never;
  }
}

/** Falla si la clave, entera o un tramo de 8 caracteres, está en el texto. */
function assertNoKey(text: string, where: string) {
  for (let i = 0; i + 8 <= FAKE_KEY.length; i++) {
    const piece = FAKE_KEY.slice(i, i + 8);
    assert.ok(!text.includes(piece), `${where}: aparece un tramo de la clave`);
  }
}

// ── Cuándo se construye ──────────────────────────────────────────────────────────────

/** Un transporte que no sale a la red, para los casos en que no se espera ninguna llamada. */
const NO_NET = (async () => { throw new Error("sin red en las pruebas"); }) as unknown as typeof fetch;
const buildAgentClient = (env: Record<string, string | undefined>, transport: typeof fetch = NO_NET) => buildAgentClientForTest(env, transport);

test("el cliente de verdad lee solo el entorno del proceso; con otro entorno el transporte falso es obligatorio", () => {
  // Las pruebas no corren en producción: acá no hay cliente.
  assert.equal(buildRealClient.length, 0);
  if (process.env.VERCEL_ENV !== "production") assert.deepEqual(buildRealClient(), { ok: false, code: "not_production" });
  assert.throws(() => buildAgentClientForTest(PROD, undefined as never));
});

test("sin trazas: el cliente se construye con OpenTelemetry apagado, diga lo que diga el entorno", () => {
  // Solo las líneas de código: un comentario no cuenta.
  const code = fs.readFileSync(path.join(__dirname, "client.ts"), "utf8").split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");
  assert.ok(/^\s*openTelemetry:\s*false,\s*$/m.test(code));
  assert.ok(!/openTelemetry:\s*(true|\{)/.test(code));
});

test("el pedido sale sin seguir redirecciones", async () => {
  const seen: unknown[] = [];
  const inner = fakeTransport(() => ({ output: { topic: "horarios", intent: "consulta", clear: true, matter: null, contraceptive: false } }));
  const transport = (async (input: unknown, init?: RequestInit) => { seen.push(init?.redirect); return inner.fetch(input as never, init); }) as unknown as typeof fetch;
  const built = buildAgentClient(PROD, transport);
  assert.ok(built.ok);
  await built.client.messages.parse({ model: TASKS_FOR_BOUND.classify.model, max_tokens: 10, messages: [{ role: "user", content: "hola" }] } as never);
  assert.deepEqual(seen, ["error"]);
});

test("el tiempo máximo corta también una respuesta que se traba después de los encabezados", async () => {
  // Llegan los encabezados y el cuerpo no termina nunca, salvo que se corte el pedido.
  const transport = (async (_input: unknown, init?: RequestInit) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("{"));
      init?.signal?.addEventListener("abort", () => controller.error(new Error("cortado")));
    },
  }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  const built = buildAgentClientForTest(PROD, transport, 300);
  assert.ok(built.ok);
  const started = Date.now();
  const call = Promise.resolve(built.client.messages.parse({ model: TASKS_FOR_BOUND.classify.model, max_tokens: 10, messages: [{ role: "user", content: "hola" }] } as never)).then(() => "terminó", () => "cortada");
  const outcome = await Promise.race([call, new Promise<string>((resolve) => setTimeout(() => resolve("sigue esperando"), 5000))]);
  assert.equal(outcome, "cortada");
  assert.ok(Date.now() - started < 4000);
});

test("un pedido más grande que el máximo no sale", async () => {
  const transport = fakeTransport(() => ({ output: {} }));
  const built = buildAgentClient(PROD, transport.fetch);
  assert.ok(built.ok);
  const ask = (chars: number) => built.client.messages.parse({ model: TASKS_FOR_BOUND.classify.model, max_tokens: 10, messages: [{ role: "user", content: "a".repeat(chars) }] } as never);
  await assert.rejects(Promise.resolve(ask(MAX_REQUEST_BYTES + 1)));
  assert.equal(transport.requests.length, 0);
  await ask(1000);
  assert.equal(transport.requests.length, 1);
});

test("solo en producción: en una versión de prueba o en una PC no hay cliente aunque la clave esté", () => {
  assert.equal(modelCallsAllowed(PROD), true);
  for (const env of [{ VERCEL_ENV: "preview" }, { VERCEL_ENV: "development" }, { VERCEL_ENV: "" }, {}]) {
    assert.deepEqual(buildAgentClient({ ...env, [API_KEY_ENV]: FAKE_KEY }), { ok: false, code: "not_production" });
  }
});

test("sin clave, o con la clave vacía, no hay cliente", () => {
  assert.deepEqual(buildAgentClient({ VERCEL_ENV: "production" }), { ok: false, code: "no_key" });
  assert.deepEqual(buildAgentClient({ VERCEL_ENV: "production", [API_KEY_ENV]: "  " }), { ok: false, code: "no_key" });
});

test("con el registro del SDK activado en el entorno, no hay cliente", () => {
  for (const level of ["debug", "info", "off", "cualquiera"]) assert.deepEqual(buildAgentClient({ ...PROD, [SDK_LOG_ENV]: level }), { ok: false, code: "sdk_log_enabled" });
});

test("lo que se devuelve no trae la clave ni el cliente entero", () => {
  const built = buildAgentClient(PROD, fakeTransport(() => ({ output: {} })).fetch);
  assert.ok(built.ok);
  assert.deepEqual(Object.keys(built.client), ["messages"]);
  assert.deepEqual(Object.keys(built.client.messages), ["parse"]);
  assertNoKey(JSON.stringify(built), "el resultado");
});

// ── El pedido que sale ───────────────────────────────────────────────────────────────

test("el pedido va al servicio de Anthropic con la clave solo en su encabezado, y a ningún otro lado aunque el entorno diga otra cosa", async () => {
  const saved = { base: process.env.ANTHROPIC_BASE_URL, token: process.env.ANTHROPIC_AUTH_TOKEN };
  process.env.ANTHROPIC_BASE_URL = "https://otro-servidor.invalid";
  process.env.ANTHROPIC_AUTH_TOKEN = "token-del-entorno";
  try {
    const transport = fakeTransport(() => ({ output: { topic: "horarios", intent: "consulta", clear: true, matter: null, contraceptive: false } }));
    const built = buildAgentClient(PROD, transport.fetch);
    assert.ok(built.ok);
    const model = anthropicModel({ client: built.client, conversationId: null, record: async () => {} });
    const r = await model.classify({ messages: messages(QUESTION), topics: TOPICS });
    assert.ok(r.ok);
    assert.equal(transport.requests.length, 1);
    const request = transport.requests[0];
    assert.ok(request.url.startsWith(`${ANTHROPIC_API_URL}/`), request.url);
    // Esta versión del SDK manda la clave en el encabezado de autorización. El token del entorno no se usa.
    assert.equal(request.headers.authorization, `Bearer ${FAKE_KEY}`);
    assert.ok(!JSON.stringify(request.headers).includes("token-del-entorno"));
    assert.ok(!JSON.stringify(request.body).includes(FAKE_KEY), "la clave no va en el cuerpo del pedido");
    assert.equal(request.task, "classify");
    assert.equal(request.body.model, DEFAULT_TASKS.classify.model);
    // Sin reintentos, y con un tiempo máximo que deja entrar cuatro llamadas en una función de 60 segundos.
    assert.equal(request.headers["x-stainless-retry-count"], "0");
    assert.equal(request.headers["x-stainless-timeout"], String(MODEL_CALL_TIMEOUT_MS / 1000));
    assert.ok(Object.keys(DEFAULT_TASKS).length * MODEL_CALL_TIMEOUT_MS < 60_000);
  } finally {
    if (saved.base === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = saved.base;
    if (saved.token === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN; else process.env.ANTHROPIC_AUTH_TOKEN = saved.token;
  }
});

test("17/12, caso 5: al redactar de nuevo va el intento anterior con la regla en palabras; sin rechazo, el pedido no lo lleva", async () => {
  const transport = fakeTransport(() => ({ output: { sentences: [], unanswered: [1] } }));
  const built = buildAgentClient(PROD, transport.fetch);
  assert.ok(built.ok);
  const model = anthropicModel({ client: built.client, conversationId: null, record: async () => {} });
  const safe = (text: string) => { const r = filterKnowledgeText(text, DEFAULT_PII_FILTER_CONFIG); assert.ok(r.ok); return r.text; };
  const input = { messages: messages("¿Hacen envíos?"), queries: [{ n: 1, kind: "envios" as const }], facts: [], maxChars: 300 };
  const sent = (i: number) => JSON.parse((transport.requests[i].body.messages as Array<{ content: string }>)[0].content) as Record<string, unknown>;
  assert.ok((await model.compose!(input)).ok);
  assert.equal("rechazado" in sent(0), false);
  assert.ok((await model.compose!({ ...input, rejected: { sentences: [safe("Sí, hacemos envíos en {z1}."), safe("El costo depende de la zona.")], failed: safe("El costo depende de la zona."), rule: "NO_BACKING" } })).ok);
  const again = sent(1).rechazado as { oraciones: string[]; oracion: string | null; regla: string };
  assert.deepEqual(again.oraciones, ["Sí, hacemos envíos en {z1}.", "El costo depende de la zona."]);
  assert.equal(again.oracion, "El costo depende de la zona.");
  assert.match(again.regla, /no está en los datos/);
  assert.ok(!again.regla.includes("NO_BACKING"));
  assert.equal(transport.requests.length, 2);
});

test("ningún pedido lleva marca de caché: el agente no usa caché, y la tabla de precios no tiene la escritura de 1 hora", async () => {
  const transport = fakeTransport((q) => ({
    output: q.task === "classify" ? { topic: "horarios", intent: "consulta", clear: true, matter: null, contraceptive: false } : q.task === "draft" ? { text: "Hoy cerramos a la noche.", citations: ["e1"] }
      : q.task === "verify" ? { supported: true } : { items: [] },
  }));
  const built = buildAgentClient(PROD, transport.fetch);
  assert.ok(built.ok);
  const model = anthropicModel({ client: built.client, conversationId: null, record: async () => {} });
  const field = filterKnowledgeText("Lunes a viernes de mañana y de tarde.", DEFAULT_PII_FILTER_CONFIG);
  assert.ok(field.ok);
  const entries = [{ key: "e1", fields: { franjas: field.text } }];
  await model.classify({ messages: messages(QUESTION), topics: TOPICS });
  await model.draft({ messages: messages(QUESTION), topic: "horarios", entries });
  await model.verify({ text: field.text, entries });
  await model.extract({ messages: messages("quiero una crema hidratante") });
  assert.deepEqual(transport.requests.map((q) => q.task), ["classify", "draft", "verify", "extract"]);
  // Si esto falla porque alguien empezó a usar caché: antes hay que cargar en usage/pricing.ts el
  // precio de la escritura de caché que se use (la de 1 hora no está en la tabla) y registrarla.
  for (const q of transport.requests) assert.ok(!JSON.stringify(q.body).includes("cache_control"), `${q.task}: el pedido lleva cache_control`);
  for (const price of Object.values(MODEL_PRICES)) assert.deepEqual(Object.keys(price).filter((k) => /1h|hour|hora/i.test(k)), []);
});

// ── La clave no aparece en ningún lado ───────────────────────────────────────────────

const REPLIES: Array<[string, FakeReply]> = [
  ["una respuesta buena", { output: { topic: "horarios", intent: "consulta", clear: true, matter: null, contraceptive: false } }],
  ["una respuesta que no cumple el formato", { output: "no es JSON" }],
  ["una respuesta cortada", { output: { topic: "horarios" }, stopReason: "max_tokens" }],
  ["una negativa", { output: "", stopReason: "refusal" }],
  ["un 401 cuyo mensaje trae la clave", { status: 401, message: `invalid x-api-key: ${FAKE_KEY}` }],
  ["un 429", { status: 429, message: `rate limited for key ${FAKE_KEY}` }],
  ["un 500", { status: 500, message: `fallo interno ${FAKE_KEY}` }],
  ["un corte de conexión cuyo error trae la clave", { throws: `connect ECONNRESET (x-api-key: ${FAKE_KEY})` }],
];

for (const [name, reply] of REPLIES) {
  test(`la clave no aparece en la consola, en el resultado ni en el registro: ${name}`, async () => {
    const rows: ModelCallRecord[] = [];
    const { value, written } = await capturing(async () => {
      const built = buildAgentClient(PROD, fakeTransport(() => reply).fetch);
      assert.ok(built.ok);
      const model = anthropicModel({ client: built.client, conversationId: null, record: async (call) => { rows.push(call); } });
      return model.classify({ messages: messages(QUESTION), topics: TOPICS });
    });
    assert.equal(rows.length, 1, "la llamada quedó registrada");
    assertNoKey(written, "la consola");
    assertNoKey(JSON.stringify(value), "el resultado");
    assertNoKey(JSON.stringify(rows), "el registro");
    assertNoKey(JSON.stringify(rows.map((r) => modelCallRow(r))), "la fila que se guarda");
  });
}

test("si el registro de la llamada falla con un error que trae la clave, el aviso tampoco la muestra", async () => {
  const { value, written } = await capturing(async () => {
    const built = buildAgentClient(PROD, fakeTransport(() => ({ output: { topic: "horarios", intent: "consulta", clear: true, matter: null, contraceptive: false } })).fetch);
    assert.ok(built.ok);
    const model = anthropicModel({ client: built.client, conversationId: null, record: async () => { throw new Error(`no se pudo guardar ${FAKE_KEY}`); } });
    return model.classify({ messages: messages(QUESTION), topics: TOPICS });
  });
  assert.ok(value.ok);
  assert.match(written, /no se pudo registrar una llamada al modelo/);
  assertNoKey(written, "la consola");
});

// ── Pruebas sobre el código ──────────────────────────────────────────────────────────

const SRC = path.resolve(__dirname, "../../..");
const ROOT = path.resolve(SRC, "..");
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/[.](tsx?|mjs|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}
const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join("/");
const isTest = (f: string) => /[.](test|smoke)[.]tsx?$/.test(f);
const ALL = [...sourceFiles(SRC), ...sourceFiles(path.join(ROOT, "scripts"))];

test("la clave se nombra en un solo archivo de código, y ese es el único que construye el cliente del SDK", () => {
  const code = ALL.filter((f) => !isTest(f));
  assert.deepEqual(code.filter((f) => fs.readFileSync(f, "utf8").includes("ANTHROPIC_API_KEY")).map(rel), ["src/lib/agent/model/client.ts"]);
  assert.deepEqual(code.filter((f) => /new\s+Anthropic\s*\(|from\s+"@anthropic-ai\/sdk"/.test(fs.readFileSync(f, "utf8"))).map(rel), ["src/lib/agent/model/client.ts"]);
  // Ninguna variable pública (las que llegan al navegador) puede llevar la clave.
  assert.deepEqual(ALL.filter((f) => /NEXT_PUBLIC_[A-Z_]*(ANTHROPIC|API_KEY)/.test(fs.readFileSync(f, "utf8"))).map(rel), []);
});

test("ningún archivo de pantalla llega al cliente del modelo por sus imports", () => {
  const resolve = (from: string, spec: string): string | null => {
    const base = spec.startsWith("@/") ? path.join(SRC, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : null;
    if (base === null) return null;
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return null;
  };
  const importsOf = (file: string): string[] => {
    const text = fs.readFileSync(file, "utf8");
    // Los imports de solo tipos no llevan código al navegador.
    const specs = [...text.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?!type\s)[^;]*?from\s+"([^"]+)"|import\(\s*"([^"]+)"\s*\)|(?:^|\n)\s*import\s+"([^"]+)"/g)].map((m) => m[1] ?? m[2] ?? m[3]);
    return specs.map((s) => resolve(file, s)).filter((f): f is string => f !== null);
  };
  const target = path.join(SRC, "lib/agent/model/client.ts");
  const screens = sourceFiles(SRC).filter((f) => !isTest(f) && /^\s*["']use client["']/.test(fs.readFileSync(f, "utf8")));
  assert.ok(screens.length > 10, "se encontraron los archivos de pantalla");
  const reaching: string[] = [];
  for (const screen of screens) {
    const seen = new Set<string>([screen]);
    const queue = [screen];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (file === target) { reaching.push(rel(screen)); break; }
      for (const next of importsOf(file)) if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
  }
  assert.deepEqual(reaching, []);
});

chain.then(() => {
  console.log(`\nclient: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
