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
 * Lo que sí sigue saliendo con esos temas apagados es de otros temas prendidos, y está nombrado abajo
 * (`OTHER_TOPICS`): si aparece una frase nueva que habla de envíos, la prueba falla y hay que decidirla.
 * Simulador, sin red. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/sim/disabled-scope.test.ts
 */
import assert from "node:assert/strict";
import type { Decision } from "../core/decide";
import type { GeoScript } from "../geo/scripted";
import { CASES, DEFAULT_BASE, KNOWLEDGE } from "./cases";
import { CONVERSATIONS } from "./conversation-cases";
import { runConversation } from "./conversations";
import { DEFAULT_TOPICS, simulate, type SimState } from "./runner";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void>) {
  pending.push(fn().then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

const OFF_TOPICS = ["envios", "pedidos_y_pagos"];
type Uses = { nearness: boolean; zone: boolean; fare: boolean };
const NEARNESS_ONLY: Uses = { nearness: true, zone: false, fare: false };
const NONE: Uses = { nearness: false, zone: false, fare: false };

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
  // Obras sociales: el plan anticonceptivos dice el beneficio general del plan, y la cobertura por zona pregunta a dónde iría.
  ["obras_sociales", /El envío dentro de CABA es sin cargo\./],
  ["obras_sociales", /Podés retirar ahí o te lo enviamos: dentro de CABA es sin cargo\./],
  ["obras_sociales", /¿A qué barrio o localidad sería el envío\?/],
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
  }
  assert.deepEqual(problems.slice(0, 12), [], `${problems.length} problemas`);
  // La prueba mira algo: hay muchos casos que con los temas prendidos contestan por envíos o por un pedido, y la cercanía sigue usando el mapa.
  assert.ok(wouldReply >= 300, `casos que contestan por envíos o pedidos con los temas prendidos: ${wouldReply}`);
  assert.ok(withMap >= 20, `casos que consultan el mapa por la cercanía: ${withMap}`);
  console.log(`    ${CASES.length} casos × 2 configuraciones. Con los temas prendidos contestaban por envíos o pedidos: ${wouldReply}. Siguen consultando el mapa por la cercanía: ${withMap}.`);
});

test("todo el banco de conversaciones, en los dos modos, con envíos y pedidos apagados: turno por turno, lo mismo", async () => {
  const problems: string[] = [];
  let turns = 0;
  for (const conversation of CONVERSATIONS) {
    const knowledge = KNOWLEDGE[conversation.knowledge ?? "muestra"]();
    // Si la conversación cambia el estado en el medio, los temas apagados siguen apagados.
    const steps = conversation.steps.map((step) => ("state" in step && step.state.enabledTopics !== undefined ? { state: { ...step.state, enabledTopics: step.state.enabledTopics.filter((t) => !OFF_TOPICS.includes(t)) } } : step));
    for (const style of ["actual", "redactado"] as const) for (const uses of [NEARNESS_ONLY, NONE]) {
      const maps = counting(conversation.geo);
      const result = await runConversation({ ...conversation, steps, state: scoped(conversation.state, uses), ...(maps.script === undefined ? {} : { geo: maps.script }) }, knowledge, style);
      const label = `${conversation.name} [${style}, ${uses.nearness ? "cercanía sola" : "sin mapa"}]`;
      for (const turn of result.turns) { turns++; check(`${label} turno ${turn.n}`, turn.decision, problems); }
      if (maps.seen.some((q) => q.startsWith("R:"))) problems.push(`${label}: pidió una distancia`);
      if (!uses.nearness && maps.seen.length > 0) problems.push(`${label}: salió al mapa ${maps.seen.join(", ")}`);
    }
  }
  assert.deepEqual(problems.slice(0, 12), [], `${problems.length} problemas`);
  console.log(`    ${CONVERSATIONS.length} conversaciones × 2 modos × 2 configuraciones: ${turns} turnos.`);
});

Promise.all(pending).then(() => {
  console.log(`\nagent/sim/disabled-scope: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
