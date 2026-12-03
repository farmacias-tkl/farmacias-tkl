/**
 * Lector del Excel de saldos bancarios por sucursal (lo usa sync-balances). PURO.
 *
 * El Excel de prueba es inventado y está escrito a mano, sin ninguna librería de Excel
 * (fixtures/make-saldos-inventado.py): la prueba no depende de la librería que lo lee. Sirve
 * para comprobar que una actualización de `xlsx` no cambia lo que se carga.
 *
 *   npx tsx src/lib/integrations/excel-parser.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as XLSX from "xlsx";
import { parseBalancesExcel, resolveBranchId } from "./excel-parser";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

function fixture(): ArrayBuffer {
  const b = readFileSync(join(__dirname, "fixtures", "saldos-inventado.xlsx"));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

test("lee las filas de la primera hoja con sus importes exactos", () => {
  const r = parseBalancesExcel(fixture());
  assert.deepEqual(r.rows, [
    { sucursal: "SUCURSAL INVENTADA A", banco: "BANCO FICTICIO UNO", saldo: 1500000.5, cheques: 20000, saldoAnterior: 1400000, fuentePestana: "SALDOS" },
    { sucursal: "SUCURSAL INVENTADA B", banco: "BANCO FICTICIO DOS", saldo: -2500.75, cheques: null, saldoAnterior: 0, fuentePestana: "SALDOS" },
    { sucursal: "SUCURSAL INVENTADA D", banco: "", saldo: 3200.4, cheques: null, saldoAnterior: null, fuentePestana: "SALDOS" },
  ]);
  assert.equal(r.totalRows, 3);
});

test("solo procesa la primera hoja; la segunda queda registrada como no leída", () => {
  const r = parseBalancesExcel(fixture());
  assert.deepEqual(r.sheetsProcessed, ["SALDOS"]);
  assert.deepEqual(r.sheetsSkipped, ["OTRA"]);
  assert.equal(r.rows.some((x) => x.sucursal.includes("NO SE LEE")), false);
});

test("una fila con sucursal y sin saldo se saltea con un aviso; una sin sucursal, en silencio", () => {
  const r = parseBalancesExcel(fixture());
  assert.equal(r.warnings.length, 1);
  assert.ok(r.warnings[0].includes("fila 8"));
  assert.ok(r.warnings[0].includes("SUCURSAL INVENTADA C"));
  assert.equal(r.rows.some((x) => x.saldo === 999), false);
});

test("el título y la fecha de la fila 1 no se confunden con datos", () => {
  const r = parseBalancesExcel(fixture());
  assert.equal(r.rows.some((x) => x.sucursal.includes("SALDOS BANCARIOS")), false);
});

test("una hoja sin encabezado SALDO en la columna C se ignora con un aviso", () => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["SUCURSAL", "SALDO"], ["Sucursal Inventada A", 10]]), "HOJA");
  const out = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const r = parseBalancesExcel(out);
  assert.deepEqual(r.rows, []);
  assert.deepEqual(r.sheetsSkipped, ["HOJA"]);
  assert.equal(r.warnings.length, 1);
});

test("lo que la propia librería escribe, lo vuelve a leer igual", () => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ["TÍTULO INVENTADO", new Date(Date.UTC(2026, 10, 30))],
    ["SUCURSAL", "BANCO", "SALDO", "CHEQUES", "SALDO ANTERIOR"],
    ["Sucursal Inventada A", "Banco Ficticio Uno", 100.25, 1, 99],
  ]), "SALDOS");
  const out = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  assert.deepEqual(parseBalancesExcel(out).rows, [
    { sucursal: "SUCURSAL INVENTADA A", banco: "BANCO FICTICIO UNO", saldo: 100.25, cheques: 1, saldoAnterior: 99, fuentePestana: "SALDOS" },
  ]);
});

test("la sucursal se resuelve por nombre o por alias, sin distinguir mayúsculas ni espacios", () => {
  const branches = [
    { id: "b1", name: "Sucursal Inventada A", aliases: [] },
    { id: "b2", name: "Otra", aliases: ["sucursal  inventada b"] },
  ];
  const r = parseBalancesExcel(fixture());
  assert.deepEqual(r.rows.map((x) => resolveBranchId(x.sucursal, branches)), ["b1", "b2", null]);
});

console.log(`\nintegrations/excel-parser (xlsx ${XLSX.version}): ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
