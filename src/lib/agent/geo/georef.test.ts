/**
 * El cliente de Georef, contra respuestas armadas acá: no sale ninguna llamada real. Las calles
 * y las coordenadas son inventadas; los nombres de partidos y barrios son los públicos.
 *
 *   npx tsx src/lib/agent/geo/georef.test.ts
 */
import assert from "node:assert/strict";
import { placeText } from "../core/geo-place";
import { georefClient } from "./georef";
import { GEO_CREDITS, GEO_PROVIDERS } from "./options";
import { buildGeoClient } from "./provider";
import { GOOGLE_MAPS_KEY_ENV } from "./google";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

/** `number`: la altura que devuelve. Sin decirlo, la que se pidió; `null`, ninguna. */
interface Row { street: string; cross?: string; number?: number | null; locality?: string | null; partido?: string; province?: "02" | "06"; lat?: number | null; lng?: number | null }
const PROVINCES = { "02": "Ciudad Autónoma de Buenos Aires", "06": "Buenos Aires" };
const address = (r: Row) => ({
  calle: { nombre: r.street }, calle_cruce_1: { nombre: r.cross ?? null }, calle_cruce_2: { nombre: null }, altura: { valor: r.number },
  localidad: { nombre: r.locality ?? null }, departamento: { nombre: r.partido ?? "Comuna 5" }, provincia: { id: r.province ?? "02", nombre: PROVINCES[r.province ?? "02"] },
  ubicacion: { lat: r.lat === undefined ? -34.6 : r.lat, lon: r.lng === undefined ? -58.42 : r.lng },
});
type Params = Record<string, string>;
/** Contesta según lo que se pidió, como el servicio: filas por función. */
function fake(answer: (path: string, params: Params) => unknown, status = 200) {
  const sent: Array<{ path: string; params: Params; cache: string | null }> = [];
  const fetchFake = (async (input: unknown, init?: { cache?: string }) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://apis.datos.gob.ar");
    const path = url.pathname.replace("/georef/api/v2.1", ""), params = Object.fromEntries(url.searchParams);
    sent.push({ path, params, cache: init?.cache ?? null });
    const body = answer(path, params) as { direcciones?: Array<{ altura: { valor?: number | null } }> };
    const asked = Number(/\s(\d{3,5})$/.exec(params.direccion ?? "")?.[1]) || null;
    for (const row of body?.direcciones ?? []) if (row.altura.valor === undefined) row.altura.valor = asked;
    return { ok: status === 200, status, json: async () => body };
  }) as unknown as typeof fetch;
  return { sent, client: georefClient({ fetch: fetchFake }) };
}
const rows = (...list: Row[]) => ({ cantidad: list.length, total: list.length, direcciones: list.map(address) });
/** Vinieron todas las filas que se pidieron: puede haber más. */
const full = (r: Row) => rows(...Array.from({ length: 500 }, () => r));
const place = (message: string, known: string[] = []) => { const p = placeText(message, known); assert.ok(p, message); return p; };

test("con la localidad: filtra por provincia, manda solo la calle y la altura, y vuelve el punto con su zona", async () => {
  const { sent, client } = fake(() => rows({ street: "AV INVENTADA", number: 1234, locality: "San Nicolás", partido: "Comuna 1" }, { street: "AV INVENTADA", number: 1234, locality: "Almagro", lat: null, lng: null }));
  assert.deepEqual(await client.locate(place("vivo en Av. Inventada 1234, CABA, soy Persona Inventada")), { ok: true, point: { lat: -34.6, lng: -58.42 }, precise: true, areas: ["San Nicolás", "Comuna 1", "Ciudad Autónoma de Buenos Aires"] });
  assert.deepEqual(sent, [{ path: "/direcciones", params: { direccion: "Av. Inventada 1234", provincia: "02", max: "500" }, cache: "no-store" }]);
});

test("una localidad del conurbano filtra por su partido, y entre calles iguales elige la de esa localidad", async () => {
  const { sent, client } = fake(() => rows(
    { street: "AV GRL JOSE DE FICTICIO", number: 2100, locality: "Florida", partido: "Vicente López", province: "06", lat: -34.53, lng: -58.49 },
    { street: "FICTICIO", number: 2100, locality: "Munro", partido: "Vicente López", province: "06", lat: -34.55, lng: -58.53 }));
  const r = await client.locate(place("Ficticio 2100, Florida"));
  assert.ok(r.ok && r.point.lat === -34.53);
  assert.deepEqual(sent.map((s) => s.params), [{ direccion: "Ficticio 2100", provincia: "06", departamento: "Vicente López", max: "500" }]);
  // Con el nombre del partido solo no alcanza para elegir: es ambiguo.
  const whole = await client.locate(place("Ficticio 2100, Vicente López"));
  assert.ok(!whole.ok && whole.reason === "ambiguous" && whole.options?.length === 2);
});

test("sin localidad busca donde se atiende, según la planilla; si no hay dónde, o dijo un lugar que no se conoce, es ambiguo y no sale nada", async () => {
  const { sent, client } = fake((_, p) => (p.provincia === "02" ? rows({ street: "AV INVENTADA", number: 1234 }) : rows()));
  assert.equal((await client.locate(place("Inventada 1234"), ["CABA", "Palermo", "Munro", "San Miguel"])).ok, true);
  assert.deepEqual(sent.map((s) => [s.params.provincia, s.params.departamento]), [["02", undefined], ["06", "Vicente López"], ["06", "San Miguel"]]);
  sent.length = 0;
  assert.deepEqual(await client.locate(place("Inventada 1234")), { ok: false, reason: "ambiguous" });
  assert.deepEqual(await client.locate(place("Inventada 1234, Localidad Rara"), ["CABA"]), { ok: false, reason: "ambiguous" });
  assert.deepEqual(sent, []);
});

test("el nombre de la calle tiene que coincidir: ni por una parte, ni por parecido si hay una igual", async () => {
  const only = (...list: Row[]) => fake(() => rows(...list)).client.locate(place("San Ficticio 2100, CABA"));
  assert.deepEqual(await only({ street: "FICTICIO J INVENTADO" }, { street: "FICTICIO M DE EJEMPLO" }), { ok: false, reason: "not_found" });
  assert.equal((await only({ street: "3039 AV GRAL SAN FICTICIO" }, { street: "FICTICIO J INVENTADO", lat: -34.65 })).ok, true);
  const typo = (written: string, ...list: Row[]) => fake(() => rows(...list)).client.locate(place(`${written} 5000, CABA`));
  assert.equal((await typo("Inventadia", { street: "AV INVENTAVIA" })).ok, true, "un error de tipeo");
  assert.equal((await typo("Presidente Peron", { street: "GENARO BERON DE EJEMPLO" })).ok, false, "otra inicial no es un error de tipeo");
  const both = await typo("Inventada", { street: "INVENTADE", lat: -34.65 }, { street: "AV INVENTADA" });
  assert.ok(both.ok && both.point.lat === -34.6);
  // La altura que volvió tiene que ser la que se pidió.
  assert.equal((await typo("Inventada", { street: "AV INVENTADA", number: 500 })).ok, false);
  assert.equal((await typo("Inventada", { street: "AV INVENTADA", number: null })).ok, false, "vino la calle sola");
});

test("dos lugares a más de 1 km: ambiguo; cerca uno de otro, no; sin coordenadas, no se usa; fuera del área, tampoco", async () => {
  const run = (...list: Row[]) => fake(() => rows(...list)).client.locate(place("Inventada 1234, CABA"));
  // Dos lugares distintos: no se elige, y van los dos para quien sepa las zonas de envío.
  assert.deepEqual(await run({ street: "INVENTADA" }, { street: "INVENTADA", lat: -34.65 }), { ok: false, reason: "ambiguous", options: [
    { point: { lat: -34.6, lng: -58.42 }, areas: ["Comuna 5", "Ciudad Autónoma de Buenos Aires"] }, { point: { lat: -34.65, lng: -58.42 }, areas: ["Comuna 5", "Ciudad Autónoma de Buenos Aires"] }] });
  assert.equal((await run({ street: "INVENTADA" }, { street: "INVENTADA", lat: -34.601 })).ok, true);
  assert.deepEqual(await run({ street: "INVENTADA", lat: null, lng: null }), { ok: false, reason: "not_found" });
  assert.deepEqual(await run({ street: "INVENTADA", lat: -31.4, lng: -64.2 }), { ok: false, reason: "outside" });
  // Si la respuesta vino cortada, puede faltar otra calle igual.
  const cut = fake(() => full({ street: "INVENTADA" }));
  assert.deepEqual(await cut.client.locate(place("Inventada 1234, CABA")), { ok: false, reason: "ambiguous" });
  const cutOutside = fake(() => full({ street: "INVENTADA", lat: -31.4, lng: -64.2 }));
  assert.deepEqual(await cutOutside.client.locate(place("Inventada 1234, CABA")), { ok: false, reason: "ambiguous" });
});

test("de otra localidad del mismo partido no es la dirección que dijo", async () => {
  const munro = { street: "FICTICIO", number: 2100, locality: "Munro", partido: "Vicente López", province: "06" as const, lat: -34.55, lng: -58.53 };
  assert.deepEqual(await fake(() => rows(munro)).client.locate(place("Ficticio 2100, Florida")), { ok: false, reason: "not_found" });
  const mixed = await fake(() => rows(munro, { ...munro, locality: null, lat: -34.551 })).client.locate(place("Ficticio 2100, Florida"));
  assert.ok(mixed.ok && mixed.point.lat === -34.551, "la de la otra localidad no cuenta");
  assert.deepEqual(await fake(() => full(munro)).client.locate(place("Ficticio 2100, Florida")), { ok: false, reason: "ambiguous" });
  assert.equal((await fake(() => rows({ ...munro, locality: null })).client.locate(place("Ficticio 2100, Florida"))).ok, true);
});

// 18/12, lo que se vio en Probar. Las calles son inventadas; la forma de la respuesta es la del servicio: en la ciudad una avenida
// figura una vez por comuna, "total" cuenta esas calles candidatas (no las filas), y solo la comuna donde cae la altura trae coordenadas.
const CITY_AVENUE = { cantidad: 4, total: 80, direcciones: [
  { street: "AV SANTA INVENTADA", number: 2960, locality: "Palermo", partido: "Comuna 14", lat: null, lng: null },
  { street: "AV SANTA INVENTADA", number: 2960, locality: "Retiro", partido: "Comuna 1", lat: null, lng: null },
  { street: "AV SANTA INVENTADA", number: 2960, locality: "Recoleta", partido: "Comuna 2", lat: -34.591, lng: -58.407 },
  { street: "AV FEDERICO INVENTADO", number: 2960, locality: "Chacarita", partido: "Comuna 15", lat: null, lng: null }].map(address) };
test("18/12 · 'total' mayor que las filas no es una respuesta cortada: una avenida de la ciudad se ubica, se diga el barrio que se diga", async () => {
  const there = { ok: true, point: { lat: -34.591, lng: -58.407 }, precise: true, areas: ["Recoleta", "Comuna 2", "Ciudad Autónoma de Buenos Aires"] };
  for (const said of ["Palermo", "Recoleta", "CABA", "Capital", "capital federal", "Cap. Fed.", "Barrio Norte", "palermo"]) {
    const { sent, client } = fake(() => CITY_AVENUE);
    assert.deepEqual(await client.locate(place(`Av Santa inventada 2960, ${said}`)), there, said);
    assert.deepEqual(sent.map((s) => s.params), [{ direccion: "Av Santa inventada 2960", provincia: "02", max: "500" }], said);
  }
});
test("18/12 · en el límite entre dos comunas la misma altura viene dos veces, con el mismo punto: es un solo lugar, con los barrios de las dos", async () => {
  const edge = { cantidad: 4, total: 34, direcciones: [
    { street: "AV GRAL LAS INVENTADAS", number: 2890, locality: "Recoleta", partido: "Comuna 2", lat: null, lng: null },
    { street: "AV GRAL LAS INVENTADAS", number: 2890, locality: null, partido: "Comuna 2", lat: -34.583, lng: -58.402 },
    { street: "AV GRAL LAS INVENTADAS", number: 2890, locality: null, partido: "Comuna 14", lat: null, lng: null },
    { street: "AV GRAL LAS INVENTADAS", number: 2890, locality: "Palermo", partido: "Comuna 14", lat: -34.583, lng: -58.402 }].map(address) };
  assert.deepEqual(await fake(() => edge).client.locate(place("av las inventadas 2890, Recoleta")),
    { ok: true, point: { lat: -34.583, lng: -58.402 }, precise: true, areas: ["Comuna 2", "Ciudad Autónoma de Buenos Aires", "Palermo", "Comuna 14"] });
});
test("18/12 · un barrio porteño sin tilde, abreviado o con su nombre de todos los días filtra por la ciudad", async () => {
  for (const said of ["nunez", "Nuñez", "V. Urquiza", "villa urquiza", "Pque Chacabuco", "Pto Madero", "Villa Gral Mitre", "Once", "Congreso", "Microcentro", "Barrio Norte", "Las Cañitas", "Capital", "cap fed", "C.A.B.A."]) {
    const { sent, client } = fake(() => rows({ street: "INVENTADA", number: 1234 }));
    assert.equal((await client.locate(place(`Inventada 1234, ${said}`))).ok, true, said);
    assert.deepEqual(sent.map((s) => [s.params.provincia, s.params.departamento, s.params.localidad]), [["02", undefined, undefined]], said);
  }
});
test("18/12 · sin localidad, la calle que existe en la ciudad y en un partido: es ambiguo y van los dos lugares, cada uno con su zona", async () => {
  const { client } = fake((_, p) => (p.provincia === "02" ? rows({ street: "INVENTADA", number: 1234, locality: "Palermo", partido: "Comuna 14" })
    : p.departamento === "Vicente López" ? rows({ street: "INVENTADA", number: 1234, locality: "Munro", partido: "Vicente López", province: "06", lat: -34.53, lng: -58.52 }) : { cantidad: 1, total: 57, direcciones: [address({ street: "3075 INVENTADA", number: 1234, locality: "Bella Vista", partido: "San Miguel", province: "06", lat: null, lng: null })] }));
  assert.deepEqual(await client.locate(place("Inventada 1234"), ["CABA", "Munro", "San Miguel"]), { ok: false, reason: "ambiguous", options: [
    { point: { lat: -34.6, lng: -58.42 }, areas: ["Palermo", "Comuna 14", "Ciudad Autónoma de Buenos Aires"] }, { point: { lat: -34.53, lng: -58.52 }, areas: ["Munro", "Vicente López", "Buenos Aires"] }] });
  // Con la localidad, una sola.
  const munro = await client.locate(place("Inventada 1234, Munro"), ["CABA", "Munro", "San Miguel"]);
  assert.ok(munro.ok && munro.point.lat === -34.53);
});

test("revisión de Codex · dos filas a unas cuadras son un solo lugar, pero no se mezclan sus barrios; y Abasto no se da por porteño", async () => {
  const near = await fake(() => rows({ street: "INVENTADA", number: 1234, locality: "Recoleta", partido: "Comuna 2" }, { street: "INVENTADA", number: 1234, locality: "Palermo", partido: "Comuna 14", lat: -34.605 })).client.locate(place("Inventada 1234, CABA"));
  assert.deepEqual(near, { ok: true, point: { lat: -34.6, lng: -58.42 }, precise: true, areas: ["Recoleta", "Comuna 2", "Ciudad Autónoma de Buenos Aires"] });
  const { sent, client } = fake(() => rows());
  await client.locate(place("Inventada 1234, Abasto", ["Abasto"]));
  assert.deepEqual(sent.map((s) => [s.params.provincia, s.params.localidad]), [["06", "Abasto"]]);
});

test("una esquina: las dos calles tienen que ser las que dijo", async () => {
  const { sent, client } = fake(() => rows({ street: "AV SANTA INVENTADA", cross: "AV FICTICIA" }));
  assert.equal((await client.locate(place("Ficticia y Santa Inventada, CABA"))).ok, true);
  assert.equal(sent[0].params.direccion, "Ficticia y Santa Inventada");
  assert.deepEqual(await fake(() => rows({ street: "AV SANTA INVENTADA", cross: "OTRA" })).client.locate(place("Ficticia y Santa Inventada, CABA")), { ok: false, reason: "not_found" });
  // Dos calles con número: la segunda no es una altura.
  const numbered = (cross: string) => fake(() => rows({ street: "CALLE 12", cross, number: null })).client.locate(place("Calle 12 y 60, CABA"));
  assert.deepEqual([(await numbered("CALLE 60")).ok, (await numbered("CALLE 55")).ok], [true, false]);
});

test("un barrio o una localidad: el centro que da el servicio, con el nombre exacto; la ciudad entera es ambigua", async () => {
  const centre = (nombre: string, lat: number, partido = "Comuna 14", province: "02" | "06" = "02") => ({ nombre, centroide: { lat, lon: -58.42 }, departamento: { nombre: partido }, provincia: { id: province, nombre: PROVINCES[province] } });
  const { sent, client } = fake(() => ({ cantidad: 2, total: 2, localidades: [centre("Palermo", -34.58), centre("Palermo Inventado", -34.7)] }));
  assert.deepEqual(await client.locate(place("vivo en Palermo")), { ok: true, point: { lat: -34.58, lng: -58.42 }, precise: false, areas: ["Palermo", "Comuna 14", "Ciudad Autónoma de Buenos Aires"] });
  assert.deepEqual([sent[0].path, sent[0].params], ["/localidades", { nombre: "Palermo", provincia: "02", max: "500" }]);
  assert.deepEqual(await client.locate(place("estoy en CABA")), { ok: false, reason: "ambiguous" });
  assert.equal(sent.length, 1);
  // Un punto de referencia no es una localidad: no se lo busca.
  assert.deepEqual(await client.locate(place("cerca del Hospital Inventado")), { ok: false, reason: "not_found" });
  assert.equal(sent.length, 1);
});

test("el límite de consultas, una falla o una respuesta rara: error, sin excepción; y no calcula distancias en auto", async () => {
  const p = place("Inventada 1234, CABA");
  assert.deepEqual(await fake(() => ({}), 429).client.locate(p), { ok: false, reason: "error" });
  assert.deepEqual(await fake(() => "x").client.locate(p), { ok: false, reason: "error" });
  assert.deepEqual(await fake(() => { throw new Error("Inventada 1234"); }).client.locate(p), { ok: false, reason: "error" });
  // Con una de las búsquedas caída no se sabe si había otra calle igual: no se elige.
  const half = fake((_, q) => (q.provincia === "02" ? rows({ street: "INVENTADA" }) : null));
  assert.deepEqual(await half.client.locate(place("Inventada 1234"), ["CABA", "Munro"]), { ok: false, reason: "error" });
  const { sent, client } = fake(() => ({}));
  assert.equal(await client.drivingKm({ lat: -34.6, lng: -58.4 }, { lat: -34.61, lng: -58.42 }), null);
  assert.equal(sent.length, 0);
});

test("el proveedor se elige: Georef primero, sin clave y con su fuente; Google, solo con la clave", () => {
  assert.deepEqual(GEO_PROVIDERS, ["georef", "google"]);
  assert.notEqual(buildGeoClient("georef", {}), null);
  assert.equal(buildGeoClient("google", {}), null);
  assert.equal(buildGeoClient("google", { [GOOGLE_MAPS_KEY_ENV]: "   " }), null);
  assert.notEqual(buildGeoClient("google", { [GOOGLE_MAPS_KEY_ENV]: "clave-de-prueba" }), null);
  assert.match(GEO_CREDITS.georef ?? "", /Georef.*CC BY 4\.0/);
});

void Promise.all(pending).then(() => {
  console.log(`\ngeo/georef: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
