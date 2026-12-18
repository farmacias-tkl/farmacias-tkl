/**
 * Filtro de datos personales antes del modelo. PURO. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/core/pii-filter.test.ts
 */
import assert from "node:assert/strict";
import {
  DEFAULT_PII_FILTER_CONFIG, filterConversation, filterKnowledgeEntry, filterKnowledgeText, isSafeText, PLACEHOLDER_KINDS, readSafeText,
  type PiiFilterConfig, type SafeText,
} from "./pii-filter";
import type { MessageAuthor, SnapshotMessage } from "./types";
import { leakCodes } from "./final-check";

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
const T = readSafeText;
const run = (messages: SnapshotMessage[], c: PiiFilterConfig = config) => filterConversation(messages, c);
/** El texto filtrado de un solo mensaje del cliente. */
const one = (text: string, c: PiiFilterConfig = config) => T(run([msg("customer", text)], c).messages[0].text);
const all = (messages: SnapshotMessage[]) => run(messages).messages.map((m) => T(m.text)).join("\n");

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
  assert.equal(one("anotá: 1155550000 500 mg de ibuprofeno"), "anotá: [TELÉFONO] 500 mg de ibuprofeno");
  // Con una palabra de teléfono en la frase no hay excepción: se va todo.
  assert.equal(one("mi cel 1155550000 500 mg de ibuprofeno"), "mi cel [TELÉFONO] mg de ibuprofeno");
  assert.equal(one("mi teléfono es 234 5678 mg"), "mi teléfono es [TELÉFONO] mg");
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
  assert.equal(T(out.messages[0].text), "¡Hola [NOMBRE]! ¿En qué te ayudamos?");
  assert.equal(T(out.messages[1].text), "soy [NOMBRE] [NOMBRE], quería ibuprofeno");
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
  assert.deepEqual(out.messages.map((m) => T(m.text)), [
    "Por favor indicanos tu número de afiliado", "[DATO PERSONAL]", "[DATO PERSONAL]", "¡Gracias!", "quiero ibuprofeno",
  ]);
  assert.equal(out.counts.DATO_PERSONAL, 2);
});

test("el turno sigue abierto si el menú manda una aclaración antes de la respuesta", () => {
  const out = run([msg("bot", "¿Cuál es tu DNI?"), msg("bot", "Escribilo sin puntos"), msg("customer", "treinta millones")]);
  assert.equal(T(out.messages[2].text), "[DATO PERSONAL]");
});

test("un operador que pide un dato abre un turno igual que el menú", () => {
  const out = run([msg("operator", "¿Me pasás tu dirección?"), msg("customer", "Los Inventados al fondo")]);
  assert.equal(T(out.messages[1].text), "[DATO PERSONAL]");
});

test("un mensaje que nombra un dato personal abre el turno aunque hable de la farmacia", () => {
  const a = run([msg("bot", "Nuestra dirección es la de siempre."), msg("customer", "gracias, paso mañana")]);
  assert.equal(T(a.messages[1].text), "[DATO PERSONAL]");
  const b = run([msg("bot", "Para la sucursal, número de afiliado"), msg("customer", "ZX-42")]);
  assert.equal(T(b.messages[1].text), "[DATO PERSONAL]");
});

test("un mensaje del menú demasiado largo para leerlo abre un turno de identificación", () => {
  const out = run([msg("bot", "¿Cuál es tu DNI? " + "Información de prueba. ".repeat(370)), msg("customer", "ZX-42")]);
  assert.deepEqual(out.messages.map((m) => T(m.text)), ["[TEXTO DEMASIADO LARGO]", "[DATO PERSONAL]"]);
});

test("la respuesta de cobertura se reemplaza y el código resuelve el estado", () => {
  const q = "¿Tenés cobertura médica o lo abonás de forma particular?";
  const a = run([msg("bot", q), msg("customer", "Particular")]);
  assert.equal(T(a.messages[1].text), "[COBERTURA]");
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
  assert.deepEqual(out.messages.slice(1, 3).map((m) => T(m.text)), ["[COBERTURA]", "[COBERTURA]"]);
  assert.equal(out.coverage, "obra_social");
  assert.deepEqual(out.insurerIds, ["os-1"]);
  assert.equal(out.unlistedInsurer, false);
});

test("un bono o programa que no está en la lista: 'bono', 'programa', 'cupón' o 'beneficio' y un nombre", () => {
  for (const [text, safe] of [
    ["¿Trabajan con el bono Zeta?", "¿Trabajan con el bono [OBRA SOCIAL]?"],
    ["Tengo el programa de descuentos Zeta Vital, ¿lo toman?", "Tengo el programa de descuentos [OBRA SOCIAL], ¿lo toman?"],
    ["tengo un bono del laboratorio zeta", "tengo un bono del laboratorio [OBRA SOCIAL]"],
    ["¿Aceptan cupones Zeta?", "¿Aceptan cupones [OBRA SOCIAL]?"],
    ["Me dieron el voucher Zeta para la crema", "Me dieron el voucher [OBRA SOCIAL] para la crema"],
    // Entre comillas, con "salud" en el nombre, con un "de" en el medio, y después de otro programa que no lo es.
    ["¿Aceptan el bono «Zeta Vital»?", "¿Aceptan el bono «[OBRA SOCIAL]»?"],
    ["¿Aceptan el programa Salud Plena?", "¿Aceptan el programa [OBRA SOCIAL]?"],
    ["Quiero una crema con el bono Unión de Laboratorios del Sur", "Quiero una crema con el bono [OBRA SOCIAL]"],
    ["Tengo el programa de puntos y el bono Zeta", "Tengo el programa de puntos y el bono [OBRA SOCIAL]"],
  ]) {
    const out = run([msg("customer", text)]);
    assert.deepEqual([T(out.messages[0].text), out.unlistedInsurer, out.unlistedProgram], [safe, true, true], text);
  }
  // Sin un nombre no es un programa de laboratorio: un sistema de puntos, un bono de regalo, una pregunta general.
  for (const text of [
    "¿Tienen programa de puntos?", "¿Tienen algún programa de descuentos?", "¿Qué beneficio tengo con la tarjeta?", "Tengo un bono, ¿lo toman?",
    "El programa que me dio el médico", "¿Tienen bonos de regalo?", "¿Hay algún beneficio para jubilados?", "Tengo un bono de descuento del laboratorio",
    "¿Qué programas tienen?", "Quiero un bono por favor", "¿El programa de la farmacia sigue?", "¿Tienen programa de fidelidad?",
    // "Beneficio" es una palabra de todos los días: no alcanza.
    "¿Qué beneficios ofrece la crema hidratante?", "Me dieron el beneficio Zeta para la crema",
  ]) {
    const out = run([msg("customer", text)]);
    assert.deepEqual([T(out.messages[0].text), out.unlistedInsurer, out.unlistedProgram], [text, false, false], text);
  }
  // Lo que escribe la farmacia no se mira así.
  const bot = run([msg("bot", "Sumate al programa Zeta"), msg("customer", "Dale")]);
  assert.deepEqual([T(bot.messages[0].text), bot.unlistedInsurer, bot.unlistedProgram], ["Sumate al programa Zeta", false, false]);
  // Una obra social fuera de la lista no es un programa.
  const insurer = run([msg("customer", "Tengo la obra social Nebulosa")]);
  assert.deepEqual([insurer.unlistedInsurer, insurer.unlistedProgram], [true, false]);
  // Contestando la pregunta de la cobertura.
  const reply = run([msg("bot", "¿Cuál es tu obra social?"), msg("customer", "Solo tengo el bono Zeta")]);
  assert.deepEqual([T(reply.messages[1].text), reply.unlistedInsurer, reply.unlistedProgram], ["[COBERTURA]", true, true]);
  // Junto con una obra social de la lista, o diciendo que paga particular: el bono se ve igual.
  for (const text of ["Tengo Alfa Salud y el bono Zeta", "Particular, pero tengo el bono Zeta"]) {
    const mixed = run([msg("bot", "¿Cuál es tu obra social?"), msg("customer", text)]);
    assert.deepEqual([mixed.unlistedInsurer, mixed.unlistedProgram], [true, true], text);
  }
});

test("reemplazar un bono no esconde un dato: lo que el control final frenaba antes, lo sigue frenando", () => {
  // Con una palabra que no dispara la regla del bono en su lugar, el mensaje es el mismo sin el reemplazo.
  let proven = 0;
  for (const text of [
    "Quiero una crema con el bono Zeta piso: 4B", "con el bono Zeta depto 12", "bono Zeta calle Inventada 742",
    "Tengo el bono Zeta credencial 4382", "bono Zeta afiliada 4382", "bono Zeta d.n.i 4382", "bono Zeta DNI 4382", "el bono Zeta departamento 3",
    "Tengo el bono 48213", "bono Zeta 48213", "el cupón Zeta48213", "programa Zeta dpto 2", "bono: piso 4",
  ]) {
    const before = leakCodes(T(run([msg("customer", text.replace(/bono|cupón|programa/, "papel"))]).messages[0].text));
    const after = leakCodes(T(run([msg("customer", text)]).messages[0].text));
    // Si el filtro ya tapó el dato por otra regla, el caso no prueba esta.
    if (before.length === 0) continue;
    proven++;
    for (const code of before) assert.ok(after.includes(code), `${text}: ${T(run([msg("customer", text)]).messages[0].text)}`);
  }
  // Desde el 13/12 el filtro tapa también el número corto que sigue a "d.n.i": ese caso ya no prueba esta regla.
  assert.ok(proven >= 4, `casos que prueban algo: ${proven}`);
  // Un número no es el nombre de un bono.
  for (const text of ["Tengo el bono de descuento del 15%", "Tengo el bono 4B", "¿El cupón 2 sirve?"]) {
    const out = run([msg("customer", text)]);
    assert.deepEqual([T(out.messages[0].text), out.unlistedProgram], [text, false], text);
  }
});

test("un bono con el nombre del contacto adentro: lo que sigue a la marca también se tapa", () => {
  const c = { ...config, contactNames: ["Inventina"] };
  const out = run([msg("customer", "Tengo el bono Inventina Brumosa")], c);
  assert.deepEqual([T(out.messages[0].text), out.unlistedProgram], ["Tengo el bono [NOMBRE] [OBRA SOCIAL]", true]);
});

test("un bono nombrado después de dos puntos se ve; una pregunta sobre el bono, sin nombre, no", () => {
  for (const [text, safe] of [
    ["Tengo el bono: Zeta", "Tengo el bono: [OBRA SOCIAL]"],
    ["Programa: Zeta Vital", "Programa: [OBRA SOCIAL]"],
  ]) {
    const out = run([msg("customer", text)]);
    assert.deepEqual([T(out.messages[0].text), out.unlistedProgram], [safe, true], text);
  }
  for (const text of [
    "¿El cupón vence mañana?", "¿El bono sirve para la crema?", "El bono ya venció", "¿El programa vale para jubilados?", "¿El bono tiene vencimiento?",
    "Tengo un bono pero no lo encuentro", "¿El bono funciona con tarjeta?", "El cupón todavía sirve?", "¿Con el bono cuánto sale?", "El bono para la crema",
  ]) {
    const out = run([msg("customer", text)]);
    assert.deepEqual([T(out.messages[0].text), out.unlistedInsurer, out.unlistedProgram], [text, false, false], text);
  }
});

test("un bono fuera de la lista en la respuesta de la cobertura se anota aparte, y se ve aunque esté al final de una respuesta larga", () => {
  // Lo nombró antes, y a la pregunta contestó otra cosa: en la respuesta de la cobertura no hay bono.
  const earlier = run([msg("customer", "Tengo el bono Zeta"), msg("bot", "¿Cuál es tu obra social?"), msg("customer", "Tengo obra social")]);
  assert.deepEqual([earlier.unlistedProgram, earlier.coverageReplyUnlistedProgram, earlier.coverage], [true, false, "obra_social"]);
  const inReply = run([msg("bot", "¿Cuál es tu obra social?"), msg("customer", "Solo tengo el bono Zeta")]);
  assert.deepEqual([inReply.unlistedProgram, inReply.coverageReplyUnlistedProgram], [true, true]);
  const long = run([msg("bot", "¿Cuál es tu obra social?"), msg("customer", `Particular. ${"Compro siempre en la misma farmacia y ".repeat(15)}también tengo el bono Zeta`)]);
  assert.deepEqual([long.coverage, long.unlistedProgram, long.coverageReplyUnlistedProgram], ["particular", true, true]);
});

test("una obra social desconocida en el turno de cobertura queda marcada, sin su nombre", () => {
  const out = run([msg("bot", "¿Cuál es tu obra social?"), msg("customer", "Cobertura Fantasma")]);
  assert.equal(T(out.messages[1].text), "[COBERTURA]");
  assert.equal(out.coverage, "obra_social");
  assert.equal(out.unlistedInsurer, true);
  assert.deepEqual(out.insurerIds, []);
});

// ── 6. Obra social ───────────────────────────────────────────────────────────────────

test("los nombres y alias de la lista se reemplazan, sin mirar mayúsculas ni acentos", () => {
  const out = run([msg("customer", "¿trabajan con salud inventáda? tengo SALINV"), msg("customer", "o con Mutual  de Prueba")]);
  assert.equal(T(out.messages[0].text), "¿trabajan con [OBRA SOCIAL]? tengo [OBRA SOCIAL]");
  assert.equal(T(out.messages[1].text), "o con [OBRA SOCIAL]");
  assert.deepEqual(out.insurerIds, ["os-1", "os-2"]);
  assert.equal(out.unlistedInsurer, false);
});

test("un alias adentro de otra palabra no cuenta", () => {
  assert.equal(one("salinvernal"), "salinvernal");
});

test("lo que sigue a obra social, prepaga o afiliado a se reemplaza aunque no esté en la lista", () => {
  const out = run([msg("customer", "tengo obra social Cobertura Fantasma y quiero ibuprofeno")]);
  assert.equal(T(out.messages[0].text), "tengo obra social [OBRA SOCIAL] y quiero ibuprofeno");
  assert.equal(out.unlistedInsurer, true);
  assert.equal(one("mi prepaga es Otra Fantasma."), "mi prepaga es [OBRA SOCIAL].");
  assert.equal(one("soy afiliada a Fantasma Salud, ¿la toman?"), "soy afiliada a [OBRA SOCIAL], ¿la toman?");
});

test("preguntar por obras sociales en general no inventa una desconocida", () => {
  const out = run([msg("customer", "¿trabajan con obra social?"), msg("customer", "tengo obra social y quiero saber el horario")]);
  assert.equal(T(out.messages[0].text), "¿trabajan con obra social?");
  assert.equal(T(out.messages[1].text), "tengo obra social y quiero saber el horario");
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
  // @ts-expect-error Un objeto cualquiera no es un SafeText: no compila.
  const forged: SafeText = { text: "hola" };
  // @ts-expect-error Un texto suelto tampoco.
  const raw: SafeText = "hola";
  void forged; void raw;
});

test("el texto filtrado no deja un constructor ni un prototipo para fabricar otro", () => {
  const real = run([msg("customer", "hola")]).messages[0].text;
  const Reachable = Object.getPrototypeOf(real).constructor as new (text: string) => unknown;
  assert.throws(() => new Reachable("texto sin filtrar"), /solo sale del filtro/);
  // Una copia armada con un rodeo compila, pero no se puede leer.
  const copy: SafeText = Object.assign({}, real, { text: "texto editado" });
  assert.equal(isSafeText(copy), false);
  assert.throws(() => readSafeText(copy), /no salió del filtro/);
  assert.equal("text" in real, false);
  assert.equal(JSON.stringify(real), "{}");
  assert.equal(isSafeText(Object.create(real as object)), false);
  assert.equal(isSafeText({ ...real }), false);
  assert.equal(Object.isFrozen(real), true);
});

test("las marcas que escribe el cliente no se confunden con las del filtro", () => {
  const out = run([msg("customer", " [DNI] hola")]);
  assert.equal(T(out.messages[0].text), " [DNI] hola");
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

test("un mensaje más largo que el tope no se corta: se reemplaza entero", () => {
  const out = run([msg("customer", "a".repeat(20_000))]);
  assert.equal(T(out.messages[0].text), "[TEXTO DEMASIADO LARGO]");
  assert.equal(out.counts.TEXTO_LARGO, 1);
  // Cortarlo dejaría el principio de un número que entero se habría reemplazado.
  const edge = run([msg("customer", "Recordatorio de prueba. ".repeat(340).slice(0, 7997) + "00000000")]);
  assert.equal(T(edge.messages[0].text), "[TEXTO DEMASIADO LARGO]");
  assert.equal(filterKnowledgeText("a".repeat(8_001), config).ok, false);
});

test("un texto largo sin arroba no traba el filtro", () => {
  const started = Date.now();
  for (let i = 0; i < 20; i++) run([msg("customer", "a".repeat(8_000))]);
  assert.equal(Date.now() - started < 1_000, true);
});

// ── Lo que encontró la revisión ──────────────────────────────────────────────────────

test("pedir un dato sin signo de pregunta ni verbo abre el turno igual", () => {
  const out = run([msg("bot", "Número de afiliado"), msg("customer", "ZX-42")]);
  assert.equal(T(out.messages[1].text), "[DATO PERSONAL]");
});

test("cualquier pregunta que nombre la cobertura abre un turno de cobertura", () => {
  const out = run([msg("bot", "¿Tenés obra social?"), msg("customer", "Mutual de la Nube")]);
  assert.equal(T(out.messages[1].text), "[COBERTURA]");
  assert.equal(out.coverage, "obra_social");
  assert.equal(out.unlistedInsurer, true);
});

test("en el turno de cobertura una negación manda sobre un nombre, y no saber no resuelve nada", () => {
  const q = "¿Cuál es tu obra social?";
  const no = run([msg("bot", q), msg("customer", "No tengo Salud Inventada, pago particular")]);
  assert.equal(no.coverage, "particular");
  assert.deepEqual(no.insurerIds, []);
  const unsure = run([msg("bot", q), msg("customer", "No sé")]);
  assert.equal(unsure.coverage, null);
  assert.equal(unsure.unlistedInsurer, false);
  assert.equal(T(unsure.messages[1].text), "[COBERTURA]");
});

test("un número con guiones seguido de una unidad no es una concentración", () => {
  assert.equal(one("teléfono 12-345-678 mg"), "teléfono [TELÉFONO] mg");
  assert.equal(one("12 345 678 mg"), "[NÚMERO] mg");
  assert.equal(one("llevo 2 100000 UI"), "llevo 2 100000 UI");
  assert.equal(/\d/.test(one("dato 12    3456")), false);
});

test("un correo con www y un dominio con puerto no dejan nada a la vista", () => {
  assert.equal(one("bruma@www.example.invalid"), "[CORREO]");
  assert.equal(one("turnos.example.com:8443/r/brumalia"), "[LINK]");
});

test("el titular nombrado con una fórmula también es un nombre", () => {
  assert.equal(one("Bono Zeta, titular: Tivra Nuvarel"), "Bono [OBRA SOCIAL], titular: [NOMBRE]");
  assert.equal(one("la titular es Tivra Nuvarel y quiero una crema"), "la titular es [NOMBRE] y quiero una crema");
  // Sin un nombre detrás no se toca.
  for (const text of ["el titular es mi marido", "soy el titular", "¿tiene que venir el titular?"]) assert.equal(one(text), text, text);
});

test("me llamo, con el nombre del contacto conocido, se lleva también el apellido", () => {
  assert.equal(one("me llamo Persona Brumazul", config), "me llamo [NOMBRE]");
});

test("una calle con una abreviatura en el nombre", () => {
  assert.equal(one("Retirar en Av. Dra. Nubalia 742"), "Retirar en [DIRECCIÓN]");
  assert.equal(filterKnowledgeText("Retirar en Av. Dra. Nubalia 742", config).ok, false);
});

test("un nombre de contacto con guion o apóstrofo no rompe el filtro", () => {
  const c = { ...config, contactNames: ["Luz-de-Nube D'Invento"] };
  assert.equal(one("hola", c), "hola");
  assert.equal(one("soy luz-de-nube d'invento", c), "soy [NOMBRE] [NOMBRE]");
});

test("cambiar el contacto en la misma configuración cambia la regla", () => {
  const c = { ...config, contactNames: ["Inventina"] };
  assert.equal(one("soy Inventina", c), "soy [NOMBRE]");
  c.contactNames = ["Brumalia"];
  assert.equal(one("soy Brumalia", c), "soy [NOMBRE]");
  assert.equal(one("soy Inventina", c), "soy Inventina");
});

test("entre dos días no es entre dos calles", () => {
  assert.equal(one("se entrega entre lunes y viernes"), "se entrega entre lunes y viernes");
  assert.equal(one("paso entre las 9 y las 12"), "paso entre las 9 y las 12");
  assert.equal(filterKnowledgeText("Se entrega entre lunes y viernes.", config).ok, true);
});

test("segunda revisión: cobertura, direcciones, correos, credenciales y nombres", () => {
  const cov = run([msg("bot", "¿Tenés cobertura?"), msg("customer", "Mutual Brumazul")]);
  assert.equal(T(cov.messages[1].text), "[COBERTURA]");
  assert.equal(run([msg("bot", "¿Tenés obra social?"), msg("customer", "No")]).coverage, "particular");
  const has = run([msg("bot", "¿Cuál es tu obra social?"), msg("customer", "No tengo la credencial a mano, tengo Salud Inventada")]);
  assert.equal(has.coverage, "obra_social");
  assert.deepEqual(has.insurerIds, ["os-1"]);

  assert.equal(one("Retirar en Av. Nebuluna, 742"), "Retirar en [DIRECCIÓN]");
  assert.equal(one("Retirar entre 7 de Neblina y Brumazul"), "Retirar [DIRECCIÓN]");
  assert.equal(one("Se entrega entre el mediodía y la tarde"), "Se entrega entre el mediodía y la tarde");
  assert.equal(one("llevo entre 2 y 3 cajas"), "llevo entre 2 y 3 cajas");

  assert.equal(one("Lunoria.O'Bruma@example.invalid"), "[CORREO]");
  assert.equal(one("turnos.example.com/r/bruma@correo.invalid/ficha/Nubalia"), "[LINK]");

  assert.equal(one("Mi credencial:ZX-42"), "Mi credencial:[AFILIADO]");
  assert.equal(one("Mi credencial es NUBE"), "Mi credencial es [AFILIADO]");
  assert.equal(one("tengo obra social:Mutual Nebuluna"), "tengo obra social:[OBRA SOCIAL]");
  assert.equal(/\d/.test(one("dato 12" + " ".repeat(7) + "3456")), false);

  assert.equal(one("me llamo Lunoria del Valle de Brumazul"), "me llamo [NOMBRE]");
  assert.equal(one("¡Hola Zu!", { ...config, contactNames: ["Zu"] }), "¡Hola [NOMBRE]!");
  assert.equal(one("Hola Brumaçol", { ...config, contactNames: ["Brumaçol"] }), "Hola [NOMBRE]");
  assert.equal(one("Hola Brumacol", { ...config, contactNames: ["Brumaçol"] }), "Hola [NOMBRE]");
});

test("tercera revisión", () => {
  // Un número atrás de una credencial con letras pegadas.
  assert.equal(one("credencial ZX123456B9 / 00000000"), "credencial [AFILIADO] / [NÚMERO]");
  assert.equal(one("Mi credencial es nro. ZX-42"), "Mi credencial es nro. [AFILIADO]");
  assert.equal(one('Mi credencial es "ZX-42"'), 'Mi credencial es "[AFILIADO]"');
  assert.equal(one("Mi obra social: «Mutual Nebuluna»"), "Mi obra social: «[OBRA SOCIAL]»");
  assert.equal(one("Lunoria+ficha.com.ar@example.invalid"), "[CORREO]");
  assert.equal(one("correo nube@nébula.invalid"), "correo [CORREO]");
  assert.equal(one("Retirar entre Brumazul y 7 de Neblina"), "Retirar [DIRECCIÓN]");
  assert.equal(one("Av. Nebuluna 742B"), "[DIRECCIÓN]");
  assert.equal(one("D.N.I. 234567 mg"), "D.N.I. [DNI] mg");
  assert.equal(/\d/.test(one("dato 12" + " ".repeat(40) + "3456")), false);
  assert.equal(one("Me llamo: Lunoria Brumazul"), "Me llamo: [NOMBRE]");
  assert.equal(one("me llamo Lunoria del Valle de la Bruma Celeste"), "me llamo [NOMBRE]");
  assert.equal(one("tengo obra social Zu Brumalia", { ...config, contactNames: ["Zu"] }), "tengo obra social [OBRA SOCIAL]");

  const a = run([msg("bot", "Indicá tu obra social"), msg("customer", "Mutual Nube")]);
  assert.equal(T(a.messages[1].text), "[COBERTURA]");
  assert.equal(a.coverage, "obra_social");
  const b = run([msg("bot", "¿Cómo te llamás?"), msg("customer", "Lunoria Brumazul")]);
  assert.equal(T(b.messages[1].text), "[DATO PERSONAL]");

  const q = "¿Tenés obra social?";
  const none = run([msg("bot", q), msg("customer", "No tengo Salud Inventada ni otra obra social")]);
  assert.equal(none.coverage, "particular");
  assert.deepEqual(none.insurerIds, []);
  const corrected = run([msg("bot", q), msg("customer", "Sí".padEnd(8000)), msg("customer", "Me corrijo, pago particular")]);
  assert.equal(corrected.coverage, "particular");
});

test("el conocimiento pasa por las mismas reglas que un mensaje", () => {
  for (const [t, kind] of [
    ["credencial ZX-42", "AFILIADO"], ["tengo prepaga Mutual Nebuluna", "OBRA_SOCIAL"],
    ["Descuento con Salud Inventada", "OBRA_SOCIAL"], ["A nombre de Tercero Inventado", "NOMBRE"],
  ] as const) {
    const r = filterKnowledgeText(t, config);
    assert.equal(r.ok, false, t);
    if (!r.ok) assert.deepEqual(r.kinds, [kind], t);
  }
  // El nombre del contacto es de una conversación: no decide sobre un texto que es de todos.
  assert.equal(filterKnowledgeText("Crema Persona 50 g", config).ok, true);
});

test("una promoción cuyas condiciones nombran una obra social se sigue pudiendo ofrecer: solo se ocultan las condiciones", () => {
  const r = filterKnowledgeEntry(
    { producto: "Crema Inventada 50 g", oferta: "2x1", condiciones: "Solo para afiliados de Salud Inventada. Tope de 2 unidades." },
    ["condiciones"], config);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.fields.producto && T(r.fields.producto), "Crema Inventada 50 g");
    assert.equal(r.fields.oferta && T(r.fields.oferta), "2x1");
    assert.equal(r.fields.condiciones, null);
    assert.deepEqual(r.hidden, ["condiciones"]);
  }
});

test("una promoción sin condiciones, o con condiciones limpias, pasa entera", () => {
  const a = filterKnowledgeEntry({ producto: "Crema Inventada 50 g", oferta: "30% en la segunda unidad", condiciones: null }, ["condiciones"], config);
  assert.equal(a.ok && a.hidden.length === 0 && a.fields.condiciones === null, true);
  const b = filterKnowledgeEntry({ producto: "Crema Inventada 50 g", oferta: "2x1", condiciones: "Tope de 2 unidades por compra" }, ["condiciones"], config);
  assert.equal(b.ok && b.fields.condiciones !== null && T(b.fields.condiciones) === "Tope de 2 unidades por compra", true);
});

test("un dato personal en un campo necesario descarta la entrada, sin decir qué decía", () => {
  const r = filterKnowledgeEntry({ producto: "Crema Inventada 50 g", oferta: "Consultar al 1155550000", condiciones: null }, ["condiciones"], config);
  assert.deepEqual(r, { ok: false, field: "oferta", kinds: ["TELEFONO"] });
});

test("un error de configuración no lleva el nombre del contacto", () => {
  assert.throws(
    () => run([msg("customer", "hola")], { ...config, identityQuestions: ["\\d+"], contactNames: ["Brumalia"] }),
    (e: unknown) => e instanceof Error && /no se sabe traducir/.test(e.message) && !e.message.includes("Brumalia"));
});

// ── Textos del conocimiento ──────────────────────────────────────────────────────────

test("un texto del conocimiento sin datos pasa tal cual", () => {
  const r = filterKnowledgeText("20% de descuento en dermocosmética los martes. Tope de 2 unidades.", config);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(T(r.text), "20% de descuento en dermocosmética los martes. Tope de 2 unidades.");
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

// ── Revisión del 13/12 (A1): número rotulado de cualquier largo, alias y dato partido en mensajes ──

test("un número que sigue a DNI, documento, CUIL, afiliado, credencial o token se tapa, tenga el largo que tenga", () => {
  assert.equal(one("el token es 4821"), "el token es [NÚMERO]");
  assert.equal(one("token 48 21, gracias"), "token [NÚMERO], gracias");
  assert.equal(one("Token: 482"), "Token: [NÚMERO]");
  assert.equal(one("dni 12 34 5"), "dni [DNI]");
  // "es el" lo lee también la regla de la credencial dicha con su nombre: quedan dos marcas y ningún número.
  assert.equal(one("mi documento es el 12.34"), "mi documento es [DNI] [DNI]");
  assert.equal(one("mi documento: 12.34"), "mi documento: [DNI]");
  assert.equal(one("cuil 20-1234"), "cuil [DNI]");
  assert.equal(one("nro de afiliado 12 3 4 y quiero ibuprofeno"), "nro de afiliado [AFILIADO] y quiero ibuprofeno");
  assert.equal(one("credencial número 77/01"), "credencial número [AFILIADO]");
  for (const t of ["el token es 4821", "dni 12 34 5", "cuil 20-1234", "mi documento es el 12.34"]) assert.deepEqual(leakCodes(one(t)), [], t);
});

test("la palabra sola, sin número atrás, no tapa nada", () => {
  assert.equal(one("tengo el token, quiero 2 cajas"), "tengo el token, quiero 2 cajas");
  assert.equal(one("no tengo el documento a mano"), "no tengo el documento a mano");
});

test("el alias bancario se tapa, dicho con su nombre o con su forma", () => {
  assert.equal(one("mi alias es farma.prueba.mp"), "mi alias es [DATO PERSONAL]");
  assert.equal(one("Alias: FARMA.PRUEBA"), "Alias: [DATO PERSONAL]");
  assert.equal(one("el alias farma-prueba1 no me anda"), "el alias [DATO PERSONAL] no me anda");
  assert.equal(one("transferí a persona.inventada.mp recién"), "transferí a [DATO PERSONAL] recién");
  // Preguntar por el alias no es decirlo.
  assert.equal(one("¿me pasás el alias?"), "¿me pasás el alias?");
  assert.equal(one("a qué alias transfiero"), "a qué alias transfiero");
});

test("un dato partido en mensajes seguidos del cliente se tapa en todos", () => {
  assert.equal(all([msg("customer", "mi dni es"), msg("customer", "1234"), msg("customer", "5678")]), "mi dni es\n[DNI]\n[DNI]");
  assert.equal(all([msg("customer", "dni 1234"), msg("customer", "5678")]), "dni [DNI]\n[DNI]");
  assert.equal(all([msg("customer", "te paso el token"), msg("customer", "4821")]), "te paso el token\n[NÚMERO]");
  assert.equal(all([msg("customer", "afiliado"), msg("customer", "12 34 después les paso la receta")]), "afiliado\n[AFILIADO] después les paso la receta");
  // Sin rótulo: dos mensajes de solo números que juntos hacen un dato.
  assert.equal(all([msg("customer", "1234"), msg("customer", "5678")]), "[NÚMERO]\n[NÚMERO]");
  assert.equal(all([msg("customer", "12"), msg("customer", "345"), msg("customer", "678")]), "[NÚMERO]\n[NÚMERO]\n[NÚMERO]");
  // Una nota interna o un adjunto en el medio no los separa.
  assert.equal(all([msg("customer", "mi dni es"), msg("operator", "nota", { isInternalNote: true }), msg("customer", null), msg("customer", "1234")]), "mi dni es\n[DNI]");
});

test("lo que no es un dato partido queda como está", () => {
  assert.equal(all([msg("customer", "2")]), "2");
  assert.equal(all([msg("customer", "2"), msg("customer", "600")]), "2\n600");
  // Un mensaje con palabras cierra el rótulo.
  assert.equal(all([msg("customer", "mi dni es 12345678"), msg("customer", "quiero 2 cajas"), msg("customer", "600")]), "mi dni es [DNI]\nquiero 2 cajas\n600");
  // Y un mensaje de la farmacia en el medio, también.
  assert.equal(all([msg("customer", "no encuentro el token"), msg("operator", "¿Cuántas cajas querés?"), msg("customer", "2")]), "no encuentro el token\n¿Cuántas cajas querés?\n2");
  assert.equal(all([msg("customer", "1234"), msg("operator", "¿Algo más?"), msg("customer", "5678")]), "1234\n¿Algo más?\n5678");
});

// ── Segunda vuelta de la revisión del 13/12 ───────────────────────────────────────

test("el alias y el token, en las formas que faltaban", () => {
  assert.equal(one("Mi alias es el siguiente: luna.cobre"), "Mi alias es el siguiente: [DATO PERSONAL]");
  assert.equal(one("¿A qué hora cierran hoy? Mi token de seguridad es 4821"), "¿A qué hora cierran hoy? Mi token de seguridad es [NÚMERO]");
  assert.equal(one("el código del token es 48:21"), "el código del token es [NÚMERO]");
  assert.equal(all([msg("customer", "Mi alias es"), msg("customer", "luna.cobre")]), "Mi alias es\n[DATO PERSONAL]");
  assert.equal(all([msg("customer", "te paso el alias:"), msg("customer", "lunacobre, gracias")]), "te paso el alias:\n[DATO PERSONAL], gracias");
  assert.equal(all([msg("operator", "¿Me pasás el token?"), msg("customer", "4821")]), "¿Me pasás el token?\n[DATO PERSONAL]");
});

test("la seguidilla no se corta por un bloque ya tapado ni por un 'gracias'", () => {
  assert.equal(all([msg("customer", "Mi DNI es 1234"), msg("customer", "5678, gracias")]), "Mi DNI es [DNI]\n[DNI], gracias");
  assert.equal(all([msg("customer", "11 5555"), msg("customer", "0101")]), "[NÚMERO]\n[NÚMERO]");
  assert.equal(all([msg("customer", "Mi token es"), msg("customer", "48:21, gracias")]), "Mi token es\n[NÚMERO], gracias");
  // Cada marca se cuenta una vez.
  const out = run([msg("customer", "1234"), msg("customer", "5678"), msg("customer", "90")]);
  assert.deepEqual([out.messages.map((m) => T(m.text)), out.counts.NUMERO], [["[NÚMERO]", "[NÚMERO]", "[NÚMERO]"], 3]);
});

test("preguntar por el documento no es darlo: lo que sigue no se tapa", () => {
  assert.equal(all([msg("customer", "¿Necesito el DNI para retirar?"), msg("customer", "2 cajas de ibuprofeno")]), "¿Necesito el DNI para retirar?\n2 cajas de ibuprofeno");
  assert.equal(all([msg("customer", "Necesito llevar el DNI"), msg("customer", "el 24 para retirar?")]), "Necesito llevar el DNI\nel 24 para retirar?");
  assert.equal(all([msg("customer", "Hay que llevar la credencial para la compra"), msg("customer", "2")]), "Hay que llevar la credencial para la compra\n2");
});

test("tercera vuelta: credencial con letras, 'este es mi token', el conector antes del alias y la cortesía después del primer bloque", () => {
  assert.equal(all([msg("customer", "Mi credencial es"), msg("customer", "AB42")]), "Mi credencial es\n[AFILIADO]");
  assert.equal(all([msg("customer", "Este es mi token"), msg("customer", "4821")]), "Este es mi token\n[NÚMERO]");
  assert.equal(all([msg("customer", "Mi alias es"), msg("customer", "el siguiente: lunacobre")]), "Mi alias es\nel siguiente: [DATO PERSONAL]");
  assert.equal(all([msg("customer", "DNI 1234, gracias"), msg("customer", "5678")]), "DNI [DNI], gracias\n[DNI]");
  // Y lo que no es un dato sigue igual.
  assert.equal(all([msg("customer", "Mi credencial es"), msg("customer", "de Salud Inventada, quiero ibuprofeno")]), "Mi credencial es\nde [OBRA SOCIAL], quiero ibuprofeno");
  assert.equal(all([msg("customer", "¿Necesito el token?"), msg("customer", "2 cajas")]), "¿Necesito el token?\n2 cajas");
});

// ── 18/12: una dirección sin la palabra "calle" ───────────────────────────────────────
test("18/12 · una dirección sin palabra de calle no llega al modelo cuando el mensaje dice dónde (cerca de, envíos a, vivo en, estoy en)", () => {
  for (const text of ["¿Qué farmacia me queda cerca de Los Inventados 742?", "que sucursal tengo cerca de los inventados 742", "hacen envíos a Los Inventados 742?", "hola, cuanto sale el envio a los inventados 742, Villa Ficticia",
    "Estoy en Los Inventados 742, ¿llegan?", "vivo en Las Supuestas 1200", "¿Llegan hasta Doctor Inventado 55?", "me lo mandan a General Ficticio 3100?", "vivo por Los Inventados 742", "queda a la altura de Inventados 700",
    "lo llevan a Inventados 742 piso 3?", "mi casa queda en Los Inventados 742",
    // Revisión de Codex: una calle que empieza con un número, y una esquina sin altura.
    "¿Toman tarjeta? Estoy en 9 de Inventados 742", "vivo en 25 de Supuestas 1200", "¿Toman tarjeta? Estoy en Inventados y Supuestas", "vivo en Inventados y Supuestas.", "hacen envios a Inventados esquina Supuestas?"]) {
    const out = one(text);
    assert.ok(out.includes("[DIRECCIÓN]") || out.includes("[DATO PERSONAL]"), `${text} → ${out}`);
    assert.ok(!/\d{2,}/.test(out.replace(/\[[^\]]+\]/g, "")), `${text} → ${out}`);
    assert.ok(!/inventad|supuest|ficticio/i.test(out.replace(/Villa Ficticia/g, "")), `${text} → ${out}`);
  }
});
test("18/12 · un producto con su concentración, una hora o una cantidad no son una dirección", () => {
  for (const text of ["quiero ibuprofeno 600", "tienen actron 600?", "necesito amoxidal 500 en jarabe", "me mandan actron 600 a domicilio?", "hacen envios? quiero ibuprofeno 600", "paso a las 18", "llego en 15 minutos", "son 2 cajas de actron 600",
    "¿Hacen envíos a Villa Ficticia?", "el envío llega en 2 horas?", "cuánto sale el envío de ibuprofeno 600 mg", "queda cerca de la plaza", "envian a domicilio hasta las 20?", "mandame 3 cajas", "cambié a losartán 50",
    "lo retiro en Ámbar a las 9", "¿Queda en stock ibuprofeno 600?", "queda en stock actron 600", "les queda ibuprofeno 600?", "estoy en tratamiento con losartán 50", "estoy en el local y no hay nadie", "me lo mandan a casa? es actron 600 x 10"]) {
    assert.equal(one(text), text, text);
  }
});
test("18/12 · lo que contesta cuando se le pidió la calle y la altura, o el barrio, se reemplaza entero", () => {
  for (const ask of ["Sí, hacemos envíos a domicilio en Ciudad Inventada. Pasame tu calle y altura, o una esquina, y te digo el costo.", "Pasame una calle y altura, o una esquina, y te digo qué sucursal te queda más cerca.", "¿En qué barrio o localidad queda?",
    "Si me pasás una calle y altura, o una esquina, te digo cuál te queda más cerca.", "Hay más de un lugar con esa calle y altura. ¿Entre qué calles queda?"]) {
    for (const reply of ["Los Inventados 742", "inventados y supuestas", "los inventados 742, 3 B, timbre Persona", "entre Supuestas y Ficticias"]) {
      const out = T(run([msg("customer", "hola"), msg("agent", ask), msg("customer", reply)]).messages[2].text);
      assert.equal(out, "[DATO PERSONAL]", `${ask} / ${reply} → ${out}`);
    }
  }
});
test("18/12 · un texto del conocimiento no pasa por la regla de la dirección sin palabra de calle", () => {
  assert.equal(filterKnowledgeText("Hacemos envíos a Villa Ficticia 2 veces por día.", config).ok, true);
  assert.equal(filterKnowledgeText("La sucursal queda cerca de Plaza Inventada 25.", config).ok, true);
});

console.log(`\npii-filter: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
