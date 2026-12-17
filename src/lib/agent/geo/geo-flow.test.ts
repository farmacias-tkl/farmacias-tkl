/**
 * La geolocalización entre vueltas, con la ficha de la vuelta anterior: lo que se calculó para una
 * dirección no queda pegado a otra. Simulador, sin red. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/geo/geo-flow.test.ts
 */
import assert from "node:assert/strict";
import { ASK_ADDRESS_TEXT, ASK_COVERAGE_TEXT, ASK_MODE_TEXT } from "../core/order-texts";
import { KNOWLEDGE } from "../sim/cases";
import { simulate, type SimMessage } from "../sim/runner";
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

void Promise.all(pending).then(() => {
  console.log(`\ngeo/geo-flow: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
