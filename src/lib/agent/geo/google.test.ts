/**
 * El cliente de Google Maps, contra respuestas armadas acá: no sale ninguna llamada real.
 * Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/geo/google.test.ts
 */
import assert from "node:assert/strict";
import { googleGeoClient } from "./google";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

interface Sent { url: string; method: string; headers: Record<string, string>; body: string | null; cache: string | null }
type Reply = unknown | (() => never);
function fake(replies: Record<string, Reply>) {
  const sent: Sent[] = [];
  const fetchFake = (async (input: unknown, init?: { method?: string; headers?: Record<string, string>; body?: string; cache?: string }) => {
    const url = String(input);
    sent.push({ url, method: init?.method ?? "GET", headers: { ...(init?.headers ?? {}) }, body: init?.body ?? null, cache: init?.cache ?? null });
    const host = new URL(url).host;
    const reply = replies[host];
    if (typeof reply === "function") (reply as () => never)();
    if (reply === undefined) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => reply };
  }) as unknown as typeof fetch;
  return { sent, client: googleGeoClient({ apiKey: "clave-de-prueba", fetch: fetchFake }) };
}
const component = (long_name: string, ...types: string[]) => ({ long_name, types });
const result = (lat: number, lng: number, types: string[], components: unknown[], extra: Record<string, unknown> = {}) =>
  ({ geometry: { location: { lat, lng }, location_type: "ROOFTOP" }, types, address_components: components, ...extra });
const CITY = [component("Buenos Aires", "locality", "political"), component("Comuna 5", "administrative_area_level_2", "political"), component("Ciudad Autónoma de Buenos Aires", "administrative_area_level_1", "political")];

test("una dirección: va solo el texto del lugar, restringido a Argentina, y vuelve el punto con su localidad y partido", async () => {
  const { sent, client } = fake({ "maps.googleapis.com": { status: "OK", results: [result(-34.6, -58.42, ["street_address"], CITY)] } });
  const r = await client.locate({ text: "Calle Inventada 1234", kind: "address" });
  assert.deepEqual(r, { ok: true, point: { lat: -34.6, lng: -58.42 }, precise: true, areas: ["Buenos Aires", "Comuna 5", "Ciudad Autónoma de Buenos Aires"] });
  assert.equal(sent.length, 1);
  const url = new URL(sent[0].url);
  assert.equal(url.origin + url.pathname, "https://maps.googleapis.com/maps/api/geocode/json");
  assert.deepEqual(Object.fromEntries(url.searchParams), { address: "Calle Inventada 1234", components: "country:AR", bounds: "-35.3,-59.4|-34,-57.7", language: "es", region: "ar", key: "clave-de-prueba" });
  assert.equal(sent[0].body, null);
  // Nada de esto queda en la memoria de pedidos del servidor.
  assert.equal(sent[0].cache, "no-store");
});

test("una dirección que Google no encuentra, que resuelve a medias o que cae fuera del área no se da por ubicada", async () => {
  const none = fake({ "maps.googleapis.com": { status: "ZERO_RESULTS", results: [] } });
  assert.deepEqual(await none.client.locate({ text: "Calle Inventada 1234", kind: "address" }), { ok: false, reason: "not_found" });
  // Para una dirección no se busca como punto de referencia.
  assert.equal(none.sent.length, 1);
  const partial = fake({ "maps.googleapis.com": { status: "OK", results: [result(-34.6, -58.42, ["locality", "political"], CITY, { partial_match: true })] } });
  assert.deepEqual(await partial.client.locate({ text: "Calle Inventada 1234", kind: "address" }), { ok: false, reason: "not_found" });
  const far = fake({ "maps.googleapis.com": { status: "OK", results: [result(-31.4, -64.2, ["street_address"], [])] } });
  assert.deepEqual(await far.client.locate({ text: "Calle Inventada 1234", kind: "address" }), { ok: false, reason: "outside" });
  const two = fake({ "maps.googleapis.com": { status: "OK", results: [result(-34.6, -58.42, ["street_address"], CITY), result(-34.5, -58.6, ["street_address"], [])] } });
  assert.deepEqual(await two.client.locate({ text: "Calle Inventada 1234", kind: "address" }), { ok: false, reason: "ambiguous" });
  // Google dice que el punto es aproximado: no es una dirección ubicada.
  const rough = fake({ "maps.googleapis.com": { status: "OK", results: [{ ...result(-34.6, -58.42, ["street_address"], CITY), geometry: { location: { lat: -34.6, lng: -58.42 }, location_type: "APPROXIMATE" } }] } });
  assert.deepEqual(await rough.client.locate({ text: "Calle Inventada 1234", kind: "address" }), { ok: false, reason: "not_found" });
  // Dos resultados del mismo lugar no son una duda.
  const same = fake({ "maps.googleapis.com": { status: "OK", results: [result(-34.6, -58.42, ["street_address"], CITY), result(-34.6001, -58.4201, ["premise"], CITY)] } });
  assert.equal((await same.client.locate({ text: "Calle Inventada 1234", kind: "address" })).ok, true);
});

test("un barrio se acepta como zona; un punto de referencia que Geocoding no ubica se busca en Places, con lo mínimo", async () => {
  const barrio = fake({ "maps.googleapis.com": { status: "OK", results: [result(-34.58, -58.43, ["neighborhood", "political"], CITY)] } });
  assert.deepEqual(await barrio.client.locate({ text: "Barrio Imaginario", kind: "area" }), { ok: true, point: { lat: -34.58, lng: -58.43 }, precise: false, areas: ["Buenos Aires", "Comuna 5", "Ciudad Autónoma de Buenos Aires"] });
  assert.equal(barrio.sent.length, 1);
  const place = fake({
    "maps.googleapis.com": { status: "ZERO_RESULTS", results: [] },
    "places.googleapis.com": { places: [{ id: "x", location: { latitude: -34.59, longitude: -58.4 }, addressComponents: [{ longText: "Villa Ficticia", types: ["locality"] }, { longText: "Partido Inventado", types: ["administrative_area_level_2"] }] }] },
  });
  assert.deepEqual(await place.client.locate({ text: "Hospital Inventado", kind: "area" }), { ok: true, point: { lat: -34.59, lng: -58.4 }, precise: false, areas: ["Villa Ficticia", "Partido Inventado"] });
  const call = place.sent[1];
  assert.equal(call.url, "https://places.googleapis.com/v1/places:searchText");
  assert.equal(call.method, "POST");
  assert.equal(call.headers["X-Goog-Api-Key"], "clave-de-prueba");
  assert.equal(call.headers["X-Goog-FieldMask"], "places.id,places.location,places.addressComponents");
  assert.deepEqual(JSON.parse(call.body as string), {
    textQuery: "Hospital Inventado", languageCode: "es", regionCode: "AR", pageSize: 3,
    locationRestriction: { rectangle: { low: { latitude: -35.3, longitude: -59.4 }, high: { latitude: -34, longitude: -57.7 } } },
  });
  const nothing = fake({ "maps.googleapis.com": { status: "ZERO_RESULTS", results: [] }, "places.googleapis.com": { places: [] } });
  assert.deepEqual(await nothing.client.locate({ text: "Hospital Inventado", kind: "area" }), { ok: false, reason: "not_found" });
});

test("la distancia en auto: sin tráfico, solo con los dos puntos; si falla, no hay distancia", async () => {
  const { sent, client } = fake({ "routes.googleapis.com": { routes: [{ distanceMeters: 3240 }] } });
  assert.equal(await client.drivingKm({ lat: -34.6, lng: -58.4 }, { lat: -34.61, lng: -58.42 }), 3.24);
  assert.equal(sent[0].url, "https://routes.googleapis.com/directions/v2:computeRoutes");
  assert.equal(sent[0].headers["X-Goog-FieldMask"], "routes.distanceMeters");
  assert.deepEqual(JSON.parse(sent[0].body as string), {
    origin: { location: { latLng: { latitude: -34.6, longitude: -58.4 } } }, destination: { location: { latLng: { latitude: -34.61, longitude: -58.42 } } },
    travelMode: "DRIVE", routingPreference: "TRAFFIC_UNAWARE",
  });
  // Una distancia imposible dentro del área no se toma.
  assert.equal(await fake({ "routes.googleapis.com": { routes: [{ distanceMeters: 100000000000 }] } }).client.drivingKm({ lat: 0, lng: 0 }, { lat: 1, lng: 1 }), null);
  assert.equal(await fake({ "routes.googleapis.com": { routes: [] } }).client.drivingKm({ lat: 0, lng: 0 }, { lat: 1, lng: 1 }), null);
  assert.equal(await fake({}).client.drivingKm({ lat: 0, lng: 0 }, { lat: 1, lng: 1 }), null);
});

test("un error del servicio, una respuesta rara o una excepción no rompen: no hay resultado, y el error no lleva el texto", async () => {
  assert.deepEqual(await fake({}).client.locate({ text: "Calle Inventada 1234", kind: "address" }), { ok: false, reason: "error" });
  assert.deepEqual(await fake({ "maps.googleapis.com": { status: "REQUEST_DENIED" } }).client.locate({ text: "Calle Inventada 1234", kind: "address" }), { ok: false, reason: "error" });
  assert.deepEqual(await fake({ "maps.googleapis.com": "no es json" }).client.locate({ text: "Calle Inventada 1234", kind: "address" }), { ok: false, reason: "error" });
  const boom = fake({ "maps.googleapis.com": () => { throw new Error("Calle Inventada 1234"); } });
  assert.deepEqual(await boom.client.locate({ text: "Calle Inventada 1234", kind: "address" }), { ok: false, reason: "error" });
  // Sin clave no se llama a nadie.
  let called = 0;
  const off = googleGeoClient({ apiKey: "", fetch: (async () => { called++; return { ok: true, status: 200, json: async () => ({}) }; }) as unknown as typeof fetch });
  assert.deepEqual(await off.locate({ text: "Calle Inventada 1234", kind: "address" }), { ok: false, reason: "error" });
  assert.equal(await off.drivingKm({ lat: 0, lng: 0 }, { lat: 1, lng: 1 }), null);
  assert.equal(called, 0);
});

void Promise.all(pending).then(() => {
  console.log(`\ngeo/google: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
