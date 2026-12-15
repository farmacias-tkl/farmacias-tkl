/**
 * Lo que la planilla le da a la geolocalización (15/12): las coordenadas de cada sucursal y las
 * zonas de envío. PURO. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/knowledge/geo-knowledge.test.ts
 */
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { BRANCH_A, BRANCH_B, BRANCH_DEPOSITO, sampleContent } from "./fixture";
import { contentHash, parseKnowledgeContent, type KnowledgeContent } from "./schema";
import { knowledgeSource } from "./source";
import { formatIssue, importWorkbook } from "./workbook";
import { A, B, INPUT, add, build, filled, set, templateTables, type Tables } from "./workbook-fixture";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
const run = (t: Tables) => importWorkbook(build(t), INPUT);
const errors = (change: (c: KnowledgeContent) => void) => { const c = sampleContent(); change(c); const r = parseKnowledgeContent(c); return r.ok ? [] : r.errors; };
const DIR = "Direcciones", ZONES = "Zonas de envío";
const A_POINT = { latitud: -34.6, longitud: -58.4 }, B_POINT = { latitud: -34.55, longitud: -58.5 };
function located(c: KnowledgeContent) {
  c.sucursales = c.sucursales.map((s) => (s.branchId === BRANCH_A ? { ...s, ...A_POINT } : s.branchId === BRANCH_B ? { ...s, ...B_POINT } : s));
}

test("coordenadas: opcionales, van las dos o ninguna, y dentro del área que se atiende", () => {
  assert.deepEqual(errors(located), []);
  assert.match(errors((c) => { c.sucursales[0] = { ...c.sucursales[0], latitud: -34.6 }; }).join(" | "), /sucursales\.0\.longitud/);
  assert.match(errors((c) => { c.sucursales[0] = { ...c.sucursales[0], latitud: 34.6, longitud: -58.4 }; }).join(" | "), /sucursales\.0\.latitud/);
  assert.match(errors((c) => { c.sucursales[0] = { ...c.sucursales[0], latitud: -34.6, longitud: 58.4 }; }).join(" | "), /sucursales\.0\.longitud/);
  const source = knowledgeSource((() => { const c = sampleContent(); located(c); return c; })(), 1);
  assert.deepEqual([source.branchPoint!(BRANCH_A), source.branchPoint!(BRANCH_B), source.branchPoint!(BRANCH_DEPOSITO)], [{ lat: -34.6, lng: -58.4 }, { lat: -34.55, lng: -58.5 }, null]);
  // Una versión guardada sin coordenadas sigue teniendo su huella.
  assert.equal(knowledgeSource(sampleContent(), 1).branchPoint!(BRANCH_A), null);
});

test("zonas de envío: sucursal de salida con coordenadas, localidades sin repetir entre zonas, tarifas completas o ninguna", () => {
  const zone = (extra: Record<string, unknown> = {}) => ({ zona: "Capital", branchId: BRANCH_A, localidades: ["CABA"], limiteKm: "5", importeHasta: "6000", importeMas: "8000", ...extra });
  const withZones = (...zones: unknown[]) => (c: KnowledgeContent) => { located(c); (c as unknown as { zonasEnvio: unknown[] }).zonasEnvio = zones; };
  assert.deepEqual(errors(withZones(zone(), zone({ zona: "Villa Ficticia", branchId: BRANCH_B, localidades: ["Villa Ficticia", "Partido Inventado"], limiteKm: null, importeHasta: null, importeMas: null }))), []);
  assert.match(errors(withZones(zone({ importeMas: null }))).join(" | "), /zonasEnvio\.0/);
  assert.match(errors(withZones(zone({ branchId: "suc-no-existe" }))).join(" | "), /zonasEnvio\.0\.branchId/);
  assert.match(errors(withZones(zone({ branchId: BRANCH_DEPOSITO }))).join(" | "), /zonasEnvio\.0\.branchId/);
  assert.match(errors(withZones(zone(), zone({ zona: "capital" }))).join(" | "), /zonasEnvio\.1\.zona/);
  assert.match(errors(withZones(zone(), zone({ zona: "Otra", localidades: ["Capital Federal"] }))).join(" | "), /zonasEnvio\.1\.localidades/);
  // Una localidad que no sirve para reconocer la zona.
  assert.match(errors(withZones(zone({ localidades: ["Buenos Aires"] }))).join(" | "), /zonasEnvio\.0\.localidades/);
  assert.match(errors(withZones(zone({ localidades: ["CABA", "---"] }))).join(" | "), /zonasEnvio\.0\.localidades/);
  // Sin coordenadas en la sucursal de salida no se puede medir.
  assert.match(errors((c) => { (c as unknown as { zonasEnvio: unknown[] }).zonasEnvio = [zone()]; }).join(" | "), /zonasEnvio\.0\.branchId/);
  const c = sampleContent();
  withZones(zone(), zone({ zona: "Villa Ficticia", branchId: BRANCH_B, localidades: ["Villa Ficticia"], limiteKm: null, importeHasta: null, importeMas: null }))(c);
  c.envios.push({ regla: "margen_de_duda_km", valor: "0,7", texto: null });
  const source = knowledgeSource(c, 1);
  assert.deepEqual(source.deliveryZones!(), [
    { name: "Capital", originBranchId: BRANCH_A, localities: ["CABA"], fare: { limitKm: 5, upTo: 6000, beyond: 8000 } },
    { name: "Villa Ficticia", originBranchId: BRANCH_B, localities: ["Villa Ficticia"], fare: null },
  ]);
  assert.equal(source.deliveryDoubtKm!(), 0.7);
  assert.equal(knowledgeSource(sampleContent(), 1).deliveryDoubtKm!(), 0.5);
  assert.deepEqual(knowledgeSource(sampleContent(), 1).deliveryZones!(), []);
});

test("planilla: columnas 'latitud' y 'longitud' en Direcciones y hoja 'Zonas de envío', vacías en la modelo; la planilla de antes se importa igual", () => {
  const template = templateTables();
  assert.ok(template[DIR][0].includes("latitud") && template[DIR][0].includes("longitud"));
  assert.deepEqual(template[ZONES], [["zona", "sucursal de salida", "localidades", "hasta km", "importe hasta", "importe más"]]);
  const t = filled();
  set(t, DIR, A, { latitud: "-34,6", longitud: -58.4 });
  set(t, DIR, B, { latitud: "-34.55", longitud: "-58.5" });
  add(t, ZONES, { zona: "Capital", "sucursal de salida": A["sucursal id"], localidades: "CABA, Capital Federal", "hasta km": 5, "importe hasta": 6000, "importe más": 8000 });
  add(t, ZONES, { zona: "Villa Ficticia", "sucursal de salida": "Sucursal Inventada B", localidades: "Villa Ficticia" });
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (!r.ok) return;
  assert.deepEqual(r.content.sucursales.filter((s) => s.branchId === BRANCH_A).map((s) => [s.latitud, s.longitud]), [[-34.6, -58.4]]);
  assert.deepEqual(r.content.zonasEnvio, [
    { zona: "Capital", branchId: BRANCH_A, localidades: ["CABA", "Capital Federal"], limiteKm: "5", importeHasta: "6000", importeMas: "8000" },
    { zona: "Villa Ficticia", branchId: BRANCH_B, localidades: ["Villa Ficticia"], limiteKm: null, importeHasta: null, importeMas: null },
  ]);
  // Errores en su celda.
  const issue = (change: (t: Tables) => void, column: string) => {
    const bad = filled();
    change(bad);
    const out = run(bad);
    assert.ok(!out.ok && out.issues.some((i) => formatIssue(i).includes(`columna "${column}"`)), out.ok ? `sin error en ${column}` : out.issues.map(formatIssue).join(" | "));
  };
  issue((bad) => { set(bad, DIR, A, { latitud: "al norte", longitud: -58.4 }); }, "latitud");
  issue((bad) => { set(bad, DIR, A, { latitud: -34.6 }); }, "longitud");
  issue((bad) => { set(bad, DIR, A, { latitud: -34.6, longitud: -58.4 }); add(bad, ZONES, { zona: "Capital", "sucursal de salida": "Sucursal Que No Existe", localidades: "CABA" }); }, "sucursal de salida");
  issue((bad) => { set(bad, DIR, A, { latitud: -34.6, longitud: -58.4 }); add(bad, ZONES, { zona: "Capital", "sucursal de salida": A["sucursal id"], localidades: "" }); }, "localidades");
  // Sin las columnas ni la hoja, como una planilla descargada antes.
  const old = filled();
  const drop = ["latitud", "longitud"].map((name) => old[DIR][0].indexOf(name));
  old[DIR] = old[DIR].map((cells) => cells.filter((_, i) => !drop.includes(i)));
  delete old[ZONES];
  const before = run(old);
  assert.equal(before.ok && contentHash(before.content) === contentHash(sampleContent()), true, before.ok ? "cambió la huella" : before.issues.map(formatIssue).join(" | "));
});

test("planilla: las coordenadas se leen enteras aunque Excel las muestre con un decimal", () => {
  const t = filled();
  const row = set(t, DIR, A, { latitud: -34.60372, longitud: -58.38161 });
  const wb = XLSX.read(build(t), { type: "buffer" });
  for (const column of ["latitud", "longitud"]) wb.Sheets[DIR][XLSX.utils.encode_cell({ r: row - 1, c: t[DIR][0].indexOf(column) })].z = "0.0";
  const r = importWorkbook(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer, INPUT);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (r.ok) assert.deepEqual(r.content.sucursales.filter((x) => x.branchId === BRANCH_A).map((x) => [x.latitud, x.longitud]), [[-34.60372, -58.38161]]);
});

console.log(`\nagent/knowledge/geo-knowledge: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
