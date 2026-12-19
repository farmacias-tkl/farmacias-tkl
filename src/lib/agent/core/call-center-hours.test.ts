/**
 * Los textos del horario del Call Center. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/core/call-center-hours.test.ts
 */
import assert from "node:assert/strict";
import { chatDayText, chatWeekText, closedWaitText, isOpenAt, nextOpening, orderHoursText, openNowText, outOfHoursText, resumesAfterNoShippingDay, resumesText, OUT_OF_HOURS_PREFIX, type CallCenterDay } from "./call-center-hours";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const WEEKDAY = [{ from: "09:00", to: "19:00" }];
const SATURDAY = [{ from: "08:00", to: "13:00" }];
const NAMES = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"];
/** Siete días desde ese día de la semana (1 = lunes). `holidays`: en qué lugares cae un feriado. */
const days = (first: number, holidays: number[] = [], unknown: number[] = []): CallCenterDay[] =>
  Array.from({ length: 7 }, (_, offset) => {
    const dia = ((first - 1 + offset) % 7) + 1;
    const holiday = holidays.includes(offset);
    return { offset, date: `2026-12-${String(14 + offset).padStart(2, "0")}`, dayName: NAMES[dia - 1], holiday, ranges: unknown.includes(offset) ? null : holiday || dia === 7 ? [] : dia === 6 ? SATURDAY : WEEKDAY };
  });
const WEEK = [1, 2, 3, 4, 5].map((dia) => ({ dia, ranges: WEEKDAY })).concat([{ dia: 6, ranges: SATURDAY }, { dia: 7, ranges: [] }, { dia: 8, ranges: [] }]);

test("el horario de un día: hoy, mañana, otro día, cerrado y feriado", () => {
  const [mon, tue, , , , sat, sun] = days(1);
  assert.equal(chatDayText(mon), "Hoy atendemos por este chat de 9 a 19.");
  assert.equal(chatDayText(tue), "Mañana, martes, atendemos por este chat de 9 a 19.");
  assert.equal(chatDayText(sat), "El sábado atendemos por este chat de 8 a 13.");
  assert.equal(chatDayText(sun), "El domingo no atendemos por este chat.");
  assert.equal(chatDayText(days(1, [0])[0]), "Hoy, feriado, no atendemos por este chat.");
  assert.equal(chatDayText({ ...mon, ranges: [{ from: "09:30", to: "13:00" }, { from: "16:00", to: "20:30" }] }), "Hoy atendemos por este chat de 9:30 a 13 y de 16 a 20:30.");
  // Sin dato de ese día no hay oración.
  assert.equal(chatDayText({ ...mon, ranges: null }), null);
});

test("17/12 · el aviso de fuera de horario suma los envíos y las sucursales abiertas, solo si corresponde", () => {
  // Retoma el día después de un domingo o de un feriado.
  assert.equal(resumesAfterNoShippingDay(days(6), "15:00", false), true);
  assert.equal(resumesAfterNoShippingDay(days(7), "10:00", false), true);
  assert.equal(resumesAfterNoShippingDay(days(3, [0]), "10:00", false), true);
  assert.equal(resumesAfterNoShippingDay(days(2), "20:30", false), false);
  // El mismo lunes temprano, y un día común temprano con feriado o sin feriado la víspera.
  assert.deepEqual([resumesAfterNoShippingDay(days(1), "08:00", false), resumesAfterNoShippingDay(days(3), "08:00", true), resumesAfterNoShippingDay(days(3), "08:00", false)], [true, true, false]);
  // No se sabe cuándo retoma.
  assert.equal(resumesAfterNoShippingDay(days(6, [], [1]), "15:00", false), false);
  assert.equal(openNowText([]), null);
  assert.equal(openNowText([{ name: "Inventada A", until: "20:00" }]), "Si lo necesitás hoy, ahora está abierta: TKL Inventada A (hasta las 20).");
  assert.equal(openNowText([{ name: "Inventada A", until: "20:00" }, { name: "TKL Inventada B", until: "20:30" }]), "Si lo necesitás hoy, ahora están abiertas: TKL Inventada A (hasta las 20), TKL Inventada B (hasta las 20:30).");
});

test("el horario de la semana junta los días seguidos con el mismo horario", () => {
  assert.equal(chatWeekText(WEEK), "Por este chat atendemos de lunes a viernes de 9 a 19 y los sábados de 8 a 13. Los domingos y feriados no atendemos.");
  const every = [1, 2, 3, 4, 5, 6, 7].map((dia) => ({ dia, ranges: WEEKDAY }));
  assert.equal(chatWeekText(every), "Por este chat atendemos de lunes a domingo de 9 a 19.");
  assert.equal(chatWeekText([...every, { dia: 8, ranges: SATURDAY }]), "Por este chat atendemos de lunes a domingo de 9 a 19 y los feriados de 8 a 13.");
  const split = WEEK.map((r) => (r.dia === 3 ? { dia: 3, ranges: [] } : r));
  assert.equal(chatWeekText(split), "Por este chat atendemos lunes y martes de 9 a 19, jueves y viernes de 9 a 19 y los sábados de 8 a 13. Los miércoles, domingos y feriados no atendemos.");
  // Si falta un día de la semana, no se arma: no se inventa. Sin la fila de los feriados, no se los nombra.
  assert.equal(chatWeekText(WEEK.filter((r) => r.dia !== 4)), null);
  assert.equal(chatWeekText(WEEK.filter((r) => r.dia !== 8)), "Por este chat atendemos de lunes a viernes de 9 a 19 y los sábados de 8 a 13. Los domingos no atendemos.");
  assert.equal(chatWeekText([]), null);
});

test("abierto o cerrado a una hora", () => {
  assert.deepEqual([isOpenAt(WEEKDAY, "08:59"), isOpenAt(WEEKDAY, "09:00"), isOpenAt(WEEKDAY, "18:59"), isOpenAt(WEEKDAY, "19:00"), isOpenAt([], "10:00")], [false, true, true, false, false]);
});

test("cuándo retoma: hoy más tarde, mañana, o el próximo día que atiende", () => {
  assert.equal(resumesText(days(2), "08:10"), "hoy a las 9");
  assert.equal(resumesText(days(2), "20:30"), "mañana a las 9");
  assert.equal(resumesText(days(5), "19:30"), "mañana a las 8");
  // Sábado a la tarde: el domingo no atiende.
  assert.equal(resumesText(days(6), "15:00"), "el lunes a las 9");
  assert.equal(resumesText(days(7), "11:00"), "mañana a las 9");
  // Jueves a la noche con el viernes feriado: el sábado.
  assert.equal(resumesText(days(4, [1]), "20:00"), "el sábado a las 8");
  // Si el día que seguiría no tiene dato, no se dice nada: no se saltea un día desconocido.
  assert.equal(resumesText(days(2, [], [1]), "20:30"), null);
  // Ningún día de los próximos atiende.
  assert.equal(resumesText(days(1).map((d) => ({ ...d, ranges: [] })), "10:00"), null);
});

test("precisión de Dirección · un aviso que promete una respuesta inmediata, con el chat cerrado dice cuándo se retoma", () => {
  const soon = "Un compañero del equipo te confirma en breve.", brief = "Vamos a revisar y te respondemos a la brevedad.";
  // Atendiendo, queda como está.
  assert.equal(closedWaitText(soon, { days: days(2), time: "10:00" }), soon);
  // Cerrado: de noche, un sábado a la tarde, un domingo.
  assert.equal(closedWaitText(soon, { days: days(2), time: "20:30" }), "Un compañero del equipo te confirma apenas retomemos, mañana a las 9.");
  assert.equal(closedWaitText(brief, { days: days(6), time: "15:00" }), "Vamos a revisar y te respondemos apenas retomemos, el lunes a las 9.");
  assert.equal(closedWaitText(soon, { days: days(7), time: "11:00" }), "Un compañero del equipo te confirma apenas retomemos, mañana a las 9.");
  // Antes de abrir: hoy mismo.
  assert.equal(closedWaitText(soon, { days: days(2), time: "08:10" }), "Un compañero del equipo te confirma apenas retomemos, hoy a las 9.");
  // Cerrado y sin el dato de cuándo se retoma: ni la promesa ni una hora.
  assert.equal(closedWaitText(soon, { days: days(2, [], [1]), time: "20:30" }), "Un compañero del equipo te confirma.");
  assert.equal(closedWaitText(brief, { days: days(2, [], [1]), time: "20:30" }), "Vamos a revisar y te respondemos.");
  // Sin la hoja, o sin el dato de hoy, no se sabe si está atendiendo: queda como está.
  assert.equal(closedWaitText(soon, null), soon);
  assert.equal(closedWaitText(soon, { days: days(2, [], [0]), time: "20:30" }), soon);
  // Un texto que no promete nada no cambia.
  assert.equal(closedWaitText("¿Me pasás el comprobante del pago?", { days: days(2), time: "20:30" }), "¿Me pasás el comprobante del pago?");
});

test("los avisos", () => {
  assert.equal(outOfHoursText("mañana a las 9"), "En este momento no estamos atendiendo por este chat. Retomamos mañana a las 9. Dejanos tu consulta o tu pedido y te respondemos apenas volvamos.");
  assert.ok(outOfHoursText("hoy a las 9").startsWith(OUT_OF_HOURS_PREFIX));
  // Después del cierre de pedidos del día; antes de que abran, solo el horario (el local puede estar cerrado, y se toman hoy).
  assert.equal(orderHoursText("Inventada B", [{ from: "09:30", to: "18:00" }], "18:30"), "Los pedidos para TKL Inventada B se toman de 9:30 a 18. Podés comprar en la sucursal, o lo tomamos cuando vuelva a abrir el sector de pedidos.");
  // Con el local ya cerrado no se lo manda a comprar ahí (un 24/12 que cierra a las 13).
  assert.equal(orderHoursText("Inventada B", [{ from: "09:30", to: "18:00" }], "18:30", false), "Los pedidos para TKL Inventada B se toman de 9:30 a 18. Lo tomamos cuando vuelva a abrir el sector de pedidos.");
  assert.equal(orderHoursText("Inventada B", [{ from: "09:30", to: "18:00" }], "09:05"), "Los pedidos para TKL Inventada B se toman de 9:30 a 18.");
  // La próxima apertura, con su fecha: sirve para saber si un aviso anterior es del mismo cierre.
  assert.deepEqual(nextOpening(days(6), "15:00"), { date: "2026-12-16", from: "09:00", offset: 2, dayName: "lunes" });
  assert.equal(nextOpening(days(2, [], [1]), "20:30"), null);
});

console.log(`\ncall-center-hours: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
