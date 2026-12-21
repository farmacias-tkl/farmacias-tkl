/**
 * Los tres interruptores de la geolocalización (19/12): cercanía de sucursales, zona de envío y
 * cálculo del costo. Con uno apagado, ese uso se comporta como con la geolocalización apagada y
 * los otros siguen. Simulador, sin red. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/geo/geo-uses.test.ts
 */
import assert from "node:assert/strict";
import { ASK_ADDRESS_TEXT, ASK_COVERAGE_TEXT, ASK_MODE_TEXT } from "../core/order-texts";
import { withOrderForm } from "../core/order-agent";
import { revalidate } from "../core/revalidate";
import { KNOWLEDGE } from "../sim/cases";
import { reads } from "../sim/conversation-cases";
import { buildSnapshot, simulate, type SimMessage, type SimState } from "../sim/runner";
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
  places: { "Calle Inventada 1234": { ok: true, point: { lat: -34.605, lng: -58.405 }, precise: true, areas: ["Buenos Aires", "Comuna 2", "Ciudad Autónoma de Buenos Aires"] } },
  km: { "-34.605,-58.405": 1.2 },
};
const c = (minute: number, text: string): SimMessage => ({ from: "cliente", minute, text });
const agente = (minute: number, text: string): SimMessage => ({ from: "agente", minute, text });
const ALL = { nearness: true, zone: true, fare: true };
const state = (geoUses?: typeof ALL, on = true): SimState => ({ branchId: null, ...(on ? { geolocation: "georef" as const } : {}), ...(geoUses === undefined ? {} : { geoUses }) });
const located = (r: { geoCalls: ReadonlyArray<{ kind: string }> }) => r.geoCalls.filter((call) => call.kind === "locate").length;

const NEAR = [c(0, "que sucursal me queda cerca?"), agente(1, "Pasame una calle y altura, o una esquina, y te digo qué sucursal te queda más cerca."), c(2, "Calle Inventada 1234")];
const FARE = [c(0, "¿Cuánto sale el envío a Calle Inventada 1234?")];
const order = { extract: async () => ({ value: { items: [{ product: "jarabe inventado", quantity: "1" }] } }), classify: { value: { topic: null, intent: "otro", clear: false } } };
const ORDER = [c(0, "Quiero un jarabe inventado"), agente(1, ASK_MODE_TEXT), c(2, "envío a domicilio"), agente(3, ASK_ADDRESS_TEXT), c(4, "Calle Inventada 1234")];
const run = (messages: SimMessage[], s: SimState, script?: unknown) => simulate({ messages, state: s, geo: GEO, ...(script === undefined ? {} : { script: script as never }) }, KNOWLEDGE.envio_costo(), BASE);
const same = (a: { decision: { action: string; reason: string; text: string | null } }, b: typeof a) => assert.deepEqual([a.decision.action, a.decision.reason, a.decision.text], [b.decision.action, b.decision.reason, b.decision.text]);

test("sin el campo, o con los tres prendidos, todo sigue como con la geolocalización prendida", async () => {
  for (const messages of [NEAR, FARE]) {
    const before = await run(messages, state()), now = await run(messages, state(ALL));
    same(now, before);
    assert.ok(located(now) > 0);
  }
  assert.match((await run(FARE, state(ALL))).decision.text ?? "", /\$6\.000/);
});

test("sin la geolocalización, los interruptores no prenden nada", async () => {
  for (const messages of [NEAR, FARE]) assert.equal(located(await run(messages, state(ALL, false))), 0);
});

test("cercanía apagada: la sucursal más cercana se contesta como sin mapas, y el costo del envío se sigue calculando", async () => {
  const uses = { ...ALL, nearness: false };
  const near = await run(NEAR, state(uses));
  assert.equal(located(near), 0);
  same(near, await run(NEAR, state(undefined, false)));
  const first = await run([NEAR[0]], state(uses));
  same(first, await run([NEAR[0]], state(undefined, false)));
  assert.doesNotMatch(first.decision.text ?? "", /calle y altura/);
  assert.match((await run(FARE, state(uses))).decision.text ?? "", /\$6\.000/);
});

test("costo apagado: la consulta por el costo queda como sin mapas (lo confirma una persona), y la cercanía sigue", async () => {
  const uses = { ...ALL, fare: false };
  const fare = await run(FARE, state(uses));
  assert.equal(located(fare), 0);
  same(fare, await run(FARE, state(undefined, false)));
  assert.doesNotMatch(fare.decision.text ?? "", /\$/);
  const general = await run([c(0, "¿Cuánto sale el envío?")], state(uses));
  same(general, await run([c(0, "¿Cuánto sale el envío?")], state(undefined, false)));
  assert.ok(located(await run(NEAR, state(uses))) > 0);
});

test("zona apagada: en un pedido con envío la dirección no se ubica ni queda la zona en la ficha; con la zona sola prendida, sí", async () => {
  const off = await run(ORDER, state({ ...ALL, zone: false }), order);
  assert.equal(located(off), 0);
  assert.equal(off.order.form.delivery, undefined);
  const only = await run(ORDER, state({ nearness: false, zone: true, fare: false }), order);
  assert.equal(only.order.form.delivery?.zone, "CABA");
});

test("revisión de Codex: en un pedido, el costo y la zona no dependen uno del otro", async () => {
  const ORDER_FARE = [...ORDER, agente(5, ASK_COVERAGE_TEXT), c(6, "¿Cuánto sale el envío?")];
  const texts = (r: { geoCalls: ReadonlyArray<{ kind: string; text?: string }> }) => r.geoCalls.flatMap((call) => (call.kind === "locate" ? [call.text] : []));
  const routes = (r: { geoCalls: ReadonlyArray<{ kind: string }> }) => r.geoCalls.filter((call) => call.kind === "route").length;
  const next = (s: SimState, prior: Awaited<ReturnType<typeof run>>) => simulate({ messages: ORDER_FARE, state: s, geo: GEO, script: order as never }, KNOWLEDGE.envio_costo(), { ...BASE, priorForm: prior.order.form });
  // Solo el costo: la toma del pedido no ubica nada. Si pregunta el costo, se calcula con la dirección que escribió para el pedido.
  const fareOnly = state({ nearness: false, zone: false, fare: true });
  const taken = await run(ORDER, fareOnly, order);
  assert.equal(located(taken), 0);
  assert.equal(taken.order.form.delivery, undefined);
  const told = await next(fareOnly, taken);
  assert.equal(told.decision.text, "El envío a esa dirección sale $6.000.");
  assert.deepEqual(texts(told), ["Calle Inventada 1234"]);
  assert.equal(told.order.form.delivery?.fare, 6000);
  // Solo la zona: se ubica la dirección y queda la zona. No se pide la distancia ni queda una tarifa, y el costo lo confirma una persona.
  const zoneOnly = state({ nearness: false, zone: true, fare: false });
  const placed = await run(ORDER, zoneOnly, order);
  assert.deepEqual(texts(placed), ["Calle Inventada 1234"]);
  assert.equal(routes(placed), 0);
  assert.deepEqual([placed.order.form.delivery?.zone, placed.order.form.delivery?.km, placed.order.form.delivery?.fare], ["CABA", null, null]);
  assert.match(placed.order.note ?? "", /Envío: zona CABA/);
  assert.doesNotMatch(placed.order.note ?? "", /\$|Tarifa|No se pudo calcular/);
  const person = await next(zoneOnly, placed);
  assert.deepEqual(person.geoCalls, []);
  assert.doesNotMatch(person.decision.text ?? "", /\$/);
  assert.equal(person.decision.needsHuman, true);
  // Si después se prende el costo, la pregunta se calcula con la dirección: lo que quedó de la zona sola no trae distancia.
  const later = await next(state({ nearness: false, zone: true, fare: true }), placed);
  assert.equal(later.decision.text, "El envío a esa dirección sale $6.000.");
  // Con los dos prendidos, como siempre: una sola búsqueda al tomar el pedido, y la pregunta no vuelve a salir al mapa.
  const both = await run(ORDER, state(ALL), order);
  assert.equal(both.order.form.delivery?.fare, 6000);
  assert.deepEqual((await next(state(ALL), both)).geoCalls, []);
});

test("antes de enviar: si la cercanía se apagó después de pedirle la calle, se decide de nuevo", async () => {
  const asked = await run([NEAR[0]], state(ALL));
  assert.match(asked.decision.text ?? "", /calle y altura/);
  const check = (s: SimState) => revalidate(asked.decision, withOrderForm(buildSnapshot([NEAR[0]], s, BASE.base), asked.order.form), { knowledge: KNOWLEDGE.envio_costo().source, branchNames: KNOWLEDGE.envio_costo().branchNames }, asked.order.form);
  assert.equal(check(state(ALL)).action, "keep");
  assert.equal(check(state({ ...ALL, nearness: false })).action, "recalculate");
});

test("antes de enviar (Redactado, revisión de Codex): el cierre del costo del envío vale mientras el cálculo siga como estaba al decidir", async () => {
  const MIXED = [c(0, "¿Cuánto cuesta el envío y aceptan tarjeta?")];
  const script = reads(["costo_envio", "medios_de_pago"]);
  const red = (uses: typeof ALL): SimState => ({ ...state(uses), replyStyle: "redactado" });
  const source = KNOWLEDGE.envio_costo();
  const check = (d: Awaited<ReturnType<typeof run>>, s: SimState) => revalidate(d.decision, withOrderForm(buildSnapshot(MIXED, s, BASE.base), d.order.form), { knowledge: source.source, branchNames: source.branchNames }, d.order.form).action;
  // Decidido con el cálculo apagado: el costo lo confirma una persona. Si después se habilita, una decisión nueva pediría la calle.
  const off = await run(MIXED, red({ ...ALL, fare: false }), script);
  assert.match(off.decision.text ?? "", /te confirma también el costo del envío/);
  assert.equal(check(off, red({ ...ALL, fare: false })), "keep");
  assert.equal(check(off, red(ALL)), "recalculate");
  // Y al revés: decidido con el cálculo prendido, pide la calle. Si después se apaga, no hay quién calcule.
  const on = await run(MIXED, red(ALL), script);
  assert.match(on.decision.text ?? "", /te digo el costo/);
  assert.equal(check(on, red(ALL)), "keep");
  assert.equal(check(on, red({ ...ALL, fare: false })), "recalculate");
});

test("antes de enviar: si el cálculo del costo se apagó después de decir el importe, se decide de nuevo", async () => {
  const told = await run(FARE, state(ALL));
  const check = (s: SimState) => revalidate(told.decision, withOrderForm(buildSnapshot(FARE, s, BASE.base), told.order.form), { knowledge: KNOWLEDGE.envio_costo().source, branchNames: KNOWLEDGE.envio_costo().branchNames }, told.order.form);
  assert.equal(check(state(ALL)).action, "keep");
  assert.equal(check(state({ ...ALL, fare: false })).action, "recalculate");
});

void Promise.all(pending).then(() => {
  console.log(`\ngeo/geo-uses: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
