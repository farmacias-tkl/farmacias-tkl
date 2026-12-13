/**
 * Planilla de prueba: la planilla modelo completada con el mismo conocimiento que fixture.ts.
 * TODO INVENTADO. La usan las pruebas del importador y las del servicio.
 */
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { BRANCH_A, BRANCH_B, BRANCH_DEPOSITO } from "./fixture";
import { buildTemplateWorkbook } from "./workbook";

export const TODAY = "2026-12-04";
export const BRANCHES = [
  { id: BRANCH_A, name: "Sucursal Inventada A" },
  { id: BRANCH_B, name: "Sucursal Inventada B" },
  { id: BRANCH_DEPOSITO, name: "Depósito Inventado" },
];
export const INPUT = { branches: BRANCHES, today: TODAY };

export type Cell = string | number | boolean | null;
export type Tables = Record<string, Cell[][]>;

export function templateTables(): Tables {
  const wb = XLSX.read(buildTemplateWorkbook(INPUT), { type: "buffer" });
  return Object.fromEntries(wb.SheetNames.map((n) => [n, XLSX.utils.sheet_to_json<Cell[]>(wb.Sheets[n], { header: 1, defval: null, blankrows: true })]));
}
export function build(tables: Tables): Buffer {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(tables)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}
const colOf = (t: Tables, sheet: string, column: string) => {
  const i = t[sheet][0].indexOf(column);
  assert.ok(i >= 0, `no existe la columna ${column} en ${sheet}`);
  return i;
};
/** Completa la fila que coincide con `match`. Devuelve el número de fila de Excel. */
export function set(t: Tables, sheet: string, match: Record<string, Cell>, values: Record<string, Cell>): number {
  const i = t[sheet].findIndex((row, n) => n > 0 && Object.entries(match).every(([c, v]) => row[colOf(t, sheet, c)] === v));
  assert.ok(i > 0, `no encontré la fila en ${sheet}`);
  for (const [c, v] of Object.entries(values)) t[sheet][i][colOf(t, sheet, c)] = v;
  return i + 1;
}
export function add(t: Tables, sheet: string, values: Record<string, Cell>): number {
  const row: Cell[] = t[sheet][0].map(() => null);
  for (const [c, v] of Object.entries(values)) row[colOf(t, sheet, c)] = v;
  t[sheet].push(row);
  return t[sheet].length;
}
export const A = { "sucursal id": BRANCH_A };
export const B = { "sucursal id": BRANCH_B };

/** La planilla modelo completada con el mismo conocimiento que fixture.ts. */
export function filled(): Tables {
  const t = templateTables();
  // Las filas de ejemplo de las aclaraciones se borran, como hace quien no las usa.
  t["Aclaraciones de productos"] = [t["Aclaraciones de productos"][0]];
  set(t, "Direcciones", A, { "atiende público": "sí", "dirección": "Calle Inventada 100", localidad: "Ciudad Inventada" });
  set(t, "Direcciones", B, { "atiende público": "Sí", "dirección": "Avenida Ficticia 200", localidad: "Ciudad Inventada", referencia: "Frente a la plaza" });
  set(t, "Direcciones", { "sucursal id": BRANCH_DEPOSITO }, { "atiende público": "no" });
  for (const dia of ["lunes", "martes", "miércoles", "jueves", "viernes"]) {
    set(t, "Horarios", { ...A, "día": dia }, { "abre 1": "8:00", "cierra 1": "20:00" });
    set(t, "Horarios", { ...B, "día": dia }, { "abre 1": "09:00", "cierra 1": "13:00" });
  }
  set(t, "Horarios", { ...A, "día": "sábado" }, { "abre 1": "9", "cierra 1": "13" });
  set(t, "Horarios", { ...B, "día": "sábado" }, { "abre 1": "9:00", "cierra 1": "13:00" });
  set(t, "Horarios", { ...A, "día": "domingo" }, { cerrado: "sí" });
  set(t, "Feriados", { ...A, fecha: "25/12/2026" }, { cerrado: "sí" });
  set(t, "Feriados", { ...B, fecha: "25/12/2026" }, { abre: "9:00", cierra: "13:00" });
  add(t, "Obras sociales", { identificador: "os-alfa", nombre: "Obra Social Alfa", tipo: "obra social", estado: "se trabaja", "nota para el operador": "Pedir credencial" });
  add(t, "Obras sociales", { identificador: "os-beta", nombre: "Obra Social Beta", estado: "Suspendida" });
  add(t, "Alias de obras sociales", { "obra social": "os-alfa", alias: "Alfa Salud" });
  add(t, "Obras sociales en SIAF", { ...A, sucursal: "Sucursal Inventada A", "código siaf": "001", "nombre en siaf": "O.S. ALFA", "obra social": "os-alfa", "se trabaja": "sí" });
  add(t, "Obras sociales en SIAF", { ...B, "código siaf": "014", "nombre en siaf": "ALFA OBRA SOCIAL", "obra social": "os-alfa", "se trabaja": "sí" });
  add(t, "Obras sociales en SIAF", { ...A, "código siaf": "002", "nombre en siaf": "BETA", "obra social": "os-beta", "se trabaja": "sí" });
  add(t, "Obras sociales por sucursal", { ...B, "obra social": "os-beta", "se trabaja": "no" });
  set(t, "Envíos", { regla: "información general" }, { texto: "Hacemos envíos a domicilio. El costo lo confirma el operador." });
  set(t, "Envíos", { regla: "punto de salida" }, { valor: BRANCH_A });
  set(t, "Envíos", { regla: "sucursales de despacho" }, { valor: `${BRANCH_A},${BRANCH_B}` });
  set(t, "Envíos", { regla: "tarifa 1 límite km" }, { valor: "3" });
  set(t, "Envíos", { regla: "tarifa 1 importe" }, { valor: "1000" });
  set(t, "Retiro", { "sucursal id": "todas" }, { texto: "Se retira en el mostrador con el número de pedido." });
  add(t, "Servicios", { ...A, servicio: "Toma de presión", disponible: "sí", "días y horarios": "Lunes a viernes por la mañana" });
  set(t, "Tienda online", { tema: "cómo se paga" }, { texto: "Se paga al finalizar la compra en el sitio." });
  set(t, "Tienda online", { tema: "dirección del sitio" }, { "dirección web": "https://tienda-inventada.example/compras" });
  // Escritos como los escribe una persona: con espacios, guiones y mayúsculas.
  set(t, "Tienda online", { tema: "whatsapp de atención" }, { whatsapp: "+54 9 11 5555-0100", "atiende desde": "Lunes", "atiende hasta": "viernes", abre: "10:30", cierra: "17:30" });
  set(t, "Tienda online", { tema: "correo de atención" }, { correo: "Tienda@Tienda-Inventada.example" });
  add(t, "Medios de pago", { medio: "Tarjeta de débito", "vale en": "envío, sucursal" });
  // Sin fechas: vale el mes en curso (diciembre de 2026).
  add(t, "Promociones", { identificador: "2026-12-a", ean: "7790000000017", producto: "Crema Inventada 50 g", oferta: "2x1", canal: "ambos", "equivale a": "Crema Ficticia 50 g" });
  add(t, "Promociones", { identificador: "2026-12-b", producto: "Shampoo Inventado 400 ml", oferta: "30%", canal: "exclusivo tienda online", desde: "10/12/2026", hasta: "20/12/2026", condiciones: "Hasta 2 unidades" });
  set(t, "Promociones por sucursal", A, { "tiene promociones": "sí" });
  set(t, "Promociones por sucursal", B, { "tiene promociones": "no", texto: "Esta sucursal no tiene las promociones de la cadena. Podés retirar en otra." });
  return t;
}
