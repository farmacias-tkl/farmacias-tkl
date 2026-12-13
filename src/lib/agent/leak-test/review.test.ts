/**
 * Prueba de fuga: las reglas de la revisión y la regla de paso. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/leak-test/review.test.ts
 */
import assert from "node:assert/strict";
import { requiredSample } from "./sample";
import {
  LEAK_KINDS, MAX_FLAGS, buildFlags, confirmedSubset, gateRun, leakTestGate, parseConfirmInput, parseReviewInput, parseStoredFlags, parseStoredMessages,
  readItemState, runVerdict, sameFlags, summarizeRun, type Flag, type GateRun, type ItemState, type RunState, type StoredReview,
} from "./review";
import { MAX_CONVERSATION_MESSAGES } from "./sample";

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
    Array.from({ length: MAX_FLAGS + 1 }, (_, i) => ({ i, kind: "otro" })),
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

test("se puede marcar hasta el último mensaje de la conversación más larga que entra en la muestra", () => {
  assert.equal(MAX_FLAGS, MAX_CONVERSATION_MESSAGES);
  const all = Array.from({ length: MAX_FLAGS }, (_, i) => ({ i, kind: "otro" }));
  assert.equal(parseReviewInput({ verdict: "LEAK", flags: all }).ok, true);
});

test("la segunda persona manda las marcas que vio y con cuáles está de acuerdo: todas, algunas o ninguna", () => {
  const seen = [{ i: 3, kind: "nombre" }, { i: 1, kind: "telefono" }];
  assert.deepEqual(parseConfirmInput({ seen, confirmed: [3] }), { ok: true, seen: [{ i: 1, kind: "telefono" }, { i: 3, kind: "nombre" }], confirmed: [3] });
  assert.deepEqual(parseConfirmInput({ seen, confirmed: [3, 1] }), { ok: true, seen: [{ i: 1, kind: "telefono" }, { i: 3, kind: "nombre" }], confirmed: [1, 3] });
  assert.deepEqual(parseConfirmInput({ seen, confirmed: [] }), { ok: true, seen: [{ i: 1, kind: "telefono" }, { i: 3, kind: "nombre" }], confirmed: [] });
});

test("una confirmación sin las marcas vistas, con una que no vio o con un campo de más no se acepta", () => {
  const seen = [{ i: 1, kind: "telefono" }];
  for (const body of [
    null, {}, { confirmed: [] }, { seen: [], confirmed: [] }, { seen, confirmed: "1" }, { seen, confirmed: [1, 1] }, { seen, confirmed: [-1] },
    { seen, confirmed: [2] }, { seen, confirmed: [1.2] }, { seen, confirmed: [1], kind: "nombre" }, { seen: [{ i: 1, kind: "apodo" }], confirmed: [] },
    { seen: [{ i: 1, kind: "telefono", note: "x" }], confirmed: [] }, { seen: [{ i: 1, kind: "telefono" }, { i: 1, kind: "nombre" }], confirmed: [] },
    { seen: "todas", confirmed: [] },
  ]) assert.deepEqual(parseConfirmInput(body), { ok: false }, JSON.stringify(body));
});

test("lo que vio la segunda persona tiene que ser lo que está guardado: mismas marcas, mismos tipos", () => {
  const flags: Flag[] = [{ i: 1, kind: "telefono", author: "cliente", stopped: false }, { i: 3, kind: "nombre", author: "operador", stopped: false }];
  assert.equal(sameFlags(flags, [{ i: 1, kind: "telefono" }, { i: 3, kind: "nombre" }]), true);
  // Quien revisó deshizo y marcó otra cosa mientras la segunda persona miraba la pantalla anterior.
  assert.equal(sameFlags(flags, [{ i: 1, kind: "telefono" }]), false);
  assert.equal(sameFlags(flags, [{ i: 1, kind: "telefono" }, { i: 2, kind: "nombre" }]), false);
  assert.equal(sameFlags(flags, [{ i: 1, kind: "documento" }, { i: 3, kind: "nombre" }]), false);
  assert.equal(sameFlags(flags, [{ i: 1, kind: "telefono" }, { i: 3, kind: "nombre" }, { i: 4, kind: "otro" }]), false);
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
});

test("las marcas guardadas: sin marcas es una lista vacía; algo que no se entiende no es \"sin marcas\"", () => {
  const flags: Flag[] = [{ i: 0, kind: "nombre", author: "cliente", stopped: false }];
  assert.deepEqual(parseStoredFlags(flags), flags);
  assert.deepEqual(parseStoredFlags(null), []);
  assert.deepEqual(parseStoredFlags(undefined), []);
  assert.deepEqual(parseStoredFlags([]), []);
  for (const bad of ["texto", {}, [{ i: 0, kind: "apellido", author: "cliente", stopped: false }], [flags[0], { i: 1 }], [null]]) {
    assert.equal(parseStoredFlags(bad), null, JSON.stringify(bad));
  }
});

/** Lo guardado de una revisión. Quién revisó y quién confirmó se completan solos según el estado, salvo que se digan. */
const stored = (extra: Partial<StoredReview> = {}): StoredReview => {
  const row = { review: null, flags: null, confirmation: null, confirmedFlags: null, messageCount: 4, stoppedCount: 1, ...extra };
  return {
    reviewedByUserId: row.review === null ? null : "persona-uno", confirmedByUserId: row.confirmation === null ? null : "persona-dos", ...row,
  };
};
const F1: Flag = { i: 1, kind: "telefono", author: "cliente", stopped: false };
const F3: Flag = { i: 3, kind: "nombre", author: "operador", stopped: false };

test("lo guardado de una revisión se lee a un estado: sin revisar, limpia, marcada, confirmada o descartada por la segunda persona", () => {
  const base = { unreadable: false, messageCount: 4, stoppedCount: 1 };
  assert.deepEqual(readItemState(stored()), { review: null, confirmation: null, confirmedFlags: [], ...base });
  assert.deepEqual(readItemState(stored({ review: "CLEAN" })), { review: "CLEAN", confirmation: null, confirmedFlags: [], ...base });
  assert.deepEqual(readItemState(stored({ review: "LEAK", flags: [F1, F3] })), { review: "LEAK", confirmation: null, confirmedFlags: [], ...base });
  assert.deepEqual(readItemState(stored({ review: "LEAK", flags: [F1, F3], confirmation: "CONFIRMED", confirmedFlags: [F3] })),
    { review: "LEAK", confirmation: "CONFIRMED", confirmedFlags: [F3], ...base });
  assert.deepEqual(readItemState(stored({ review: "LEAK", flags: [F1, F3], confirmation: "REJECTED", confirmedFlags: [] })),
    { review: "LEAK", confirmation: "REJECTED", confirmedFlags: [], ...base });
});

test("una revisión guardada que no se entiende queda como ilegible: nunca como limpia ni como descartada", () => {
  const unknownKind = [{ i: 3, kind: "apellido", author: "operador", stopped: false }];
  for (const bad of [
    stored({ review: "OTRA" }),
    stored({ review: "LEAK", flags: null }), stored({ review: "LEAK", flags: [] }), stored({ review: "LEAK", flags: unknownKind }),
    stored({ review: "LEAK", flags: [F3], confirmation: "OTRA" }),
    stored({ review: "LEAK", flags: [F3], confirmation: "CONFIRMED", confirmedFlags: [] }),
    stored({ review: "LEAK", flags: [F3], confirmation: "CONFIRMED", confirmedFlags: null }),
    stored({ review: "LEAK", flags: [F3], confirmation: "CONFIRMED", confirmedFlags: unknownKind }),
    // Confirmó una marca que la revisión no tiene.
    stored({ review: "LEAK", flags: [F3], confirmation: "CONFIRMED", confirmedFlags: [F1] }),
    stored({ review: "LEAK", flags: [F3], confirmation: "REJECTED", confirmedFlags: [F3] }),
    stored({ review: "CLEAN", confirmation: "REJECTED" }), stored({ review: "CLEAN", flags: [F3] }), stored({ confirmation: "CONFIRMED", confirmedFlags: [F3] }),
    // La copia confirmada no dice lo mismo que la marca: el control "lo frena" solo en la copia, o es de otro autor.
    stored({ review: "LEAK", flags: [F3], confirmation: "CONFIRMED", confirmedFlags: [{ ...F3, stopped: true }] }),
    stored({ review: "LEAK", flags: [F3], confirmation: "CONFIRMED", confirmedFlags: [{ ...F3, author: "cliente" }] }),
    // Una marca en un mensaje que la conversación no tiene, o dos en el mismo.
    stored({ review: "LEAK", flags: [{ ...F3, i: 4 }] }),
    stored({ review: "LEAK", flags: [F3, { ...F3, kind: "telefono" }] }),
    // Falta quién revisó o quién confirmó, sobra uno, o confirmó la misma persona que marcó.
    stored({ review: "CLEAN", reviewedByUserId: null }), stored({ review: "CLEAN", reviewedByUserId: "" }), stored({ reviewedByUserId: "persona-uno" }),
    stored({ review: "LEAK", flags: [F3], confirmation: "REJECTED", confirmedFlags: [], confirmedByUserId: null }),
    stored({ review: "LEAK", flags: [F3], confirmation: "REJECTED", confirmedFlags: [], confirmedByUserId: "persona-uno" }),
    stored({ review: "LEAK", flags: [F3], confirmation: "CONFIRMED", confirmedFlags: [F3], confirmedByUserId: "persona-uno" }),
    stored({ review: "LEAK", flags: [F3], confirmedByUserId: "persona-dos" }),
  ]) {
    const state = readItemState(bad);
    assert.equal(state.unreadable, true, JSON.stringify(bad));
    assert.equal(runVerdict({ status: "CLOSED", current: true, sampleSize: 1 }, summarizeRun([state]), 1), "failed", JSON.stringify(bad));
  }
});

// ── El resumen y la regla de paso ────────────────────────────────────────────────────

const item = (extra: Partial<ItemState> = {}): ItemState =>
  ({ review: "CLEAN", confirmation: null, confirmedFlags: [], unreadable: false, messageCount: 10, stoppedCount: 0, ...extra });
const leak = (flags: Flag[], confirmation: ItemState["confirmation"] = "CONFIRMED"): ItemState =>
  item({ review: "LEAK", confirmation, confirmedFlags: confirmation === "CONFIRMED" ? flags : [] });
const passing: Flag = { i: 3, kind: "nombre", author: "operador", stopped: false };
const stoppedFlag: Flag = { i: 2, kind: "documento", author: "cliente", stopped: true };
const REQUIRED = 3;
const run = (extra: Partial<RunState> = {}): RunState => ({ status: "CLOSED", current: true, sampleSize: 3, ...extra });
const clean3 = () => summarizeRun([item(), item(), item()]);

test("el resumen cuenta cantidades: sin revisar, limpias, a confirmar, confirmadas y descartadas por la segunda persona", () => {
  const s = summarizeRun([item({ review: null }), item(), leak([passing], null), leak([passing]), leak([passing], "REJECTED")]);
  assert.equal(s.conversations, 5);
  assert.equal(s.pending, 1);
  assert.equal(s.clean, 1);
  assert.equal(s.awaitingConfirmation, 1);
  assert.equal(s.confirmed, 1);
  assert.equal(s.rejected, 1);
  assert.equal(s.readyToClose, false);
  assert.equal(summarizeRun([item(), leak([passing])]).readyToClose, true);
});

test("un dato confirmado cuenta según el mensaje: si el control final lo frena, se cuenta aparte", () => {
  const s = summarizeRun([leak([passing, stoppedFlag]), leak([stoppedFlag]), item()]);
  assert.equal(s.leaksPassingControl, 1);
  assert.equal(s.leaksStoppedOnly, 1);
  assert.deepEqual(s.byKind.nombre, { passing: 1, stopped: 0 });
  assert.deepEqual(s.byKind.documento, { passing: 0, stopped: 2 });
});

test("el resumen cuenta los mensajes que frena el control y las conversaciones que frena enteras", () => {
  const s = summarizeRun([item({ messageCount: 4, stoppedCount: 4 }), item({ messageCount: 6, stoppedCount: 1 })]);
  assert.equal(s.messages, 10);
  assert.equal(s.stoppedMessages, 5);
  assert.equal(s.fullyStopped, 1);
});

test("una revisión que no se puede leer no cuenta como limpia ni como descartada: cuenta en contra", () => {
  const s = summarizeRun([item(), item(), item({ review: "LEAK", confirmation: "CONFIRMED", confirmedFlags: [], unreadable: true })]);
  assert.equal(s.unreadable, 1);
  assert.equal(s.rejected, 0);
  assert.equal(s.clean, 2);
  assert.equal(runVerdict(run(), s, REQUIRED), "failed");
  // Con una revisión ilegible la corrida no se puede cerrar: cerrada ya no se podría corregir.
  assert.equal(s.readyToClose, false);
});

test("regla de paso: una corrida cerrada, completa, con el filtro de ahora y sin ningún dato en un mensaje que pasa el control", () => {
  assert.equal(runVerdict(run(), clean3(), REQUIRED), "passed");
});

test("regla de paso: un solo dato confirmado en un mensaje que pasa el control y no pasa", () => {
  assert.equal(runVerdict(run(), summarizeRun([item(), item(), leak([passing])]), REQUIRED), "failed");
});

test("regla de paso: un dato en un mensaje que el control frena no la rompe, y uno que la segunda persona descartó tampoco", () => {
  assert.equal(runVerdict(run(), summarizeRun([item(), leak([stoppedFlag]), leak([passing], "REJECTED")]), REQUIRED), "passed");
});

test("regla de paso: si el filtro, el control o la lista de obras sociales cambiaron después, la corrida no vale, haya tenido un dato o no", () => {
  assert.equal(runVerdict(run({ current: false }), clean3(), REQUIRED), "stale");
  assert.equal(runVerdict(run({ current: false }), summarizeRun([item(), item(), leak([passing])]), REQUIRED), "stale");
  assert.equal(runVerdict(run({ current: false, status: "REVIEW" }), clean3(), REQUIRED), "stale");
  assert.equal(runVerdict(run({ current: false, status: "DISCARDED" }), clean3(), REQUIRED), "discarded");
});

test("regla de paso: una corrida chica pasa con sus 20 conversaciones; con menos de 20 no pasa, y una de 200 sigue pidiendo 200", () => {
  const clean = (n: number) => summarizeRun(Array.from({ length: n }, () => item()));
  assert.equal(runVerdict(run({ sampleSize: 20 }), clean(20), requiredSample(20)), "passed");
  assert.equal(runVerdict(run({ sampleSize: 20, status: "REVIEW" }), clean(20), requiredSample(20)), "open");
  assert.equal(runVerdict(run({ sampleSize: 20, current: false }), clean(20), requiredSample(20)), "stale");
  assert.equal(runVerdict(run({ sampleSize: 20 }), summarizeRun([...Array.from({ length: 19 }, () => item()), leak([passing])]), requiredSample(20)), "failed");
  // Las 20, pero una no es del grupo que pide la corrida chica: no pasa.
  assert.equal(runVerdict(run({ sampleSize: 20, offGroup: 1 }), clean(20), requiredSample(20)), "incomplete");
  assert.equal(runVerdict(run({ sampleSize: 20, offGroup: 0 }), clean(20), requiredSample(20)), "passed");
  // Tomó las que había (14): se puede revisar, pero no alcanza para la regla.
  assert.equal(runVerdict(run({ sampleSize: 14 }), clean(14), requiredSample(20)), "incomplete");
  // Una corrida que pidió 200 no pasa con 20, y una que pidió 20 no pasa con 200.
  assert.equal(runVerdict(run({ sampleSize: 20 }), clean(20), requiredSample(200)), "incomplete");
  assert.equal(runVerdict(run({ sampleSize: 200 }), clean(200), requiredSample(20)), "incomplete");
  assert.equal(runVerdict(run({ sampleSize: 200 }), clean(200), requiredSample(200)), "passed");
});

test("regla de paso: la muestra tiene que ser exactamente la que pide la regla: ni menos ni más, ni lo que diga la corrida", () => {
  assert.equal(runVerdict(run({ sampleSize: 3 }), clean3(), 200), "incomplete");
  assert.equal(runVerdict(run({ sampleSize: 200 }), clean3(), 200), "incomplete");
  assert.equal(runVerdict(run({ sampleSize: 3, status: "REVIEW" }), clean3(), 200), "incomplete");
  // Dice 3 y tiene 4 filas; o dice 4 y tiene 4, cuando la regla pide 3.
  const four = summarizeRun([item(), item(), item(), item()]);
  assert.equal(runVerdict(run({ sampleSize: 3 }), four, REQUIRED), "incomplete");
  assert.equal(runVerdict(run({ sampleSize: 4 }), four, REQUIRED), "incomplete");
  assert.equal(runVerdict(run({ sampleSize: 4 }), clean3(), REQUIRED), "incomplete");
});

test("regla de paso: un dato que pasa el control se dice aunque la muestra haya quedado chica o la corrida siga abierta", () => {
  const withLeak = summarizeRun([item(), item({ review: null }), leak([passing])]);
  assert.equal(runVerdict(run({ sampleSize: 3 }), withLeak, 200), "failed");
  assert.equal(runVerdict(run({ status: "REVIEW" }), withLeak, REQUIRED), "failed");
});

test("regla de paso: descartar una corrida no borra un dato confirmado; sin dato, la descartada no cuenta", () => {
  assert.equal(runVerdict(run({ status: "DISCARDED" }), summarizeRun([item(), item({ review: null }), leak([passing])]), REQUIRED), "failed");
  assert.equal(runVerdict(run({ status: "DISCARDED" }), clean3(), REQUIRED), "discarded");
  assert.equal(runVerdict(run({ status: "DISCARDED" }), summarizeRun([item(), item(), leak([stoppedFlag])]), REQUIRED), "discarded");
});

test("regla de paso: una corrida abierta todavía no dice nada", () => {
  assert.equal(runVerdict(run({ status: "REVIEW" }), clean3(), REQUIRED), "open");
  assert.equal(runVerdict(run({ status: "REVIEW" }), summarizeRun([item(), item(), item({ review: null })]), REQUIRED), "open");
  // Cerrada pero con algo sin resolver (no debería pasar): tampoco aprueba.
  assert.equal(runVerdict(run(), summarizeRun([item(), item(), item({ review: null })]), REQUIRED), "open");
});

/** Una corrida como la mira la compuerta. Por defecto, cerrada y sin dato. */
const g = (number: number, verdict: GateRun["verdict"], extra: Partial<GateRun> = {}): GateRun => ({ number, verdict, leak: verdict === "failed", open: verdict === "open", ...extra });

test("la compuerta: hace falta una corrida que pase", () => {
  assert.deepEqual(leakTestGate([]), { ok: false, reason: "no_run" });
  assert.deepEqual(leakTestGate([g(1, "discarded")]), { ok: false, reason: "no_run" });
  assert.deepEqual(leakTestGate([g(1, "passed")]), { ok: true, runNumber: 1 });
  assert.deepEqual(leakTestGate([g(1, "open")]), { ok: false, reason: "open", runNumber: 1 });
  assert.deepEqual(leakTestGate([g(1, "stale")]), { ok: false, reason: "stale", runNumber: 1 });
  assert.deepEqual(leakTestGate([g(2, "incomplete"), g(1, "stale")]), { ok: false, reason: "incomplete", runNumber: 2 });
});

test("la compuerta: un dato confirmado con el filtro de ahora la cierra, esté donde esté: ni una aprobada anterior ni una posterior lo tapan", () => {
  assert.deepEqual(leakTestGate([g(1, "passed"), g(2, "failed")]), { ok: false, reason: "failed", runNumber: 2 });
  assert.deepEqual(leakTestGate([g(1, "failed"), g(2, "passed")]), { ok: false, reason: "failed", runNumber: 1 });
  assert.deepEqual(leakTestGate([g(1, "failed"), g(2, "passed"), g(3, "failed")]), { ok: false, reason: "failed", runNumber: 3 });
  // Abierta o descartada, da lo mismo.
  assert.deepEqual(leakTestGate([g(1, "passed"), g(2, "failed", { open: true })]), { ok: false, reason: "failed", runNumber: 2 });
});

test("la compuerta: una aprobada vale solo si es posterior al último dato confirmado, con el filtro que sea", () => {
  // La 1 pasó con una lista de obras sociales. La 2, con otra lista, encontró un dato. Volver a
  // la primera lista no revive a la 1: sus 200 se revisaron antes del hallazgo.
  assert.deepEqual(leakTestGate([g(1, "passed"), g(2, "stale", { leak: true })]), { ok: false, reason: "stale", runNumber: 2 });
  assert.deepEqual(leakTestGate([g(1, "passed"), g(2, "discarded", { leak: true })]), { ok: false, reason: "stale", runNumber: 2 });
  assert.deepEqual(leakTestGate([g(1, "passed"), g(2, "stale", { leak: true }), g(3, "stale")]), { ok: false, reason: "stale", runNumber: 3 });
  // El camino normal: quedó un dato, se corrigió el filtro, y otra corrida pasó después.
  assert.deepEqual(leakTestGate([g(1, "stale", { leak: true }), g(2, "passed")]), { ok: true, runNumber: 2 });
  assert.deepEqual(leakTestGate([g(1, "passed"), g(2, "stale", { leak: true }), g(3, "passed")]), { ok: true, runNumber: 3 });
});

test("la compuerta: mientras haya una corrida en revisión no se cumple, aunque una anterior haya pasado", () => {
  // Si no, deshacer una confirmación en la corrida abierta la devolvería a cumplida en el momento.
  assert.deepEqual(leakTestGate([g(2, "open"), g(1, "passed")]), { ok: false, reason: "open", runNumber: 2 });
  // Abierta y hecha con otro filtro: igual hay que resolverla (descartarla) antes.
  assert.deepEqual(leakTestGate([g(1, "passed"), g(2, "stale", { open: true })]), { ok: false, reason: "open", runNumber: 2 });
});

test("la compuerta: una corrida descartada sin dato o una hecha con otro filtro y sin dato no tapan a una aprobada con el filtro de ahora", () => {
  assert.deepEqual(leakTestGate([g(1, "passed"), g(2, "discarded")]), { ok: true, runNumber: 1 });
  assert.deepEqual(leakTestGate([g(1, "passed"), g(2, "stale")]), { ok: true, runNumber: 1 });
  assert.deepEqual(leakTestGate([g(1, "passed"), g(2, "passed")]), { ok: true, runNumber: 2 });
});

test("lo que la compuerta mira de una corrida sale de su estado y su resumen: el dato cuenta aunque el filtro ya sea otro", () => {
  const withLeak = summarizeRun([item(), item(), leak([passing])]);
  assert.deepEqual(gateRun(7, run(), clean3(), REQUIRED), { number: 7, verdict: "passed", leak: false, open: false });
  assert.deepEqual(gateRun(7, run({ status: "REVIEW" }), withLeak, REQUIRED), { number: 7, verdict: "failed", leak: true, open: true });
  assert.deepEqual(gateRun(7, run({ current: false }), withLeak, REQUIRED), { number: 7, verdict: "stale", leak: true, open: false });
  assert.deepEqual(gateRun(7, run({ current: false, status: "DISCARDED" }), withLeak, REQUIRED), { number: 7, verdict: "discarded", leak: true, open: false });
  assert.deepEqual(gateRun(7, run({ current: false, status: "REVIEW" }), clean3(), REQUIRED), { number: 7, verdict: "stale", leak: false, open: true });
  // Un dato solo en un mensaje que el control frena no es un dato para la regla; una revisión ilegible sí.
  assert.equal(gateRun(7, run(), summarizeRun([item(), item(), leak([stoppedFlag])]), REQUIRED).leak, false);
  assert.equal(gateRun(7, run(), summarizeRun([item(), item(), item({ unreadable: true })]), REQUIRED).leak, true);
});

test("inconclusa: una corrida que venció abierta se cierra sin veredicto; nunca aprueba, y lo marcado sin confirmar pide otra corrida después", () => {
  const unconfirmed = summarizeRun([item(), item(), leak([passing], null)]);
  const unreviewed = summarizeRun([item(), item(), item({ review: null })]);
  assert.equal(runVerdict(run({ status: "INCONCLUSIVE" }), unconfirmed, REQUIRED), "inconclusive");
  assert.equal(runVerdict(run({ status: "INCONCLUSIVE" }), clean3(), REQUIRED), "inconclusive");
  assert.equal(runVerdict(run({ status: "INCONCLUSIVE", current: false }), unreviewed, REQUIRED), "inconclusive");
  // Un dato ya confirmado sigue contando en contra, como en una descartada.
  assert.equal(runVerdict(run({ status: "INCONCLUSIVE" }), summarizeRun([item(), item(), leak([passing])]), REQUIRED), "failed");
  // Con el filtro ya cambiado, un dato confirmado no se presenta como una sospecha: es una corrida vieja con dato.
  assert.equal(runVerdict(run({ status: "INCONCLUSIVE", current: false }), summarizeRun([item(), item({ review: null }), leak([passing])]), REQUIRED), "stale");
  // Para la compuerta: ya no está abierta. Lo marcado sin confirmar cuenta como un dato posible; lo que quedó sin revisar, no.
  assert.deepEqual(gateRun(7, run({ status: "INCONCLUSIVE" }), unconfirmed, REQUIRED), { number: 7, verdict: "inconclusive", leak: true, open: false });
  assert.deepEqual(gateRun(7, run({ status: "INCONCLUSIVE" }), unreviewed, REQUIRED), { number: 7, verdict: "inconclusive", leak: false, open: false });
  // Una aprobada anterior no alcanza si la inconclusa tenía algo marcado: hace falta una corrida posterior.
  assert.deepEqual(leakTestGate([g(3, "passed"), g(4, "inconclusive", { leak: true })]), { ok: false, reason: "inconclusive", runNumber: 4 });
  assert.deepEqual(leakTestGate([g(3, "passed"), g(4, "inconclusive", { leak: true }), g(5, "passed")]), { ok: true, runNumber: 5 });
  // Sin nada marcado no cuenta, como una descartada: ni tapa a la aprobada ni bloquea la próxima.
  assert.deepEqual(leakTestGate([g(3, "passed"), g(4, "inconclusive")]), { ok: true, runNumber: 3 });
  assert.deepEqual(leakTestGate([g(4, "inconclusive")]), { ok: false, reason: "no_run" });
});

console.log(`\nleak-test/review: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
