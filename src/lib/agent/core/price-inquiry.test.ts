/**
 * La consulta de precio (Probar 17/12, caso 4): qué se lee y qué se repite. Datos inventados.
 *
 *   npx tsx src/lib/agent/core/price-inquiry.test.ts
 */
import assert from "node:assert/strict";
import { priceToPersonText, productSaid, readPriceTurn } from "./price-inquiry";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
const read = (text: string, answering = false) => readPriceTurn(text, text, answering);

test("la misma consulta escrita distinto se lee igual", () => {
  for (const text of ["cuanto sale el jarabe inventado?", "¿Cuánto cuesta el jarabe inventado?", "que precio tiene el jarabe inventado", "Precio del jarabe inventado?", "a cuanto esta el jarabe inventado?", "jarabe inventado, qué sale?", "Necesito el presupuesto del jarabe inventado"]) {
    assert.deepEqual(read(text), { bare: false, product: "Jarabe inventado" }, text);
  }
});
test("un pedido o una reserva que nombra el precio no es una consulta de precio (revisión de Codex)", () => {
  for (const text of ["¿Me reservás el jarabe inventado al precio publicado?", "Quiero comprar el jarabe al precio publicado", "Mandame dos jarabes inventados al mismo precio de siempre", "Lo llevo a ese precio"]) assert.equal(read(text), null, text);
});
test("un reclamo por un precio no es una consulta de precio (revisión de Codex)", () => {
  for (const text of ["Necesito que revisen el precio mal cobrado", "Me cobraron otro precio", "El precio estaba mal, quiero que me devuelvan la diferencia", "me cobraron de más, cuánto sale en realidad?"]) assert.equal(read(text), null, text);
});
test("lo que contesta a «¿de qué producto?» se repite solo si es un nombre de producto: nada que hable de una persona (revisión de Codex)", () => {
  assert.deepEqual(read("jarabe inventado 600", true), { bare: false, product: "Jarabe inventado 600" });
  for (const text of ["Mi hija se llama Alma Ficticia", "es para mi mamá", "soy Juan Inventado", "me llamo Alma", "vivo en Villa Ficticia", "tengo 40 años"]) assert.equal(read(text, true)?.product ?? null, null, text);
  for (const text of ["Mi hija se llama Alma Ficticia", "Soy Juan Inventado", "Para mi mamá"]) assert.equal(productSaid(text), null, text);
});
test("el texto: en horario, fuera de horario con el aviso completo una vez, y después cuándo se le responde", () => {
  assert.equal(priceToPersonText("Jarabe inventado", { kind: "open" }, false), "Un compañero te confirma el precio de Jarabe inventado en breve.");
  assert.equal(priceToPersonText("Jarabe inventado", { kind: "closed", resumes: "mañana a las 9" }, false),
    "Un compañero te confirma el precio de Jarabe inventado. En este momento no estamos atendiendo por este chat. Retomamos mañana a las 9. Dejanos tu consulta o tu pedido y te respondemos apenas volvamos.");
  assert.equal(priceToPersonText(null, { kind: "closed", resumes: "mañana a las 9" }, true), "Un compañero te confirma el precio. Te respondemos mañana desde las 9.");
  assert.equal(priceToPersonText(null, { kind: "unknown" }, false), "Un compañero te confirma el precio.");
});

console.log(`\nagent/core/price-inquiry: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
