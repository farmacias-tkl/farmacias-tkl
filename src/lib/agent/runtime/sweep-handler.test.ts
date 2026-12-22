/**
 * El barrido periódico: quién puede pedirlo y qué contesta. Sin red y sin base.
 *
 *   npx tsx src/lib/agent/runtime/sweep-handler.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { SWEEP_LIMIT, SWEEP_SECRET_ENV, handleSweep } from "./sweep-handler";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void>) {
  pending.push(fn().then(() => { passed++; console.log(`  ✓ ${name}`); }, (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }));
}

const SECRET = "s".repeat(40);
const never = async (): Promise<never> => { throw new Error("no debería correr"); };
const result = { mode: "sombra" as const, pending: 3, ran: 2, turns: 2, failed: 1, purged: 4, recovered: 1, behind: 1 };

test("sin el secreto cargado, corto o con espacios: 503 y no corre nada", async () => {
  for (const value of [undefined, "", "corto", `${"s".repeat(40)} con espacio`]) {
    assert.deepEqual(await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: value }, sweep: never }), { status: 503, body: { status: "unavailable" } });
  }
});

test("con otro secreto, o sin encabezado: 401 sin cuerpo y no corre nada", async () => {
  for (const authorization of [null, "Bearer otro", `Bearer ${SECRET}x`, SECRET]) {
    assert.deepEqual(await handleSweep({ authorization }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep: never }), { status: 401, body: null });
  }
});

test("el secreto de otra tarea no sirve", async () => {
  assert.equal((await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { AGENT_LEAK_TEST_PURGE_SECRET: SECRET }, sweep: never })).status, 503);
});

test("autorizado: corre con el límite fijo y contesta solo cantidades", async () => {
  let asked = 0;
  const r = await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep: async (limit) => { asked = limit; return result; } });
  assert.equal(asked, SWEEP_LIMIT);
  assert.deepEqual(r, { status: 200, body: { status: "ok", pending: 3, ran: 2, turns: 2, failed: 1, purged: 4, recovered: 1, behind: 1, lostNotesFailed: 0 } });
});

/** Lo que hace la tarea de GitHub con esa respuesta: el propio paso de shell del workflow, con un curl de mentira. */
function workflow(body: unknown): { code: number; out: string } {
  const yml = readFileSync(".github/workflows/agent-runtime-sweep.yml", "utf8").replace(/\r\n/g, "\n");
  const step = yml.slice(yml.indexOf("        run: |\n") + "        run: |\n".length).split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
  const curl = `curl() { cat > /dev/null; while [ $# -gt 0 ]; do if [ "$1" = "--output" ]; then printf '%s' "$FAKE_BODY" > "$2"; fi; shift; done; printf 200; }\n`;
  const r = spawnSync("bash", ["-s"], { input: curl + step, encoding: "utf8", env: { ...process.env, SWEEP_SECRET: SECRET, DASHBOARD_URL: "https://plataforma.invalid", FAKE_BODY: JSON.stringify(body) } });
  return { code: r.status ?? -1, out: r.stdout };
}

test("la tarea de GitHub entiende cada respuesta del barrido, y no da por buena otra cosa", async () => {
  const answer = async (sweep: () => Promise<typeof result | "busy">) => (await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep })).body;
  const ok = workflow(await answer(async () => result));
  assert.equal(ok.code, 0, ok.out); assert.match(ok.out, /Agente: ok\. Pendientes: 3\..*Avisos recuperados: 1\. Para después: 1\./);
  assert.equal(workflow(await answer(async () => ({ ...result, mode: "apagado" as never }))).code, 0);
  const busy = workflow(await answer(async () => "busy"));
  assert.equal(busy.code, 0, busy.out); assert.match(busy.out, /No tocaba barrer/);
  for (const other of [{ status: "error" }, { status: "ok" }, { ...result, status: "ok", texto: "x" }]) assert.equal(workflow(other).code, 1);
});

test("si la recuperación de avisos falló, la tarea de GitHub lo advierte; un lote con más avisos detrás no", async () => {
  const answer = async (r: typeof result) => (await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep: async () => r })).body;
  const failed = workflow(await answer({ ...result, recoveryFailed: true } as typeof result));
  assert.equal(failed.code, 0, failed.out); assert.match(failed.out, /::warning::.*avisos perdidos/);
  const normal = workflow(await answer(result));
  assert.doesNotMatch(normal.out, /avisos perdidos/);
});

test("con el agente apagado contesta off", async () => {
  const r = await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep: async () => ({ ...result, mode: "apagado", pending: 0, ran: 0, turns: 0, failed: 0 }) });
  assert.equal(r.body?.status, "off");
});

test("si falla, 500 sin el mensaje del error", async () => {
  const r = await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep: async () => { throw new Error("dato +000000 de la base"); } });
  assert.deepEqual(r, { status: 500, body: { status: "error" } });
});

test("el nombre de un error lo arma quien lo tira: a la consola va un código de la lista, o desconocido", async () => {
  class ClienteInventado extends Error { constructor() { super("x"); this.name = "ClienteInventado"; } }
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  try {
    await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep: async () => { throw new ClienteInventado(); } });
    await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep: async () => { throw new TypeError("x"); } });
  } finally { console.error = original; }
  // Las pruebas corren a la vez: puede colarse el aviso de otra.
  assert.equal(logged.some((l) => l.includes("ClienteInventado")), false);
  assert.ok(logged.includes("[sync/agent-runtime-sweep] desconocido")); assert.ok(logged.includes("[sync/agent-runtime-sweep] TypeError"));
});

void Promise.all(pending).then(() => {
  console.log(`\n${passed} ok, ${failures.length} con error`);
  if (failures.length > 0) process.exit(1);
});
