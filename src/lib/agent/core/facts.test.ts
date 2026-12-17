/**
 * El control de lo que redacta el modelo en el modo redactado. Todo inventado.
 * Correr: npx tsx src/lib/agent/core/facts.test.ts
 */
import assert from "node:assert/strict";
import { checkComposed, type ComposedCheck, type Fact } from "./facts";

let passed = 0; const failures: string[] = [];
const test = (name: string, run: () => void) => { try { run(); passed++; } catch (e) { failures.push(name); console.error(`FALLA ${name}\n  ${(e as Error).message}`); } };

const hours = (id: string, o: Partial<Fact> & { label?: string; branch?: string } = {}): Fact => ({
  id, query: 1, kind: "horario", status: true, required: true, branchId: o.branch ?? "tilo", label: o.label ?? "TKL Tilo",
  data: { sucursal: o.label ?? "TKL Tilo", dia: "hoy", estado: "abre", horario: `{${id}}` }, marks: { [id]: { text: "de 8 a 20" } },
  day: { said: "hoy", words: ["hoy"] }, openNow: true, usedKeys: [`horarios/${id}`], usedBranchIds: [o.branch ?? "tilo"], ...o,
});
const insurer: Fact = {
  id: "o1", query: 2, kind: "obra_social", status: true, required: true, branchId: "tilo", label: "TKL Tilo", data: { obra_social: "{o1}", donde: "{o1_donde}", estado: "se trabaja" },
  marks: { o1: { text: "Obra Social Zafiro", review: "la obra social consultada" }, o1_donde: { text: "en TKL Tilo" } }, usedKeys: [], usedBranchIds: ["tilo"],
};
const zones: Fact = { id: "z1", query: 1, kind: "envio", status: true, required: true, data: { envios: "a domicilio", zonas: "{z1}" }, marks: { z1: { text: "CABA, Munro y San Miguel" } }, usedKeys: [], usedBranchIds: [] };
const sunday: Fact = { id: "n1", query: 1, kind: "envio", status: false, required: true, data: { domingos_y_feriados: "no hay envíos" }, marks: {}, usedKeys: [], usedBranchIds: [] };
const pay: Fact = { id: "t1", query: 1, kind: "texto", status: null, required: false, data: { medio: "Tarjeta de débito", vale: "en la sucursal y en el envío" }, marks: {}, usedKeys: ["mediosDePago/1"], usedBranchIds: [] };
const ctx = { names: ["Tilo", "Laurel", "Villa Ficticia", "Loma Falsa"] };
const said = (...sentences: Array<[string, string[]]>) => ({ sentences: sentences.map(([text, facts]) => ({ text, facts })), unanswered: [] as number[] });
const check = (out: unknown, facts: Fact[], queries: number) => checkComposed(out, facts, queries, ctx);
const ok = (r: ComposedCheck) => { if (!r.ok) throw new Error(`rechazado: ${r.rule}`); return r; };
const rule = (r: ComposedCheck) => (r.ok ? `pasó: ${r.text}` : r.rule);

test("una respuesta sola con dos consultas: los datos los pone el código", () => {
  const r = ok(check(said(["Sí, {o1_donde} trabajamos con {o1}.", ["o1"]], ["Hoy abrimos {h1}.", ["h1"]]), [hours("h1"), insurer], 2));
  assert.equal(r.text, "Sí, en TKL Tilo trabajamos con Obra Social Zafiro. Hoy abrimos de 8 a 20.");
  assert.equal(r.review, "Sí, en TKL Tilo trabajamos con la obra social consultada. Hoy abrimos de 8 a 20.");
  assert.deepEqual(r.pending, []);
});
test("si la oración no dice el día, lo pone el código", () => {
  assert.equal(ok(check(said(["TKL Tilo abre {h1}.", ["h1"]]), [hours("h1")], 1)).text, "TKL Tilo abre hoy de 8 a 20.");
});
test("un horario siempre nombra su sucursal", () => {
  assert.equal(rule(check(said(["Hoy abrimos {h1}.", ["h1"]]), [hours("h1")], 1)), "BRANCH_NOT_NAMED");
});
test("con dos sucursales, cada horario en su oración y con su nombre", () => {
  const two = [hours("h1"), hours("h2", { branch: "laurel", label: "TKL Laurel" })];
  ok(check(said(["Hoy TKL Tilo abre {h1}.", ["h1"]], ["Hoy TKL Laurel abre {h2}.", ["h2"]]), two, 1));
  assert.equal(rule(check(said(["Hoy TKL Tilo abre {h2}.", ["h2"]], ["Hoy TKL Laurel abre {h1}.", ["h1"]]), two, 1)), "NO_BACKING");
  assert.equal(rule(check(said(["Hoy TKL Tilo abre {h1} y TKL Laurel {h2}.", ["h1", "h2"]]), two, 1)), "FACTS_MIXED");
});
test("lo que no tiene respaldo no sale", () => {
  const one = [hours("h1")];
  for (const [text, expected] of [
    ["Hoy TKL Tilo abre de 8 a 22.", "DIGITS"], ["Hoy TKL Tilo abre {h1}, hasta las ocho.", "DIGITS"], ["Hoy y mañana TKL Tilo abre {h1}.", "NO_BACKING"], ["Hoy TKL Laurel abre {h1}.", "NO_BACKING"],
    ["Hoy TKL Tilo abre {h1} y aplicamos vacunas.", "NO_BACKING"], ["Hoy TKL Tilo abre {h1} y aceptamos tarjeta.", "NO_BACKING"], ["Hoy TKL Tilo, en Loma Falsa, abre {h1}.", "NO_BACKING"],
    ["Hoy TKL Tilo abre {h1}, frente al Banco Imaginario.", "NO_BACKING"], ["Hoy TKL Tilo abre {h9}.", "MARK_UNKNOWN"], ["Hoy TKL Tilo no abre {h1}.", "POLARITY"], ["Hoy TKL Tilo abre {h1}. Es gratis.", "NO_BACKING"],
    ["¿Hoy TKL Tilo abre {h1}?", "QUESTION"], ["Hoy TKL Tilo abre {h1} y trabajamos con tu obra social.", "NO_BACKING"],
  ] as const) assert.equal(rule(check(said([text, ["h1"]]), one, 1)), expected, text);
  assert.equal(rule(check(said(["Hoy TKL Tilo abre {h1}.", []]), one, 1)), "MARK_UNKNOWN");
  assert.equal(rule(check(said(["Hoy TKL Tilo abre {h1}.", ["h1"]], ["Te esperamos con promociones.", []]), one, 1)), "NO_BACKING");
  assert.equal(rule(check(said(["Hoy TKL Tilo abre {h1}.", ["h1", "x9"]]), one, 1)), "UNKNOWN_CITATION");
});
test("abierto o cerrado ahora tiene que ser lo que dice el dato", () => {
  ok(check(said(["Sí, TKL Tilo está abierta ahora, abre {h1}.", ["h1"]]), [hours("h1")], 1));
  assert.equal(rule(check(said(["TKL Tilo ahora está cerrada, hoy abre {h1}.", ["h1"]]), [hours("h1")], 1)), "OPEN_NOW");
  assert.equal(rule(check(said(["TKL Tilo está abierta, hoy abre {h1}.", ["h1"]]), [hours("h1", { openNow: false })], 1)), "OPEN_NOW");
});
test("un día que no abre se dice con su negación y con su día", () => {
  const closed = hours("h1", { status: false, data: { sucursal: "TKL Tilo", dia: "el domingo", estado: "no abre" }, marks: {}, day: { said: "el domingo", words: ["domingo"] }, openNow: null, tail: "En CABA sí abre TKL Laurel, de 9 a 13." });
  assert.equal(ok(check(said(["El domingo TKL Tilo no abre.", ["h1"]]), [closed], 1)).text, "El domingo TKL Tilo no abre. En CABA sí abre TKL Laurel, de 9 a 13.");
  assert.equal(rule(check(said(["El domingo TKL Tilo abre.", ["h1"]]), [closed], 1)), "POLARITY");
  assert.equal(rule(check(said(["TKL Tilo no abre.", ["h1"]]), [closed], 1)), "DAY_NOT_NAMED");
});
test("el envío: zonas y domingos", () => {
  const r = ok(check(said(["Los domingos y feriados no hacemos envíos.", ["n1"]], ["Los demás días sí, en {z1}.", ["z1"]]), [zones, sunday], 1));
  assert.equal(r.text, "Los domingos y feriados no hacemos envíos. Los demás días sí, en CABA, Munro y San Miguel.");
  assert.equal(rule(check(said(["Sí, hacemos envíos en {z1}.", ["z1"]]), [zones, sunday], 1)), "INCOMPLETE");
  // Citar un dato y dejar la consulta pendiente no saltea el que es obligatorio.
  assert.equal(rule(check({ sentences: [{ text: "Sí, hacemos envíos en {z1}.", facts: ["z1"] }], unanswered: [1] }, [zones, sunday], 1)), "INCOMPLETE");
  // El "no" de los domingos no alcanza para decir que no hay envíos.
  assert.equal(rule(check(said(["No hacemos envíos.", ["n1"]], ["Los demás días sí, en {z1}.", ["z1"]]), [zones, sunday], 1)), "INCOMPLETE");
  assert.equal(rule(check(said(["No hacemos envíos los domingos, pero sí en {z1}.", ["n1", "z1"]]), [zones, sunday], 1)), "FACTS_MIXED");
});
test("un texto de la planilla se puede decir con otras palabras, sin sumar datos", () => {
  ok(check(said(["Sí, podés pagar con tarjeta de débito, en la sucursal o en el envío.", ["t1"]]), [pay], 1));
  assert.equal(rule(check(said(["Sí, podés pagar con tarjeta de crédito.", ["t1"]]), [pay], 1)), "NO_BACKING");
  assert.equal(rule(check(said(["No podés pagar con tarjeta de débito.", ["t1"]]), [pay], 1)), "POLARITY");
});
test("lo que falta contestar queda pendiente", () => {
  const r = ok(check({ sentences: [{ text: "Hoy TKL Tilo abre {h1}.", facts: ["h1"] }], unanswered: [2] }, [hours("h1")], 2));
  assert.deepEqual(r.pending, [2]);
  assert.deepEqual(ok(check(said(["Hoy TKL Tilo abre {h1}.", ["h1"]]), [hours("h1")], 2)).pending, [2]);
});
test("un texto entero del código va solo en su oración", () => {
  const whole: Fact = { id: "f1", query: 1, kind: "frase", status: null, required: true, whole: true, data: { texto: "{f1}" }, marks: { f1: { text: "Por este chat atendemos de lunes a viernes de 9 a 19." } }, usedKeys: [], usedBranchIds: [] };
  assert.equal(ok(check(said(["¡Hola!", []], ["{f1}", ["f1"]]), [whole], 1)).text, "¡Hola! Por este chat atendemos de lunes a viernes de 9 a 19.");
  assert.equal(ok(check(said(["{f1}", ["f1"]]), [whole], 1)).review, "");
  assert.equal(rule(check(said(["Te cuento: {f1}", ["f1"]]), [whole], 1)), "FACTS_MIXED");
});
test("el largo: 300 con una consulta, 450 con más de una", () => {
  const long = `Hoy TKL Tilo abre {h1}, ${"y te esperamos con ganas ".repeat(12)}siempre.`;
  assert.equal(rule(check(said([long, ["h1"]]), [hours("h1")], 1)), "TOO_LONG");
  ok(check(said([long, ["h1"]]), [hours("h1")], 2));
});
test("las reglas de siempre también valen", () => {
  assert.equal(rule(check(said(["Hoy TKL Tilo abre {h1}, te recomiendo venir.", ["h1"]]), [hours("h1")], 1)), "INDICATION");
  assert.equal(rule(check(said(["Estimado cliente, hoy TKL Tilo abre {h1}.", ["h1"]]), [hours("h1")], 1)), "TONE_PHRASE");
  for (const bad of [null, {}, { sentences: "x" }, { sentences: [{ text: 1, facts: [] }], unanswered: [] }, { sentences: [], unanswered: [] }]) assert.equal(rule(check(bad, [hours("h1")], 1)), "EMPTY");
});

console.log(`\nfacts: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
