/**
 * El barrido periódico: quién puede pedirlo y qué contesta. Sin red y sin base.
 *
 *   npx tsx src/lib/agent/runtime/sweep-handler.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SWEEP_LIMIT, SWEEP_SECRET_ENV, handleAck, handleSweep } from "./sweep-handler";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void>) {
  pending.push(fn().then(() => { passed++; console.log(`  ✓ ${name}`); }, (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }));
}

const SECRET = "s".repeat(40);
const never = async (): Promise<never> => { throw new Error("no debería correr"); };
const result = { mode: "sombra" as const, pending: 3, ran: 2, turns: 2, failed: 1, purged: 4, recovered: 1, behind: 1 };
/** Un aviso con la forma que deja la plataforma (sweep-alert.ts): identificador opaco inventado y número de falla. */
const ALERT = "0123456789abcdef.3";
const none = async () => null;

test("sin el secreto cargado, corto o con espacios: 503 y no corre nada", async () => {
  for (const value of [undefined, "", "corto", `${"s".repeat(40)} con espacio`]) {
    assert.deepEqual(await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: value }, sweep: never, alert: never }), { status: 503, body: { status: "unavailable" } });
  }
});

test("con otro secreto, o sin encabezado: 401 sin cuerpo y no corre nada", async () => {
  for (const authorization of [null, "Bearer otro", `Bearer ${SECRET}x`, SECRET]) {
    assert.deepEqual(await handleSweep({ authorization }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep: never, alert: never }), { status: 401, body: null });
  }
});

test("el secreto de otra tarea no sirve", async () => {
  assert.equal((await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { AGENT_LEAK_TEST_PURGE_SECRET: SECRET }, sweep: never, alert: never })).status, 503);
});

test("autorizado: corre con el límite fijo y contesta solo cantidades", async () => {
  let asked = 0;
  const r = await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep: async (limit) => { asked = limit; return result; }, alert: none });
  assert.equal(asked, SWEEP_LIMIT);
  assert.deepEqual(r, { status: 200, body: { status: "ok", pending: 3, ran: 2, turns: 2, failed: 1, purged: 4, recovered: 1, behind: 1, lostNotesFailed: 0, alert: "" } });
});

test("cada respuesta lleva el aviso pendiente, también ocupado y apagado; el que no tiene la forma no sale", async () => {
  const ask = (sweep: () => Promise<typeof result | "busy">, alert: () => Promise<string | null>) => handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep, alert });
  assert.deepEqual((await ask(async () => "busy", async () => ALERT)).body, { status: "busy", alert: ALERT });
  assert.deepEqual((await ask(async () => "busy", none)).body, { status: "busy", alert: "" });
  assert.equal((await ask(async () => result, async () => ALERT)).body?.alert, ALERT);
  assert.equal((await ask(async () => ({ ...result, mode: "apagado" as never }), async () => ALERT)).body?.alert, ALERT);
  for (const bad of ["0123456789ABCDEF.3", "0123456789abcdef.0", "0123456789abcdef", "x.1", "0123456789abcdef.1\n"]) assert.equal((await ask(async () => result, async () => bad)).body?.alert, "");
  // Si no se puede leer el aviso, la respuesta es un error: la tarea falla igual.
  assert.deepEqual(await ask(async () => result, async () => { throw new Error("se cortó"); }), { status: 500, body: { status: "error" } });
});

test("la confirmación: mismo secreto, cuerpo exacto, y solo confirma; sin secreto o con otro cuerpo no toca nada", async () => {
  const ok = { env: { [SWEEP_SECRET_ENV]: SECRET } };
  let asked: string | null = null;
  const ack = async (token: string) => { asked = token; return "acked" as const; };
  assert.deepEqual(await handleAck({ authorization: `Bearer ${SECRET}`, body: `{"alert":"${ALERT}"}` }, { ...ok, ack }), { status: 200, body: { status: "acked" } });
  assert.equal(asked, ALERT);
  assert.deepEqual(await handleAck({ authorization: `Bearer ${SECRET}`, body: `{"alert":"${ALERT}"}` }, { ...ok, ack: async () => "stale" as const }), { status: 200, body: { status: "stale" } });
  assert.deepEqual(await handleAck({ authorization: "Bearer otro", body: `{"alert":"${ALERT}"}` }, { ...ok, ack: never }), { status: 401, body: null });
  assert.deepEqual(await handleAck({ authorization: `Bearer ${SECRET}`, body: `{"alert":"${ALERT}"}` }, { env: {}, ack: never }), { status: 503, body: { status: "unavailable" } });
  for (const body of ["", "{}", `{"alert":"${ALERT}","x":1}`, `{ "alert":"${ALERT}"}`, `{"alert":"${ALERT.toUpperCase()}"}`, `{"alert":"0123456789abcdef.0"}`, `{"alert":"${ALERT}"}`.padEnd(80, " ")]) {
    assert.deepEqual(await handleAck({ authorization: `Bearer ${SECRET}`, body }, { ...ok, ack: never }), { status: 400, body: { status: "invalid" } }, body);
  }
  assert.deepEqual(await handleAck({ authorization: `Bearer ${SECRET}`, body: `{"alert":"${ALERT}"}` }, { ...ok, ack: async () => { throw new Error("dato +000000"); } }), { status: 500, body: { status: "error" } });
});

const YML = readFileSync(".github/workflows/agent-runtime-sweep.yml", "utf8").replace(/\r\n/g, "\n");
/** El script de shell del paso `name` del workflow, tal cual. */
function stepScript(name: string): string {
  const from = YML.indexOf(`- name: ${name}\n`);
  assert.ok(from >= 0, `falta el paso ${name}`);
  const run = YML.indexOf("        run: |\n", from) + "        run: |\n".length;
  const lines: string[] = [];
  for (const line of YML.slice(run).split("\n")) { if (line !== "" && !line.startsWith("          ")) break; lines.push(line.replace(/^ {10}/, "")); }
  return lines.join("\n");
}
/** Un curl de mentira: deja el cuerpo, contesta el estado, y anota a dónde fue y qué mandó (sin el encabezado). */
const CURL = `curl() { cat > /dev/null; local data=""; local url=""; while [ $# -gt 0 ]; do case "$1" in --output) printf '%s' "$FAKE_BODY" > "$2"; shift;; --data) data="$2"; shift;; https://*) url="$1";; esac; shift; done; printf '%s %s\\n' "$url" "$data" >> "$CURL_LOG"; printf '%s' "\${FAKE_STATUS:-200}"; }\n`;

interface Run { code: number; out: string; outputs: string; sent: string }
function runStep(name: string, env: Record<string, string>): Run {
  const dir = mkdtempSync(path.join(tmpdir(), "wf-"));
  const outputs = path.join(dir, "out"), log = path.join(dir, "curl");
  for (const f of [outputs, log]) spawnSync("bash", ["-c", `: > "${f.replace(/\\/g, "/")}"`]);
  const r = spawnSync("bash", ["-s"], { input: CURL + stepScript(name), encoding: "utf8", env: { ...process.env, SWEEP_SECRET: SECRET, DASHBOARD_URL: "https://plataforma.invalid", GITHUB_OUTPUT: outputs, CURL_LOG: log, ...env } });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}`, outputs: readFileSync(outputs, "utf8"), sent: readFileSync(log, "utf8") };
}
/**
 * La corrida entera, como la hace GitHub: el barrido; si falló y dejó un aviso, la confirmación
 * (`if: failure() && steps.sweep.outputs.alert != ''`). La corrida queda en falla si falló cualquier paso.
 */
function workflow(body: unknown, ack: { status?: string; body?: unknown } = { body: { status: "acked" } }): { failed: boolean; sweep: Run; ack: Run | null } {
  const sweep = runStep("Pedir el barrido", { FAKE_BODY: JSON.stringify(body) });
  const alert = /^alert=(.*)$/m.exec(sweep.outputs)?.[1] ?? "";
  const confirm = sweep.code !== 0 && alert !== "" ? runStep("Confirmar la recepción del aviso", { PENDING_ALERT: alert, FAKE_BODY: JSON.stringify(ack.body), FAKE_STATUS: ack.status ?? "200" }) : null;
  return { failed: sweep.code !== 0 || (confirm !== null && confirm.code !== 0), sweep, ack: confirm };
}
const answer = async (r: typeof result | "busy", alert: string | null = null) => (await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep: async () => r, alert: async () => alert })).body;

test("el workflow: el paso del barrido tiene id y la confirmación corre solo si falló y dejó un aviso", async () => {
  assert.match(YML, /- name: Pedir el barrido\n\s+id: sweep\n/);
  assert.match(YML, /- name: Confirmar la recepción del aviso\n\s+if: \$\{\{ failure\(\) && steps\.sweep\.outputs\.alert != '' \}\}\n/);
  // El aviso le llega a la confirmación por una variable, nunca escrito dentro del script.
  assert.match(YML, /PENDING_ALERT: \$\{\{ steps\.sweep\.outputs\.alert \}\}/);
  assert.equal(stepScript("Confirmar la recepción del aviso").includes("${{"), false);
});

test("la tarea de GitHub entiende cada respuesta del barrido sin aviso, y no da por buena otra cosa", async () => {
  const ok = workflow(await answer(result));
  assert.equal(ok.failed, false, ok.sweep.out); assert.match(ok.sweep.out, /Agente: ok\. Pendientes: 3\..*Avisos recuperados: 1\. Para después: 1\./);
  assert.equal(ok.ack, null);
  assert.equal(workflow(await answer({ ...result, mode: "apagado" as never })).failed, false);
  const busy = workflow(await answer("busy"));
  assert.equal(busy.failed, false, busy.sweep.out); assert.match(busy.sweep.out, /No tocaba barrer/);
  // Lo que no es la respuesta esperada, incluido el formato anterior sin aviso: falla.
  const old = { status: "ok", pending: 3, ran: 2, turns: 2, failed: 1, purged: 4, recovered: 1, behind: 1, lostNotesFailed: 0 };
  for (const other of [{ status: "error" }, { status: "ok" }, { ...old, alert: "", texto: "x" }, old, { status: "busy" }, { status: "busy", alert: "x.1" }]) {
    const r = workflow(other);
    assert.equal(r.failed, true, JSON.stringify(other)); assert.equal(r.ack, null);
  }
});

test("con un aviso pendiente la corrida falla, la confirmación sale con ese aviso y la corrida queda en falla aunque se confirme", async () => {
  for (const r of [result, "busy" as const, { ...result, mode: "apagado" as never }]) {
    const run = workflow(await answer(r, ALERT));
    assert.equal(run.sweep.code, 1, run.sweep.out); assert.match(run.sweep.out, /::error::.*falla/);
    assert.ok(run.ack !== null, "corrió la confirmación");
    assert.equal(run.ack!.code, 0, run.ack!.out); assert.match(run.ack!.out, /Recepción del aviso confirmada/);
    assert.equal(run.failed, true, "la corrida sigue en falla");
    assert.equal(run.ack!.sent.trim(), `https://plataforma.invalid/api/sync/agent-runtime-sweep/ack {"alert":"${ALERT}"}`);
  }
});

test("si la confirmación no se pudo hacer, la tarea lo dice y la corrida sigue en falla; si el aviso ya cambió, no es un error", async () => {
  for (const ack of [{ status: "500", body: { status: "error" } }, { status: "000", body: "" }, { status: "200", body: { status: "otro" } }, { status: "401", body: null }]) {
    const run = workflow(await answer(result, ALERT), ack);
    assert.equal(run.ack?.code, 1, JSON.stringify(ack)); assert.match(run.ack!.out, /::error::No se pudo confirmar/); assert.equal(run.failed, true);
  }
  const stale = workflow(await answer(result, ALERT), { body: { status: "stale" } });
  assert.equal(stale.ack?.code, 0); assert.match(stale.ack!.out, /corrida siguiente/); assert.equal(stale.failed, true);
});

test("una falla de la recuperación sin aviso registrado también hace fallar la corrida, sin confirmación", async () => {
  const run = workflow(await answer({ ...result, recoveryFailed: true } as typeof result));
  assert.equal(run.failed, true); assert.match(run.sweep.out, /::error::.*avisos perdidos/); assert.equal(run.ack, null);
  assert.doesNotMatch(workflow(await answer(result)).sweep.out, /avisos perdidos/);
});

test("el registro público no lleva el secreto ni el aviso", async () => {
  const run = workflow(await answer(result, ALERT));
  for (const out of [run.sweep.out, run.ack!.out]) { assert.equal(out.includes(SECRET), false); assert.equal(out.includes(ALERT), false); assert.equal(out.includes("0123456789abcdef"), false); }
});

test("con el agente apagado contesta off", async () => {
  const r = await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep: async () => ({ ...result, mode: "apagado", pending: 0, ran: 0, turns: 0, failed: 0 }), alert: none });
  assert.equal(r.body?.status, "off");
});

test("si falla, 500 sin el mensaje del error", async () => {
  const r = await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep: async () => { throw new Error("dato +000000 de la base"); }, alert: none });
  assert.deepEqual(r, { status: 500, body: { status: "error" } });
});

test("el nombre de un error lo arma quien lo tira: a la consola va un código de la lista, o desconocido", async () => {
  class ClienteInventado extends Error { constructor() { super("x"); this.name = "ClienteInventado"; } }
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  try {
    await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep: async () => { throw new ClienteInventado(); }, alert: none });
    await handleSweep({ authorization: `Bearer ${SECRET}` }, { env: { [SWEEP_SECRET_ENV]: SECRET }, sweep: async () => { throw new TypeError("x"); }, alert: none });
  } finally { console.error = original; }
  // Las pruebas corren a la vez: puede colarse el aviso de otra.
  assert.equal(logged.some((l) => l.includes("ClienteInventado")), false);
  assert.ok(logged.includes("[sync/agent-runtime-sweep] desconocido")); assert.ok(logged.includes("[sync/agent-runtime-sweep] TypeError"));
});

void Promise.all(pending).then(() => {
  console.log(`\n${passed} ok, ${failures.length} con error`);
  if (failures.length > 0) process.exit(1);
});
