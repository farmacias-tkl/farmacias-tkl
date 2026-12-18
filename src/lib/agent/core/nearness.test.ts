/**
 * Cercanía (Probar 17/12, caso 1): qué se lee de la consulta y qué texto sale. Datos inventados.
 *
 *   npx tsx src/lib/agent/core/nearness.test.ts
 */
import assert from "node:assert/strict";
import { asksNearness, knownPlaceIn, nearPlaceText, nearestText, placePartOf } from "./nearness";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

test("la misma consulta escrita distinto se lee igual", () => {
  for (const text of ["Que sucursal tengo cerca de recoleta?", "¿Qué sucursal me queda cerca?", "que sucursal tengo serca de villa ficticia", "tienen alguna sucursal por Barrio Imaginario?", "hay una farmacia de ustedes cerca de barrio imaginario?",
    "cual es la sucursal mas cercana a Barrio Imaginario", "estoy en barrio imaginario, que sucursal me queda cerca?", "sucursales cerca de Barrio Imaginario", "Hola, ¿tienen sucursal en Villa Ficticia?", "donde hay una sucursal cerca"]) {
    assert.equal(asksNearness(text), true, text);
  }
});
test("con otra consulta al lado no es solo por la cercanía", () => {
  for (const text of ["¿A qué hora abre la sucursal más cercana?", "¿Qué sucursal cerca de Barrio Imaginario aplica vacunas?", "¿Tienen sucursal en Villa Ficticia que trabaje con obra social?", "¿Hacen envíos cerca de Barrio Imaginario?",
    "Quiero un jarabe inventado", "En la farmacia cerca de Barrio Imaginario perdieron mi documento", "La sucursal cerca de mi casa me atendió mal", "fui a la farmacia que queda cerca de Loma Falsa y no tenían mi receta", "¿Qué sucursales tienen?", "¿Cuáles son las sucursales que hay?", "¿Tienen el jarabe inventado?", "¿Qué sucursal está de turno?", "queda cerca mi pedido?"]) {
    assert.equal(asksNearness(text), false, text);
  }
});
test("el barrio o la localidad de la planilla, con una letra cambiada, y el más largo", () => {
  const known = ["Villa Ficticia", "Barrio Imaginario", "Loma Falsa", "Loma Falsa Norte", "CABA"];
  assert.equal(knownPlaceIn("que sucursal tengo cerca de barrio imaginario?", known), "Barrio Imaginario");
  assert.equal(knownPlaceIn("cerca de villa fictisia", known), "Villa Ficticia");
  assert.equal(knownPlaceIn("estoy en Loma Falsa Norte", known), "Loma Falsa Norte");
  assert.equal(knownPlaceIn("cerca de Villa Desconocida", known), null);
  assert.equal(knownPlaceIn("¿qué sucursal me queda cerca?", known), null);
});
test("de la consulta sale solo el lugar", () => {
  assert.equal(placePartOf("¿Qué sucursal me queda cerca de Calle Inventada 1234?"), "Calle Inventada 1234");
  assert.equal(placePartOf("estoy en Avenida Ficticia 200, cual me queda cerca"), "Avenida Ficticia 200, cual me queda cerca");
  assert.equal(placePartOf("Calle Inventada 1234"), "Calle Inventada 1234");
});
test("los textos", () => {
  const a = { name: "Ámbar", address: "Calle Inventada 100." }, b = { name: "TKL Jazmín", address: "Avenida Ficticia 200" }, c = { name: "Rosal", address: "Pasaje Imaginario 300" };
  assert.equal(nearPlaceText("Barrio Imaginario", [a], true), "Cerca de Barrio Imaginario tenés TKL Ámbar (Calle Inventada 100).");
  assert.equal(nearPlaceText("Barrio Imaginario", [a, b, c], false), "Cerca de Barrio Imaginario tenés TKL Ámbar (Calle Inventada 100), TKL Jazmín (Avenida Ficticia 200) y TKL Rosal (Pasaje Imaginario 300).");
  assert.equal(nearPlaceText("Barrio Imaginario", [a, b], true), "Cerca de Barrio Imaginario tenés TKL Ámbar (Calle Inventada 100) y TKL Jazmín (Avenida Ficticia 200). Si me pasás una calle y altura, o una esquina, te digo cuál te queda más cerca.");
  assert.equal(nearestText([a]), "La sucursal más cercana a esa dirección es TKL Ámbar (Calle Inventada 100).");
  assert.equal(nearestText([a, b]), "La sucursal más cercana a esa dirección es TKL Ámbar (Calle Inventada 100). También tenés cerca TKL Jazmín (Avenida Ficticia 200).");
});

console.log(`\nagent/core/nearness: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
