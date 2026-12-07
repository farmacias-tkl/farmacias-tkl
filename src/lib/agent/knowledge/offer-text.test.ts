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

const [a, b] = sampleContent().promociones;

test("producto, oferta y canal, y siempre la aclaración del precio final", () => {
  assert.equal(promotionOfferText(a), "Crema Inventada 50 g: 2x1. En sucursales y en la tienda online. El precio final lo confirma el operador.");
  assert.equal(promotionOfferText({ ...a, canal: "tiendas" }), "Crema Inventada 50 g: 2x1. En sucursales. El precio final lo confirma el operador.");
});

test("las condiciones van antes de la aclaración; no se duplica el punto final", () => {
  assert.equal(promotionOfferText(b), "Shampoo Inventado 400 ml: 30%. Exclusivo en la tienda online. Hasta 2 unidades. El precio final lo confirma el operador.");
  assert.equal(promotionOfferText({ ...b, condiciones: "Hasta 2 unidades." }), promotionOfferText(b));
});

test("ni las fechas, ni el EAN, ni los equivalentes entran en el texto", () => {
  const text = promotionOfferText(a);
  for (const hidden of [a.ean!, a.desde, a.hasta, ...a.equivaleA]) assert.equal(text.includes(hidden), false, hidden);
  assert.ok(text.endsWith(PRICE_DISCLAIMER));
});

console.log(`\nagent/knowledge/offer-text: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
