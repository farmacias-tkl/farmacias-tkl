/**
 * Traducción de las expresiones de Postgres a JavaScript. PURO. Textos inventados.
 * Que la traducción da lo mismo que Postgres se prueba aparte, contra una base local
 * (gates-equivalence.smoke.ts).
 *
 *   npx tsx src/lib/agent/core/pg-regex.test.ts
 */
import assert from "node:assert/strict";
import { pgToRegExp } from "./pg-regex";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
const match = (pattern: string, text: string) => pgToRegExp(pattern).test(text);

test("sin distinguir mayúsculas, como ~*", () => {
  assert.equal(match("sin novedad", "Sigo SIN NOVEDAD del pedido"), true);
  assert.equal(match("sin novedad", "con novedades"), false);
});

test("\\m y \\M son límites de palabra, también al lado de una letra con acento", () => {
  assert.equal(match("\\mfalta\\M", "me falta uno"), true);
  assert.equal(match("\\mfalta\\M", "asfaltado"), false);
  assert.equal(match("\\mfalta\\M", "faltan dos"), false);
  // El \b de JavaScript corta acá, porque "ó" no le parece una letra.
  assert.equal(match("\\mfalta\\M", "ófalta"), false);
  assert.equal(match("\\mfalta\\M", "faltaó"), false);
  assert.equal(match("\\mfalta\\M", "(falta)"), true);
  assert.equal(match("\\mfalta\\M", "falta_2"), false);
  assert.equal(match("\\mfalta\\M", "3falta"), false);
  // Una fracción o un superíndice no son parte de la palabra: Postgres corta ahí.
  assert.equal(match("\\mfalta\\M", "falta¼"), true);
  assert.equal(match("\\mfalta\\M", "²falta"), true);
  // Como el Postgres de producción: un dígito que no es 0-9 no es parte de la palabra; un número
  // romano de un solo carácter, sí.
  assert.equal(match("\\mfalta\\M", "falta\u0661"), true);
  assert.equal(match("\\mfalta\\M", "falta\uFF11"), true);
  assert.equal(match("\\mfalta\\M", "falta\u2160"), false);
});

test("un límite al final de una palabra que termina en acento", () => {
  assert.equal(match("\\mfalt[oó]\\M", "me faltó una"), true);
  assert.equal(match("\\mfalt[oó]\\M", "faltóme"), false);
});

test("el punto y la clase negada también toman un salto de línea", () => {
  assert.equal(match("pedido[^|]{0,40}novedad", "pedido\nsin ninguna novedad"), true);
  assert.equal(match("pedido[^|]{0,40}novedad", "pedido | novedad"), false);
  assert.equal(match("a.b", "a\nb"), true);
});

test("las clases con nombre de Postgres", () => {
  const rx = "https?://[^[:space:]/]*(ejemplo\\.com|otro[0-9]*\\.ejemplo\\.com)";
  assert.equal(match(rx, "mirá https://recetas.ejemplo.com/abc"), true);
  assert.equal(match(rx, "mirá https://otro22.ejemplo.com"), true);
  assert.equal(match(rx, "https://sitio.com/ejemplo.com"), false);
  assert.equal(match(rx, "https://sitio.com ejemplo.com"), false);
  assert.equal(match("[[:alnum:]]+[[:digit:]]", "abc1"), true);
});

test("un signo escapado es literal", () => {
  assert.equal(match("\\?", "¿tienen?"), true);
  assert.equal(match("\\?", "tienen"), false);
  assert.equal(match("ejemplo\\.com", "ejemploxcom"), false);
});

test("lo que no se sabe traducir se rechaza, no se adivina", () => {
  for (const bad of ["\\y", "\\d+", "\\s", "^hola", "hola$", "(?i)hola", "[[:raro:]]", "a\\","(?=a)", "a{2,3}?", "a*?", "[[.a.]]", "[[=a=]]", "\\1"]) {
    assert.throws(() => pgToRegExp(bad), /no se sabe traducir/, bad);
  }
});

test("un ^ adentro de una clase es negación y se acepta", () => {
  assert.equal(match("a[^b]c", "axc"), true);
  assert.equal(match("a[^b]c", "abc"), false);
});

console.log(`\npg-regex: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
