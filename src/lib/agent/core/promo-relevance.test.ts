/**
 * Qué promociones se le mandan al modelo (revisión del 13/12, M7). PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/core/promo-relevance.test.ts
 */
import assert from "node:assert/strict";
import { relevantPromotions } from "./promo-relevance";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
const entry = (key: string, producto: string, equivaleA: string[] = []) => ({ key, fields: { producto, oferta: "2x1" }, related: equivaleA });
const ALL = [entry("p1", "Crema Inventada 200 ml"), entry("p2", "Shampoo Lunar 400 ml"), entry("p3", "Protector Solar Brumazul FPS 50", ["Pantalla Nubia FPS 50"]), entry("p4", "Jabón Inventado")];
const keys = (text: string) => relevantPromotions(ALL, text).map((e) => e.key);

test("si el cliente nombra un producto, van solo las promociones de ese producto", () => {
  assert.deepEqual(keys("¿Tienen alguna promo de shampoo?"), ["p2"]);
  assert.deepEqual(keys("hola, la crema inventada está en promoción?"), ["p1"]);
  // Sin acentos, en plural o con otra mayúscula.
  assert.deepEqual(keys("PROMOS DE CREMAS Y JABONES"), ["p1", "p4"]);
  // Por un producto equivalente cargado en la promoción.
  assert.deepEqual(keys("¿hay descuento en la pantalla Nubia?"), ["p3"]);
});

test("si no nombra ninguno, o lo que nombra no está, van todas: el modelo decide con todo a la vista", () => {
  assert.deepEqual(keys("¿Qué promociones tienen este mes?"), ["p1", "p2", "p3", "p4"]);
  assert.deepEqual(keys("¿Tienen promo de pañales?"), ["p1", "p2", "p3", "p4"]);
  assert.deepEqual(keys(""), ["p1", "p2", "p3", "p4"]);
});

test("las palabras comunes no eligen una promoción: 'inventado' sí, 'para', 'tienen' o una medida no", () => {
  // "200" y "ml" no eligen la crema; "tienen" no elige nada.
  assert.deepEqual(keys("¿tienen algo de 200 ml para regalar?"), ["p1", "p2", "p3", "p4"]);
  assert.deepEqual(keys("¿la promo del solar sigue?"), ["p3"]);
});

test("el nombre completo de un producto le gana a una palabra compartida", () => {
  const creams = [entry("a", "Crema Alba"), entry("n", "Crema Nube"), entry("s", "Shampoo Brisa", ["Shampoo Viento"])];
  const of = (text: string) => relevantPromotions(creams, text).map((e) => e.key);
  assert.deepEqual(of("¿Tienen promo de Crema Alba?"), ["a"]);
  assert.deepEqual(of("¿la CREMA  nube está en promo?"), ["n"]);
  assert.deepEqual(of("promo del shampoo viento"), ["s"]);
  // Sin el nombre completo, por palabras: las dos cremas.
  assert.deepEqual(of("¿Tienen promo de cremas?"), ["a", "n"]);
});

console.log(`\ncore/promo-relevance: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
