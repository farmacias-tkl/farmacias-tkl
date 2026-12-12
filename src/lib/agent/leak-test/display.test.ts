/**
 * Prueba de fuga: cómo se muestra. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/leak-test/display.test.ts
 */
import assert from "node:assert/strict";
import { LEAK_CODES } from "../core/final-check";
import { PLACEHOLDER_KINDS, PLACEHOLDER_LABELS } from "../core/pii-filter";
import { RUN_VERDICT_TEXT, STOP_LABELS, countMarks, itemStateLabel, marksAreTheFilters, parsePosition, replacedSummary, sampleText, splitMarks } from "./display";
import type { ItemState } from "./review";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

test("las marcas del filtro se separan del resto del texto, sin perder ni cambiar nada", () => {
  const text = "Gracias [NOMBRE], te escribo al [CORREO] por la [RECETA DIGITAL: misrx.com.ar]";
  const parts = splitMarks(text);
  assert.deepEqual(parts, [
    { text: "Gracias ", mark: false }, { text: "[NOMBRE]", mark: true }, { text: ", te escribo al ", mark: false }, { text: "[CORREO]", mark: true },
    { text: " por la ", mark: false }, { text: "[RECETA DIGITAL: misrx.com.ar]", mark: true },
  ]);
  assert.equal(parts.map((p) => p.text).join(""), text);
});

test("todas las marcas que escribe el filtro se reconocen", () => {
  for (const kind of PLACEHOLDER_KINDS) {
    assert.deepEqual(splitMarks(`[${PLACEHOLDER_LABELS[kind]}]`), [{ text: `[${PLACEHOLDER_LABELS[kind]}]`, mark: true }], kind);
  }
});

test("un corchete cualquiera no es una marca, y un texto sin marcas queda entero", () => {
  assert.deepEqual(splitMarks("quiero [dos] cajas"), [{ text: "quiero [dos] cajas", mark: false }]);
  assert.deepEqual(splitMarks(""), []);
});

test("si el cliente escribió algo con forma de marca, no se resalta nada como reemplazado por el filtro", () => {
  // El filtro reemplazó un nombre; en el texto hay una marca: es la del filtro.
  assert.equal(marksAreTheFilters(["Gracias [NOMBRE]", "ok"], { replaced: { NOMBRE: 1 } }), true);
  assert.equal(marksAreTheFilters(["hola"], { replaced: {} }), true);
  // El filtro no reemplazó nada y hay una marca: la escribió alguien.
  assert.equal(marksAreTheFilters(["mi nombre es [NOMBRE]"], { replaced: {} }), false);
  // Reemplazó uno y hay dos.
  assert.equal(marksAreTheFilters(["Gracias [NOMBRE]", "puse [CORREO] y no sé"], { replaced: { NOMBRE: 1 } }), false);
  // Sin cantidades que se entiendan no se confía en ninguna marca.
  assert.equal(marksAreTheFilters(["Gracias [NOMBRE]"], null), false);
  assert.equal(marksAreTheFilters(["Gracias [NOMBRE]"], { replaced: { NOMBRE: "1" } }), false);
  assert.equal(countMarks("[NOMBRE] y [CORREO], no [otra cosa]"), 2);
});

test("cada código del control final tiene su explicación", () => {
  for (const code of LEAK_CODES) assert.ok(STOP_LABELS[code].length > 0, code);
});

test("lo que reemplazó el filtro se resume por tipo, en el orden de la lista de tipos y solo con cantidades", () => {
  assert.equal(replacedSummary({ replaced: { NOMBRE: 2, DNI: 1, CORREO: 0 }, omitted: { internalNotes: 0, withoutText: 0, unknownAuthor: 0 } }), "DNI: 1 · NOMBRE: 2");
  assert.equal(replacedSummary({ replaced: {} }), "");
  assert.equal(replacedSummary(null), "");
  assert.equal(replacedSummary({ replaced: { NOMBRE: "Lunoria", OTRA_COSA: 3 } }), "");
});

const item = (extra: Partial<ItemState>): ItemState => ({ review: null, confirmation: null, confirmedFlags: [], unreadable: false, messageCount: 3, stoppedCount: 0, ...extra });

test("el estado de una conversación, en palabras", () => {
  assert.equal(itemStateLabel(item({})), "Sin revisar");
  assert.equal(itemStateLabel(item({ review: "CLEAN" })), "Limpia");
  assert.equal(itemStateLabel(item({ review: "LEAK" })), "Quedó un dato: falta la segunda persona");
  assert.equal(itemStateLabel(item({ review: "LEAK", confirmation: "CONFIRMED", confirmedFlags: [{ i: 0, kind: "nombre", author: "cliente", stopped: false }] })), "Quedó un dato: confirmado");
  assert.equal(itemStateLabel(item({ review: "LEAK", confirmation: "REJECTED" })), "Marcada, y la segunda persona dijo que no había un dato");
  assert.equal(itemStateLabel(item({ review: "LEAK", confirmation: "CONFIRMED", unreadable: true })), "La revisión guardada no se puede leer: cuenta como dato");
});

test("cada resultado de una corrida tiene su texto", () => {
  for (const verdict of ["open", "discarded", "stale", "incomplete", "failed", "passed"] as const) assert.ok(RUN_VERDICT_TEXT[verdict].length > 0, verdict);
});

test("la posición de la dirección: un número entero desde 1, o nada", () => {
  assert.equal(parsePosition("1"), 1);
  assert.equal(parsePosition("200"), 200);
  for (const bad of ["0", "-1", "1.5", "1e3", "abc", "", " 1", "00000000001", "99999999999"]) assert.equal(parsePosition(bad), null, bad);
});

test("la muestra de una corrida se dice con su tamaño y su grupo", () => {
  assert.equal(sampleText(200, 200), "200 conversaciones de los cinco grupos");
  assert.equal(sampleText(20, 20), "20 conversaciones, todas del grupo «Pedido de datos»");
  // La chica que juntó menos: se dice cuántas tiene y cuántas pedía.
  assert.equal(sampleText(20, 14), "14 de 20 conversaciones, todas del grupo «Pedido de datos»");
  assert.equal(sampleText(20, 1), "1 de 20 conversaciones, todas del grupo «Pedido de datos»");
  assert.equal(sampleText(200, 150), "150 de 200 conversaciones de los cinco grupos");
});

console.log(`\nleak-test/display: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
