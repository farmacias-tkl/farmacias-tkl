/**
 * Planilla modelo e importador. PURO. Todos los datos son inventados (ver fixture.ts).
 *
 *   npx tsx src/lib/agent/knowledge/workbook.test.ts
 */
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { BRANCH_A, BRANCH_B, sampleContent } from "./fixture";
import { contentHash, customerBranchNames, insurerKind } from "./schema";
import { buildSiafProposal } from "./obras-sociales-proposal";
import { SHEETS, SIAF_REST_SHEET, buildTemplateWorkbook, formatIssue, importWorkbook, monthBounds, specialDays, upcomingHolidays, workbookBranches, type WorkbookImport } from "./workbook";
import { XLSX_LIMITS, openXlsxSafely } from "./xlsx-safe";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

import { A, B, BRANCHES, INPUT, TODAY, add, build, filled, set, templateTables, type Cell, type Tables } from "./workbook-fixture";

const run = (t: Tables) => importWorkbook(build(t), INPUT);
function issuesOf(r: WorkbookImport): string[] {
  assert.equal(r.ok, false, "se esperaba un rechazo");
  return r.ok ? [] : r.issues.map(formatIssue);
}
/** Espera exactamente un error, en ese lugar. */
function expectIssue(t: Tables, sheet: string, row: number | null, column: string | null) {
  const r = run(t);
  assert.equal(r.ok, false, "se esperaba un rechazo");
  if (r.ok) return "";
  assert.equal(r.issues.length, 1, `errores: ${r.issues.map(formatIssue).join(" | ")}`);
  assert.deepEqual({ sheet: r.issues[0].sheet, row: r.issues[0].row, column: r.issues[0].column }, { sheet, row, column });
  return formatIssue(r.issues[0]);
}

test("las sucursales de una planilla se leen de su hoja de direcciones (para el simulador)", () => {
  const byId = (list: { id: string; name: string }[]) => [...list].sort((x, y) => x.id.localeCompare(y.id));
  assert.deepEqual(byId(workbookBranches(buildTemplateWorkbook(INPUT))!), byId(BRANCHES.map((b) => ({ id: b.id, name: b.name }))));
  // Una fila sin id o sin nombre no cuenta, y sin la hoja no hay respuesta.
  const t = filled();
  t.Direcciones[1][1] = "";
  assert.equal(workbookBranches(build(t))!.length, BRANCHES.length - 1);
  const none = filled();
  delete none.Direcciones;
  assert.equal(workbookBranches(build(none)), null);
  assert.equal(workbookBranches(new Uint8Array([1, 2, 3])), null);
});

test("la planilla modelo trae todas las hojas, los encabezados y las filas armadas", () => {
  const t = templateTables();
  for (const def of SHEETS) assert.deepEqual(t[def.name][0], [...def.columns, ...(def.info ?? [])], def.name);
  assert.equal(t["Direcciones"].length, 1 + 3);
  assert.equal(t["Horarios"].length, 1 + 3 * 7);
  assert.equal(t["Feriados"].length, 1 + 3 * upcomingHolidays(TODAY).length);
  assert.ok(upcomingHolidays(TODAY).some((h) => h.date === "2026-12-25"));
  assert.equal(upcomingHolidays(TODAY).some((h) => h.date < TODAY), false);
  assert.equal(t["Envíos"].length, 1 + 8);
  assert.equal(t["Tienda online"].length, 1 + 6);
});

test("la planilla modelo sin completar se importa vacía (salvo las dos aclaraciones de ejemplo) y avisa las sucursales sin marcar", () => {
  const r = importWorkbook(buildTemplateWorkbook(INPUT), INPUT);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(Object.entries(r.content).every(([section, rows]) => rows.length === (section === "aclaracionesProductos" ? 2 : 0)), true);
  assert.equal(r.counts.sucursalesSinMarcar, 3);
});

// Propuesta de obras sociales desde las ventas. Los datos son inventados.
const SIAF_OS = (codigo: string, nombre: string, ventas_bruto = 1000, tickets = 100) => ({ codigo, nombre, ventas_bruto, tickets });
const SIAF = () => buildSiafProposal([
  { branchId: A["sucursal id"], day: "2026-11-20", obrasSociales: [SIAF_OS("001", "O.S. ALFA"), SIAF_OS("002", "BETA", 0, 90), SIAF_OS("090", "RARA", 1000, 1), { codigo: "077", nombre: "\"GAMA", ventas_bruto: 0, tickets: 5000 }] },
  { branchId: A["sucursal id"], day: "2026-11-21", obrasSociales: [SIAF_OS("001", "O.S. ALFA")] },
  { branchId: B["sucursal id"], day: "2026-11-20", obrasSociales: [SIAF_OS("014", "ALFA OBRA SOCIAL"), { nombre: "SIN CODIGO" }] },
], BRANCHES);
const proposalTables = (): Tables => {
  const wb = XLSX.read(buildTemplateWorkbook({ ...INPUT, siaf: SIAF() }), { type: "buffer" });
  return Object.fromEntries(wb.SheetNames.map((n) => [n, XLSX.utils.sheet_to_json<Cell[]>(wb.Sheets[n], { header: 1, defval: null, blankrows: true })]));
};

test("la planilla modelo trae la propuesta de obras sociales: primero las de más ventas, el resto aparte", () => {
  const t = proposalTables();
  const main = t["Obras sociales en SIAF"], rest = t[SIAF_REST_SHEET];
  assert.deepEqual(rest[0], main[0]);
  // Ordenadas por nombre: ALFA OBRA SOCIAL, BETA, GAMA (incompleto: el nombre queda para escribir), O.S. ALFA.
  assert.deepEqual(main.slice(1), [
    [B["sucursal id"], "Sucursal Inventada B", "014", "ALFA OBRA SOCIAL", null, "sí", 100, 1, "20/11/2026", "un solo día con venta"],
    [A["sucursal id"], "Sucursal Inventada A", "002", "BETA", null, null, 90, 0, "20/11/2026", "sin ningún día con venta positiva"],
    [A["sucursal id"], "Sucursal Inventada A", "077", null, null, null, null, 0, "20/11/2026", "nombre incompleto, empieza con \"GAMA\": escribir el nombre completo"],
    [A["sucursal id"], "Sucursal Inventada A", "001", "O.S. ALFA", null, "sí", 200, 2, "21/11/2026", null],
  ]);
  assert.deepEqual(rest.slice(1).map((r) => r[2]), ["090"]);
  assert.ok(t["Leeme"].some((r) => String(r[0]).includes("1 fila de ventas no tenía código o nombre")));
});

test("la propuesta sin tocar no importa ninguna fila, no frena la carga y no cuenta hojas ni columnas desconocidas", () => {
  const r = importWorkbook(buildTemplateWorkbook({ ...INPUT, siaf: SIAF() }), INPUT);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (!r.ok) return;
  assert.equal(r.content.obrasSocialesSiaf.length, 0);
  assert.equal(r.counts.siafSinDecidir, 4);
  assert.deepEqual([r.counts.hojasDesconocidas, r.counts.columnasDesconocidas], [0, 0]);
});

test("una fila de la propuesta entra cuando se le escribe su obra social; la hoja del resto no se importa", () => {
  const t = proposalTables();
  set(t, "Direcciones", A, { "atiende público": "sí" });
  set(t, "Promociones por sucursal", A, { "tiene promociones": "sí" });
  set(t, "Direcciones", B, { "atiende público": "sí" });
  set(t, "Promociones por sucursal", B, { "tiene promociones": "sí" });
  add(t, "Obras sociales", { identificador: "os-alfa", nombre: "Alfa", estado: "se trabaja" });
  set(t, "Obras sociales en SIAF", { "código siaf": "001" }, { "obra social": "os-alfa" });
  set(t, "Obras sociales en SIAF", { "código siaf": "014" }, { "obra social": "os-alfa" });
  set(t, SIAF_REST_SHEET, { "código siaf": "090" }, { "obra social": "os-alfa" });
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (!r.ok) return;
  assert.deepEqual(r.content.obrasSocialesSiaf.map((x) => [x.codigoSiaf, x.nombreSiaf, x.obraSocialId, x.seTrabaja]), [
    ["014", "ALFA OBRA SOCIAL", "os-alfa", true], ["001", "O.S. ALFA", "os-alfa", true],
  ]);
  assert.equal(r.counts.siafSinDecidir, 2);
});

test("una fila de la propuesta con obra social y sin \"se trabaja\" no se importa y se cuenta", () => {
  const t = proposalTables();
  set(t, "Direcciones", A, { "atiende público": "sí" });
  set(t, "Promociones por sucursal", A, { "tiene promociones": "sí" });
  add(t, "Obras sociales", { identificador: "os-beta", nombre: "Beta", estado: "se trabaja" });
  set(t, "Obras sociales en SIAF", { "código siaf": "002" }, { "obra social": "os-beta" });
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (r.ok) assert.deepEqual([r.content.obrasSocialesSiaf.length, r.counts.siafSinDecidir], [0, 4]);
});

test("una fila de la propuesta que no se va a usar no frena la carga aunque su nombre no se pueda importar", () => {
  const siaf = buildSiafProposal([{ branchId: A["sucursal id"], day: "2026-11-20", obrasSociales: [SIAF_OS("0/1", "ALFA 5550000000")] }], BRANCHES);
  const file = buildTemplateWorkbook({ ...INPUT, siaf });
  const r = importWorkbook(file, INPUT);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (r.ok) assert.equal(r.counts.siafSinDecidir, 1);
});

test("la planilla completa da el mismo conocimiento que el de referencia", () => {
  const r = run(filled());
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (!r.ok) return;
  assert.equal(contentHash(r.content), contentHash(sampleContent()));
  assert.equal(r.counts.promocionesConMesPorDefecto, 1);
  assert.equal(r.counts.siafSinDecidir, 0);
});

test("horas, fechas y sí/no escritos como los guarda Excel dan lo mismo", () => {
  const t = filled();
  set(t, "Horarios", { ...A, "día": "lunes" }, { "abre 1": 8 / 24, "cierra 1": 20 / 24 });
  set(t, "Horarios", { ...A, "día": "sábado" }, { "abre 1": 9, "cierra 1": 13 });
  set(t, "Feriados", { ...B, fecha: "25/12/2026" }, { fecha: 46381, abre: 0.375, cierra: 13 / 24 }); // 46381 = 25/12/2026
  set(t, "Direcciones", A, { "atiende público": true });
  set(t, "Promociones", { identificador: "2026-12-b" }, { desde: "2026-12-10", hasta: 46376 }); // 46376 = 20/12/2026
  set(t, "Promociones", { identificador: "2026-12-a" }, { ean: 7790000000017 });
  set(t, "Envíos", { regla: "tarifa 1 importe" }, { valor: 1000 });
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (r.ok) assert.equal(contentHash(r.content), contentHash(sampleContent()));
});

test("Feriados admite un día que no es feriado, con el nombre que se escriba; la hoja Léeme lo explica", () => {
  const t = filled();
  add(t, "Feriados", { ...A, fecha: "24/12/2026", feriado: "Nochebuena", abre: "9:00", cierra: "13:00" });
  const r = run(t);
  assert.ok(r.ok, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  assert.deepEqual(r.content.feriados.filter((f) => f.fecha === "2026-12-24"), [{ fecha: "2026-12-24", branchId: BRANCH_A, franjas: [{ from: "09:00", to: "13:00" }] }]);
  assert.ok(Object.values(templateTables()).flat(2).some((cell) => typeof cell === "string" && cell.includes("24/12")));
});

test("los días especiales que vienen: cuántas sucursales tienen fila y cuáles no; un feriado nacional, un día pasado o un año sin calendario no cuentan", () => {
  const content = sampleContent();
  const at = (fecha: string, branchId: string) => ({ fecha, branchId, franjas: [] });
  content.feriados.push(at("2026-12-24", BRANCH_A), at("2026-12-31", BRANCH_A), at("2026-12-31", BRANCH_B), at("2026-11-30", BRANCH_A), at("2028-01-01", BRANCH_A));
  assert.deepEqual(specialDays(content, [BRANCH_A, BRANCH_B], "2026-12-04"), [{ date: "2026-12-24", missing: [BRANCH_B] }, { date: "2026-12-31", missing: [] }]);
});

test("reordenar las filas no cambia la huella", () => {
  const t = filled();
  for (const name of Object.keys(t)) t[name] = [t[name][0], ...t[name].slice(1).reverse()];
  const r = run(t);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(contentHash(r.content), contentHash(sampleContent()));
});

test("abierto 24 h y horario partido", () => {
  const t = filled();
  set(t, "Horarios", { ...A, "día": "lunes" }, { "abre 1": null, "cierra 1": null, "abierto 24 h": "sí" });
  set(t, "Horarios", { ...A, "día": "martes" }, { "abre 1": "8:00", "cierra 1": "12:30", "abre 2": "16:00", "cierra 2": "24:00" });
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (!r.ok) return;
  const of = (dia: number) => r.content.horarios.find((h) => h.branchId === BRANCH_A && h.dia === dia)!.franjas;
  assert.deepEqual(of(1), [{ from: "00:00", to: "24:00" }]);
  assert.deepEqual(of(2), [{ from: "08:00", to: "12:30" }, { from: "16:00", to: "24:00" }]);
});

test("sucursal que no existe, o nombre que no es el de su id", () => {
  let t = filled();
  let row = add(t, "Servicios", { "sucursal id": "suc-que-no-existe", servicio: "Servicio Inventado", disponible: "sí" });
  expectIssue(t, "Servicios", row, "sucursal id");
  t = filled();
  row = set(t, "Direcciones", A, { sucursal: "Sucursal Inventada B" });
  expectIssue(t, "Direcciones", row, "sucursal");
});

test("un teléfono, un correo o un documento en un texto frenan la carga sin repetir el valor", () => {
  const cases: Array<[string, Record<string, Cell>, Record<string, Cell>, string, string]> = [
    ["Direcciones", A, { referencia: "Consultas al 11 5555 0000" }, "referencia", "5555"],
    ["Retiro", { "sucursal id": "todas" }, { texto: "Escribir a retiro.inventado@example.com" }, "texto", "example.com"],
    ["Promociones", { identificador: "2026-12-b" }, { condiciones: "Solo con DNI 30.555.000" }, "condiciones", "30.555"],
    ["Obras sociales", { identificador: "os-alfa" }, { "nota para el operador": "Llamar al 1155550000" }, "nota para el operador", "1155550000"],
  ];
  for (const [sheet, match, values, column, secret] of cases) {
    const t = filled();
    const row = set(t, sheet, match, values);
    const msg = expectIssue(t, sheet, row, column);
    assert.equal(msg.includes(secret), false, msg);
  }
});

const TIENDA = "Tienda online";
const PAGO = { tema: "cómo se paga" }, WA = { tema: "whatsapp de atención" }, MAIL = { tema: "correo de atención" };

test("tienda online: el WhatsApp de atención va en su columna, con código de país; se guarda sin espacios ni guiones", () => {
  // El último, copiado de una página: los espacios no son los del teclado.
  for (const good of ["+54 9 11 5555-0100", "+54 (9 11) 5555.0100", "+5491155550100", ["+54", "9", "11", "5555-0100"].join(String.fromCharCode(0xa0)), ["+54 9", "11 5555-0100"].join(String.fromCharCode(0x202f))]) {
    const t = filled();
    set(t, TIENDA, WA, { whatsapp: good });
    const r = run(t);
    assert.equal(r.ok, true, good);
    if (r.ok) assert.equal(r.content.tiendaOnline.find((x) => x.tema === "whatsapp_de_atencion")?.whatsapp, "+5491155550100");
  }
  // Sin código de país, corto, largo, con letras, un correo, o un número que Excel guardó sin el "+".
  for (const bad of ["11 5555-0100", "+54 11 55", "+54 9 11 5555 0100 0000 00", "+54 9 11 5555-0100 interno 4", "tienda@tienda-inventada.example", "+0 11 5555 0100 00", "++54 9 11 5555-0100", 5491155550100]) {
    const t = filled();
    const row = set(t, TIENDA, WA, { whatsapp: bad });
    const message = expectIssue(t, TIENDA, row, "whatsapp");
    assert.equal(message.includes("5555"), false, message);
    assert.equal(message.includes("tienda@"), false, message);
    // Dice qué forma tiene que tener, no solo que está mal.
    assert.ok(message.includes("código de país"), message);
  }
});

test("tienda online: un WhatsApp cargado como número no se toma: Excel puede mostrarlo con cifras que no son suyas", () => {
  // Una celda numérica con formato "+"0.00 se ve "+5491155550100.00": no se guarda con dos cifras de más.
  const t = filled();
  const row = set(t, TIENDA, WA, { whatsapp: 5491155550100 });
  const wb = XLSX.read(build(t), { type: "buffer" });
  wb.Sheets[TIENDA][XLSX.utils.encode_cell({ r: row - 1, c: t[TIENDA][0].indexOf("whatsapp") })].z = '"+"0.00';
  const r = importWorkbook(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer, INPUT);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.deepEqual(r.issues.map((i) => [i.sheet, i.row, i.column]), [[TIENDA, row, "whatsapp"]]);
    assert.ok(formatIssue(r.issues[0]).includes("como texto"), formatIssue(r.issues[0]));
  }
});

test("tienda online: una planilla descargada antes de que existieran las columnas del contacto se sigue importando", () => {
  const t = filled();
  const keep = ["tema", "texto", "dirección web"].map((c) => t[TIENDA][0].indexOf(c));
  t[TIENDA] = t[TIENDA].filter((row, i) => i === 0 || !["whatsapp de atención", "correo de atención"].includes(String(row[0]))).map((row) => keep.map((i) => row[i]));
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (r.ok) assert.deepEqual(r.content.tiendaOnline.map((x) => [x.tema, x.whatsapp, x.correo, x.atencion]).sort(), [["como_se_paga", null, null, null], ["direccion_del_sitio", null, null, null]]);
  // Las columnas de siempre siguen siendo obligatorias.
  const broken = filled();
  broken[TIENDA] = broken[TIENDA].map((row) => row.filter((_, i) => i !== broken[TIENDA][0].indexOf("texto")));
  assert.ok(issuesOf(run(broken)).some((m) => m.includes("falta la columna")));
});

test("tienda online: el correo de atención va en su columna, con forma de correo; se guarda en minúsculas", () => {
  const ok = run(filled());
  assert.ok(ok.ok && ok.content.tiendaOnline.find((x) => x.tema === "correo_de_atencion")?.correo === "tienda@tienda-inventada.example");
  for (const bad of ["tienda", "tienda@", "@tienda-inventada.example", "tienda@localhost", "tienda atencion@tienda-inventada.example", "tienda@tienda-inventada..example",
    "tienda@tienda-inventada.example, otra@tienda-inventada.example", "Tienda <tienda@tienda-inventada.example>", "+5491155550100", `${"a".repeat(95)}@tienda-inventada.example`]) {
    const t = filled();
    const row = set(t, TIENDA, MAIL, { correo: bad });
    const message = expectIssue(t, TIENDA, row, "correo");
    assert.equal(message.includes("tienda-inventada"), false, message);
    assert.ok(message.includes("un solo correo"), message);
  }
});

test("tienda online: cada dato va en la fila de su tema y en su columna, y en ninguna otra", () => {
  const cases: Array<[Record<string, Cell>, Record<string, Cell>, string]> = [
    [PAGO, { whatsapp: "+54 9 11 5555-0100" }, "whatsapp"], [PAGO, { correo: "tienda@tienda-inventada.example" }, "correo"],
    [WA, { correo: "tienda@tienda-inventada.example" }, "correo"], [MAIL, { whatsapp: "+54 9 11 5555-0100" }, "whatsapp"],
    [WA, { texto: "Escribinos por WhatsApp" }, "texto"], [MAIL, { "dirección web": "https://tienda-inventada.example" }, "dirección web"],
    [PAGO, { "atiende desde": "lunes", "atiende hasta": "viernes", abre: "9:00", cierra: "18:00" }, "atiende desde"],
    [WA, { whatsapp: null }, "whatsapp"], [MAIL, { correo: null, "atiende desde": "lunes", "atiende hasta": "viernes", abre: "9:00", cierra: "18:00" }, "correo"],
  ];
  for (const [match, values, column] of cases) {
    const t = filled();
    const row = set(t, TIENDA, match, values);
    expectIssue(t, TIENDA, row, column);
  }
});

test("tienda online: el control de teléfonos y correos sigue igual en el texto libre y en la dirección web", () => {
  const SITE = { tema: "dirección del sitio" };
  for (const [match, column, value] of [[PAGO, "texto", "Escribinos al +54 9 11 5555-0100"], [PAGO, "texto", "Escribinos a tienda@tienda-inventada.example"], [PAGO, "texto", "11 5555 0100"],
    // Una dirección web con forma válida que lleva un teléfono adentro.
    [SITE, "dirección web", "https://tienda-inventada.example/1155550100"]] as const) {
    const t = filled();
    const row = set(t, TIENDA, match, { [column]: value });
    const message = expectIssue(t, TIENDA, row, column);
    assert.equal(/5555|tienda@/.test(message), false, message);
  }
});

test("tienda online: el horario de atención va completo (desde qué día, hasta qué día, abre y cierra) o no va", () => {
  const without = filled();
  set(without, TIENDA, WA, { "atiende desde": null, "atiende hasta": null, abre: null, cierra: null });
  const r = run(without);
  assert.ok(r.ok && r.content.tiendaOnline.find((x) => x.tema === "whatsapp_de_atencion")?.atencion === null);
  const full = run(filled());
  assert.ok(full.ok);
  if (full.ok) assert.deepEqual(full.content.tiendaOnline.find((x) => x.tema === "whatsapp_de_atencion")?.atencion, { desde: 1, hasta: 5, abre: "10:30", cierra: "17:30" });
  const cases: Array<[Record<string, Cell>, string]> = [
    [{ cierra: null }, "cierra"], [{ abre: null }, "abre"], [{ "atiende desde": null }, "atiende desde"], [{ "atiende hasta": null }, "atiende hasta"],
    [{ "atiende desde": "feriados" }, "atiende desde"], [{ "atiende hasta": "finde" }, "atiende hasta"],
    [{ "atiende desde": "viernes", "atiende hasta": "lunes" }, "atiende hasta"],
    [{ abre: "18:00", cierra: "9:00" }, "cierra"], [{ abre: "25:00" }, "abre"], [{ abre: "10:30:99" }, "abre"],
  ];
  for (const [values, column] of cases) {
    const t = filled();
    const row = set(t, TIENDA, WA, values);
    expectIssue(t, TIENDA, row, column);
  }
});

test("ningún error repite lo que decía la celda", () => {
  const t = filled();
  const secrets = ["ZZTEXTOSECRETO", "suc-zzsecreta", "99:99", "31/31/2026", "quizas-zz"];
  add(t, "Servicios", { "sucursal id": "suc-zzsecreta", servicio: "ZZTEXTOSECRETO", disponible: "quizas-zz" });
  set(t, "Horarios", { ...A, "día": "lunes" }, { "abre 1": "99:99" });
  set(t, "Promociones", { identificador: "2026-12-b" }, { desde: "31/31/2026" });
  add(t, "Obras sociales", { identificador: "os-zz", nombre: "ZZTEXTOSECRETO", estado: "ZZTEXTOSECRETO" });
  add(t, "Alias de obras sociales", { "obra social": "os-alfa", alias: "ZZTEXTOSECRETO ".repeat(20) });
  const all = issuesOf(run(t)).join("\n");
  assert.ok(all.length > 0);
  for (const s of secrets) assert.equal(all.includes(s), false, s);
});

test("horas: mal escrita, cierre anterior, franjas que se pisan, cerrado con horas, un 1 suelto", () => {
  const monday = { ...A, "día": "lunes" };
  let t = filled(); let row = set(t, "Horarios", monday, { "abre 1": "8 y media" });
  expectIssue(t, "Horarios", row, "abre 1");
  t = filled(); row = set(t, "Horarios", monday, { "abre 1": "20:00", "cierra 1": "8:00" });
  expectIssue(t, "Horarios", row, "cierra 1");
  t = filled(); row = set(t, "Horarios", monday, { "abre 2": "19:00", "cierra 2": "22:00" });
  expectIssue(t, "Horarios", row, "abre 2");
  t = filled(); row = set(t, "Horarios", monday, { cerrado: "sí" });
  expectIssue(t, "Horarios", row, "abre 1");
  t = filled(); row = set(t, "Horarios", monday, { "cierra 1": 1 });
  expectIssue(t, "Horarios", row, "cierra 1");
  t = filled(); row = set(t, "Horarios", monday, { "cierra 1": null });
  expectIssue(t, "Horarios", row, "cierra 1");
  t = filled(); row = set(t, "Horarios", monday, { "abre 1": "24:00" });
  expectIssue(t, "Horarios", row, "abre 1");
});

test("fechas: inválida, desde sin hasta, desde posterior a hasta", () => {
  const promo = { identificador: "2026-12-b" };
  let t = filled(); let row = set(t, "Promociones", promo, { desde: "31/02/2026" });
  expectIssue(t, "Promociones", row, "desde");
  t = filled(); row = set(t, "Promociones", promo, { hasta: null });
  expectIssue(t, "Promociones", row, "hasta");
  t = filled(); row = set(t, "Promociones", promo, { desde: "21/12/2026" });
  expectIssue(t, "Promociones", row, "desde");
});

test("obras sociales: la columna 'tipo' distingue un programa de laboratorio; vacía o ausente, la fila queda sin tipo", () => {
  const OS = "Obras sociales";
  const t = filled();
  add(t, OS, { identificador: "prog-gamma", nombre: "Programa Gamma", tipo: "Programa de laboratorio", estado: "se trabaja" });
  add(t, OS, { identificador: "lab-delta", nombre: "Bono Delta", tipo: "programa", estado: "se trabaja" });
  add(t, OS, { identificador: "os-epsilon", nombre: "Obra Social Epsilon", tipo: "obra social", estado: "se trabaja" });
  add(t, OS, { identificador: "prog-zeta", nombre: "Programa Zeta", estado: "se trabaja" });
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (!r.ok) return;
  const tipo = Object.fromEntries(r.content.obrasSociales.map((o) => [o.id, o.tipo]));
  assert.deepEqual(tipo, { "os-alfa": "obra_social", "os-beta": undefined, "prog-gamma": "programa", "lab-delta": "programa", "os-epsilon": "obra_social", "prog-zeta": undefined });
  // Sin tipo, la fila no trae el campo: el documento de una planilla que no cambió es el mismo de antes.
  assert.equal(Object.hasOwn(r.content.obrasSociales[1], "tipo"), false);
  assert.deepEqual(r.content.obrasSociales.map(insurerKind), ["obra_social", "obra_social", "programa", "programa", "obra_social", "programa"]);

  // Una planilla descargada antes de que existiera la columna se sigue importando.
  const old = filled();
  add(old, OS, { identificador: "prog-gamma", nombre: "Programa Gamma", estado: "se trabaja" });
  const at = old[OS][0].indexOf("tipo");
  old[OS] = old[OS].map((row) => row.filter((_, i) => i !== at));
  const imported = run(old);
  assert.equal(imported.ok, true, imported.ok ? "" : imported.issues.map(formatIssue).join(" | "));
  if (imported.ok) assert.deepEqual(imported.content.obrasSociales.map((o) => [o.id, o.tipo, insurerKind(o)]).at(-1), ["prog-gamma", undefined, "programa"]);

  // Un valor que no es ninguno de los dos frena la carga, en su celda.
  const bad = filled();
  const row = add(bad, OS, { identificador: "prog-gamma", nombre: "Programa Gamma", tipo: "bono", estado: "se trabaja" });
  expectIssue(bad, OS, row, "tipo");
});

test("errores del documento, ubicados en su fila: clave repetida, obra social inexistente, sucursal sin promociones", () => {
  let t = filled();
  let row = add(t, "Obras sociales", { identificador: "os-alfa", nombre: "Otra Alfa", estado: "se trabaja" });
  expectIssue(t, "Obras sociales", row, null);
  t = filled();
  row = add(t, "Alias de obras sociales", { "obra social": "os-que-no-esta", alias: "Alias Inventado" });
  expectIssue(t, "Alias de obras sociales", row, "obra social");
  t = filled();
  set(t, "Promociones por sucursal", B, { "tiene promociones": null, texto: null });
  expectIssue(t, "Direcciones", set(filled(), "Direcciones", B, {}), null);
  t = filled();
  row = add(t, "Obras sociales por sucursal", { ...A, "obra social": "os-beta", "se trabaja": "no" });
  expectIssue(t, "Obras sociales por sucursal", row, "se trabaja");
});

test("falta una hoja, falta una columna, una hoja repetida", () => {
  let t = filled(); delete t["Retiro"];
  assert.deepEqual(issuesOf(run(t)), ['Hoja "Retiro": falta la hoja']);
  t = filled(); t["Retiro"] = t["Retiro"].map((r) => r.slice(0, 2));
  assert.deepEqual(issuesOf(run(t)), ['Hoja "Retiro", fila 1, columna "texto": falta la columna']);
  t = filled(); t["RETIRO "] = t["Retiro"];
  assert.deepEqual(issuesOf(run(t)), ['Hoja "Retiro": la hoja está dos veces']);
});

test("hojas y columnas que la plataforma no conoce se ignoran y se cuentan", () => {
  const t = filled();
  t["Hoja Inventada"] = [["a"], ["b"]];
  t["Retiro"] = t["Retiro"].map((r, i) => [...r, i === 0 ? "columna inventada" : "x"]);
  const r = run(t);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.counts.hojasDesconocidas, 1);
    assert.equal(r.counts.columnasDesconocidas, 1);
    assert.equal(contentHash(r.content), contentHash(sampleContent()));
  }
});

test("filas de SIAF sin obra social o sin decidir no se importan y se cuentan", () => {
  const t = filled();
  add(t, "Obras sociales en SIAF", { ...A, "código siaf": "050", "nombre en siaf": "GAMA", "se trabaja": "sí" });
  add(t, "Obras sociales en SIAF", { ...A, "código siaf": "051", "nombre en siaf": "DELTA", "obra social": "os-alfa" });
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (r.ok) {
    assert.equal(r.counts.siafSinDecidir, 2);
    assert.equal(r.content.obrasSocialesSiaf.length, 3);
  }
});

test("un identificador con forma de documento frena la carga", () => {
  for (const [sheet, column] of [["Promociones", "identificador"], ["Obras sociales", "identificador"], ["Alias de obras sociales", "obra social"]] as const) {
    const t = filled();
    const row = t[sheet].length;
    t[sheet][row - 1][t[sheet][0].indexOf(column)] = "30555000";
    const r = run(t);
    assert.equal(r.ok, false, sheet);
    if (!r.ok) {
      assert.ok(r.issues.some((i) => i.sheet === sheet && i.row === row && i.column === column), sheet);
      assert.equal(r.issues.map(formatIssue).join(" ").includes("30555000"), false);
    }
  }
});

test("una celda con un error de Excel no se toma como vacía", () => {
  const t = filled();
  const row = set(t, "Promociones", { identificador: "2026-12-b" }, { desde: null, hasta: null });
  const wb = XLSX.read(build(t), { type: "buffer" });
  const ws = wb.Sheets["Promociones"];
  for (const column of ["desde", "hasta"]) {
    ws[XLSX.utils.encode_cell({ r: row - 1, c: t["Promociones"][0].indexOf(column) })] = { t: "e", v: 0x2a, w: "#N/A" };
  }
  const r = importWorkbook(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer, INPUT);
  assert.equal(r.ok, false);
  if (!r.ok) assert.deepEqual(r.issues.map((i) => [i.sheet, i.row, i.column, i.message]), [
    ["Promociones", row, "desde", "la celda tiene un error de Excel o una fórmula sin resultado"], ["Promociones", row, "hasta", "la celda tiene un error de Excel o una fórmula sin resultado"],
  ]);
});

test("una fórmula sin resultado guardado no se toma como vacía", () => {
  const t = filled();
  const row = set(t, "Promociones", { identificador: "2026-12-b" }, { desde: 99991, hasta: 99992 });
  const wb = XLSX.read(build(t), { type: "buffer" });
  for (const column of ["desde", "hasta"]) {
    wb.Sheets["Promociones"][XLSX.utils.encode_cell({ r: row - 1, c: t["Promociones"][0].indexOf(column) })].f = "DATE(2027,2,1)";
  }
  // Se le saca el resultado guardado a las dos fórmulas, como lo deja un programa que no calcula.
  const zip = XLSX.CFB.read(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer, { type: "buffer" });
  let removed = 0;
  for (const entry of zip.FileIndex) {
    if (!/^sheet\d+\.xml$/.test(entry.name)) continue;
    const xml = Buffer.from(entry.content as Uint8Array).toString("utf8");
    const out = xml.replace(/<v>9999[12]<\/v>/g, () => { removed++; return ""; });
    entry.content = Buffer.from(out, "utf8");
  }
  assert.equal(removed, 2);
  const r = importWorkbook(XLSX.CFB.write(zip, { type: "buffer", fileType: "zip" }) as Buffer, INPUT);
  assert.equal(r.ok, false);
  if (!r.ok) assert.deepEqual(r.issues.map((i) => [i.row, i.column]), [[row, "desde"], [row, "hasta"]]);
});

test("un EAN numérico conserva los ceros a la izquierda que muestra Excel", () => {
  const t = filled();
  const row = set(t, "Promociones", { identificador: "2026-12-b" }, { ean: 123456789012 });
  const wb = XLSX.read(build(t), { type: "buffer" });
  wb.Sheets["Promociones"][XLSX.utils.encode_cell({ r: row - 1, c: t["Promociones"][0].indexOf("ean") })].z = "0000000000000";
  const r = importWorkbook(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer, INPUT);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (r.ok) assert.equal(r.content.promociones.find((p) => p.id === "2026-12-b")!.ean, "0123456789012");
});

test("un número con formato se lee como lo muestra Excel: 30% no pasa a ser 0.3", () => {
  const t = filled();
  const row = set(t, "Promociones", { identificador: "2026-12-b" }, { oferta: 0.3 });
  set(t, "Obras sociales en SIAF", { "código siaf": "001" }, { "código siaf": 1 });
  const wb = XLSX.read(build(t), { type: "buffer" });
  wb.Sheets["Promociones"][XLSX.utils.encode_cell({ r: row - 1, c: t["Promociones"][0].indexOf("oferta") })].z = "0%";
  const siaf = wb.Sheets["Obras sociales en SIAF"];
  siaf[XLSX.utils.encode_cell({ r: 1, c: t["Obras sociales en SIAF"][0].indexOf("código siaf") })].z = "000";
  const r = importWorkbook(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer, INPUT);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (r.ok) assert.equal(contentHash(r.content), contentHash(sampleContent()));
});

test("un libro que cuenta las fechas desde 1904 da las mismas fechas", () => {
  const t = filled();
  // 25/12/2026 y 10–20/12/2026, contados desde 1904 (1462 días menos).
  set(t, "Feriados", { ...B, fecha: "25/12/2026" }, { fecha: 46381 - 1462 });
  set(t, "Promociones", { identificador: "2026-12-b" }, { desde: 46366 - 1462, hasta: 46376 - 1462 });
  const wb = XLSX.read(build(t), { type: "buffer" });
  wb.Workbook = { ...(wb.Workbook ?? {}), WBProps: { date1904: true } };
  const r = importWorkbook(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer, INPUT);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (r.ok) assert.equal(contentHash(r.content), contentHash(sampleContent()));
});

test("un rango declarado más chico que los datos no esconde filas", () => {
  const bytes = build(filled());
  const safe = openXlsxSafely(bytes);
  assert.equal(safe.ok, true);
  if (!safe.ok) return;
  // Se reescribe el rango declarado de cada hoja para que diga que solo tiene la celda A1.
  const wb = XLSX.read(bytes, { type: "buffer" });
  const zip = XLSX.CFB.read(bytes, { type: "buffer" });
  let touched = 0;
  for (const entry of zip.FileIndex) {
    if (!/^sheet\d+\.xml$/.test(entry.name)) continue;
    const xml = Buffer.from(entry.content as Uint8Array).toString("utf8");
    assert.ok(/<dimension ref="[^"]+"\/>/.test(xml));
    entry.content = Buffer.from(xml.replace(/<dimension ref="[^"]+"\/>/, '<dimension ref="A1"/>'), "utf8");
    touched++;
  }
  assert.equal(touched, wb.SheetNames.length);
  const r = importWorkbook(XLSX.CFB.write(zip, { type: "buffer", fileType: "zip" }) as Buffer, INPUT);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (r.ok) assert.equal(contentHash(r.content), contentHash(sampleContent()));
});

test("filas de SIAF que quedaron solo con lo que trae la planilla también se cuentan", () => {
  const t = filled();
  add(t, "Obras sociales en SIAF", { ...A, "código siaf": "060", "nombre en siaf": "EPSILON" });
  const r = run(t);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.counts.siafSinDecidir, 1);
});

test("el mes por defecto es el del día de la importación", () => {
  assert.deepEqual(monthBounds("2026-12-04"), ["2026-12-01", "2026-12-31"]);
  assert.deepEqual(monthBounds("2028-02-29"), ["2028-02-01", "2028-02-29"]);
  const r = importWorkbook(build(filled()), { branches: BRANCHES, today: "2027-02-10" });
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.content.promociones.filter((p) => p.id === "2026-12-a").map((p) => [p.desde, p.hasta]), [["2027-02-01", "2027-02-28"]]);
});

test("algo que no es un Excel, o una celda larguísima, rechazan el libro entero", () => {
  assert.deepEqual(issuesOf(importWorkbook(Buffer.from("no soy un excel"), INPUT)), ["El archivo no es un Excel (.xlsx) que se pueda leer."]);
  const t = filled();
  const row = set(t, "Retiro", { "sucursal id": "todas" }, { texto: "x".repeat(XLSX_LIMITS.cellChars + 1) });
  const r = run(t);
  assert.equal(r.ok, false);
  if (!r.ok) assert.deepEqual([r.issues.length, r.issues[0].sheet, r.issues[0].row], [1, "Retiro", row]);
});

test("con muchos errores se devuelven los primeros 200 y el total", () => {
  const t = filled();
  for (let i = 0; i < 250; i++) add(t, "Servicios", { "sucursal id": `suc-no-${i}`, servicio: "Servicio Inventado", disponible: "sí" });
  const r = run(t);
  assert.equal(r.ok, false);
  if (!r.ok) assert.deepEqual([r.issues.length, r.totalIssues], [200, 250]);
});

// ── Rama 2 (12/12 y 13/12): "pide token", atención del Call Center y horario de pedidos ──

const CC = "Atención del Call Center";
const ORDERS = "Horario de pedidos por sucursal";

test("la planilla modelo trae 'pide token', la hoja del Call Center con sus días y la del horario de pedidos", () => {
  const t = templateTables();
  assert.ok(t["Obras sociales"][0].includes("pide token"));
  assert.deepEqual(t[CC].map((row) => row[0]), ["día", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo", "feriados"]);
  assert.deepEqual(t[ORDERS], [["sucursal id", "sucursal", "abre", "cierra"]]);
});

test("atención del Call Center: una fila por día y una para los feriados; un día sin completar queda sin dato", () => {
  const t = filled();
  for (const dia of ["lunes", "martes", "miércoles", "jueves", "viernes"]) set(t, CC, { "día": dia }, { "abre 1": "9:00", "cierra 1": "19:00" });
  set(t, CC, { "día": "sábado" }, { "abre 1": "8:00", "cierra 1": "13:00" });
  set(t, CC, { "día": "feriados" }, { cerrado: "sí" });
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (!r.ok) return;
  assert.deepEqual(r.content.atencionCallCenter.map((d) => [d.dia, d.franjas.map((f) => `${f.from}-${f.to}`).join(",")]),
    [[1, "09:00-19:00"], [2, "09:00-19:00"], [3, "09:00-19:00"], [4, "09:00-19:00"], [5, "09:00-19:00"], [6, "08:00-13:00"], [8, ""]]);
  // Un día que no es ninguno frena la carga, en su celda.
  const bad = filled();
  const row = add(bad, CC, { "día": "quincena", "abre 1": "9:00", "cierra 1": "19:00" });
  expectIssue(bad, CC, row, "día");
});

test("horario de pedidos por sucursal: solo las sucursales donde difiere del horario del local", () => {
  const t = filled();
  add(t, ORDERS, { ...B, sucursal: "Sucursal Inventada B", abre: "9:30", cierra: "18:00" });
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (r.ok) assert.deepEqual(r.content.horarioPedidos, [{ branchId: B["sucursal id"], franjas: [{ from: "09:30", to: "18:00" }] }]);
  // Sin horas no dice nada: frena la carga.
  const bad = filled();
  const row = add(bad, ORDERS, { ...B, sucursal: "Sucursal Inventada B" });
  assert.ok(issuesOf(run(bad)).some((i) => i.includes(ORDERS) && i.includes(`fila ${row}`)));
});

test("obras sociales: 'pide token' es sí o no; vacía o 'no', la fila queda sin el campo", () => {
  const OS = "Obras sociales";
  const t = filled();
  set(t, OS, { identificador: "os-alfa" }, { "pide token": "sí" });
  set(t, OS, { identificador: "os-beta" }, { "pide token": "no" });
  add(t, OS, { identificador: "os-epsilon", nombre: "Obra Social Epsilon", estado: "se trabaja" });
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (!r.ok) return;
  assert.deepEqual(r.content.obrasSociales.map((o) => [o.id, o.pideToken, Object.hasOwn(o, "pideToken")]), [["os-alfa", true, true], ["os-beta", undefined, false], ["os-epsilon", undefined, false]]);
  const bad = filled();
  const row = set(bad, OS, { identificador: "os-alfa" }, { "pide token": "a veces" });
  expectIssue(bad, OS, row, "pide token");
});

test("una planilla descargada antes de estos cambios se sigue importando, y su conocimiento tiene la misma huella", () => {
  const old = filled();
  delete old[CC];
  delete old[ORDERS];
  const at = old["Obras sociales"][0].indexOf("pide token");
  old["Obras sociales"] = old["Obras sociales"].map((row) => row.filter((_, i) => i !== at));
  const r = run(old);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (!r.ok) return;
  assert.deepEqual([r.content.atencionCallCenter, r.content.horarioPedidos], [[], []]);
  assert.equal(contentHash(r.content), contentHash(sampleContent()));
});


// ── Servicios (14/12): la columna "sucursal alternativa" ──

test("servicios: 'sucursal alternativa' es opcional, va con disponible = no y tiene que ser una sucursal con ese servicio disponible", () => {
  const SERVICES = "Servicios";
  assert.ok(templateTables()[SERVICES][0].includes("sucursal alternativa"));
  // La planilla modelo la trae vacía.
  assert.equal(templateTables()[SERVICES].length, 1);
  const t = filled();
  add(t, SERVICES, { "sucursal id": B["sucursal id"], servicio: "Toma de presión", disponible: "no", "sucursal alternativa": A["sucursal id"] });
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (!r.ok) return;
  assert.deepEqual(r.content.servicios.map((s) => [s.branchId, s.disponible, s.sucursalAlternativa]), [[BRANCH_A, true, undefined], [BRANCH_B, false, BRANCH_A]]);
  // También vale el nombre de la sucursal, como está en la planilla.
  const named = filled();
  add(named, SERVICES, { "sucursal id": B["sucursal id"], servicio: "Toma de presión", disponible: "no", "sucursal alternativa": BRANCHES.find((b) => b.id === BRANCH_A)!.name });
  const byName = run(named);
  assert.equal(byName.ok && byName.content.servicios[1].sucursalAlternativa, BRANCH_A);
  // Dos sucursales con nombres que se parecen: vale el que está escrito igual; si no alcanza para elegir, se pide el id.
  const twins = [...BRANCHES, { id: "suc-gemela-1", name: "Prueba Norte" }, { id: "suc-gemela-2", name: "Prueba-Norte" }];
  const exact = filled();
  add(exact, SERVICES, { "sucursal id": B["sucursal id"], servicio: "Toma de presión", disponible: "no", "sucursal alternativa": "Prueba-Norte" });
  const twin = importWorkbook(build(exact), { ...INPUT, branches: twins });
  assert.equal(twin.ok, false);
  // La gemela no tiene el servicio, pero la celda se leyó como la que está escrita: el error es el del servicio, no el del nombre.
  assert.ok(!twin.ok && twin.issues.some((i) => formatIssue(i).includes("tiene que ser una sucursal que tenga ese servicio disponible")), twin.ok ? "" : twin.issues.map(formatIssue).join(" | "));
  const loose = filled();
  add(loose, SERVICES, { "sucursal id": B["sucursal id"], servicio: "Toma de presión", disponible: "no", "sucursal alternativa": "prueba norte" });
  const ambiguous = importWorkbook(build(loose), { ...INPUT, branches: twins });
  assert.ok(!ambiguous.ok && ambiguous.issues.some((i) => formatIssue(i).includes("hay más de una sucursal con ese nombre")), ambiguous.ok ? "" : ambiguous.issues.map(formatIssue).join(" | "));
  // No es una sucursal.
  let bad = filled();
  let row = add(bad, SERVICES, { "sucursal id": B["sucursal id"], servicio: "Toma de presión", disponible: "no", "sucursal alternativa": "Sucursal Que No Existe" });
  expectIssue(bad, SERVICES, row, "sucursal alternativa");
  // La alternativa no tiene ese servicio: es otro servicio el que tiene disponible.
  bad = filled();
  row = add(bad, SERVICES, { "sucursal id": B["sucursal id"], servicio: "Servicio Inventado", disponible: "no", "sucursal alternativa": A["sucursal id"] });
  expectIssue(bad, SERVICES, row, "sucursal alternativa");
  // Con el servicio disponible no va una alternativa.
  bad = filled();
  row = add(bad, SERVICES, { "sucursal id": B["sucursal id"], servicio: "Toma de presión", disponible: "sí", "sucursal alternativa": A["sucursal id"] });
  expectIssue(bad, SERVICES, row, "sucursal alternativa");
  // Una planilla descargada antes, sin la columna, se sigue importando igual.
  const old = filled();
  const at = old[SERVICES][0].indexOf("sucursal alternativa");
  old[SERVICES] = old[SERVICES].map((cells) => cells.filter((_, i) => i !== at));
  const before = run(old);
  assert.equal(before.ok && contentHash(before.content) === contentHash(sampleContent()), true);
});

// ── Direcciones (15/12): la columna "barrios cercanos" ──

test("direcciones: 'barrios cercanos' es opcional y va como lista separada por comas; la planilla modelo la trae vacía", () => {
  const SHEET = "Direcciones";
  const at = templateTables()[SHEET][0].indexOf("barrios cercanos");
  assert.ok(at >= 0);
  assert.ok(templateTables()[SHEET].slice(1).every((cells) => cells[at] === null || cells[at] === undefined || cells[at] === ""));
  const t = filled();
  set(t, SHEET, A, { "barrios cercanos": "Barrio Imaginario,  Loma Falsa ," });
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (!r.ok) return;
  assert.deepEqual(r.content.sucursales.map((s) => [s.branchId, s.barriosCercanos]).filter(([id]) => id === BRANCH_A || id === BRANCH_B), [[BRANCH_A, ["Barrio Imaginario", "Loma Falsa"]], [BRANCH_B, undefined]]);
  // Una planilla descargada antes, sin la columna, se sigue importando igual; y con la columna vacía da lo mismo.
  const old = filled();
  old[SHEET] = old[SHEET].map((cells) => cells.filter((_, i) => i !== at));
  const before = run(old);
  assert.equal(before.ok && contentHash(before.content) === contentHash(sampleContent()), true);
  const empty = run(filled());
  assert.equal(empty.ok && contentHash(empty.content) === contentHash(sampleContent()), true);
});

// ── Direcciones (16/12): la columna "nombre para el cliente" ──

test("direcciones: 'nombre para el cliente' es opcional, tiene que ser un nombre y no se repite", () => {
  const SHEET = "Direcciones";
  const at = templateTables()[SHEET][0].indexOf("nombre para el cliente");
  assert.ok(at >= 0);
  const t = filled();
  set(t, SHEET, A, { "nombre para el cliente": " Inventáda A " });
  const r = run(t);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (!r.ok) return;
  // Le gana al nombre de la plataforma; la que no lo tiene cargado sigue con el suyo, y no aparece ninguna que no esté activa.
  assert.deepEqual(customerBranchNames(r.content, { [BRANCH_A]: "Inventada A", [BRANCH_B]: "Inventada B" }), { [BRANCH_A]: "Inventáda A", [BRANCH_B]: "Inventada B" });
  assert.deepEqual(customerBranchNames(r.content, { [BRANCH_B]: "Inventada B" }), { [BRANCH_B]: "Inventada B" });
  // Una planilla descargada antes, sin la columna, se sigue importando igual.
  const old = filled();
  old[SHEET] = old[SHEET].map((cells) => cells.filter((_, i) => i !== at));
  const before = run(old);
  assert.equal(before.ok && contentHash(before.content) === contentHash(sampleContent()), true);
  // Una frase, o el mismo nombre en dos sucursales, no se guarda.
  for (const [a, b] of [["¡Vení a la mejor!", ""], ["Ombú", "ombu"]]) {
    const bad = filled();
    set(bad, SHEET, A, { "nombre para el cliente": a });
    if (b !== "") set(bad, SHEET, B, { "nombre para el cliente": b });
    const result = run(bad);
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.issues.some((i) => formatIssue(i).includes("nombre para el cliente")), result.ok ? "" : result.issues.map(formatIssue).join(" | "));
  }
});

// ── Rama 3 (13/12): hoja "Aclaraciones de productos" ──

const CLAR = "Aclaraciones de productos";

test("la planilla modelo trae la hoja de aclaraciones con dos filas de ejemplo inventadas, y se importa tal cual", () => {
  const t = templateTables();
  assert.deepEqual(t[CLAR][0], ["producto o familia", "qué preguntar", "opciones", "segunda pregunta", "opciones 2"]);
  assert.equal(t[CLAR].length, 3);
  const withExamples = filled();
  withExamples[CLAR] = t[CLAR];
  const r = run(withExamples);
  assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
  if (!r.ok) return;
  assert.deepEqual(r.content.aclaracionesProductos, [
    { producto: ["Analgésico Inventado 400"], pregunta: "presentación", opciones: ["x10", "x20"], pregunta2: null, opciones2: [] },
    { producto: ["venda inventada", "vendaje inventado"], pregunta: "tipo", opciones: ["elástica", "de gasa", "autoadhesiva"], pregunta2: "ancho", opciones2: ["5 cm", "7,5 cm", "10 cm"] },
  ]);
});

test("aclaraciones de productos: la hoja vacía o ausente no pregunta nada, y una fila mal cargada frena en su celda", () => {
  const empty = filled();
  empty[CLAR] = [empty[CLAR][0]];
  const none = filled();
  delete none[CLAR];
  for (const t of [empty, none]) {
    const r = run(t);
    assert.equal(r.ok, true, r.ok ? "" : r.issues.map(formatIssue).join(" | "));
    if (r.ok) assert.deepEqual(r.content.aclaracionesProductos, []);
  }
  const one = filled();
  expectIssue(one, CLAR, add(one, CLAR, { "producto o familia": "Jarabe Inventado", "qué preguntar": "tamaño", opciones: "120 ml" }), "opciones");
  const half = filled();
  expectIssue(half, CLAR, add(half, CLAR, { "producto o familia": "Jarabe Inventado", "qué preguntar": "tamaño", opciones: "120 ml; 200 ml", "segunda pregunta": "sabor" }), "opciones 2");
});

console.log(`\nagent/knowledge/workbook: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
