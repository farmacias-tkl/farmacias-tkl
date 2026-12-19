/**
 * La geolocalización como la usa el agente: qué sale al servicio de mapas y qué queda. PURO, con
 * un servicio guionado. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/geo/locate.test.ts
 */
import assert from "node:assert/strict";
import { emptyForm, parseOrderForm, renderFormNote } from "../core/order-form";
import type { GeoClient } from "../core/geo";
import { deliveryFor, deliveryNow, geoFor, locateMessage, nearestToMessage } from "../core/geo-locate";
import { scriptedGeoClient } from "./scripted";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

const HOME = { ok: true as const, point: { lat: -34.61, lng: -58.41 }, precise: true, areas: ["Buenos Aires", "Ciudad Autónoma de Buenos Aires"] };
const ZONES = [{ name: "Capital", originBranchId: "suc-a", localities: ["CABA"], fare: { limitKm: 5, upTo: 6000, beyond: 8000 } }];
/** Con qué se decidió la tarifa: la fila de la zona y el margen de duda. Queda con lo calculado, para saber si sigue valiendo. */
const SHEET = { fare: ZONES[0].fare, doubtKm: 0.5 };
const KNOWLEDGE = { zones: ZONES, branchPoint: (id: string) => (id === "suc-a" ? { lat: -34.6, lng: -58.4 } : null) };
const sentTo = (calls: ReturnType<typeof scriptedGeoClient>["calls"]) => calls.flatMap((c) => (c.kind === "locate" ? [c.text] : []));

test("el interruptor: apagada o sin servicio de mapas, no hay a quién llamar", () => {
  const { client } = scriptedGeoClient({});
  assert.equal(geoFor({}, client, "nearness"), null);
  assert.equal(geoFor({ geolocation: undefined }, client, "nearness"), null);
  assert.equal(geoFor({ geolocation: "georef" }, undefined, "nearness"), null);
  assert.equal(geoFor({ geolocation: "georef" }, client, "nearness"), client);
});

test("al servicio de mapas sale solo el lugar: ni el nombre, ni el teléfono, ni el DNI, ni el afiliado, ni el piso", async () => {
  const messages = [
    "Calle Inventada 1234, piso 3 depto B, soy Juan Inventado, tel 11 5555-0000",
    "Hola! mi nombre es Ana Ficticia\nDNI 30.111.222\nCalle Inventada 1234\nafiliado 998877665544",
    "mandalo a Calle Inventada 1234 timbre 2, mi mail es ana@correo.invalid y mi cel 1155550000",
    "Calle Inventada 1234 5to A, credencial 12345678901",
  ];
  for (const message of messages) {
    const { client, calls } = scriptedGeoClient({ places: { "Calle Inventada 1234": HOME } });
    const found = await locateMessage(client, message);
    assert.deepEqual(sentTo(calls), ["Calle Inventada 1234"], message);
    assert.equal(found?.ok, true);
  }
  // Un mensaje que no nombra un lugar no sale.
  for (const message of ["Soy Juan Inventado, DNI 30111222", "mi teléfono es 1155550000", "¿hacen envíos?", "ana@correo.invalid", ""]) {
    const { client, calls } = scriptedGeoClient({});
    assert.equal(await locateMessage(client, message), null, message);
    assert.deepEqual(calls, [], message);
  }
});

test("clase 2 (Dirección, 21/12): quien lo recibe no sale al servicio de mapas, ni delante de la calle ni como referencia", async () => {
  for (const message of ["Recibe Persona Inventada en Calle Inventada 1234", "Lo recibe mi hermana Pilar en Calle Inventada 1234", "Es mi hermana. Calle Inventada 1234", "para Pilar Calle Inventada 1234", "Persona Inventada Calle Inventada 1234"]) {
    const { client, calls } = scriptedGeoClient({ places: { "Calle Inventada 1234": HOME } });
    const found = await locateMessage(client, message);
    assert.deepEqual(sentTo(calls), ["Calle Inventada 1234"], message);
    assert.equal(found?.ok, true);
  }
  // Sin por dónde separar la calle de la persona, o con la casa de alguien como referencia: no sale nada.
  for (const message of ["Lo recibe mi hermana Pilar Corrientes 1234", "estoy en casa de Pilar Inventada", "es para Pilar, mi hermana"]) {
    const { client, calls } = scriptedGeoClient({});
    assert.equal(await locateMessage(client, message), null, message);
    assert.deepEqual(calls, [], message);
  }
});

test("clase 3 (Dirección, 21/12): lo que devuelve el mapa tiene que estar donde el cliente dijo; si no, no se ubicó", async () => {
  const CITY = ["Buenos Aires", "Comuna 2", "Ciudad Autónoma de Buenos Aires"];
  const at = (areas: string[]) => ({ ok: true as const, point: { lat: -34.61, lng: -58.41 }, precise: true, areas });
  const KNOWN = ["CABA", "Villa Ficticia"];
  const zones = [...ZONES, { name: "Villa Ficticia", originBranchId: "suc-a", localities: ["Villa Ficticia"], fare: { limitKm: 5, upTo: 6000, beyond: 8000 } }];
  const cases: Array<[string, string[], boolean]> = [
    // Lo que informó Codex: dijo Villa Ficticia y el mapa devuelve un punto de la ciudad.
    ["Calle Inventada 1234, Villa Ficticia", CITY, false],
    ["Calle Inventada 1234, Villa Ficticia", ["Villa Ficticia", "Partido Inventado", "Buenos Aires"], true],
    ["Calle Inventada 1234, Villa Ficticia", ["Otra Localidad", "Partido Inventado", "Buenos Aires"], false],
    // La ciudad: alcanza con que el punto esté en la ciudad. Un barrio: si el mapa dice el barrio, tiene que ser ese (segunda pasada, 22/12);
    // si el mapa da solo la comuna, no hay con qué comparar y alcanza con la ciudad.
    ["Calle Inventada 1234, Recoleta", CITY, true],
    ["Calle Inventada 1234, Recoleta", ["Palermo", "Comuna 14", "Ciudad Autónoma de Buenos Aires"], false],
    ["Calle Inventada 1234, Recoleta", ["Villa Lugano", "Comuna 8", "Ciudad Autónoma de Buenos Aires"], false],
    ["Calle Inventada 1234, Recoleta", ["Comuna 8", "Ciudad Autónoma de Buenos Aires", "Villa Lugano"], false],
    ["Calle Inventada 1234, Recoleta", ["RECOLETA", "Comuna 2", "Ciudad Autónoma de Buenos Aires"], true],
    ["Calle Inventada 1234, Recoleta", ["Comuna 2", "Ciudad Autónoma de Buenos Aires"], true],
    // El mismo barrio con sus dos nombres, sin tilde o abreviado.
    ["Calle Inventada 1234, Pompeya", ["Nueva Pompeya", "Comuna 4", "Ciudad Autónoma de Buenos Aires"], true],
    ["Calle Inventada 1234, nuñez", ["Núñez", "Comuna 13", "Ciudad Autónoma de Buenos Aires"], true],
    ["Calle Inventada 1234, V. Urquiza", ["Villa Urquiza", "Comuna 12", "Ciudad Autónoma de Buenos Aires"], true],
    ["Calle Inventada 1234, V. Urquiza", ["Villa Pueyrredón", "Comuna 12", "Ciudad Autónoma de Buenos Aires"], false],
    // Dijo la ciudad, o un nombre de todos los días que no es un barrio de la lista: cualquier barrio de la ciudad vale.
    ["Calle Inventada 1234, CABA", ["Villa Lugano", "Comuna 8", "Ciudad Autónoma de Buenos Aires"], true],
    ["Calle Inventada 1234, Once", ["Balvanera", "Comuna 3", "Ciudad Autónoma de Buenos Aires"], true],
    ["Calle Inventada 1234, Recoleta", ["Recoleta", "Comuna 2", "Buenos Aires"], true],
    ["Calle Inventada 1234, Recoleta", ["Villa Ficticia", "Partido Inventado", "Buenos Aires"], false],
    ["Calle Inventada 1234, CABA", CITY, true],
    ["Calle Inventada 1234, CABA", ["Munro", "Vicente López", "Buenos Aires"], false],
    ["Calle Inventada 1234, Once", CITY, true],
    // Una localidad de la lista pública: ella, o su partido si el mapa no dice la localidad. Otra localidad del mismo partido no.
    ["Calle Inventada 1234, Munro", ["Munro", "Vicente López", "Buenos Aires"], true],
    ["Calle Inventada 1234, Munro", ["Vicente López", "Buenos Aires"], true],
    ["Calle Inventada 1234, Munro", ["Olivos", "Vicente López", "Buenos Aires"], false],
    ["Calle Inventada 1234, Munro", CITY, false],
    // Un partido entero: cualquier localidad de ese partido.
    ["Calle Inventada 1234, Pilar", ["Localidad Inventada", "Pilar", "Buenos Aires"], true],
    ["Calle Inventada 1234, Pilar", ["Localidad Inventada", "Escobar", "Buenos Aires"], false],
    ["Calle Inventada 1234, Pilar", CITY, false],
    // Si el mapa no dice dónde está, no hay con qué comparar: queda como estaba.
    ["Calle Inventada 1234, Villa Ficticia", [], true],
    ["Calle Inventada 1234, Villa Ficticia", ["Buenos Aires"], true],
  ];
  for (const [text, areas, ok] of cases) {
    const { client, calls } = scriptedGeoClient({ places: { [text]: at(areas) } });
    const found = await locateMessage(client, text, undefined, KNOWN);
    assert.deepEqual(sentTo(calls), [text], text);
    assert.deepEqual(found, ok ? at(areas) : { ok: false, reason: "not_found" }, `${text} → ${areas.join(", ")}`);
  }
  // Sin una localidad dicha no hay nada que contradecir.
  const alone = scriptedGeoClient({ places: { "Calle Inventada 1234": at(CITY) } });
  assert.equal((await locateMessage(alone.client, "Calle Inventada 1234", undefined, KNOWN))?.ok, true);
  // Con la contradicción no se cotiza, no se dice la zona ni se mide la distancia, y no hay sucursal más cercana.
  const wrong = scriptedGeoClient({ places: { "Calle Inventada 1234, Villa Ficticia": at(CITY) }, km: { "-34.61,-58.41": 3.2 } });
  const info = await deliveryFor(wrong.client, "Calle Inventada 1234, Villa Ficticia", { ...KNOWLEDGE, zones, known: KNOWN });
  assert.deepEqual(info, { result: "no_ubicada", zone: null, originBranchId: null, km: null, fare: null });
  assert.equal(wrong.calls.some((c) => c.kind === "route"), false);
  const near = await nearestToMessage(wrong.client, "Calle Inventada 1234, Villa Ficticia", [{ id: "suc-a", point: { lat: -34.6, lng: -58.4 } }], KNOWN);
  assert.deepEqual(near.ids, []);
  // Más de un lugar con esa dirección: valen solo los que están donde dijo. Uno solo, es ese; ninguno, no se ubicó.
  const options = [{ point: { lat: -34.61, lng: -58.41 }, areas: CITY }, { point: { lat: -34.56, lng: -58.51 }, areas: ["Villa Ficticia", "Partido Inventado", "Buenos Aires"] }];
  const twice = scriptedGeoClient({ places: { "Calle Inventada 1234, Villa Ficticia": { ok: false, reason: "ambiguous", options }, "Calle Inventada 1234, Munro": { ok: false, reason: "ambiguous", options } } });
  assert.deepEqual(await locateMessage(twice.client, "Calle Inventada 1234, Villa Ficticia", undefined, KNOWN), { ok: true, point: options[1].point, precise: true, areas: options[1].areas });
  assert.deepEqual(await locateMessage(twice.client, "Calle Inventada 1234, Munro", undefined, KNOWN), { ok: false, reason: "not_found" });
  assert.equal((await deliveryFor(twice.client, "Calle Inventada 1234, Villa Ficticia", { ...KNOWLEDGE, zones, known: KNOWN }))?.zone, "Villa Ficticia");
});

test("el envío: de la respuesta quedan la zona, la sucursal de salida, la distancia y la tarifa; las coordenadas del cliente no", async () => {
  const { client, calls } = scriptedGeoClient({ places: { "Calle Inventada 1234": HOME }, km: { "-34.61,-58.41": 3.24 } });
  const info = await deliveryFor(client, "Calle Inventada 1234, piso 3", KNOWLEDGE);
  assert.deepEqual(info, { result: "ok", zone: "Capital", originBranchId: "suc-a", km: 3.2, fare: 6000, sheet: SHEET });
  assert.deepEqual(calls.map((c) => c.kind), ["locate", "route"]);
  assert.doesNotMatch(JSON.stringify(info), /34\.61|58\.41|Inventada 1234/);
  // En la ficha entra eso y nada más, y vuelve entera de la pantalla de Probar.
  const form = { ...emptyForm("conv", 0), delivery: { ...info!, messageId: "m5" } };
  assert.deepEqual(parseOrderForm(JSON.parse(JSON.stringify(form))), form);
  assert.equal(parseOrderForm({ ...form, delivery: { ...form.delivery, address: "Calle Inventada 1234" } }), null);
  assert.equal(parseOrderForm({ ...form, delivery: { ...form.delivery, result: "otra cosa" } }), null);
  // La fila con que se decidió la tarifa: solo números. Sin ella (una ficha de antes) también vale.
  assert.equal(parseOrderForm({ ...form, delivery: { ...form.delivery, sheet: { ...SHEET, street: "Calle Inventada 1234" } } }), null);
  assert.equal(parseOrderForm({ ...form, delivery: { ...form.delivery, sheet: { fare: { ...SHEET.fare, upTo: "6000" }, doubtKm: 0.5 } } }), null);
  const { sheet: _sheet, ...before } = form.delivery;
  assert.deepEqual(parseOrderForm(JSON.parse(JSON.stringify({ ...form, delivery: before }))), { ...form, delivery: before });
  // Una ficha de antes, sin el dato, sigue valiendo.
  assert.deepEqual(parseOrderForm(JSON.parse(JSON.stringify(emptyForm("conv", 0)))), emptyForm("conv", 0));
});

test("el envío no decide: sin zonas no llama; un barrio, una dirección sin ubicar o fuera de zona quedan dichos y nada más", async () => {
  const none = scriptedGeoClient({ places: { "Calle Inventada 1234": HOME } });
  assert.equal(await deliveryFor(none.client, "Calle Inventada 1234", { ...KNOWLEDGE, zones: [] }), null);
  assert.deepEqual(none.calls, []);
  const area = scriptedGeoClient({});
  assert.equal((await deliveryFor(area.client, "vivo en Barrio Imaginario", KNOWLEDGE))?.result, "no_ubicada");
  assert.deepEqual(area.calls, []);
  const cases: Array<[Parameters<typeof scriptedGeoClient>[0], string]> = [
    [{}, "no_ubicada"],
    [{ places: { "Calle Inventada 1234": { ok: false, reason: "ambiguous" } } }, "ambigua"],
    [{ places: { "Calle Inventada 1234": { ok: false, reason: "error" } } }, "sin_servicio"],
    [{ places: { "Calle Inventada 1234": { ...HOME, precise: false } } }, "no_ubicada"],
    [{ places: { "Calle Inventada 1234": { ok: false, reason: "outside" } } }, "fuera_de_zona"],
    [{ places: { "Calle Inventada 1234": { ...HOME, areas: ["Otra Localidad", "Otro Partido"] } } }, "fuera_de_zona"],
    // Sin el recorrido en auto (18/12) se decide con la línea recta: a 1,4 km del local es el importe hasta.
    [{ places: { "Calle Inventada 1234": HOME } }, "ok"],
    [{ places: { "Calle Inventada 1234": HOME }, km: { "-34.61,-58.41": 4.8 } }, "duda"],
    [{ places: { "Calle Inventada 1234": HOME }, km: { "-34.61,-58.41": 7 } }, "ok"],
    // Google no dijo en qué localidad está: no se sabe la zona, que no es lo mismo que estar afuera.
    [{ places: { "Calle Inventada 1234": { ...HOME, areas: [] } } }, "no_ubicada"],
    // Un recorrido imposible no se usa: vale la línea recta.
    [{ places: { "Calle Inventada 1234": HOME }, km: { "-34.61,-58.41": 5000 } }, "ok"],
  ];
  for (const [script, result] of cases) {
    const { client, calls } = scriptedGeoClient(script);
    const info = await deliveryFor(client, "Calle Inventada 1234", KNOWLEDGE);
    assert.equal(info?.result, result, JSON.stringify(script));
    if (result === "no_ubicada" || result === "ambigua" || result === "fuera_de_zona" || result === "sin_servicio") {
      assert.deepEqual([info?.zone, info?.km, info?.fare], [null, null, null]);
      assert.equal(calls.some((c) => c.kind === "route"), false, "no se pide la distancia de una dirección sin zona");
    }
  }
});

test("18/12 · más de un lugar con esa dirección: si uno solo cae en una zona de envío, es ese; con dos adentro se pregunta; con ninguno, está fuera de zona", async () => {
  const inZone = { point: HOME.point, areas: ["Palermo", "Comuna 14", "Ciudad Autónoma de Buenos Aires"] };
  const elsewhere = { point: { lat: -34.7, lng: -58.3 }, areas: ["Otra Localidad", "Otro Partido", "Buenos Aires"] };
  const run = async (...options: Array<typeof inZone>) => deliveryFor(scriptedGeoClient({ places: { "Calle Inventada 1234": { ok: false, reason: "ambiguous", options } } }).client, "Calle Inventada 1234", KNOWLEDGE);
  const one = await run(elsewhere, inZone);
  assert.deepEqual([one?.result, one?.zone, one?.fare, one?.line], ["ok", "Capital", 6000, true]);
  assert.equal((await run(inZone, { ...inZone, point: { lat: -34.65, lng: -58.47 } }))?.result, "ambigua");
  assert.deepEqual(await run(elsewhere, { ...elsewhere, point: { lat: -34.8, lng: -58.3 } }), { result: "fuera_de_zona", zone: null, originBranchId: null, km: null, fare: null });
  // Revisión de Codex: un lugar que cae en dos zonas también tiene envío; con otro adentro, se pregunta.
  const twoZones = { ...KNOWLEDGE, zones: [...ZONES, { name: "Barrio", originBranchId: "suc-a", localities: ["Palermo"], fare: null }, { name: "Otra", originBranchId: "suc-a", localities: ["Otra Localidad"], fare: null }] };
  assert.equal((await deliveryFor(scriptedGeoClient({ places: { "Calle Inventada 1234": { ok: false, reason: "ambiguous", options: [inZone, elsewhere] } } }).client, "Calle Inventada 1234", twoZones))?.result, "ambigua");
  // Sin los lugares (no se pudieron separar) sigue siendo ambiguo.
  assert.equal((await deliveryFor(scriptedGeoClient({ places: { "Calle Inventada 1234": { ok: false, reason: "ambiguous" } } }).client, "Calle Inventada 1234", KNOWLEDGE))?.result, "ambigua");
});

test("revisión de Codex: con el cálculo del costo apagado se identifica solo la zona, sin pedir la distancia", async () => {
  const { client, calls } = scriptedGeoClient({ places: { "Calle Inventada 1234": HOME }, km: { "-34.61,-58.41": 3.24 } });
  const info = await deliveryFor(client, "Calle Inventada 1234", { ...KNOWLEDGE, quote: false });
  assert.deepEqual(info, { result: "sin_distancia", zone: "Capital", originBranchId: "suc-a", km: null, fare: null, zoneOnly: true });
  assert.deepEqual(calls.map((c) => c.kind), ["locate"]);
  // Lo que no depende de la tarifa queda igual: afuera de las zonas, o sin ubicar.
  const { client: far } = scriptedGeoClient({ places: { "Calle Inventada 1234": { ...HOME, areas: ["Otra Localidad", "Otro Partido", "Buenos Aires"] } } });
  assert.equal((await deliveryFor(far, "Calle Inventada 1234", { ...KNOWLEDGE, quote: false }))?.result, "fuera_de_zona");
  // Vuelve entera de afuera, y vale mientras la zona siga estando y salga de la misma sucursal.
  const form = { ...emptyForm("conv", 0), delivery: { ...info!, messageId: "m5" } };
  assert.deepEqual(parseOrderForm(JSON.parse(JSON.stringify(form))), form);
  assert.equal(parseOrderForm({ ...form, delivery: { ...form.delivery, zoneOnly: false } }), null);
  assert.equal(parseOrderForm({ ...form, delivery: { ...form.delivery, result: "ok", km: 3.2, fare: 6000 } }), null);
  assert.equal(deliveryNow(info!, { zones: [{ ...ZONES[0], fare: { limitKm: 5, upTo: 9999, beyond: 12000 } }] }), info);
  assert.equal(deliveryNow(info!, { zones: [{ ...ZONES[0], originBranchId: "suc-b" }] }), null);
});

test("revisión de Codex: lo calculado vale con la misma fila; con otra, la tarifa se decide de nuevo; y sin la zona, no sirve", async () => {
  const { client } = scriptedGeoClient({ places: { "Calle Inventada 1234": HOME }, km: { "-34.61,-58.41": 3.24 } });
  const info = (await deliveryFor(client, "Calle Inventada 1234", KNOWLEDGE))!;
  assert.equal(deliveryNow(info, KNOWLEDGE), info);
  const raised = [{ ...ZONES[0], fare: { limitKm: 5, upTo: 9999, beyond: 12000 } }];
  assert.deepEqual(deliveryNow(info, { zones: raised }), { ...info, fare: 9999, sheet: { fare: raised[0].fare, doubtKm: 0.5 } });
  // El límite corrido: la misma distancia cae del otro lado, o en el margen de duda.
  assert.equal(deliveryNow(info, { zones: [{ ...ZONES[0], fare: { ...ZONES[0].fare, limitKm: 2 } }] })?.fare, 8000);
  assert.deepEqual((({ result, fare }) => ({ result, fare }))(deliveryNow(info, { zones: [{ ...ZONES[0], fare: { ...ZONES[0].fare, limitKm: 3 } }] })!), { result: "duda", fare: null });
  assert.deepEqual((({ result, fare }) => ({ result, fare }))(deliveryNow(info, { zones: ZONES, doubtKm: 2 })!), { result: "duda", fare: null });
  assert.deepEqual((({ result, fare }) => ({ result, fare }))(deliveryNow(info, { zones: [{ ...ZONES[0], fare: null }] })!), { result: "sin_tarifa", fare: null });
  // La zona ya no está, o sale de otra sucursal: la distancia guardada no sirve.
  assert.equal(deliveryNow(info, { zones: [{ ...ZONES[0], name: "Centro" }] }), null);
  assert.equal(deliveryNow(info, { zones: [{ ...ZONES[0], originBranchId: "suc-b" }] }), null);
  // Una ficha de antes, sin la fila: no se sabe con cuál se calculó, y se decide con la de ahora.
  const { sheet: _sheet, ...before } = info;
  assert.deepEqual(deliveryNow(before, KNOWLEDGE), info);
  // Sin zona no hay importe que revisar.
  const out = { result: "fuera_de_zona" as const, zone: null, originBranchId: null, km: null, fare: null };
  assert.equal(deliveryNow(out, { zones: raised }), out);
});

test("el margen de duda se mide con la distancia como vino, no con la redondeada", async () => {
  const zones = [{ name: "Capital", originBranchId: "suc-a", localities: ["CABA"], fare: { limitKm: 5.03, upTo: 6000, beyond: 8000 } }];
  const { client } = scriptedGeoClient({ places: { "Calle Inventada 1234": HOME }, km: { "-34.61,-58.41": 4.54 } });
  assert.deepEqual(await deliveryFor(client, "Calle Inventada 1234", { ...KNOWLEDGE, zones }), { result: "duda", zone: "Capital", originBranchId: "suc-a", km: 4.5, fare: null, sheet: { fare: zones[0].fare, doubtKm: 0.5 } });
});

test("la ficha no acepta un envío que no cierra: una tarifa en duda, una distancia sin zona", () => {
  const base = { ...emptyForm("conv", 0) };
  const ok = { result: "ok", zone: "Capital", originBranchId: "suc-a", km: 3.2, fare: 6000, messageId: "m5" };
  assert.notEqual(parseOrderForm({ ...base, delivery: ok }), null);
  assert.notEqual(parseOrderForm({ ...base, delivery: { ...ok, result: "duda", fare: null } }), null);
  assert.notEqual(parseOrderForm({ ...base, delivery: { result: "fuera_de_zona", zone: null, originBranchId: null, km: null, fare: null, messageId: "m5" } }), null);
  for (const bad of [{ ...ok, result: "duda" }, { ...ok, result: "sin_tarifa" }, { ...ok, fare: null }, { ...ok, km: null }, { ...ok, zone: null }, { ...ok, result: "fuera_de_zona" }, { ...ok, result: "no_ubicada" },
    { ...ok, result: "sin_distancia", fare: null }, { ...ok, km: 5000 }]) assert.equal(parseOrderForm({ ...base, delivery: bad }), null, JSON.stringify(bad));
});

test("un servicio de mapas que falla no rompe: no hay resultado", async () => {
  const broken: GeoClient = { locate: async () => { throw new Error("Calle Inventada 1234"); }, drivingKm: async () => { throw new Error("sin red"); } };
  assert.deepEqual(await locateMessage(broken, "Calle Inventada 1234"), { ok: false, reason: "error" });
  assert.deepEqual(await nearestToMessage(broken, "Calle Inventada 1234", [{ id: "suc-a", point: { lat: -34.6, lng: -58.4 } }]), { ids: [], ask: null });
  assert.equal((await deliveryFor(broken, "Calle Inventada 1234", KNOWLEDGE))?.result, "sin_servicio");
  const halfBroken: GeoClient = { locate: async () => HOME, drivingKm: broken.drivingKm };
  assert.deepEqual(await deliveryFor(halfBroken, "Calle Inventada 1234", KNOWLEDGE), { result: "ok", zone: "Capital", originBranchId: "suc-a", km: 1.4, fare: 6000, line: true, sheet: SHEET });
});

test("18/12 · sin el recorrido en auto la tarifa se decide con la línea recta, y solo cuando es segura", async () => {
  const at = async (lat: number, lng: number, knowledge: Parameters<typeof deliveryFor>[2] = KNOWLEDGE) => deliveryFor(scriptedGeoClient({ places: { "Calle Inventada 1234": { ...HOME, point: { lat, lng } } } }).client, "Calle Inventada 1234", knowledge);
  // A 1,4 km: seguro que el recorrido no llega a 5.
  assert.deepEqual(await at(-34.61, -58.41), { result: "ok", zone: "Capital", originBranchId: "suc-a", km: 1.4, fare: 6000, line: true, sheet: SHEET });
  // A 4,3 km en línea recta el recorrido puede dar más o menos de 5: no se dice un importe.
  assert.deepEqual(await at(-34.62, -58.44), { result: "duda", zone: "Capital", originBranchId: "suc-a", km: 4.3, fare: null, line: true, sheet: SHEET });
  // A 8,5 km en línea recta el recorrido también pasa de 5.
  assert.deepEqual(await at(-34.65, -58.47), { result: "ok", zone: "Capital", originBranchId: "suc-a", km: 8.5, fare: 8000, line: true, sheet: SHEET });
  // La zona sin tarifa, y la sucursal de salida sin coordenadas.
  assert.deepEqual(await at(-34.61, -58.41, { ...KNOWLEDGE, zones: [{ ...ZONES[0], fare: null }] }), { result: "sin_tarifa", zone: "Capital", originBranchId: "suc-a", km: 1.4, fare: null, line: true, sheet: { fare: null, doubtKm: 0.5 } });
  assert.deepEqual(await at(-34.61, -58.41, { ...KNOWLEDGE, branchPoint: () => null }), { result: "sin_distancia", zone: "Capital", originBranchId: "suc-a", km: null, fare: null, sheet: SHEET });
  // Con el recorrido en auto no cambia nada: manda esa distancia.
  const driven = scriptedGeoClient({ places: { "Calle Inventada 1234": HOME }, km: { "-34.61,-58.41": 7 } });
  assert.deepEqual(await deliveryFor(driven.client, "Calle Inventada 1234", KNOWLEDGE), { result: "ok", zone: "Capital", originBranchId: "suc-a", km: 7, fare: 8000, sheet: SHEET });
});

test("la más cercana: sin coordenadas cargadas en ninguna sucursal no se llama", async () => {
  const { client, calls } = scriptedGeoClient({ places: { "Hospital Inventado": { ...HOME, precise: false } } });
  assert.deepEqual(await nearestToMessage(client, "cerca del Hospital Inventado", [{ id: "suc-a", point: null }]), { ids: [], ask: null });
  assert.deepEqual(calls, []);
  assert.deepEqual(await nearestToMessage(client, "cerca del Hospital Inventado", [{ id: "suc-a", point: { lat: -34.6, lng: -58.4 } }, { id: "suc-b", point: { lat: -34.2, lng: -58.9 } }]), { ids: ["suc-a"], ask: null });
});

test("lo que falta para ubicarlo: la localidad si hay más de uno, la calle si la referencia no se conoce; con una falla, nada", async () => {
  const branches = [{ id: "suc-a", point: { lat: -34.6, lng: -58.4 } }];
  const ask = async (message: string, reason: "ambiguous" | "not_found" | "outside" | "error") =>
    (await nearestToMessage({ locate: async () => ({ ok: false, reason }), drivingKm: async () => null }, message, branches)).ask;
  assert.equal(await ask("Calle Inventada 1234", "ambiguous"), "locality");
  assert.equal(await ask("cerca del Hospital Inventado", "not_found"), "street");
  assert.equal(await ask("Calle Inventada 1234", "not_found"), null);
  for (const reason of ["outside", "error"] as const) assert.equal(await ask("cerca del Hospital Inventado", reason), null);
  assert.equal(await ask("no sé", "ambiguous"), null);
});

test("la nota del operador: zona, sucursal de salida, distancia y tarifa; al cambiar a retiro, lo del envío se va", () => {
  const deps = { insurerName: () => null, branchName: (id: string) => (id === "suc-a" ? "TKL Inventada A" : null), route: () => "https://mapa.invalid/recorrido" };
  const form = emptyForm("conv", 0);
  form.mode.value = "delivery";
  form.billing.address = true;
  form.delivery = { result: "ok", zone: "Capital", originBranchId: "suc-a", km: 12, fare: 8000, messageId: "m5" };
  const note = renderFormNote(form, deps);
  assert.match(note, /Envío: zona Capital, sale de TKL Inventada A\. Distancia en auto: 12 km\. Tarifa de la planilla: \$8\.000, a confirmar por el operador\.\nRecorrido: https:\/\/mapa\.invalid\/recorrido/);
  form.delivery = { result: "fuera_de_zona", zone: null, originBranchId: null, km: null, fare: null, messageId: "m5" };
  assert.match(renderFormNote(form, deps), /Envío: la dirección está fuera de zona de envío\./);
  assert.doesNotMatch(renderFormNote(form, deps), /Recorrido|Distancia/);
  form.mode.value = "pickup";
  assert.doesNotMatch(renderFormNote(form, deps), /Envío:/);
});

void Promise.all(pending).then(() => {
  console.log(`\ngeo/locate: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
