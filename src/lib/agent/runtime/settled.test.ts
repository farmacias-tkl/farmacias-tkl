/**
 * La espera corta a que la base se ponga al día (store.ts, settled). PURO: sin base ni red.
 *   npx tsx src/lib/agent/runtime/settled.test.ts
 */
import assert from "node:assert/strict";
import { BEHIND_TRIES, BEHIND_WAIT_MS, settled } from "./store";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void>) {
  pending.push(fn().then(() => { passed++; }, (e) => { failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }));
}

/** Una lectura que dice "atrasada" las primeras `n` veces, y cuenta esperas y lecturas. */
const reader = (behindTimes: number, then: string | null) => {
  const seen = { reads: 0, waits: [] as number[] };
  const read = async () => (seen.reads++ < behindTimes ? "BEHIND" as const : then);
  const wait = async (ms: number) => { seen.waits.push(ms); };
  return { seen, read, wait };
};

test("si la base está al día no espera nada", async () => {
  const r = reader(0, null);
  assert.equal(await settled(r.read, r.wait), null);
  assert.equal(r.seen.reads, 1); assert.deepEqual(r.seen.waits, []);
});

test("lo que frena de verdad (la pausa) sale enseguida, sin esperar", async () => {
  const r = reader(0, "PAUSED");
  assert.equal(await settled(r.read, r.wait), "PAUSED");
  assert.deepEqual(r.seen.waits, []);
});

test("si está atrasada espera y vuelve a mirar: en cuanto se pone al día, sigue", async () => {
  const r = reader(2, null);
  assert.equal(await settled(r.read, r.wait), null);
  assert.equal(r.seen.reads, 3); assert.deepEqual(r.seen.waits, [BEHIND_WAIT_MS, BEHIND_WAIT_MS]);
});

test("lo que aparece mientras espera también frena", async () => {
  const r = reader(1, "HUMAN_ASSIGNED");
  assert.equal(await settled(r.read, r.wait), "HUMAN_ASSIGNED");
});

test("si no se pone al día, no espera para siempre: dice que sigue atrasada", async () => {
  const r = reader(1000, null);
  assert.equal(await settled(r.read, r.wait), "BEHIND");
  assert.equal(r.seen.waits.length, BEHIND_TRIES); assert.equal(r.seen.reads, BEHIND_TRIES + 1);
  assert.ok(BEHIND_TRIES * BEHIND_WAIT_MS <= 2_000, "la espera entera es corta");
});

void Promise.all(pending).then(() => {
  console.log(`\n${passed} ok, ${failures.length} con error`);
  if (failures.length > 0) process.exit(1);
});
