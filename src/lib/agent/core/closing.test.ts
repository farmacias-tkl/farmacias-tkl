/**
 * El cierre: qué mensajes son solo un agradecimiento o un "ok". PURO.
 *
 *   npx tsx src/lib/agent/core/closing.test.ts
 */
import assert from "node:assert/strict";
import { isClosingOnly } from "./closing";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

test("un agradecimiento o un cierre, y nada más", () => {
  for (const text of ["Gracias", "gracias!", "Muchas gracias", "Mil gracias!!", "Ok", "ok gracias", "Okey", "Dale", "Dale, gracias", "Listo", "Listo, muchas gracias", "Perfecto", "Perfecto, gracias!",
    "Genial", "Buenísimo, gracias", "Joya", "Bárbaro", "Muy amable, gracias", "Gracias, igualmente", "👍", "🙏", "Gracias 🙏", "Ok 👍", "Chau, gracias", "Hasta luego", "Saludos", "Gracias, buen día",
    "Bueno, gracias", "Excelente", "De nada", "Gracias por todo", "Graciasss", "Okk"]) {
    assert.equal(isClosingOnly(text), true, text);
  }
});

test("con una consulta, un pedido, una queja o cualquier otra cosa, no", () => {
  for (const text of ["Gracias, ¿a qué hora cierran?", "Ok, ¿y el envío?", "Dale, mandame dos", "Gracias pero no me llegó", "No, gracias", "Gracias, lo cancelo", "Hola", "", "   ", "?", "Sí", "No",
    "Ok, entonces paso mañana a retirar", "Gracias 💊", "Listo, ya pagué", "Perfecto, ¿cuánto sale?", "gracias gracias gracias gracias gracias gracias gracias gracias gracias gracias gracias gracias gracias"]) {
    assert.equal(isClosingOnly(text), false, text);
  }
});

test("un signo de pregunta de ancho completo también es una pregunta", () => {
  assert.equal(isClosingOnly("Ok？"), false);
});

console.log(`\n${passed} ok, ${failures.length} con error`);
if (failures.length > 0) process.exit(1);
