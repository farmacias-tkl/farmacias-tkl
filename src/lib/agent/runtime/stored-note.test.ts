/**
 * La nota del operador, como se guarda en el registro de decisiones. Sin red y sin base.
 *
 *   npx tsx src/lib/agent/runtime/stored-note.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mapLink } from "../core/geo";
import { storedDecision } from "./stored-decision";
import { noteAfterCheck, storedNote } from "./stored-note";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const ADDRESS = "Calle Inventada 1234, Villa Ficticia";
const link = mapLink({ lat: -34.6, lng: -58.4 }, ADDRESS);

test("el enlace del recorrido, que lleva la dirección que escribió el cliente, no se guarda", () => {
  const note = ["Ficha del pedido, armada por el agente. Revisar contra la conversación.", "Modalidad: envío a domicilio", "Dirección: recibida",
    "Envío: zona 2, sale de TKL Inventada A. Distancia en auto: 3,2 km. Tarifa de la planilla: $6.000, a confirmar por el operador.", `Recorrido: ${link}`, "Pedido:", "1. jarabe inventado"].join("\n");
  const kept = storedNote(note);
  assert.ok(kept);
  for (const leak of ["Calle Inventada", "Inventada%201234", "1234", "Villa Ficticia", "Villa%20Ficticia", "google.com", "http", "Recorrido"]) assert.equal(kept.includes(leak), false, leak);
  // Lo demás queda igual: la zona, la distancia y la tarifa no son la dirección.
  assert.equal(kept, note.split("\n").filter((l) => !l.startsWith("Recorrido:")).join("\n"));
});

test("un enlace en cualquier otra línea tampoco se guarda", () => {
  const kept = storedNote(`Consulta de costo de envío.\nVer ${link} para el recorrido.`);
  assert.equal(kept, "Consulta de costo de envío.\nVer [enlace] para el recorrido.");
});

test("sin nota no hay nada que guardar, y una nota sin enlaces queda igual", () => {
  assert.equal(storedNote(null), null);
  assert.equal(storedNote("Consulta de costo de envío.\nDirección: recibida, en la conversación"), "Consulta de costo de envío.\nDirección: recibida, en la conversación");
});

test("la nota vale solo si la decisión se mantuvo y la conversación, tal como quedó al revalidar, no está en manos de una persona (20/12)", () => {
  const free = { assignee: { kind: "none" as const }, labels: ["sucursal-inventada"] };
  assert.equal(noteAfterCheck("Ficha inventada", "keep", free), "Ficha inventada");
  for (const action of ["discard", "derive", "recalculate"] as const) assert.equal(noteAfterCheck("Ficha inventada", action, free), null, action);
  // La nota se armó con la conversación libre, y la tomaron o la pausaron antes de guardarla.
  for (const held of [{ ...free, assignee: { kind: "human" as const, id: "80" } }, { ...free, assignee: { kind: "unknown" as const } }, { ...free, labels: ["sucursal-inventada", "ia_pausa"] }, { ...free, labels: ["IA_Pausa"] }])
    assert.equal(noteAfterCheck("Ficha inventada", "keep", held), null, JSON.stringify(held));
  assert.equal(noteAfterCheck("Ficha inventada", "keep", null), null);
  assert.equal(noteAfterCheck(null, "keep", free), null);
});

test("el trabajador guarda la nota con ese control, y con la foto que se revalidó", () => {
  const worker = fs.readFileSync(path.join(__dirname, "worker.ts"), "utf8");
  assert.match(worker, /note: noteAfterCheck\(done\.result\.order\.note, made\.check\.action, checked\)/);
  assert.match(worker, /checked = now;/);
});

// La decisión guardada en producción no lleva lo que el modelo escribió y no pasó una regla (17/12: es para Probar).
const REJECTED = "Hoy TKL Inventada A abre las 25 horas.";
const decisionWith = (rejections: unknown, extra: Record<string, unknown> = {}) => ({ action: "reply", text: "Hoy TKL Inventada A abre de 8 a 20.", verification: { failedRule: null, secondReading: "supported", rejections, retried: true }, ...extra });
test("decisión guardada: el reintento que pasó conserva la regla y pierde la frase rechazada", () => {
  const kept = storedDecision(decisionWith([{ rule: "UNSUPPORTED_FACT", sentence: REJECTED }])) as { verification: { rejections: unknown; retried: boolean; failedRule: unknown } };
  assert.deepEqual(kept.verification.rejections, [{ rule: "UNSUPPORTED_FACT" }]);
  assert.equal(kept.verification.retried, true);
  assert.equal(JSON.stringify(kept).includes("25 horas"), false);
});
test("decisión guardada: el reintento que vuelve a fallar conserva las dos reglas y ninguna frase", () => {
  const kept = storedDecision({ ...decisionWith([{ rule: "UNSUPPORTED_FACT", sentence: REJECTED }, { rule: "TOO_LONG", sentence: "Otra frase inventada que no pasó." }]), action: "derive", text: null });
  assert.deepEqual((kept as { verification: { rejections: unknown } }).verification.rejections, [{ rule: "UNSUPPORTED_FACT" }, { rule: "TOO_LONG" }]);
  for (const leak of ["25 horas", "Otra frase", "sentence"]) assert.equal(JSON.stringify(kept).includes(leak), false, leak);
});
test("decisión guardada: sin rechazos, nula o con otra forma, queda igual; no modifica la decisión original", () => {
  const plain = { action: "reply", verification: { failedRule: null, secondReading: "not_run" } };
  assert.deepEqual(storedDecision(plain), plain);
  assert.equal(storedDecision(null), null);
  const original = decisionWith([{ rule: "UNSUPPORTED_FACT", sentence: REJECTED }]);
  storedDecision(original);
  assert.equal((original.verification.rejections as Array<{ sentence: string }>)[0].sentence, REJECTED, "Probar sigue viéndola");
  // Una entrada rara no deja pasar texto: solo se copia la regla.
  assert.deepEqual((storedDecision(decisionWith([null, "texto suelto", { rule: "X", sentence: REJECTED, otro: REJECTED }])) as { verification: { rejections: unknown } }).verification.rejections, [{ rule: null }, { rule: null }, { rule: "X" }]);
});
test("el registro de turnos guarda la decisión por ese filtro, en su único punto de escritura", () => {
  const store = fs.readFileSync(path.join(__dirname, "store.ts"), "utf8");
  assert.match(store, /json\(storedDecision\(t\.decision\)\)/);
  assert.equal((store.match(/"decision" = EXCLUDED/g) ?? []).length, 1);
});

console.log(`\n${passed} ok, ${failures.length} con error`);
if (failures.length > 0) process.exit(1);
