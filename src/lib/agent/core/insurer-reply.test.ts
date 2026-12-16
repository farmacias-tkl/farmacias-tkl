/**
 * La respuesta sobre una obra social con la lista agrupada por zona y la sucursal o la zona que
 * nombra el cliente (16/12). Datos inventados.
 *
 *   npx tsx src/lib/agent/core/insurer-reply.test.ts
 */
import assert from "node:assert/strict";
import { knowledgeSource } from "../knowledge/source";
import { sampleContent } from "../knowledge/fixture";
import { insurerOutcome, type InsurerContext } from "./insurer-reply";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const PLACES: Array<[string, string, string]> = [["s-tilo", "Tilo", "CABA"], ["s-ambar", "Ámbar", "CABA"], ["s-rosal", "Rosal", "Pueblo Inventado"], ["s-villa", "Villa Ficticia", "Villa Ficticia"], ["s-laurel", "Laurel", "Villa Ficticia"]];
const NAMES = Object.fromEntries(PLACES.map(([id, name]) => [id, name]));
/** Alfa se trabaja en todas menos las que se digan. */
function ask(except: string[], extra: Partial<InsurerContext> = {}) {
  const content = sampleContent();
  content.sucursales = PLACES.map(([branchId, , localidad]) => ({ branchId, atiendePublico: true, direccion: null, localidad, referencia: null }));
  content.obrasSocialesSiaf = [];
  content.obrasSocialesManual = PLACES.map(([branchId]) => ({ branchId, obraSocialId: "os-alfa", seTrabaja: !except.includes(branchId) }));
  content.envios = []; content.horarios = []; content.feriados = []; content.servicios = []; content.promocionesPorSucursal = [];
  const r = insurerOutcome("os-alfa", { knowledge: knowledgeSource(content, 1), mode: "inquiry", branchId: null, branchNames: NAMES, ...extra });
  assert.ok(r.ok);
  return r;
}

test("una consulta: las que sí, agrupadas por zona, sin decir cuál no", () => {
  const r = ask(["s-laurel"]);
  assert.equal(r.text, "Sí, trabajamos con Obra Social Alfa en CABA: Ámbar y Tilo, y en Provincia: Rosal (Pueblo Inventado) y Villa Ficticia.");
  assert.ok(!r.text.includes("menos") && !r.text.includes("Laurel"));
});
test("todas: como antes", () => {
  assert.equal(ask([]).text, "Sí, trabajamos con Obra Social Alfa en todas nuestras sucursales.");
});
test("la sucursal nombrada la trabaja: se dice primero esa", () => {
  assert.equal(ask(["s-laurel"], { branchId: "s-rosal" }).text, "Sí, en TKL Rosal trabajamos con Obra Social Alfa. También en CABA: Ámbar y Tilo, y en Provincia: Villa Ficticia.");
});
test("la sucursal nombrada no la trabaja: dónde sí, sin negar nada", () => {
  const r = ask(["s-laurel"], { branchId: "s-laurel" });
  assert.equal(r.text, "Trabajamos con Obra Social Alfa en CABA: Ámbar y Tilo, y en Provincia: Rosal (Pueblo Inventado) y Villa Ficticia.");
});
test("nombra una zona con varias: las de esa zona que la trabajan", () => {
  assert.equal(ask(["s-tilo"], { zoneIds: ["s-villa", "s-laurel"] }).text, "Sí, trabajamos con Obra Social Alfa en Provincia: Villa Ficticia y Laurel (Villa Ficticia).");
  assert.equal(ask(["s-laurel"], { zoneIds: ["s-villa", "s-laurel"] }).text, "Sí, trabajamos con Obra Social Alfa en TKL Villa Ficticia.");
});
test("en la zona nombrada ninguna la trabaja: dónde sí", () => {
  assert.equal(ask(["s-laurel", "s-villa"], { zoneIds: ["s-villa", "s-laurel"] }).text, "Trabajamos con Obra Social Alfa en CABA: Ámbar y Tilo, y en Provincia: Rosal (Pueblo Inventado).");
});
test("para retirar donde no se trabaja: las otras, por zona", () => {
  assert.equal(ask(["s-laurel"], { mode: "pickup", branchId: "s-laurel" }).text, "Con Obra Social Alfa podés retirar en CABA: Ámbar o Tilo, o en Provincia: Rosal (Pueblo Inventado) o Villa Ficticia. ¿Alguna te queda cómoda?");
});

console.log(`\ninsurer-reply: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
