/**
 * Los envíos de un día especial (hoja "Envíos en días especiales", 17/12). Datos inventados.
 *
 *   npx tsx src/lib/agent/core/special-shipping.test.ts
 */
import assert from "node:assert/strict";
import { withoutDates } from "./asked-day";
import { bringsAddress } from "./shipping";
import { specialDaysAsked, specialShippingText, type SpecialShippingDay } from "./special-shipping";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
const SPECIAL: SpecialShippingDay[] = [{ date: "2026-12-24", until: "14:00" }, { date: "2026-12-26", until: null }, { date: "2026-12-31", until: "13:30" }];
const TODAY = "2026-12-15";
const asked = (text: string, today = TODAY) => { const r = specialDaysAsked(text, today, SPECIAL); return [r.days.map((d) => d.date), r.other]; };

test("una fecha no es una dirección", () => {
  for (const text of ["¿Hacen envíos el 24?", "¿Hacen envíos el 24 de diciembre?", "necesito el envío para el 24/12", "me lo mandan el día 31 de diciembre de 2026", "¿y el jueves 24 hay envíos?"]) assert.equal(bringsAddress(text), false, text);
  // Una calle que se llama como una fecha, con su altura, sigue siendo una dirección.
  for (const text of ["Calle Inventada 1234", "vivo en 25 de Mayo 340", "es 9 de Julio 1200, piso 3", "a Calle Inventada 24", "el 24 de noviembre 500"]) assert.equal(bringsAddress(text), true, text);
  assert.equal(withoutDates("para el 24 de diciembre, a la tarde").includes("24"), false);
  assert.equal(withoutDates("25 de Mayo 340"), "25 de Mayo 340");
});

test("de qué días especiales pregunta", () => {
  assert.deepEqual(asked("¿Hacen envíos el 24?"), [["2026-12-24"], false]);
  assert.deepEqual(asked("¿hasta qué hora mandan el 24 de diciembre y el 31/12?"), [["2026-12-24", "2026-12-31"], false]);
  assert.deepEqual(asked("¿Hacen envíos en Nochebuena?"), [["2026-12-24"], false]);
  assert.deepEqual(asked("¿Hacen envíos mañana?", "2026-12-23"), [["2026-12-24"], false]);
  assert.deepEqual(asked("¿Hacen envíos hoy?", "2026-12-24"), [["2026-12-24"], false]);
  assert.deepEqual(asked("¿Hacen envíos el jueves?", "2026-12-21"), [["2026-12-24"], false]);
  assert.deepEqual(asked("¿Hacen envíos?"), [[], false], "sin nombrar un día");
});
test("un día que no está en la hoja, o que no se puede saber cuál es", () => {
  assert.deepEqual(asked("¿Hacen envíos el 23?"), [[], true]);
  assert.deepEqual(asked("¿Hacen envíos el 24 y el 25?"), [["2026-12-24"], true]);
  assert.deepEqual(asked("¿Hacen envíos mañana?"), [[], true]);
  assert.deepEqual(asked("¿Hacen envíos de lunes a viernes?"), [[], true]);
  assert.deepEqual(asked("¿Hacen envíos el feriado?"), [[], true]);
  assert.deepEqual(asked("¿Hacen envíos el 24?", "2026-12-27"), [[], true], "el 24 que viene ya no es el de la hoja");
});
test("cómo se dice", () => {
  assert.equal(specialShippingText(SPECIAL[0], TODAY), "El jueves 24 de diciembre los envíos se entregan hasta las 14.");
  assert.equal(specialShippingText(SPECIAL[2], TODAY), "El jueves 31 de diciembre los envíos se entregan hasta las 13:30.");
  assert.equal(specialShippingText(SPECIAL[1], TODAY), "El sábado 26 de diciembre no hay envíos.");
  assert.equal(specialShippingText(SPECIAL[0], "2026-12-24"), "Hoy, 24 de diciembre, los envíos se entregan hasta las 14.");
  assert.equal(specialShippingText(SPECIAL[1], "2026-12-26"), "Hoy, 26 de diciembre, no hay envíos.");
});

console.log(`\nagent/core/special-shipping: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
