/**
 * La nota del operador, como se guarda en el registro de decisiones. Sin red y sin base.
 *
 *   npx tsx src/lib/agent/runtime/stored-note.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { mapLink } from "../core/geo";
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

console.log(`\n${passed} ok, ${failures.length} con error`);
if (failures.length > 0) process.exit(1);
