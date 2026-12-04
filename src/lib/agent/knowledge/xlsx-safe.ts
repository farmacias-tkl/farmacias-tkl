/**
 * Abre un Excel subido por un usuario sin gastar más memoria que la permitida.
 *
 * Un .xlsx es un archivo comprimido: uno chico en disco puede expandirse a millones de celdas.
 * Por eso el libro no se le pasa directo a la librería de Excel. Antes:
 *
 *  1. se lee el índice del comprimido y se suman los tamaños que declara, de todas las partes;
 *  2. se descomprime cada parte con un tope duro de bytes, diga lo que diga el índice;
 *  3. se cuentan hojas, filas y celdas en el XML, sin armar el libro;
 *  4. a la librería le llega una lista cerrada de partes: nada que no se haya contado.
 *
 * Cualquier exceso rechaza el libro entero: nunca se devuelve una parte de las filas. Lo que
 * recibe la librería es un comprimido rearmado acá, solo con las partes de texto ya medidas.
 *
 * PURO: sin base, sin red y sin registros. Los rechazos son códigos, sin contenido.
 */
import { inflateRawSync } from "node:zlib";

export const XLSX_LIMITS = {
  /** Tamaño del archivo subido. */
  fileBytes: 2 * 1024 * 1024,
  /** Partes dentro del comprimido. */
  entries: 200,
  /** Bytes descomprimidos, sumando todas las partes. */
  inflatedBytes: 16 * 1024 * 1024,
  sheets: 30,
  rowsPerSheet: 10_000,
  /** Celdas, sumando todas las hojas. */
  cells: 300_000,
  /** Largo de una celda de texto. */
  cellChars: 2_000,
} as const;

export type XlsxRejection =
  | "too_big"            // el archivo supera el tope de tamaño
  | "not_xlsx"           // no es un Excel .xlsx legible
  | "too_many_entries"
  | "inflated_too_big"   // descomprimido supera el tope (declarado o real)
  | "too_many_sheets"
  | "too_many_rows"
  | "too_many_cells";

export type SafeXlsxResult =
  | { ok: true; /** Comprimido rearmado, sin compresión, listo para la librería de Excel. */ bytes: Buffer; sheets: number; rows: number; cells: number }
  | { ok: false; code: XlsxRejection };

export function xlsxRejectionMessage(code: XlsxRejection): string {
  switch (code) {
    case "too_big": return "El archivo supera los 2 MB.";
    case "not_xlsx": return "El archivo no es un Excel (.xlsx) que se pueda leer.";
    case "too_many_entries": return "El archivo tiene demasiadas partes internas.";
    case "inflated_too_big": return "El archivo es demasiado grande al descomprimirlo.";
    case "too_many_sheets": return "El libro tiene demasiadas hojas.";
    case "too_many_rows": return "Una hoja tiene demasiadas filas.";
    case "too_many_cells": return "El libro tiene demasiadas celdas.";
  }
}

interface Entry { name: string; method: number; compressedSize: number; declaredSize: number; localOffset: number }

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const ZIP64_LOCATOR = 0x07064b50;

/** Lee el índice (directorio central). `null` = no es un comprimido que se pueda leer acá. */
function readDirectory(buf: Buffer): Entry[] | null {
  // El cierre del índice está al final, con un comentario de hasta 65535 bytes detrás.
  const from = Math.max(0, buf.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = buf.length - 22; i >= from; i--) {
    if (buf.readUInt32LE(i) === EOCD && i + 22 + buf.readUInt16LE(i + 20) === buf.length) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  if (eocd >= 20 && buf.readUInt32LE(eocd - 20) === ZIP64_LOCATOR) return null;
  const disk = buf.readUInt16LE(eocd + 4);
  const total = buf.readUInt16LE(eocd + 10);
  const dirSize = buf.readUInt32LE(eocd + 12);
  const dirOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || total === 0xffff || dirOffset === 0xffffffff || dirOffset + dirSize > eocd) return null;

  const entries: Entry[] = [];
  const seen = new Set<string>();
  let p = dirOffset;
  for (let i = 0; i < total; i++) {
    if (p + 46 > eocd || buf.readUInt32LE(p) !== CENTRAL) return null;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const declaredSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLen + extraLen + commentLen > eocd) return null;
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    // Cifrado, otro método de compresión, tamaños de 64 bits o un nombre repetido: no se lee.
    if (flags & 0x1) return null;
    if (method !== 0 && method !== 8) return null;
    if (compressedSize === 0xffffffff || declaredSize === 0xffffffff || localOffset === 0xffffffff) return null;
    if (seen.has(name)) return null;
    seen.add(name);
    entries.push({ name, method, compressedSize, declaredSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

class TooBig extends Error {}

/** Descomprime una parte con un tope duro. `null` = la parte no se puede leer. */
function inflateEntry(buf: Buffer, e: Entry, budget: number): Buffer | null {
  const h = e.localOffset;
  if (h + 30 > buf.length || buf.readUInt32LE(h) !== LOCAL) return null;
  const start = h + 30 + buf.readUInt16LE(h + 26) + buf.readUInt16LE(h + 28);
  const end = start + e.compressedSize;
  if (end > buf.length) return null;
  const data = buf.subarray(start, end);
  if (e.method === 0) {
    if (data.length > budget) throw new TooBig();
    return data;
  }
  try {
    return inflateRawSync(data, { maxOutputLength: budget });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new TooBig();
    return null;
  }
}

function countOccurrences(buf: Buffer, needles: string[]): number {
  let n = 0;
  for (const needle of needles) {
    let i = buf.indexOf(needle);
    while (i !== -1) { n++; i = buf.indexOf(needle, i + needle.length); }
  }
  return n;
}

let crcTable: Uint32Array | null = null;
function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Arma un comprimido sin compresión con esas partes. */
export function storedZip(parts: Array<{ name: string; data: Buffer }>): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const part of parts) {
    const name = Buffer.from(part.name, "utf8");
    const crc = crc32(part.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // nombres en UTF-8
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(part.data.length, 18);
    local.writeUInt32LE(part.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(CENTRAL, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(part.data.length, 20);
    dir.writeUInt32LE(part.data.length, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt32LE(offset, 42);
    chunks.push(local, name, part.data);
    central.push(dir, name);
    offset += 30 + name.length + part.data.length;
  }
  const dirBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(dirBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, dirBytes, end]);
}

/** Deja solo los elementos `<tag …/>` que cumplen la condición. */
function keepElements(xml: Buffer, tag: string, keep: (attr: (name: string) => string | null) => boolean): Buffer {
  const out = xml.toString("utf8").replace(new RegExp(`<${tag}\\b[^>]*?/?>(\\s*</${tag}>)?`, "g"), (el) => {
    const attr = (name: string) => el.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`))?.[1] ?? el.match(new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`))?.[1] ?? null;
    return keep(attr) ? el : "";
  });
  return Buffer.from(out, "utf8");
}

/** La hoja hasta el final de sus celdas, cerrada. `null` si no tiene bloque de celdas. */
function onlySheetData(xml: Buffer): Buffer | null {
  const text = xml.toString("utf8");
  const m = /<\/((?:[A-Za-z0-9_]+:)?)sheetData\s*>|<((?:[A-Za-z0-9_]+:)?)sheetData\s*\/>/.exec(text);
  if (!m) return null;
  // Una fórmula sin su resultado guardado: la librería la descarta como si la celda estuviera
  // vacía. Se la convierte en una celda con error, para que el importador la vea.
  const cells = text.slice(0, m.index + m[0].length).replace(
    /<c\b([^>]*)>\s*<f\b[^>]*(?:\/>|>[^<]*<\/f>)\s*<\/c>/g,
    (_all, attrs: string) => `<c${attrs.replace(/\st\s*=\s*"[^"]*"/, "")} t="e"><v>#VALUE!</v></c>`,
  );
  return Buffer.from(`${cells}</${m[1] ?? m[2] ?? ""}worksheet>`, "utf8");
}

const SHEET_PART = /^xl\/worksheets\/[^/]+\.xml$/;
/**
 * Lista cerrada de lo que recibe la librería: el índice de tipos, el libro, sus relaciones, los
 * textos compartidos, los estilos y las hojas comunes (que son las que se cuentan). Todo lo
 * demás no pasa: otros formatos de libro, hojas de macros o de gráficos, imágenes, vínculos.
 */
const PASSED_PART = /^(\[Content_Types\]\.xml|_rels\/\.rels|xl\/workbook\.xml|xl\/_rels\/workbook\.xml\.rels|xl\/sharedStrings\.xml|xl\/styles\.xml|xl\/worksheets\/[^/]+\.xml)$/;

export function openXlsxSafely(file: Uint8Array, limits: typeof XLSX_LIMITS = XLSX_LIMITS): SafeXlsxResult {
  if (file.byteLength > limits.fileBytes) return { ok: false, code: "too_big" };
  const buf = Buffer.isBuffer(file) ? file : Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  if (buf.length < 22 || buf.readUInt32LE(0) !== LOCAL) return { ok: false, code: "not_xlsx" };

  const entries = readDirectory(buf);
  if (!entries) return { ok: false, code: "not_xlsx" };
  if (entries.length > limits.entries) return { ok: false, code: "too_many_entries" };
  // Lo que declara el índice, de todas las partes: también las que no se van a leer.
  let declared = 0;
  for (const e of entries) declared += e.declaredSize;
  if (declared > limits.inflatedBytes) return { ok: false, code: "inflated_too_big" };
  if (entries.filter((e) => SHEET_PART.test(e.name)).length > limits.sheets) return { ok: false, code: "too_many_sheets" };

  // Lo que ocupa de verdad. El tope se cuenta sobre todas las partes, se usen o no.
  const parts: Array<{ name: string; data: Buffer }> = [];
  let real = 0;
  let sheets = 0, rows = 0, cells = 0;
  try {
    for (const e of entries) {
      const data = inflateEntry(buf, e, limits.inflatedBytes - real);
      if (!data) return { ok: false, code: "not_xlsx" };
      real += data.length;
      if (!PASSED_PART.test(e.name)) continue;
      // Una definición de entidades puede hacer crecer el texto al leerlo: no se admite.
      if (data.includes("<!DOCTYPE") || data.includes("<!ENTITY")) return { ok: false, code: "not_xlsx" };
      let part = data;
      if (SHEET_PART.test(e.name)) {
        // De una hoja pasan solo sus celdas. Lo que viene después (vínculos, celdas combinadas,
        // validaciones) declara rangos que la librería recorre entero, y acá no se usa.
        const trimmed = onlySheetData(data);
        if (!trimmed) return { ok: false, code: "not_xlsx" };
        part = trimmed;
        sheets++;
        // Con o sin prefijo de espacio de nombres ("<x:row"): contar de más no hace daño.
        const sheetRows = countOccurrences(data, ["<row ", "<row>", ":row ", ":row>"]);
        if (sheetRows > limits.rowsPerSheet) return { ok: false, code: "too_many_rows" };
        rows += sheetRows;
        cells += countOccurrences(data, ["<c ", "<c>", ":c ", ":c>"]);
        if (cells > limits.cells) return { ok: false, code: "too_many_cells" };
      }
      parts.push({ name: e.name, data: part });
    }
  } catch (err) {
    if (err instanceof TooBig) return { ok: false, code: "inflated_too_big" };
    throw err;
  }
  const names = new Set(parts.map((p) => p.name));
  if (!names.has("[Content_Types].xml") || !names.has("xl/workbook.xml")) return { ok: false, code: "not_xlsx" };

  // El índice de tipos y las relaciones se reescriben para que nombren solo las partes que
  // pasan: la librería busca las hojas por relación, y no tiene que encontrar ninguna que no
  // se haya contado (ni pedir una que no está).
  for (const part of parts) {
    if (part.name === "[Content_Types].xml") {
      part.data = keepElements(part.data, "Override", (attr) => names.has((attr("PartName") ?? "").replace(/^\//, "")));
    } else if (part.name.endsWith(".rels")) {
      const base = part.name === "_rels/.rels" ? "" : "xl/";
      // Cada parte, una sola vez: dos hojas del libro no pueden leer la misma hoja contada.
      const used = new Set<string>();
      part.data = keepElements(part.data, "Relationship", (attr) => {
        if (attr("TargetMode") === "External") return false;
        const target = attr("Target") ?? "";
        const name = target.startsWith("/") ? target.slice(1) : base + target;
        if (!names.has(name) || used.has(name)) return false;
        used.add(name);
        return true;
      });
    }
  }

  return { ok: true, bytes: storedZip(parts), sheets, rows, cells };
}
