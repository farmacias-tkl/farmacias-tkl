/**
 * Prueba de fuga: qué se guarda de una conversación. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/leak-test/evaluate.test.ts
 */
import assert from "node:assert/strict";
import { DEFAULT_PII_FILTER_CONFIG } from "../core/pii-filter";
import type { MessageAuthor, SnapshotMessage } from "../core/types";
import { BRANCH_A, sampleContent } from "../knowledge/fixture";
import { knowledgeSource } from "../knowledge/source";
import { simulate, type SimMessage } from "../sim/runner";
import { evaluateConversation, leakTestFilterConfig } from "./evaluate";

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const source = knowledgeSource(sampleContent(), 7);
const CONTACT = ["Lunoria Brumazul"];
const config = leakTestFilterConfig(source.insurers, CONTACT);

const BASE = new Date("2026-12-15T15:00:00.000Z");
let seq = 0;
const msg = (author: MessageAuthor, text: string | null, extra: Partial<SnapshotMessage> = {}): SnapshotMessage =>
  ({ id: `m${++seq}`, author, isInternalNote: false, at: new Date(BASE.getTime() + seq * 60_000), text, attachment: null, ...extra });

const evaluated = (messages: SnapshotMessage[]) => {
  const r = evaluateConversation(messages, config);
  assert.ok(r.ok);
  return r;
};

async function main() {
  await test("la configuración es la del agente: las reglas por defecto, las obras sociales del conocimiento y el nombre del contacto", () => {
    assert.deepEqual(config, { ...DEFAULT_PII_FILTER_CONFIG, insurers: source.insurers, contactNames: CONTACT });
  });

  await test("guarda el texto filtrado de cada mensaje público con texto, en orden y con su autor", () => {
    const r = evaluated([
      msg("bot", "¿Cuál es tu número de DNI?"),
      msg("customer", "30111222"),
      msg("operator", "Gracias Lunoria, ya lo anoto"),
      msg("customer", "tengo Obra Social Alfa, ¿me sirve?"),
    ]);
    assert.deepEqual(r.messages, [
      { author: "menu", text: "¿Cuál es tu número de DNI?", stopped: [] },
      { author: "cliente", text: "[DATO PERSONAL]", stopped: [] },
      { author: "operador", text: "Gracias [NOMBRE], ya lo anoto", stopped: [] },
      { author: "cliente", text: "tengo [OBRA SOCIAL], ¿me sirve?", stopped: [] },
    ]);
    assert.equal(r.replaced.DATO_PERSONAL, 1);
    assert.equal(r.replaced.NOMBRE, 1);
    assert.equal(r.replaced.OBRA_SOCIAL, 1);
    assert.equal(r.stoppedCount, 0);
  });

  await test("las notas internas, los mensajes sin texto y los de autor desconocido no se guardan: se cuentan", () => {
    const r = evaluated([
      msg("operator", "nota: llamó la hija, Nubalia", { isInternalNote: true }),
      msg("customer", null, { attachment: "image" }),
      msg("unknown", "texto de alguien que no se sabe quién es"),
      msg("customer", "hola"),
    ]);
    assert.deepEqual(r.messages, [{ author: "cliente", text: "hola", stopped: [] }]);
    assert.deepEqual(r.omitted, { internalNotes: 1, withoutText: 1, unknownAuthor: 1 });
  });

  await test("un mensaje con forma de dato queda marcado con lo que frena el control, y solo ese mensaje", () => {
    const r = evaluated([
      msg("customer", "hola, quiero vitamina D 100000 UI"),
      msg("customer", "y un jabón"),
      msg("operator", "escribinos a ventas@"),
    ]);
    assert.deepEqual(r.messages.map((m) => m.stopped), [["DIGITS"], [], ["AT_SIGN"]]);
    assert.equal(r.stoppedCount, 2);
  });

  await test("es lo que recibe el modelo: los textos de una consulta coinciden con los que se guardan", async () => {
    const messages: SimMessage[] = [
      { from: "cliente", minute: 0, text: "hola, me llamo Lunoria Brumazul y mi mail es lunoria@example.com" },
      { from: "cliente", minute: 1, text: "¿a qué hora abren hoy?" },
    ];
    const result = await simulate({ messages, state: { branchId: BRANCH_A, contactNames: CONTACT } }, { source, branchNames: { [BRANCH_A]: "Inventada A" } }, { base: BASE });
    const classify = result.modelCalls.find((c) => c.task === "classify");
    assert.ok(classify, "la consulta no llegó a clasificarse");
    const stored = evaluated(messages.map((m) => msg("customer", m.text)));
    assert.deepEqual(stored.messages.map((m) => m.text), classify.received);
    assert.equal(stored.messages.some((m) => /Lunoria|Brumazul|example/.test(m.text)), false);
  });

  await test("es lo que recibe el modelo: los textos de un pedido coinciden con los que se guardan", async () => {
    const messages: SimMessage[] = [
      { from: "cliente", minute: 0, text: "quiero dos cremas inventadas, a nombre de Lunoria Brumazul" },
    ];
    const result = await simulate({ messages, state: { branchId: BRANCH_A, contactNames: CONTACT } }, { source, branchNames: { [BRANCH_A]: "Inventada A" } }, { base: BASE });
    const extract = result.modelCalls.find((c) => c.task === "extract");
    assert.ok(extract, "el pedido no llegó al resumen");
    const stored = evaluated(messages.map((m) => msg("customer", m.text)));
    assert.deepEqual(stored.messages.map((m) => m.text), extract.received);
  });

  await test("el texto de un mensaje no cambia con lo que llega después: vale para cualquier momento en que se llame al modelo", () => {
    const conversation = [
      msg("customer", "hola, soy afiliada a Obra Social Alfa"),
      msg("bot", "¿Tenés cobertura médica o lo abonás particular?"),
      msg("customer", "Alfa Salud"),
      msg("bot", "Número de afiliado"),
      msg("customer", "AB-4455"),
      msg("customer", "y vivo en Calle Inventada 742, 3 B"),
      msg("operator", "Perfecto Lunoria, te lo mandamos"),
      msg("customer", "gracias! mi cel es 11 5555 0101"),
    ];
    const whole = evaluated(conversation).messages;
    for (let n = 1; n <= conversation.length; n++) {
      assert.deepEqual(evaluated(conversation.slice(0, n)).messages, whole.slice(0, n), `con ${n} mensajes`);
    }
  });

  await test("no leer las notas internas ni los mensajes sin texto da el mismo resultado que dárselos al filtro: los saltea sin que cambie lo que sigue", () => {
    // La corrida lee de la base solo los mensajes públicos con texto. El agente le va a dar al
    // filtro la conversación entera. Tiene que salir lo mismo.
    const all = [
      msg("bot", "Para seguir, ¿cuál es tu número de DNI?"),
      msg("operator", "ojo: la hija se llama Nubalia", { isInternalNote: true }),
      msg("customer", null),
      msg("customer", "30111222"),
      msg("operator", "Gracias Lunoria, ya lo anoto"),
      msg("customer", "   "),
      msg("operator", "nota: llamar mañana al 11 5555 0101", { isInternalNote: true }),
      msg("customer", "tengo Obra Social Alfa y quiero vitamina D 100000 UI"),
    ];
    const read = all.filter((m) => !m.isInternalNote && m.text !== null);
    const whole = evaluated(all);
    const fromBase = evaluated(read);
    assert.equal(whole.messages.length, 4);
    assert.deepEqual(fromBase.messages, whole.messages);
    assert.deepEqual(fromBase.replaced, whole.replaced);
    assert.equal(fromBase.stoppedCount, whole.stoppedCount);
    assert.deepEqual(whole.omitted, { internalNotes: 2, withoutText: 2, unknownAuthor: 0 });
    assert.deepEqual(fromBase.omitted, { internalNotes: 0, withoutText: 1, unknownAuthor: 0 });
  });

  await test("si el filtro no se puede armar no se guarda ningún texto, y el aviso no trae nada de la conversación", () => {
    const logged: unknown[] = [];
    const original = { log: console.log, error: console.error, warn: console.warn };
    console.log = console.error = console.warn = (...args: unknown[]) => { logged.push(...args); };
    let r;
    try { r = evaluateConversation([msg("customer", "me llamo Lunoria Brumazul")], { ...config, identityQuestions: ["("] }); }
    finally { Object.assign(console, original); }
    assert.deepEqual(r, { ok: false });
    assert.deepEqual(logged, []);
  });

  await test("evaluar no escribe en ningún registro", () => {
    const logged: unknown[] = [];
    const original = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
    console.log = console.error = console.warn = console.info = console.debug = (...args: unknown[]) => { logged.push(...args); };
    try { evaluateConversation([msg("customer", "mi DNI es 30111222 y vivo en Calle Inventada 742")], config); }
    finally { Object.assign(console, original); }
    assert.deepEqual(logged, []);
  });

  console.log(`\nleak-test/evaluate: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
}
void main();
