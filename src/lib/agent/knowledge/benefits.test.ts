/**
 * La hoja "Descuentos y beneficios" (17/12): opcional, una fila por beneficio y rubro. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/knowledge/benefits.test.ts
 */
import assert from "node:assert/strict";
import { BRANCH_A, BRANCH_B, BRANCH_DEPOSITO, sampleContent } from "./fixture";
import { contentHash, parseKnowledgeContent, type KnowledgeContent } from "./schema";
import { knowledgeSource } from "./source";
import * as XLSX from "xlsx";
import { formatIssue, importWorkbook } from "./workbook";
import { INPUT, add, build, filled, templateTables, type Tables } from "./workbook-fixture";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
const SHEET = "Descuentos y beneficios";
type Row = KnowledgeContent["beneficios"][number];
const row = (o: Partial<Row> = {}): Row => ({
  beneficio: "Billetera Inventada", alias: [], obraSocialId: null, dias: [1], rubro: "medicamentos", noIncluye: [], porcentaje: "20", importe: null, minimo: null, unoPorCompra: false,
  valeEn: ["mostrador"], seSumaA: [], noSeSumaA: ["promociones"], sucursales: [], desde: null, hasta: null, ...o,
});
const errors = (rows: unknown[], change: (c: KnowledgeContent) => void = () => undefined) => { const c = sampleContent(); change(c); (c as unknown as { beneficios: unknown[] }).beneficios = rows; const r = parseKnowledgeContent(c); return r.ok ? [] : r.errors; };
const INSURER = sampleContent().obrasSociales[0];

test("una fila: un porcentaje o un importe, y lo demás de listas cerradas", () => {
  assert.deepEqual(errors([row(), row({ beneficio: "Cupones Imaginarios", dias: [], rubro: "toda_la_compra", porcentaje: null, importe: "2000", minimo: "20000", unoPorCompra: true, valeEn: ["mostrador", "envio"], seSumaA: ["obra_social", "efectivo"] })]), []);
  assert.match(errors([row({ importe: "2000" })]).join(" | "), /beneficios\.0\.importe/);
  assert.match(errors([row({ porcentaje: null })]).join(" | "), /beneficios\.0\.porcentaje/);
  assert.match(errors([row({ rubro: "juguetes" as never })]).join(" | "), /beneficios\.0\.rubro/);
  assert.match(errors([row({ valeEn: [] })]).join(" | "), /beneficios\.0\.valeEn/);
  assert.match(errors([row({ seSumaA: ["promociones"] })]).join(" | "), /beneficios\.0\.seSumaA/);
  assert.match(errors([row({ desde: "2026-12-31", hasta: "2026-12-01" })]).join(" | "), /beneficios\.0\.desde/);
  assert.match(errors([row({ noIncluye: ["medicamentos"] })]).join(" | "), /beneficios\.0\.noIncluye/);
});
test("lo que tiene que coincidir con el resto de la planilla", () => {
  assert.match(errors([row({ obraSocialId: "os-no-existe" })]).join(" | "), /beneficios\.0\.obraSocialId/);
  assert.match(errors([row({ sucursales: ["suc-no-existe"] })]).join(" | "), /beneficios\.0\.sucursales/);
  assert.match(errors([row({ sucursales: [BRANCH_DEPOSITO] })]).join(" | "), /beneficios\.0\.sucursales/);
  // El nombre de una obra social, sin su identificador, se confundiría con ella. Con el identificador, no es un error.
  assert.match(errors([row({ beneficio: INSURER.nombre })]).join(" | "), /beneficios\.0\.beneficio/);
  assert.deepEqual(errors([row({ beneficio: INSURER.nombre, obraSocialId: INSURER.id })]), []);
  assert.match(errors([row(), row({ beneficio: "Otro Inventado", alias: ["billetera inventada"] })]).join(" | "), /beneficios\.1\.alias/);
});
test("las filas de un mismo beneficio: otro rubro, o el mismo rubro en otras sucursales", () => {
  assert.deepEqual(errors([row(), row({ rubro: "perfumeria_masiva", porcentaje: "10" })]), []);
  assert.deepEqual(errors([row({ sucursales: [BRANCH_A] }), row({ porcentaje: "15", sucursales: [BRANCH_B] })]), []);
  assert.match(errors([row(), row({ porcentaje: "15" })]).join(" | "), /beneficios\.1\.sucursales/);
  assert.match(errors([row({ sucursales: [BRANCH_A] }), row({ porcentaje: "15", sucursales: [BRANCH_A, BRANCH_B] })]).join(" | "), /beneficios\.1\.sucursales/);
  assert.match(errors([row(), row({ rubro: "perfumeria_masiva", dias: [2] })]).join(" | "), /beneficios\.1\.dias/);
  assert.match(errors([row(), row({ rubro: "perfumeria_masiva", valeEn: ["mostrador", "envio"] })]).join(" | "), /beneficios\.1\.valeEn/);
});
test("revisión 17/12: el mismo rubro en tres filas se mira contra todas las anteriores", () => {
  const third = (c: KnowledgeContent) => { c.sucursales.push({ ...c.sucursales.find((s) => s.branchId === BRANCH_A)!, branchId: "suc-inventada-c" }); c.promocionesPorSucursal.push({ ...c.promocionesPorSucursal.find((s) => s.branchId === BRANCH_A)!, branchId: "suc-inventada-c" }); };
  const three = (last: string[]) => [row({ sucursales: [BRANCH_A] }), row({ porcentaje: "15", sucursales: [BRANCH_B] }), row({ porcentaje: "10", sucursales: last })];
  assert.deepEqual(errors(three(["suc-inventada-c"]), third), []);
  assert.match(errors(three([BRANCH_B, "suc-inventada-c"]), third).join(" | "), /beneficios\.2\.sucursales/);
});
test("una versión guardada sin la sección se lee igual, y su huella no cambia", () => {
  const before = sampleContent() as unknown as Record<string, unknown>;
  delete before.beneficios;
  const r = parseKnowledgeContent(before);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(contentHash(r.content), contentHash(sampleContent()));
  assert.deepEqual(knowledgeSource(sampleContent(), 1).benefits!(new Date("2026-12-15T15:00:00.000Z")), []);
});
test("el conocimiento junta las filas de cada beneficio, y deja afuera el que no está vigente", () => {
  const c = sampleContent();
  c.beneficios = [
    row({ alias: ["Billetera"], obraSocialId: null }), row({ rubro: "perfumeria_masiva", porcentaje: "10", noIncluye: ["dermocosmetica"], alias: ["BI"] }),
    row({ beneficio: "Vencido Inventado", hasta: "2026-12-01" }), row({ beneficio: "Futuro Inventado", desde: "2027-01-01" }), row({ beneficio: "Con Fecha Inventado", desde: "2026-12-01", hasta: "2026-12-31" }),
  ];
  const got = knowledgeSource(c, 1).benefits!(new Date("2026-12-15T15:00:00.000Z"));
  assert.deepEqual(got.map((b) => [b.name, b.rows.length, b.until]), [["Billetera Inventada", 2, null], ["Con Fecha Inventado", 1, "2026-12-31"]]);
  assert.deepEqual(got[0], {
    name: "Billetera Inventada", aliases: ["Billetera", "BI"], insurerId: null, days: [1], places: ["mostrador"], adds: [], notAdds: ["promociones"], until: null,
    rows: [{ category: "medicamentos", percent: "20", amount: null, excludes: [], minimum: null, onePerPurchase: false, branchIds: [] }, { category: "perfumeria_masiva", percent: "10", amount: null, excludes: ["dermocosmetica"], minimum: null, onePerPurchase: false, branchIds: [] }],
  });
});
test("planilla: la hoja viene vacía en la modelo, se importa, y la planilla de antes se importa igual", () => {
  assert.deepEqual(templateTables()[SHEET], [["beneficio", "alias", "obra social", "días", "rubro", "no incluye", "descuento", "mínimo a cargo del cliente", "uno por compra", "dónde vale", "se suma a", "no se suma a", "sucursales", "desde", "hasta"]]);
  const t = filled();
  add(t, SHEET, { beneficio: "Billetera Inventada", alias: "Billetera, BI", "días": "Lunes", rubro: "Medicamentos", descuento: "20%", "dónde vale": "mostrador", "no se suma a": "obra social, efectivo, promociones", sucursales: "todas menos Sucursal Inventada B" });
  add(t, SHEET, { beneficio: "Club Inventado", "días": "viernes", rubro: "perfumería masiva", "no incluye": "dermocosmética", descuento: 0.1, "dónde vale": "sucursal", sucursales: BRANCH_A });
  add(t, SHEET, { beneficio: "Cupones Imaginarios", rubro: "toda la compra", descuento: "$ 2.000", "mínimo a cargo del cliente": 20000, "uno por compra": "sí", "dónde vale": "mostrador, envío", "se suma a": "obra social, efectivo", "no se suma a": "promociones", desde: "01/12/2026", hasta: "31/12/2026" });
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (!r.ok) return;
  assert.deepEqual(r.content.beneficios, [
    row({ alias: ["Billetera", "BI"], noSeSumaA: ["obra_social", "efectivo", "promociones"], sucursales: [BRANCH_A] }),
    row({ beneficio: "Club Inventado", dias: [5], rubro: "perfumeria_masiva", noIncluye: ["dermocosmetica"], porcentaje: "10", noSeSumaA: [], sucursales: [BRANCH_A] }),
    row({ beneficio: "Cupones Imaginarios", dias: [], rubro: "toda_la_compra", porcentaje: null, importe: "2000", minimo: "20000", unoPorCompra: true, valeEn: ["mostrador", "envio"], seSumaA: ["obra_social", "efectivo"], desde: "2026-12-01", hasta: "2026-12-31" }),
  ]);
  const issue = (values: Parameters<typeof add>[2], column: string) => {
    const bad = filled();
    add(bad, SHEET, { beneficio: "Billetera Inventada", rubro: "medicamentos", descuento: "20%", "dónde vale": "mostrador", ...values });
    const out = run(bad);
    assert.ok(!out.ok && out.issues.some((i) => formatIssue(i).includes(`columna "${column}"`)), out.ok ? `sin error en ${column}` : out.issues.map(formatIssue).join(" | "));
  };
  issue({ descuento: 20 }, "descuento");
  // Sacar todas las sucursales no es "todas".
  issue({ sucursales: "todas menos Sucursal Inventada A y Sucursal Inventada B" }, "sucursales");
  issue({ descuento: "mucho" }, "descuento");
  issue({ "días": "a veces" }, "días");
  issue({ rubro: "juguetes" }, "rubro");
  issue({ "dónde vale": "en la luna" }, "dónde vale");
  issue({ "no se suma a": "nada" }, "no se suma a");
  issue({ sucursales: "Sucursal Que No Existe" }, "sucursales");
  issue({ "obra social": "os-no-existe" }, "obra social");
  // Un importe de centavos con formato de moneda no es un porcentaje.
  const cents = filled();
  add(cents, SHEET, { beneficio: "Billetera Inventada", rubro: "medicamentos", descuento: 0.5, "dónde vale": "mostrador" });
  const wb = XLSX.read(build(cents), { type: "buffer" });
  wb.Sheets[SHEET][XLSX.utils.encode_cell({ r: 1, c: cents[SHEET][0].indexOf("descuento") })].z = '"$"#,##0.00';
  const out = importWorkbook(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }), INPUT);
  assert.ok(!out.ok && out.issues.some((i) => formatIssue(i).includes('columna "descuento"')), out.ok ? "50 centavos pasó por 50%" : out.issues.map(formatIssue).join(" | "));
  const old = filled();
  delete old[SHEET];
  assert.equal(run(old).ok, true);
});
function run(t: Tables) { return importWorkbook(build(t), INPUT); }

console.log(`\nagent/knowledge/benefits: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
