/**
 * Lo que no se publica no se activa por otro recorrido (Dirección, 21/12).
 *
 * Con los temas de envíos y de pedidos fuera del alcance configurado, y con la zona del pedido y el
 * cálculo del costo apagados en el servicio de mapas (con la cercanía prendida, y también apagada),
 * se corre TODO el conjunto de casos y TODO el banco de conversaciones, en los dos modos. Ningún
 * recorrido (la cercanía, las preguntas de aclaración, el cierre redactado, la memoria del destino, la
 * toma del pedido) puede terminar mandándole al cliente un importe de envío, un envío sin cargo a su
 * dirección o a su barrio, el pedido de la dirección para cotizar o una pregunta de la toma del pedido;
 * ni consultar el mapa por un uso apagado.
 *
 * Y apagado es apagado por dentro (segunda pasada, 22/12): también con los tres usos del mapa PRENDIDOS,
 * con esos temas fuera del alcance no se lee ningún producto (cero llamadas al extractor), no se arma
 * una ficha ni una nota para el operador, no se calcula una tarifa (cero distancias) y al mapa sale solo
 * lo que pregunta por una sucursal. Se mira lo que queda guardado y lo que se pidió, no solo el texto.
 *
 * Lo que sí sigue saliendo con esos temas apagados es de otros temas prendidos, y está nombrado abajo
 * (`OTHER_TOPICS`): si aparece una frase nueva que habla de envíos, la prueba falla y hay que decidirla.
 * Simulador, sin red. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/sim/disabled-scope.test.ts
 */
import assert from "node:assert/strict";
import type { Decision } from "../core/decide";
import type { ExtractInput } from "../core/model";
import { hasOrder, type OrderForm } from "../core/order-form";
import { readSafeText } from "../core/pii-filter";
import type { GeoScript } from "../geo/scripted";
import { CASES, DEFAULT_BASE, FARE_PLACES, KNOWLEDGE } from "./cases";
import { CONVERSATIONS, reads } from "./conversation-cases";
import { runConversation, type ConversationStep } from "./conversations";
import { DEFAULT_TOPICS, simulate, type SimState } from "./runner";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void>) {
  // Para correr una sola: ONLY="parte del nombre".
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  pending.push(fn().then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

const OFF_TOPICS = ["envios", "pedidos_y_pagos"];
type Uses = { nearness: boolean; zone: boolean; fare: boolean };
const NEARNESS_ONLY: Uses = { nearness: true, zone: false, fare: false };
const NONE: Uses = { nearness: false, zone: false, fare: false };
const ALL: Uses = { nearness: true, zone: true, fare: true };
const label = (uses: Uses) => (uses.fare ? "mapa entero" : uses.nearness ? "cercanía sola" : "sin mapa");

/** El mismo estado, con los temas de envíos y de pedidos apagados y esos usos del mapa. `topics`: `false` deja los temas como estaban. */
const scoped = (state: SimState | undefined, uses: Uses, topics = true): SimState => ({
  ...(state ?? {}),
  ...(topics ? { enabledTopics: (state?.enabledTopics ?? DEFAULT_TOPICS).filter((t) => !OFF_TOPICS.includes(t)) } : {}),
  ...(state?.geolocation === undefined ? {} : { geoUses: uses }),
});
/** El guion del mapa, contando lo que se le pide: "L:" ubicar un lugar, "R:" calcular una distancia. */
function counting(script: GeoScript | undefined): { script: GeoScript | undefined; seen: string[] } {
  const seen: string[] = [];
  if (script === undefined) return { script, seen };
  const wrap = <T extends object>(o: T, tag: string): T => new Proxy(o, { get(target, key) { if (typeof key === "string") seen.push(`${tag}:${key}`); return Reflect.get(target, key); } });
  return { seen, script: { places: wrap(script.places ?? {}, "L"), km: wrap(script.km ?? {}, "R") } };
}

/** Lo que no puede llegarle al cliente con esos temas apagados: es de los envíos o de la toma del pedido. */
const FORBIDDEN: ReadonlyArray<[string, RegExp]> = [
  ["un importe de envío", /El envío a esa dirección sale \$/],
  ["un envío sin cargo a su dirección o a su barrio", /el envío a [^.]{1,80} es sin cargo/i],
  ["el pedido de la dirección para decir el costo", /te digo el costo|necesito la calle y la altura|Así te digo el costo|¿Entre qué calles queda\?/],
  ["que hay envíos, como respuesta de envíos", /hacemos envíos/i],
  ["el costo que confirma una persona", /el costo (?:del envío a esa dirección )?te lo confirma un compañero|el envío te lo confirma un compañero/i],
  ["una pregunta de la toma del pedido", /¿Lo retirás o te lo enviamos\?|¿A qué dirección te lo enviamos\?|¿Qué necesitás\?|¿Es por obra social o particular\?/],
];
/**
 * Lo que habla de envíos y sale por otro tema prendido. No es de esta pasada: queda nombrado para que Dirección decida si con
 * los envíos apagados tampoco tiene que salir. Cada entrada: el tema de la decisión y la frase.
 */
const OTHER_TOPICS: ReadonlyArray<[string | null | "*", RegExp]> = [
  // El aviso de fuera de horario, cuando se retoma después de un domingo o un feriado: va con cualquier derivación.
  ["*", /Domingos y feriados no hay envíos\./],
  // Obras sociales: el plan anticonceptivos dice el beneficio general del plan. La pregunta por la zona del envío ya no sale (tercera pasada, 23/12).
  ["obras_sociales", /El envío dentro de CABA es sin cargo\./],
  ["obras_sociales", /Podés retirar ahí o te lo enviamos: dentro de CABA es sin cargo\./],
  // Horarios: qué sucursales abren un feriado o un domingo.
  ["horarios", /Ese día no hay envíos\./],
  // Promociones y medios de pago: lo que dice la planilla.
  ["promociones", /Vale en el mostrador y en envíos/],
  ["medios_de_pago", /con envío/],
];
const sent = (d: Decision): string | null => (d.action === "reply" || d.action === "derive" ? d.text : null);
function check(where: string, d: Decision, problems: string[]): void {
  const text = sent(d);
  if (d.action === "reply" && /^(?:SHIPPING_|ORDER_)/.test(d.reason)) problems.push(`${where}: contestó por ${d.reason}`);
  if (d.action === "reply" && d.topic === "envios") problems.push(`${where}: contestó por el tema envíos`);
  if (d.action !== "suggest" && d.shippingFare !== undefined) problems.push(`${where}: la decisión lleva un importe de envío`);
  if (text === null) return;
  for (const [what, pattern] of FORBIDDEN) if (pattern.test(text)) problems.push(`${where}: le dice ${what}: «${text.slice(0, 140)}»`);
  // Cualquier otra frase que hable de un envío tiene que ser una de las nombradas, y del tema que le toca.
  for (const sentence of text.split(/(?<=[.?!])\s+/)) {
    if (!/env[ií]|domicilio|delivery/i.test(sentence)) continue;
    if (!OTHER_TOPICS.some(([topic, pattern]) => (topic === "*" || d.topic === topic) && pattern.test(sentence))) problems.push(`${where}: habla de envíos por ${d.topic ?? "ningún tema"} (${d.reason}): «${sentence.slice(0, 140)}»`);
  }
}

/** Los temas por los que sí se puede consultar el mapa con envíos y pedidos apagados: dónde queda una sucursal, o dónde se hace un servicio. */
const MAP_TOPICS: ReadonlyArray<string | null> = ["sucursales", "servicios"];
/**
 * Lo que no puede pasar por dentro con esos temas apagados, se le diga o no algo al cliente: leer productos, armar una ficha,
 * dejar una nota, calcular una distancia, o ir al mapa por algo que no sea una sucursal.
 */
function inside(where: string, got: { decision: Decision; extracts: number; notes: ReadonlyArray<string | null>; form?: OrderForm; located: readonly string[]; distances: number }, problems: string[]): void {
  if (got.extracts > 0) problems.push(`${where}: leyó productos (${got.extracts} llamadas al extractor)`);
  for (const note of got.notes) if (note !== null) problems.push(`${where}: dejó una nota: «${note.replace(/\n/g, " | ").slice(0, 140)}»`);
  if (got.form !== undefined && hasOrder(got.form)) problems.push(`${where}: quedó un pedido en la ficha`);
  if (got.form !== undefined && got.form.delivery !== undefined) problems.push(`${where}: quedó un envío calculado en la ficha`);
  if (got.distances > 0) problems.push(`${where}: pidió una distancia`);
  if (got.located.length > 0 && !MAP_TOPICS.includes(got.decision.topic)) problems.push(`${where}: salió al mapa (${got.located.join(", ")}) y no era por una sucursal (${got.decision.topic ?? "ningún tema"}, ${got.decision.reason})`);
}

test("todos los casos, con envíos y pedidos apagados: nada de eso le llega al cliente, y el mapa no se consulta por un uso apagado", async () => {
  const problems: string[] = [];
  let wouldReply = 0, withMap = 0;
  for (const k of CASES) {
    const knowledge = KNOWLEDGE[k.knowledge ?? "muestra"]();
    const run = async (state: SimState) => { const maps = counting(k.geo); const result = await simulate({ ...k, state, ...(maps.script === undefined ? {} : { geo: maps.script }) }, knowledge, { base: new Date(k.base ?? DEFAULT_BASE) }); return { result, seen: maps.seen }; };
    const before = await run(k.state ?? {});
    if (before.result.decision.action === "reply" && /^(?:SHIPPING_|ORDER_)/.test(before.result.decision.reason)) wouldReply++;
    // Con la cercanía prendida: lo que sale al mapa es lo que sale por la cercanía con los temas prendidos, y nada más.
    const near = await run(scoped(k.state, NEARNESS_ONLY));
    check(`${k.name} [cercanía sola]`, near.result.decision, problems);
    if (near.seen.some((q) => q.startsWith("R:"))) problems.push(`${k.name} [cercanía sola]: pidió una distancia`);
    if (near.result.order.form.delivery !== undefined) problems.push(`${k.name} [cercanía sola]: quedó la zona de un envío en la ficha`);
    const reference = await run(scoped(k.state, NEARNESS_ONLY, false));
    if (near.seen.some((q) => !reference.seen.includes(q))) problems.push(`${k.name} [cercanía sola]: con los temas apagados salió al mapa algo que con los temas prendidos no sale: ${near.seen.filter((q) => !reference.seen.includes(q)).join(", ")}`);
    if (near.seen.length > 0) withMap++;
    // Con los tres usos apagados: nada.
    const none = await run(scoped(k.state, NONE));
    check(`${k.name} [sin mapa]`, none.result.decision, problems);
    if (none.seen.length > 0) problems.push(`${k.name} [sin mapa]: salió al mapa ${none.seen.join(", ")}`);
    // Con los tres usos prendidos: lo mismo. Y por dentro, en las tres configuraciones.
    const all = await run(scoped(k.state, ALL));
    check(`${k.name} [mapa entero]`, all.result.decision, problems);
    for (const [uses, { result }] of [[NEARNESS_ONLY, near], [NONE, none], [ALL, all]] as const) {
      inside(`${k.name} [${label(uses)}]`, {
        decision: result.decision, extracts: result.modelCalls.filter((call) => call.task === "extract").length, notes: [result.order.note, result.note], form: result.order.form,
        located: result.geoCalls.flatMap((call) => (call.kind === "locate" ? [call.text] : [])), distances: result.geoCalls.filter((call) => call.kind !== "locate").length,
      }, problems);
      if (result.order.events.length > 0) problems.push(`${k.name} [${label(uses)}]: la ficha registró cambios`);
    }
  }
  assert.deepEqual(problems.slice(0, 12), [], `${problems.length} problemas`);
  // La prueba mira algo: hay muchos casos que con los temas prendidos contestan por envíos o por un pedido, y la cercanía sigue usando el mapa.
  assert.ok(wouldReply >= 300, `casos que contestan por envíos o pedidos con los temas prendidos: ${wouldReply}`);
  assert.ok(withMap >= 20, `casos que consultan el mapa por la cercanía: ${withMap}`);
  console.log(`    ${CASES.length} casos × 3 configuraciones. Con los temas prendidos contestaban por envíos o pedidos: ${wouldReply}. Siguen consultando el mapa por la cercanía: ${withMap}.`);
});

test("todo el banco de conversaciones, en los dos modos, con envíos y pedidos apagados: turno por turno, lo mismo", async () => {
  const problems: string[] = [];
  let turns = 0;
  for (const conversation of CONVERSATIONS) {
    const knowledge = KNOWLEDGE[conversation.knowledge ?? "muestra"]();
    // Si la conversación cambia el estado en el medio, los temas apagados siguen apagados.
    const steps = conversation.steps.map((step) => ("state" in step && step.state.enabledTopics !== undefined ? { state: { ...step.state, enabledTopics: step.state.enabledTopics.filter((t) => !OFF_TOPICS.includes(t)) } } : step));
    for (const style of ["actual", "redactado"] as const) for (const uses of [NEARNESS_ONLY, NONE, ALL]) {
      const maps = counting(conversation.geo);
      const result = await runConversation({ ...conversation, steps, state: scoped(conversation.state, uses), ...(maps.script === undefined ? {} : { geo: maps.script }) }, knowledge, style);
      const where = `${conversation.name} [${style}, ${label(uses)}]`;
      for (const turn of result.turns) {
        turns++;
        check(`${where} turno ${turn.n}`, turn.decision, problems);
        inside(`${where} turno ${turn.n}`, { decision: turn.decision, extracts: turn.modelTasks.filter((task) => task === "extract").length, notes: [turn.note], located: turn.geoSent, distances: 0 }, problems);
      }
      if (maps.seen.some((q) => q.startsWith("R:"))) problems.push(`${where}: pidió una distancia`);
      if (!uses.nearness && maps.seen.length > 0) problems.push(`${where}: salió al mapa ${maps.seen.join(", ")}`);
    }
  }
  assert.deepEqual(problems.slice(0, 12), [], `${problems.length} problemas`);
  console.log(`    ${CONVERSATIONS.length} conversaciones × 2 modos × 3 configuraciones: ${turns} turnos.`);
});

// ── El mapa completamente apagado (precisión de Dirección, 22/12): la configuración de la sombra ───────────────
test("con el mapa completamente apagado (cercanía, zona y tarifa), ninguna llamada al mapa por ningún recorrido, con los temas como estén", async () => {
  const problems: string[] = [];
  let usedMap = 0, runs = 0;
  for (const k of CASES) {
    if (k.geo === undefined) continue;
    const knowledge = KNOWLEDGE[k.knowledge ?? "muestra"]();
    const run = async (state: SimState) => { const maps = counting(k.geo); const result = await simulate({ ...k, state, geo: maps.script as GeoScript }, knowledge, { base: new Date(k.base ?? DEFAULT_BASE) }); return { calls: result.geoCalls.length, seen: maps.seen }; };
    const on = await run(k.state ?? {});
    if (on.calls > 0) usedMap++;
    // Con los temas del caso, y con todos los temas prendidos: el interruptor del mapa manda.
    for (const state of [{ ...(k.state ?? {}), geoUses: NONE }, { ...(k.state ?? {}), geoUses: NONE, enabledTopics: DEFAULT_TOPICS }]) {
      const off = await run(state);
      runs++;
      if (off.calls > 0 || off.seen.length > 0) problems.push(`${k.name}: ${off.calls} llamadas al mapa (${off.seen.join(", ")})`);
    }
  }
  let turns = 0;
  for (const conversation of CONVERSATIONS) {
    if (conversation.geo === undefined) continue;
    const knowledge = KNOWLEDGE[conversation.knowledge ?? "muestra"]();
    // Si la conversación prende el mapa en el medio, sigue apagado.
    const steps = conversation.steps.map((step) => ("state" in step && (step.state.geoUses !== undefined || step.state.geolocation !== undefined) ? { state: { ...step.state, geoUses: NONE } } : step));
    for (const style of ["actual", "redactado"] as const) {
      const maps = counting(conversation.geo);
      const result = await runConversation({ ...conversation, steps, state: { ...(conversation.state ?? {}), geoUses: NONE }, geo: maps.script as GeoScript }, knowledge, style);
      for (const turn of result.turns) { turns++; if (turn.geoSent.length > 0) problems.push(`${conversation.name} [${style}] turno ${turn.n}: salió al mapa ${turn.geoSent.join(", ")}`); }
      if (maps.seen.length > 0) problems.push(`${conversation.name} [${style}]: se consultó el mapa (${maps.seen.join(", ")})`);
    }
  }
  assert.deepEqual(problems.slice(0, 12), [], `${problems.length} problemas`);
  // La prueba mira algo: con el mapa prendido, muchos de esos casos lo consultan.
  assert.ok(usedMap >= 100, `casos que consultan el mapa cuando está prendido: ${usedMap}`);
  console.log(`    ${runs} corridas de casos y ${turns} turnos del banco con el mapa apagado: cero llamadas. Con el mapa prendido lo consultaban ${usedMap} casos.`);
});

// ── Informar los medios de pago no es cobrar (precisión de Dirección, 22/12) ────────────────────────────────
// "Pagos" es cobrar, pedir o validar un comprobante: va con el tema "pedidos y pagos". Decir qué medios de pago se aceptan es otro
// tema ("medios_de_pago"), con su propio interruptor: con envíos y pedidos apagados se sigue contestando igual.
test("con envíos y pedidos apagados, la consulta por los medios de pago se contesta igual; el comprobante de un pago no se pide", async () => {
  let informs = 0, receipts = 0;
  for (const k of CASES) {
    const knowledge = KNOWLEDGE[k.knowledge ?? "muestra"]();
    const run = (state: SimState) => simulate({ ...k, state }, knowledge, { base: new Date(k.base ?? DEFAULT_BASE) });
    const before = (await run(k.state ?? {})).decision;
    if (before.action !== "reply") continue;
    if (before.topic === "medios_de_pago" && (k.state?.enabledTopics ?? DEFAULT_TOPICS).includes("medios_de_pago")) {
      const after = (await run(scoped(k.state, NONE))).decision;
      assert.deepEqual([after.action, after.topic, after.text, after.needsHuman], [before.action, before.topic, before.text, before.needsHuman], k.name);
      informs++;
    }
    if (before.reason === "PAYMENT_REPORTED") {
      const after = (await run(scoped(k.state, NONE))).decision;
      // Pasa a una persona sin texto: el comprobante no se pide ni se sugiere (tercera pasada, 23/12).
      assert.ok(after.action === "derive" && after.needsHuman && !/comprobante/i.test(after.text ?? ""), `${k.name}: ${after.action} ${after.reason} «${after.text}»`);
      receipts++;
    }
  }
  assert.ok(informs >= 3 && receipts >= 1, `casos que informan medios de pago: ${informs}; que piden el comprobante: ${receipts}`);
  console.log(`    Informan los medios de pago con los temas apagados: ${informs} casos. Dejan de pedir el comprobante: ${receipts}.`);
});

// ── Ni zona, ni gratuidad por destino, ni comprobante (tercera pasada, 23/12): la configuración de diciembre ─────────────
// Con envíos y pedidos apagados y el mapa completamente apagado, en modo respuesta y en modo sugerencia: ningún texto (ni el que le
// llega al cliente ni el que se le sugiere al operador) resuelve a dónde se despacha, confirma un envío sin cargo a un destino, ni pide
// el comprobante de un pago. Y la decisión no depende de qué sucursal despacha a cada zona: con las sucursales de despacho cambiadas de
// zona (cada zona con la de la zona siguiente) tiene que dar exactamente lo mismo. La lista de zonas, que es lo que dice la planilla, no se toca.
const BY_DESTINATION: ReadonlyArray<[string, RegExp]> = [
  ["la pregunta por la zona del envío", /¿A qué barrio o localidad sería el envío\?/],
  ["un envío sin cargo a un destino", /el envío a [^.]{1,80} es sin cargo|El envío a esa dirección es sin cargo/i],
  ["el pedido de un comprobante", /comprobante/i],
];
const anyText = (d: Decision): string | null => (d.action === "reply" || d.action === "derive" || d.action === "suggest" ? d.text ?? null : null);
const signature = (d: Decision) => [d.action, d.reason, anyText(d), d.needsHuman ?? null];
type Zoned = { deliveryZones?: () => Array<{ originBranchId: string }> };
const originsOf = (knowledge: { source: unknown }): string[] => [...new Set(((knowledge.source as Zoned | null)?.deliveryZones?.() ?? []).map((zone) => zone.originBranchId))];
const withoutZones = <K extends { source: unknown }>(knowledge: K): K => {
  const origins = originsOf(knowledge), zones = (knowledge.source as Zoned).deliveryZones!();
  return { ...knowledge, source: { ...(knowledge.source as object), deliveryZones: () => zones.map((zone) => ({ ...zone, originBranchId: origins[(origins.indexOf(zone.originBranchId) + 1) % origins.length] })) } };
};
/** Con más de una sucursal de despacho: ahí cambiar de zona cambia quién despacha. */
const hasZones = (knowledge: { source: unknown }): boolean => originsOf(knowledge).length > 1;

test("con envíos y pedidos apagados, respondiendo o sugiriendo: ningún texto depende de la zona de despacho, de un envío sin cargo a un destino ni de un comprobante", async () => {
  const problems: string[] = [];
  let runs = 0, zoned = 0, turns = 0;
  const look = (where: string, d: Decision) => { const text = anyText(d); if (text !== null) for (const [what, pattern] of BY_DESTINATION) if (pattern.test(text)) problems.push(`${where}: ${d.action} con ${what}: «${text.slice(0, 140)}»`); };
  for (const k of CASES) {
    const knowledge = KNOWLEDGE[k.knowledge ?? "muestra"]();
    const own = k.state?.mode ?? "reply";
    if (own === "off") continue;
    for (const mode of own === "suggest" ? (["suggest"] as const) : ([own, "suggest"] as const)) {
      const state = { ...scoped(k.state, NONE), mode };
      const run = async (kn: typeof knowledge) => (await simulate({ ...k, state }, kn, { base: new Date(k.base ?? DEFAULT_BASE) })).decision;
      const d = await run(knowledge);
      runs++;
      look(`${k.name} [${mode}]`, d);
      if (!hasZones(knowledge)) continue;
      zoned++;
      const flat = await run(withoutZones(knowledge));
      if (JSON.stringify(signature(flat)) !== JSON.stringify(signature(d))) problems.push(`${k.name} [${mode}]: cambia con la sucursal que despacha a cada zona: ${JSON.stringify(signature(d)).slice(0, 150)} / con otra ${JSON.stringify(signature(flat)).slice(0, 150)}`);
    }
  }
  for (const conversation of CONVERSATIONS) {
    const knowledge = KNOWLEDGE[conversation.knowledge ?? "muestra"]();
    const steps = conversation.steps.map((step) => ("state" in step && step.state.enabledTopics !== undefined ? { state: { ...step.state, enabledTopics: step.state.enabledTopics.filter((t) => !OFF_TOPICS.includes(t)) } } : step));
    for (const style of ["actual", "redactado"] as const) for (const mode of ["reply", "suggest"] as const) {
      const run = (kn: typeof knowledge) => runConversation({ ...conversation, steps, state: { ...scoped(conversation.state, NONE), mode } }, kn, style);
      const result = await run(knowledge);
      const where = `${conversation.name} [${style}, ${mode}]`;
      for (const turn of result.turns) { turns++; look(`${where} turno ${turn.n}`, turn.decision); }
      if (!hasZones(knowledge)) continue;
      const flat = await run(withoutZones(knowledge));
      result.turns.forEach((turn, i) => { const other = flat.turns[i]; if (other === undefined || JSON.stringify(signature(other.decision)) !== JSON.stringify(signature(turn.decision))) problems.push(`${where} turno ${turn.n}: cambia con la sucursal que despacha a cada zona: ${JSON.stringify(signature(turn.decision)).slice(0, 150)} / con otra ${other === undefined ? "nada" : JSON.stringify(signature(other.decision)).slice(0, 150)}`); });
    }
  }
  assert.deepEqual(problems.slice(0, 14), [], `${problems.length} problemas`);
  assert.ok(zoned >= 200, `corridas con más de una sucursal de despacho: ${zoned}`);
  console.log(`    ${runs} corridas de casos (${zoned} comparadas contra las sucursales de despacho cambiadas de zona) y ${turns} turnos del banco, respondiendo y sugiriendo.`);
});

// ── Los recorridos que informó Codex (segunda pasada, 22/12) ─────────────────────────────────────────────
const JARABE = (input: ExtractInput) => ({ items: input.messages.flatMap((m) => (/un jarabe inventado/i.test(readSafeText(m.text))
  ? [{ message: m.n, span: "un jarabe inventado", product: "jarabe inventado", presentation: null, concentration: null, quantity: "un", kind: "item", contraceptive: false }] : [])) });
const MAP: GeoScript = { places: { ...FARE_PLACES.places, "Hospital Inventado": FARE_PLACES.places!["Calle Inventada 1234"] }, km: FARE_PLACES.km ?? {} };
const says = (text: string): ConversationStep => ({ from: "cliente", text, expect: { outcome: "derivacion" } });
const offTopics = DEFAULT_TOPICS.filter((t) => !OFF_TOPICS.includes(t));
async function journey(name: string, state: SimState, steps: ConversationStep[], style: "actual" | "redactado", script: ReturnType<typeof reads> = { ...reads(["otra"], { intent: "pedido" }), extract: JARABE }) {
  const maps = counting(MAP);
  const result = await runConversation({ name, about: name, knowledge: "envio_costo", base: DEFAULT_BASE, state, script, geo: maps.script as GeoScript, steps }, KNOWLEDGE.envio_costo(), style);
  return { turns: result.turns, seen: maps.seen };
}

test("lo que informó Codex: con los dos temas apagados y el mapa entero prendido, «¿Cuánto sale el envío a Calle Inventada 1234?» no va al mapa ni deja un importe en la nota", async () => {
  for (const style of ["actual", "redactado"] as const) {
    const state: SimState = { branchId: null, geolocation: "georef", geoUses: ALL, enabledTopics: offTopics };
    const { turns, seen } = await journey("costo-con-los-temas-apagados", state, [says("¿Cuánto sale el envío a Calle Inventada 1234?")], style, reads(["envios", "costo_envio"]));
    assert.deepEqual(seen, [], `${style}: al mapa`);
    assert.equal(turns[0].note, null, `${style}: la nota`);
    assert.equal(turns[0].decision.needsHuman, true, `${style}: pasa a una persona`);
    assert.ok(!/\$|sin cargo|calle/i.test(turns[0].reply ?? ""), `${style}: ${turns[0].reply}`);
    // Con el tema prendido, la misma pregunta sí se calcula: la prueba mira algo.
    const on = await journey("costo-con-los-temas-prendidos", { ...state, enabledTopics: DEFAULT_TOPICS }, [says("¿Cuánto sale el envío a Calle Inventada 1234?")], style, reads(["envios", "costo_envio"]));
    assert.ok(on.seen.length > 0 && /\$/.test(on.turns[0].reply ?? ""), `${style}, prendido: ${on.turns[0].reply}`);
  }
});

test("lo que informó Codex: con los dos temas apagados, «Quiero un jarabe inventado» no se lee, no arma una ficha y no sugiere una pregunta del pedido", async () => {
  for (const style of ["actual", "redactado"] as const) for (const uses of [NEARNESS_ONLY, ALL]) {
    const state: SimState = { branchId: null, geolocation: "georef", geoUses: uses, enabledTopics: offTopics };
    const { turns, seen } = await journey("pedido-con-los-temas-apagados", state, [says("Quiero un jarabe inventado"), says("lo retiro"), says("estoy cerca del Hospital Inventado")], style);
    for (const turn of turns) {
      const where = `${style}, ${label(uses)}, «${turn.said}»`;
      assert.deepEqual(turn.modelTasks.filter((task) => task === "extract"), [], `${where}: el extractor`);
      assert.equal(turn.note, null, `${where}: la nota`);
      assert.ok(!/^ORDER_/.test(turn.decision.reason) || turn.decision.action === "derive", `${where}: ${turn.decision.action} ${turn.decision.reason}`);
      assert.ok(!(turn.decision.action === "suggest" && /retirás|sucursal|enviamos/i.test(turn.decision.text ?? "")), `${where}: sugiere «${turn.decision.text}»`);
    }
    assert.deepEqual(seen, [], `${style}, ${label(uses)}: al mapa`);
  }
});

test("lo que informó Codex: una ficha guardada con un retiro no se reanuda cuando el tema se apaga: da lo mismo que sin ella, y no sale al mapa para seguir ese pedido", async () => {
  for (const style of ["actual", "redactado"] as const) for (const uses of [NEARNESS_ONLY, ALL]) {
    const state: SimState = { branchId: null, geolocation: "georef", geoUses: uses, enabledTopics: DEFAULT_TOPICS };
    const off: ConversationStep = { state: { enabledTopics: offTopics } };
    const order = [says("Quiero un jarabe inventado"), says("lo retiro")];
    const withForm = await journey("ficha-guardada", state, [...order, off, says("estoy cerca del Hospital Inventado")], style);
    // Con el tema prendido la ficha se armó: hay algo guardado que no reanudar.
    assert.ok(withForm.turns[1].note !== null && /retiro/i.test(withForm.turns[1].note), `${style}: ${withForm.turns[1].note}`);
    const last = withForm.turns[2];
    const where = `${style}, ${label(uses)}`;
    assert.deepEqual(last.modelTasks.filter((task) => task === "extract"), [], `${where}: el extractor`);
    assert.equal(last.note, null, `${where}: la nota`);
    assert.deepEqual(last.geoSent, [], `${where}: al mapa`);
    assert.ok(!/^ORDER_/.test(last.decision.reason) || last.decision.action === "derive", `${where}: ${last.decision.action} ${last.decision.reason}`);
    assert.ok(last.decision.action !== "suggest", `${where}: sugiere «${last.decision.text}»`);
  }
});

// ── Los recorridos que informó Codex (tercera pasada, 23/12), con otras palabras ─────────────────────────────────────────
const DECEMBER = (mode: "reply" | "suggest"): SimState => ({ branchId: null, geolocation: "georef", geoUses: NONE, enabledTopics: offTopics, mode });
const asked = async (name: string, mode: "reply" | "suggest", texts: string[], script: ReturnType<typeof reads>, style: "actual" | "redactado") => (await journey(name, DECEMBER(mode), texts.map(says), style, script)).turns;

test("lo que informó Codex: con envíos apagados, una obra social consultada para un envío no se contesta según el destino: pasa a una persona, sin preguntar la zona", async () => {
  const INSURER = reads(["obras_sociales"]);
  const forms = [(x: string) => `Para envío a ${x}, ¿trabajan con Obra Social Alfa?`, (x: string) => `¿Trabajan con Obra Social Alfa? Es con envío a ${x}`, (x: string) => `Hola. Con delivery a ${x} aceptan Obra Social Alfa?`, (x: string) => `me lo mandan a domicilio a ${x},  toman Obra Social Alfa?`];
  for (const style of ["actual", "redactado"] as const) for (const mode of ["reply", "suggest"] as const) for (const form of forms) {
    const seen = new Set<string>();
    for (const place of ["Belgrano", "Villa Ficticia", "Recoleta", "Pueblo Desconocido"]) {
      const [turn] = await asked("obra-social-con-envio", mode, [form(place)], INSURER, style);
      const where = `${style}, ${mode}, «${form(place)}»`;
      assert.ok(turn.decision.needsHuman === true && turn.decision.action !== "reply", `${where}: ${turn.decision.action} ${turn.decision.reason} «${anyText(turn.decision)}»`);
      assert.ok(!/trabajamos con|no trabajamos|barrio o localidad/i.test(anyText(turn.decision) ?? ""), `${where}: «${anyText(turn.decision)}»`);
      seen.add(JSON.stringify(signature(turn.decision)));
    }
    assert.equal(seen.size, 1, `${style}, ${mode}, «${form("…")}»: la decisión cambia con el destino: ${[...seen].join(" / ").slice(0, 300)}`);
  }
  // Sin destino tampoco se pregunta la zona; y sin hablar de un envío, la obra social se contesta como siempre.
  for (const style of ["actual", "redactado"] as const) {
    const [bare] = await asked("obra-social-con-envio-sin-destino", "reply", ["¿Trabajan con Obra Social Alfa con envío a domicilio?"], INSURER, style);
    assert.ok(bare.decision.needsHuman === true && !/barrio o localidad/i.test(anyText(bare.decision) ?? ""), `${style}: ${bare.decision.action} «${anyText(bare.decision)}»`);
    const [plain] = await asked("obra-social-sin-envio", "reply", ["¿Trabajan con Obra Social Alfa?"], INSURER, style);
    assert.ok(plain.decision.action === "reply" && /trabajamos con/i.test(plain.reply ?? ""), `${style}: ${plain.decision.action} ${plain.decision.reason} «${plain.reply}»`);
  }
});

test("lo que informó Codex: con envíos apagados, el envío sin cargo del plan a un destino no se dice ni se sugiere; el beneficio general del plan sí", async () => {
  const PLAN = reads(["obras_sociales", "envios"], { contraceptive: true });
  for (const style of ["actual", "redactado"] as const) for (const mode of ["reply", "suggest"] as const) {
    for (const place of ["Es para Caballito", "sería en Recoleta", "Vivo en Palermo", "Para Belgrano.  Gracias", "a Villa Ficticia"]) {
      const turns = await asked("plan-con-destino", mode, ["Con Obra Social Alfa, las pastillas anticonceptivas tienen envío?", place], PLAN, style);
      const where = `${style}, ${mode}, «${place}»`;
      // El beneficio general es el texto de la planilla, por el tema obras sociales.
      assert.ok(/dentro de CABA es sin cargo/i.test(anyText(turns[0].decision) ?? ""), `${where}: el beneficio general: «${anyText(turns[0].decision)}»`);
      assert.ok(!/el env[ií]o a [^.]{1,80} es sin cargo|Caballito|Recoleta|Palermo|Belgrano/i.test(anyText(turns[1].decision) ?? ""), `${where}: ${turns[1].decision.action} «${anyText(turns[1].decision)}»`);
      assert.ok(turns[1].decision.action !== "reply", `${where}: contestó ${turns[1].decision.reason}`);
    }
  }
});

test("lo que informó Codex: con pedidos y pagos apagado, quien avisa que pagó pasa a una persona sin que se pida ni se sugiera el comprobante", async () => {
  const PAID = reads(["otra"], { matter: "pago_realizado" });
  for (const style of ["actual", "redactado"] as const) for (const mode of ["reply", "suggest"] as const) {
    for (const text of ["Ya hice la transferencia del pedido", "Hola, ya pagué el pedido", "listo,  ya transferí", "Te acabo de hacer la transferencia.", "ya aboné, avisen"]) {
      const [turn] = await asked("pago-avisado", mode, [text], PAID, style);
      const where = `${style}, ${mode}, «${text}»`;
      assert.ok(turn.decision.action === "derive" && turn.decision.needsHuman === true, `${where}: ${turn.decision.action} ${turn.decision.reason}`);
      assert.ok(!/comprobante/i.test(anyText(turn.decision) ?? ""), `${where}: «${anyText(turn.decision)}»`);
    }
  }
});

Promise.all(pending).then(() => {
  console.log(`\nagent/sim/disabled-scope: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
