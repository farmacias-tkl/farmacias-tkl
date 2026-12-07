/**
 * El conjunto fijo de casos del simulador, como prueba: falla si un caso cambia de resultado.
 * Sin red y sin base. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/sim/cases.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { TOPICS } from "../core/model";
import { CASES, DEFAULT_BASE, KNOWLEDGE } from "./cases";
import { compare, formatResult, simulate, type SimCase } from "./runner";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

const runCase = (k: SimCase) => simulate(k, KNOWLEDGE[k.knowledge ?? "muestra"](), { base: new Date(k.base ?? DEFAULT_BASE) });

for (const k of CASES) {
  test(`${k.group} · ${k.name}`, async () => {
    assert.deepEqual(compare(k.expect, await runCase(k)), []);
  });
}

test("los casos tienen nombres distintos y usan un conocimiento que existe", () => {
  assert.equal(new Set(CASES.map((k) => k.name)).size, CASES.length);
  for (const k of CASES) assert.ok(Object.hasOwn(KNOWLEDGE, k.knowledge ?? "muestra"), k.name);
  assert.ok(CASES.length >= 60);
});

test("el conjunto cubre todas las compuertas y todos los temas", () => {
  const gates = new Set(CASES.map((k) => k.expect.gate).filter((g) => typeof g === "number"));
  for (let gate = 1; gate <= 15; gate++) assert.ok(gates.has(gate), `falta un caso de la compuerta ${gate}`);
  const topics = new Set(CASES.map((k) => k.expect.topic));
  for (const topic of TOPICS) assert.ok(topics.has(topic), `falta un caso del tema ${topic}`);
});

test("un caso que cambia de resultado se detecta, campo por campo", async () => {
  const k = CASES.find((x) => x.name === "horarios-de-hoy")!;
  const result = await runCase(k);
  const diffs = (expect: Partial<SimCase["expect"]>) => compare({ ...k.expect, ...expect }, result).length;
  assert.equal(diffs({}), 0);
  assert.equal(diffs({ action: "derive" }), 1);
  assert.equal(diffs({ reason: "NO_BRANCH" }), 1);
  assert.equal(diffs({ gate: 9 }), 1);
  assert.equal(diffs({ topic: "promociones" }), 1);
  assert.equal(diffs({ cites: ["horarios/no-existe/2"] }), 1);
  assert.equal(diffs({ textIncludes: ["09:00 a 13:00"] }), 1);
  assert.equal(diffs({ noText: true }), 1);
  assert.equal(diffs({ forbidden: ["08:00"] }), 1);
  // Lo prohibido se busca también en las claves citadas.
  assert.equal(diffs({ forbidden: ["suc-inventada-a/2"] }), 1);
  assert.equal(diffs({ modelCalls: 0 }), 1);
  assert.equal(diffs({ modelNeverSees: ["cierran hoy"] }), 1);
  assert.equal(diffs({ replaced: { DNI: 1 } }), 1);
  assert.equal(diffs({ summary: { items: [] } }), 1);
  // Y en el resumen de un pedido.
  const order = CASES.find((x) => x.name === "pedido-por-el-menu-dos-productos")!;
  const summary = await runCase(order);
  assert.equal(compare({ ...order.expect, summary: "none" }, summary).length, 1);
  assert.equal(compare({ ...order.expect, summary: { items: ["ibuprofeno | tres", "crema hidratante | una"] } }, summary).length, 1);
  assert.equal(compare({ ...order.expect, summary: { reason: "NO_ORDER" } }, summary).length, 1);
  assert.equal(compare({ ...order.expect, summary: { items: ["ibuprofeno | dos", "crema hidratante | una"], noteIncludes: ["no está en la nota"] } }, summary).length, 1);
  assert.equal(compare({ ...order.expect, forbidden: ["crema hidratante"] }, summary).length, 1);
});

test("los datos que reemplazó el filtro se ven también cuando solo corrió el resumen", async () => {
  const k = CASES.find((x) => x.name === "pedido-con-cobertura-contestada-en-el-menu")!;
  const result = await runCase(k);
  assert.equal(result.decision.replaced, null);
  assert.ok(formatResult(result, { showModelInput: false, showNote: false }).join(" | ").includes("COBERTURA 1"));
  assert.equal(compare({ ...k.expect, replaced: { COBERTURA: 1 } }, result).length, 0);
  assert.equal(compare({ ...k.expect, replaced: { COBERTURA: 0 } }, result).length, 1);
});

test("la nota del resumen se muestra solo si se pide; sin conocimiento, se avisa que no se pudo escribir", async () => {
  const k = CASES.find((x) => x.name === "pedido-por-el-menu-dos-productos")!;
  const result = await runCase(k);
  const quiet = formatResult(result, { showModelInput: false, showNote: false }).join(" | ");
  assert.ok(!quiet.includes("crema hidratante") && quiet.includes("2 ítems"));
  assert.ok(formatResult(result, { showModelInput: false, showNote: true }).join(" | ").includes("crema hidratante"));
  const bare = await simulate(k, KNOWLEDGE.ninguno(), { base: new Date(DEFAULT_BASE) });
  assert.ok(formatResult(bare, { showModelInput: false, showNote: true }).join(" | ").includes("sin conocimiento cargado"));
});

test("la foto no comparte listas con quien la pidió: un cambio posterior no entra a mitad de la simulación", async () => {
  const k = CASES.find((x) => x.name === "pedido-por-el-menu-dos-productos")!;
  const labels: string[] = [];
  const running = simulate({ ...k, state: { ...k.state, labels } }, KNOWLEDGE.muestra(), { base: new Date(DEFAULT_BASE) });
  labels.push("ia_pausa");
  const result = await running;
  assert.deepEqual([result.decision.reason, result.summary?.ok], ["ORDER_FLOW_CLOSED", true]);
});

test("lo que se muestra no trae el texto del cliente, salvo que se pida lo que recibió el modelo", async () => {
  const k = CASES.find((x) => x.name === "consulta-sin-tema-claro")!;
  const result = await runCase(k);
  const quiet = formatResult(result, { showModelInput: false, showNote: false }).join(" | ");
  assert.ok(!quiet.includes("la tos") && quiet.includes("NO_CLEAR_TOPIC"));
  assert.ok(formatResult(result, { showModelInput: true, showNote: false }).join(" | ").includes("la tos"));
});

test("el simulador no usa la red ni el modelo real", async () => {
  const realFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = (async () => { networkCalls++; throw new Error("sin red en las pruebas"); }) as typeof fetch;
  // Que una clave cargada en el entorno no cambia nada lo comprueba la prueba de los modelos.
  try {
    for (const k of CASES) await runCase(k);
    assert.equal(networkCalls, 0);
  } finally { globalThis.fetch = realFetch; }
  // Y en el código: ni el motor, ni los casos, ni el script importan el adaptador del modelo real, la base o el canal.
  const root = path.resolve(__dirname, "../../../..");
  for (const file of ["src/lib/agent/sim/runner.ts", "src/lib/agent/sim/cases.ts", "scripts/agente-simulador.ts"]) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(imports.length > 0, file);
    for (const spec of imports) {
      assert.ok(!/anthropic|prisma|@\/lib\/db|call-center|emozion|node:https?|node:net|undici|axios/i.test(spec), `${file} importa ${spec}`);
    }
    assert.ok(!/process\.env|fetch\(/.test(source), `${file} lee el entorno o llama a la red`);
  }
});

Promise.all(pending).then(() => {
  console.log(`\nagent/sim/cases: ${passed} ok, ${failures.length} fail`);
  if (failures.length > 0) process.exit(1);
});
