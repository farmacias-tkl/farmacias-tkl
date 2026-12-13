/**
 * El saludo: qué mensajes son solo un saludo. PURO.
 *
 *   npx tsx src/lib/agent/core/greeting.test.ts
 */
import assert from "node:assert/strict";
import { GREETING_TEXT, isGreetingOnly } from "./greeting";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

test("el texto es fijo y es una sola pregunta", () => {
  assert.equal(GREETING_TEXT, "¡Hola! ¿En qué te puedo ayudar?");
});

test("un saludo, o el aviso de una consulta sin la consulta, es solo un saludo", () => {
  for (const text of ["Hola", "hola!", "Holaaa", "Buenas", "Buen día", "buen dia", "Buenos días", "Buenas tardes", "buenas noches!!", "Hola, buenas tardes", "Hola buen día, ¿cómo están?",
    "Consulta", "Una pregunta", "una consulta", "Hola, una consulta", "Hola, tengo una consulta", "Buenas, quería hacerles una pregunta", "Hola, te hago una consulta", "Hola 👋", "Hola, disculpen", "¿Qué tal?"]) {
    assert.equal(isGreetingOnly(text), true, text);
  }
});

test("con una consulta al lado, un agradecimiento, o cualquier otra cosa, no", () => {
  for (const text of ["Hola, ¿abren el domingo?", "Buenas, ¿a qué hora cierran?", "Una consulta: ¿hacen envíos?", "Hola, quiero una crema", "Gracias", "Hola, gracias", "ok", "Sí", "", "   ", "?", "👋",
    "Hola, consulta 💊💰?", "Consulta por un pedido", "Hola, tengo una consulta sobre mi obra social", "Hola soy una clienta", "hola hola hola hola hola hola hola hola hola hola hola hola hola hola hola hola hola"]) {
    assert.equal(isGreetingOnly(text), false, text);
  }
});

console.log(`\nagent/core/greeting: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
