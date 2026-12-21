/**
 * Los tres interruptores del servicio de mapas, de punta a punta (21/12): desde la configuración
 * que guarda Dirección (config.ts) hasta lo que el motor consulta. Las ocho combinaciones.
 *
 * Con un uso apagado, ese uso no consulta el mapa por ningún recorrido, aunque los otros dos estén
 * prendidos; con los tres apagados no sale ninguna consulta. El mapa es de mentira y cuenta cada
 * consulta. Sin red y sin base. Todos los datos son inventados.
 *
 * Que el motor respete cada interruptor es del frente A (core/geo-locate.ts). Con un motor que
 * todavía no los lee, la operación no le arma el mapa salvo que los tres usos estén prendidos
 * (engine-geo.ts): una combinación parcial queda sin mapa, así un uso apagado no consulta por
 * otro recorrido. Esa parte corre siempre; la de cada uso por separado, con el motor que los lee.
 *
 *   npx tsx src/lib/agent/runtime/geo-switches.test.ts
 */
import assert from "node:assert/strict";
import type { AgentModel, ExtractInput } from "../core/model";
import { ASK_ADDRESS_TEXT, ASK_MODE_TEXT } from "../core/order-texts";
import { readSafeText } from "../core/pii-filter";
import type { AgentConfig } from "../core/types";
import { scriptedGeoClient, type GeoScript } from "../geo/scripted";
import { rulesModel } from "../model/rules";
import { scriptedModel } from "../model/scripted";
import { KNOWLEDGE } from "../sim/cases";
import { buildSnapshot, type SimMessage } from "../sim/runner";
import { DEFAULT_RUNTIME_CONFIG, engineConfig, parseRuntimeConfig, type ActiveMode, type GeoUses } from "./config";
import { ENGINE_READS_GEO_SWITCHES } from "./engine-geo";
import { runTurn } from "./turn";

const BASE = new Date("2026-12-15T15:00:00.000Z");
const GEO: GeoScript = {
  places: { "Calle Inventada 1234": { ok: true, point: { lat: -34.605, lng: -58.405 }, precise: true, areas: ["Buenos Aires", "Comuna 2", "Ciudad Autónoma de Buenos Aires"] } },
  km: { "-34.605,-58.405": 1.2 },
};
const c = (minute: number, text: string): SimMessage => ({ from: "cliente", minute, text });
const agente = (minute: number, text: string): SimMessage => ({ from: "agente", minute, text });
const reads = (input: ExtractInput) => ({ items: input.messages.flatMap((msg) => (readSafeText(msg.text).toLowerCase().includes("jarabe inventado")
  ? [{ message: msg.n, span: "jarabe inventado", product: "jarabe inventado", presentation: null, concentration: null, quantity: null, kind: "item" as const }] : [])) });
const ordering = (): AgentModel => scriptedModel({ extract: reads, classify: { value: { topic: null, intent: "otro", clear: false } } });

/** Un recorrido por cada uso del mapa. */
const FLOWS: Record<keyof GeoUses, { messages: SimMessage[]; model: () => AgentModel }> = {
  nearness: { model: rulesModel, messages: [c(0, "que sucursal me queda cerca?"), agente(1, "Pasame una calle y altura, o una esquina, y te digo qué sucursal te queda más cerca."), c(2, "Calle Inventada 1234")] },
  fare: { model: rulesModel, messages: [c(0, "¿Cuánto sale el envío a Calle Inventada 1234?")] },
  zone: { model: ordering, messages: [c(0, "Quiero un jarabe inventado"), agente(1, ASK_MODE_TEXT), c(2, "envío a domicilio"), agente(3, ASK_ADDRESS_TEXT), c(4, "Calle Inventada 1234")] },
};
const USES = Object.keys(FLOWS) as Array<keyof GeoUses>;

/** Las consultas al mapa de ese recorrido, con el motor configurado como lo configura la operación en ese modo. */
async function consults(flow: keyof GeoUses, uses: GeoUses, mode: ActiveMode = "sombra", perUse = ENGINE_READS_GEO_SWITCHES): Promise<{ n: number; failed: boolean }> {
  const knowledge = KNOWLEDGE.envio_costo();
  const opposite = { nearness: !uses.nearness, zone: !uses.zone, fare: !uses.fare };
  const others = Object.fromEntries((["sombra", "sugerencias", "respuestas"] as const).map((m) => [m, m === mode ? uses : opposite]));
  const runtime = parseRuntimeConfig({ ...DEFAULT_RUNTIME_CONFIG, mode, geo: others });
  assert.notEqual(runtime, null);
  const engine = engineConfig(runtime!, mode, perUse);
  const base = buildSnapshot(FLOWS[flow].messages, { branchId: null }, BASE);
  // De la configuración de la operación se toma lo del mapa, tal cual sale; el resto es lo del simulador.
  const { geolocation: _g, ...rest } = base.config as AgentConfig & { geoUses?: unknown };
  delete (rest as { geoUses?: unknown }).geoUses;
  const config = { ...rest, ...(engine.geolocation ? { geolocation: engine.geolocation } : {}), ...(engine.geoUses ? { geoUses: engine.geoUses } : {}) } as AgentConfig;
  const geo = scriptedGeoClient(GEO);
  // El mapa se le pasa siempre, también con los tres apagados: lo que frena tiene que ser la configuración.
  const turn = await runTurn({ ...base, config }, { model: FLOWS[flow].model(), knowledge: knowledge.source, branchNames: knowledge.branchNames, geo: geo.client }, null);
  return { n: geo.calls.length, failed: turn.decision.reason === "INVALID_SNAPSHOT" || turn.decision.reason === "KNOWLEDGE_NOT_LOADED" };
}

async function main() {
  let passed = 0;
  const failures: string[] = [];
  const test = async (name: string, fn: () => Promise<void>) => {
    try { await fn(); passed++; console.log(`  ✓ ${name}`); }
    catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
  };
  const BOOL = [false, true];
  // Con un motor que no lee los interruptores (el de esta rama sin el frente A, o cualquiera al que se lo trate así).
  for (const nearness of BOOL) for (const zone of BOOL) for (const fare of BOOL) {
    const uses: GeoUses = { nearness, zone, fare };
    const label = USES.filter((u) => uses[u]).join(" + ") || "ninguno";
    if (nearness && zone && fare) continue;
    await test(`motor que no lee los interruptores, prendido: ${label} → ningún recorrido consulta el mapa`, async () => {
      for (const flow of USES) {
        const r = await consults(flow, uses, "sombra", false);
        assert.equal(r.failed, false, `${flow}: el turno no tiene que terminar en un fallo`);
        assert.equal(r.n, 0, `${flow}: ${r.n} consultas al mapa`);
      }
    });
  }
  await test("motor que no lee los interruptores, los tres prendidos → los tres recorridos consultan el mapa", async () => {
    for (const flow of USES) assert.ok((await consults(flow, { nearness: true, zone: true, fare: true }, "sombra", false)).n > 0, flow);
  });
  if (!ENGINE_READS_GEO_SWITCHES) {
    console.log("\nEl motor de esta rama todavía no lee los tres interruptores (llegan con el frente A): cada uso por separado se prueba con las dos ramas integradas.");
    console.log(`\n${passed} ok, ${failures.length} con error`);
    if (failures.length > 0) process.exit(1);
    return;
  }
  for (const nearness of BOOL) for (const zone of BOOL) for (const fare of BOOL) {
    const uses: GeoUses = { nearness, zone, fare };
    const label = USES.filter((u) => uses[u]).join(" + ") || "ninguno";
    await test(`prendido: ${label} → cada recorrido consulta el mapa solo si su uso está prendido`, async () => {
      for (const flow of USES) {
        const r = await consults(flow, uses);
        assert.equal(r.failed, false, `${flow}: el turno no tiene que terminar en un fallo`);
        if (uses[flow]) assert.ok(r.n > 0, `${flow} prendido: tiene que consultar el mapa`);
        else assert.equal(r.n, 0, `${flow} apagado: ${r.n} consultas al mapa`);
      }
    });
  }
  await test("los interruptores de un modo no valen para otro", async () => {
    // En sombra todo apagado y en los otros modos todo prendido: en sombra no sale nada.
    for (const flow of USES) assert.equal((await consults(flow, { nearness: false, zone: false, fare: false }, "sombra")).n, 0);
    for (const flow of USES) assert.ok((await consults(flow, { nearness: true, zone: true, fare: true }, "respuestas")).n > 0);
  });
  console.log(`\n${passed} ok, ${failures.length} con error`);
  if (failures.length > 0) process.exit(1);
}
void main();
