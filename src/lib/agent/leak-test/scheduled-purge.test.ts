/**
 * Prueba de fuga: el borrado diario que pide la tarea programada. PURO: la base es un objeto
 * de prueba y el secreto es inventado. El borrado contra una base de verdad está en
 * service.smoke.ts.
 *
 *   npx tsx src/lib/agent/leak-test/scheduled-purge.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PrismaClient } from "@prisma/client";
import { PURGE_SECRET_ENV, STALE_OPEN_RUN_DAYS, handleScheduledPurge } from "./scheduled-purge";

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

type Run = { id: string; status: string; closedAt: Date | null; textPurgedAt: Date | null; startedAt?: Date };
const runs = (): Run[] => [
  { id: "vencida", status: "CLOSED", closedAt: new Date(NOW.getTime() - 30 * DAY), textPurgedAt: null },
  { id: "le-falta-un-dia", status: "CLOSED", closedAt: new Date(NOW.getTime() - 29 * DAY), textPurgedAt: null },
  { id: "abierta", status: "REVIEW", closedAt: null, textPurgedAt: null, startedAt: new Date(NOW.getTime() - 2 * DAY) },
  { id: "ya-vaciada", status: "CLOSED", closedAt: new Date(NOW.getTime() - 90 * DAY), textPurgedAt: new Date(NOW.getTime() - 60 * DAY) },
  { id: "descartada", status: "DISCARDED", closedAt: new Date(NOW.getTime() - 5 * DAY), textPurgedAt: new Date(NOW.getTime() - 5 * DAY) },
];

/**
 * Una base con esas corridas. Cuenta las veces que se la pide y anota lo que vacía. Con `stuck`,
 * esa corrida no se deja vaciar (y nadie más la vació).
 */
function db(rows: Run[], options: { fail?: unknown; stuck?: string } = {}) {
  const state = { asked: 0, emptied: [] as string[] };
  const matches = (r: Run, where: { id?: string; status?: string; textPurgedAt?: null; closedAt?: { lte: Date }; startedAt?: { lt?: Date; lte?: Date } }) =>
    (where.id === undefined || r.id === where.id)
    && (where.startedAt?.lt === undefined || (r.startedAt !== undefined && r.startedAt.getTime() < where.startedAt.lt.getTime()))
    && (where.startedAt?.lte === undefined || (r.startedAt !== undefined && r.startedAt.getTime() <= where.startedAt.lte.getTime()))
    && (where.status === undefined || r.status === where.status)
    && (!("textPurgedAt" in where) || r.textPurgedAt === null)
    && (where.closedAt === undefined || (r.closedAt !== null && r.closedAt.getTime() <= where.closedAt.lte.getTime()));
  const prisma = {
    agentLeakTestRun: {
      findMany: async ({ where }: { where: Parameters<typeof matches>[1] }) => {
        if (options.fail) throw options.fail;
        return rows.filter((r) => matches(r, where)).map((r) => ({ id: r.id }));
      },
      count: async ({ where }: { where: Parameters<typeof matches>[1] }) => rows.filter((r) => matches(r, where)).length,
      updateMany: async ({ where, data }: { where: Parameters<typeof matches>[1]; data: { textPurgedAt: Date } }) => {
        const run = rows.find((r) => matches(r, where) && r.id !== options.stuck);
        if (run) run.textPurgedAt = data.textPurgedAt;
        return { count: run ? 1 : 0 };
      },
    },
    agentLeakTestConversation: {
      updateMany: async ({ where, data }: { where: { runId: string }; data: { messages: unknown } }) => {
        assert.deepEqual(data.messages, []);
        state.emptied.push(where.runId);
        return { count: 1 };
      },
    },
    // Las dos formas de Prisma: una lista de operaciones o una función que recibe la transacción.
    $transaction: async (work: Array<Promise<unknown>> | ((tx: unknown) => Promise<unknown>)) => (Array.isArray(work) ? Promise.all(work) : work(prisma)),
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

  await test("un secreto con espacios, saltos de línea o letras raras no sirve: no viaja entero en un encabezado. Responde 503", async () => {
    for (const bad of [`${SECRET}\n${SECRET}`, `${SECRET} con espacios adentro`, `\t${SECRET}`, `${SECRET}\r`, `secreto-inventado-con-eñe-para-la-prueba-01`]) {
      const base = db(runs());
      assert.deepEqual(await call(`Bearer ${bad}`, { ...PRODUCTION, [PURGE_SECRET_ENV]: bad }, base), { status: 503, body: { status: "unavailable" } }, JSON.stringify(bad));
      assert.equal(base.state.asked, 0);
    }
    // Los que salen de un generador (base64, hexadecimal) sí sirven.
    for (const good of ["Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9v+/==", "0123456789abcdef0123456789abcdef", "abc-DEF_ghi.jkl~mno0123456789012345"]) {
      assert.equal((await call(`Bearer ${good}`, { ...PRODUCTION, [PURGE_SECRET_ENV]: good }, db(runs()))).status, 200, good);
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
      assert.deepEqual(await call(BEARER, env, base), { status: 200, body: { status: "ok", purgedRuns: 1, closedRunsWithText: 1, openRuns: 1, staleOpenRuns: 0 } });
      assert.deepEqual(base.state.emptied, ["vencida"]);
      assert.equal(rows[0].textPurgedAt?.getTime(), NOW.getTime());
      assert.equal(rows[1].textPurgedAt, null);
    }
  });

  await test("pedirlo de nuevo no cambia nada", async () => {
    const base = db(runs());
    await call(BEARER, PRODUCTION, base);
    assert.deepEqual(await call(BEARER, PRODUCTION, base), { status: 200, body: { status: "ok", purgedRuns: 0, closedRunsWithText: 1, openRuns: 1, staleOpenRuns: 0 } });
    assert.deepEqual(base.state.emptied, ["vencida"]);
  });

  await test("responde que el borrado se hizo solo si comprobó que no queda ninguna corrida vencida con texto", async () => {
    const rows = runs();
    let response: unknown;
    const logged = await logsOf(async () => { response = await call(BEARER, PRODUCTION, db(rows, { stuck: "vencida" })); });
    assert.deepEqual(response, { status: 500, body: { status: "error" } });
    assert.deepEqual(logged, ["[sync/leak-test-purge] incomplete"]);
    assert.equal(rows[0].textPurgedAt, null);
  });

  await test("cuenta aparte las corridas abiertas hace más de 7 días: siguen guardando sus conversaciones", async () => {
    const stale = async (age: number) => {
      const rows = runs();
      rows.find((r) => r.id === "abierta")!.startedAt = new Date(NOW.getTime() - age);
      return (await call(BEARER, PRODUCTION, db(rows))).body;
    };
    assert.equal(STALE_OPEN_RUN_DAYS, 7);
    assert.deepEqual(await stale(7 * DAY + 1), { status: "ok", purgedRuns: 1, closedRunsWithText: 1, openRuns: 1, staleOpenRuns: 1 });
    // Justo 7 días todavía no es "más de 7 días".
    assert.deepEqual(await stale(7 * DAY), { status: "ok", purgedRuns: 1, closedRunsWithText: 1, openRuns: 1, staleOpenRuns: 0 });
    assert.deepEqual(await stale(6 * DAY), { status: "ok", purgedRuns: 1, closedRunsWithText: 1, openRuns: 1, staleOpenRuns: 0 });
    // Una cerrada o descartada hace mucho no es una corrida abierta.
    const old = runs().map((r) => ({ ...r, startedAt: new Date(NOW.getTime() - 100 * DAY) }));
    old.find((r) => r.id === "abierta")!.startedAt = new Date(NOW.getTime() - DAY);
    assert.equal((await call(BEARER, PRODUCTION, db(old))).body?.staleOpenRuns, 0);
  });

  await test("la respuesta lleva solo el estado y cantidades: ningún identificador, ningún texto", async () => {
    const { body } = await call(BEARER, PRODUCTION, db(runs()));
    assert.deepEqual(Object.keys(body ?? {}).sort(), ["closedRunsWithText", "openRuns", "purgedRuns", "staleOpenRuns", "status"]);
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
    // El tipo de error va solo si es un nombre simple. Si alguien le puso un texto, no va.
    const named = Object.assign(new Error("x"), { name: "Lunoria Brumazul 30111222" });
    assert.deepEqual(await logsOf(async () => { await call(BEARER, PRODUCTION, db(runs(), { fail: named })); }), ["[sync/leak-test-purge] error"]);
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
  // Estas pruebas corren el script de la tarea de verdad, con bash, contra un curl de mentira que
  // devuelve lo que cada caso le dice. No reescriben lo que hace el script: lo ejecutan.
  const workflow = readFileSync(resolve(__dirname, "../../../../.github/workflows/leak-test-purge.yml"), "utf8").replace(/\r\n/g, "\n");
  const step = workflow.slice(workflow.indexOf("      - name: Pedir el borrado"));
  const script = step.slice(step.indexOf("        run: |\n") + "        run: |\n".length).split("\n").map((line) => line.replace(/^ {10}/, "")).join("\n");
  const bash = findBash();
  const URL_OK = "https://plataforma.example.com/";
  const OK_BODY = '{"status":"ok","purgedRuns":1,"closedRunsWithText":2,"openRuns":3,"staleOpenRuns":0}';

  /** Corre el script de la tarea. `curl` es un programa de mentira que responde `status` y `body`. */
  function runTask(input: { status?: string; body?: string; curlExit?: number; url?: string; secret?: string }) {
    const dir = mkdtempSync(join(tmpdir(), "tkl-tarea-"));
    try {
      writeFileSync(join(dir, "task.sh"), script);
      writeFileSync(join(dir, "body.bin"), input.body ?? "");
      // El curl de mentira: guarda lo que le llegó por la entrada y por argumentos, escribe el
      // cuerpo donde le dice --output, imprime el estado y termina como le dijeron.
      writeFileSync(join(dir, "curl"), [
        "#!/usr/bin/env bash",
        'here="$(dirname "$0")"',
        'cat > "$here/stdin.txt"',
        'printf \'%s\\n\' "$@" > "$here/args.txt"',
        'out=""',
        'while [ $# -gt 0 ]; do if [ "$1" = "--output" ]; then out="$2"; fi; shift; done',
        'if [ -n "$out" ]; then cat "$here/body.bin" > "$out"; fi',
        'printf \'%s\' "$STUB_STATUS"',
        'exit "$STUB_EXIT"',
        "",
      ].join("\n"), { mode: 0o755 });
      // Pone el curl de mentira adelante de todo y corre el script en ese mismo bash, con las
      // opciones con las que lo corre GitHub cuando el paso dice "shell: bash".
      writeFileSync(join(dir, "run.sh"), [
        'stub="$(cygpath -u "$STUB_DIR" 2>/dev/null || printf \'%s\' "$STUB_DIR")"',
        'PATH="$stub:$PATH"',
        "export PATH",
        'source "$stub/task.sh"',
        "",
      ].join("\n"));
      const result = spawnSync(bash, ["--noprofile", "--norc", "-eo", "pipefail", join(dir, "run.sh")], {
        encoding: "utf8",
        env: {
          ...process.env, STUB_DIR: dir,
          DASHBOARD_URL: input.url ?? URL_OK, PURGE_SECRET: input.secret ?? SECRET,
          STUB_STATUS: input.status ?? "200", STUB_EXIT: String(input.curlExit ?? 0),
        },
      });
      const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : null);
      return { exit: result.status, printed: `${result.stdout}${result.stderr}`, stdin: read("stdin.txt"), args: read("args.txt") };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  await test("la tarea corre una vez por día, a una hora fija, y no pide permisos sobre el repositorio", () => {
    const crons = [...workflow.matchAll(/^\s*- cron: "([^"]+)"/gm)].map((m) => m[1]);
    assert.equal(crons.length, 1);
    assert.match(crons[0], /^\d{1,2} \d{1,2} \* \* \*$/);
    assert.match(workflow, /^permissions: \{\}$/m);
    assert.ok(step.includes("        shell: bash\n"));
  });

  await test("los secretos entran por variables de entorno, no pegados dentro del texto del comando", () => {
    assert.ok(step.includes("PURGE_SECRET: ${{ secrets.AGENT_LEAK_TEST_PURGE_SECRET }}"));
    assert.equal(script.includes("${{"), false);
    assert.equal(workflow.includes("SYNC_WEBHOOK_SECRET"), false);
    for (const forbidden of ["set -x", "--verbose", "--trace", "--include", "--location", "--show-error"]) assert.equal(script.includes(forbidden), false, forbidden);
  });

  await test("con el borrado hecho, la tarea termina bien e imprime las cantidades con textos fijos", () => {
    const r = runTask({ body: OK_BODY });
    assert.equal(r.exit, 0, r.printed);
    for (const line of ["Estado: 200", "No queda texto vencido.", "Corridas vaciadas en este pedido: 1", "Corridas cerradas que todavía no cumplieron los 30 días: 2", "Corridas en revisión: 3", "Corridas abiertas hace más de 7 días: 0"]) {
      assert.ok(r.printed.includes(line), line);
    }
  });

  await test("lo que la tarea da por bueno es exactamente lo que responde la plataforma cuando el borrado se hizo", async () => {
    // La respuesta sale de la plataforma, no de un texto escrito acá: si cambian sus nombres o su orden, esto falla.
    const done = await call(BEARER, PRODUCTION, db(runs()));
    assert.equal(done.status, 200);
    const r = runTask({ body: JSON.stringify(done.body) });
    assert.equal(r.exit, 0, r.printed);
    assert.ok(r.printed.includes("Corridas vaciadas en este pedido: 1"), r.printed);
    // Y lo que responde cuando no se hizo no pasa, aunque llegue con un 200.
    const others: Array<Awaited<ReturnType<typeof call>>> = [
      await call(BEARER, PREVIEW, db(runs())),
      await call(BEARER, { ...PRODUCTION, [PURGE_SECRET_ENV]: undefined }, db(runs())),
    ];
    await logsOf(async () => { others.push(await call(BEARER, PRODUCTION, db(runs(), { stuck: "vencida" }))); });
    assert.deepEqual(others.map((o) => o.status), [409, 503, 500]);
    for (const other of others) assert.equal(runTask({ body: JSON.stringify(other.body) }).exit, 1, JSON.stringify(other.body));
  });

  await test("con una corrida abierta hace más de 7 días la tarea queda en rojo, aunque el borrado se haya hecho, y dice por qué", async () => {
    const rows = runs();
    rows.find((r) => r.id === "abierta")!.startedAt = new Date(NOW.getTime() - 8 * DAY);
    const r = runTask({ body: JSON.stringify((await call(BEARER, PRODUCTION, db(rows))).body) });
    assert.equal(r.exit, 1, r.printed);
    for (const line of ["No queda texto vencido.", "Corridas en revisión: 1", "Corridas abiertas hace más de 7 días: 1",
      "::error::Hay una corrida de la prueba de fuga abierta hace más de 7 días. Mientras siga abierta guarda sus conversaciones: cerrala o descartala."]) {
      assert.ok(r.printed.includes(line), `${line}: ${r.printed}`);
    }
    // No es que el borrado haya fallado: no lo dice.
    assert.equal(r.printed.includes("No se pudo confirmar el borrado"), false);
    // Sin corridas viejas, termina bien.
    assert.equal(runTask({ body: OK_BODY }).exit, 0);
  });

  await test("el secreto le llega a curl por la entrada y no como argumento, a la ruta del borrado, solo por https y sin seguir redirecciones", () => {
    const r = runTask({ body: OK_BODY });
    assert.equal(r.stdin, `Authorization: Bearer ${SECRET}`);
    const args = (r.args ?? "").split("\n");
    assert.equal((r.args ?? "").includes(SECRET), false);
    assert.equal(r.printed.includes(SECRET), false);
    assert.ok(args.includes("https://plataforma.example.com/api/sync/leak-test-purge"), r.args ?? "");
    assert.equal(args[args.indexOf("--request") + 1], "POST");
    assert.equal(args[args.indexOf("--proto") + 1], "=https");
    assert.equal(args[args.indexOf("--header") + 1], "@-");
    assert.equal(args.some((a) => a === "-L" || a === "--location"), false);
  });

  await test("un 200 con otra cosa no es el borrado hecho, y de lo recibido no se imprime nada", () => {
    const lines = (...parts: string[]) => parts.join("\n");
    for (const body of [
      "<html><body>Error de la plataforma: Lunoria Brumazul 30111222</body></html>",
      // Una línea con la forma de la respuesta, pero con un apellido y un documento.
      '{"status":"ok","Brumazul":30111222}',
      '{"status":"ok","purgedRuns":1,"closedRunsWithText":2,"openRuns":3,"Brumazul":30111222}',
      // Dos líneas: una que parece la respuesta y otra con datos. El cuerpo entero no es la respuesta.
      lines(OK_BODY, '{"status":"ok","Brumazul":30111222}'),
      lines('{"status":"ok","Brumazul":30111222}', OK_BODY),
      lines(OK_BODY, "Lunoria Brumazul 30111222"),
      // Un número que podría ser un documento o un teléfono no es una cantidad de corridas.
      '{"status":"ok","purgedRuns":30111222,"closedRunsWithText":2,"openRuns":3,"staleOpenRuns":0}',
      '{"status":"ok","purgedRuns":"Lunoria Brumazul","closedRunsWithText":2,"openRuns":3,"staleOpenRuns":0}',
      '{"status":"ok","closedRunsWithText":2,"purgedRuns":1,"openRuns":3,"staleOpenRuns":0}',
      '{"status":"not_production"}', '{"status":"error"}', '{"status":"ok"}', "",
      // La respuesta válida, muchos renglones en blanco y después otra cosa: se compara el cuerpo entero, no su principio.
      lines(OK_BODY, ...Array.from({ length: 500 }, () => ""), "Lunoria Brumazul 30111222"),
      `${OK_BODY}${" ".repeat(600)}`,
      // Un número con ceros adelante no es una cantidad.
      OK_BODY.replace('"purgedRuns":1,', '"purgedRuns":01,'), OK_BODY.replace('"staleOpenRuns":0}', '"staleOpenRuns":00}'),
    ]) {
      const r = runTask({ body });
      assert.equal(r.exit, 1, JSON.stringify(body));
      for (const leaked of ["Lunoria", "Brumazul", "30111222", "<html>", "not_production", "purgedRuns"]) assert.equal(r.printed.includes(leaked), false, `${leaked} en ${JSON.stringify(body)}`);
      assert.ok(r.printed.includes("::error::No se pudo confirmar el borrado (estado: 200)."), r.printed);
      assert.equal(r.printed.includes("abierta hace más de 7 días"), false, r.printed);
    }
  });

  await test("con cualquier estado que no sea 200 la tarea termina con error, aunque el cuerpo diga que se hizo, y no imprime el cuerpo", () => {
    for (const [status, hint] of [["401", "El secreto no es el que tiene cargado la plataforma."], ["409", "La dirección no es la de producción."],
      ["503", "La plataforma no tiene el secreto cargado, o el que tiene no sirve."], ["500", "La plataforma no pudo confirmar el borrado."], ["404", ""], ["307", ""]] as const) {
      for (const body of [OK_BODY, "Lunoria Brumazul 30111222", ""]) {
        const r = runTask({ status, body });
        assert.equal(r.exit, 1, status);
        assert.ok(r.printed.includes(`::error::No se pudo confirmar el borrado (estado: ${status}).`), r.printed);
        assert.ok(r.printed.includes(hint), `${status}: ${r.printed}`);
        assert.equal(/Lunoria|Brumazul|30111222|purgedRuns/.test(r.printed), false, r.printed);
      }
    }
  });

  await test("si curl no consigue respuesta, la tarea termina con error y no da por bueno lo que haya quedado", () => {
    // El penúltimo: curl avisa que la respuesta llegó cortada, aunque el estado que anotó sea 200.
    for (const [curlExit, status] of [[7, "000"], [28, "000"], [35, ""], [0, "abc"], [18, "200"], [0, ""]] as const) {
      const r = runTask({ curlExit, status, body: OK_BODY });
      assert.equal(r.exit, 1, `${curlExit} ${status}`);
      assert.ok(r.printed.includes("::error::No se pudo confirmar el borrado (estado: sin respuesta)."), r.printed);
    }
  });

  await test("sin los secretos cargados, con un secreto que no es una sola línea sin espacios, o con una dirección que no es https, no llama a nada", () => {
    for (const input of [
      { secret: "" }, { url: "" },
      { secret: `${SECRET}\n${SECRET}` }, { secret: `${SECRET} con espacio` }, { secret: "corto" }, { secret: `secreto-inventado-con-eñe-para-la-prueba-01` },
      { url: "http://plataforma.example.com" }, { url: "plataforma.example.com" }, { url: "ftp://plataforma.example.com" },
    ]) {
      const r = runTask({ ...input, body: OK_BODY });
      assert.equal(r.exit, 1, JSON.stringify(input));
      assert.equal(r.args, null, `llamó a curl con ${JSON.stringify(input)}`);
      assert.ok(r.printed.includes("::error::"), r.printed);
      if (input.secret) assert.equal(r.printed.includes(input.secret), false);
      // Si falta cargar uno, lo dice con ese nombre: no lo confunde con un secreto mal escrito.
      if (input.secret === "" || input.url === "") assert.ok(r.printed.includes("::error::Falta cargar DASHBOARD_URL o AGENT_LEAK_TEST_PURGE_SECRET"), r.printed);
    }
  });

  console.log(`\nleak-test/scheduled-purge: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
}

/** Un bash para correr el script de la tarea. En Windows, el de Git (el de WSL ve otros archivos). */
function findBash(): string {
  if (process.platform !== "win32") return "bash";
  const candidates = [process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, "Git", "bin", "bash.exe")];
  const exec = spawnSync("git", ["--exec-path"], { encoding: "utf8" });
  if (exec.status === 0) candidates.unshift(resolve(exec.stdout.trim(), "..", "..", "..", "bin", "bash.exe"));
  const found = candidates.find((c): c is string => !!c && existsSync(c));
  if (!found) throw new Error("Hace falta el bash de Git para probar la tarea programada.");
  return found;
}
void main();
