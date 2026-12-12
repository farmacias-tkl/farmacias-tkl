/**
 * Evaluación offline: lo que contestan las rutas, y lo que el código de la evaluación no puede
 * hacer. PURO: sin red y sin base. Datos inventados.
 *
 *   npx tsx src/lib/agent/eval/handler.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { API_KEY_ENV, buildAgentClientForTest } from "../model/client";
import { fakeTransport } from "../model/fake-transport";
import { CLIENT_ERRORS, evalMark, evalRunAction, evalStart, type EvalAccess, type EvalHttp } from "./handler";
import type { BatchResult } from "./run";

let passed = 0;
const failures: string[] = [];
let chain: Promise<void> = Promise.resolve();
function test(name: string, fn: () => void | Promise<void>) {
  chain = chain.then(fn).then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  );
}

const FAKE_KEY = "zq9-KLAVEFALSADEPRUEBA-0123456789-abcdefXYZ77";
const OK: EvalAccess = { status: 200, userId: "u1" };
const logged: string[] = [];
const common = (body: unknown, access: EvalAccess = OK, writesAllowed = true) => ({ access, writesAllowed, body, log: (name: string) => { logged.push(name); } });
const goodClient = () => buildAgentClientForTest({ VERCEL_ENV: "production", [API_KEY_ENV]: FAKE_KEY }, fakeTransport(() => ({ output: {} })).fetch);
const PROGRESS = { pending: 16, done: 4, failed: 0, spentMicroUsd: 1200, capMicroUsd: 10_000_000 };
const action = (body: unknown, more: Partial<Parameters<typeof evalRunAction>[0]> = {}, access: EvalAccess = OK, writes = true) => evalRunAction({
  ...common(body, access, writes), client: goodClient, canRecord: async () => true,
  batch: async () => ({ ok: true, status: "READY", progress: PROGRESS }), close: async () => ({ ok: true }), discard: async () => ({ ok: true }), ...more,
});
/** Nada de lo que sale lleva la clave, ni un tramo de 8 caracteres. */
const noKey = (...values: unknown[]) => {
  const text = JSON.stringify(values);
  for (let i = 0; i + 8 <= FAKE_KEY.length; i++) assert.equal(text.includes(FAKE_KEY.slice(i, i + 8)), false, "aparece un tramo de la clave");
};

test("sin sesión, sin permiso o fuera de producción no se hace nada", async () => {
  let called = 0;
  const start = async () => { called++; return { ok: true as const, runId: "r1", number: 1, sampleSize: 20 }; };
  assert.equal((await evalStart({ ...common({ kind: "medicion" }, { status: 401 }), start })).status, 401);
  assert.equal((await evalStart({ ...common({ kind: "medicion" }, { status: 403 }), start })).status, 403);
  assert.deepEqual([(await evalStart({ ...common({ kind: "medicion" }, OK, false), start })).body.code, (await action({ action: "batch" }, {}, OK, false)).body.code], ["not_production", "not_production"]);
  assert.equal((await evalMark({ ...common({ step: "expected", mark: {} }, { status: 403 }), save: async () => { called++; return { ok: true, stopped: false }; } })).status, 403);
  assert.equal(called, 0);
});

test("armar: solo un tipo de los ofrecidos; cada motivo por el que no se arma tiene su texto", async () => {
  const kinds: string[] = [];
  const start = async (kind: string) => { kinds.push(kind); return { ok: true as const, runId: "r1", number: 3, sampleSize: 20 }; };
  assert.deepEqual(await evalStart({ ...common({ kind: "medicion" }), start }), { status: 201, body: { data: { runId: "r1", number: 3, sampleSize: 20 } } });
  for (const bad of [null, {}, { kind: "medicion_amplia" }, { kind: "medicion", size: 500 }]) assert.equal((await evalStart({ ...common(bad), start })).status, 400);
  assert.deepEqual(kinds, ["medicion"]);
  for (const code of ["no_knowledge", "knowledge_invalid", "leak_gate", "run_open", "not_enough_conversations", "filter_failed", "busy"] as const) {
    const r = await evalStart({ ...common({ kind: "ajuste" }), start: async () => ({ ok: false, code }) });
    assert.deepEqual([r.status, r.body.code, typeof r.body.error === "string" && (r.body.error as string).length > 10], [409, code, true]);
  }
});

test("correr una tanda: sin cliente del modelo o sin registro de consumo no se llama; cada resultado tiene su respuesta", async () => {
  let batches = 0;
  const batch = async (): Promise<BatchResult> => { batches++; return { ok: true, status: "REVIEW", progress: PROGRESS }; };
  for (const env of [{ VERCEL_ENV: "preview", [API_KEY_ENV]: FAKE_KEY }, { VERCEL_ENV: "production" }, { VERCEL_ENV: "production", [API_KEY_ENV]: FAKE_KEY, ANTHROPIC_LOG: "debug" }]) {
    const built = buildAgentClientForTest(env, fakeTransport(() => ({ output: {} })).fetch);
    assert.ok(!built.ok);
    const r = await action({ action: "batch" }, { client: () => built, batch });
    assert.deepEqual([r.status, r.body.error], [409, CLIENT_ERRORS[built.code]]);
    noKey(r);
  }
  assert.deepEqual([(await action({ action: "batch" }, { canRecord: async () => false, batch })).status, batches], [503, 0]);
  assert.deepEqual(await action({ action: "batch" }, { batch }), { status: 200, body: { data: { status: "REVIEW", progress: PROGRESS } } });
  const results: Array<[BatchResult, number, string]> = [
    [{ ok: false, code: "busy" }, 409, "busy"], [{ ok: false, code: "no_run" }, 409, "no_run"], [{ ok: false, code: "record_failed" }, 503, "record_failed"], [{ ok: false, code: "stopped", reason: "CAP_REACHED" }, 409, "stopped"],
  ];
  for (const [result, status, code] of results) {
    const r = await action({ action: "batch" }, { batch: async () => result });
    assert.deepEqual([r.status, r.body.code], [status, code]);
  }
  assert.match(String((await action({ action: "batch" }, { batch: async () => ({ ok: false, code: "stopped", reason: "CAP_REACHED" }) })).body.error), /tope de gasto/);
  for (const bad of [null, {}, { action: "run" }, { action: "batch", cases: 500 }, []]) assert.equal((await action(bad, { batch })).status, 400, JSON.stringify(bad));
});

test("cerrar y descartar no construyen el cliente del modelo", async () => {
  const client = () => { throw new Error("no hacía falta"); };
  assert.deepEqual(await action({ action: "close" }, { client }), { status: 200, body: { data: { ok: true } } });
  assert.deepEqual(await action({ action: "discard" }, { client }), { status: 200, body: { data: { ok: true } } });
  const notReady = await action({ action: "close" }, { client, close: async () => ({ ok: false, code: "not_ready" }) });
  assert.deepEqual([notReady.status, notReady.body.code], [409, "not_ready"]);
  assert.equal((await action({ action: "discard" }, { client, discard: async () => ({ ok: false, code: "not_found" }) })).status, 404);
});

test("marcar: el paso sale de una lista y la marca pasa tal cual; cada rechazo tiene su respuesta", async () => {
  const saved: unknown[] = [];
  const save = async (step: string, mark: unknown) => { saved.push([step, mark]); return { ok: true as const, stopped: step === "resolution" }; };
  assert.deepEqual(await evalMark({ ...common({ step: "expected", mark: { topic: "horarios" } }), save }), { status: 200, body: { data: { stopped: false } } });
  assert.deepEqual(await evalMark({ ...common({ step: "resolution", mark: null }), save }), { status: 200, body: { data: { stopped: true } } });
  assert.deepEqual(saved, [["expected", { topic: "horarios" }], ["resolution", null]]);
  for (const bad of [null, {}, { step: "borrar", mark: {} }, { step: "expected", mark: {}, comentario: "texto" }]) assert.equal((await evalMark({ ...common(bad), save })).status, 400);
  for (const [code, status] of [["not_found", 404], ["not_open", 409], ["invalid", 400], ["not_your_turn", 409], ["conflict", 409]] as const) {
    assert.equal((await evalMark({ ...common({ step: "judgement", mark: {} }), save: async () => ({ ok: false, code }) })).status, status);
  }
});

test("un error inesperado contesta una línea fija: ni su mensaje ni la clave salen en la respuesta o en el registro", async () => {
  logged.length = 0;
  const written: string[] = [];
  const real = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  console.log = console.error = console.warn = console.info = console.debug = (...args: unknown[]) => { written.push(args.map(String).join(" ")); };
  const responses: EvalHttp[] = [];
  try {
    const boom = () => { const e = new Error(`falló con la clave ${FAKE_KEY} y el texto «hola, soy una persona inventada»`); e.name = "PrismaClientKnownRequestError"; throw e; };
    responses.push(await action({ action: "batch" }, { batch: async () => boom() }));
    responses.push(await action({ action: "close" }, { close: async () => boom() }));
    responses.push(await evalStart({ ...common({ kind: "medicion" }), start: async () => boom() }));
    responses.push(await evalMark({ ...common({ step: "expected", mark: {} }), save: async () => boom() }));
  } finally { Object.assign(console, real); }
  for (const r of responses) assert.deepEqual(r, { status: 500, body: { error: "Error interno" } });
  assert.deepEqual(logged, Array(4).fill("PrismaClientKnownRequestError"));
  noKey(responses, logged, written);
  assert.equal(JSON.stringify([responses, logged, written]).includes("persona inventada"), false);
});

test("del error solo se anota un tipo de una lista fija; y se escribe solo desde producción", async () => {
  const { errorKind } = await import("./purge");
  const odd = new Error("x"); odd.name = `Clave ${FAKE_KEY}`;
  const named = new Error("x"); named.name = "hola_soy_un_texto";
  assert.deepEqual([errorKind(odd), errorKind(named), errorKind(new TypeError("x")), errorKind("texto"), errorKind(null)], ["error", "error", "TypeError", "error", "error"]);
  logged.length = 0;
  await action({ action: "close" }, { close: async () => { throw odd; } });
  assert.deepEqual(logged, ["error"]);
  // Ni una base local alcanza: tiene que ser producción.
  const http = fs.readFileSync(path.join(__dirname, "http.ts"), "utf8");
  assert.match(http, /writesAllowedIn = \(env: \{ VERCEL_ENV\?: string \}\) => env[.]VERCEL_ENV === "production";/);
  assert.equal(/leakTestWritesAllowed|DATABASE_URL/.test(http), false);
});

test("marcar que quedó un dato en el paso 2 es un paso más de la lista, sin marca", async () => {
  const saved: unknown[] = [];
  const r = await evalMark({ ...common({ step: "leak", mark: null }), save: async (step, mark) => { saved.push([step, mark]); return { ok: true, stopped: true }; } });
  assert.deepEqual([r, saved], [{ status: 200, body: { data: { stopped: true } } }, [["leak", null]]]);
});

test("sin el cambio de base aplicado, las rutas avisan que falta", async () => {
  const missing = () => { throw Object.assign(new Error("la tabla no existe"), { code: "P2021" }); };
  const r = await evalStart({ ...common({ kind: "medicion" }), start: async () => missing() });
  assert.deepEqual([r.status, r.body.code], [409, "gate_missing"]);
});

test("el código de la evaluación no importa el canal ni Emozion, no llama a la red y no nombra la clave", () => {
  const dir = __dirname;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith(".smoke.ts"));
  assert.ok(["assemble.ts", "run.ts", "review-service.ts", "handler.ts", "purge.ts"].every((f) => files.includes(f)));
  for (const file of files) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    for (const spec of imports) assert.ok(!/channel|emozion|chatwoot|node:https?|undici|axios|@anthropic-ai/i.test(spec), `${file} importa ${spec}`);
    assert.ok(!/\bfetch\(|ANTHROPIC_API_KEY|process[.]std(out|err)/.test(source), `${file} llama a la red, nombra la clave o escribe en la salida`);
    // Sobre las conversaciones, los mensajes y los clientes es de solo lectura.
    assert.ok(!/[.](conversation|conversationMessage|customer|conversationAttachment|conversationStateHistory)[.](create|createMany|update|updateMany|upsert|delete|deleteMany)\(/.test(source), `${file} escribe en una conversación`);
    // Lo único que va a la consola es el nombre de un error.
    for (const line of source.split("\n").filter((l) => /console[.]/.test(l))) assert.match(line, /console[.]error\([^,]+, (kind|errorName)\)/, `${file}: ${line.trim()}`);
  }
});

test("lo que usa el formulario de la pantalla no trae nada del servidor", () => {
  const marks = fs.readFileSync(path.join(__dirname, "marks.ts"), "utf8");
  assert.equal(/^import /m.test(marks), false);
  const screens = path.join(__dirname, "../../../app/(call-center)/call-center/agente/evaluacion");
  const clients: string[] = [];
  const walk = (dir: string) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { if (e.isDirectory()) walk(path.join(dir, e.name)); else if (e.name.endsWith(".tsx") && fs.readFileSync(path.join(dir, e.name), "utf8").startsWith('"use client"')) clients.push(path.join(dir, e.name)); } };
  walk(screens);
  assert.ok(clients.length >= 3);
  for (const file of clients) {
    const source = fs.readFileSync(file, "utf8");
    for (const m of source.matchAll(/import\s+(type\s+)?[^;]*?from\s+"(@\/lib\/[^"]+)"/g)) assert.ok(m[1] !== undefined || m[2] === "@/lib/agent/eval/marks", `${path.basename(file)} importa ${m[2]}`);
  }
});

chain.then(() => {
  console.log(`\nagent/eval/handler: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
