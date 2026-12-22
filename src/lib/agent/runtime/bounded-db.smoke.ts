/**
 * SMOKE de la base con plazo (bounded-db.ts, arreglo 4.1) contra una base Postgres LOCAL EFÍMERA. NO toca Neon.
 *
 * Prueba lo que el plazo promete con una base de verdad, no con un doble:
 *  - una sentencia que espera un bloqueo se cancela en PostgreSQL al vencer el plazo, y no escribe después
 *    aunque el bloqueo se libere;
 *  - una transacción con dos sentencias, la segunda bloqueada, se deshace entera: la primera tampoco queda;
 *  - la espera de una conexión libre cuenta dentro del plazo;
 *  - con el plazo vencido no se lanza nada.
 * Teardown garantizado (DROP al final).
 *
 *   npx tsx src/lib/agent/runtime/bounded-db.smoke.ts
 *   (lee DATABASE_URL de .env; con SMOKE_ENV_FILE se le indica otro archivo)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import { boundedDb, isOutOfTime, OutOfTime } from "./bounded-db";
import type { RuntimeRoot } from "./store";

const TEST_DB = `tkl_bounded_smoke_${Date.now().toString(36)}_${process.pid}`;
function abort(m: string): never { console.error("ABORT:", m); process.exit(1); }
const envFile = process.env.SMOKE_ENV_FILE ?? ".env";
if (!fs.existsSync(envFile)) abort(`No encontré ${envFile} (se puede indicar con SMOKE_ENV_FILE)`);
const m = fs.readFileSync(envFile, "utf8").match(/^DATABASE_URL\s*=\s*"?([^"\n]+?)"?\s*$/m);
if (!m) abort("No encontré DATABASE_URL en el archivo de entorno");
const baseUrl = new URL(m[1].trim());
if (!["localhost", "127.0.0.1"].includes(baseUrl.hostname)) abort("SAFETY ABORT: la base no es local. NUNCA Neon.");
const adminUrl = new URL(baseUrl.toString()); adminUrl.pathname = "/postgres";
const testUrl = new URL(baseUrl.toString()); testUrl.pathname = `/${TEST_DB}`;

let pass = 0;
const fails: string[] = [];
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fails.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message.slice(0, 600) : String(e)}`); }
}
async function admin(sql: string) {
  const a = new PrismaClient({ datasources: { db: { url: adminUrl.toString() } } });
  try { await a.$executeRawUnsafe(sql); } finally { await a.$disconnect(); }
}
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
/** Toma un bloqueo de fila en otra conexión y lo suelta cuando se le pide. */
async function holdRow(db: PrismaClient, id: string): Promise<{ release: () => Promise<void> }> {
  let release!: () => void;
  const released = new Promise<void>((ok) => { release = ok; });
  let locked!: () => void;
  const isLocked = new Promise<void>((ok) => { locked = ok; });
  const done = db.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT id FROM t WHERE id = $1 FOR UPDATE`, id);
    locked();
    await released;
  }, { maxWait: 5_000, timeout: 30_000 });
  await isLocked;
  return { release: async () => { release(); await done; } };
}
const valueOf = async (db: PrismaClient, id: string) => (await db.$queryRawUnsafe<Array<{ v: number }>>(`SELECT v FROM t WHERE id = $1`, id))[0]?.v;

async function main() {
  await admin(`CREATE DATABASE "${TEST_DB}"`);
  const db = new PrismaClient({ datasources: { db: { url: `${testUrl.toString()}${testUrl.search ? "&" : "?"}connection_limit=4` } } });
  const lone = new PrismaClient({ datasources: { db: { url: `${testUrl.toString()}${testUrl.search ? "&" : "?"}connection_limit=1` } } });
  const root = db as unknown as RuntimeRoot;
  try {
    await db.$executeRawUnsafe(`CREATE TABLE t (id text PRIMARY KEY, v int NOT NULL)`);
    await db.$executeRawUnsafe(`INSERT INTO t VALUES ('a', 0), ('b', 0)`);

    await check("una sentencia que espera un bloqueo se cancela en la base al vencer el plazo, y no escribe aunque el bloqueo se libere después", async () => {
      const lock = await holdRow(db, "a");
      const start = Date.now();
      const err = await boundedDb(root, start + 800).$executeRawUnsafe(`UPDATE t SET v = 1 WHERE id = 'a'`).then(() => null, (e: unknown) => e);
      const took = Date.now() - start;
      assert.ok(err !== null && isOutOfTime(err), `tenía que vencer: ${String(err)}`);
      assert.ok(took < 1_500, `tardó ${took} ms`);
      await lock.release();
      await sleep(300);
      assert.equal(await valueOf(db, "a"), 0, "la sentencia cancelada no escribió después");
      // Y la base no quedó con la sentencia viva: nada espera un bloqueo sobre t.
      const waiting = await db.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      assert.equal(Number(waiting[0].n), 0);
    });

    await check("una transacción con la segunda sentencia bloqueada se deshace entera: la primera tampoco queda", async () => {
      const lock = await holdRow(db, "b");
      const err = await boundedDb(root, Date.now() + 800).$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE t SET v = 5 WHERE id = 'a'`);
        await tx.$executeRawUnsafe(`UPDATE t SET v = 5 WHERE id = 'b'`);
      }).then(() => null, (e: unknown) => e);
      assert.ok(err !== null && isOutOfTime(err), `tenía que vencer: ${String(err)}`);
      await lock.release();
      await sleep(300);
      assert.equal(await valueOf(db, "a"), 0);
      assert.equal(await valueOf(db, "b"), 0);
    });

    await check("el plazo se recalcula en cada sentencia: varias seguidas no pasan del plazo", async () => {
      const start = Date.now();
      const err = await boundedDb(root, start + 900).$transaction(async (tx) => {
        for (let i = 0; i < 10; i++) await tx.$queryRawUnsafe(`SELECT pg_sleep(0.3)::text`);
      }).then(() => null, (e: unknown) => e);
      const took = Date.now() - start;
      assert.ok(err !== null && isOutOfTime(err), `tenía que vencer: ${String(err)}`);
      assert.ok(took < 1_400, `tardó ${took} ms`);
    });

    await check("la espera de una conexión libre cuenta dentro del plazo", async () => {
      let release!: () => void;
      const released = new Promise<void>((ok) => { release = ok; });
      let busy!: () => void;
      const isBusy = new Promise<void>((ok) => { busy = ok; });
      const holder = lone.$transaction(async () => { busy(); await released; }, { maxWait: 5_000, timeout: 30_000 });
      await isBusy;
      const start = Date.now();
      const err = await boundedDb(lone as unknown as RuntimeRoot, start + 700).$queryRawUnsafe(`SELECT 1`).then(() => null, (e: unknown) => e);
      const took = Date.now() - start;
      release(); await holder;
      assert.ok(err !== null && isOutOfTime(err), `tenía que vencer: ${String(err)}`);
      assert.ok(took < 1_300, `tardó ${took} ms`);
    });

    await check("con el plazo vencido no se lanza nada", async () => {
      let launched = 0;
      const spy: RuntimeRoot = {
        $queryRawUnsafe: async () => { launched++; return [] as never; },
        $executeRawUnsafe: async () => { launched++; return 0; },
        $transaction: async () => { launched++; return undefined as never; },
      };
      const err = await boundedDb(spy, Date.now() + 50).$executeRawUnsafe(`UPDATE t SET v = 9`).then(() => null, (e: unknown) => e);
      assert.ok(err instanceof OutOfTime);
      assert.equal(launched, 0);
    });

    await check("con tiempo, la sentencia corre y escribe normalmente", async () => {
      await boundedDb(root, Date.now() + 5_000).$executeRawUnsafe(`UPDATE t SET v = 7 WHERE id = 'a'`);
      assert.equal(await valueOf(db, "a"), 7);
    });
  } finally {
    await db.$disconnect(); await lone.$disconnect();
    await admin(`DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE)`);
  }
  console.log(`\nbounded-db smoke: ${pass} ok, ${fails.length} con error`);
  if (fails.length > 0) process.exit(1);
}
void main().catch((e) => { console.error(e); process.exit(1); });
