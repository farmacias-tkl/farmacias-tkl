/**
 * Apertura segura de un Excel subido. PURO. Los archivos se arman acá, con datos inventados.
 *
 *   npx tsx src/lib/agent/knowledge/xlsx-safe.test.ts
 */
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import * as XLSX from "xlsx";
import { XLSX_LIMITS, openXlsxSafely, storedZip } from "./xlsx-safe";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

/** Comprimido con compresión real. `declared` permite mentir el tamaño en el índice. */
function deflatedZip(parts: Array<{ name: string; data: Buffer; declared?: number }>): Buffer {
  const chunks: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const part of parts) {
    const name = Buffer.from(part.name, "utf8");
    const comp = deflateRawSync(part.data);
    const size = part.declared ?? part.data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(size, 22); local.writeUInt16LE(name.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(comp.length, 20); dir.writeUInt32LE(size, 24); dir.writeUInt16LE(name.length, 28); dir.writeUInt32LE(offset, 42);
    chunks.push(local, name, comp); central.push(dir, name);
    offset += 30 + name.length + comp.length;
  }
  const dirBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(parts.length, 8); end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(dirBytes.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, dirBytes, end]);
}

const xml = (s: string) => Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>${s}`, "utf8");
const BASE = [
  { name: "[Content_Types].xml", data: xml("<Types/>") },
  { name: "xl/workbook.xml", data: xml("<workbook/>") },
];
const sheet = (rows: number, cellsPerRow: number) =>
  xml(`<worksheet><sheetData>${`<row r="1">${'<c r="A1"><v>1</v></c>'.repeat(cellsPerRow)}</row>`.repeat(rows)}</sheetData></worksheet>`);

function realWorkbook(): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["sucursal", "texto"], ["Sucursal Inventada A", "Texto inventado"], ["B", 12.5]]), "Hoja Inventada");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

test("un Excel común pasa, y lo que devuelve lo lee la librería con el mismo contenido", () => {
  const r = openXlsxSafely(realWorkbook());
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.sheets, 1);
  assert.equal(r.rows, 3);
  const wb = XLSX.read(r.bytes, { type: "buffer" });
  assert.deepEqual(XLSX.utils.sheet_to_json(wb.Sheets["Hoja Inventada"], { header: 1 }), [["sucursal", "texto"], ["Sucursal Inventada A", "Texto inventado"], ["B", 12.5]]);
});

test("acepta un Uint8Array que es una ventana de un buffer más grande", () => {
  const file = realWorkbook();
  const big = new Uint8Array(file.length + 10);
  big.set(file, 5);
  assert.equal(openXlsxSafely(big.subarray(5, 5 + file.length)).ok, true);
});

test("más de 2 MB: rechazado por tamaño, sin mirar adentro", () => {
  assert.deepEqual(openXlsxSafely(Buffer.alloc(XLSX_LIMITS.fileBytes + 1)), { ok: false, code: "too_big" });
});

test("algo que no es un Excel: texto, un .xls viejo, un comprimido sin libro", () => {
  assert.deepEqual(openXlsxSafely(Buffer.from("sucursal;texto\nA;B\n")), { ok: false, code: "not_xlsx" });
  assert.deepEqual(openXlsxSafely(Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), Buffer.alloc(600)])), { ok: false, code: "not_xlsx" });
  assert.deepEqual(openXlsxSafely(deflatedZip([{ name: "otra-cosa.xml", data: xml("<a/>") }])), { ok: false, code: "not_xlsx" });
});

test("el índice declara más que el tope: se rechaza sin descomprimir", () => {
  // La parte está rota a propósito: si se intentara descomprimir, el rechazo sería "no es un Excel".
  const zip = deflatedZip([...BASE, { name: "xl/media/relleno.bin", data: Buffer.from("x"), declared: XLSX_LIMITS.inflatedBytes + 1 }]);
  const broken = Buffer.from(zip);
  const at = broken.indexOf("relleno.bin") + "relleno.bin".length;
  broken[at] = 0xff; broken[at + 1] = 0xff;
  assert.deepEqual(openXlsxSafely(broken), { ok: false, code: "inflated_too_big" });
});

test("el índice miente y la parte se expande más que el tope: se corta al descomprimir", () => {
  const bomb = Buffer.alloc(XLSX_LIMITS.inflatedBytes + 1024, 0x20);
  const zip = deflatedZip([...BASE, { name: "xl/sharedStrings.xml", data: bomb, declared: 100 }]);
  assert.ok(zip.length < XLSX_LIMITS.fileBytes);
  assert.deepEqual(openXlsxSafely(zip), { ok: false, code: "inflated_too_big" });
});

test("el tope de bytes cuenta también las partes que no se leen", () => {
  const half = Buffer.alloc(XLSX_LIMITS.inflatedBytes / 2 + 1024, 0x20);
  const zip = deflatedZip([...BASE, { name: "xl/media/a.bin", data: half }, { name: "xl/media/b.bin", data: half }]);
  assert.deepEqual(openXlsxSafely(zip), { ok: false, code: "inflated_too_big" });
});

test("una bomba de 1 GB se rechaza rápido y sin ocupar la memoria", () => {
  // 1 GB de espacios se comprime a alrededor de 1 MB.
  const comp = deflateRawSync(Buffer.alloc(1024 * 1024 * 1024, 0x20), { level: 9 });
  const name = Buffer.from("xl/worksheets/sheet1.xml");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(10, 22); local.writeUInt16LE(name.length, 26);
  const dir = Buffer.alloc(46);
  dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(8, 10); dir.writeUInt32LE(comp.length, 20); dir.writeUInt32LE(10, 24); dir.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + name.length, 12); end.writeUInt32LE(30 + name.length + comp.length, 16);
  const zip = Buffer.concat([local, name, comp, dir, name, end]);
  assert.ok(zip.length < XLSX_LIMITS.fileBytes, `la bomba pesa ${zip.length}`);
  global.gc?.();
  const before = process.memoryUsage().rss;
  const t0 = Date.now();
  const r = openXlsxSafely(zip);
  const ms = Date.now() - t0;
  const grew = process.memoryUsage().rss - before;
  assert.deepEqual(r, { ok: false, code: "inflated_too_big" });
  assert.ok(ms < 2000, `tardó ${ms} ms`);
  assert.ok(grew < 96 * 1024 * 1024, `la memoria creció ${Math.round(grew / 1024 / 1024)} MB`);
});

test("demasiadas filas en una hoja, demasiadas celdas en total, demasiadas hojas", () => {
  assert.deepEqual(openXlsxSafely(deflatedZip([...BASE, { name: "xl/worksheets/sheet1.xml", data: sheet(XLSX_LIMITS.rowsPerSheet + 1, 1) }])), { ok: false, code: "too_many_rows" });
  const wide = sheet(XLSX_LIMITS.rowsPerSheet, 16);
  assert.deepEqual(openXlsxSafely(deflatedZip([...BASE, { name: "xl/worksheets/sheet1.xml", data: wide }, { name: "xl/worksheets/sheet2.xml", data: wide }])), { ok: false, code: "too_many_cells" });
  const many = Array.from({ length: XLSX_LIMITS.sheets + 1 }, (_, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheet(1, 1) }));
  assert.deepEqual(openXlsxSafely(deflatedZip([...BASE, ...many])), { ok: false, code: "too_many_sheets" });
});

test("las filas se cuentan igual con prefijo de espacio de nombres", () => {
  const data = xml(`<x:worksheet><x:sheetData>${'<x:row r="1"><x:c r="A1"/></x:row>'.repeat(XLSX_LIMITS.rowsPerSheet + 1)}</x:sheetData></x:worksheet>`);
  assert.deepEqual(openXlsxSafely(deflatedZip([...BASE, { name: "xl/worksheets/sheet1.xml", data }])), { ok: false, code: "too_many_rows" });
});

test("demasiadas partes, una definición de entidades, un nombre repetido", () => {
  const lots = Array.from({ length: XLSX_LIMITS.entries + 1 }, (_, i) => ({ name: `xl/relleno${i}.xml`, data: xml("<a/>") }));
  assert.deepEqual(openXlsxSafely(deflatedZip(lots)), { ok: false, code: "too_many_entries" });
  const dtd = xml('<!DOCTYPE a [<!ENTITY b "bbbbbbbbbb">]><a>&b;</a>');
  assert.deepEqual(openXlsxSafely(deflatedZip([...BASE, { name: "xl/sharedStrings.xml", data: dtd }])), { ok: false, code: "not_xlsx" });
  assert.deepEqual(openXlsxSafely(deflatedZip([...BASE, BASE[1]])), { ok: false, code: "not_xlsx" });
});

test("las partes que no son texto (imágenes, macros) no llegan a la librería", () => {
  const r = openXlsxSafely(deflatedZip([...BASE, { name: "xl/vbaProject.bin", data: Buffer.from("macro inventada") }, { name: "xl/media/image1.png", data: Buffer.from("png") }]));
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.bytes.includes("macro inventada"), false);
    assert.equal(r.bytes.includes("vbaProject"), false);
  }
});

test("a la librería le llega una lista cerrada: nada de hojas de macros o de gráficos, ni otros formatos de libro", () => {
  const extras = ["xl/workbook.bin", "xl/macrosheets/sheet1.xml", "xl/chartsheets/sheet1.xml", "xl/worksheets/_rels/sheet1.xml.rels", "xl/externalLinks/externalLink1.xml", "xl/worksheets/sub/otra.xml", "docProps/app.xml"];
  const kept = ["xl/sharedStrings.xml", "xl/styles.xml", "xl/_rels/workbook.xml.rels", "_rels/.rels", "xl/worksheets/sheet1.xml"];
  const r = openXlsxSafely(deflatedZip([...BASE, ...[...extras, ...kept].map((name) => ({ name, data: name === "xl/worksheets/sheet1.xml" ? sheet(1, 1) : xml(`<a>${name}</a>`) }))]));
  assert.equal(r.ok, true);
  if (!r.ok) return;
  for (const name of extras) assert.equal(r.bytes.includes(name), false, name);
  for (const name of kept) assert.equal(r.bytes.includes(name), true, name);
});

test("de una hoja pasan solo sus celdas: vínculos y celdas combinadas con rangos enormes no llegan", () => {
  const data = xml('<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><mergeCells><mergeCell ref="A1:XFD1048576"/></mergeCells><hyperlinks><hyperlink ref="A1:XFD1048576" location="x"/></hyperlinks></worksheet>');
  const r = openXlsxSafely(deflatedZip([...BASE, { name: "xl/worksheets/sheet1.xml", data }]));
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.bytes.includes("XFD1048576"), false);
  assert.equal(r.bytes.includes("</sheetData></worksheet>"), true);
  assert.deepEqual(openXlsxSafely(deflatedZip([...BASE, { name: "xl/worksheets/sheet1.xml", data: xml("<worksheet/>") }])), { ok: false, code: "not_xlsx" });
});

test("dos hojas del libro no pueden apuntar a la misma hoja contada", () => {
  const rels = xml('<Relationships><Relationship Id="rId1" Type="t/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="t/worksheet" Target="/xl/worksheets/sheet1.xml"/><Relationship Id="rId3" Type="t/worksheet" Target="https://example.com/x" TargetMode="External"/><Relationship Id="rId4" Type="t/worksheet" Target="macrosheets/sheet1.xml"/></Relationships>');
  const r = openXlsxSafely(deflatedZip([...BASE, { name: "xl/_rels/workbook.xml.rels", data: rels }, { name: "xl/worksheets/sheet1.xml", data: sheet(1, 1) }, { name: "xl/macrosheets/sheet1.xml", data: sheet(1, 1) }]));
  assert.equal(r.ok, true);
  if (!r.ok) return;
  const text = r.bytes.toString("utf8");
  assert.equal(text.includes('Id="rId1"'), true);
  for (const id of ["rId2", "rId3", "rId4"]) assert.equal(text.includes(`Id="${id}"`), false, id);
});

test("el comprimido rearmado se puede volver a abrir", () => {
  const again = openXlsxSafely(storedZip(BASE));
  assert.equal(again.ok, true);
});

console.log(`\nagent/knowledge/xlsx-safe: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
