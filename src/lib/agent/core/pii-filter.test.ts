/**
 * Filtro de datos personales antes del modelo. PURO. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/core/pii-filter.test.ts
 */
import assert from "node:assert/strict";
import {
  DEFAULT_PII_FILTER_CONFIG, filterConversation, filterKnowledgeText, isSafeText, PLACEHOLDER_KINDS,
  type PiiFilterConfig, type SafeText,
} from "./pii-filter";
import type { MessageAuthor, SnapshotMessage } from "./types";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const config: PiiFilterConfig = {
  ...DEFAULT_PII_FILTER_CONFIG,
  insurers: [
    { id: "os-1", names: ["Salud Inventada", "SALINV"] },
    { id: "os-2", names: ["Mutual de Prueba"] },
  ],
  contactNames: ["Persona Inventada"],
};

let seq = 0;
function msg(author: MessageAuthor, text: string | null, extra: Partial<SnapshotMessage> = {}): SnapshotMessage {
  seq++;
  return { id: `m${seq}`, author, isInternalNote: false, at: new Date(Date.UTC(2026, 11, 7, 12, 0, seq)), text, attachment: null, ...extra };
}
const run = (messages: SnapshotMessage[], c: PiiFilterConfig = config) => filterConversation(messages, c);
/** El texto filtrado de un solo mensaje del cliente. */
const one = (text: string, c: PiiFilterConfig = config) => run([msg("customer", text)], c).messages[0].text.text;
const all = (messages: SnapshotMessage[]) => run(messages).messages.map((m) => m.text.text).join("\n");

// ── 1. Links ─────────────────────────────────────────────────────────────────────────

test("un link de una plataforma de receta deja solo el proveedor", () => {
  assert.equal(one("mi receta https://app.qbitos.com/r/abc123?dni=30555000"), "mi receta [RECETA DIGITAL: qbitos.com]");
  assert.equal(one("https://consultoriodigital7.osde.com.ar/x/9"), "[RECETA DIGITAL: consultoriodigital.osde.com.ar]");
  assert.equal(one("la tengo en rcta.me/abc999"), "la tengo en [RECETA DIGITAL: rcta.me]");
});

test("cualquier otro link se reemplaza entero, con o sin https", () => {
  assert.equal(one("mirá https://ejemplo.invalid/perfil/persona-inventada?tel=1155550000 gracias"), "mirá [LINK] gracias");
  assert.equal(one("www.ejemplo.com/a/b"), "[LINK]");
  assert.equal(one("entrá a ejemplo.com.ar/pedido/55"), "entrá a [LINK]");
  // Un dominio de receta pegado adelante de otro host no es ese proveedor.
  assert.equal(one("https://qbitos.com.ejemplo.invalid/r"), "[LINK]");
  assert.equal(one("https://noqbitos.com/r"), "[LINK]");
});

test("una oración sin espacio después del punto no es un link", () => {
  assert.equal(one("gracias.me avisan"), "gracias.me avisan");
});

// ── 2. Correos ───────────────────────────────────────────────────────────────────────

test("un correo se reemplaza, también con espacios en la arroba", () => {
  assert.equal(one("escribime a persona.x@example.com por favor"), "escribime a [CORREO] por favor");
  assert.equal(one("persona.x @ example.com"), "[CORREO]");
});

// ── 3. Números ───────────────────────────────────────────────────────────────────────

test("seis dígitos o más se reemplazan, con separadores en el medio", () => {
  for (const t of ["123456", "12 34 56", "12-34-56", "1.234.567", "(011) 5555-0000", "11/5555/0000"]) {
    assert.equal(/\d/.test(one(`dato ${t} fin`)), false, t);
  }
  assert.equal(one("quiero 2 cajas de 500 mg"), "quiero 2 cajas de 500 mg");
  assert.equal(one("12345"), "12345");
});

test("el tipo sale de las palabras de alrededor y de la forma", () => {
  assert.equal(one("mi dni es 30555000"), "mi dni es [DNI]");
  assert.equal(one("documento: 30.555.000"), "documento: [DNI]");
  assert.equal(one("30.555.000"), "[DNI]");
  assert.equal(one("afiliado 12345678901"), "afiliado [AFILIADO]");
  assert.equal(one("nro de credencial 123456/01"), "nro de credencial [AFILIADO]");
  assert.equal(one("mi cel es 11 5555 0000"), "mi cel es [TELÉFONO]");
  assert.equal(one("+54 9 11 5555 0000"), "[TELÉFONO]");
  assert.equal(one("pedido 123456"), "pedido [NÚMERO]");
});

test("otros signos entre los dígitos no esconden el número; una hora no es un número", () => {
  for (const t of ["11*5555*0000", "11 5555–0000", "11_5555_0000", "11,5555,0000", "11 5555​0000", "1155\n550000"]) {
    assert.equal(/\d/.test(one(`cel ${t}`)), false, JSON.stringify(t));
  }
  assert.equal(one("¿abren de 08:00-12:30 y 16:00-20:30?"), "¿abren de 08:00-12:30 y 16:00-20:30?");
});

test("una credencial corta dicha con su nombre se reemplaza", () => {
  assert.equal(one("mi credencial es AB12-C"), "mi credencial es [AFILIADO]");
  assert.equal(one("afiliado 44/B, quiero ibuprofeno 600"), "afiliado [AFILIADO], quiero ibuprofeno 600");
  assert.equal(one("dni: 123"), "dni: [DNI]");
  assert.equal(one("soy afiliado y quiero 2 cajas"), "soy afiliado y quiero 2 cajas");
});

test("letras pegadas a un número largo se van con él", () => {
  assert.equal(one("credencial AB123456C"), "credencial [AFILIADO]");
  assert.equal(one("código XY987654"), "código [NÚMERO]");
});

test("dígitos de otra escritura también cuentan", () => {
  assert.equal(one("١٢٣٤٥٦٧"), "[NÚMERO]");
  assert.equal(one("１２３４５６"), "[NÚMERO]");
});

test("una concentración se conserva", () => {
  assert.equal(one("vitamina D 100000 UI"), "vitamina D 100000 UI");
  assert.equal(one("vitamina D 100.000 UI x 2"), "vitamina D 100.000 UI x 2");
  assert.equal(one("penicilina 2400000 UI"), "penicilina 2400000 UI");
  assert.equal(one("algo de 100000mcg"), "algo de 100000mcg");
});

test("la concentración no esconde un dato que viene antes", () => {
  assert.equal(one("mi cel 1155550000 500 mg de ibuprofeno"), "mi cel [TELÉFONO] 500 mg de ibuprofeno");
  assert.equal(one("1155550000 100.000 UI"), "[TELÉFONO] 100.000 UI");
});

test("al lado de una palabra de identificación no hay excepción de concentración", () => {
  assert.equal(one("afiliado 100000 mg"), "afiliado [AFILIADO] mg");
  assert.equal(one("100000 UI es mi número de socio"), "[AFILIADO] UI es mi número de socio");
  assert.equal(one("dni 30555000 mg"), "dni [DNI] mg");
});

test("un número demasiado largo para ser una concentración se reemplaza igual", () => {
  assert.equal(one("30555000 mg"), "[NÚMERO] mg");
  assert.equal(one("1155550000 UI"), "[TELÉFONO] UI");
});

// ── 4. Direcciones ───────────────────────────────────────────────────────────────────

test("calle y altura, piso, departamento y entre calles", () => {
  assert.equal(one("mandalo a Av. Siempre Inventada 1234 por favor"), "mandalo a [DIRECCIÓN] por favor");
  assert.equal(one("calle 12 n° 345"), "[DIRECCIÓN]");
  assert.equal(one("es al n° 345"), "es al [DIRECCIÓN]");
  assert.equal(one("piso 3 depto B"), "[DIRECCIÓN] [DIRECCIÓN]");
  assert.equal(one("es entre Calle Uno y Calle Dos"), "es [DIRECCIÓN]");
  assert.equal(one("esquina Los Inventados"), "[DIRECCIÓN]");
  assert.equal(one("mi dirección es Los Inventados 742, timbre 2\ngracias"), "[DIRECCIÓN]\ngracias");
  assert.equal(one("vivo en Barrio de Prueba"), "[DIRECCIÓN]");
});

test("una dosis o una ruta no se confunden con una dirección", () => {
  for (const t of ["ibuprofeno 600 x 20", "ruta 8 km 50", "en casa de mi mamá", "departamento de ventas", "¿cuál es la dirección de la sucursal?"]) {
    assert.equal(one(t), t, t);
  }
});

// ── Nombres ──────────────────────────────────────────────────────────────────────────

test("el nombre del contacto se reemplaza donde aparezca, también en un mensaje del menú", () => {
  const out = run([msg("bot", "¡Hola Persona! ¿En qué te ayudamos?"), msg("customer", "soy persona inventada, quería ibuprofeno")]);
  assert.equal(out.messages[0].text.text, "¡Hola [NOMBRE]! ¿En qué te ayudamos?");
  assert.equal(out.messages[1].text.text, "soy [NOMBRE] [NOMBRE], quería ibuprofeno");
});

test("un nombre presentado con una fórmula se reemplaza", () => {
  assert.equal(one("me llamo Otra Fulana y quiero un turno"), "me llamo [NOMBRE] y quiero un turno");
  assert.equal(one("el pedido está a nombre de Tercero De Prueba."), "el pedido está a nombre de [NOMBRE].");
});

// ── 5. Turnos de identificación y de cobertura ───────────────────────────────────────

test("la respuesta a un pedido de identificación se reemplaza entera, sea lo que sea", () => {
  const out = run([
    msg("bot", "Por favor indicanos tu número de afiliado"),
    msg("customer", "AB12"),
    msg("customer", "C9"),
    msg("bot", "¡Gracias!"),
    msg("customer", "quiero ibuprofeno"),
  ]);
  assert.deepEqual(out.messages.map((m) => m.text.text), [
    "Por favor indicanos tu número de afiliado", "[DATO PERSONAL]", "[DATO PERSONAL]", "¡Gracias!", "quiero ibuprofeno",
  ]);
  assert.equal(out.counts.DATO_PERSONAL, 2);
});

test("el turno sigue abierto si el menú manda una aclaración antes de la respuesta", () => {
  const out = run([msg("bot", "¿Cuál es tu DNI?"), msg("bot", "Escribilo sin puntos"), msg("customer", "treinta millones")]);
  assert.equal(out.messages[2].text.text, "[DATO PERSONAL]");
});

test("un operador que pide un dato abre un turno igual que el menú", () => {
  const out = run([msg("operator", "¿Me pasás tu dirección?"), msg("customer", "Los Inventados al fondo")]);
  assert.equal(out.messages[1].text.text, "[DATO PERSONAL]");
});

test("nombrar la dirección de un local no abre un turno", () => {
  const out = run([msg("bot", "Nuestra dirección es la de siempre."), msg("customer", "gracias, paso mañana")]);
  assert.equal(out.messages[1].text.text, "gracias, paso mañana");
});

test("la respuesta de cobertura se reemplaza y el código resuelve el estado", () => {
  const q = "¿Tenés cobertura médica o lo abonás de forma particular?";
  const a = run([msg("bot", q), msg("customer", "Particular")]);
  assert.equal(a.messages[1].text.text, "[COBERTURA]");
  assert.equal(a.coverage, "particular");
  assert.equal(a.unlistedInsurer, false);

  const b = run([msg("bot", q), msg("customer", "Obra Social")]);
  assert.equal(b.coverage, "obra_social");
  assert.deepEqual(b.insurerIds, []);
  assert.equal(b.unlistedInsurer, false);

  assert.equal(run([msg("customer", "hola")]).coverage, null);
});

test("una respuesta de cobertura repartida en dos mensajes", () => {
  const out = run([
    msg("bot", "¿Cuál es tu obra social?"),
    msg("customer", "salud"),
    msg("customer", "inventada plan 210"),
    msg("bot", "Perfecto"),
  ]);
  assert.deepEqual(out.messages.slice(1, 3).map((m) => m.text.text), ["[COBERTURA]", "[COBERTURA]"]);
  assert.equal(out.coverage, "obra_social");
  assert.deepEqual(out.insurerIds, ["os-1"]);
  assert.equal(out.unlistedInsurer, false);
});

test("una obra social desconocida en el turno de cobertura queda marcada, sin su nombre", () => {
  const out = run([msg("bot", "¿Cuál es tu obra social?"), msg("customer", "Cobertura Fantasma")]);
  assert.equal(out.messages[1].text.text, "[COBERTURA]");
  assert.equal(out.coverage, "obra_social");
  assert.equal(out.unlistedInsurer, true);
  assert.deepEqual(out.insurerIds, []);
});

// ── 6. Obra social ───────────────────────────────────────────────────────────────────

test("los nombres y alias de la lista se reemplazan, sin mirar mayúsculas ni acentos", () => {
  const out = run([msg("customer", "¿trabajan con salud inventáda? tengo SALINV"), msg("customer", "o con Mutual  de Prueba")]);
  assert.equal(out.messages[0].text.text, "¿trabajan con [OBRA SOCIAL]? tengo [OBRA SOCIAL]");
  assert.equal(out.messages[1].text.text, "o con [OBRA SOCIAL]");
  assert.deepEqual(out.insurerIds, ["os-1", "os-2"]);
  assert.equal(out.unlistedInsurer, false);
});

test("un alias adentro de otra palabra no cuenta", () => {
  assert.equal(one("salinvernal"), "salinvernal");
});

test("lo que sigue a obra social, prepaga o afiliado a se reemplaza aunque no esté en la lista", () => {
  const out = run([msg("customer", "tengo obra social Cobertura Fantasma y quiero ibuprofeno")]);
  assert.equal(out.messages[0].text.text, "tengo obra social [OBRA SOCIAL] y quiero ibuprofeno");
  assert.equal(out.unlistedInsurer, true);
  assert.equal(one("mi prepaga es Otra Fantasma."), "mi prepaga es [OBRA SOCIAL].");
  assert.equal(one("soy afiliada a Fantasma Salud, ¿la toman?"), "soy afiliada a [OBRA SOCIAL], ¿la toman?");
});

test("preguntar por obras sociales en general no inventa una desconocida", () => {
  const out = run([msg("customer", "¿trabajan con obra social?"), msg("customer", "tengo obra social y quiero saber el horario")]);
  assert.equal(out.messages[0].text.text, "¿trabajan con obra social?");
  assert.equal(out.messages[1].text.text, "tengo obra social y quiero saber el horario");
  assert.equal(out.unlistedInsurer, false);
});

// ── 7. Lo que no se incluye ──────────────────────────────────────────────────────────

test("las notas internas y los mensajes sin texto no se incluyen", () => {
  const out = run([
    msg("operator", "llamar al 1155550000", { isInternalNote: true }),
    msg("customer", null, { attachment: "image" }),
    msg("customer", "hola"),
  ]);
  assert.equal(out.messages.length, 1);
  assert.deepEqual(out.omitted, { internalNotes: 1, withoutText: 1, unknownAuthor: 0 });
});

test("un mensaje de autor desconocido no se incluye", () => {
  const out = run([msg("unknown", "texto de alguien"), msg("customer", "hola")]);
  assert.equal(out.messages.length, 1);
  assert.equal(out.omitted.unknownAuthor, 1);
});

// ── El tipo y la salida ──────────────────────────────────────────────────────────────

test("solo el filtro produce el texto que acepta el modelo", () => {
  const out = run([msg("customer", "hola")]);
  assert.equal(isSafeText(out.messages[0].text), true);
  assert.equal(isSafeText({ text: "hola" }), false);
  assert.equal(isSafeText("hola"), false);
  // @ts-expect-error Un objeto con la misma forma no es un SafeText: no compila.
  const forged: SafeText = { text: "hola" };
  // @ts-expect-error Un texto suelto tampoco.
  const raw: SafeText = "hola";
  void forged; void raw;
});

test("las marcas que escribe el cliente no se confunden con las del filtro", () => {
  const out = run([msg("customer", " [DNI] hola")]);
  assert.equal(out.messages[0].text.text, " [DNI] hola");
  assert.equal(out.counts.DNI, 0);
});

test("la cuenta por tipo no lleva texto", () => {
  const out = run([msg("customer", "dni 30555000, cel 1155550000, persona.x@example.com, https://ejemplo.invalid/a")]);
  assert.deepEqual(Object.keys(out.counts).sort(), [...PLACEHOLDER_KINDS].sort());
  assert.equal(out.counts.DNI, 1);
  assert.equal(out.counts.TELEFONO, 1);
  assert.equal(out.counts.CORREO, 1);
  assert.equal(out.counts.LINK, 1);
  for (const v of Object.values(out.counts)) assert.equal(typeof v, "number");
});

test("ningún dato inventado sobrevive en una conversación completa", () => {
  const text = all([
    msg("bot", "¡Hola Persona Inventada! ¿Tenés cobertura médica o lo abonás de forma particular?"),
    msg("customer", "Obra Social"),
    msg("bot", "¿Cuál es tu obra social?"),
    msg("customer", "Salud Inventada"),
    msg("bot", "Indicanos tu número de afiliado"),
    msg("customer", "SI-4410-B"),
    msg("bot", "¿A qué dirección lo enviamos?"),
    msg("customer", "Los Inventados 742"),
    msg("bot", "¡Gracias! ¿Qué necesitás?"),
    msg("customer", "2 ibuprofeno 600 y vitamina D 100000 UI. Mi dni 30.555.000, cel 11-5555-0000, persona.x@example.com"),
    msg("customer", "receta: https://app.qbitos.com/r/zzz y soy afiliada a Salud Inventada"),
  ]);
  for (const secret of ["Persona", "Inventada", "SI-4410", "Los Inventados", "742", "30.555", "5555", "example.com", "/r/zzz", "Salud"]) {
    assert.equal(text.includes(secret), false, secret);
  }
  // Lo que hace falta para el pedido sigue ahí.
  assert.equal(text.includes("2 ibuprofeno 600 y vitamina D 100000 UI"), true);
});

test("un mensaje enorme se corta", () => {
  const out = run([msg("customer", "a".repeat(20_000))]);
  assert.equal(out.messages[0].text.text.length < 9_000, true);
  assert.equal(out.messages[0].text.text.endsWith("[TEXTO CORTADO]"), true);
});

// ── Textos del conocimiento ──────────────────────────────────────────────────────────

test("un texto del conocimiento sin datos pasa tal cual", () => {
  const r = filterKnowledgeText("20% de descuento en dermocosmética los martes. Tope de 2 unidades.", config);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.text.text, "20% de descuento en dermocosmética los martes. Tope de 2 unidades.");
    assert.equal(isSafeText(r.text), true);
  }
});

test("un texto del conocimiento con forma de dato personal no se manda", () => {
  for (const [t, kind] of [
    ["Consultar al 1155550000", "TELEFONO"], ["Escribir a persona.x@example.com", "CORREO"], ["Bases en https://ejemplo.invalid/b", "LINK"],
    ["Retirar en Av. Inventada 1234", "DIRECCION"], ["Preguntar por DNI 30.555.000", "DNI"],
  ] as const) {
    const r = filterKnowledgeText(t, config);
    assert.equal(r.ok, false, t);
    if (!r.ok) assert.deepEqual(r.kinds, [kind], t);
  }
});

test("una configuración con una expresión que no se sabe traducir se rechaza", () => {
  assert.throws(() => run([msg("customer", "hola")], { ...config, identityQuestions: ["\\d+"] }), /no se sabe traducir/);
});

console.log(`\npii-filter: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
