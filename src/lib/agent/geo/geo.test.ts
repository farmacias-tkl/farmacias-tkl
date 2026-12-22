/**
 * Geolocalización: lo que es del código y no llama a nadie. PURO. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/geo/geo.test.ts
 */
import assert from "node:assert/strict";
import { deliveryQuote, haversineKm, mapLink, nearestBranches, zoneOf, type DeliveryZone } from "../core/geo";
import { answeredPlace, onlyPlace, PLACE_ASKS, placeAt, placeText, affirmed, denies } from "../core/geo-place";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

test("el lugar: del mensaje sale solo la dirección, la esquina, el barrio o la referencia", () => {
  assert.deepEqual(placeText("Hola, vivo en Calle Inventada 1234"), { text: "Calle Inventada 1234", kind: "address" });
  // La localidad va solo si es una de las que conoce la planilla: lo que sigue a la coma puede ser cualquier cosa.
  assert.deepEqual(placeText("mandalo a Av. Ficticia 250, Villa Ficticia", ["Villa Ficticia"]), { text: "Av. Ficticia 250, Villa Ficticia", kind: "address", locality: "Villa Ficticia" });
  assert.deepEqual(placeText("mandalo a Av. Ficticia 250, Villa Ficticia"), { text: "Av. Ficticia 250", kind: "address", unsure: true });
  assert.deepEqual(placeText("Avenida Ficticia 250, Persona Inventada", ["Villa Ficticia"]), { text: "Avenida Ficticia 250", kind: "address", unsure: true });
  assert.deepEqual(placeText("Avenida Ficticia 250, Planta Baja", ["Villa Ficticia"]), { text: "Avenida Ficticia 250", kind: "address" });
  // Los nombres públicos del área valen aunque la planilla no los tenga, con coma o sin ella, y con el código postal.
  for (const [message, locality] of [["Calle Inventada 1234, CABA", "CABA"], ["Calle Inventada 1234 Munro", "Munro"], ["Calle Inventada 1234, 1636 Olivos", "Olivos"], ["Calle Inventada 1234 piso 2, en Palermo", "Palermo"],
    ["Calle Inventada 1234, Palermo CABA", "Palermo"], ["Inventada y Ficticia, capital federal", "capital federal"]] as const) {
    const p = placeText(message);
    assert.deepEqual([p?.locality, p?.text.endsWith(`, ${locality}`), p?.unsure], [locality, true, undefined], message);
  }
  assert.deepEqual(placeText("Inventada y Ficticia caba"), { text: "Inventada y Ficticia, CABA", kind: "address", locality: "CABA" });
  for (const text of ["Calle Inventada 1234, gracias", "Calle Inventada 1234 entre Ficticia y Falsa", "Calle Inventada 1234 casi Ficticia"]) assert.deepEqual(placeText(text), { text: "Calle Inventada 1234", kind: "address" }, text);
  // Esquinas con números, y un nombre que empieza con artículo.
  assert.deepEqual(placeText("Calle 12 y 60"), { text: "Calle 12 y 60", kind: "address" });
  assert.deepEqual(placeText("Av. de Mayo y 9 de Julio"), { text: "Av. de Mayo y 9 de Julio", kind: "address" });
  assert.deepEqual(placeText("vivo en La Loma Falsa"), { text: "La Loma Falsa", kind: "area" });
  // Una altura seguida de otra calle no se sabe qué es: no sale.
  assert.equal(placeText("Calle 122 y 60"), null);
  assert.deepEqual(placeText("Calle Inventada y Pasaje Imaginario"), { text: "Calle Inventada y Pasaje Imaginario", kind: "address" });
  assert.deepEqual(placeText("estoy en la esquina de Inventada y Ficticia"), { text: "Inventada y Ficticia", kind: "address" });
  assert.deepEqual(placeText("vivo en Barrio Imaginario"), { text: "Barrio Imaginario", kind: "area" });
  assert.deepEqual(placeText("cerca del Hospital Inventado"), { text: "Hospital Inventado", kind: "area" });
  // Un nombre suelto puede ser un barrio o una persona: sale solo si la planilla lo conoce, si dice dónde ("vivo en") o si nombra un tipo de lugar.
  assert.deepEqual(placeText("Loma Falsa", ["Loma Falsa"]), { text: "Loma Falsa", kind: "area" });
  assert.deepEqual(placeText("Plaza Imaginaria"), { text: "Plaza Imaginaria", kind: "area" });
  for (const text of ["Loma Falsa", "Persona Inventada", "Hola Persona Inventada", "sí, Persona Inventada"]) assert.equal(placeText(text), null, text);
  // Un producto con su dosis no es una dirección.
  for (const text of ["Ibuprofeno 600 mg", "Analgésico Inventado 400mg", "jarabe inventado 120 ml", "crema ficticia 50 g", "Vitamina Inventada 1000 UI", "pañales x 40", "Analgésico Inventado 400 comprimidos"]) assert.equal(placeText(text), null, text);
});

test("la respuesta a en qué localidad queda completa la dirección de antes", () => {
  const before = "estoy en Calle Inventada 1234, soy Persona Inventada";
  assert.deepEqual(answeredPlace("en Florida", before), { text: "Calle Inventada 1234, Florida", kind: "address", locality: "Florida" });
  assert.deepEqual(answeredPlace("queda en Localidad Rara", before), { text: "Calle Inventada 1234, Localidad Rara", kind: "address", locality: "Localidad Rara" });
  // Un nombre suelto que no se conoce puede ser el de una persona: no sale.
  for (const name of ["Persona Inventada", "Persona Mercado"]) assert.deepEqual(answeredPlace(name, before), { text: "Calle Inventada 1234", kind: "address", unsure: true }, name);
  assert.equal(answeredPlace("Avenida Falsa 800, Munro", before)?.text, "Avenida Falsa 800, Munro");
  assert.deepEqual(answeredPlace("Palermo", "vivo en capital"), { text: "Palermo", kind: "area" });
  for (const text of ["no sé", "¿por qué?", "tel 1155550000", "gracias"]) assert.equal(answeredPlace(text, before), null, text);
  const said = (author: string, text: string) => ({ author, text, isInternalNote: false });
  assert.equal(placeAt([said("customer", before), said("agent", `${PLACE_ASKS.locality} Así te digo.`), said("customer", "Florida")], 2)?.text, "Calle Inventada 1234, Florida");
  assert.equal(placeAt([said("customer", before), said("agent", "¿Otra cosa?"), said("customer", "vivo en Florida")], 2)?.text, "Florida");
});

test("el lugar: piso, departamento, nombre, teléfono, documento o afiliado no salen; si no se puede separar, no sale nada", () => {
  assert.deepEqual(placeText("Calle Inventada 1234 piso 2 depto B"), { text: "Calle Inventada 1234", kind: "address" });
  assert.deepEqual(placeText("Calle Inventada 1234 3° A, timbre 4"), { text: "Calle Inventada 1234", kind: "address" });
  assert.deepEqual(placeText("Calle Inventada 1234, soy Persona Inventada, tel 11 5555 0000"), { text: "Calle Inventada 1234", kind: "address" });
  assert.deepEqual(placeText("Soy Persona Inventada, DNI 99.999.999, vivo en Calle Inventada 1234"), { text: "Calle Inventada 1234", kind: "address" });
  assert.deepEqual(placeText("Calle Inventada 1234\nafiliado 000111222333\n1155550000"), { text: "Calle Inventada 1234", kind: "address" });
  for (const text of ["1155550000", "mi dni es 99999999", "persona@inventada.test", "Me cobraron doble", "¿a qué hora cierran?", "sí, dale", "no sé", "", "x".repeat(300)]) assert.equal(placeText(text), null, text);
  // Nunca sale una cifra de seis dígitos o más, ni un arroba.
  for (const text of ["Calle Inventada 1234 cel 1155550000", "Inventada 99999999", "vivo en persona@inventada.test"]) {
    const p = placeText(text);
    assert.ok(p === null || (!/\d{6,}/.test(p.text.replace(/\s/g, "")) && !p.text.includes("@")), text);
  }
});

test("clase 2 (Dirección, 21/12): quien lo recibe no es parte del lugar; la calle empieza donde empieza, y lo de antes no sale", () => {
  const street = { text: "Calle Inventada 1234", kind: "address" as const };
  // Antes de la calle, en el mismo tramo: quién lo recibe, otra oración, un parentesco.
  for (const text of [
    "Recibe Persona Inventada en Calle Inventada 1234", "Lo recibe mi hermana en Calle Inventada 1234", "Persona Inventada Calle Inventada 1234", "para Pilar Calle Inventada 1234",
    "mi hermana Pilar vive en Calle Inventada 1234", "ella vive en Calle Inventada 1234", "Es mi hermana. Calle Inventada 1234", "Es mi hermana! Calle Inventada 1234", "Se llama Pilar. Vive en Calle Inventada 1234",
    "se lo dejan a Persona Inventada en Calle Inventada 1234", "Hola te paso la dirección de mi hermana Pilar que ahora vive en Calle Inventada 1234", "Es para Pilar - Calle Inventada 1234",
  ]) assert.deepEqual(placeText(text), street, text);
  assert.deepEqual(placeText("Lo recibe Persona Inventada en Corrientes 1234"), { text: "Corrientes 1234", kind: "address" });
  // Sin nada que diga dónde empieza la calle, y con alguien nombrado: no se puede separar, y no sale nada.
  for (const text of ["Lo recibe mi hermana Pilar Corrientes 1234", "mi hermana Pilar Corrientes 1234", "Recibe Persona Inventada Corrientes 1234", "la señora Pilar Corrientes 1234"]) assert.equal(placeText(text), null, text);
  // La casa de alguien no es una referencia que se pueda ubicar.
  for (const text of ["estoy en casa de Pilar Inventada", "vivo en lo de mi hermana", "en la casa de mi mamá", "cerca de la casa de mi tía Pilar"]) assert.equal(placeText(text), null, text);
  // Lo que ya salía bien sigue igual: una calle con nombre de persona, una abreviatura con punto, "en" al empezar, un parentesco sin artículo en el nombre de la calle.
  assert.deepEqual(placeText("Juana Inventada 1234"), { text: "Juana Inventada 1234", kind: "address" });
  assert.deepEqual(placeText("Av. Gral. Inventado 1234"), { text: "Av. Gral. Inventado 1234", kind: "address" });
  assert.deepEqual(placeText("vivo en Entre Supuestos 1234"), { text: "Entre Supuestos 1234", kind: "address" });
  assert.deepEqual(placeText("Padre Inventado 1234"), { text: "Padre Inventado 1234", kind: "address" });
  assert.deepEqual(placeText("9 de Julio 1234"), { text: "9 de Julio 1234", kind: "address" });
  assert.deepEqual(placeText("Calle Inventada 1234 en Villa Ficticia", ["Villa Ficticia"]), { text: "Calle Inventada 1234, Villa Ficticia", kind: "address", locality: "Villa Ficticia" });
  assert.deepEqual(placeText("Calle Inventada 1234, Pilar"), { text: "Calle Inventada 1234, Pilar", kind: "address", locality: "Pilar" });
  assert.deepEqual(placeText("estoy cerca del Hospital Inventado"), { text: "Hospital Inventado", kind: "area" });
});

test("distancia en línea recta y sucursal más cercana; con otra casi igual de cerca van las dos", () => {
  const a = { lat: -34.6, lng: -58.4 };
  assert.ok(Math.abs(haversineKm(a, { lat: -34.6, lng: -58.5 }) - 9.15) < 0.1);
  assert.equal(haversineKm(a, a), 0);
  const branches = [{ id: "a", point: { lat: -34.6, lng: -58.41 } }, { id: "b", point: { lat: -34.6, lng: -58.5 } }, { id: "c", point: { lat: -34.6, lng: -58.413 } }, { id: "sin", point: null }];
  assert.deepEqual(nearestBranches(a, branches).map((n) => n.id), ["a", "c"]);
  assert.deepEqual(nearestBranches(a, branches.filter((b) => b.id !== "c")).map((n) => n.id), ["a"]);
  assert.deepEqual(nearestBranches(a, [{ id: "sin", point: null }]), []);
  assert.equal(nearestBranches(a, branches)[0].km, 0.9);
});

const ZONES: DeliveryZone[] = [
  { name: "Capital", originBranchId: "suc-1", localities: ["CABA"], fare: { limitKm: 5, upTo: 6000, beyond: 8000 } },
  { name: "Villa Ficticia", originBranchId: "suc-2", localities: ["Villa Ficticia", "Partido Inventado"], fare: null },
];

test("la zona de envío sale de la localidad o el partido; 'Buenos Aires' provincia no es la ciudad", () => {
  assert.equal(zoneOf(["Buenos Aires", "Comuna 5", "Ciudad Autónoma de Buenos Aires"], ZONES)?.name, "Capital");
  assert.equal(zoneOf(["CABA"], ZONES)?.name, "Capital");
  assert.equal(zoneOf(["villa ficticia", "Otro Partido", "Provincia de Buenos Aires"], ZONES)?.name, "Villa Ficticia");
  assert.equal(zoneOf(["Otra Localidad", "Partido Inventado", "Provincia de Buenos Aires"], ZONES)?.name, "Villa Ficticia");
  assert.equal(zoneOf(["Otra Localidad", "Otro Partido", "Provincia de Buenos Aires"], ZONES), null);
  assert.equal(zoneOf(["Otra Localidad", "Otro Partido", "Buenos Aires"], ZONES), null);
});

test("la tarifa: según la distancia, sin decidir dentro del margen de duda, y sin tarifa si la zona no la tiene", () => {
  assert.deepEqual(deliveryQuote(3.24, ZONES[0], 0.5), { km: 3.2, fare: 6000, band: "upTo", doubt: false });
  assert.deepEqual(deliveryQuote(7, ZONES[0], 0.5), { km: 7, fare: 8000, band: "beyond", doubt: false });
  assert.deepEqual(deliveryQuote(5.3, ZONES[0], 0.5), { km: 5.3, fare: null, band: null, doubt: true });
  assert.deepEqual(deliveryQuote(4.5, ZONES[0], 0.5), { km: 4.5, fare: null, band: null, doubt: true });
  assert.deepEqual(deliveryQuote(4.4, ZONES[0], 0.5), { km: 4.4, fare: 6000, band: "upTo", doubt: false });
  assert.deepEqual(deliveryQuote(3, ZONES[1], 0.5), { km: 3, fare: null, band: null, doubt: false });
});

test("el link al mapa lleva el recorrido desde la sucursal de salida, sin clave", () => {
  const link = mapLink({ lat: -34.6, lng: -58.4 }, "Calle Inventada 1234, Villa Ficticia");
  assert.equal(link, "https://www.google.com/maps/dir/?api=1&origin=-34.6%2C-58.4&destination=Calle%20Inventada%201234%2C%20Villa%20Ficticia&travelmode=driving");
  assert.ok(!/key=/.test(link));
});

test("clases 3 y 4, segunda pasada (22/12): un lugar negado no cuenta, y de dos localidades vale la última que afirmó", () => {
  for (const clause of ["no vive en Recoleta", "No es en Recoleta", "ya no está en Recoleta", "ni en Recoleta", "nunca fue en Recoleta", "tampoco   queda por Recoleta"]) assert.equal(denies(clause), true, clause);
  // Un "no" que abre una corrección no niega lo que sigue; y lo que no trae una negación, tampoco.
  for (const clause of ["no, perdón, es en Munro", "no perdon en munro", "No, mejor en Munro", "es en Munro", "Munro", "Calle Inventada 1234"]) assert.equal(denies(clause), false, clause);
  assert.equal(/Recoleta/.test(affirmed("No vive en Recoleta, vive en Munro")), false);
  assert.equal(/Munro/.test(affirmed("No vive en Recoleta, vive en Munro")), true);
  assert.equal(/Recoleta/.test(affirmed("Vive en Munro pero no en Recoleta")), false);
  const KNOWN = ["Villa Ficticia"];
  const cases: Array<[string, string | undefined]> = [
    ["Calle Inventada 1234, Recoleta, perdón, mejor en Villa Ficticia", "Villa Ficticia"],
    ["Calle Inventada 1234, Recoleta. Perdón, es en Villa Ficticia", "Villa Ficticia"],
    ["Calle Inventada 1234 en Recoleta, digo, en Villa Ficticia", "Villa Ficticia"],
    ["Calle Inventada 1234, no es en Recoleta, es en Palermo", "Palermo"],
    ["Calle Inventada 1234, Palermo, no en Recoleta", "Palermo"],
    ["Calle Inventada 1234, no es en Recoleta", undefined],
    // La ciudad o el partido después del barrio no lo cambian.
    ["Calle Inventada 1234, Recoleta, CABA", "Recoleta"],
    ["Calle Inventada 1234, Munro, Vicente López", "Munro"],
    // El barrio antes de la calle, en mensajes seguidos: el último.
    ["Recoleta\nPalermo\nCalle Inventada 1234", "Palermo"],
    ["en Recoleta\nno, en Villa Ficticia\nCalle Inventada 1234", "Villa Ficticia"],
    ["Recoleta\nno es en Palermo\nCalle Inventada 1234", "Recoleta"],
  ];
  for (const [text, locality] of cases) {
    const place = placeText(text, KNOWN);
    assert.equal(place?.kind, "address", text);
    assert.equal(place?.locality, locality, text);
  }
});

test("tercera pasada (23/12): la localidad de la dirección se conserva; otra que nombra después la cambia solo con una corrección con todas las letras", () => {
  const KNOWN = ["Villa Ficticia", "Pueblo Inventado"];
  const cases: Array<[string, string | undefined]> = [
    // Lo que informó Codex, y la misma clase con otras palabras: lo que dice después habla de otra cosa.
    ["Calle Melliza 300, Pueblo Inventado; yo trabajo en Villa Ficticia", "Pueblo Inventado"],
    ["Calle Melliza 300, Pueblo Inventado, trabajo en Villa Ficticia", "Pueblo Inventado"],
    ["Calle Melliza 300, Pueblo Inventado\nlos fines de semana estoy en Villa Ficticia", "Pueblo Inventado"],
    ["Calle Melliza 300, Pueblo Inventado, cerca de Villa Ficticia", "Pueblo Inventado"],
    ["Calle Melliza 300, Pueblo Inventado, Villa Ficticia", "Pueblo Inventado"],
    ["Calle Melliza 300 en Pueblo Inventado. Antes vivía en Villa Ficticia", "Pueblo Inventado"],
    // Una corrección con todas las letras: la palabra que la abre, un «no» suelto, o negar la que había dicho.
    ["Calle Melliza 300, Pueblo Inventado, perdón, Villa Ficticia", "Villa Ficticia"],
    ["Calle Melliza 300, Pueblo Inventado, en realidad es en Villa Ficticia", "Villa Ficticia"],
    ["Calle Melliza 300, Pueblo Inventado. Me equivoqué, es en Villa Ficticia", "Villa Ficticia"],
    ["Calle Melliza 300, Pueblo Inventado, no, Villa Ficticia", "Villa Ficticia"],
    ["Calle Melliza 300, Pueblo Inventado, no es en Pueblo Inventado, es en Villa Ficticia", "Villa Ficticia"],
    // Una corrección vale para una: lo que sigue a la localidad corregida vuelve a ser otra cosa.
    ["Calle Melliza 300, Pueblo Inventado, perdón, Villa Ficticia, trabajo en Pueblo Inventado", "Villa Ficticia"],
    // La que está adentro la precisa.
    ["Calle Melliza 300, CABA, Recoleta", "Recoleta"],
  ];
  for (const [text, locality] of cases) {
    const place = placeText(text, KNOWN);
    assert.equal(place?.kind, "address", text);
    assert.equal(place?.locality, locality, text);
  }
});

test("clase 2, segunda pasada (22/12): lo que sale al mapa es un lugar entero; una calle con más de dos nombres propios y nada que diga dónde empieza no se puede separar de una persona", () => {
  for (const text of ["Corrientes 1234", "Santa Fe 1234", "Calle Inventada 1234", "Avenida General Inventado 1234", "Av. Zutano Mengano Inventado 1200", "Fulano B. Inventado 1234", "9 de Julio 1234", "Fulano T. de Inventado 1234", "Zutano Inventado 1234", "Calle 12 1234"]) {
    const place = placeText(text);
    assert.ok(place !== null && place.kind === "address" && onlyPlace(place), text);
  }
  // No hay por dónde separar: no es un lugar para el servicio de mapas.
  for (const text of ["Atiende Persona Inventada Corrientes 1234", "Atiende Pilar Corrientes 1234", "Te espera Persona Inventada Corrientes 1234", "Recibe Pilar Corrientes 1234"]) {
    const place = placeText(text);
    assert.ok(place === null || !onlyPlace(place), `${text}: ${JSON.stringify(place)}`);
  }
  // Con algo que diga dónde empieza la calle, sale la calle sola.
  assert.equal(placeText("Atiende Persona Inventada en Corrientes 1234")?.text, "Corrientes 1234");
  assert.equal(placeText("Atiende Persona Inventada. Calle Inventada 1234")?.text, "Calle Inventada 1234");
  // La entrecalle y la localidad también se miran: un lugar armado por otro recorrido con una persona adentro no sale.
  assert.equal(onlyPlace({ text: "Corrientes y Recibe Persona Inventada, Munro", kind: "address", locality: "Munro" }), false);
  assert.equal(onlyPlace({ text: "Corrientes y Atiende Persona Inventada Supuestas", kind: "address" }), false);
  assert.equal(onlyPlace({ text: "Calle Inventada 1234, mi hermana Pilar", kind: "address", locality: "mi hermana Pilar" }), false);
  assert.equal(onlyPlace({ text: "Inventados y Supuestas, Recoleta", kind: "address", locality: "Recoleta" }), true);
  assert.equal(onlyPlace({ text: "Hospital Inventado", kind: "area" }), true);
  // Lo que sigue a la calle, en un mensaje que nombra a quien recibe, puede ser esa persona: no queda como la localidad.
  assert.deepEqual(placeText("Calle Inventada 1234, Pilar, mi hermana", ["Pilar"]), { text: "Calle Inventada 1234", kind: "address", unsure: true });
  assert.deepEqual(placeText("Calle Inventada 1234, Pilar", ["Pilar"], true), { text: "Calle Inventada 1234", kind: "address", unsure: true });
  for (const text of ["Calle Inventada 1234, Pilar. Es mi hermana", "Calle Inventada 1234; Pilar es mi hermana"]) assert.equal(placeText(text, ["Pilar"])?.text, "Calle Inventada 1234", text);
  // Si dice que es ahí («en Pilar»), es la localidad.
  assert.equal(placeText("Lo recibe mi hermana, Calle Inventada 1234, en Pilar", ["Pilar"])?.locality, "Pilar");
});

test("clase 4 (Dirección, 21/12): la calle vale más que el barrio dicho antes, y ese barrio es su localidad, en un mensaje o en dos seguidos", () => {
  const known = ["Villa Ficticia"];
  const there = { text: "Avenida Falsa 800, Villa Ficticia", kind: "address" as const, locality: "Villa Ficticia" };
  // El caso de la revisión (dos mensajes seguidos llegan unidos por un salto de línea) y la misma clase con otra puntuación.
  for (const text of ["Villa Ficticia\nAvenida Falsa 800", "Villa Ficticia, Avenida Falsa 800", "Villa Ficticia; Avenida Falsa 800", "en Villa Ficticia\nes Avenida Falsa 800", "estoy en Villa Ficticia\nAvenida Falsa 800 2 B"]) assert.deepEqual(placeText(text, known), there, text);
  assert.deepEqual(placeText("Recoleta\nInventados y Supuestas", known), { text: "Inventados y Supuestas, Recoleta", kind: "address", locality: "Recoleta" });
  // La localidad que viene con la calle vale más que la dicha antes.
  assert.deepEqual(placeText("Recoleta\nAvenida Falsa 800, Villa Ficticia", known), there);
  // Lo de antes no es una localidad: la calle sale sola.
  assert.deepEqual(placeText("Hospital Inventado\nAvenida Falsa 800", known), { text: "Avenida Falsa 800", kind: "address" });
  // Sin una calle, el barrio queda como estaba.
  assert.deepEqual(placeText("Villa Ficticia", known), { text: "Villa Ficticia", kind: "area" });
  assert.deepEqual(placeText("Avenida Falsa 800, Villa Ficticia", known), there);
});

console.log(`\ngeo: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
