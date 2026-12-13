/**
 * Reglas sobre lo que redactó el modelo. PURO. Textos inventados.
 *
 *   npx tsx src/lib/agent/core/post-rules.test.ts
 */
import assert from "node:assert/strict";
import { checkDraft, MAX_DRAFT_CHARS, MAX_REPLY_CHARS, POST_RULES } from "./post-rules";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const KEYS = ["horarios/suc-a/2", "retiro/todas"];
const check = (text: string, citations: string[] = [KEYS[0]]) => checkDraft({ text, citations }, KEYS);

test("una respuesta común con su cita pasa", () => {
  for (const t of [
    "Hoy abrimos de 08:00 a 20:00.", "Mañana, sábado, abrimos de 09:00 a 13:00.", "Se retira en el mostrador con el número de pedido.",
    "Aceptamos tarjeta de débito en sucursal y con envío.", "La toma de presión es de lunes a viernes por la mañana.",
  ]) assert.equal(check(t), null, t);
});

test("sin cita, o con una clave que no se mandó, no se envía", () => {
  assert.equal(check("Hoy abrimos de 08:00 a 20:00.", []), "NO_CITATION");
  assert.equal(check("Hoy abrimos de 08:00 a 20:00.", ["horarios/suc-b/2"]), "UNKNOWN_CITATION");
  assert.equal(check("Hoy abrimos de 08:00 a 20:00.", [KEYS[0], "inventada"]), "UNKNOWN_CITATION");
  assert.equal(checkDraft({ text: "Hola", citations: "horarios" as never }, KEYS), "NO_CITATION");
});

test("vacío o demasiado largo", () => {
  assert.equal(check("   "), "EMPTY");
  assert.equal(checkDraft({ text: 5 as never, citations: [KEYS[0]] }, KEYS), "EMPTY");
  // Lo que redacta el modelo tiene su tope, más corto que el de un texto que arma el código.
  assert.deepEqual([MAX_DRAFT_CHARS, MAX_REPLY_CHARS], [300, 600]);
  assert.equal(check("a".repeat(MAX_DRAFT_CHARS)), null);
  assert.equal(check("a".repeat(MAX_DRAFT_CHARS + 1)), "TOO_LONG");
  // Se cuentan caracteres, no unidades: un emoji es uno.
  assert.equal(check(`${"a".repeat(MAX_DRAFT_CHARS - 1)}😊`), null);
});

test("un importe, una dosis, una indicación, una promesa de entrega o de cobertura", () => {
  const cases: [string, string][] = [
    ["El envío sale $1000.", "AMOUNT"], ["Sale 1000 pesos.", "AMOUNT"], ["Tenés 20% de descuento.", "AMOUNT"],
    ["Viene de 600 mg.", "DOSE"], ["Uno cada 8 horas.", "DOSE"], ["Dos veces al día.", "DOSE"], ["Son 20 comprimidos.", "DOSE"],
    ["Te recomiendo un antiácido.", "INDICATION"], ["Tomá mucha agua.", "INDICATION"], ["Eso sirve para la tos.", "INDICATION"],
    ["Te lo llevamos hoy.", "DELIVERY_PROMISE"], ["Llega mañana.", "DELIVERY_PROMISE"], ["Está en 30 minutos.", "DELIVERY_PROMISE"],
    // Un pago lo confirma el operador (12/12): el agente nunca.
    ["Tu pago está acreditado.", "PAYMENT_CONFIRMATION"], ["Recibimos tu pago.", "PAYMENT_CONFIRMATION"], ["Ya quedó registrado el pago.", "PAYMENT_CONFIRMATION"],
    ["Pago confirmado, pasá cuando quieras.", "PAYMENT_CONFIRMATION"], ["Ya se acreditó la transferencia.", "PAYMENT_CONFIRMATION"],
    ["Tu obra social te cubre eso.", "COVERAGE_PROMISE"], ["Está cubierto.", "COVERAGE_PROMISE"], ["El envío es gratis.", "COVERAGE_PROMISE"],
  ];
  for (const [text, rule] of cases) assert.equal(check(text), rule, text);
});

test("el modelo no dice nada de una obra social, ni que no se trabaja", () => {
  for (const t of ["No trabajamos con esa mutual.", "Esa obra social no se trabaja.", "Con tu prepaga no hay problema.", "No la aceptamos en esta sucursal.",
    // En singular y sola, sin otra frase que la delate.
    "Eso depende de la obra social.", "Con tu obra social tenés atención.", "Las obras sociales se validan en el mostrador."]) {
    assert.equal(check(t), "INSURER_CLAIM", t);
  }
  assert.equal(check("Ingerí una cápsula."), "INDICATION");
});

test("una marca del filtro copiada, o algo con forma de dato personal", () => {
  assert.equal(check("Anotado tu [DNI]."), "PLACEHOLDER");
  assert.equal(check("Mandalo a [DIRECCIÓN]."), "PLACEHOLDER");
  assert.equal(check("Tu pedido es el 123456."), "PERSONAL_DATA_SHAPE");
  assert.equal(check("Escribinos a farmacia@example.invalid."), "PERSONAL_DATA_SHAPE");
  assert.equal(check("Estamos en calle 12."), "PERSONAL_DATA_SHAPE");
});

test("el tono: frases que no van, decir que es una persona, y más de una pregunta", () => {
  assert.equal(check("Estimado cliente, hoy abrimos de 08:00 a 20:00."), "TONE_PHRASE");
  assert.equal(check("Según el sistema, hoy abrimos de 08:00 a 20:00."), "TONE_PHRASE");
  assert.equal(check("Soy una persona, y hoy abrimos de 08:00 a 20:00."), "IDENTITY_CLAIM");
  assert.equal(check("No soy un bot. Hoy abrimos de 08:00 a 20:00."), "IDENTITY_CLAIM");
  assert.equal(check("Hoy abrimos de 08:00 a 20:00. ¿Venís hoy? ¿Te lo guardo?"), "MULTIPLE_QUESTIONS");
  assert.equal(check("Hoy abrimos de 08:00 a 20:00. ¿Pasás a retirar?"), null);
  assert.equal(check("¡Hola! ¡Hoy abrimos de 08:00 a 20:00!"), "TOO_MANY_EXCLAMATIONS");
  assert.equal(check("Hoy abrimos de 08:00 a 20:00 😊🙌"), "TOO_MANY_EMOJIS");
  assert.equal(check("Sí, tenemos sistema de puntos."), null);
  // El contenido manda sobre el tono: un importe sigue siendo un importe.
  assert.equal(check("Estimado cliente, sale $1000."), "AMOUNT");
});

test("la lista de reglas es cerrada y cada una tiene un caso", () => {
  assert.deepEqual([...POST_RULES].sort(), [
    "AMOUNT", "COVERAGE_PROMISE", "DELIVERY_PROMISE", "DOSE", "EMPTY", "IDENTITY_CLAIM", "INDICATION", "INSURER_CLAIM", "MULTIPLE_QUESTIONS", "NO_CITATION",
    "PAYMENT_CONFIRMATION", "PERSONAL_DATA_SHAPE", "PLACEHOLDER", "TONE_PHRASE", "TOO_LONG", "TOO_MANY_EMOJIS", "TOO_MANY_EXCLAMATIONS", "UNKNOWN_CITATION",
  ]);
});

test("decir cómo se paga no es confirmar un pago", () => {
  for (const t of ["Podés pagar con tarjeta de débito.", "El pago se hace al retirar.", "Aceptamos transferencia.", "Pasanos el comprobante y lo revisa un compañero."]) assert.equal(check(t), null, t);
});

console.log(`\npost-rules: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
