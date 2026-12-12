/**
 * Texto de una oferta. PURO. Productos y ofertas inventados.
 *
 *   npx tsx src/lib/agent/knowledge/offer-text.test.ts
 */
import assert from "node:assert/strict";
import { sampleContent } from "./fixture";
import { PRICE_DISCLAIMER, promotionOfferText } from "./offer-text";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

// a: todo diciembre, en sucursales y online. b: del 10 al 20 de diciembre, solo online, con condiciones.
const [a, b] = sampleContent().promociones;
/** Martes 15/12/2026, 12:00 de Argentina. */
const DEC_15 = new Date("2026-12-15T15:00:00.000Z");
const DISCLAIMER = "El precio final te lo confirmamos al armar el pedido.";

test("vale todo el mes: 'Este mes', producto, oferta y canal, y siempre la aclaración del precio final", () => {
  assert.equal(PRICE_DISCLAIMER, DISCLAIMER);
  assert.equal(promotionOfferText(a, DEC_15), `Este mes Crema Inventada 50 g está 2x1 en nuestras sucursales y en la tienda online. ${DISCLAIMER}`);
  assert.equal(promotionOfferText({ ...a, canal: "tiendas" }, DEC_15), `Este mes Crema Inventada 50 g está 2x1 en nuestras sucursales. ${DISCLAIMER}`);
  assert.equal(promotionOfferText({ ...a, canal: "online" }, DEC_15), `Este mes Crema Inventada 50 g está 2x1 en nuestra tienda online. ${DISCLAIMER}`);
});

test("no cubre el mes entero: 'Hasta el dd/mm' en lugar de 'Este mes'", () => {
  assert.equal(promotionOfferText({ ...b, condiciones: null }, DEC_15), `Hasta el 20/12 Shampoo Inventado 400 ml está 30% en nuestra tienda online. ${DISCLAIMER}`);
  // Empieza después del día 1, aunque llegue a fin de mes.
  assert.ok(promotionOfferText({ ...a, desde: "2026-12-02" }, DEC_15).startsWith("Hasta el 31/12 Crema Inventada"));
  // Termina un día antes de fin de mes.
  assert.ok(promotionOfferText({ ...a, hasta: "2026-12-30" }, DEC_15).startsWith("Hasta el 30/12 Crema Inventada"));
  // Empezó antes y sigue después: cubre el mes.
  assert.ok(promotionOfferText({ ...a, desde: "2026-11-15", hasta: "2027-01-15" }, DEC_15).startsWith("Este mes Crema Inventada"));
});

test("el mes es el del día en que se ofrece, en hora de Argentina", () => {
  const twoMonths = { ...a, desde: "2026-12-01", hasta: "2027-01-15" };
  assert.ok(promotionOfferText(twoMonths, DEC_15).startsWith("Este mes "));
  // 31/12 a las 23:30 de Argentina todavía es diciembre; media hora después es enero, que no cubre entero.
  assert.ok(promotionOfferText(twoMonths, new Date("2027-01-01T02:30:00.000Z")).startsWith("Este mes "));
  assert.ok(promotionOfferText(twoMonths, new Date("2027-01-01T03:00:00.000Z")).startsWith("Hasta el 15/01 "));
  // Febrero: el último día es el 28.
  assert.ok(promotionOfferText({ ...a, desde: "2027-02-01", hasta: "2027-02-28" }, new Date("2027-02-10T15:00:00.000Z")).startsWith("Este mes "));
  assert.ok(promotionOfferText({ ...a, desde: "2027-02-01", hasta: "2027-02-27" }, new Date("2027-02-10T15:00:00.000Z")).startsWith("Hasta el 27/02 "));
});

test("las condiciones van antes de la aclaración; no se duplica el punto final", () => {
  assert.equal(promotionOfferText(b, DEC_15), `Hasta el 20/12 Shampoo Inventado 400 ml está 30% en nuestra tienda online. Hasta 2 unidades. ${DISCLAIMER}`);
  assert.equal(promotionOfferText({ ...b, condiciones: "Hasta 2 unidades." }, DEC_15), promotionOfferText(b, DEC_15));
});

test("un punto al final del producto o de la oferta no corta la frase", () => {
  assert.equal(promotionOfferText({ ...a, producto: "Crema Inventada 50 g.", oferta: "2x1. ", canal: "tiendas" }, DEC_15), `Este mes Crema Inventada 50 g está 2x1 en nuestras sucursales. ${DISCLAIMER}`);
});

test("ni el EAN, ni la fecha de inicio, ni los equivalentes entran en el texto", () => {
  const text = promotionOfferText(a, DEC_15);
  for (const hidden of [a.ean!, a.desde, a.hasta, ...a.equivaleA]) assert.equal(text.includes(hidden), false, hidden);
  assert.ok(text.endsWith(PRICE_DISCLAIMER));
});

test("dos ofertas juntas entran en un mensaje", () => {
  const two = [promotionOfferText({ ...a, producto: "Crema Ficticia 50 g", oferta: "35%" }, DEC_15), promotionOfferText(a, DEC_15)].join("\n\n");
  assert.ok(two.length > 250 && two.length <= 600, String(two.length));
});

console.log(`\nagent/knowledge/offer-text: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
