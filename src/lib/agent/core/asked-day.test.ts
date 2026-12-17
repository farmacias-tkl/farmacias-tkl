/**
 * De qué día pregunta el cliente (core/asked-day.ts).
 *
 *   npx tsx src/lib/agent/core/asked-day.test.ts
 */
import assert from "node:assert/strict";
import { asksOtherWeek, asksWeek, askedDays, resolveDays, type KnownDay } from "./asked-day";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

// Una semana inventada desde un martes; el viernes 25 es feriado.
const NAMES = ["martes", "miércoles", "jueves", "viernes", "sábado", "domingo", "lunes"];
const WEEK: KnownDay[] = NAMES.map((dayName, offset) => ({ offset, date: `2026-12-${22 + offset}`, dayName, holiday: offset === 3 }));
const offsets = (text: string) => { const a = askedDays(text); if (a === null) return "no son días sueltos"; const r = resolveDays(a, WEEK); return r === null ? "no está" : r.map((d) => d.offset); };

test("sin nombrar un día, la consulta es por hoy", () => {
  for (const t of ["¿A qué hora cierran?", "¿Están abiertos?", "¿A la mañana abren?", "horario por favor", "¿Abren de mañana?"]) assert.deepEqual(offsets(t), [0], t);
});

test("hoy, mañana y pasado mañana", () => {
  for (const t of ["¿A qué hora cierran hoy?", "¿Están abiertos ahora?", "¿Esta tarde atienden?", "¿Abrieron esta mañana?"]) assert.deepEqual(offsets(t), [0], t);
  for (const t of ["¿Mañana abren?", "¿Y MAÑANA a qué hora?", "manana abren?", "¿Mañana a la mañana están?"]) assert.deepEqual(offsets(t), [1], t);
  assert.deepEqual(offsets("¿Y pasado mañana?"), [2]);
  assert.deepEqual(offsets("¿Abren hoy y mañana?"), [0, 1]);
});

test("el nombre del día, con o sin acento, y el fin de semana", () => {
  assert.deepEqual(offsets("¿Abren el sábado?"), [4]);
  assert.deepEqual(offsets("los sabados abren?"), [4]);
  assert.deepEqual(offsets("¿El miércoles a qué hora?"), [1]);
  assert.deepEqual(offsets("¿Abren el fin de semana?"), [4, 5]);
  assert.deepEqual(offsets("¿Abren sábado y domingo?"), [4, 5]);
  // El día de hoy por su nombre es hoy.
  assert.deepEqual(offsets("¿El martes abren?"), [0]);
});

test("el feriado y una fecha", () => {
  assert.deepEqual(offsets("¿Abren el feriado?"), [3]);
  assert.deepEqual(offsets("¿Abren el 25?"), [3]);
  assert.deepEqual(offsets("¿Abren el 25/12?"), [3]);
  assert.deepEqual(offsets("¿Abren el día 24 de diciembre?"), [2]);
  // Con el día dicho, "que es feriado" no agrega otro día.
  assert.deepEqual(offsets("¿Abren el jueves, que es feriado?"), [2]);
});

test("un día que no está entre los próximos no se cambia por otro", () => {
  assert.equal(offsets("¿Abren el 31?"), "no está");
  assert.equal(offsets("¿Abren el 25/01?"), "no está");
  assert.equal(resolveDays([{ kind: "holiday" }], WEEK.map((d) => ({ ...d, holiday: false }))), null);
});

test("lo que se parece a un día y no lo es", () => {
  // La parte del día, un colectivo.
  assert.deepEqual(offsets("¿Abren a media mañana?"), [0]);
  assert.deepEqual(offsets("Si tomo el 24, ¿a qué hora cierran hoy?"), [0]);
  // Una fecha sin "el", y con año: el año también cuenta.
  assert.deepEqual(offsets("¿Abren 25/12?"), [3]);
  assert.deepEqual(offsets("¿Abren el 25/12/2026?"), [3]);
  assert.equal(offsets("¿Abren el 25/12/2027?"), "no está");
  assert.equal(offsets("¿Abren el 25 de diciembre de 2027?"), "no está");
  // "Mañana y el feriado" son dos días; "mañana, que es feriado" es uno.
  assert.deepEqual(offsets("¿Abren mañana y el feriado?"), [1, 3]);
  assert.deepEqual(offsets("¿Abren mañana, que es feriado?"), [1]);
});

test("un rango o 'todos los días' no son días sueltos: el código no elige", () => {
  for (const t of ["¿Qué horario tienen de lunes a viernes?", "¿Abren todos los días?", "horario de lunes a sábado", "¿Y la semana que viene?"]) assert.equal(offsets(t), "no son días sueltos", t);
});

test("pregunta por otra semana: la que viene, o una con fechas (16/12)", () => {
  for (const text of ["¿De lunes a viernes la semana que viene?", "¿De lunes a viernes del 21 al 25?", "¿Y de lunes a sábado en enero?", "de lunes a viernes a partir del 28/12"]) { assert.equal(asksOtherWeek(text), true, text); assert.equal(asksWeek(text), false, text); }
  for (const text of ["¿De lunes a viernes?", "¿Abren de 8 a 20 de lunes a viernes?", "¿Abren mañana?"]) assert.equal(asksOtherWeek(text), false, text);
});
test("pregunta por la semana: un rango o todos los días; la que viene, no (16/12)", () => {
  for (const text of ["¿Qué horario tienen de lunes a viernes?", "¿Abren todos los días?", "¿y entre semana?"]) assert.equal(asksWeek(text), true, text);
});

test("el día de la semana con su fecha es esa fecha, no el próximo con ese nombre", () => {
  const date = (day: number, month: number | null) => [{ kind: "date", day, month, year: null }];
  assert.deepEqual(askedDays("¿Qué sucursales abren el viernes 25 de diciembre?"), date(25, 12));
  assert.deepEqual(askedDays("¿abren viernes 25/12?"), date(25, 12));
  assert.deepEqual(askedDays("¿A qué hora cierran el viernes 25?"), date(25, null));
  assert.deepEqual(askedDays("¿Qué sucursales abren el viernes 25 a la tarde?"), date(25, null));
  for (const text of ["¿abren lunes 9 a 13?", "¿abren el lunes 9hs?", "¿abren lunes 9-13?", "¿abren el lunes 9:30?", "¿cierran el lunes 20 hs?", "¿el lunes a las 9 abren?", "¿abren el lunes?"]) assert.deepEqual(askedDays(text), [{ kind: "weekday", name: "lunes" }], text);
  for (const text of ["¿Abren el lunes?", "¿Y mañana?", "¿Qué horario hacen la semana que viene?", "¿A qué hora cierran hoy?"]) assert.equal(asksWeek(text), false, text);
});

console.log(`\nasked-day: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
