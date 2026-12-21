/**
 * La configuración del agente conectado a la operación. Sin red y sin base.
 *
 *   npx tsx src/lib/agent/runtime/config.test.ts
 */
import assert from "node:assert/strict";
import { DEFAULT_RUNTIME_CONFIG, EMOZION_ACCOUNT_ID, MIN_RETENTION_DAYS, effectiveMode, engineConfig, geoUsesOf, parseRuntimeConfig, retentionDaysOf, type RuntimeConfig } from "./config";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const valid = (over: Record<string, unknown> = {}) => ({ ...JSON.parse(JSON.stringify(DEFAULT_RUNTIME_CONFIG)), ...over });

test("la configuración inicial es válida y está apagada, sin temas, sin mapas y sin alcance", () => {
  const c = parseRuntimeConfig(DEFAULT_RUNTIME_CONFIG);
  assert.ok(c);
  assert.equal(c.mode, "apagado");
  assert.deepEqual(c.topics, []);
  assert.deepEqual(c.scopes, []);
  for (const m of ["sombra", "sugerencias", "respuestas"] as const) assert.deepEqual(c.geo[m], { nearness: false, zone: false, fare: false });
  assert.equal(c.retentionDays, 7);
});

test("lo que no tiene la forma exacta no es una configuración: ausente, de otra versión, con un campo de más o con un valor fuera de lista", () => {
  for (const bad of [
    null, undefined, "sombra", [], {}, valid({ v: 2 }), valid({ mode: "on" }), valid({ mode: "SOMBRA" }), valid({ topics: ["horarios", "inventado"] }), valid({ topics: "horarios" }),
    valid({ extra: true }), valid({ replyStyle: "otro" }), valid({ dailyCapMicroUsd: -1 }), valid({ dailyCapMicroUsd: 1.5 }), valid({ dailyCapMicroUsd: 50_000_001 }),
    valid({ maxAgeMinutes: 0 }), valid({ retentionDays: 31 }), valid({ retentionDays: 0 }), valid({ agentSenderId: "con espacio" }), valid({ geo: { sombra: { nearness: true, zone: false, fare: false } } }),
    valid({ geo: { ...DEFAULT_RUNTIME_CONFIG.geo, sombra: { nearness: "si", zone: false, fare: false } } }), valid({ scopes: [{ accountId: "22", inboxId: "53", channel: "fax" }] }),
    valid({ scopes: [{ accountId: "22", inboxId: "53", channel: "whatsapp", extra: 1 }] }), valid({ topics: ["horarios", "horarios"] }),
  ]) assert.equal(parseRuntimeConfig(bad), null, JSON.stringify(bad));
});

test("el alcance solo puede nombrar la cuenta que acepta la ingesta, y un inbox no puede figurar en dos canales", () => {
  assert.equal(EMOZION_ACCOUNT_ID, "22");
  assert.ok(parseRuntimeConfig(valid({ scopes: [{ accountId: "22", inboxId: "53", channel: "whatsapp" }, { accountId: "22", inboxId: "139", channel: "telegram" }] })));
  // Otra cuenta: una conversación de la 22 no se puede presentar como de la 99.
  assert.equal(parseRuntimeConfig(valid({ scopes: [{ accountId: "99", inboxId: "53", channel: "whatsapp" }] })), null);
  assert.equal(parseRuntimeConfig(valid({ scopes: [{ accountId: "22", inboxId: "53", channel: "whatsapp" }, { accountId: "22", inboxId: "53", channel: "telegram" }] })), null);
  assert.equal(parseRuntimeConfig(valid({ scopes: [{ accountId: "22", inboxId: "53", channel: "whatsapp" }, { accountId: "22", inboxId: "53", channel: "whatsapp" }] })), null);
});

test("cuánto se guarda el texto: lo que dice la configuración vigente; si no se puede leer o no hay ninguna, el plazo más corto, nunca uno más largo", () => {
  assert.equal(MIN_RETENTION_DAYS, 1);
  assert.equal(retentionDaysOf({ config: { ...DEFAULT_RUNTIME_CONFIG, retentionDays: 3 } }), 3);
  // La última versión guardada no tiene la forma de una configuración: no se sabe el plazo que eligió Dirección.
  assert.equal(retentionDaysOf({ config: null }), 1);
  assert.equal(retentionDaysOf(null), 1);
});

test("el modo que vale es el más bajo entre la variable del servidor y la configuración; sin configuración, apagado", () => {
  const c = (mode: RuntimeConfig["mode"]) => parseRuntimeConfig(valid({ mode }));
  assert.equal(effectiveMode("sombra", null), "apagado");
  assert.equal(effectiveMode("apagado", c("sombra")), "apagado");
  assert.equal(effectiveMode("sombra", c("apagado")), "apagado");
  assert.equal(effectiveMode("sombra", c("sombra")), "sombra");
  // La variable hoy admite hasta sombra: una configuración que pide publicar no publica.
  assert.equal(effectiveMode("sombra", c("sugerencias")), "sombra");
  assert.equal(effectiveMode("sombra", c("respuestas")), "sombra");
});

test("los mapas se configuran por modo, y cada uso por separado", () => {
  const c = parseRuntimeConfig(valid({ geo: { ...DEFAULT_RUNTIME_CONFIG.geo, sombra: { nearness: true, zone: false, fare: false } } }))!;
  assert.deepEqual(geoUsesOf(c, "sombra"), { nearness: true, zone: false, fare: false });
  assert.equal(geoUsesOf(c, "respuestas"), null);
  assert.equal(geoUsesOf(c, "apagado"), null);
});

test("con un motor que no lee los interruptores, una combinación parcial no arma el mapa: un uso apagado no puede consultar por otro recorrido", () => {
  for (const nearness of [false, true]) for (const zone of [false, true]) for (const fare of [false, true]) {
    const config = parseRuntimeConfig(valid({ mode: "sombra", geo: { ...DEFAULT_RUNTIME_CONFIG.geo, sombra: { nearness, zone, fare } } }))!;
    const all = nearness && zone && fare;
    // Los tres prendidos es lo único que ese motor puede cumplir: usa el mapa para todo.
    assert.deepEqual(geoUsesOf(config, "sombra", false), all ? { nearness, zone, fare } : null);
    assert.equal(engineConfig(config, "sombra", false).geolocation, all ? "georef" : undefined);
    // Con un motor que sí los lee, llega la combinación tal cual.
    assert.deepEqual(geoUsesOf(config, "sombra", true), nearness || zone || fare ? { nearness, zone, fare } : null);
  }
});

test("las ocho combinaciones de los tres interruptores llegan al motor tal cual, y las de otro modo no se mezclan", () => {
  const BOOL = [false, true];
  for (const nearness of BOOL) for (const zone of BOOL) for (const fare of BOOL) {
    const uses = { nearness, zone, fare };
    // En los otros modos, lo contrario: si se filtrara un modo en otro, se nota.
    const opposite = { nearness: !nearness, zone: !zone, fare: !fare };
    const c = parseRuntimeConfig(valid({ mode: "sombra", geo: { sombra: uses, sugerencias: opposite, respuestas: opposite } }))!;
    const e = engineConfig(c, "sombra");
    if (!nearness && !zone && !fare) {
      // Los tres apagados: el motor no recibe ningún servicio de mapas.
      assert.equal(e.geolocation, undefined); assert.equal(e.geoUses, undefined); assert.equal(geoUsesOf(c, "sombra"), null);
    } else {
      assert.equal(e.geolocation, "georef"); assert.deepEqual(e.geoUses, uses);
    }
    const other = engineConfig(c, "respuestas");
    if (nearness && zone && fare) assert.equal(other.geoUses, undefined); else assert.deepEqual(other.geoUses, opposite);
  }
});

test("el motor conectado recibe la marca de que un tema que no está habilitado no se redacta: en los tres modos (20/12)", () => {
  const c = parseRuntimeConfig(valid({ mode: "respuestas", topics: ["horarios"], scopes: [{ accountId: "22", inboxId: "53", channel: "whatsapp" }] }));
  assert.ok(c !== null);
  for (const mode of ["sombra", "sugerencias", "respuestas"] as const) {
    const e = engineConfig(c, mode) as unknown as { draftOnlyEnabledTopics?: boolean; enabledTopics: string[] };
    assert.deepEqual([e.draftOnlyEnabledTopics, e.enabledTopics], [true, ["horarios"]], mode);
  }
});

test("lo que recibe el motor: los temas habilitados, el alcance con el proveedor, y el servicio de mapas solo si algún uso está prendido", () => {
  const off = parseRuntimeConfig(valid({ mode: "sombra", topics: ["horarios", "sucursales"], scopes: [{ accountId: "22", inboxId: "53", channel: "whatsapp" }] }))!;
  const e = engineConfig(off, "sombra");
  assert.equal(e.mode, "reply");
  assert.deepEqual(e.enabledTopics, ["horarios", "sucursales"]);
  assert.deepEqual(e.scopes, [{ provider: "emozion", accountId: "22", inboxId: "53", channel: "whatsapp" }]);
  assert.equal(e.geolocation, undefined);
  assert.equal(e.geoUses, undefined);
  assert.equal(e.replyStyle, undefined);
  const on = parseRuntimeConfig(valid({ mode: "sombra", replyStyle: "redactado", geo: { ...DEFAULT_RUNTIME_CONFIG.geo, sombra: { nearness: true, zone: false, fare: false } } }))!;
  const g = engineConfig(on, "sombra");
  assert.equal(g.geolocation, "georef");
  assert.deepEqual(g.geoUses, { nearness: true, zone: false, fare: false });
  assert.equal(g.replyStyle, "redactado");
});

console.log(`\n${passed} ok, ${failures.length} con error`);
if (failures.length > 0) process.exit(1);
