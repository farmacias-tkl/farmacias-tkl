/**
 * Reglas de texto de las compuertas: reclamo, urgente e insistiendo. PURO. Textos inventados.
 * Que dan lo mismo que el tablero se prueba aparte, contra una base local
 * (gates-equivalence.smoke.ts).
 *
 *   npx tsx src/lib/agent/core/text-rules.test.ts
 */
import assert from "node:assert/strict";
import { claimSignals, hasClaim, isInsisting, isUrgent, lastPublicReplyAt } from "./text-rules";
import type { MessageAuthor, SnapshotMessage } from "./types";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const T0 = new Date("2026-11-10T15:00:00.000Z").getTime();
let seq = 0;
const msg = (author: MessageAuthor, minute: number, text: string | null, extra: Partial<SnapshotMessage> = {}): SnapshotMessage =>
  ({ id: `m${++seq}`, author, isInternalNote: false, at: new Date(T0 + minute * 60_000), text, attachment: null, ...extra });
const c = (minute: number, text: string | null) => msg("customer", minute, text);

test("una consulta común no es un reclamo", () => {
  const s = claimSignals([c(0, "Hola, ¿a qué hora cierran hoy?"), c(1, "Gracias")]);
  assert.deepEqual(s, { board: [], legacy: [] });
  assert.equal(hasClaim(s), false);
});

test("la regla del tablero: un problema propio", () => {
  const s = claimSignals([c(0, "Me cobraron de más en la compra de ayer")]);
  assert.deepEqual(s.board, ["PRECIO"]);
  assert.equal(hasClaim(s), true);
});

test("la regla vieja ensancha: palabras de queja sueltas que el tablero ya no cuenta", () => {
  for (const text of ["¿Cuánto tarda el envío?", "Me dijeron que no tienen stock", "Quiero pedir una devolución", "En otro lado está más caro", "Mi obra social no lo cubre"]) {
    const s = claimSignals([c(0, text)]);
    assert.deepEqual(s.board, [], text);
    assert.equal(s.legacy.length > 0, true, text);
    assert.equal(hasClaim(s), true, text);
  }
});

test("mira todos los mensajes del cliente, no solo el último", () => {
  const s = claimSignals([c(0, "Esto es una vergüenza"), msg("operator", 1, "Disculpe"), c(2, "¿Tienen ibuprofeno?")]);
  assert.deepEqual(s.board, ["TRATO"]);
});

test("solo mira lo que escribió el cliente", () => {
  const s = claimSignals([msg("bot", 0, "Si tenés un reclamo, escribinos"), msg("operator", 1, "Hubo una demora, disculpe"), msg("agent", 2, "No hay stock"), c(3, "Dale, gracias")]);
  assert.deepEqual(s, { board: [], legacy: [] });
});

test("envío que no llegó (15/12): más objetos, y sin objeto si dice cuándo; una pregunta no es reclamo", () => {
  const board = (text: string) => claimSignals([c(0, text)]).board;
  // Los dos casos del 14/12.
  assert.deepEqual(board("no me llegaron las pastillas hoy"), ["ENVIO_NO_LLEGO"]);
  assert.deepEqual(board("no me llegaron hoy"), ["ENVIO_NO_LLEGO"]);
  for (const text of ["No me llegó la compra", "no llegaron los pañales", "todavía no llegó lo que pedí", "no me llegó el paquete", "no llegaron las ampollas", "no me llegaron las cajas",
    "no me llegó todavía", "Ayer no llegó", "aún no me llegaron", "no llegó nunca", "hoy no me llegó"]) assert.deepEqual(board(text), ["ENVIO_NO_LLEGO"], text);
  // Una pregunta, o lo que no dice ni qué ni cuándo, no marca.
  for (const text of ["¿no les llegó el pedido?", "¿todavía no llegó?", "no me llegó", "no llegaron"]) assert.deepEqual(board(text), [], text);
  // La confirmación de la tienda online sigue siendo lo suyo.
  assert.deepEqual(board("no me llegó el mail de confirmación"), ["WEB_SIN_CONFIRMACION"]);
  assert.deepEqual(board("todavía no me llegó el mail"), ["WEB_SIN_CONFIRMACION"]);
  // La factura o una devolución que no llegó tienen su motivo: no suman envío.
  assert.deepEqual([board("Todavía no me llegó la factura"), board("no me llegó la devolución todavía")], [["FACTURA"], ["PAGO"]]);
});

test("\"nunca me llegó\" (15/12): con \"me\" o \"nos\" en el medio y en plural, con el objeto y las mismas exclusiones", () => {
  const board = (text: string) => claimSignals([c(0, text)]).board;
  for (const text of ["nunca me llegó el pedido", "el pedido nunca me llegó", "nunca nos llegaron los medicamentos", "Nunca me llego la compra", "el envío nunca nos llegó",
    "nunca llegaron las pastillas", "Compré en la tienda online y el pedido nunca me llegó", "nunca vino el pedido"]) assert.deepEqual(board(text), ["ENVIO_NO_LLEGO"], text);
  // Sin decir qué, no marca; y el mail o la confirmación siguen siendo lo suyo.
  for (const text of ["nunca me llegó", "nunca nos llegaron", "nunca me llegó a pasar", "nuncame llegó el pedido", "nunca menos llegó el pedido",
    // "Nunca me vino" no entra: puede no ser un envío.
    "Tomo las pastillas y nunca me vino la regla"]) assert.deepEqual(board(text), [], text);
  assert.deepEqual(board("el mail del pedido nunca me llegó"), ["WEB_SIN_CONFIRMACION"]);
  assert.deepEqual(board("la confirmación del pedido nunca me llegó"), ["WEB_SIN_CONFIRMACION"]);
  assert.deepEqual(board("nunca me llegó el número de pedido"), []);
});

test("\"no me llegó nada\" solo no alcanza; con envío a domicilio elegido en otro mensaje, sí", () => {
  assert.deepEqual(claimSignals([c(0, "No me llegó nada")]).board, []);
  assert.deepEqual(claimSignals([c(0, "A mi domicilio"), c(30, "No me llegó nada")]).board, ["ENVIO_NO_LLEGO"]);
  // El orden de los dos mensajes no importa: el tablero tampoco lo mira.
  assert.deepEqual(claimSignals([c(0, "Todavía no llegó"), c(30, "A mi domicilio")]).board, ["ENVIO_NO_LLEGO"]);
  // La opción del menú tiene que ser el mensaje entero.
  assert.deepEqual(claimSignals([c(0, "Lo quiero a mi domicilio"), c(30, "No me llegó nada")]).board, []);
});

test("con un reclamo de confirmación de la tienda online, \"no me llegó nada\" no suma envío", () => {
  const s = claimSignals([c(0, "A mi domicilio"), c(5, "No me llegó nada"), c(6, "No me llegó el mail de confirmación")]);
  assert.deepEqual(s.board, ["WEB_SIN_CONFIRMACION"]);
});

test("`none` descarta en el mismo mensaje", () => {
  assert.deepEqual(claimSignals([c(0, "Perdón, me había equivocado de sucursal")]).board, []);
  // La regla vieja no tenía esa excepción: la compuerta amplia deriva igual.
  assert.deepEqual(claimSignals([c(0, "Perdón, me había equivocado de sucursal")]).legacy, ["INCORRECTO_SUELTO"]);
  assert.deepEqual(claimSignals([c(0, "Me mandaron el producto equivocado")]).board, ["INCORRECTO"]);
  assert.deepEqual(claimSignals([c(0, "Estaba equivocado yo")]).legacy, ["INCORRECTO_SUELTO"]);
});

test("un mensaje sin texto no rompe", () => {
  assert.deepEqual(claimSignals([c(0, null), c(1, "")]), { board: [], legacy: [] });
  assert.equal(isUrgent([c(0, null)]), false);
});

test("urgente: en un mensaje del cliente posterior a la última respuesta pública", () => {
  assert.equal(isUrgent([c(0, "Es urgente por favor")]), true);
  assert.equal(isUrgent([c(0, "Es urgente por favor"), msg("operator", 5, "Ya lo veo")]), false);
  assert.equal(isUrgent([c(0, "Es urgente"), msg("operator", 5, "Ya lo veo"), c(6, "Gracias")]), false);
  assert.equal(isUrgent([c(0, "Hola"), msg("operator", 5, "Ya lo veo"), c(6, "Lo necesito ya")]), true);
  // "¿Hay alguien?" es una insistencia, no una urgencia (Dirección/Supervisión, 14/12).
  assert.equal(isUrgent([c(0, "Hola"), msg("operator", 5, "Ya lo veo"), c(6, "¿Hay alguien?")]), false);
});

test("urgente: solo corta la respuesta pública de un operador; ni una nota interna ni una respuesta del agente", () => {
  assert.equal(isUrgent([c(0, "Es urgente"), msg("operator", 5, "nota", { isInternalNote: true })]), true);
  assert.equal(isUrgent([c(0, "Es urgente"), msg("agent", 5, "Te paso con una persona"), c(6, "Hola")]), true);
  assert.equal(isUrgent([c(0, "Es urgente"), msg("bot", 5, "Elegí una opción")]), true);
});

test("urgente: a la misma hora que la respuesta no es posterior", () => {
  assert.equal(isUrgent([msg("operator", 5, "Ya lo veo"), c(5, "Es urgente")]), false);
});

test("insistiendo: dos mensajes separados por MÁS de diez minutos después del cierre del menú", () => {
  const closing = msg("bot", 0, "✅ ¡Listo! Ya te atiende una persona");
  assert.equal(isInsisting([c(-5, "Hola"), closing, c(1, "Hola?"), c(12, "Sigo acá")]), true);
  // Exactamente diez minutos no alcanza.
  assert.equal(isInsisting([closing, c(1, "Hola?"), c(11, "Sigo acá")]), false);
  // Un solo mensaje después del cierre.
  assert.equal(isInsisting([c(-30, "Hola"), closing, c(12, "Sigo acá")]), false);
  // Sin cierre del menú no hay insistencia.
  assert.equal(isInsisting([c(1, "Hola?"), c(30, "Sigo acá")]), false);
});

test("insistiendo: un operador que responde en el medio corta la cuenta", () => {
  const closing = msg("bot", 0, "✅ ¡Listo! Ya te atiende una persona");
  assert.equal(isInsisting([closing, c(1, "Hola?"), msg("operator", 5, "Ya lo veo"), c(20, "Gracias")]), false);
  assert.equal(isInsisting([closing, c(1, "Hola?"), msg("operator", 5, "Ya lo veo"), c(6, "Dale"), c(20, "¿Y?")]), true);
  assert.equal(isInsisting([closing, c(1, "Hola?"), msg("operator", 5, "nota", { isInternalNote: true }), c(20, "¿Y?")]), true);
});

test("insistiendo: una respuesta del agente en el medio no corta la cuenta", () => {
  const closing = msg("bot", 0, "✅ ¡Listo! Ya te atiende una persona");
  assert.equal(isInsisting([closing, c(1, "Hola?"), msg("agent", 5, "Ya te atiende una persona"), c(20, "¿Y?")]), true);
});

test("insistiendo: cuenta desde el PRIMER cierre del menú, y el cierre es por cómo empieza el mensaje", () => {
  const first = msg("bot", 0, "✅ ¡Listo! Ya te atiende una persona");
  const second = msg("bot", 30, "✅ ¡Listo! Ya te atiende una persona");
  assert.equal(isInsisting([first, c(1, "Hola?"), c(20, "¿Y?"), second]), true);
  assert.equal(isInsisting([msg("bot", 0, "Perfecto. ✅ ¡Listo!"), c(1, "Hola?"), c(20, "¿Y?")]), false);
  assert.equal(isInsisting([msg("operator", 0, "✅ ¡Listo! queda anotado"), c(1, "Hola?"), c(20, "¿Y?")]), false);
});

test("la última respuesta pública", () => {
  assert.equal(lastPublicReplyAt([c(0, "Hola")]), null);
  const at = lastPublicReplyAt([msg("operator", 3, "a"), msg("agent", 7, "b"), msg("operator", 9, "nota", { isInternalNote: true }), msg("bot", 10, "menú")]);
  assert.equal(at?.getTime(), T0 + 3 * 60_000);
});

console.log(`\ntext-rules: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
