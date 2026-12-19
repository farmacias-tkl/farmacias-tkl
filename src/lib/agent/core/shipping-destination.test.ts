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

test("clase 2 (Dirección, 21/12): quien lo recibe no es el lugar, lo diga donde lo diga: en otra oración, en otra línea, en otro mensaje, antes o después", () => {
  const unknown = { area: null, elsewhere: true };
  // El caso de la revisión, y la misma clase con otra puntuación y otro orden.
  for (const text of [
    "El envío es para Pilar. Es mi hermana.", "El envío es para Pilar! es mi hermana", "es para Pilar\nmi hermana", "es para Pilar\nes mi hermana", "Es para Pilar (mi hermana)", "Es para Flores - mi mamá",
    "Mi hermana está enferma. El envío es para Pilar", "Es para Pilar. Ella lo recibe a la tarde", "el pedido es para Flores. Se llama así mi tía", "El envío sería a Pilar. Es una amiga", "mejor para Pilar, que es mi vecina",
    "Es para Pilar, lo recibe el encargado",
  ]) assert.deepEqual(areaSaid(text, KNOWN), unknown, text);
  // En otro mensaje, después o antes: lo que se sabía del destino deja de valer, y no vuelve a lo que había dicho de sí mismo.
  assert.equal(destinationArea(["El envío es para Pilar", "es mi hermana"], KNOWN), null);
  assert.equal(destinationArea(["estoy en Recoleta", "El envío es para Pilar", "Es mi hermana. Avenida Falsa 800"], KNOWN), null);
  assert.equal(destinationArea(["hacen envios? es para mi hermana", "El envío es para Pilar"], KNOWN), null);
  assert.equal(destinationArea(["es para mi mamá", "Flores"], KNOWN), null);
  // Dónde está esa persona, dicho como un lugar («vive en», «está en», «queda en»), sí es el destino.
  assert.deepEqual(areaSaid("es para mi hermana que vive en Villa Ficticia", KNOWN), { area: "Villa Ficticia", elsewhere: true });
  assert.deepEqual(areaSaid("Es para Pilar, vive en Belgrano", KNOWN), { area: "Belgrano", elsewhere: true });
  assert.deepEqual(areaSaid("El envío es para mi mamá. Está en Recoleta", KNOWN), { area: "Recoleta", elsewhere: true });
  assert.equal(destinationArea(["es para mi hermana", "ella vive en Villa Ficticia"], KNOWN), "Villa Ficticia");
  assert.equal(destinationArea(["es para mi hermana", "estoy en Recoleta"], KNOWN), "Recoleta");
  assert.equal(destinationArea(["es para mi hermana", "¿hacen envíos a Villa Ficticia?"], KNOWN), "Villa Ficticia");
  // Donde está quien escribe no es a dónde va, si dijo que es para otra persona.
  assert.deepEqual(areaSaid("estoy en Recoleta, pero es para mi hermana", KNOWN), unknown);
  // Sin nadie nombrado, «es para…» sigue siendo el lugar.
  assert.deepEqual(areaSaid("El envío es para Pilar", KNOWN), { area: "Pilar", elsewhere: true });
  assert.equal(destinationArea(["hacen envios?", "es para Flores"], KNOWN), "Flores");
});

test("clase 4 (Dirección, 21/12): correcciones sucesivas en un mismo mensaje: vale la última, esté en otra línea o en la misma", () => {
  // El caso de la revisión, y la misma clase con otra puntuación, otro orden y otras palabras.
  for (const text of ["Es para Recoleta, perdón, es para Villa Ficticia", "Es para Recoleta. Perdón, es para Villa Ficticia", "es para Recoleta; perdon mejor en Villa Ficticia", "Es para Recoleta, mejor en Villa Ficticia",
    "El envío es para Recoleta, disculpá, sería a Villa Ficticia", "Es para Recoleta, no, es para Villa Ficticia", "Es para Recoleta, es para Villa Ficticia", "Es para Recoleta, perdón, es para Palermo, perdón, es para Villa Ficticia",
    "estoy en Recoleta, perdón, es en Villa Ficticia", "Recoleta, perdón, Villa Ficticia"]) {
    assert.equal(areaSaid(text, KNOWN).area, "Villa Ficticia", text);
    assert.equal(destinationArea(["estoy en Belgrano", text], KNOWN), "Villa Ficticia", text);
  }
  // Corregido a un lugar que no se reconoce: lo de antes deja de valer, en ese mensaje y en los anteriores.
  for (const text of ["Es para Recoleta, perdón, es para Pueblo Desconocido", "Es para Recoleta. Perdón, es en Pueblo Desconocido"]) {
    assert.deepEqual(areaSaid(text, KNOWN), { area: null, elsewhere: true }, text);
    assert.equal(destinationArea(["estoy en Belgrano", text], KNOWN), null, text);
  }
  // No es una corrección: una negación, quien lo recibe, una calle con su localidad.
  assert.equal(areaSaid("Es para Recoleta, no para Villa Ficticia", KNOWN).area, "Recoleta");
  assert.deepEqual(areaSaid("es para pilar, es mi hermana", KNOWN), { area: null, elsewhere: true });
  assert.deepEqual(areaSaid("Es para Pilar, perdón, es mi hermana", KNOWN), { area: null, elsewhere: true });
  assert.equal(areaSaid("Calle Inventada 1234, Recoleta", KNOWN).area, null);
});

console.log(`\nshipping-destination: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
