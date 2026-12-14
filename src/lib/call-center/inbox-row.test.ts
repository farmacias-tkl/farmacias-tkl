/**
 * Vista previa y espera de las filas de la bandeja. PURO. Textos inventados.
 *
 *   npx tsx src/lib/call-center/inbox-row.test.ts
 */
import assert from "node:assert/strict";
import { PREVIEW_MAX_CHARS, previewText, rowWait } from "./inbox-row";
import type { WaitContext } from "./metrics/wait-level";
import type { MinuteRange } from "./metrics/business-time";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

// Horario público de 09:00 a 18:00 de Buenos Aires, todos los días.
const pub = (): readonly MinuteRange[] => [{ from: 9 * 60, to: 18 * 60 }];
const ctx: WaitContext = { pub, ops: pub, goalMinutes: 15, criticalMinutes: 60 };
// 15:00 de Buenos Aires = 18:00 UTC.
const NOW = new Date("2026-03-10T18:00:00.000Z");
const minAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const waiting = (m: number, o: Partial<Parameters<typeof rowWait>[0]> = {}) =>
  rowWait({ waitStart: minAgo(m), lastCustomerAt: minAgo(m), hasHumanResponse: true, botExitAt: null, ...o }, NOW, ctx);

test("vista previa: una línea, con quién escribió", () => {
  assert.deepEqual(previewText({ author: "CUSTOMER", body: "hola\n\n  quería   consultar" }), { who: "Cliente", text: "hola quería consultar" });
  assert.deepEqual(previewText({ author: "OPERATOR", body: "ya te paso" }), { who: "Operador", text: "ya te paso" });
  assert.deepEqual(previewText({ author: "BOT", body: "menú" }), { who: "Bot", text: "menú" });
});

test("vista previa: sin texto es un adjunto; sin mensajes no hay", () => {
  assert.deepEqual(previewText({ author: "CUSTOMER", body: null }), { who: "Cliente", text: "Adjunto" });
  assert.deepEqual(previewText({ author: "CUSTOMER", body: "   " }), { who: "Cliente", text: "Adjunto" });
  assert.equal(previewText(null), null);
});

test("vista previa: se corta con puntos suspensivos", () => {
  const p = previewText({ author: "CUSTOMER", body: "a".repeat(500) });
  assert.equal(p?.text.length, PREVIEW_MAX_CHARS + 1);
  assert.ok(p?.text.endsWith("…"));
  assert.equal(previewText({ author: "CUSTOMER", body: "a".repeat(PREVIEW_MAX_CHARS) })?.text.length, PREVIEW_MAX_CHARS);
});

test("sin mensaje del cliente pendiente no hay espera", () => {
  assert.equal(rowWait({ waitStart: null, lastCustomerAt: minAgo(5), hasHumanResponse: true, botExitAt: null }, NOW, ctx), null);
});

test("semáforo con los umbrales de la configuración", () => {
  assert.equal(waiting(10)?.level, "EN_PLAZO");
  assert.equal(waiting(15)?.level, "EN_PLAZO");
  assert.equal(waiting(16)?.level, "DEMORADO");
  assert.equal(waiting(60)?.level, "DEMORADO");
  assert.equal(waiting(61)?.level, "CRITICO");
  assert.equal(waiting(61)?.minutes, 61);
  assert.equal(waiting(61)?.paused, false);
});

test("otra configuración, otros umbrales", () => {
  const r = rowWait({ waitStart: minAgo(40), lastCustomerAt: minAgo(40), hasHumanResponse: true, botExitAt: null }, NOW, { ...ctx, goalMinutes: 45, criticalMinutes: 120 });
  assert.equal(r?.level, "EN_PLAZO");
});

test("sin primera respuesta el reloj corre desde la salida del bot", () => {
  // Escribió hace 90 min y el bot lo derivó hace 10: en plazo, aunque espera hace 90.
  const r = waiting(90, { hasHumanResponse: false, botExitAt: minAgo(10) });
  assert.equal(r?.level, "EN_PLAZO");
  // El número sale del mismo inicio que el color: 10 minutos, no 90.
  assert.equal(r?.minutes, 10);
});

test("26 min con el bot y 12 esperando a un operador: dice 12 min, en plazo", () => {
  // Escribió hace 38 min, estuvo 26 con el bot y salió hace 12. Antes mostraba el total con el color de los 12.
  const r = waiting(38, { hasHumanResponse: false, botExitAt: minAgo(12) });
  assert.deepEqual(r, { minutes: 12, level: "EN_PLAZO", paused: false, windowClosed: false });
  // El número y el color cambian juntos: a los 16 minutos de la salida del bot, demora.
  assert.deepEqual(waiting(42, { hasHumanResponse: false, botExitAt: minAgo(16) }), { minutes: 16, level: "DEMORADO", paused: false, windowClosed: false });
});

test("todavía en el bot (sin salida registrada): número y color desde el primer mensaje", () => {
  assert.deepEqual(waiting(26, { hasHumanResponse: false, botExitAt: null }), { minutes: 26, level: "DEMORADO", paused: false, windowClosed: false });
});

test("esperando una nueva respuesta: desde el primer mensaje sin responder, no desde la salida del bot", () => {
  const r = waiting(20, { hasHumanResponse: true, botExitAt: minAgo(500) });
  assert.deepEqual([r?.minutes, r?.level], [20, "DEMORADO"]);
});

test("fuera de horario el reloj no corre y se avisa", () => {
  // 23:00 de Buenos Aires; el cliente escribió a las 22:00.
  const night = new Date("2026-03-11T02:00:00.000Z");
  const r = rowWait({ waitStart: new Date(night.getTime() - 3_600_000), lastCustomerAt: new Date(night.getTime() - 3_600_000), hasHumanResponse: true, botExitAt: null }, night, ctx);
  assert.deepEqual(r, { minutes: 60, level: "EN_PLAZO", paused: true, windowClosed: false });
});

test("lo acumulado en horario se conserva al cerrar", () => {
  // Escribió a las 16:30; son las 23:00: 90 minutos hábiles, crítico y en pausa.
  const night = new Date("2026-03-11T02:00:00.000Z");
  const start = new Date("2026-03-10T19:30:00.000Z");
  const r = rowWait({ waitStart: start, lastCustomerAt: start, hasHumanResponse: true, botExitAt: null }, night, ctx);
  assert.equal(r?.level, "CRITICO");
  assert.equal(r?.paused, true);
});

test("ventana de WhatsApp cerrada: crítico aunque el reloj hábil sume poco", () => {
  const sinHorario: WaitContext = { ...ctx, pub: () => [] };
  const r = rowWait({ waitStart: minAgo(25 * 60), lastCustomerAt: minAgo(25 * 60), hasHumanResponse: true, botExitAt: null }, NOW, sinHorario);
  assert.equal(r?.level, "CRITICO");
  assert.equal(r?.windowClosed, true);
});

test("sin configuración vigente: hay espera pero no semáforo, salvo ventana cerrada", () => {
  const r = rowWait({ waitStart: minAgo(200), lastCustomerAt: minAgo(200), hasHumanResponse: true, botExitAt: null }, NOW, null);
  assert.deepEqual(r, { minutes: 200, level: null, paused: false, windowClosed: false });
  assert.equal(rowWait({ waitStart: minAgo(30 * 60), lastCustomerAt: minAgo(30 * 60), hasHumanResponse: true, botExitAt: null }, NOW, null)?.level, "CRITICO");
});

console.log(`\ninbox-row: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
