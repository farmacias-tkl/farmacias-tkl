/**
 * Navegación del Call Center. PURO.
 *
 *   npx tsx src/lib/call-center/nav.test.ts
 */
import assert from "node:assert/strict";
import type { UserRole } from "@prisma/client";
import { activeAgentTab, activeSection, agentTabsFor, callCenterSections } from "./nav";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const keys = (role: UserRole, callCenterAccess = false) => callCenterSections({ role, callCenterAccess }).map((s) => s.key);

test("Dirección, Administrador y Supervisión ven las tres secciones", () => {
  for (const role of ["OWNER", "ADMIN", "SUPERVISOR"] as const) {
    assert.deepEqual(keys(role), ["bandeja", "metricas", "agente"], role);
    assert.deepEqual(agentTabsFor({ role }).map((t) => t.key), ["conocimiento", "probar", "evaluacion", "prueba-de-fuga", "consumo", "operacion"], role);
    assert.equal(agentTabsFor({ role }).find((t) => t.key === "evaluacion")?.href, "/call-center/agente/evaluacion", role);
  }
});

test("quien entra solo por el flag ve la bandeja y nada más", () => {
  for (const role of ["HR", "BRANCH_MANAGER", "MAINTENANCE"] as const) {
    assert.deepEqual(keys(role, true), ["bandeja"], role);
    assert.deepEqual(agentTabsFor({ role, callCenterAccess: true }), [], role);
  }
});

test("sin acceso al Call Center no se ofrece nada", () => {
  for (const role of ["HR", "BRANCH_MANAGER", "MAINTENANCE"] as const) assert.deepEqual(keys(role, false), [], role);
  assert.deepEqual(callCenterSections(null), []);
  assert.deepEqual(callCenterSections(undefined), []);
  assert.deepEqual(agentTabsFor(null), []);
});

test("Dirección ve todo lo que ve cualquier otro rol", () => {
  const owner = new Set(keys("OWNER"));
  for (const role of ["ADMIN", "SUPERVISOR", "HR", "BRANCH_MANAGER", "MAINTENANCE"] as const) {
    for (const k of keys(role, true)) assert.ok(owner.has(k), `${role}: ${k}`);
  }
});

test("Agente IA lleva a la primera subpestaña permitida", () => {
  const agente = callCenterSections({ role: "SUPERVISOR" }).find((s) => s.key === "agente");
  assert.equal(agente?.href, "/call-center/agente/conocimiento");
});

test("sección de cada ruta", () => {
  assert.equal(activeSection("/call-center"), "bandeja");
  assert.equal(activeSection("/call-center/clx123abc"), "bandeja");
  assert.equal(activeSection("/call-center/metricas"), "metricas");
  assert.equal(activeSection("/call-center/metricas/configuracion"), "metricas");
  assert.equal(activeSection("/call-center/agente/probar"), "agente");
  // Un id de conversación que empieza igual no es la sección.
  assert.equal(activeSection("/call-center/metricas2"), "bandeja");
  assert.equal(activeSection("/call-center/agentes"), "bandeja");
});

test("subpestaña del agente de cada ruta", () => {
  assert.equal(activeAgentTab("/call-center/agente/conocimiento"), "conocimiento");
  assert.equal(activeAgentTab("/call-center/agente/prueba-de-fuga/abc123/4"), "prueba-de-fuga");
  assert.equal(activeAgentTab("/call-center/agente/probar"), "probar");
  assert.equal(activeAgentTab("/call-center/agente/consumo"), "consumo");
  assert.equal(activeAgentTab("/call-center/agente/operacion"), "operacion");
  assert.equal(activeAgentTab("/call-center/agente/evaluacion"), "evaluacion");
  assert.equal(activeAgentTab("/call-center/agente/evaluacion/abc123/caso-1"), "evaluacion");
  assert.equal(activeAgentTab("/call-center/agente"), null);
  assert.equal(activeAgentTab("/call-center"), null);
});

console.log(`\n${passed} pasaron, ${failures.length} fallaron`);
if (failures.length) process.exit(1);
