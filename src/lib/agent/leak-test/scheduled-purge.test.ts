/**
 * Prueba de fuga: el borrado diario que pide la tarea programada. PURO: la base es un objeto
 * de prueba y el secreto es inventado. El borrado contra una base de verdad está en
 * service.smoke.ts.
 *
 *   npx tsx src/lib/agent/leak-test/scheduled-purge.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { PrismaClient } from "@prisma/client";
import { PURGE_SECRET_ENV, handleScheduledPurge } from "./scheduled-purge";

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const NOW = new Date("2026-12-07T06:20:00.000Z");
const DAY = 86_400_000;
// Inventados. No son secretos de ningún lado.
const SECRET = "secreto-inventado-para-la-prueba-0001";
const OTHER = "otro-secreto-inventado-para-la-prueba-2";
const PRODUCTION = { VERCEL_ENV: "production", DATABASE_URL: "postgres://usuario@base.example.com/tkl", [PURGE_SECRET_ENV]: SECRET };
const PREVIEW = { ...PRODUCTION, VERCEL_ENV: "preview" };
const LOCAL = { DATABASE_URL: "postgres://usuario@localhost:5432/tkl_dev", [PURGE_SECRET_ENV]: SECRET };
const REMOTE_NO_VERCEL = { DATABASE_URL: "postgres://usuario@base.example.com/tkl", [PURGE_SECRET_ENV]: SECRET };
const BEARER = `Bearer ${SECRET}`;

type Run = { id: string; status: string; closedAt: Date | null; textPurgedAt: Date | null };
const runs = (): Run[] => [
  { id: "vencida", status: "CLOSED", closedAt: new Date(NOW.getTime() - 30 * DAY), textPurgedAt: null },
  { id: "le-falta-un-dia", status: "CLOSED", closedAt: new Date(NOW.getTime() - 29 * DAY), textPurgedAt: null },
  { id: "abierta", status: "REVIEW", closedAt: null, textPurgedAt: null },
  { id: "ya-vaciada", status: "CLOSED", closedAt: new Date(NOW.getTime() - 90 * DAY), textPurgedAt: new Date(NOW.getTime() - 60 * DAY) },
  { id: "descartada", status: "DISCARDED", closedAt: new Date(NOW.getTime() - 5 * DAY), textPurgedAt: new Date(NOW.getTime() - 5 * DAY) },
];

/** Una base con esas corridas. Cuenta las veces que se la pide y anota lo que vacía. */
function db(rows: Run[], options: { fail?: unknown } = {}) {
  const state = { asked: 0, emptied: [] as string[] };
  const matches = (r: Run, where: { status?: string; textPurgedAt?: null; closedAt?: { lte: Date } }) =>
    (where.status === undefined || r.status === where.status)
    && (!("textPurgedAt" in where) || r.textPurgedAt === null)
    && (where.closedAt === undefined || (r.closedAt !== null && r.closedAt.getTime() <= where.closedAt.lte.getTime()));
  const prisma = {
    agentLeakTestRun: {
      findMany: async ({ where }: { where: Parameters<typeof matches>[1] }) => {
        if (options.fail) throw options.fail;
        return rows.filter((r) => matches(r, where)).map((r) => ({ id: r.id }));
      },
      count: async ({ where }: { where: Parameters<typeof matches>[1] }) => rows.filter((r) => matches(r, where)).length,
      updateMany: ({ where, data }: { where: { id: string }; data: { textPurgedAt: Date } }) => () => {
        const run = rows.find((r) => r.id === where.id && r.textPurgedAt === null);
        if (run) run.textPurgedAt = data.textPurgedAt;
        return { count: run ? 1 : 0 };
      },
    },
    agentLeakTestConversation: {
      updateMany: ({ where, data }: { where: { runId: string }; data: { messages: unknown } }) => () => {
        assert.deepEqual(data.messages, []);
        state.emptied.push(where.runId);
        return { count: 1 };
      },
    },
    $transaction: async (steps: Array<() => unknown>) => steps.map((step) => step()),
  };
  const getPrisma = async () => { state.asked++; return prisma as unknown as PrismaClient; };
  return { getPrisma, state };
}

/** Corre algo y devuelve lo que escribió en el registro. */
async function logsOf(fn: () => Promise<unknown>): Promise<string[]> {
  const logged: string[] = [];
  const real = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  console.log = console.error = console.warn = console.info = console.debug = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  try { await fn(); } finally { Object.assign(console, real); }
  return logged;
}

const call = (authorization: string | null, env: Record<string, string | undefined>, base: ReturnType<typeof db>) =>
  handleScheduledPurge({ authorization }, { env, getPrisma: base.getPrisma, now: () => NOW });

async function main() {
  await test("el secreto es propio de esta tarea", () => {
    assert.equal(PURGE_SECRET_ENV, "AGENT_LEAK_TEST_PURGE_SECRET");
  });

  await test("sin el secreto cargado, o con uno de menos de 32 caracteres, responde 503 y no toca la base", async () => {
    const short = "corto";
    for (const [env, authorization] of [
      [{ ...PRODUCTION, [PURGE_SECRET_ENV]: undefined }, BEARER],
      [{ ...PRODUCTION, [PURGE_SECRET_ENV]: "" }, "Bearer "],
      [{ ...PRODUCTION, [PURGE_SECRET_ENV]: short }, `Bearer ${short}`],
      [{ ...PRODUCTION, [PURGE_SECRET_ENV]: "x".repeat(31) }, `Bearer ${"x".repeat(31)}`],
    ] as const) {
      const base = db(runs());
      assert.deepEqual(await call(authorization, env, base), { status: 503, body: { status: "unavailable" } });
      assert.equal(base.state.asked, 0);
    }
  });

  await test("sin el encabezado, con otro secreto o con otra forma responde 401 sin cuerpo y no toca la base", async () => {
    for (const authorization of [null, "", "Bearer", `Bearer ${OTHER}`, SECRET, `bearer ${SECRET}`, `Bearer ${SECRET} `, `Bearer  ${SECRET}`, `Basic ${SECRET}`, `Bearer ${SECRET.slice(0, -1)}`, `Bearer ${SECRET}x`]) {
      const base = db(runs());
      assert.deepEqual(await call(authorization, PRODUCTION, base), { status: 401, body: null }, String(authorization));
      assert.equal(base.state.asked, 0);
    }
  });

  await test("el secreto de otra tarea de la plataforma no abre esta", async () => {
    const base = db(runs());
    const env = { ...PRODUCTION, SYNC_WEBHOOK_SECRET: OTHER, ATTACHMENT_COPY_JOB_SECRET: OTHER };
    assert.deepEqual(await call(`Bearer ${OTHER}`, env, base), { status: 401, body: null });
    assert.equal(base.state.asked, 0);
  });

  await test("desde una versión de prueba, que usa la base de producción, responde 409 y no toca la base", async () => {
    for (const env of [PREVIEW, REMOTE_NO_VERCEL, { [PURGE_SECRET_ENV]: SECRET }]) {
      const base = db(runs());
      assert.deepEqual(await call(BEARER, env, base), { status: 409, body: { status: "not_production" } });
      assert.equal(base.state.asked, 0);
    }
  });

  await test("desde producción vacía el texto de las corridas cerradas hace 30 días o más y responde con las cantidades", async () => {
    for (const env of [PRODUCTION, LOCAL]) {
      const rows = runs();
      const base = db(rows);
      assert.deepEqual(await call(BEARER, env, base), { status: 200, body: { status: "ok", purgedRuns: 1, closedRunsWithText: 1, openRuns: 1 } });
      assert.deepEqual(base.state.emptied, ["vencida"]);
      assert.equal(rows[0].textPurgedAt?.getTime(), NOW.getTime());
      assert.equal(rows[1].textPurgedAt, null);
    }
  });

  await test("pedirlo de nuevo no cambia nada", async () => {
    const base = db(runs());
    await call(BEARER, PRODUCTION, base);
    assert.deepEqual(await call(BEARER, PRODUCTION, base), { status: 200, body: { status: "ok", purgedRuns: 0, closedRunsWithText: 1, openRuns: 1 } });
    assert.deepEqual(base.state.emptied, ["vencida"]);
  });

  await test("la respuesta lleva solo el estado y cantidades: ningún identificador, ningún texto", async () => {
    const { body } = await call(BEARER, PRODUCTION, db(runs()));
    assert.deepEqual(Object.keys(body ?? {}).sort(), ["closedRunsWithText", "openRuns", "purgedRuns", "status"]);
    for (const [key, value] of Object.entries(body ?? {})) assert.equal(typeof value, key === "status" ? "string" : "number");
    assert.equal(JSON.stringify(body).includes("vencida"), false);
  });

  await test("si la base falla responde 500 sin detalle, y al registro va solo el tipo de error", async () => {
    // Por ejemplo, la ruta desplegada antes de aplicar la compuerta de base: la tabla no existe.
    const error = new Error("la tabla no existe; fila: Lunoria Brumazul, 30111222");
    error.name = "PrismaClientKnownRequestError";
    let response: unknown;
    const logged = await logsOf(async () => { response = await call(BEARER, PRODUCTION, db(runs(), { fail: error })); });
    assert.deepEqual(response, { status: 500, body: { status: "error" } });
    assert.deepEqual(logged, ["[sync/leak-test-purge] PrismaClientKnownRequestError"]);
    const noError = await logsOf(async () => { response = await call(BEARER, PRODUCTION, db(runs(), { fail: "Lunoria Brumazul" })); });
    assert.deepEqual(response, { status: 500, body: { status: "error" } });
    assert.deepEqual(noError, ["[sync/leak-test-purge] error"]);
  });

  await test("ni el secreto ni el encabezado se escriben en el registro, pase lo que pase", async () => {
    const logged = await logsOf(async () => {
      await call(BEARER, PRODUCTION, db(runs()));
      await call(`Bearer ${OTHER}`, PRODUCTION, db(runs()));
      await call(BEARER, PREVIEW, db(runs()));
      await call(BEARER, { ...PRODUCTION, [PURGE_SECRET_ENV]: "corto" }, db(runs()));
      await call(BEARER, PRODUCTION, db(runs(), { fail: new Error(`falló con ${BEARER}`) }));
    });
    assert.deepEqual(logged, ["[sync/leak-test-purge] Error"]);
  });

  // ── La tarea programada ────────────────────────────────────────────────────────────
  const workflow = readFileSync(resolve(__dirname, "../../../../.github/workflows/leak-test-purge.yml"), "utf8").replace(/\r\n/g, "\n");
  const script = workflow.slice(workflow.indexOf("run: |"));

  await test("la tarea corre una vez por día, a una hora fija", () => {
    const crons = [...workflow.matchAll(/^\s*- cron: "([^"]+)"/gm)].map((m) => m[1]);
    assert.equal(crons.length, 1);
    assert.match(crons[0], /^\d{1,2} \d{1,2} \* \* \*$/);
  });

  await test("la tarea llama a la ruta del borrado con el secreto propio, y el secreto no se escribe en el comando", () => {
    assert.ok(workflow.includes("PURGE_SECRET: ${{ secrets.AGENT_LEAK_TEST_PURGE_SECRET }}"));
    assert.ok(script.includes("/api/sync/leak-test-purge"));
    assert.ok(script.includes("--request POST"));
    // Los secretos entran por variables de entorno, no pegados dentro del texto del comando.
    assert.equal(script.includes("${{"), false);
    // El encabezado le llega a curl por la entrada, no como argumento.
    assert.ok(script.includes("--header @-"));
    assert.equal(/(-H|--header)\s+["']?Authorization/.test(script), false);
    assert.equal(workflow.includes("SYNC_WEBHOOK_SECRET"), false);
  });

  await test("el registro de la tarea es público: de la respuesta imprime solo un estado y cantidades, y no pide permisos", async () => {
    // La tarea imprime la respuesta solo si entera tiene esta forma. Es la misma expresión que usa grep.
    const printed = /grep -E -x '([^']+)' "\$BODY_FILE"/.exec(script);
    assert.ok(printed, "la tarea filtra la respuesta con grep -E -x");
    const shape = new RegExp(`^(?:${printed[1]})$`);
    for (const response of [
      await call(BEARER, PRODUCTION, db(runs())),
      await call(BEARER, PREVIEW, db(runs())),
      await call(BEARER, { ...PRODUCTION, [PURGE_SECRET_ENV]: undefined }, db(runs())),
    ]) assert.match(JSON.stringify(response.body), shape);
    for (const other of [
      "<html><body>Error de la plataforma: Lunoria Brumazul</body></html>", '{"status":"ok","detalle":"Lunoria Brumazul"}', '{"error":"Lunoria Brumazul"}',
      '{"status":"Lunoria Brumazul"}', '{"status":"ok","purgedRuns":"30111222"}', ["{\"status\":\"ok\"}", "{\"status\":\"ok\"}"].join(String.fromCharCode(10)), "",
    ]) assert.equal(shape.test(other), false, other);
    for (const forbidden of ["set -x", "--verbose", " -v ", "--trace", "cat \"$BODY_FILE\"", "echo \"$PURGE_SECRET\"", "echo $PURGE_SECRET", "--include", " -i ", "jq "]) {
      assert.equal(script.includes(forbidden), false, forbidden);
    }
    assert.match(workflow, /^permissions: \{\}$/m);
  });

  await test("si el borrado no se hizo, la tarea termina con error: falta un secreto, el estado no es 200 o la respuesta no dice que se hizo", async () => {
    assert.match(script, /if \[ -z "\$DASHBOARD_URL" \] \|\| \[ -z "\$PURGE_SECRET" \]; then\n(?:.*\n)*?\s+exit 1/);
    // Un 200 solo no alcanza: una dirección mal cargada puede responder 200 con cualquier página.
    assert.match(script, /if \[ "\$HTTP_STATUS" != "200" \] \|\| \[ "\$DONE" != "1" \]; then\n(?:.*\n)*?\s+exit 1/);
    const done = /grep -q -E '([^']+)' "\$BODY_FILE" && DONE=1/.exec(script);
    assert.ok(done, "la tarea mira si la respuesta dice que el borrado se hizo");
    const saysDone = new RegExp(done[1]);
    assert.equal(saysDone.test(JSON.stringify((await call(BEARER, PRODUCTION, db(runs()))).body)), true);
    for (const response of [
      await call(BEARER, PREVIEW, db(runs())),
      await call(BEARER, { ...PRODUCTION, [PURGE_SECRET_ENV]: undefined }, db(runs())),
      { body: { status: "error" } },
    ]) assert.equal(saysDone.test(JSON.stringify(response.body)), false);
  });

  await test("la tarea no manda el secreto por una conexión sin cifrar ni sigue una redirección", () => {
    assert.ok(script.includes("--proto '=https'"));
    assert.equal(/(^|\s)(-L|--location)(\s|$)/.test(script), false);
  });

  console.log(`\nleak-test/scheduled-purge: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
}
void main();
