/**
 * Textos de la planilla que niegan una obra social (knowledge/denial.ts).
 *
 *   npx tsx src/lib/agent/knowledge/denial.test.ts
 */
import assert from "node:assert/strict";
import { deniesInsurer, sectionsDenyingInsurer } from "./denial";
import { BRANCH_A, sampleContent } from "./fixture";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

test("reconoce las formas de decir que no se trabaja con una obra social", () => {
  for (const t of ["Con tu cobertura no hay convenio.", "No tenemos convenio con esa prepaga.", "No trabajamos con Obra Inventada.", "En esta sucursal no se trabaja con obras sociales.",
    "No aceptamos esa obra social.", "No atendemos prepagas.", "Sin convenio por el momento."]) assert.equal(deniesInsurer(t), true, t);
});

test("un 'no' que habla de otra cosa no cuenta", () => {
  for (const t of ["No trabajamos los domingos.", "No aceptamos cheques.", "Esta sucursal no tiene las promociones de la cadena. Podés retirar en otra.", "Se retira en el mostrador.", "No hacemos envíos los feriados."]) assert.equal(deniesInsurer(t), false, t);
});

test("dice en qué secciones hay un texto así; el conocimiento de prueba no tiene ninguno", () => {
  assert.deepEqual(sectionsDenyingInsurer(sampleContent()), []);
  const content = sampleContent();
  content.retiro = [{ branchId: BRANCH_A, texto: "Se retira en el mostrador. No trabajamos con Obra Inventada." }];
  content.promocionesPorSucursal = content.promocionesPorSucursal.map((p) => (p.texto === null ? p : { ...p, texto: "Con tu cobertura no hay convenio." }));
  assert.deepEqual(sectionsDenyingInsurer(content), ["retiro", "promocionesPorSucursal"]);
  // La nota para el operador no le llega al cliente: ahí se puede decir.
  const note = sampleContent();
  note.obrasSociales = note.obrasSociales.map((o) => ({ ...o, nota: "No trabajamos con el plan básico." }));
  assert.deepEqual(sectionsDenyingInsurer(note), []);
});

console.log(`\nagent/knowledge/denial: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
