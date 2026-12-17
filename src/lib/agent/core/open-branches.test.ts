/**
 * Cuándo se pregunta por las sucursales que abren un día, y no por una (core/open-branches.ts). Datos inventados.
 *
 *   npx tsx src/lib/agent/core/open-branches.test.ts
 */
import assert from "node:assert/strict";
import { askedDays } from "./asked-day";
import { asksWhichOpen } from "./open-branches";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

test("pregunta cuáles abren", () => {
  for (const t of ["¿Qué sucursal abre el feriado?", "que sucursales abren el 25", "¿Cuáles abren el domingo?", "¿Cuál sucursal está abierta hoy?", "¿Qué farmacias de ustedes atienden el 1/1?",
    "¿Alguna sucursal abre el feriado?", "¿Hay alguna abierta el 25?", "¿Hay alguna que abra el domingo?", "sucursales abiertas el feriado", "¿Abre alguna sucursal el 25?", "Hola! Qué locales trabajan el 25 de diciembre?",
    "¿Cuáles de las sucursales van a abrir el 25?", "¿Qué sucursales están abiertas?"]) assert.equal(asksWhichOpen(t), true, t);
});
test("pregunta por una, por la hora o por otra cosa", () => {
  for (const t of ["¿Abren el feriado?", "¿A qué hora abre la sucursal el 25?", "¿Cuál es el horario que abren el 25?", "¿Qué días abre la sucursal?", "¿Qué sucursal me queda más cerca?", "¿Hay alguien que atienda el 25?",
    "¿Qué farmacia está de turno hoy?", "¿La sucursal Ámbar abre el 25?", "¿Qué sucursales abren?", "¿Qué sucursales abren de lunes a viernes?", "¿Cuál es la dirección? ¿Abren el 25?"]) assert.equal(asksWhichOpen(t), false, t);
});
test("las fiestas por su nombre son una fecha", () => {
  assert.deepEqual(askedDays("¿Abren en Navidad?"), [{ kind: "date", day: 25, month: 12, year: null }]);
  assert.deepEqual(askedDays("abren año nuevo?"), [{ kind: "date", day: 1, month: 1, year: null }]);
  assert.deepEqual(askedDays("¿Abren el 25 de diciembre, Navidad?"), [{ kind: "date", day: 25, month: 12, year: null }]);
  assert.deepEqual(askedDays("¿Abren en Nochebuena y el 31?"), [{ kind: "date", day: 31, month: null, year: null }, { kind: "date", day: 24, month: 12, year: null }]);
});

console.log(`${passed} ok, ${failures.length} fail`);
process.exit(failures.length > 0 ? 1 : 0);
