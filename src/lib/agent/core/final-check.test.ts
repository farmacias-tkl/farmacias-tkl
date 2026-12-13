/**
 * Control final antes del modelo. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/core/final-check.test.ts
 */
import assert from "node:assert/strict";
import { finalCheck, finalCheckMessages, LEAK_CODES, leakCodes } from "./final-check";
import { DEFAULT_PII_FILTER_CONFIG, filterConversation, filterKnowledgeText, type PiiFilterConfig } from "./pii-filter";
import type { MessageAuthor, SnapshotMessage } from "./types";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const config: PiiFilterConfig = { ...DEFAULT_PII_FILTER_CONFIG, insurers: [{ id: "os-1", names: ["Salud Inventada"] }], contactNames: ["Persona Inventada"] };
let seq = 0;
const msg = (author: MessageAuthor, text: string): SnapshotMessage =>
  ({ id: `m${++seq}`, author, isInternalNote: false, at: new Date(Date.UTC(2026, 11, 7, 12, 0, seq)), text, attachment: null });
const filtered = (...messages: SnapshotMessage[]) => filterConversation(messages, config).messages.map((m) => m.text);

// ── Las tres formas ──────────────────────────────────────────────────────────────────

test("cinco dígitos seguidos o más", () => {
  assert.deepEqual(leakCodes("pedido 12345"), ["DIGITS"]);
  assert.deepEqual(leakCodes("١٢٣٤٥"), ["DIGITS"]);
  assert.deepEqual(leakCodes("pedido 1234"), []);
  assert.deepEqual(leakCodes("2 cajas de 500 mg x 20"), []);
});

test("una arroba", () => {
  assert.deepEqual(leakCodes("persona @ algo"), ["AT_SIGN"]);
  assert.deepEqual(leakCodes("persona＠algo"), ["AT_SIGN"]);
});

test("una palabra de identificación o de domicilio seguida de un número", () => {
  for (const t of ["DNI 30", "dni: 12", "afiliado 44/B", "afiliada n° 7", "credencial ZX-42", "credencial es 7", "calle 12", "piso 3", "depto 4B", "Depto. 2", "dpto 2", "departamento 9"]) {
    assert.deepEqual(leakCodes(t), ["LABELED_NUMBER"], t);
  }
  for (const t of ["soy afiliado y quiero 2 cajas", "la calle está cortada, llego en 5", "departamento de ventas", "el piso de arriba", "dni", "pisos 3"]) {
    assert.deepEqual(leakCodes(t), [], t);
  }
});

test("los códigos salen en orden fijo y sin repetir", () => {
  assert.deepEqual(leakCodes("dni 3055500 y persona@x y calle 1 y 99999"), [...LEAK_CODES]);
});

// ── Lo que el filtro limpió bien no se frena ─────────────────────────────────────────

test("una marca del filtro no cuenta, aunque lleve una palabra de la lista o le siga un número", () => {
  for (const t of [
    "mi dni es [DNI]", "mi dni es [DNI] y quiero 2 cajas", "[DNI], quiero 2 cajas", "credencial [AFILIADO] / [NÚMERO]", "mandalo a [DIRECCIÓN] piso [DIRECCIÓN]", "[TELÉFONO] 500 mg",
    "[RECETA DIGITAL: qbitos.com]", "[RECETA DIGITAL: consultoriodigital.osde.com.ar] 2 cajas", "[CORREO] [LINK] [NOMBRE] [OBRA SOCIAL] [COBERTURA] [DATO PERSONAL]",
    "[TEXTO DEMASIADO LARGO]",
  ]) assert.deepEqual(leakCodes(t), [], t);
});

test("una marca del filtro no corta la relación entre la palabra y el número que sigue", () => {
  assert.deepEqual(leakCodes("credencial es [AFILIADO] 4382"), ["LABELED_NUMBER"]);
  // Frena de más con una dosis atrás de la marca: es el lado seguro.
  assert.deepEqual(leakCodes("afiliado [AFILIADO] 500 mg"), ["LABELED_NUMBER"]);
});

test("la revisión: pegado, con abreviatura, con otro guion, con espacios, con caracteres que no se ven", () => {
  for (const t of ["DNI42", "afiliado7", "calle12", "DNI n.º 4321", "credencial AB‑42", "D.N.I." + " ".repeat(6) + "4271", "dni es el 42", "credencial es la 4382"]) {
    assert.deepEqual(leakCodes(t), ["LABELED_NUMBER"], t);
  }
  assert.deepEqual(leakCodes("código 12​345"), ["DIGITS"]);
  assert.deepEqual(leakCodes("código 1️⃣2️⃣3️⃣4️⃣5️⃣"), ["DIGITS"]);
  assert.deepEqual(leakCodes("[RECETA DIGITAL: 12345]"), ["DIGITS"]);
});

test("la segunda revisión: renglón nuevo, carácter invisible antes de la palabra, marca a mano, más relleno", () => {
  for (const t of [
    "piso:\n3", "Mi\u200BD.N.I. 42", "[DNI] 42", "[RECETA DIGITAL: dni42]", "Mi DNI es el número [DNI]: 42",
    "D.N.I." + " ".repeat(13) + "4271", "DNI núm. 42", "credencial AB.42",
  ]) assert.deepEqual(leakCodes(t), ["LABELED_NUMBER"], t);
});

test("la lista de códigos no se puede cambiar", () => {
  assert.equal(Object.isFrozen(LEAK_CODES), true);
});

test("una pregunta corta: la cantidad de después no es del DNI", () => {
  assert.deepEqual(leakCodes("[CORREO]. ¿Necesito DNI? 2 cajas, gracias."), []);
  assert.deepEqual(leakCodes("¿Hace falta credencial?\n2 cajas"), []);
});

test("una marca escrita a mano con un dato adentro no esconde el dato", () => {
  assert.deepEqual(leakCodes("[DNI 30555000]"), ["DIGITS", "LABELED_NUMBER"]);
  assert.deepEqual(leakCodes("[RECETA DIGITAL: persona@x]"), ["AT_SIGN"]);
});

test("conversaciones que el filtro limpió bien pasan el control", () => {
  const texts = filtered(
    msg("bot", "¡Hola Persona Inventada! ¿Tenés cobertura médica o lo abonás de forma particular?"),
    msg("customer", "Obra Social"),
    msg("bot", "Indicanos tu número de afiliado"),
    msg("customer", "SI-4410-B"),
    msg("bot", "¿A qué dirección lo enviamos?"),
    msg("customer", "Los Inventados 742"),
    msg("bot", "¡Gracias! ¿Qué necesitás?"),
    msg("customer", "2 ibuprofeno 600 y amoxicilina 500 x 16. Mi dni 30.555.000, cel 11-5555-0000, persona.x@example.com"),
    msg("customer", "receta: https://app.qbitos.com/r/zzz y soy afiliada a Salud Inventada, credencial ZX123456B9 / 00000000"),
    msg("customer", "¿abren de 08:00-12:30? vivo en Av. Dra. Nubalia 742, piso 3 depto B"),
  );
  assert.deepEqual(finalCheck(texts), { ok: true });
});

test("un texto del conocimiento limpio pasa", () => {
  const r = filterKnowledgeText("20% de descuento en dermocosmética los martes. Tope de 2 unidades.", config);
  assert.equal(r.ok && finalCheck([r.text]).ok, true);
});

// ── Lo que el filtro deja pasar a propósito y el control frena ───────────────────────

test("lo que el filtro conserva y tiene forma de dato se frena igual", () => {
  // Cinco dígitos: el filtro reemplaza desde seis.
  assert.deepEqual(finalCheck(filtered(msg("customer", "mi código es 12345"))), { ok: false, codes: ["DIGITS"] });
  // Una concentración de cinco dígitos o más: el filtro la conserva; el control no distingue.
  assert.deepEqual(finalCheck(filtered(msg("customer", "vitamina D 100000 UI"))), { ok: false, codes: ["DIGITS"] });
  // Una arroba sin dominio.
  assert.deepEqual(finalCheck(filtered(msg("customer", "soy persona @ algo"))), { ok: false, codes: ["AT_SIGN"] });
});

test("un solo texto con forma de dato frena todo el pedido", () => {
  const r = finalCheck(filtered(msg("customer", "hola"), msg("customer", "código 12345"), msg("customer", "gracias")));
  assert.deepEqual(r, { ok: false, codes: ["DIGITS"] });
});

test("sin textos no hay nada que frenar", () => {
  assert.deepEqual(finalCheck([]), { ok: true });
});

test("un texto que no salió del filtro no se controla: tira", () => {
  assert.throws(() => finalCheck([{ text: "hola" } as never]), /no salió del filtro/);
});

// ── Las fugas que encontró Codex en las tres rondas, tal como salían ─────────────────
// La salida de entonces, escrita a mano: el filtro de hoy ya no la produce.

test("las fugas de las tres rondas que tienen forma de dato se frenan", () => {
  const caught: [string, string[]][] = [
    // Ronda 1
    ["credencial ZX-42", ["LABELED_NUMBER"]],
    ["bruma@[LINK]", ["AT_SIGN"]],
    ["[LINK]:8443/r/brumalia", []], // camino de un link: sin forma de dato
    ["000 [TEXTO CORTADO]", []], // tres dígitos de un número cortado
    // Ronda 2
    ["Mi credencial:ZX-42", ["LABELED_NUMBER"]],
    ["[LINK][CORREO]/ficha/Nubalia", []],
    // Ronda 3
    ["credencial [AFILIADO] / 00000000", ["DIGITS", "LABELED_NUMBER"]],
    ["Mi credencial es [AFILIADO]. ZX-42", ["LABELED_NUMBER"]],
    ["Lunoria+[LINK][CORREO]", []],
    ["correo nube@nébula.invalid", ["AT_SIGN"]],
    ["D.N.I. 234567 mg", ["DIGITS", "LABELED_NUMBER"]],
    ["dato 12             3456", []], // seis dígitos separados por espacios
    ["Av. Nebuluna 742B", []], // "av", no "calle"
    ["teléfono 12-345-678 mg", []], // sin cinco dígitos seguidos
    ["mi teléfono es 234 5678 mg", []],
  ];
  for (const [text, codes] of caught) assert.deepEqual(leakCodes(text), codes, text);
});

test("las fugas sin forma de dato no las ve el control: quedan para la revisión con conversaciones reales", () => {
  for (const t of ["ZX-42", "Mutual de la Nube", "me llamo [NOMBRE] Brumazul", "Lunoria.O'[CORREO]", "Retirar en Av. Dra. Nubalia 742", "Lunoria Brumazul"]) {
    assert.deepEqual(leakCodes(t), [], t);
  }
});

// ── Revisión del 13/12 (A1) ──────────────────────────────────────────────────────

test("token, documento, CUIL y alias también son rótulos, con un número de cualquier largo", () => {
  for (const t of ["token 4821", "el token es 48", "documento 123", "cuil 20", "CUIT: 30-1", "tu alias es farma.prueba", "alias farma1"]) assert.deepEqual(leakCodes(t), ["LABELED_NUMBER"], t);
  for (const t of ["tené a mano el token de la credencial", "¿me pasás el alias?", "traé el documento", "el alias te lo pasa un operador"]) assert.deepEqual(leakCodes(t), [], t);
});

test("los mensajes seguidos del cliente se revisan juntos", () => {
  // Cada texto sale del filtro por separado: así llega acá lo que el filtro, mirando de a uno, no tapa.
  const alone = (text: string) => filtered(msg("customer", text))[0];
  const customer = (text: string) => ({ author: "customer" as const, text: alone(text) });
  const agent = (text: string) => ({ author: "agent" as const, text: alone(text) });
  assert.deepEqual(finalCheckMessages([customer("mi dni es"), customer("1234")]), { ok: false, codes: ["LABELED_NUMBER"] });
  assert.deepEqual(finalCheckMessages([customer("1234"), customer("5678")]), { ok: false, codes: ["DIGITS"] });
  assert.deepEqual(finalCheckMessages([customer("12"), customer("34"), customer("56")]), { ok: false, codes: ["DIGITS"] });
  // Lo que no hace un dato pasa, y un mensaje de la farmacia en el medio los separa.
  assert.deepEqual(finalCheckMessages([customer("2"), customer("600")]), { ok: true });
  assert.deepEqual(finalCheckMessages([customer("1234"), agent("¿Algo más?"), customer("5678")]), { ok: true });
  assert.deepEqual(finalCheckMessages([customer("quiero 2 cajas"), customer("de 600")]), { ok: true });
  // Y cada mensaje se sigue revisando solo.
  assert.deepEqual(finalCheckMessages([agent("hola"), customer("pedido 12345")]), { ok: false, codes: ["DIGITS"] });
});

test("segunda vuelta: el control conjunto no frena una consulta común y ve el alias y el token que faltaban", () => {
  const alone = (text: string) => filtered(msg("customer", text))[0];
  const customer = (text: string) => ({ author: "customer" as const, text: alone(text) });
  assert.deepEqual(finalCheckMessages([customer("Necesito llevar el DNI"), customer("el 24 para retirar?")]), { ok: true });
  assert.deepEqual(finalCheckMessages([customer("¿Necesito el DNI para retirar?"), customer("2")]), { ok: true });
  assert.deepEqual(finalCheckMessages([customer("Mi alias es"), customer("lunacobre")]), { ok: false, codes: ["LABELED_NUMBER"] });
  for (const t of ["mi token de seguridad es 4821", "tu alias es el siguiente: luna.cobre"]) assert.deepEqual(leakCodes(t), ["LABELED_NUMBER"], t);
});

test("tercera vuelta: el control de salida ve un alias de solo letras dicho con su nombre, y el conjunto ve la credencial con letras", () => {
  for (const t of ["Calle Luna 12, alias: lunacobre", "mi alias es lunacobre", "el alias es el siguiente: lunacobre"]) assert.deepEqual(leakCodes(t), ["LABELED_NUMBER"], t);
  for (const t of ["¿me pasás el alias?", "el alias te lo pasa un operador", "mi alias es [DATO PERSONAL]"]) assert.deepEqual(leakCodes(t), [], t);
  const alone = (text: string) => filtered(msg("customer", text))[0];
  const customer = (text: string) => ({ author: "customer" as const, text: alone(text) });
  assert.deepEqual(finalCheckMessages([customer("Mi credencial es"), customer("AB42")]), { ok: false, codes: ["LABELED_NUMBER"] });
  assert.deepEqual(finalCheckMessages([customer("Este es mi token"), customer("4821")]), { ok: false, codes: ["LABELED_NUMBER"] });
  assert.deepEqual(finalCheckMessages([customer("DNI 1234, gracias"), customer("5678")]), { ok: false, codes: ["LABELED_NUMBER"] });
  assert.deepEqual(finalCheckMessages([customer("Mi credencial es"), customer("de la prepaga, quiero ibuprofeno")]), { ok: true });
});

console.log(`\nfinal-check: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
