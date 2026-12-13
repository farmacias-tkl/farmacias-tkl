/**
 * Promociones superpuestas del mismo producto y canal (revisión del 13/12, M7). PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/knowledge/promo-overlap.test.ts
 */
import assert from "node:assert/strict";
import { overlappingPromotions } from "./promo-overlap";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
type Promo = Parameters<typeof overlappingPromotions>[0][number];
const promo = (id: string, change: Partial<Promo> = {}): Promo => ({ id, ean: null, producto: "Crema Inventada 200 ml", canal: "ambos", desde: "2026-12-01", hasta: "2026-12-31", ...change });

test("dos promociones del mismo producto, con fechas que se pisan y un canal en común, se superponen", () => {
  assert.deepEqual(overlappingPromotions([promo("P1"), promo("P2")]), [["P1", "P2"]]);
  // Mismo producto escrito distinto, o el mismo código de barras con otro nombre.
  assert.deepEqual(overlappingPromotions([promo("P1"), promo("P2", { producto: "  crema  INVENTADA 200 ML " })]), [["P1", "P2"]]);
  assert.deepEqual(overlappingPromotions([promo("P1", { ean: "7790000000017" }), promo("P2", { ean: "7790000000017", producto: "Otro nombre" })]), [["P1", "P2"]]);
  // "Ambos" comparte canal con cualquiera; se tocan en un solo día.
  assert.deepEqual(overlappingPromotions([promo("P1", { canal: "tiendas", hasta: "2026-12-15" }), promo("P2", { desde: "2026-12-15" })]), [["P1", "P2"]]);
  // Tres: cada par.
  assert.deepEqual(overlappingPromotions([promo("P1"), promo("P2"), promo("P3")]), [["P1", "P2"], ["P1", "P3"], ["P2", "P3"]]);
});

test("no se superponen: otro producto, otro canal o fechas que no se tocan", () => {
  assert.deepEqual(overlappingPromotions([promo("P1"), promo("P2", { producto: "Shampoo Inventado" })]), []);
  assert.deepEqual(overlappingPromotions([promo("P1", { canal: "tiendas" }), promo("P2", { canal: "online" })]), []);
  assert.deepEqual(overlappingPromotions([promo("P1", { hasta: "2026-12-15" }), promo("P2", { desde: "2026-12-16" })]), []);
  // Códigos de barras distintos: son productos distintos aunque el nombre coincida.
  assert.deepEqual(overlappingPromotions([promo("P1", { ean: "7790000000017" }), promo("P2", { ean: "7790000000024" })]), []);
  assert.deepEqual(overlappingPromotions([]), []);
});

console.log(`\nknowledge/promo-overlap: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
