/**
 * Control de teléfonos, correos y documentos en las celdas de texto. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/knowledge/pii.test.ts
 */
import assert from "node:assert/strict";
import { piiKind } from "./pii";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

test("un teléfono, con o sin separadores, se detecta", () => {
  for (const t of ["Llamar al 1155550000", "tel 11 5555-0000", "(011) 5555 0000", "+54 9 11 5555 0000"]) {
    assert.equal(piiKind(t), "numero", t);
  }
});

test("un documento o un CUIT se detectan", () => {
  for (const t of ["DNI 30.555.000", "dni 30555000", "CUIT 20-30555000-1"]) assert.equal(piiKind(t), "numero", t);
});

test("un correo se detecta, también con espacios alrededor de la arroba", () => {
  for (const t of ["escribir a persona.inventada@example.com", "persona @ example . com"]) assert.equal(piiKind(t), "correo", t);
});

test("direcciones, horarios, fechas y presentaciones no se confunden", () => {
  for (const t of [
    "Calle Inventada 1234, piso 2", "Avenida 44 N° 1500 esquina 12", "Lunes a viernes de 8 a 12 y de 16 a 20",
    "de 08:00 a 12:30 y de 16:00 a 20:30", "Vale del 01/12/2026 al 31/12/2026", "Hasta el 31.12.2026",
    "Crema Inventada 50 g x 2 unidades", "Ibuprofeno Inventado 600 mg x 20", "2x1", "30% en la segunda unidad",
    "Tope de 2 unidades por compra", "Ruta 8 km 50",
  ]) assert.equal(piiKind(t), null, t);
});

test("un teléfono con prefijo y guiones no pasa por fecha", () => {
  for (const t of ["54-11-5555-0000", "+54-11-5555-0000", "Llamar al 11-15-5555-0000", "31.12.2026.5555", "31-12-20265"]) assert.equal(piiKind(t), "numero", t);
});

test("una fecha no esconde un teléfono que viene después", () => {
  assert.equal(piiKind("Desde el 01/12/2026 llamar al 11 5555 0000"), "numero");
});

console.log(`\nagent/knowledge/pii: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
