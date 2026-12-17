/**
 * Qué obra social escribió el cliente, para el resumen del pedido (17/12). PURO. Nombres inventados.
 *
 *   npx tsx src/lib/agent/core/insurer-written.test.ts
 */
import assert from "node:assert/strict";
import { readInsurers, coverageLine, type CoverageLine } from "./insurer-written";
import type { KnowledgeInsurer } from "./model";
import { DEFAULT_PII_FILTER_CONFIG } from "./pii-filter";
import type { MessageAuthor, SnapshotMessage } from "./types";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const INSURERS: KnowledgeInsurer[] = [
  { id: "os-alfa", kind: "obra_social", status: "se_trabaja", names: ["Obra Social Alfa", "Alfa Salud"] },
  { id: "os-osin", kind: "obra_social", status: "se_trabaja", names: ["OSIN (ex IOSIN)"] },
  { id: "os-ospi", kind: "obra_social", status: "se_trabaja", names: ["OSPI (Pintores)"] },
  { id: "os-mar", kind: "obra_social", status: "se_trabaja", names: ["Mar Sano"] },
  { id: "os-dos-1", kind: "obra_social", status: "se_trabaja", names: ["Norte Uno (Marinos)"] },
  { id: "os-dos-2", kind: "obra_social", status: "se_trabaja", names: ["Norte Dos (Marinos)"] },
  { id: "prog-gamma", kind: "programa", status: "se_trabaja", names: ["Programa Gamma (Zetalab)"] },
];
const MENU_ASKS_NAME = "Por favor, indícame el nombre de la Obra Social:";
const MENU_ASKS_COVERAGE = "¿Tu pedido es con cobertura médica o lo abonás de forma particular?";
let n = 0;
const m = (author: MessageAuthor, text: string | null, extra: Partial<SnapshotMessage> = {}): SnapshotMessage => ({ id: `m${++n}`, author, isInternalNote: false, at: new Date(1_800_000_000_000 + n * 60_000), text, attachment: null, ...extra });
const read = (messages: SnapshotMessage[], contactNames: string[] = []) => readInsurers(messages, INSURERS, { ...DEFAULT_PII_FILTER_CONFIG, insurers: INSURERS, contactNames });
/** Lo que contestó cuando el menú le pidió el nombre. */
const answer = (...texts: string[]) => read([m("bot", MENU_ASKS_COVERAGE), m("customer", "Obra Social"), m("bot", MENU_ASKS_NAME), ...texts.map((t) => m("customer", t)), m("bot", "Por favor, indícame el número de afiliado:"), m("customer", "61234567")]);

test("la respuesta al menú con el nombre corto, o sin los paréntesis, es la de la lista", () => {
  for (const [text, id] of [["OSIN", "os-osin"], ["osin", "os-osin"], ["IOSIN", "os-osin"], ["Ospi pintores", "os-ospi"], ["Tengo OSPI 210", "os-ospi"], ["Alfa Salud", "os-alfa"], ["marsano", "os-mar"], ["OSIN210", "os-osin"]] as const) {
    assert.deepEqual([answer(text).ids, answer(text).written], [[id], null], text);
  }
  // Lo que va entre paréntesis y es de dos obras sociales no elige ninguna.
  assert.deepEqual([answer("Marinos").ids, answer("Marinos").written], [[], { text: "Marinos" }]);
});

test("un nombre que no está en la lista se copia como lo escribió", () => {
  for (const [text, shown] of [["Zafiro Salud", "Zafiro Salud"], ["Hola, mi obra social es Zafiro Salud, gracias", "Zafiro Salud"], ["tengo zafiro 210", "zafiro 210"], ["Obra Social de Torneros", "Obra Social de Torneros"], ["OMEGA-DAS", "OMEGA-DAS"]] as const) {
    assert.deepEqual([answer(text).ids, answer(text).written], [[], { text: shown }], text);
  }
  assert.deepEqual(answer("Zafiro", "Salud").written, { text: "Zafiro Salud" });
  // También si lo escribió en otra parte, o al contestar si tiene cobertura.
  assert.deepEqual(read([m("customer", "Quiero un jarabe, tengo la obra social Zafiro")]).written, { text: "Zafiro" });
  assert.deepEqual(read([m("bot", MENU_ASKS_COVERAGE), m("customer", "tengo Zafiro Salud")]).written, { text: "Zafiro Salud" });
});

test("un dato personal no se copia: queda el nombre sin él, o se manda a la conversación", () => {
  assert.deepEqual(answer("Zafiro Salud 61234567801").written, { text: "Zafiro Salud" });
  assert.deepEqual(answer("61234567801").written, { text: null });
  assert.deepEqual(read([m("bot", MENU_ASKS_NAME), m("customer", "Persona Inventada")], ["Persona Inventada"]).written, { text: null });
  for (const text of ["no la encuentro, te paso la foto", "¿cuál necesitás?", "es la de mi marido que trabaja en la fábrica de acá a la vuelta hace muchos años ya"]) assert.deepEqual(answer(text).written, { text: null }, text);
  // Contestó con una foto de la credencial.
  assert.deepEqual(read([m("bot", MENU_ASKS_NAME), m("customer", null, { attachment: "image" })]).written, { text: null });
});

test("revisión del 17/12 · ni se pierde un nombre ni se copia el de una persona", () => {
  const contact = read([m("bot", MENU_ASKS_NAME), m("customer", "Obra Social de Persona Inventada")], ["Persona Inventada"]);
  assert.ok(!/persona|inventada/i.test(contact.written?.text ?? ""), String(contact.written?.text));
  // La que dice que no tiene no es la suya; y la que nombra además de una de la lista también figura.
  assert.deepEqual([answer("No tengo OSIN, ahora tengo Zafiro").ids, answer("No tengo OSIN, ahora tengo Zafiro").written], [[], { text: "Zafiro" }]);
  assert.deepEqual([answer("OSIN y Zafiro Salud").ids, answer("OSIN y Zafiro Salud").written], [["os-osin"], { text: "Zafiro Salud" }]);
  assert.deepEqual([answer("OSIN, plan 210").ids, answer("OSIN, plan 210").written], [["os-osin"], null]);
  // El nombre en un mensaje y la receta en otro: queda el nombre.
  assert.deepEqual(answer("Zafiro Salud", "te paso la receta").written, { text: "Zafiro Salud" });
});

test("sin un nombre no se inventa: el botón, un sí, no sabe, o no le preguntaron", () => {
  for (const text of ["Obra social", "sí", "no sé"]) assert.deepEqual([answer(text).ids, answer(text).written, answer(text).isPrivate], [[], null, false], text);
  // Tocó el botón y mandó la receta, o siguió con el pedido: nada de eso es un nombre. Si en esa frase nombra una, no se pierde.
  const after = (text: string) => read([m("bot", MENU_ASKS_COVERAGE), m("customer", "Obra Social"), m("customer", text)]).written;
  assert.deepEqual([after("te paso la receta"), after("necesito dos cajas"), after("tengo Zafiro, te paso la receta")], [null, null, { text: null }]);
  // Al pedirle el nombre contesta que es particular. Vale lo último.
  assert.equal(answer("Particular").isPrivate, true);
  assert.deepEqual([answer("No soy particular, tengo OSIN").isPrivate, answer("No soy particular, tengo OSIN").ids], [false, ["os-osin"]]);
  // Un programa de un laboratorio no es una obra social, y una nota interna no se lee.
  assert.deepEqual([answer("Programa Gamma").ids, answer("Programa Gamma").written], [[], null]);
  assert.equal(read([m("bot", MENU_ASKS_NAME), m("customer", "Zafiro", { isInternalNote: true })]).written, null);
});

test("17/12 · la obra social registrada que mostró el menú", () => {
  const menu = (name: string, style = "*") => `Tus datos son:\n${style}DNI:${style} 12345678\n${style}Obra social:${style} ${name}\n${style}Numero de afiliado:${style} 61234567`;
  const shown = (text: string, ...rest: SnapshotMessage[]) => read([m("bot", MENU_ASKS_COVERAGE), m("customer", "Obra Social"), m("bot", text), m("customer", "Son correctos"), ...rest]);
  assert.deepEqual([shown(menu("Zafiro Salud")).registered, shown(menu("Zafiro Salud")).ids, shown(menu("Zafiro Salud")).written], [{ text: "Zafiro Salud" }, [], null]);
  // La otra forma del menú, y con el nombre corto: el de la planilla.
  assert.deepEqual(shown("Tus datos son:\n_DNI: 12345678\n_Obra social: osin\n_Numero de afiliado:_ 61234567").registered, { text: "OSIN (ex IOSIN)" });
  assert.deepEqual(shown(menu("Alfa Salud")).registered, { text: "Obra Social Alfa" });
  // Sin el número que traiga pegado. Si es solo un número, se manda a la conversación. Vacía o "particular": ninguna.
  assert.deepEqual([shown(menu("Zafiro 61234567801")).registered, shown(menu("61234567801")).registered, shown(menu("")).registered, shown(menu("Particular")).registered], [{ text: "Zafiro" }, { text: null }, null, null]);
  // Ni el número de afiliado corto, ni un "ninguna".
  assert.deepEqual([shown(menu("Zafiro (af. 1234)")).registered, shown(menu("Zafiro Salud N° 1234")).registered, shown(menu("Zafiro 210")).registered], [{ text: "Zafiro" }, { text: "Zafiro Salud" }, { text: "Zafiro 210" }]);
  assert.deepEqual(["Ninguna", "Sin datos", "No tiene", "-", "No informada"].map((x) => shown(menu(x)).registered), [null, null, null, null, null]);
  // Al ver sus datos dijo que ahora es particular: vale eso.
  const now = read([m("bot", MENU_ASKS_COVERAGE), m("customer", "Obra Social"), m("bot", menu("Zafiro Salud")), m("customer", "No, ahora es particular")]);
  assert.equal(now.isPrivate, true);
  // Un nombre de la planilla que no entra en la nota no la rompe.
  const long = `Obra ${"Larga ".repeat(14)}`.trim();
  assert.deepEqual(readInsurers([m("bot", menu(long))], [{ id: "os-larga", names: [long], kind: "obra_social" } as never], { contactNames: [], phones: [], insurers: [] } as never).registered, { text: null });
  // El menú pide otra vez el nombre: vale lo que contestó, y lo registrado queda como dato.
  assert.deepEqual(shown(menu("Zafiro Salud"), m("bot", MENU_ASKS_NAME), m("customer", "OSIN")).ids, ["os-osin"]);
  // Solo el menú: si lo escribe el cliente, no es un registro.
  assert.equal(read([m("customer", menu("Zafiro Salud"))]).registered, null);
});

test("la línea de la cobertura", () => {
  const line = (o: Partial<CoverageLine>) => coverageLine({ value: "obra_social", names: [], unlisted: false, written: null, registered: null, hasPrescription: false, pending: "falta confirmar", ...o });
  assert.equal(line({ names: ["Obra Social Alfa"] }), "obra social (nombró: Obra Social Alfa)");
  assert.equal(line({ hasPrescription: true }), "obra social (no la indicó; ver receta)");
  assert.equal(line({}), "obra social (no la indicó)");
  assert.equal(line({ registered: { text: "Zafiro Salud" }, hasPrescription: true }), "obra social (registrada en el menú: Zafiro Salud)");
  assert.equal(line({ registered: { text: null } }), "obra social (registrada en el menú; ver la conversación)");
  // La mostró el menú y no hubo otra respuesta: también se dice.
  assert.equal(line({ value: null, registered: { text: "Zafiro Salud" } }), "obra social (registrada en el menú: Zafiro Salud)");
  // Lo que indicó el cliente vale más que lo registrado.
  assert.equal(line({ registered: { text: "Zafiro Salud" }, names: ["Obra Social Alfa"] }), "obra social (nombró: Obra Social Alfa)");
  assert.equal(line({ registered: { text: "Zafiro Salud" }, unlisted: true, written: "Rubí" }), "obra social (escribió: Rubí; no está en la lista)");
  assert.equal(line({ value: "particular", registered: { text: "Zafiro Salud" } }), "particular");
  assert.equal(line({ unlisted: true, written: "Zafiro Salud" }), "obra social (escribió: Zafiro Salud; no está en la lista)");
  assert.equal(line({ unlisted: true }), "obra social (escribió algo que no está en la lista; ver la conversación)");
  assert.equal(line({ names: ["Obra Social Alfa"], unlisted: true, written: "Zafiro" }), "obra social (nombró: Obra Social Alfa) — también escribió: Zafiro; no está en la lista");
  assert.equal(line({ value: "particular" }), "particular");
  assert.equal(line({ value: "particular", unlisted: true, written: "Zafiro" }), "particular — también escribió: Zafiro; no está en la lista");
  assert.equal(line({ value: null }), "falta confirmar");
});

console.log(`insurer-written: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
