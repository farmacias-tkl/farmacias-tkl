/**
 * Prueba de fuga: el borrado del texto filtrado. PURO: la base es un objeto de prueba. El
 * borrado contra una base de verdad está en service.smoke.ts.
 *
 *   npx tsx src/lib/agent/leak-test/purge.test.ts
 */
import assert from "node:assert/strict";
import type { PrismaClient } from "@prisma/client";
import { TEXT_RETENTION_DAYS, purgeExpiredLeakTestText, purgeOnVisit, retentionCutoff, textExpiresAt } from "./purge";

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

type Run = { id: string; status: string; closedAt: Date | null; textPurgedAt: Date | null };
/** Una base con esas corridas. Anota cada cosa que se le pide. */
function db(runs: Run[], options: { fail?: Error } = {}) {
  const calls: string[] = [];
  const emptied: string[] = [];
  const prisma = {
    agentLeakTestRun: {
      findMany: async ({ where }: { where: { status: string; closedAt: { lte: Date } } }) => {
        calls.push("findMany");
        if (options.fail) throw options.fail;
        return runs.filter((r) => r.textPurgedAt === null && r.status === where.status && r.closedAt !== null && r.closedAt.getTime() <= where.closedAt.lte.getTime()).map((r) => ({ id: r.id }));
      },
      updateMany: ({ where, data }: { where: { id: string }; data: { textPurgedAt: Date } }) => () => {
        const run = runs.find((r) => r.id === where.id && r.textPurgedAt === null);
        if (run) run.textPurgedAt = data.textPurgedAt;
        return { count: run ? 1 : 0 };
      },
    },
    agentLeakTestConversation: {
      updateMany: ({ where, data }: { where: { runId: string }; data: { messages: unknown } }) => () => {
        assert.deepEqual(data.messages, []);
        emptied.push(where.runId);
        return { count: 1 };
      },
    },
    $transaction: async (steps: Array<() => unknown>) => { calls.push("transaction"); return steps.map((step) => step()); },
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

  console.log(`\nleak-test/purge: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
}
void main();
