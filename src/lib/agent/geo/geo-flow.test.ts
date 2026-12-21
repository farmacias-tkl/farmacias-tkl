/**
 * La geolocalización entre vueltas, con la ficha de la vuelta anterior: lo que se calculó para una
 * dirección no queda pegado a otra. Simulador, sin red. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/geo/geo-flow.test.ts
 */
import assert from "node:assert/strict";
import { ASK_ADDRESS_TEXT, ASK_COVERAGE_TEXT, ASK_MODE_TEXT } from "../core/order-texts";
import { withOrderForm } from "../core/order-agent";
import { revalidate } from "../core/revalidate";
import { FARE_PLACES, KNOWLEDGE } from "../sim/cases";
import { buildSnapshot, simulate, type SimMessage } from "../sim/runner";
import type { GeoScript } from "./scripted";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void>) {
  pending.push(fn().then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

const BASE = { base: new Date("2026-12-15T15:00:00.000Z") };
const GEO: GeoScript = {
  places: {
    "Calle Inventada 1234": { ok: true, point: { lat: -34.61, lng: -58.41 }, precise: true, areas: ["Ciudad Autónoma de Buenos Aires"] },
    "Avenida Falsa 800": { ok: true, point: { lat: -34.56, lng: -58.51 }, precise: true, areas: ["Villa Ficticia"] },
  },
  km: { "-34.61,-58.41": 3.2, "-34.56,-58.51": 2.1 },
};
const c = (minute: number, text: string): SimMessage => ({ from: "cliente", minute, text });
const agente = (minute: number, text: string): SimMessage => ({ from: "agente", minute, text });
const script = { extract: async () => ({ value: { items: [{ product: "jarabe inventado", quantity: "1" }] } }), classify: { value: { topic: null, intent: "otro", clear: false } } };
const FIRST = [c(0, "Quiero un jarabe inventado"), agente(1, ASK_MODE_TEXT), c(2, "envío a domicilio"), agente(3, ASK_ADDRESS_TEXT), c(4, "Calle Inventada 1234")];
const ON = { branchId: null, geolocation: "google" as const };

test("otra dirección en la vuelta siguiente: se calcula de nuevo, y la nota es de la nueva", async () => {
  const first = await simulate({ messages: FIRST, state: ON, geo: GEO, script: script as never }, KNOWLEDGE.geo(), BASE);
  assert.equal(first.order.form.delivery?.zone, "Capital");
  const second = await simulate({ messages: [...FIRST, agente(5, ASK_COVERAGE_TEXT), c(6, "perdón, es Avenida Falsa 800")], state: ON, geo: GEO, script: script as never }, KNOWLEDGE.geo(), { ...BASE, priorForm: first.order.form });
  assert.deepEqual(second.geoCalls.flatMap((call) => (call.kind === "locate" ? [call.text] : [])), ["Avenida Falsa 800"]);
  assert.equal(second.order.form.delivery?.zone, "Villa Ficticia");
  assert.match(second.order.note ?? "", /zona Villa Ficticia/);
  assert.doesNotMatch(second.order.note ?? "", /Capital|6\.000|Calle%20Inventada/);
});

test("otra dirección con la geolocalización ya apagada: lo calculado para la anterior se va", async () => {
  const first = await simulate({ messages: FIRST, state: ON, geo: GEO, script: script as never }, KNOWLEDGE.geo(), BASE);
  const second = await simulate({ messages: [...FIRST, agente(5, ASK_COVERAGE_TEXT), c(6, "perdón, es Avenida Falsa 800")], state: { branchId: null }, geo: GEO, script: script as never }, KNOWLEDGE.geo(), { ...BASE, priorForm: first.order.form });
  assert.deepEqual(second.geoCalls, []);
  assert.equal(second.order.form.delivery, undefined);
  assert.doesNotMatch(second.order.note ?? "", /Envío:/);
});

test("un mensaje que no trae otra dirección no toca lo calculado, y no vuelve a salir al mapa", async () => {
  const first = await simulate({ messages: FIRST, state: ON, geo: GEO, script: script as never }, KNOWLEDGE.geo(), BASE);
  const second = await simulate({ messages: [...FIRST, agente(5, ASK_COVERAGE_TEXT), c(6, "particular")], state: ON, geo: GEO, script: script as never }, KNOWLEDGE.geo(), { ...BASE, priorForm: first.order.form });
  assert.deepEqual(second.geoCalls, []);
  assert.equal(second.order.form.delivery?.zone, "Capital");
  assert.match(second.order.note ?? "", /zona Capital, sale de TKL Inventada A\. Distancia en auto: 3,2 km/);
});

// ── Revisión de Codex: lo calculado con una planilla no se dice con otra ──────────────────────────
const FARE_ON = { branchId: null, geolocation: "georef" as const };
const located = (calls: readonly { kind: string; text?: string }[]) => calls.flatMap((call) => (call.kind === "locate" ? [call.text] : []));
const ASKS_FARE = [c(0, "¿Cuánto sale el envío a Calle Inventada 1234?")];
const ORDER_FARE = [...FIRST, agente(5, ASK_COVERAGE_TEXT), c(6, "¿Cuánto sale el envío?")];

test("el mismo mensaje con la planilla cambiada: el importe es el de ahora, no el que quedó en la ficha", async () => {
  const first = await simulate({ messages: ASKS_FARE, state: FARE_ON, geo: FARE_PLACES }, KNOWLEDGE.geo(), BASE);
  assert.equal(first.decision.text, "El envío a esa dirección sale $6.000.");
  const again = await simulate({ messages: ASKS_FARE, state: FARE_ON, geo: FARE_PLACES }, KNOWLEDGE.geo_otra_tarifa(), { ...BASE, priorForm: first.order.form });
  assert.equal(again.decision.text, "El envío a esa dirección sale $9.999.");
  assert.deepEqual(again.decision.shippingFare, { zone: "Capital", fare: 9999, table: { limitKm: 5, upTo: 9999, beyond: 12000 } });
  assert.equal(again.order.form.delivery?.fare, 9999);
  // Con el límite corrido, la misma distancia pasa a la otra banda.
  const moved = await simulate({ messages: ASKS_FARE, state: FARE_ON, geo: FARE_PLACES }, KNOWLEDGE.geo_otro_limite(), { ...BASE, priorForm: first.order.form });
  assert.equal(moved.decision.text, "El envío a esa dirección sale $8.000.");
  // Sin cambios en la planilla, lo calculado se usa como está y no se busca de nuevo.
  const same = await simulate({ messages: ASKS_FARE, state: FARE_ON, geo: FARE_PLACES }, KNOWLEDGE.geo(), { ...BASE, priorForm: first.order.form });
  assert.equal(same.decision.text, "El envío a esa dirección sale $6.000.");
  assert.deepEqual(same.geoCalls, []);
});

test("el mismo mensaje y la zona ya no está o sale de otra sucursal: se calcula de nuevo", async () => {
  const first = await simulate({ messages: ASKS_FARE, state: FARE_ON, geo: FARE_PLACES }, KNOWLEDGE.geo(), BASE);
  for (const sheet of ["geo_otra_sucursal", "geo_sin_la_zona"]) {
    const again = await simulate({ messages: ASKS_FARE, state: FARE_ON, geo: FARE_PLACES }, KNOWLEDGE[sheet](), { ...BASE, priorForm: first.order.form });
    assert.deepEqual(located(again.geoCalls), ["Calle Inventada 1234"], sheet);
    assert.equal(again.order.form.delivery?.zone, sheet === "geo_sin_la_zona" ? "Centro" : "Capital", sheet);
    assert.equal(again.order.form.delivery?.originBranchId, KNOWLEDGE[sheet]().source?.deliveryZones?.()[0].originBranchId, sheet);
    assert.notEqual(again.order.form.delivery?.km, sheet === "geo_otra_sucursal" ? first.order.form.delivery?.km : null, sheet);
  }
});

test("en un pedido, el importe que quedó en la ficha no se dice si la planilla cambió", async () => {
  const first = await simulate({ messages: FIRST, state: ON, geo: GEO, script: script as never }, KNOWLEDGE.geo(), BASE);
  assert.equal(first.order.form.delivery?.fare, 6000);
  const told = await simulate({ messages: ORDER_FARE, state: ON, geo: GEO, script: script as never }, KNOWLEDGE.geo(), { ...BASE, priorForm: first.order.form });
  assert.equal(told.decision.text, "El envío a esa dirección sale $6.000.");
  // Subió la tarifa: se dice la de ahora, con la distancia que ya se había calculado. Y la ficha queda con el importe de ahora.
  const raised = await simulate({ messages: ORDER_FARE, state: ON, geo: GEO, script: script as never }, KNOWLEDGE.geo_otra_tarifa(), { ...BASE, priorForm: first.order.form });
  assert.equal(raised.decision.text, "El envío a esa dirección sale $9.999.");
  assert.deepEqual(raised.decision.shippingFare, { zone: "Capital", fare: 9999, table: { limitKm: 5, upTo: 9999, beyond: 12000 } });
  assert.deepEqual(raised.geoCalls, []);
  assert.equal(raised.order.form.delivery?.fare, 9999);
  assert.doesNotMatch(raised.order.note ?? "", /6\.000/);
  // La zona ya no sale de esa sucursal, o no está: la distancia guardada no sirve. No se dice un importe: lo confirma una persona.
  for (const sheet of ["geo_otra_sucursal", "geo_sin_la_zona"]) {
    const gone = await simulate({ messages: ORDER_FARE, state: ON, geo: GEO, script: script as never }, KNOWLEDGE[sheet](), { ...BASE, priorForm: first.order.form });
    assert.doesNotMatch(gone.decision.text ?? "", /\$/, sheet);
    assert.equal(gone.decision.needsHuman, true, sheet);
    assert.notEqual(gone.decision.reason, "SHIPPING_FARE", sheet);
  }
});

test("antes de enviar: un importe decidido con una planilla no pasa con otra", async () => {
  const first = await simulate({ messages: FIRST, state: ON, geo: GEO, script: script as never }, KNOWLEDGE.geo(), BASE);
  const told = await simulate({ messages: ORDER_FARE, state: ON, geo: GEO, script: script as never }, KNOWLEDGE.geo(), { ...BASE, priorForm: first.order.form });
  const snapshot = withOrderForm(buildSnapshot(ORDER_FARE, ON, BASE.base), told.order.form);
  const check = (sheet: string) => { const k = KNOWLEDGE[sheet](); return revalidate(told.decision, snapshot, { knowledge: k.source, branchNames: { ...k.branchNames } }, told.order.form); };
  assert.equal(check("geo").action, "keep");
  for (const sheet of ["geo_otra_tarifa", "geo_otro_limite", "geo_otra_sucursal", "geo_sin_la_zona"]) assert.equal(check(sheet).action, "recalculate", sheet);
  // Un importe que no es ninguno de los dos de la fila no pasa, aunque la fila sea la de ahora (así salía el importe viejo con la tabla nueva).
  const mixed = { ...told.decision, text: "El envío a esa dirección sale $5.000.", shippingFare: { zone: "Capital", fare: 5000, table: { limitKm: 5, upTo: 6000, beyond: 8000 } } };
  assert.equal(revalidate(mixed, snapshot, { knowledge: KNOWLEDGE.geo().source, branchNames: { ...KNOWLEDGE.geo().branchNames } }, told.order.form).action, "recalculate");
});

void Promise.all(pending).then(() => {
  console.log(`\ngeo/geo-flow: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
