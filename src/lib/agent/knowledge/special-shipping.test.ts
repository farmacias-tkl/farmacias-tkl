/**
 * La hoja "Envíos en días especiales" (17/12): opcional, una fila por fecha. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/knowledge/special-shipping.test.ts
 */
import assert from "node:assert/strict";
import { sampleContent } from "./fixture";
import { contentHash, parseKnowledgeContent, type KnowledgeContent } from "./schema";
import { knowledgeSource } from "./source";
import { formatIssue, importWorkbook } from "./workbook";
import { INPUT, add, build, filled, templateTables, type Tables } from "./workbook-fixture";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
const SHEET = "Envíos en días especiales";
const run = (t: Tables) => importWorkbook(build(t), INPUT);
const errors = (rows: unknown[]) => { const c = sampleContent(); (c as unknown as { enviosDiasEspeciales: unknown[] }).enviosDiasEspeciales = rows; const r = parseKnowledgeContent(c); return r.ok ? [] : r.errors; };

test("una fila dice hasta qué hora se entrega, o que no hay envíos: una de las dos", () => {
  assert.deepEqual(errors([{ fecha: "2026-12-24", hasta: "14:00", sinEnvios: false }, { fecha: "2026-12-26", hasta: null, sinEnvios: true }]), []);
  assert.match(errors([{ fecha: "2026-12-24", hasta: null, sinEnvios: false }]).join(" | "), /enviosDiasEspeciales\.0/);
  assert.match(errors([{ fecha: "2026-12-24", hasta: "14:00", sinEnvios: true }]).join(" | "), /enviosDiasEspeciales\.0/);
  assert.match(errors([{ fecha: "2026-12-24", hasta: "25:00", sinEnvios: false }]).join(" | "), /enviosDiasEspeciales\.0\.hasta/);
  assert.match(errors([{ fecha: "2026-12-24", hasta: "14:00", sinEnvios: false }, { fecha: "2026-12-24", hasta: null, sinEnvios: true }]).join(" | "), /enviosDiasEspeciales\.1\.fecha/);
});
test("una versión guardada sin la sección se lee igual, y su huella no cambia", () => {
  const before = sampleContent() as unknown as Record<string, unknown>;
  delete before.enviosDiasEspeciales;
  const r = parseKnowledgeContent(before);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(contentHash(r.content), contentHash(sampleContent()));
  assert.deepEqual(knowledgeSource(sampleContent(), 1).specialShippingDays!(), []);
});
test("el conocimiento las da en orden", () => {
  const c = sampleContent() as KnowledgeContent;
  c.enviosDiasEspeciales = [{ fecha: "2026-12-31", hasta: "13:30", sinEnvios: false }, { fecha: "2026-12-24", hasta: "14:00", sinEnvios: false }, { fecha: "2026-12-26", hasta: null, sinEnvios: true }];
  assert.deepEqual(knowledgeSource(c, 1).specialShippingDays!().map((d) => [d.date, d.until]), [["2026-12-24", "14:00"], ["2026-12-26", null], ["2026-12-31", "13:30"]]);
});
test("planilla: la hoja viene vacía en la modelo, se importa, y la planilla de antes se importa igual", () => {
  assert.deepEqual(templateTables()[SHEET], [["fecha", "se entrega hasta", "sin envíos"]]);
  const t = filled();
  add(t, SHEET, { fecha: "24/12/2026", "se entrega hasta": "14:00" });
  add(t, SHEET, { fecha: "31/12/2026", "se entrega hasta": 0.5625, "sin envíos": "no" });
  add(t, SHEET, { fecha: "26/12/2026", "sin envíos": "sí" });
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (!r.ok) return;
  assert.deepEqual(r.content.enviosDiasEspeciales, [{ fecha: "2026-12-24", hasta: "14:00", sinEnvios: false }, { fecha: "2026-12-31", hasta: "13:30", sinEnvios: false }, { fecha: "2026-12-26", hasta: null, sinEnvios: true }]);
  const issue = (row: Parameters<typeof add>[2], column: string) => {
    const bad = filled();
    add(bad, SHEET, row);
    const out = run(bad);
    assert.ok(!out.ok && out.issues.some((i) => formatIssue(i).includes(`columna "${column}"`)), out.ok ? `sin error en ${column}` : out.issues.map(formatIssue).join(" | "));
  };
  issue({ fecha: "24/12/2026" }, "se entrega hasta");
  issue({ fecha: "24/12/2026", "se entrega hasta": "14:00", "sin envíos": "sí" }, "se entrega hasta");
  issue({ fecha: "24/12/2026", "se entrega hasta": "a la tarde" }, "se entrega hasta");
  issue({ "se entrega hasta": "14:00" }, "fecha");
  const old = filled();
  delete old[SHEET];
  assert.equal(run(old).ok, true);
});

console.log(`\nagent/knowledge/special-shipping: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
