/**
 * La zona de envío que nombra el cliente, y qué se contesta de una obra social con envío (17/12). Datos inventados.
 *
 *   npx tsx src/lib/agent/core/delivery-zone.test.ts
 */
import assert from "node:assert/strict";
import { askDeliveryZoneText, zoneNamedIn } from "./delivery-zone";
import { insurerOutcome } from "./insurer-reply";
import { KNOWLEDGE } from "../sim/cases";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
const zone = (name: string, originBranchId: string, localities: string[]) => ({ name, originBranchId, localities, fare: null });
const PLACES = {
  zones: [zone("CABA", "s1", ["CABA"]), zone("Villa Ficticia y alrededores", "s2", ["Villa Ficticia", "Pueblo Inventado"]), zone("Munro", "s3", ["Munro", "Villa Adelina"])],
  branches: [{ locality: "CABA", neighborhoods: ["Loma Falsa"] }, { locality: "Villa Ficticia", neighborhoods: ["Barrio Imaginario"] }],
};
const named = (text: string, bare = false) => zoneNamedIn(text, PLACES, bare)?.name ?? null;

test("la zona que nombra, con el envío", () => {
  assert.equal(named("¿Trabajan con Obra Social Alfa con envío a Villa Ficticia?"), "Villa Ficticia y alrededores");
  assert.equal(named("es para mandar a pueblo inventado"), "Villa Ficticia y alrededores");
  assert.equal(named("¿Hacen envíos a Palermo?"), "CABA", "un barrio de la ciudad");
  assert.equal(named("soy de capital federal"), "CABA");
  assert.equal(named("vivo en Loma Falsa"), "CABA", "un barrio cercano de una sucursal de esa localidad");
  assert.equal(named("¿Y a Villa Adelina llegan?"), "Munro");
  assert.equal(named("el envío es para la zona de Munro"), "Munro");
});
test("lo que no alcanza", () => {
  assert.equal(named("¿Trabajan con Obra Social Alfa con envío?"), null);
  assert.equal(named("Palermo"), null, "un lugar suelto, sin que se le haya preguntado");
  assert.equal(named("¿Llegan a Florida 100?"), null, "es una calle con su altura");
  assert.equal(named("a Villa Ficticia o a Munro"), null, "dos zonas");
  assert.equal(named("a Ciudad Imaginaria"), null, "fuera de las zonas");
  assert.equal(named("¿Atienden Munro Salud?"), null, "sin decir que es a dónde va");
});
test("al contestar la pregunta, un lugar suelto alcanza", () => {
  assert.equal(named("Palermo", true), "CABA");
  assert.equal(named("es en munro", true), "Munro");
  assert.equal(named("Calle Inventada 123, Villa Adelina", true), "Munro", "la localidad de la dirección");
  assert.equal(named("Calle Inventada 123", true), null);
  assert.equal(named("gracias", true), null);
});

test("con envío se mira la sucursal que despacha a esa zona", () => {
  const { source, branchNames } = KNOWLEDGE.zonas_envio();
  const at = (id: string, deliveryOriginId: string | null | undefined) => { const o = insurerOutcome(id, { knowledge: source!, mode: "delivery", branchId: null, branchNames, deliveryOriginId }); return o.ok ? o.text : o.reason; };
  const yes = (name: string) => `Sí, trabajamos con ${name}. Un operador te confirma la cobertura de tu receta.`;
  // Alfa: en todas menos Laurel, que despacha a Villa Ficticia.
  assert.equal(at("os-alfa", "s-ambar"), yes("Obra Social Alfa"));
  assert.equal(at("os-alfa", "s-laurel"), "INSURER_NOT_ACCEPTED");
  assert.equal(at("os-alfa", null), askDeliveryZoneText("Obra Social Alfa"), "no se sabe la zona y depende de ella: se pregunta");
  // Épsilon: en las tres que despachan. No hace falta saber la zona.
  assert.equal(at("os-epsilon", null), yes("Obra Social Épsilon"));
  // Zeta: en ninguna de las que despachan.
  assert.equal(at("os-zeta", null), "INSURER_NOT_ACCEPTED");
  assert.equal(at("os-zeta", "s-rosal"), "INSURER_NOT_ACCEPTED");
  // Sin el dato de la zona (un pedido cuya dirección no se ubicó): la lista de despacho, como antes.
  assert.equal(at("os-alfa", undefined), yes("Obra Social Alfa"));
  // Un programa, igual.
  assert.equal(at("prog-gamma", "s-laurel"), "INSURER_NOT_ACCEPTED");
  assert.equal(at("prog-gamma", null), askDeliveryZoneText("Programa Gamma"));
  assert.equal(at("prog-gamma", "s-ambar"), "Sí, trabajamos con Programa Gamma. Al armar tu pedido validamos el descuento y te lo confirmamos.");
});
test("sin la hoja de zonas, la lista de despacho", () => {
  const { source, branchNames } = KNOWLEDGE.zonas();
  const o = insurerOutcome("os-alfa", { knowledge: source!, mode: "delivery", branchId: null, branchNames, deliveryOriginId: null });
  assert.equal(o.ok && o.text, "Sí, trabajamos con Obra Social Alfa. Un operador te confirma la cobertura de tu receta.");
});

console.log(`\nagent/core/delivery-zone: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
