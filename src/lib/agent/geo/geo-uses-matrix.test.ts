/**
 * Los tres interruptores del servicio de mapas, combinación por combinación (Dirección, 20/12):
 * cercanía de sucursales, zona de un pedido con envío y cálculo del costo. Con un uso apagado no
 * sale ninguna consulta al mapa por esa función, por ningún recorrido, y lo que se resuelve con la
 * planilla se contesta igual. El servicio de mapas es guionado y cuenta cada consulta (ubicar un
 * lugar y calcular una distancia). Simulador, sin red. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/geo/geo-uses-matrix.test.ts
 */
import assert from "node:assert/strict";
import type { GeoClient } from "../core/geo";
import { withOrderForm } from "../core/order-agent";
import { revalidate } from "../core/revalidate";
import { CASES, DEFAULT_BASE, KNOWLEDGE } from "../sim/cases";
import { CONVERSATIONS } from "../sim/conversation-cases";
import { runConversation } from "../sim/conversations";
import { buildSnapshot, compare, runSnapshot, simulate, type SimCase, type SimResult } from "../sim/runner";
import { rulesModel } from "../model/rules";
import { scriptedModel } from "../model/scripted";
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

const USES = ["nearness", "zone", "fare"] as const;
type Use = (typeof USES)[number];
type Uses = Record<Use, boolean>;
/** Las ocho combinaciones. */
const COMBOS: Uses[] = [0, 1, 2, 3, 4, 5, 6, 7].map((n) => ({ nearness: (n & 1) !== 0, zone: (n & 2) !== 0, fare: (n & 4) !== 0 }));
const label = (uses: Uses) => USES.filter((u) => uses[u]).join("+") || "ninguno";
const only = (use: Use): Uses => ({ nearness: use === "nearness", zone: use === "zone", fare: use === "fare" });
const TECHNICAL = new Set(["MODEL_ERROR", "MODEL_INVALID_OUTPUT", "MODEL_REFUSAL", "KNOWLEDGE_NOT_LOADED", "FINAL_CHECK", "FILTER_ERROR"]);

/** El mismo guion, contando todo lo que se le pide: "L:" ubicar un lugar, "R:" calcular una distancia. Cuenta también entre las vueltas de una misma conversación. */
function counting(script: GeoScript): { script: GeoScript; seen: string[] } {
  const seen: string[] = [];
  const wrap = <T extends object>(o: T, tag: string): T => new Proxy(o, { get(target, key) { if (typeof key === "string") seen.push(`${tag}:${key}`); return Reflect.get(target, key); } });
  return { seen, script: { places: wrap(script.places ?? {}, "L"), km: wrap(script.km ?? {}, "R") } };
}
/** Georef caído: nada se ubica (error del servicio) y ninguna distancia se calcula. */
const DOWN: GeoScript = { places: new Proxy({}, { get: (_t, key) => (typeof key === "string" ? { ok: false, reason: "error" } : undefined) }), km: {} };

const knowledgeOf = (k: { knowledge?: string }) => KNOWLEDGE[k.knowledge ?? "muestra"]();
type How = { uses?: Uses; off?: boolean; geo?: GeoScript };
/** Un caso del conjunto, con otros interruptores: `off` es sin la geolocalización. */
async function runCase(k: SimCase, how: How = {}): Promise<{ result: SimResult; seen: string[]; shape: unknown[] }> {
  const maps = counting(how.geo ?? k.geo ?? {});
  const { geolocation: _on, ...rest } = k.state ?? {};
  const state = { ...(how.off ? rest : k.state), ...(how.uses === undefined ? {} : { geoUses: how.uses }) };
  const result = await simulate({ ...k, state, geo: maps.script }, knowledgeOf(k), { base: new Date(k.base ?? DEFAULT_BASE) });
  // Antes de enviar, con la misma foto: no cambia nada, y la revisión no tiene cómo salir al mapa.
  if (result.decision.action !== "silent") {
    const before = maps.seen.length;
    const { source, branchNames } = knowledgeOf(k);
    const check = revalidate(result.decision, withOrderForm(buildSnapshot(k.messages, state, new Date(k.base ?? DEFAULT_BASE)), result.order.form), { knowledge: source, branchNames }, result.order.form);
    assert.equal(check.action, "keep", `${k.name} [${how.off ? "sin geolocalización" : how.uses ? label(how.uses) : "sin el campo"}]: la revisión antes de enviar dio ${check.action} ${check.reason}`);
    assert.equal(maps.seen.length, before, `${k.name}: la revisión antes de enviar consultó el mapa`);
  }
  const d = result.decision;
  return { result, seen: maps.seen, shape: [d.action, d.reason, d.text, d.needsHuman, d.template ?? null, result.order.form.delivery ?? null, result.order.note] };
}
async function runTalk(name: string, how: How = {}): Promise<{ seen: string[]; shape: unknown[]; reasons: string[] }> {
  const conversation = CONVERSATIONS.find((c) => c.name === name);
  assert.ok(conversation, `no está la conversación ${name}`);
  const maps = counting(how.geo ?? conversation.geo ?? {});
  const { geolocation: _on, ...rest } = conversation.state ?? {};
  const state = { ...(how.off ? rest : conversation.state), ...(how.uses === undefined ? {} : { geoUses: how.uses }) };
  const { turns } = await runConversation({ ...conversation, state, geo: maps.script }, knowledgeOf(conversation), "actual");
  for (const turn of turns) assert.ok(turn.check === null || turn.check.startsWith("keep:"), `${name} turno ${turn.n}: la revisión antes de enviar dio ${turn.check}`);
  return { seen: maps.seen, shape: turns.map((t) => [t.decision.action, t.decision.reason, t.reply, t.decision.needsHuman]), reasons: turns.map((t) => t.decision.reason) };
}

// ── 1. Cada función, con las ocho combinaciones ───────────────────────────────────────────────────
const SCENARIOS: ReadonlyArray<{ what: string; use: Use } & ({ case: string } | { talk: string })> = [
  { what: "cercanía: la sucursal más cercana a una dirección", use: "nearness", case: "cerca-de-una-direccion-la-mas-cercana-primero-actual" },
  { what: "cercanía: contesta la calle que se le pidió", use: "nearness", case: "cerca-contesta-la-calle-actual" },
  { what: "cercanía en el modo redactado", use: "nearness", case: "cerca-contesta-la-calle-redactado" },
  { what: "cercanía por servicio: la más cercana que lo tiene", use: "nearness", case: "geo-servicios-con-una-direccion-y-datos-personales" },
  { what: "cercanía por servicio: un lugar de referencia", use: "nearness", case: "geo-servicios-la-mas-cercana-que-tiene-el-servicio" },
  { what: "la sucursal sugerida para retirar un pedido", use: "nearness", case: "geo-retiro-sugiere-la-mas-cercana" },
  { what: "la zona de un pedido con envío", use: "zone", case: "geo-envio-zona-con-tarifa-solo-sale-la-direccion" },
  { what: "la zona de un pedido con envío, zona sin tarifa", use: "zone", case: "geo-envio-zona-sin-tarifa" },
  { what: "el costo con la dirección en la consulta", use: "fare", case: "costo-envio-con-la-direccion-en-la-consulta-1-actual" },
  { what: "el costo en el modo redactado", use: "fare", case: "costo-envio-con-la-direccion-en-la-consulta-1-redactado" },
  { what: "el costo: el barrio y después la calle", use: "fare", case: "costo-envio-despues-del-barrio-pasa-la-calle-actual" },
  { what: "el costo: el barrio y la esquina en mensajes separados", use: "fare", talk: "sin-plan-barrio-y-despues-esquina" },
  { what: "el costo: la esquina y después el barrio", use: "fare", talk: "sin-plan-esquina-y-despues-barrio" },
  { what: "la memoria del destino: el barrio en la pregunta y después la calle", use: "fare", talk: "barrio-en-la-pregunta-y-despues-la-calle" },
  { what: "la memoria del destino: está en un barrio pero el envío va a otro lado", use: "fare", talk: "barrio-en-la-pregunta-pero-el-envio-es-para-otro-lado" },
  { what: "el plan con envío sin cargo y una calle sin barrio", use: "fare", talk: "plan-con-la-calle-sin-barrio-se-ubica" },
  { what: "«cuando cobran?», era el costo, y la dirección", use: "fare", talk: "cuando-cobran-contesta-el-costo-1" },
];

for (const scenario of SCENARIOS) {
  test(`${scenario.use} · ${scenario.what}: las ocho combinaciones`, async () => {
    const run = (how: How) => ("case" in scenario ? runCase(CASES.find((k) => k.name === scenario.case) ?? assert.fail(`no está el caso ${scenario.case}`), how) : runTalk(scenario.talk, how));
    const on = await run({}), off = await run({ off: true });
    assert.ok(on.seen.length > 0, "con todo prendido, esta función tiene que consultar el mapa");
    assert.deepEqual(off.seen, []);
    for (const uses of COMBOS) {
      const got = await run({ uses });
      if (uses[scenario.use]) {
        // (b) Prendido, anda igual que con la geolocalización entera, estén como estén los otros dos.
        // La zona de un pedido es ubicar la dirección; la distancia es del cálculo del costo, y sale solo con ese uso prendido (revisión de Codex).
        assert.deepEqual(got.seen, scenario.use === "zone" && !uses.fare ? on.seen.filter((q) => q.startsWith("L:")) : on.seen, `[${label(uses)}] las consultas al mapa`);
        if (scenario.use === "zone" && !uses.fare && "result" in got && "result" in on) {
          // Al cliente se le contesta lo mismo; en la ficha queda la zona y la sucursal de salida, sin distancia ni tarifa, y la nota no las nombra.
          assert.deepEqual(got.shape.slice(0, 5), on.shape.slice(0, 5), `[${label(uses)}] la respuesta`);
          const kept = got.result.order.form.delivery, full = on.result.order.form.delivery;
          assert.deepEqual([kept?.zone, kept?.originBranchId, kept?.km, kept?.fare, kept?.zoneOnly], [full?.zone, full?.originBranchId, null, null, true], `[${label(uses)}] lo que queda en la ficha`);
          assert.match(got.result.order.note ?? "", /Envío: zona /, `[${label(uses)}] la nota`);
          assert.doesNotMatch(got.result.order.note ?? "", /Distancia|Tarifa|\$|No se pudo calcular/, `[${label(uses)}] la nota`);
        } else assert.deepEqual(got.shape, on.shape, `[${label(uses)}] la respuesta`);
      } else {
        // (a) Apagado, ninguna consulta por ningún recorrido, estén como estén los otros dos; y (d) queda como sin geolocalización.
        assert.deepEqual(got.seen, [], `[${label(uses)}] no tenía que salir nada al mapa`);
        assert.deepEqual(got.shape, off.shape, `[${label(uses)}] tenía que quedar como sin la geolocalización`);
        const reasons = "reasons" in got ? got.reasons : [got.result.decision.reason];
        assert.deepEqual(reasons.filter((r) => TECHNICAL.has(r)), [], `[${label(uses)}] un fallo técnico`);
      }
    }
  });
}

// ── 2. Todos los casos del conjunto que tienen la geolocalización prendida ────────────────────────
const GEO_CASES = CASES.filter((k) => k.geo !== undefined && k.state?.geolocation !== undefined);
/** Por cuál de los tres usos consulta el mapa ese caso: el único que, prendido solo, hace salir una consulta. */
const ownerOf = async (k: SimCase): Promise<Use[]> => (await Promise.all(USES.map(async (u) => ((await runCase(k, { uses: only(u) })).seen.length > 0 ? [u] : [])))).flat();

test("cada caso del conjunto con geolocalización: lo que sale al mapa en cada combinación es exactamente lo de los usos prendidos", async () => {
  assert.ok(GEO_CASES.length >= 300, `casos con geolocalización: ${GEO_CASES.length}`);
  const count: Record<string, number> = {};
  for (const k of GEO_CASES) {
    const all = await runCase(k);
    const off = await runCase(k, { off: true });
    const owners = await ownerOf(k);
    // Una función, un interruptor: ningún caso consulta el mapa por dos usos distintos, ni por uno que no sea el suyo. La excepción es un pedido
    // con envío en el que además pregunta el costo (revisión de Codex): la zona ubica la dirección, y el costo, si la zona está apagada, también.
    const inOrder = owners.includes("zone");
    assert.ok(owners.length <= 1 || (owners.join("+") === "zone+fare" && all.result.order.form.items.length > 0), `${k.name}: consulta el mapa por más de un uso (${owners.join(", ")})`);
    const owner = owners[0] ?? null;
    count[owner ?? "ninguno"] = (count[owner ?? "ninguno"] ?? 0) + 1;
    if (k.group === "cercanía") assert.ok(owner === null || owner === "nearness", `${k.name}: un caso de cercanía consulta por ${owner}`);
    if (k.group === "costo de envío") assert.ok(owner === null || owner === "fare" || (owner === "zone" && all.result.order.form.items.length > 0), `${k.name}: un caso del costo de envío consulta por ${owner}`);
    for (const uses of COMBOS) {
      const got = await runCase(k, { uses });
      // En un pedido con envío: con la zona, se ubica la dirección; la distancia sale solo con el costo prendido. Sin la zona, sale algo solo si
      // el costo está prendido y el cliente lo pregunta, y es lo mismo que con el costo solo. La cercanía no cambia nada.
      const expected = !inOrder ? (owner !== null && uses[owner] ? all.seen : [])
        : uses.zone ? (uses.fare ? all.seen : all.seen.filter((q) => q.startsWith("L:")))
        : uses.fare && owners.includes("fare") ? (await runCase(k, { uses: only("fare") })).seen : [];
      assert.deepEqual(got.seen, expected, `${k.name} [${label(uses)}]`);
      if (!uses.fare) assert.deepEqual(got.seen.filter((q) => q.startsWith("R:")), [], `${k.name} [${label(uses)}] pidió una distancia con el cálculo del costo apagado`);
      if (!uses.fare) assert.equal(got.result.order.form.delivery?.fare ?? null, null, `${k.name} [${label(uses)}] quedó una tarifa en la ficha con el cálculo del costo apagado`);
      assert.ok(!TECHNICAL.has(got.result.decision.reason) || TECHNICAL.has(all.result.decision.reason), `${k.name} [${label(uses)}] fallo técnico`);
      // De qué usos depende la respuesta: del que consulta el mapa y del de su grupo (ofrecer "pasame la calle" es de la cercanía; pedir la
      // dirección para decir el costo, o decir el importe de un pedido ya ubicado, es del costo).
      // En un pedido con envío la nota del operador lleva la distancia y la tarifa: depende también del costo.
      const needs = [...new Set([...owners, ...(inOrder ? ["fare" as const] : []), ...(k.group === "cercanía" ? ["nearness" as const] : k.group === "costo de envío" ? ["fare" as const] : [])])];
      const shape = JSON.stringify(got.shape);
      if (USES.every((u) => uses[u])) assert.deepEqual(got.shape, all.shape, `${k.name} [${label(uses)}] con los tres prendidos tenía que dar lo mismo que sin el campo`);
      else if (USES.every((u) => !uses[u])) assert.deepEqual(got.shape, off.shape, `${k.name} [${label(uses)}] con los tres apagados tenía que dar lo mismo que sin la geolocalización`);
      else if (needs.length > 0 && needs.every((u) => uses[u])) assert.deepEqual(got.shape, all.shape, `${k.name} [${label(uses)}] cambió la respuesta`);
      else if (needs.length > 0 && needs.every((u) => !uses[u])) assert.deepEqual(got.shape, off.shape, `${k.name} [${label(uses)}] tenía que quedar como sin la geolocalización`);
      // Sin consulta al mapa y de otro grupo: es una de las dos, la de con mapas o la de sin mapas. No hay una tercera.
      else if (needs.length === 0) assert.ok([JSON.stringify(all.shape), JSON.stringify(off.shape)].includes(shape), `${k.name} [${label(uses)}] una respuesta que no es ni la de con mapas ni la de sin mapas`);
      // Un pedido con envío ubicado por la zona y el costo apagado (o al revés): el importe no se le dice al cliente.
      if (!uses.fare) assert.ok(got.result.decision.reason !== "SHIPPING_FARE" && got.result.decision.shippingFare === undefined, `${k.name} [${label(uses)}] dijo el costo con el cálculo apagado`);
      if (!uses.zone && inOrder && !(uses.fare && owners.includes("fare"))) assert.equal(got.result.order.form.delivery, undefined, `${k.name} [${label(uses)}] quedó la zona en la ficha con la zona apagada`);
    }
  }
  console.log(`    ${GEO_CASES.length} casos × 8 combinaciones. Por uso: ${JSON.stringify(count)}`);
  for (const u of USES) assert.ok((count[u] ?? 0) >= 20, `pocos casos de ${u}`);
});

test("con los tres apagados no sale nada al mapa en ningún caso ni conversación, aunque la geolocalización esté configurada", async () => {
  const none: Uses = { nearness: false, zone: false, fare: false };
  let seen = 0;
  for (const k of GEO_CASES) seen += (await runCase(k, { uses: none })).seen.length;
  for (const c of CONVERSATIONS.filter((c) => c.geo !== undefined && c.state?.geolocation !== undefined)) seen += (await runTalk(c.name, { uses: none })).seen.length;
  assert.equal(seen, 0);
});

test("antes de enviar: lo decidido con el mapa no se manda si el uso se apagó después (cercanía y costo)", async () => {
  // También la sucursal que eligió el mapa y la pregunta por el barrio de una calle que no se ubicó (revisión de Codex): sin el mapa, la respuesta sería otra.
  for (const [name, use] of [["cerca-sin-decir-de-donde-pide-la-calle-actual", "nearness"], ["cerca-de-una-direccion-la-mas-cercana-primero-actual", "nearness"], ["cerca-contesta-la-calle-actual", "nearness"],
    ["cerca-una-direccion-que-no-se-ubica-pregunta-el-barrio-actual", "nearness"], ["costo-envio-con-la-direccion-en-la-consulta-1-actual", "fare"]] as const) {
    const k = CASES.find((x) => x.name === name) ?? assert.fail(name);
    const { result } = await runCase(k);
    const { source, branchNames } = knowledgeOf(k);
    for (const uses of COMBOS) {
      const now = withOrderForm(buildSnapshot(k.messages, { ...k.state, geoUses: uses }, new Date(k.base ?? DEFAULT_BASE)), result.order.form);
      assert.equal(revalidate(result.decision, now, { knowledge: source, branchNames }, result.order.form).action, uses[use] ? "keep" : "recalculate", `${name} [${label(uses)}]`);
    }
  }
});

// ── 3. Georef caído ──────────────────────────────────────────────────────────────────────────────
test("Georef caído: lo que se resuelve con la planilla se contesta igual, caso por caso", async () => {
  let same = 0;
  for (const k of GEO_CASES) {
    const up = await runCase(k);
    if (up.seen.length > 0) continue;
    // No consultaba el mapa: con el servicio caído da exactamente lo que el caso espera.
    const down = await runCase(k, { geo: DOWN });
    assert.deepEqual(compare(k.expect, down.result), [], k.name);
    assert.deepEqual(down.seen, [], k.name);
    same++;
  }
  assert.ok(same >= 100, `casos que no necesitan el mapa: ${same}`);
});

test("Georef caído, por uso: lo que necesita el mapa pide el dato o pasa a una persona, sin fallo técnico y sin inventar", async () => {
  const per: Record<Use, number> = { nearness: 0, zone: 0, fare: 0 };
  for (const k of GEO_CASES) {
    const up = await runCase(k);
    if (up.seen.length === 0) continue;
    const [owner] = await ownerOf(k);
    const down = await runCase(k, { geo: DOWN });
    const d = down.result.decision;
    assert.ok(!TECHNICAL.has(d.reason), `${k.name}: ${d.reason}`);
    assert.ok(d.action === "reply" || d.action === "suggest" || d.action === "derive" || d.action === "silent", `${k.name}: ${d.action}`);
    // Sin ubicar el lugar no hay importe ni envío sin cargo ni "la más cercana".
    if (owner === "fare") { assert.ok(d.reason !== "SHIPPING_FARE" && d.shippingFare === undefined, `${k.name}: dijo un importe sin ubicar la dirección`); assert.doesNotMatch(d.text ?? "", /\$\s?\d/, k.name); }
    if (owner === "zone") assert.ok(down.result.order.form.delivery === undefined || down.result.order.form.delivery.zone === null, `${k.name}: quedó una zona sin ubicar la dirección`);
    if (owner === "nearness") assert.doesNotMatch(d.text ?? "", /m[aá]s cerca(?:na)? (?:es|te queda)/i, k.name);
    per[owner]++;
  }
  console.log(`    Casos que necesitan el mapa, con Georef caído: ${JSON.stringify(per)}`);
  for (const u of USES) assert.ok(per[u] >= 20, `pocos casos de ${u}`);
});

test("Georef que no responde (el cliente falla en cada llamada): no rompe la vuelta en ninguna de las tres funciones", async () => {
  const broken: GeoClient = { locate: async () => { throw new Error("timeout"); }, drivingKm: async () => { throw new Error("timeout"); } };
  for (const name of ["cerca-de-una-direccion-la-mas-cercana-primero-actual", "geo-servicios-con-una-direccion-y-datos-personales", "geo-retiro-sugiere-la-mas-cercana", "geo-envio-zona-con-tarifa-solo-sale-la-direccion", "costo-envio-con-la-direccion-en-la-consulta-1-actual"]) {
    const k = CASES.find((x) => x.name === name) ?? assert.fail(name);
    const scripted = await runCase(k, { geo: DOWN });
    const result = await runSnapshot(buildSnapshot(k.messages, k.state ?? {}, new Date(k.base ?? DEFAULT_BASE)), knowledgeOf(k), k.script ? scriptedModel(k.script) : rulesModel(), null, { client: broken, calls: [] });
    assert.ok(!TECHNICAL.has(result.decision.reason), `${name}: ${result.decision.reason}`);
    // Que falle la llamada es lo mismo que un error del servicio.
    assert.deepEqual([result.decision.action, result.decision.reason, result.decision.text], [scripted.result.decision.action, scripted.result.decision.reason, scripted.result.decision.text], name);
  }
});

void Promise.all(pending).then(() => {
  console.log(`\ngeo/geo-uses-matrix: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
