/**
 * El texto del horario: siempre nombra la sucursal. PURO.
 *
 *   npx tsx src/lib/agent/core/hours-text.test.ts
 */
import assert from "node:assert/strict";
import { hoursWeekText, openElsewhereText, hoursText, joinHoursTexts, namesBranch, namesOnlyBranch } from "./hours-text";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const day = (o: Partial<Parameters<typeof hoursText>[0]> = {}) => ({ when: "today" as const, dayName: "martes", holiday: false, ranges: [{ from: "08:30", to: "21:00" }], ...o });

test("hoy, con la sucursal y la hora sin ceros de más", () => {
  assert.equal(hoursText(day(), "Inventada A"), "Hoy TKL Inventada A abre de 8:30 a 21.");
  assert.equal(hoursText(day(), "TKL Inventada A"), "Hoy TKL Inventada A abre de 8:30 a 21.");
});

test("horario cortado: las dos franjas", () => {
  assert.equal(hoursText(day({ ranges: [{ from: "09:00", to: "13:00" }, { from: "16:30", to: "20:00" }] }), "Inventada A"), "Hoy TKL Inventada A abre de 9 a 13 y de 16:30 a 20.");
});

test("cerrado: se dice que no abre, sin inventar un horario", () => {
  assert.equal(hoursText(day({ ranges: [] }), "Inventada A"), "Hoy TKL Inventada A no abre.");
  assert.equal(hoursText(day({ when: "next", dayName: "domingo", ranges: [] }), "Inventada A"), "El domingo TKL Inventada A no abre.");
});

test("mañana y los días siguientes nombran el día", () => {
  assert.equal(hoursText(day({ when: "tomorrow", dayName: "miércoles" }), "Inventada A"), "Mañana, miércoles, TKL Inventada A abre de 8:30 a 21.");
  assert.equal(hoursText(day({ when: "next", dayName: "sábado", ranges: [{ from: "09:00", to: "13:00" }] }), "Inventada A"), "El sábado TKL Inventada A abre de 9 a 13.");
});

test("un feriado lo dice", () => {
  assert.equal(hoursText(day({ holiday: true, ranges: [{ from: "09:00", to: "13:00" }] }), "Inventada A"), "Hoy, feriado, TKL Inventada A abre de 9 a 13.");
  assert.equal(hoursText(day({ when: "tomorrow", dayName: "viernes", holiday: true, ranges: [] }), "Inventada A"), "Mañana, viernes, feriado, TKL Inventada A no abre.");
  assert.equal(hoursText(day({ when: "next", dayName: "viernes", holiday: true }), "Inventada A"), "El viernes, feriado, TKL Inventada A abre de 8:30 a 21.");
});

test("todo el día: las 24 horas", () => {
  assert.equal(hoursText(day({ ranges: [{ from: "00:00", to: "24:00" }] }), "Inventada A"), "Hoy TKL Inventada A abre las 24 horas.");
  // Hasta las 23:59 no es todo el día: se dice la hora cargada.
  assert.equal(hoursText(day({ ranges: [{ from: "00:00", to: "23:59" }] }), "Inventada A"), "Hoy TKL Inventada A abre de 0 a 23:59.");
});

test("hasta la medianoche", () => {
  assert.equal(hoursText(day({ ranges: [{ from: "08:00", to: "24:00" }] }), "Inventada A"), "Hoy TKL Inventada A abre de 8 a 24.");
});

test("varios días en una respuesta: una oración por día", () => {
  assert.equal(joinHoursTexts(["Hoy TKL Inventada A abre de 8 a 20.", "Mañana, miércoles, TKL Inventada A abre de 8 a 20."]), "Hoy TKL Inventada A abre de 8 a 20. Mañana, miércoles, TKL Inventada A abre de 8 a 20.");
});

test("si un texto nombra a la sucursal: sin mirar mayúsculas, acentos ni espacios de más", () => {
  for (const text of ["Hoy TKL Inventada A abre de 8 a 20.", "hoy tkl inventada a abre", "En TKL  Inventada A, de 8 a 20"]) assert.equal(namesBranch(text, "Inventada A"), true, text);
  assert.equal(namesBranch("Hoy TKL Depósito abre de 8 a 20.", "TKL Deposito"), true);
  for (const text of ["Hoy abrimos de 8 a 20.", "Hoy Inventada A abre de 8 a 20.", "Hoy TKL Inventada B abre de 8 a 20.", ""]) assert.equal(namesBranch(text, "Inventada A"), false, text);
});

test("nombrar otra sucursal no alcanza: ni una de nombre más largo que empieza igual, ni otra al lado", () => {
  const all = ["Centro", "Centro Norte", "Inventada B"];
  assert.equal(namesOnlyBranch("Hoy TKL Centro abre de 8 a 20.", "Centro", all), true);
  assert.equal(namesOnlyBranch("Hoy TKL Centro Norte abre de 8 a 20.", "Centro", all), false);
  assert.equal(namesOnlyBranch("Hoy TKL Centro y TKL Inventada B abren de 8 a 20.", "Centro", all), false);
  // "TKL Centro Norte" trae adentro "TKL Centro": para la de nombre largo eso no es otra sucursal.
  assert.equal(namesOnlyBranch("Hoy TKL Centro Norte abre de 8 a 20.", "Centro Norte", all), true);
  assert.equal(namesOnlyBranch("Hoy abrimos de 8 a 20.", "Centro", all), false);
});

const weekOf = (ranges: (i: number) => Array<[string, string]>, holiday = -1) => ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"]
  .map((dayName, i) => ({ when: "next" as const, dayName, holiday: i === holiday, ranges: ranges(i).map(([from, to]) => ({ from, to })) }));
test("las que sí abren ese día, juntando las del mismo horario (16/12)", () => {
  const r = (from: string, to: string) => [{ from, to }];
  assert.equal(openElsewhereText("CABA", [{ name: "TKL Tilo", ranges: r("09:00", "13:00") }]), "En CABA sí abre TKL Tilo, de 9 a 13.");
  assert.equal(openElsewhereText("CABA", [{ name: "TKL Ceibo", ranges: r("09:00", "13:00") }, { name: "TKL Sauce", ranges: r("00:00", "24:00") }, { name: "TKL Tilo", ranges: r("09:00", "13:00") }]), "En CABA sí abren TKL Ceibo y TKL Tilo, de 9 a 13; TKL Sauce, las 24 horas.");
  assert.equal(openElsewhereText("CABA", []), null);
});
test("la semana: junta los días seguidos con el mismo horario y dice cuáles no abre (16/12)", () => {
  assert.equal(hoursWeekText(weekOf((i) => (i < 5 ? [["08:00", "20:00"]] : i === 5 ? [["09:00", "13:00"]] : [])), "Inventada"), "TKL Inventada abre de lunes a viernes de 8 a 20 y los sábados de 9 a 13. Los domingos no abre.");
  assert.equal(hoursWeekText(weekOf(() => [["08:30", "20:30"]]).map((d, i) => (i === 3 ? { ...d, special: true as const } : d)), "Inventada"), null, "con un día especial no es la semana de siempre");
  assert.equal(hoursWeekText(weekOf(() => [["08:30", "20:30"]]), "Inventada"), "TKL Inventada abre todos los días de 8:30 a 20:30.");
  // Empiece por el día que empiece la lista, el orden es el de la semana.
  assert.equal(hoursWeekText(weekOf((i) => (i < 5 ? [["08:00", "20:00"]] : [])).reverse(), "Inventada"), "TKL Inventada abre de lunes a viernes de 8 a 20. Los sábados y domingos no abre.");
});
test("la semana con un feriado, con un día sin dato o sin ningún día abierto no la escribe el código", () => {
  assert.equal(hoursWeekText(weekOf(() => [["08:00", "20:00"]], 4), "Inventada"), null);
  assert.equal(hoursWeekText(weekOf(() => [["08:00", "20:00"]]).slice(1), "Inventada"), null);
  assert.equal(hoursWeekText(weekOf(() => []), "Inventada"), null);
});

console.log(`\n${passed} ok, ${failures.length} con error`);
if (failures.length > 0) process.exit(1);
