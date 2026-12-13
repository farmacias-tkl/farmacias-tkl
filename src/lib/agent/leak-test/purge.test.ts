/**
 * Prueba de fuga: el borrado del texto filtrado. PURO: la base es un objeto de prueba. El
 * borrado contra una base de verdad está en service.smoke.ts.
 *
 *   npx tsx src/lib/agent/leak-test/purge.test.ts
 */
import assert from "node:assert/strict";
import type { PrismaClient } from "@prisma/client";
import { TEXT_RETENTION_DAYS, errorKind, expiredOpenWithText, expiredWithText, purgeExpiredLeakTestText, purgeOnVisit, retentionCutoff, textExpiresAt } from "./purge";

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const NOW = new Date("2026-12-07T15:00:00.000Z");
const DAY = 86_400_000;
const PRODUCTION = { VERCEL_ENV: "production", DATABASE_URL: "postgres://usuario@base.example.com/tkl" };
const PREVIEW = { VERCEL_ENV: "preview", DATABASE_URL: "postgres://usuario@base.example.com/tkl" };
const LOCAL = { DATABASE_URL: "postgres://usuario@localhost:5432/tkl_dev" };
const REMOTE_NO_VERCEL = { DATABASE_URL: "postgres://usuario@base.example.com/tkl" };

type Run = { id: string; status: string; closedAt: Date | null; textPurgedAt: Date | null; startedAt?: Date };
type Where = { id?: string; status?: string; textPurgedAt?: null; closedAt?: { lte: Date }; startedAt?: { lte: Date } };
/**
 * Una base con esas corridas. Anota cada cosa que se le pide. Con `takenByAnother`, otro borrado
 * vacía esa corrida justo después de que este la eligió.
 */
function db(runs: Run[], options: { fail?: Error; takenByAnother?: string } = {}) {
  const calls: string[] = [];
  const emptied: string[] = [];
  // Como la base: cada condición cuenta solo si el pedido la trae.
  const matches = (r: Run, where: Where) => (where.id === undefined || r.id === where.id)
    && (!("textPurgedAt" in where) || r.textPurgedAt === null)
    && (where.status === undefined || r.status === where.status)
    && (where.closedAt === undefined || (r.closedAt !== null && r.closedAt.getTime() <= where.closedAt.lte.getTime()))
    && (where.startedAt === undefined || (r.startedAt !== undefined && r.startedAt.getTime() <= where.startedAt.lte.getTime()));
  const prisma = {
    agentLeakTestRun: {
      findMany: async ({ where }: { where: Where }) => {
        calls.push("findMany");
        if (options.fail) throw options.fail;
        const found = runs.filter((r) => matches(r, where)).map((r) => ({ id: r.id }));
        const other = runs.find((r) => r.id === options.takenByAnother);
        if (other) other.textPurgedAt = new Date(0);
        return found;
      },
      updateMany: async ({ where, data }: { where: Where; data: { textPurgedAt: Date } }) => {
        const run = runs.find((r) => matches(r, where));
        if (run) run.textPurgedAt = data.textPurgedAt;
        return { count: run ? 1 : 0 };
      },
    },
    agentLeakTestConversation: {
      updateMany: async ({ where, data }: { where: { runId: string }; data: { messages: unknown } }) => {
        assert.deepEqual(data.messages, []);
        emptied.push(where.runId);
        return { count: 1 };
      },
    },
    // Las dos formas de Prisma: una lista de operaciones o una función que recibe la transacción.
    $transaction: async (work: Array<Promise<unknown>> | ((tx: unknown) => Promise<unknown>)) => {
      calls.push("transaction");
      return Array.isArray(work) ? Promise.all(work) : work(prisma);
    },
  };
  return { prisma: prisma as unknown as PrismaClient, calls, emptied };
}

/** Corre algo y devuelve lo que escribió en el registro. */
async function logsOf(fn: () => Promise<unknown>): Promise<string[]> {
  const logged: string[] = [];
  const real = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  console.log = console.error = console.warn = console.info = console.debug = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  try { await fn(); } finally { Object.assign(console, real); }
  return logged;
}

async function main() {
  await test("el texto vence a los 30 días de cerrada la revisión, ni un momento antes", () => {
    assert.equal(TEXT_RETENTION_DAYS, 30);
    const closedAt = new Date(NOW.getTime() - 30 * DAY);
    assert.equal(textExpiresAt(closedAt).getTime(), NOW.getTime());
    assert.equal(retentionCutoff(NOW).getTime(), closedAt.getTime());
  });

  await test("revisión 13/12: una corrida que sigue abierta vence a los 30 días de capturada, la cierren o no", async () => {
    const runs: Run[] = [
      { id: "abierta-30", status: "REVIEW", closedAt: null, textPurgedAt: null, startedAt: new Date(NOW.getTime() - 30 * DAY) },
      { id: "abierta-29", status: "REVIEW", closedAt: null, textPurgedAt: null, startedAt: new Date(NOW.getTime() - 30 * DAY + 1000) },
      { id: "abierta-vieja-ya-vaciada", status: "REVIEW", closedAt: null, textPurgedAt: new Date(NOW.getTime() - DAY), startedAt: new Date(NOW.getTime() - 60 * DAY) },
      // Una cerrada sigue con su regla: 30 días desde el cierre, aunque se haya capturado antes.
      { id: "cerrada-hace-poco", status: "CLOSED", closedAt: new Date(NOW.getTime() - 2 * DAY), textPurgedAt: null, startedAt: new Date(NOW.getTime() - 40 * DAY) },
    ];
    assert.deepEqual(expiredOpenWithText(NOW), { textPurgedAt: null, status: "REVIEW", startedAt: { lte: retentionCutoff(NOW) } });
    const { prisma, emptied } = db(runs);
    assert.equal(await purgeExpiredLeakTestText(prisma, NOW), 1);
    assert.deepEqual(emptied, ["abierta-30"]);
    assert.equal(runs[0].textPurgedAt?.getTime(), NOW.getTime());
    // Otra pasada no encuentra nada.
    assert.equal(await purgeExpiredLeakTestText(prisma, NOW), 0);
  });

  await test("vacía solo las corridas cerradas hace 30 días o más: ni las abiertas, ni las más nuevas, ni las que ya se vaciaron", async () => {
    const runs: Run[] = [
      { id: "justo-30", status: "CLOSED", closedAt: new Date(NOW.getTime() - 30 * DAY), textPurgedAt: null },
      { id: "falta-un-segundo", status: "CLOSED", closedAt: new Date(NOW.getTime() - 30 * DAY + 1000), textPurgedAt: null },
      { id: "abierta", status: "REVIEW", closedAt: null, textPurgedAt: null },
      { id: "ya-vaciada", status: "CLOSED", closedAt: new Date(NOW.getTime() - 90 * DAY), textPurgedAt: new Date(NOW.getTime() - 60 * DAY) },
      // Una descartada se vacía en el momento de descartarla, no acá.
      { id: "descartada", status: "DISCARDED", closedAt: new Date(NOW.getTime() - 90 * DAY), textPurgedAt: new Date(NOW.getTime() - 90 * DAY) },
    ];
    const { prisma, emptied } = db(runs);
    assert.equal(await purgeExpiredLeakTestText(prisma, NOW), 1);
    assert.deepEqual(emptied, ["justo-30"]);
    assert.equal(runs[0].textPurgedAt?.getTime(), NOW.getTime());
    assert.equal(await purgeExpiredLeakTestText(prisma, NOW), 0);
  });

  await test("si otro borrado ya vació una corrida, este no vuelve a escribir sus conversaciones", async () => {
    // La tarea diaria y alguien entrando a la bandeja pueden elegir la misma corrida a la vez.
    const runs: Run[] = [
      { id: "la-toma-otro", status: "CLOSED", closedAt: new Date(NOW.getTime() - 40 * DAY), textPurgedAt: null },
      { id: "queda-para-este", status: "CLOSED", closedAt: new Date(NOW.getTime() - 35 * DAY), textPurgedAt: null },
    ];
    const { prisma, emptied } = db(runs, { takenByAnother: "la-toma-otro" });
    assert.equal(await purgeExpiredLeakTestText(prisma, NOW), 1);
    assert.deepEqual(emptied, ["queda-para-este"]);
    assert.equal(runs[0].textPurgedAt?.getTime(), 0);
  });

  await test("después del borrado no queda ninguna corrida vencida con texto, y eso se puede contar", async () => {
    const runs: Run[] = [
      { id: "vencida", status: "CLOSED", closedAt: new Date(NOW.getTime() - 30 * DAY), textPurgedAt: null },
      { id: "le-falta", status: "CLOSED", closedAt: new Date(NOW.getTime() - 29 * DAY), textPurgedAt: null },
      { id: "abierta", status: "REVIEW", closedAt: null, textPurgedAt: null },
    ];
    const { prisma } = db(runs);
    const count = async () => (await (prisma.agentLeakTestRun.findMany as unknown as (a: unknown) => Promise<unknown[]>)({ where: expiredWithText(NOW) })).length;
    assert.equal(await count(), 1);
    await purgeExpiredLeakTestText(prisma, NOW);
    assert.equal(await count(), 0);
  });

  await test("al entrar a una pantalla, desde producción o contra una base local, el borrado corre", async () => {
    for (const env of [PRODUCTION, LOCAL]) {
      const runs: Run[] = [{ id: "vencida", status: "CLOSED", closedAt: new Date(NOW.getTime() - 31 * DAY), textPurgedAt: null }];
      const { prisma, emptied } = db(runs);
      await purgeOnVisit(prisma, NOW, env);
      assert.deepEqual(emptied, ["vencida"]);
    }
  });

  await test("desde una versión de prueba, que usa la base de producción, el borrado no toca la base", async () => {
    for (const env of [PREVIEW, REMOTE_NO_VERCEL, {}]) {
      const { prisma, calls } = db([{ id: "vencida", status: "CLOSED", closedAt: new Date(NOW.getTime() - 31 * DAY), textPurgedAt: null }]);
      await purgeOnVisit(prisma, NOW, env);
      assert.deepEqual(calls, []);
    }
  });

  await test("si el borrado falla, la pantalla sigue: no tira, y el aviso lleva el tipo de error y nada más", async () => {
    // Por ejemplo, la bandeja desplegada antes de aplicar la compuerta de base: la tabla no existe.
    const error = new Error("la tabla no existe; fila: Lunoria Brumazul, 30111222");
    error.name = "PrismaClientKnownRequestError";
    const { prisma } = db([], { fail: error });
    const logged = await logsOf(() => purgeOnVisit(prisma, NOW, PRODUCTION));
    assert.deepEqual(logged, ["[call-center/agent/leak-test/purge] PrismaClientKnownRequestError"]);
  });

  await test("si lo que falla no es un error, el aviso tampoco lleva contenido", async () => {
    const prisma = { agentLeakTestRun: { findMany: async () => { throw "Lunoria Brumazul"; } } } as unknown as PrismaClient;
    assert.deepEqual(await logsOf(() => purgeOnVisit(prisma, NOW, PRODUCTION)), ["[call-center/agent/leak-test/purge] error"]);
  });

  await test("el tipo de error va al registro solo si es un nombre simple: si trae un texto, no va", async () => {
    assert.equal(errorKind(Object.assign(new Error("x"), { name: "PrismaClientKnownRequestError" })), "PrismaClientKnownRequestError");
    for (const name of ["Lunoria Brumazul", "30111222", "Error: lunoria@example.com", "", "a".repeat(65), "Tipo\nOtra línea"]) {
      const error = Object.assign(new Error("x"), { name });
      assert.equal(errorKind(error), "error", JSON.stringify(name));
      const { prisma } = db([], { fail: error });
      assert.deepEqual(await logsOf(() => purgeOnVisit(prisma, NOW, PRODUCTION)), ["[call-center/agent/leak-test/purge] error"]);
    }
    for (const notAnError of ["Lunoria", null, undefined, 7, { name: "Lunoria" }]) assert.equal(errorKind(notAnError), "error");
  });

  console.log(`\nleak-test/purge: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
}
void main();
