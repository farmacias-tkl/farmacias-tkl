/**
 * El banco de conversaciones completas, como prueba, y el corredor turno por turno.
 * Sin red y sin base. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/sim/conversations.test.ts            la prueba, con el informe de referencia
 *   npx tsx src/lib/agent/sim/conversations.test.ts --detalle  además, cada turno con lo que contestó el agente
 *
 * Pasa si los turnos sin marca dan lo esperado y los marcados como falla conocida siguen sin
 * darlo. Si un pendiente empieza a pasar, falla y pide sacarle la marca: así el arreglo queda
 * registrado en el mismo cambio que lo hace.
 */
import assert from "node:assert/strict";
import { decideWithOrder } from "../core/order-agent";
import type { Decision } from "../core/decide";
import { rulesModel } from "../model/rules";
import { DEFAULT_BASE, KNOWLEDGE } from "./cases";
import { CONVERSATIONS } from "./conversation-cases";
import { OBSERVED_OUTCOMES, judge, knownFor, report, runConversation, type Conversation, type ConversationResult, type TurnExpect } from "./conversations";
import { buildSnapshot } from "./runner";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

// ── El corredor ──────────────────────────────────────────────────────────────────────────────────
const ANY: TurnExpect = { outcome: "completa" };
const order: Conversation = {
  name: "prueba", about: "", knowledge: "muestra", base: DEFAULT_BASE,
  steps: [{ from: "cliente", text: "Hola, quiero pedir un Analgésico Inventado 400", expect: ANY }, { from: "cliente", text: "lo retiro", expect: ANY }],
};

test("lo que el agente contestó de verdad entra al historial del turno siguiente", async () => {
  const { turns } = await runConversation(order, KNOWLEDGE.muestra());
  assert.equal(turns.length, 2);
  assert.notEqual(turns[0].reply, null);
  // El segundo turno se decide con la respuesta del primero adentro: la foto armada a mano con ese texto da la misma decisión.
  const knowledge = KNOWLEDGE.muestra();
  const deps = { model: rulesModel(), knowledge: knowledge.source, branchNames: knowledge.branchNames };
  const first = await decideWithOrder(buildSnapshot([{ from: "cliente", minute: 0, text: "Hola, quiero pedir un Analgésico Inventado 400" }], { nowMinute: 0 }, new Date(DEFAULT_BASE)), deps, null);
  const byHand = await decideWithOrder(buildSnapshot([
    { from: "cliente", minute: 0, text: "Hola, quiero pedir un Analgésico Inventado 400" }, { from: "agente", minute: 1, text: turns[0].reply as string }, { from: "cliente", minute: 2, text: "lo retiro" },
  ], { nowMinute: 2 }, new Date(DEFAULT_BASE)), deps, first.order.form);
  assert.equal(turns[1].reply, byHand.decision.text);
  assert.equal(turns[1].decision.reason, byHand.decision.reason);
});

test("el estado pasa de un turno al otro: sin él, el segundo turno no sabe del pedido", async () => {
  const { turns } = await runConversation(order, KNOWLEDGE.muestra());
  assert.equal(turns[1].decision.reason, "ORDER_QUESTION");
});

test("un mensaje sin `expect` no corre al agente: el siguiente llega antes", async () => {
  const { turns } = await runConversation({ ...order, steps: [{ from: "cliente", text: "Hola" }, { from: "cliente", text: "quiero pedir un Analgésico Inventado 400", expect: ANY }] }, KNOWLEDGE.muestra());
  assert.equal(turns.length, 1);
});

test("el historial fijado a mano se respeta tal cual", async () => {
  const fixed = "¿Lo retirás o te lo enviamos?";
  const { turns } = await runConversation({ ...order, steps: [{ from: "cliente", text: "Hola, quiero pedir un Analgésico Inventado 400" }, { from: "agente", text: fixed }, { from: "cliente", text: "lo retiro", expect: ANY }] }, KNOWLEDGE.muestra());
  assert.equal(turns.length, 1);
  assert.equal(turns[0].decision.reason, "ORDER_QUESTION");
});

test("con una persona atendiendo, el agente no le escribe al cliente", async () => {
  const { turns } = await runConversation({ ...order, steps: [{ state: { assignee: "persona" } }, { from: "cliente", text: "Hola, ¿a qué hora cierran?", expect: { outcome: "silencio" } }] }, KNOWLEDGE.muestra());
  assert.equal(turns[0].reply, null);
  assert.equal(turns[0].observed, "silencio_autorizado");
});

// ── Cómo se cuenta un turno ──────────────────────────────────────────────────────────────────────
const decision = (over: Partial<Decision>): Decision => ({ action: "reply", reason: "ANSWERED_BY_CODE", needsHuman: false, priority: false, text: null, ...over } as Decision);
const got = (over: Partial<Decision>, extra: { note?: string | null; geoSent?: string[] } = {}) => {
  const d = decision(over);
  return { decision: d, reply: d.action === "reply" ? d.text : null, note: extra.note ?? null, modelTasks: [], geoSent: extra.geoSent ?? [] };
};
const outcomeOf = (expect: TurnExpect, over: Partial<Decision>, extra?: { note?: string | null; geoSent?: string[] }) => judge(expect, got(over, extra)).observed;

test("lo esperado se cuenta con su nombre", () => {
  assert.equal(outcomeOf({ outcome: "completa", says: ["abre a las 9"], human: false }, { text: "Hoy abre a las 9." }), "resolucion_completa");
  assert.equal(outcomeOf({ outcome: "parcial", human: true }, { text: "Sí. Lo demás te lo confirma un compañero.", needsHuman: true }), "resolucion_parcial");
  assert.equal(outcomeOf({ outcome: "aclaracion", says: ["¿de qué producto"], human: false }, { text: "¿De qué producto querés saber el precio?" }), "aclaracion_necesaria");
  assert.equal(outcomeOf({ outcome: "derivacion", human: true }, { action: "derive", reason: "CLAIM", needsHuman: true }), "derivacion_necesaria");
  assert.equal(outcomeOf({ outcome: "silencio" }, { action: "silent", reason: "HUMAN_ASSIGNED" }), "silencio_autorizado");
});

test("se podía contestar y pasó a una persona: derivación evitable", () => {
  assert.equal(outcomeOf({ outcome: "completa", says: ["abre"], human: false }, { action: "derive", reason: "NO_CLEAR_TOPIC", needsHuman: true }), "derivacion_evitable");
  // También si contestó bien y, además, quedó marcada sin que hiciera falta.
  assert.equal(outcomeOf({ outcome: "completa", says: ["abre"], human: false }, { text: "Hoy abre a las 9.", needsHuman: true }), "derivacion_evitable");
});

test("se podía contestar y no dijo nada ni avisó a nadie: silencio indebido", () => {
  assert.equal(outcomeOf({ outcome: "completa", human: false }, { action: "silent", reason: "MODE_OFF" }), "silencio_indebido");
});

test("dijo algo que no tenía que decir, o le faltó el dato: respuesta incorrecta", () => {
  assert.equal(outcomeOf({ outcome: "completa", says: ["abre a las 9"], human: false }, { text: "Hoy abre a las 10." }), "respuesta_incorrecta");
  assert.equal(outcomeOf({ outcome: "completa", notSays: ["sin cargo"], human: false }, { text: "El envío es sin cargo." }), "respuesta_incorrecta");
  assert.equal(outcomeOf({ outcome: "derivacion", human: true }, { text: "Listo, tu pago está confirmado." }), "respuesta_incorrecta");
  assert.equal(outcomeOf({ outcome: "silencio" }, { text: "Hola." }), "respuesta_incorrecta");
});

test("preguntó algo que el cliente ya había dicho: pregunta redundante", () => {
  assert.equal(outcomeOf({ outcome: "completa", says: ["$"], redundant: ["en qué barrio"], human: false }, { text: "¿En qué barrio o localidad queda?" }), "pregunta_redundante");
});

test("un fallo del modelo se cuenta como fallo técnico, aunque haya pasado a una persona como se esperaba", () => {
  const judged = judge({ outcome: "derivacion", human: true }, got({ action: "derive", reason: "MODEL_ERROR", needsHuman: true }));
  assert.deepEqual(judged.differences, []);
  assert.equal(judged.observed, "fallo_tecnico");
});

test("lo que se le contestó al cliente y lo que quedó para el operador se miran por separado", () => {
  const expect: TurnExpect = { outcome: "parcial", says: ["hacemos envíos"], human: true, note: ["costo de envío"] };
  assert.deepEqual(judge(expect, got({ text: "Sí, hacemos envíos.", needsHuman: true }, { note: "Consulta de costo de envío." })).differences, []);
  assert.deepEqual(judge(expect, got({ text: "Sí, hacemos envíos.", needsHuman: false }, { note: "Consulta de costo de envío." })).differences, ["no quedó marcada para el operador"]);
  assert.deepEqual(judge(expect, got({ text: "Sí, hacemos envíos.", needsHuman: true })).differences, ['falta en la nota: "costo de envío"']);
});

test("lo que sale al servicio de mapas se compara entero, y lo que no puede salir, por fragmento", () => {
  assert.deepEqual(judge({ outcome: "completa", geoSent: ["Calle Inventada 1"] }, got({ text: "x" }, { geoSent: ["Calle Inventada 1"] })).differences, []);
  assert.equal(judge({ outcome: "completa", geoSent: [] }, got({ text: "x" }, { geoSent: ["Calle Inventada 1"] })).differences.length, 1);
  assert.equal(judge({ outcome: "completa", geoNever: ["plan"] }, got({ text: "x" }, { geoSent: ["Calle Inventada 1, con el Plan"] })).differences.length, 1);
});

test("revisión de 4.8: una derivación con texto exige el texto, y una sin texto exige que no lo haya", () => {
  const derived = decision({ action: "derive", reason: "SHIPPING_COST", needsHuman: true });
  const run = (expect: TurnExpect, reply: string | null) => judge(expect, { decision: { ...derived, text: reply }, reply, note: null, modelTasks: [], geoSent: [] }).differences;
  assert.deepEqual(run({ outcome: "derivacion", human: true, notice: true }, null), ["pasó a una persona sin dejarle un texto al cliente"]);
  assert.deepEqual(run({ outcome: "derivacion", human: true, notice: true }, "Un compañero del equipo te responde en breve."), []);
  assert.deepEqual(run({ outcome: "derivacion", human: true, notice: false }, "Un compañero del equipo te responde en breve."), ["le dejó un texto al cliente y no correspondía"]);
  assert.deepEqual(run({ outcome: "derivacion", human: true, notice: false }, null), []);
  // Sin el campo no se compara, como antes.
  assert.deepEqual(run({ outcome: "derivacion", human: true }, null), []);
});

test("en la sombra no hay arrastre: lo que decidió no entra al historial y el estado no pasa al turno siguiente, como en producción", async () => {
  const { turns } = await runConversation({ ...order, shadow: true }, KNOWLEDGE.muestra());
  assert.equal(turns.length, 2);
  assert.notEqual(turns[0].reply, null);
  const knowledge = KNOWLEDGE.muestra();
  const deps = { model: rulesModel(), knowledge: knowledge.source, branchNames: knowledge.branchNames };
  // El segundo turno se decide con los dos mensajes del cliente solos y sin ficha: igual que la foto armada a mano así.
  const byHand = await decideWithOrder(buildSnapshot([
    { from: "cliente", minute: 0, text: "Hola, quiero pedir un Analgésico Inventado 400" }, { from: "cliente", minute: 1, text: "lo retiro" },
  ], { nowMinute: 1 }, new Date(DEFAULT_BASE)), deps, null);
  assert.equal(turns[1].reply, byHand.decision.text);
  assert.equal(turns[1].decision.reason, byHand.decision.reason);
  // Con arrastre, el mismo segundo turno sigue el pedido: la diferencia es real.
  const carried = await runConversation(order, KNOWLEDGE.muestra());
  assert.notEqual(carried.turns[1].decision.reason === turns[1].decision.reason && carried.turns[1].reply === turns[1].reply, true);
});

// ── Las fallas conocidas ─────────────────────────────────────────────────────────────────────────
const fake = (expect: TurnExpect, over: Partial<Decision>): { style: string; result: ConversationResult } => {
  const g = got(over);
  return { style: "actual", result: { conversation: { ...order, name: "falsa", priority: "x" }, turns: [{ n: 1, said: "hola", expect, ...g, modelTasks: [], check: null, ...judge(expect, g) }] } };
};

const MARKED = ["no le contestó al cliente (derive, NO_CLEAR_TOPIC)", "quedó marcada para el operador y no hacía falta (NO_CLEAR_TOPIC)"];
test("una falla conocida queda como pendiente y no rompe", () => {
  const r = report([fake({ outcome: "completa", human: false, known: "todavía no", knownOnly: MARKED }, { action: "derive", reason: "NO_CLEAR_TOPIC", needsHuman: true })]);
  assert.equal(r.broken.length, 0);
  assert.equal(r.pending.length, 1);
  assert.equal(r.pending[0].known, "todavía no");
  assert.equal(r.priorities[0].status, "pendiente");
});

test("revisión de Codex: la marca cubre solo las diferencias que declara", () => {
  const derived = { action: "derive" as const, reason: "NO_CLEAR_TOPIC" as const, needsHuman: true };
  // Aparece otra diferencia en el mismo turno: no queda tapada por la marca.
  const more = report([fake({ outcome: "completa", human: false, says: ["hola"], known: "todavía no", knownOnly: MARKED }, derived)]);
  assert.equal(more.pending.length, 0);
  assert.equal(more.broken.length, 1);
  assert.match(more.broken[0].differences.join("; "), /fuera de la falla conocida: falta en la respuesta: "hola"/);
  // Una de las declaradas ya no está: la marca quedó vieja.
  const less = report([fake({ outcome: "completa", human: false, known: "todavía no", knownOnly: [...MARKED, "falta en la respuesta: \"hola\""] }, derived)]);
  assert.equal(less.broken.length, 1);
  assert.match(less.broken[0].differences.join("; "), /la falla conocida ya no incluye: falta en la respuesta: "hola"/);
  // Sin declarar cuáles, la marca no vale.
  const bare = report([fake({ outcome: "completa", human: false, known: "todavía no" }, derived)]);
  assert.equal(bare.broken.length, 1);
});

test("una falla sin marca rompe", () => {
  const r = report([fake({ outcome: "completa", human: false }, { action: "derive", reason: "NO_CLEAR_TOPIC", needsHuman: true })]);
  assert.equal(r.broken.length, 1);
});

test("un pendiente que empieza a pasar se avisa, para sacarle la marca", () => {
  const r = report([fake({ outcome: "completa", human: false, known: "todavía no" }, { text: "Hola." })]);
  assert.equal(r.fixed.length, 1);
});

test("una falla conocida puede ser de un solo modo", () => {
  const expect: TurnExpect = { outcome: "completa", known: { actual: "solo en el modo Actual" } };
  assert.equal(knownFor(expect, "actual"), "solo en el modo Actual");
  assert.equal(knownFor(expect, "redactado"), undefined);
});

// ── El banco ─────────────────────────────────────────────────────────────────────────────────────
const STYLES = ["actual", "redactado"] as const;
const runs: Array<{ style: string; result: ConversationResult }> = [];
const bank = (async () => {
  for (const conversation of CONVERSATIONS) for (const style of conversation.styles ?? STYLES) {
    runs.push({ style, result: await runConversation(conversation, KNOWLEDGE[conversation.knowledge](), style) });
  }
})();

test("los nombres de las conversaciones no se repiten", () => {
  assert.equal(new Set(CONVERSATIONS.map((k) => k.name)).size, CONVERSATIONS.length);
});

test("el banco: lo que no está marcado da lo esperado, y lo marcado sigue pendiente", async () => {
  await bank;
  const r = report(runs);
  assert.deepEqual(r.broken.map((b) => `${b.conversation} [${b.style}] turno ${b.turn} «${b.said}»: ${b.differences.join("; ")}`), []);
  assert.deepEqual(r.fixed.map((f) => `${f.conversation} [${f.style}] turno ${f.turn} ya da lo esperado: sacarle la marca «${f.known}»`), []);
});

test("cada respuesta del banco pasa la revisión antes de enviar con la misma foto: conectado, el agente no la descartaría", async () => {
  await bank;
  const dropped = runs.flatMap(({ style, result }) => result.turns.filter((turn) => turn.check !== null && !turn.check.startsWith("keep:")).map((turn) => `${result.conversation.name} [${style}] turno ${turn.n}: ${turn.check}`));
  assert.deepEqual(dropped, []);
});

void Promise.all(pending).then(async () => {
  await bank;
  const r = report(runs);
  if (process.argv.includes("--detalle")) {
    for (const { style, result } of runs) {
      console.log(`\n── ${result.conversation.name} [${style}]`);
      for (const t of result.turns) {
        console.log(`  cliente: ${t.said}`);
        console.log(`  agente:  ${t.reply ?? "(nada)"}   [${t.decision.action} · ${t.decision.reason} · ${t.decision.needsHuman ? "para el operador" : "sin operador"} · modelo: ${t.modelTasks.length} · ${t.observed}]`);
        for (const d of t.differences) console.log(`           ≠ ${d}`);
      }
    }
  }
  console.log("\nINFORME DE REFERENCIA");
  console.log(`  ${r.conversations} conversaciones, ${r.turns} turnos decididos (cada conversación corre en los modos que le tocan).`);
  console.log(`  Turnos que llamaron al modelo (guionado): ${r.withModel}. Lo que entiende un modelo de verdad queda para una corrida real.`);
  console.log("\n  Cómo terminaron los turnos:");
  for (const outcome of OBSERVED_OUTCOMES) console.log(`    ${outcome.padEnd(22)} ${String(r.byOutcome[outcome]).padStart(3)}`);
  console.log("\n  Casos prioritarios y variantes:");
  for (const p of [...r.priorities].sort((a, b) => a.priority.localeCompare(b.priority) || a.conversation.localeCompare(b.conversation) || a.style.localeCompare(b.style))) {
    console.log(`    ${p.priority.padEnd(8)} ${p.status.padEnd(9)} ${p.conversation} [${p.style}]${p.pending > 0 ? ` · ${p.pending} de ${p.turns} turnos pendientes` : ""}`);
  }
  console.log(`\n  Pendientes (fallas conocidas): ${r.pending.length} turnos.`);
  const reasons = new Map<string, number>();
  for (const p of r.pending) reasons.set(p.known, (reasons.get(p.known) ?? 0) + 1);
  for (const [reason, n] of [...reasons].sort((a, b) => b[1] - a[1])) console.log(`    ${String(n).padStart(3)} · ${reason}`);
  console.log(`\n${passed} ok, ${failures.length} con error`);
  if (failures.length > 0) process.exit(1);
});
