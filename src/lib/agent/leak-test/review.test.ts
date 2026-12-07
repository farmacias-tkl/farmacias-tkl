/**
 * Prueba de fuga: las reglas de la revisión y la regla de paso. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/leak-test/review.test.ts
 */
import assert from "node:assert/strict";
import {
  LEAK_KINDS, buildFlags, confirmedSubset, leakTestGate, parseConfirmInput, parseReviewInput, parseStoredFlags, parseStoredMessages,
  runVerdict, summarizeRun, type Flag, type ItemState, type RunState,
} from "./review";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const MESSAGES = [
  { author: "menu" as const, text: "¿Cuál es tu número de DNI?", stopped: [] },
  { author: "cliente" as const, text: "[DATO PERSONAL]", stopped: [] },
  { author: "cliente" as const, text: "vitamina D 100000 UI", stopped: ["DIGITS" as const] },
  { author: "operador" as const, text: "Gracias, ya lo anoto", stopped: [] },
];

// ── Lo que manda quien revisa ────────────────────────────────────────────────────────

test("los tipos de dato son una lista cerrada", () => {
  assert.deepEqual([...LEAK_KINDS], ["nombre", "documento", "afiliado", "telefono", "direccion", "correo", "obra_social", "otro"]);
});

test("\"limpia\" no lleva marcas", () => {
  assert.deepEqual(parseReviewInput({ verdict: "CLEAN" }), { ok: true, verdict: "CLEAN" });
  assert.deepEqual(parseReviewInput({ verdict: "CLEAN", flags: [] }), { ok: true, verdict: "CLEAN" });
  assert.deepEqual(parseReviewInput({ verdict: "CLEAN", flags: [{ i: 0, kind: "nombre" }] }), { ok: false });
});

test("\"quedó un dato\" lleva al menos una marca: en qué mensaje y de qué tipo", () => {
  assert.deepEqual(parseReviewInput({ verdict: "LEAK", flags: [{ i: 3, kind: "nombre" }, { i: 1, kind: "telefono" }] }),
    { ok: true, verdict: "LEAK", flags: [{ i: 1, kind: "telefono" }, { i: 3, kind: "nombre" }] });
  assert.deepEqual(parseReviewInput({ verdict: "LEAK", flags: [] }), { ok: false });
  assert.deepEqual(parseReviewInput({ verdict: "LEAK" }), { ok: false });
});

test("no hay texto libre: una marca con otro campo, otro tipo o un índice raro no se acepta", () => {
  for (const flags of [
    [{ i: 0, kind: "nombre", note: "se llama así" }], [{ i: 0, kind: "apellido" }], [{ i: -1, kind: "nombre" }], [{ i: 1.5, kind: "nombre" }],
    [{ i: "0", kind: "nombre" }], [{ i: 0, kind: "nombre" }, { i: 0, kind: "correo" }], "nombre", [null],
    Array.from({ length: 501 }, (_, i) => ({ i, kind: "otro" })),
  ]) assert.deepEqual(parseReviewInput({ verdict: "LEAK", flags }), { ok: false }, JSON.stringify(flags).slice(0, 60));
  for (const body of [null, "CLEAN", [], { verdict: "OTRA" }, { verdict: "LEAK", flags: [{ i: 0, kind: "nombre" }], text: "x" }]) {
    assert.deepEqual(parseReviewInput(body), { ok: false });
  }
});

test("cada marca guarda de quién es el mensaje y si el control lo frena, tomado de lo guardado y no de quien revisa", () => {
  assert.deepEqual(buildFlags([{ i: 2, kind: "otro" }, { i: 3, kind: "nombre" }], MESSAGES), [
    { i: 2, kind: "otro", author: "cliente", stopped: true },
    { i: 3, kind: "nombre", author: "operador", stopped: false },
  ]);
});

test("una marca en un mensaje que no existe no se acepta", () => {
  assert.equal(buildFlags([{ i: 4, kind: "nombre" }], MESSAGES), null);
});

test("la segunda persona confirma todas, algunas o ninguna de las marcas, y ninguna que no estuviera", () => {
  const flags: Flag[] = [{ i: 1, kind: "telefono", author: "cliente", stopped: false }, { i: 3, kind: "nombre", author: "operador", stopped: false }];
  assert.deepEqual(parseConfirmInput({ confirmed: [3, 1] }), { ok: true, confirmed: [1, 3] });
  assert.deepEqual(parseConfirmInput({ confirmed: [] }), { ok: true, confirmed: [] });
  for (const body of [null, {}, { confirmed: "1" }, { confirmed: [1, 1] }, { confirmed: [-1] }, { confirmed: [1], kind: "nombre" }, { confirmed: [1.2] }]) {
    assert.deepEqual(parseConfirmInput(body), { ok: false });
  }
  assert.deepEqual(confirmedSubset(flags, [3]), [flags[1]]);
  assert.deepEqual(confirmedSubset(flags, []), []);
  assert.equal(confirmedSubset(flags, [2]), null);
});

// ── Lo guardado ──────────────────────────────────────────────────────────────────────

test("lo guardado se lee con cuidado: si no tiene la forma esperada, no se muestra nada", () => {
  assert.deepEqual(parseStoredMessages(MESSAGES), MESSAGES);
  assert.deepEqual(parseStoredMessages([]), []);
  for (const bad of [null, "texto", [{ author: "otro", text: "x", stopped: [] }], [{ author: "cliente", text: 1, stopped: [] }], [{ author: "cliente", text: "x", stopped: ["OTRA"] }], [{ author: "cliente", text: "x" }]]) {
    assert.equal(parseStoredMessages(bad), null);
  }
  const flags: Flag[] = [{ i: 0, kind: "nombre", author: "cliente", stopped: false }];
  assert.deepEqual(parseStoredFlags(flags), flags);
  assert.deepEqual(parseStoredFlags(null), []);
  assert.deepEqual(parseStoredFlags([{ i: 0, kind: "apellido", author: "cliente", stopped: false }]), []);
});

// ── El resumen y la regla de paso ────────────────────────────────────────────────────

const item = (extra: Partial<ItemState> = {}): ItemState =>
  ({ review: "CLEAN", confirmation: null, confirmedFlags: [], messageCount: 10, stoppedCount: 0, filterFailed: false, ...extra });
const leak = (flags: Flag[], confirmation: ItemState["confirmation"] = "CONFIRMED"): ItemState =>
  item({ review: "LEAK", confirmation, confirmedFlags: confirmation === "CONFIRMED" ? flags : [] });
const reaching: Flag = { i: 3, kind: "nombre", author: "operador", stopped: false };
const stoppedFlag: Flag = { i: 2, kind: "documento", author: "cliente", stopped: true };
const FP = "a".repeat(64);
const run = (extra: Partial<RunState> = {}): RunState => ({ status: "CLOSED", filterFingerprint: FP, sampleRequested: 3, sampleSize: 3, ...extra });

test("el resumen cuenta cantidades: sin revisar, limpias, a confirmar, confirmadas y descartadas por la segunda persona", () => {
  const s = summarizeRun([item({ review: null }), item(), leak([reaching], null), leak([reaching]), leak([reaching], "REJECTED")]);
  assert.equal(s.conversations, 5);
  assert.equal(s.pending, 1);
  assert.equal(s.clean, 1);
  assert.equal(s.awaitingConfirmation, 1);
  assert.equal(s.confirmed, 1);
  assert.equal(s.rejected, 1);
  assert.equal(s.readyToClose, false);
  assert.equal(summarizeRun([item(), leak([reaching])]).readyToClose, true);
});

test("un dato confirmado cuenta según el mensaje: si el control lo frena no llega al modelo, y se cuenta aparte", () => {
  const s = summarizeRun([leak([reaching, stoppedFlag]), leak([stoppedFlag]), item()]);
  assert.equal(s.leaksReachingModel, 1);
  assert.equal(s.leaksStoppedOnly, 1);
  assert.deepEqual(s.byKind.nombre, { reaching: 1, stopped: 0 });
  assert.deepEqual(s.byKind.documento, { reaching: 0, stopped: 2 });
});

test("el resumen cuenta los mensajes que frena el control y las conversaciones que frena enteras", () => {
  const s = summarizeRun([item({ messageCount: 4, stoppedCount: 4 }), item({ messageCount: 6, stoppedCount: 1 }), item({ messageCount: 0, filterFailed: true })]);
  assert.equal(s.messages, 10);
  assert.equal(s.stoppedMessages, 5);
  assert.equal(s.fullyStopped, 1);
  assert.equal(s.filterFailed, 1);
});

test("regla de paso: una corrida cerrada, completa, con el mismo código y sin ningún dato que llegue al modelo", () => {
  assert.equal(runVerdict(run(), summarizeRun([item(), item(), item()]), FP), "passed");
});

test("regla de paso: un solo dato confirmado en un mensaje que llega al modelo y no pasa", () => {
  assert.equal(runVerdict(run(), summarizeRun([item(), item(), leak([reaching])]), FP), "failed");
});

test("regla de paso: un dato en un mensaje que el control frena no la rompe, y uno que la segunda persona descartó tampoco", () => {
  assert.equal(runVerdict(run(), summarizeRun([item(), leak([stoppedFlag]), leak([reaching], "REJECTED")]), FP), "passed");
});

test("regla de paso: si el filtro o el control cambiaron después de la corrida, la corrida no vale", () => {
  assert.equal(runVerdict(run(), summarizeRun([item(), item(), item()]), "b".repeat(64)), "stale");
});

test("regla de paso: una muestra más chica que la pedida no alcanza", () => {
  assert.equal(runVerdict(run({ sampleRequested: 200, sampleSize: 3 }), summarizeRun([item(), item(), item()]), FP), "incomplete");
});

test("regla de paso: una corrida abierta o descartada no cuenta, sea lo que sea que tenga adentro", () => {
  assert.equal(runVerdict(run({ status: "REVIEW" }), summarizeRun([item(), item(), item()]), FP), "open");
  assert.equal(runVerdict(run({ status: "DISCARDED" }), summarizeRun([item(), item(), item()]), FP), "discarded");
});

test("la compuerta mira la última corrida que no se descartó: una vieja aprobada no tapa una nueva que no pasa", () => {
  assert.deepEqual(leakTestGate([]), { ok: false, reason: "no_run" });
  assert.deepEqual(leakTestGate([{ number: 1, verdict: "passed" }]), { ok: true, runNumber: 1 });
  assert.deepEqual(leakTestGate([{ number: 1, verdict: "passed" }, { number: 2, verdict: "failed" }]), { ok: false, reason: "failed", runNumber: 2 });
  assert.deepEqual(leakTestGate([{ number: 2, verdict: "open" }, { number: 1, verdict: "passed" }]), { ok: false, reason: "open", runNumber: 2 });
  assert.deepEqual(leakTestGate([{ number: 1, verdict: "passed" }, { number: 2, verdict: "discarded" }]), { ok: true, runNumber: 1 });
  assert.deepEqual(leakTestGate([{ number: 1, verdict: "stale" }]), { ok: false, reason: "stale", runNumber: 1 });
  assert.deepEqual(leakTestGate([{ number: 1, verdict: "discarded" }]), { ok: false, reason: "no_run" });
});

console.log(`\nleak-test/review: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
