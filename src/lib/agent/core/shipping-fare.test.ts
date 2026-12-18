/**
 * El costo del envío calculado por el código (18/12). PURO. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/core/shipping-fare.test.ts
 */
import assert from "node:assert/strict";
import { asksFarePlace, fareOutcome, fareText, isCityZone, shippingPlace, straightQuote, toPersonText, SHIPPING_ASK_CROSS, SHIPPING_ASK_STREET, STRAIGHT_FACTOR } from "./shipping-fare";
import { crossPlaces } from "./geo-place";
import type { DeliveryZone } from "./geo";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
const KNOWN = ["CABA", "Villa Ficticia"];
const zone: DeliveryZone = { name: "CABA", originBranchId: "a", localities: ["CABA"], fare: { limitKm: 5, upTo: 6000, beyond: 8000 } };

test("el lugar sale de la consulta aunque venga con la pregunta, escrita de distintas formas", () => {
  for (const text of ["Calle Inventada 1234", "¿Cuánto sale el envío a Calle Inventada 1234?", "cuanto sale el envio a Calle Inventada 1234", "Hola, cuánto me sale el envío? Estoy en Calle Inventada 1234",
    "Hola! hacen envios hasta Calle Inventada 1234??", "¿Hacen envíos a Calle Inventada 1234? ¿Y aceptan tarjeta?", "Quería saber el costo del envío. Es para Calle Inventada 1234, 3 B", "cuanto cobran el envio? vivo en Calle Inventada 1234"]) {
    assert.deepEqual(shippingPlace(text, KNOWN), { text: "Calle Inventada 1234", kind: "address" }, text);
  }
  assert.deepEqual(shippingPlace("¿Cuánto sale el envío a Calle Inventada 1234, Villa Ficticia?", KNOWN), { text: "Calle Inventada 1234, Villa Ficticia", kind: "address", locality: "Villa Ficticia" });
});
test("un barrio suelto es un área, y lo que no es un lugar no sale", () => {
  assert.equal(shippingPlace("¿Cuánto sale el envío a Villa Ficticia?", KNOWN)?.kind, "area");
  assert.equal(shippingPlace("¿Cuánto sale el envío?", KNOWN), null);
  assert.equal(shippingPlace("¿Cuánto sale el envío de ibuprofeno 600?", KNOWN), null);
  assert.equal(shippingPlace("gracias", KNOWN), null);
});
test("en línea recta: hasta el límite dividido por el factor es el importe hasta; desde el límite, el importe más; en el medio, duda", () => {
  assert.equal(STRAIGHT_FACTOR, 1.5);
  assert.deepEqual(straightQuote(1.44, zone), { km: 1.4, fare: 6000, doubt: false });
  assert.deepEqual(straightQuote(5 / 1.5, zone), { km: 3.3, fare: 6000, doubt: false });
  assert.deepEqual(straightQuote(3.34, zone), { km: 3.3, fare: null, doubt: true });
  assert.deepEqual(straightQuote(4.99, zone), { km: 5, fare: null, doubt: true });
  assert.deepEqual(straightQuote(5, zone), { km: 5, fare: 8000, doubt: false });
  assert.deepEqual(straightQuote(8.5, zone), { km: 8.5, fare: 8000, doubt: false });
  assert.deepEqual(straightQuote(2, { ...zone, fare: null }), { km: 2, fare: null, doubt: false });
});
test("revisión de Codex · un producto con su concentración no es una calle, y con dos direcciones vale la última", () => {
  for (const text of ["¿Cuánto sale el envío para ibuprofeno 600?", "hacen envios? es para ibuprofeno 600", "cuanto sale el envio por actron 600"]) assert.equal(shippingPlace(text, KNOWN), null, text);
  assert.deepEqual(shippingPlace("Es para Calle Inventada 1234", KNOWN), { text: "Calle Inventada 1234", kind: "address" });
  assert.deepEqual(shippingPlace("¿Cuánto sale el envío a Calle Inventada 1234?\nPerdón, es Calle Lejana 9000", KNOWN), { text: "Calle Lejana 9000", kind: "address" });
});
test("revisión de Codex · una zona de barrios porteños es de CABA; una de Provincia o mezclada, no", () => {
  assert.equal(isCityZone({ ...zone, localities: ["Palermo", "Recoleta"] }), true);
  assert.equal(isCityZone({ ...zone, localities: ["CABA"] }), true);
  assert.equal(isCityZone({ ...zone, localities: ["Palermo", "Munro"] }), false);
  assert.equal(isCityZone({ ...zone, localities: ["Villa Ficticia"] }), false);
  assert.equal(isCityZone({ ...zone, localities: [] }), false);
});
test("18/12 · más de un lugar con esa dirección: primero el barrio, después entre qué calles, y recién ahí una persona", () => {
  const ambiguous = { result: "ambigua" as const, zone: null, originBranchId: null, km: null, fare: null };
  const ctx = { plan: false, cityZone: false, askedLocality: false, hasLocality: false, askedCross: false };
  assert.deepEqual(fareOutcome(ambiguous, ctx), { kind: "ask", ask: "locality" });
  assert.deepEqual(fareOutcome(ambiguous, { ...ctx, askedLocality: true }), { kind: "ask", ask: "cross" });
  // Ya había dicho el barrio con la dirección: no se le pregunta de nuevo.
  assert.deepEqual(fareOutcome(ambiguous, { ...ctx, hasLocality: true }), { kind: "ask", ask: "cross" });
  assert.deepEqual(fareOutcome(ambiguous, { ...ctx, askedLocality: true, askedCross: true }), { kind: "person", why: "ambigua", zone: null });
  // Si no se ubica, las calles de al lado no ayudan.
  assert.deepEqual(fareOutcome({ ...ambiguous, result: "no_ubicada" }, { ...ctx, askedLocality: true }), { kind: "person", why: "no_ubicada", zone: null });
  assert.equal(SHIPPING_ASK_CROSS, "Hay más de un lugar con esa calle y altura. ¿Entre qué calles queda?");
  assert.equal(asksFarePlace(SHIPPING_ASK_CROSS), true);
});
test("18/12 · lo que contesta a '¿entre qué calles queda?' arma la esquina con la calle que ya había dicho", () => {
  const prior = { text: "Calle Trilliza 700, Palermo", kind: "address" as const, locality: "Palermo" };
  const corner = (cross: string) => ({ text: `Calle Trilliza y ${cross}, Palermo`, kind: "address", locality: "Palermo" });
  for (const said of ["entre Supuestas y Ficticias", "Entre supuestas y ficticias.", "es entre Supuestas y Ficticias", "queda entre Supuestas y Ficticias", "Supuestas y Ficticias"])
    assert.deepEqual(crossPlaces(said, prior).map((p) => p.text.toLowerCase()), [corner("Supuestas").text.toLowerCase(), corner("Ficticias").text.toLowerCase()], said);
  for (const said of ["esquina Supuestas", "y Supuestas", "Supuestas", "casi Supuestas", "con Supuestas", "Calle Trilliza y Supuestas", "calle trilliza esquina Supuestas"])
    assert.deepEqual(crossPlaces(said, prior), [corner("Supuestas")], said);
  assert.deepEqual(crossPlaces("entre Supuestas e Inventadas", { text: "Calle Trilliza 700", kind: "address" }), [{ text: "Calle Trilliza y Supuestas", kind: "address" }, { text: "Calle Trilliza y Inventadas", kind: "address" }]);
  // Con una dirección entera, es esa. Lo que no es una calle no sale.
  assert.deepEqual(crossPlaces("Calle Inventada 1234", prior), [{ text: "Calle Inventada 1234", kind: "address" }]);
  // Revisión de Codex. Corrige la altura de la misma calle: sigue en el barrio que había dicho, también con una altura corta.
  assert.deepEqual(crossPlaces("Calle Trilliza 701", prior), [{ text: "Calle Trilliza 701, Palermo", kind: "address", locality: "Palermo" }]);
  assert.deepEqual(crossPlaces("Calle Trilliza 42", prior), [{ text: "Calle Trilliza 42, Palermo", kind: "address", locality: "Palermo" }]);
  // Lo que viene después de una coma no es una calle: no sale. Y si se corrige en otro mensaje, vale lo último.
  assert.deepEqual(crossPlaces("esquina Supuestas, recibe Persona", prior), [corner("Supuestas")]);
  assert.deepEqual(crossPlaces("Supuestas\nPerdón, es Ficticias", prior), [corner("Ficticias")]);
  // Lo de antes era una esquina, o traía una localidad que no se reconoce: otra calle no lo arregla.
  assert.deepEqual(crossPlaces("Supuestas", { text: "Calle Trilliza y Otras, Palermo", kind: "address", locality: "Palermo" }), []);
  assert.deepEqual(crossPlaces("Supuestas", { text: "Calle Trilliza 700", kind: "address", unsure: true }), []);
  for (const said of ["no sé", "¿para qué?", "soy Persona Inventada", "mi tel es 1155550000", "gracias", ""]) assert.deepEqual(crossPlaces(said, prior), [], said);
});
test("revisión de Codex · una abreviatura con punto no corta la consulta, y una zona cargada como Retiro es de la ciudad", () => {
  assert.deepEqual(shippingPlace("¿Cuánto sale el envío a Calle Inventada 1234, V. Urquiza?", KNOWN), { text: "Calle Inventada 1234, V. Urquiza", kind: "address", locality: "V. Urquiza" });
  assert.deepEqual(shippingPlace("¿Cuánto sale el envío a Calle Inventada 1234, Cap. Fed.?", KNOWN), { text: "Calle Inventada 1234, Cap. Fed", kind: "address", locality: "Cap. Fed" });
  assert.equal(isCityZone({ ...zone, localities: ["Retiro", "Palermo"] }), true);
});
test("qué se hace con cada resultado", () => {
  const placed = { zone: "CABA", originBranchId: "a" };
  const none = { zone: null, originBranchId: null, km: null, fare: null };
  const ctx = { plan: false, cityZone: true, askedLocality: false };
  assert.deepEqual(fareOutcome({ result: "ok", ...placed, km: 1.4, fare: 6000 }, ctx), { kind: "fare", fare: 6000 });
  assert.deepEqual(fareOutcome({ result: "ok", ...placed, km: 1.4, fare: 6000 }, { ...ctx, plan: true }), { kind: "free" });
  assert.deepEqual(fareOutcome({ result: "duda", ...placed, km: 4.3, fare: null }, { ...ctx, plan: true }), { kind: "free" });
  assert.deepEqual(fareOutcome({ result: "ok", ...placed, km: 1.4, fare: 6000 }, { ...ctx, plan: true, cityZone: false }), { kind: "fare", fare: 6000 });
  assert.deepEqual(fareOutcome({ result: "duda", ...placed, km: 4.3, fare: null }, ctx), { kind: "person", why: "duda", zone: "CABA" });
  assert.deepEqual(fareOutcome({ result: "sin_tarifa", ...placed, km: 2, fare: null }, ctx), { kind: "person", why: "sin_tarifa", zone: "CABA" });
  assert.deepEqual(fareOutcome({ result: "sin_distancia", ...placed, km: null, fare: null }, ctx), { kind: "person", why: "sin_distancia", zone: "CABA" });
  assert.deepEqual(fareOutcome({ result: "fuera_de_zona", ...none }, ctx), { kind: "person", why: "fuera_de_zona", zone: null });
  assert.deepEqual(fareOutcome({ result: "sin_servicio", ...none }, ctx), { kind: "person", why: "sin_servicio", zone: null });
  assert.deepEqual(fareOutcome({ result: "ambigua", ...none }, ctx), { kind: "ask", ask: "locality" });
  assert.deepEqual(fareOutcome({ result: "no_ubicada", ...none }, ctx), { kind: "ask", ask: "locality" });
  assert.deepEqual(fareOutcome({ result: "ambigua", ...none }, { ...ctx, askedLocality: true, askedCross: true }), { kind: "person", why: "ambigua", zone: null });
  assert.deepEqual(fareOutcome({ result: "no_ubicada", ...none }, { ...ctx, askedLocality: true }), { kind: "person", why: "no_ubicada", zone: null });
  assert.deepEqual(fareOutcome(null, ctx), { kind: "person", why: "no_ubicada", zone: null });
});
test("los textos: el importe lo escribe el código, y fuera de horario va el aviso, completo una sola vez", () => {
  assert.equal(SHIPPING_ASK_STREET, "Pasame tu calle y altura, o una esquina, y te digo el costo.");
  assert.equal(fareText(6000), "El envío a esa dirección sale $6.000.");
  assert.equal(fareText(12500), "El envío a esa dirección sale $12.500.");
  const open = { kind: "open" as const }, closed = { kind: "closed" as const, resumes: "mañana a las 9" };
  assert.equal(toPersonText({ why: "duda", zone: "CABA" }, open, false), "El costo del envío a esa dirección te lo confirma un compañero.");
  assert.equal(toPersonText({ why: "sin_tarifa", zone: "Villa Ficticia" }, open, false), "En Villa Ficticia el costo te lo confirma un compañero.");
  assert.equal(toPersonText({ why: "sin_tarifa", zone: null }, open, false), "El costo del envío a esa dirección te lo confirma un compañero.");
  assert.equal(toPersonText({ why: "fuera_de_zona", zone: null }, open, false), "A esa dirección el envío te lo confirma un compañero.");
  assert.equal(toPersonText({ why: "duda", zone: "CABA" }, closed, false), "El costo del envío a esa dirección te lo confirma un compañero. En este momento no estamos atendiendo por este chat. Retomamos mañana a las 9. Dejanos tu consulta o tu pedido y te respondemos apenas volvamos.");
  assert.equal(toPersonText({ why: "duda", zone: "CABA" }, closed, true), "El costo del envío a esa dirección te lo confirma un compañero. Te respondemos mañana desde las 9.");
});

console.log(`\nshipping-fare: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
