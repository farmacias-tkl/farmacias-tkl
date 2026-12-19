/**
 * El barrio o la localidad del envío que el cliente ya dijo. Todo inventado, salvo los barrios de la lista pública.
 *
 *   npx tsx src/lib/agent/core/shipping-destination.test.ts
 */
import assert from "node:assert/strict";
import { areaSaid, destinationArea, withArea } from "./shipping-destination";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
const KNOWN = ["CABA", "Villa Ficticia"];

test("un barrio dicho solo, con «estoy en», o dentro de la pregunta por el envío", () => {
  for (const text of ["Recoleta", "estoy en Recoleta", "soy de recoleta", "hola, estoy en Recoleta, hacen envios?", "hacen envios a Recoleta?"]) assert.deepEqual(areaSaid(text, KNOWN), { area: "Recoleta", elsewhere: false }, text);
});

test("el barrio repetido con fastidio se reconoce igual", () => {
  for (const text of ["Te deje RECOLETA", "ya te dije Recoleta", "Ya te dije que estoy en Recoleta", "te puse recoleta", "es en Recoleta"]) assert.equal(areaSaid(text, KNOWN).area, "Recoleta", text);
});

test("el nombre sale como está en la lista, no como lo escribió", () => {
  assert.equal(areaSaid("estoy en villa ficticia", KNOWN).area, "Villa Ficticia");
  assert.equal(areaSaid("NUÑEZ", KNOWN).area, "Núñez");
});

test("está en un lado pero el envío es para otro: vale el otro", () => {
  assert.deepEqual(areaSaid("estoy en Recoleta pero es para Villa Ficticia", KNOWN), { area: "Villa Ficticia", elsewhere: true });
  assert.deepEqual(areaSaid("hola, estoy en Belgrano pero el envio es para Villa Ficticia, hacen envios?", KNOWN), { area: "Villa Ficticia", elsewhere: true });
  // El otro lado no se reconoce: el barrio donde está no se arrastra.
  assert.deepEqual(areaSaid("estoy en Recoleta pero es para lo de mi hermana", KNOWN), { area: null, elsewhere: true });
});

test("lo que no es un lugar no da un barrio", () => {
  for (const text of ["hola", "cuanto sale el envio?", "Calle Inventada 1234", "ya te dije que no", "es para mi hijo", "quiero un jarabe inventado", "Que sucursal tengo cerca de barrio imaginario?"]) assert.equal(areaSaid(text, KNOWN).area, null, text);
});

test("del tramo vale el último barrio dicho, y «es para otro lado» sin nombre lo borra", () => {
  assert.equal(destinationArea(["estoy en Belgrano, hacen envios?", "y cuanto sale?"], KNOWN), "Belgrano");
  assert.equal(destinationArea(["estoy en Belgrano", "perdon, Recoleta"], KNOWN), "Recoleta");
  assert.equal(destinationArea(["estoy en Belgrano", "pero es para lo de mi hermana"], KNOWN), null);
  assert.equal(destinationArea(["hola", "cuanto sale el envio?"], KNOWN), null);
});

test("la calle sola se completa con el barrio; la que ya trae localidad, o un barrio, no se toca", () => {
  assert.deepEqual(withArea({ text: "Calle Melliza 300", kind: "address" }, "Belgrano"), { text: "Calle Melliza 300, Belgrano", kind: "address", locality: "Belgrano" });
  const whole = { text: "Calle Melliza 300, Recoleta", kind: "address" as const, locality: "Recoleta" };
  assert.equal(withArea(whole, "Belgrano"), whole);
  const area = { text: "Recoleta", kind: "area" as const };
  assert.equal(withArea(area, "Belgrano"), area);
  assert.equal(withArea({ text: "Calle Melliza 300", kind: "address" }, null)?.text, "Calle Melliza 300");
});

test("revisión de Codex: quien recibe no es el lugar («para Pilar, mi hermana»)", () => {
  for (const text of ["El envío es para Pilar, mi hermana", "es para Flores, mi hermana", "el pedido es para Pilar que es mi mamá", "el envío es para mi hermana Pilar", "es para Flores, una amiga"]) {
    assert.deepEqual(areaSaid(text, KNOWN), { area: null, elsewhere: true }, text);
  }
  // Y lo que había dicho antes deja de valer: no se sabe a dónde va.
  assert.equal(destinationArea(["estoy en Recoleta", "El envío es para Flores, mi hermana"], KNOWN), null);
  // Sin nada que diga que es una persona, es el lugar.
  assert.deepEqual(areaSaid("el envío es para Flores", KNOWN), { area: "Flores", elsewhere: true });
});

test("revisión de Codex: una corrección del destino reemplaza al anterior, y vale la última", () => {
  assert.deepEqual(areaSaid("Es para Villa Ficticia", KNOWN), { area: "Villa Ficticia", elsewhere: true });
  assert.equal(destinationArea(["estoy en Recoleta", "Es para Villa Ficticia"], KNOWN), "Villa Ficticia");
  for (const text of ["Estoy en Villa Ficticia pero es para Recoleta\nPerdón, mejor en Villa Ficticia", "pero es para Recoleta\nperdón, es en Villa Ficticia", "es para Recoleta\nno, es para Villa Ficticia", "el envío es para Recoleta\nal final va a Villa Ficticia"]) {
    assert.equal(areaSaid(text, KNOWN).area, "Villa Ficticia", text);
  }
  assert.equal(destinationArea(["Estoy en Villa Ficticia pero es para Recoleta", "Perdón, mejor en Villa Ficticia"], KNOWN), "Villa Ficticia");
  // Corrige a un lugar que no se reconoce: el anterior no queda.
  assert.equal(destinationArea(["estoy en Recoleta", "Es para Pueblo Desconocido"], KNOWN), null);
  assert.deepEqual(areaSaid("pero es para Recoleta\nperdón, es para Pueblo Desconocido", KNOWN), { area: null, elsewhere: true });
  // Un producto o un texto largo después de «es para» no es un destino: lo dicho antes queda.
  for (const text of ["es para un jarabe inventado de 200 ml", "es para hoy", "va a ser para la tarde", "es para mañana"]) assert.equal(destinationArea(["estoy en Recoleta", text], KNOWN), "Recoleta", text);
});

console.log(`\nshipping-destination: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
