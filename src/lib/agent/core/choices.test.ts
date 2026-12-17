/**
 * Las opciones cerradas de la clasificación, y qué sucursal vale según lo que eligió el modelo y
 * lo que escribió el cliente (16/12). Datos inventados.
 *
 *   npx tsx src/lib/agent/core/choices.test.ts
 */
import assert from "node:assert/strict";
import type { KnownBranch } from "./branch-question";
import { GENERAL_APPLICATIONS, placeOptions, readNamedPlace, serviceOptions } from "./choices";
import type { ServiceRow } from "./service-flow";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const BRANCHES: KnownBranch[] = [
  { id: "1", name: "Tilo", locality: "CABA", neighborhoods: ["Loma Falsa"] }, { id: "2", name: "TKL Ámbar", locality: "CABA", neighborhoods: ["Loma Falsa", "Barrio Imaginario"] },
  { id: "3", name: "Rosal", locality: "Pueblo Inventado" }, { id: "4", name: "Villa Ficticia", locality: "Villa Ficticia" }, { id: "5", name: "Laurel", locality: "Villa Ficticia" },
];
const OPTIONS = placeOptions(BRANCHES);
const option = (id: string) => { const o = OPTIONS.find((x) => x.id === id); assert.ok(o, id); return o; };
const read = (text: string, choice?: string | null, extra: { masked?: boolean; earlier?: string[] } = {}) =>
  readNamedPlace({ choice: choice === undefined ? undefined : choice === null ? null : option(choice), text, masked: extra.masked ?? false, earlier: extra.earlier ?? [], branches: BRANCHES });
const one = (id: string, by: "name" | "zone" = "name", current = true) => ({ kind: "branches", ids: [id], by, current });

test("las opciones: cada sucursal y cada zona una vez, con una clave que se entiende", () => {
  assert.deepEqual(OPTIONS.map((o) => [o.id, o.kind, o.name, o.branchIds.join("")]), [
    ["sucursal_tilo", "sucursal", "Tilo", "1"], ["sucursal_ambar", "sucursal", "Ámbar", "2"], ["sucursal_rosal", "sucursal", "Rosal", "3"], ["sucursal_villa_ficticia", "sucursal", "Villa Ficticia", "4"], ["sucursal_laurel", "sucursal", "Laurel", "5"],
    ["zona_caba", "localidad", "CABA", "12"], ["zona_loma_falsa", "barrio", "Loma Falsa", "12"], ["zona_barrio_imaginario", "barrio", "Barrio Imaginario", "2"], ["zona_pueblo_inventado", "localidad", "Pueblo Inventado", "3"], ["zona_villa_ficticia", "localidad", "Villa Ficticia", "45"],
  ]);
});
test("los servicios de la hoja, y «aplicaciones en general» si hay vacunas o inyecciones", () => {
  const row = (service: string, branchId = "1"): ServiceRow => ({ key: `servicios/${branchId}/${service}`, branchId, service, available: true, conditions: null, alternativeBranchId: null });
  assert.deepEqual(serviceOptions([row("Aplicación de vacunas"), row("Aplicación de vacunas", "2"), row("Toma de presión"), row("Sistema de puntos")]).map((o) => [o.id, o.kinds.join("+")]),
    [["aplicacion_de_vacunas", "vacunas"], ["toma_de_presion", "presion"], ["sistema_de_puntos", ""], [GENERAL_APPLICATIONS, "inyecciones+vacunas"]]);
  assert.deepEqual(serviceOptions([row("Sistema de puntos")]).map((o) => o.id), ["sistema_de_puntos"]);
});
test("vale la que eligió el modelo, aunque el texto no tenga el nombre exacto", () => {
  assert.deepEqual(read("¿a qué hora cierra la del tylo?", "sucursal_tilo"), one("1"));
  assert.deepEqual(read("¿abren en pueblo inventado?", "zona_pueblo_inventado"), one("3", "zone"));
});
test("una zona con varias: todas las de ahí; una sucursal que se llama como la zona, también", () => {
  assert.deepEqual(read("la de villa ficticia", "zona_villa_ficticia"), { kind: "branches", ids: ["4", "5"], by: "zone", current: true });
  assert.deepEqual(read("la de villa ficticia", "sucursal_villa_ficticia"), { kind: "branches", ids: ["4", "5"], by: "zone", current: true });
  // Nombró la zona y la sucursal: la sucursal.
  assert.deepEqual(read("la Laurel de Villa Ficticia", "zona_villa_ficticia"), one("5"));
});
test("el modelo dice una y el texto nombra otra: no se elige", () => {
  assert.deepEqual(read("¿a qué hora abre Rosal?", "sucursal_tilo"), { kind: "conflict" });
});
test("el texto nombra dos: van las dos, diga lo que diga el modelo", () => {
  assert.deepEqual(read("¿a qué hora cierran Tilo y Rosal?", "sucursal_tilo"), { kind: "branches", ids: ["1", "3"], by: "zone", current: true, each: true });
  assert.deepEqual(read("¿a qué hora cierran Tilo y Rosal?", null), { kind: "branches", ids: ["1", "3"], by: "zone", current: true, each: true });
});
test("el modelo dice que no nombra ninguna: ninguna, salvo que el filtro haya tapado el lugar", () => {
  assert.deepEqual(read("¿a qué hora cierran hoy?", null), { kind: "none" });
  // El texto tiene el nombre de una: puede ser o no la sucursal. No se contesta por otra, se pregunta.
  assert.deepEqual(read("salgo de la obra del rosal a las cinco, ¿abren?", null), { kind: "conflict" });
  assert.deepEqual(read("vivo en barrio imaginario, ¿aplican vacunas?", null, { masked: true }), one("2", "zone"));
  // Una calle que se llama como una sucursal no es la sucursal.
  assert.deepEqual(read("vivo en rosal 450, ¿aplican vacunas?", null, { masked: true }), { kind: "none" });
});
test("un día o una hora no son la altura de una calle", () => {
  for (const t of ["¿Rosal abre el 25 de diciembre?", "¿Rosal abre el 25?", "rosal abre el 25/12", "¿Rosal hasta las 20?", "¿Rosal día 24?"]) assert.deepEqual(read(t), one("3"), t);
  assert.deepEqual(read("estoy en rosal 450"), { kind: "none" });
});
test("la que nombra para descartarla no cuenta", () => {
  assert.deepEqual(read("no la de Tilo, ¿a qué hora cierra Rosal?", "sucursal_rosal"), one("3"));
  assert.deepEqual(read("la de Tilo no, ¿abren hoy? digo, no en Tilo", null), { kind: "conflict" });
});
test("sin lo que dice el modelo (falló la clasificación), se lee del texto", () => {
  assert.deepEqual(read("¿aplican vacunas en Rosal?"), one("3"));
  assert.deepEqual(read("¿aplican vacunas?"), { kind: "none" });
});
test("la nombrada antes sigue valiendo, la última que nombró; una zona con varias, no", () => {
  assert.deepEqual(read("¿y mañana?", null, { earlier: ["¿a qué hora cierra Rosal?", "¿abre Tilo?"] }), one("3", "name", false));
  assert.deepEqual(read("¿y mañana?", "sucursal_rosal", { earlier: ["¿a qué hora cierra Rosal?"] }), one("3", "name", false));
  assert.deepEqual(read("¿y Tilo?", "sucursal_tilo", { earlier: ["¿a qué hora cierra Rosal?"] }), one("1"));
  assert.deepEqual(read("¿y mañana?", null, { earlier: ["¿abren en loma falsa?"] }), { kind: "none" });
});

console.log(`\ncore/choices: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
