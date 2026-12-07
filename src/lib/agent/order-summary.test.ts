/**
 * Resumen de pedido (7b), de punta a punta con el modelo guionado. PURO. Textos inventados.
 *
 *   npx tsx src/lib/agent/order-summary.test.ts
 */
import assert from "node:assert/strict";
import { DEFAULT_PRESCRIPTION_DOMAINS } from "./core/gate-patterns";
import type { ExtractInput, ExtractedItem } from "./core/model";
import { MAX_ITEMS, PENDING_TEXT, renderOrderNote, summarizeOrder, type Field, type OrderSummary } from "./core/order-summary";
import { readSafeText } from "./core/pii-filter";
import type { AgentConfig, ConversationSnapshot, MessageAuthor, SnapshotMessage } from "./core/types";
import { BRANCH_A, BRANCH_B, sampleContent } from "./knowledge/fixture";
import { knowledgeSource } from "./knowledge/source";
import { scriptedModel, type Script } from "./model/scripted";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void>) {
  pending.push(fn().then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

const T0 = new Date("2026-12-15T15:00:00.000Z").getTime();
const at = (minute: number) => new Date(T0 + minute * 60_000);
let seq = 0;
const msg = (author: MessageAuthor, minute: number, text: string | null, extra: Partial<SnapshotMessage> = {}): SnapshotMessage =>
  ({ id: `m${++seq}`, author, isInternalNote: false, at: at(minute), text, attachment: null, ...extra });
const c = (minute: number, text: string | null, extra: Partial<SnapshotMessage> = {}) => msg("customer", minute, text, extra);
const bot = (minute: number, text: string) => msg("bot", minute, text);

const SCOPE = { provider: "prueba", accountId: "cuenta-1", inboxId: "inbox-1", channel: "whatsapp" };
const CONFIG: AgentConfig = { mode: "reply", enabledTopics: ["horarios"], scopes: [SCOPE], prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS };
function snap(messages: SnapshotMessage[], o: Partial<ConversationSnapshot> = {}): ConversationSnapshot {
  return {
    ref: { ...SCOPE, conversationId: "conv-1" }, status: "open", assignee: { kind: "none" }, labels: [],
    messages, triggerMessageId: messages[messages.length - 1]?.id ?? "no-existe", now: at(60), segmentStartAt: at(-600),
    pending: { unconfirmedAgentSend: false, errorFlagged: false }, masterSwitch: true, config: CONFIG, branchId: BRANCH_A, ...o,
  };
}

const KNOWLEDGE = knowledgeSource(sampleContent(), 7);
const NAMES = { [BRANCH_A]: "Inventada A", [BRANCH_B]: "Inventada B" };
const CLOSING = "✅ ¡Listo! En breve te atiende una persona";
const ORDER_TEXT = "Hola, quiero dos ibuprofeno 600 comprimidos y una crema hidratante";

/** El recorrido del menú con un pedido, hasta el cierre. */
const flow = (...middle: SnapshotMessage[]) => [c(0, "Pedir medicamentos"), bot(1, "¿Qué necesitás?"), ...middle, bot(50, CLOSING)];
const item = (o: Partial<ExtractedItem>): ExtractedItem =>
  ({ message: 2, span: "", product: null, presentation: null, concentration: null, quantity: null, kind: "item", target: null, ...o });
const IBU = item({ span: "dos ibuprofeno 600 comprimidos", product: "ibuprofeno", presentation: "comprimidos", concentration: "600", quantity: "dos" });
const CREMA = item({ span: "una crema hidratante", product: "crema hidratante", quantity: "una" });

async function run(messages: SnapshotMessage[], script: Script, o: Partial<ConversationSnapshot> = {}) {
  const model = scriptedModel(script);
  const result = await summarizeOrder(snap(messages, o), { model, knowledge: KNOWLEDGE, branchNames: NAMES });
  return { result, model, summary: result.ok ? result.summary : null };
}
async function summaryOf(messages: SnapshotMessage[], items: unknown, o: Partial<ConversationSnapshot> = {}): Promise<OrderSummary> {
  const { result } = await run(messages, { extract: { value: { items } } }, o);
  assert.ok(result.ok, result.ok ? "" : result.reason);
  return result.summary;
}
const show = (f: Field<string>) => (f.status === "ok" ? f.value : `?${f.values.join("|")}`);
const row = (i: OrderSummary["items"][number]) => [show(i.product), show(i.presentation), show(i.concentration), show(i.quantity), i.note];
const note = (s: OrderSummary) => renderOrderNote(s, { knowledge: KNOWLEDGE, branchNames: NAMES });

// ── El camino común ────────────────────────────────────────────────────────────────

test("dos productos con cantidades distintas: cada campo en su ítem, y los datos del menú copiados por el código", async () => {
  const messages = flow(c(2, ORDER_TEXT), bot(3, "¿Cómo lo recibís?"), c(4, "Retiro en sucursal"));
  const s = await summaryOf(messages, [IBU, CREMA]);
  assert.deepEqual(s.items.map(row), [["ibuprofeno", "comprimidos", "600", "dos", null], ["crema hidratante", "?", "?", "una", null]]);
  assert.deepEqual([s.mode, s.extraction, s.needsHuman, s.unverifiedItems], [{ status: "ok", value: "pickup" }, "ok", false, 0]);
  assert.equal(s.closingMessageId, messages[messages.length - 1].id);
  assert.equal(s.items[0].messageId, messages[2].id);
  const text = note(s);
  assert.ok(text.includes("Modalidad: retiro en sucursal") && text.includes("Sucursal: TKL Inventada A"));
  assert.ok(text.includes(`1. ibuprofeno · presentación: comprimidos · concentración: 600 · cantidad: dos`));
  assert.ok(text.includes(`2. crema hidratante · presentación: ${PENDING_TEXT} · concentración: ${PENDING_TEXT} · cantidad: una`));
});

test("la prueba decisiva: el modelo devuelve las cantidades cruzadas y el núcleo las rechaza", async () => {
  const messages = flow(c(2, ORDER_TEXT));
  const crossed = await summaryOf(messages, [{ ...IBU, quantity: "una" }, { ...CREMA, quantity: "dos" }]);
  assert.deepEqual(crossed.items.map((i) => show(i.quantity)), ["?", "?"]);
  assert.deepEqual(crossed.items.map((i) => show(i.product)), ["ibuprofeno", "crema hidratante"]);
  // Si para cruzarlas estira el tramo hasta pisar el del otro ítem, no se usa ninguno de los dos.
  const wide = await summaryOf(messages, [{ ...IBU, span: "dos ibuprofeno 600 comprimidos y una", quantity: "una" }, CREMA]);
  assert.deepEqual([wide.items.length, wide.unverifiedItems, wide.needsHuman], [0, 2, true]);
  assert.ok(note(wide).includes("2 ítems que no se pudieron comprobar"));
});

test("un fragmento que no está tal cual queda en 'falta confirmar'; un tramo que no está, no se usa", async () => {
  const messages = flow(c(2, ORDER_TEXT));
  // Valor "normalizado" por el modelo: no es literal.
  const edited = await summaryOf(messages, [{ ...IBU, concentration: "600 mg", quantity: "2" }]);
  assert.deepEqual(row(edited.items[0]), ["ibuprofeno", "comprimidos", "?", "?", null]);
  // El producto no es literal: el ítem no se puede nombrar.
  const noProduct = await summaryOf(messages, [{ ...IBU, product: "Ibuprofeno" }]);
  assert.deepEqual([noProduct.items.length, noProduct.unverifiedItems], [0, 1]);
  for (const bad of [{ ...IBU, span: "dos ibuprofeno 400" }, { ...IBU, message: 1 }, { ...IBU, message: 9 }, { ...IBU, message: 2.5 }, { ...IBU, span: "" }]) {
    const s = await summaryOf(messages, [bad]);
    assert.deepEqual([s.items.length, s.unverifiedItems], [0, 1], JSON.stringify(bad));
  }
  // Un tramo que aparece dos veces en el mensaje: no se sabe cuál es.
  const twice = await summaryOf(flow(c(2, "una crema y una crema")), [item({ span: "una crema", product: "crema", quantity: "una" })]);
  assert.deepEqual([twice.items.length, twice.unverifiedItems], [0, 1]);
});

// ── Negación y corrección ───────────────────────────────────────────────────────────

test("una negación no borra el ítem: queda marcado para confirmar", async () => {
  const messages = flow(c(2, ORDER_TEXT), c(3, "no, mejor la crema no"));
  const s = await summaryOf(messages, [IBU, CREMA, item({ message: 3, span: "no, mejor la crema no", kind: "cancellation", target: 2 })]);
  assert.deepEqual(s.items.map((i) => i.note), [null, "POSSIBLY_CANCELLED"]);
  assert.ok(note(s).includes(`puede haberlo cancelado: ${PENDING_TEXT}`));
  // Sin un ítem al que atarla, o atada a uno que no existe: queda el aviso general.
  for (const target of [null, 7, 0, 3]) {
    const loose = await summaryOf(messages, [IBU, CREMA, item({ message: 3, span: "no, mejor la crema no", kind: "cancellation", target })]);
    assert.deepEqual([loose.items.map((i) => i.note), loose.cancellationSeen], [[null, null], true], String(target));
  }
});

test("una corrección vale solo si es del mismo producto; ante la duda se muestran los dos valores", async () => {
  const messages = flow(c(2, ORDER_TEXT), c(3, "perdón, que sean tres ibuprofeno"), c(4, "mejor cuatro"));
  // Mismo producto, en un mensaje posterior: vale.
  const same = await summaryOf(messages, [IBU, item({ message: 3, span: "tres ibuprofeno", product: "ibuprofeno", quantity: "tres", kind: "correction", target: 1 })]);
  assert.deepEqual(same.items.map(row), [["ibuprofeno", "comprimidos", "600", "tres", "CORRECTED"]]);
  // Sin producto no se puede atar por código: los dos valores y "falta confirmar".
  const untied = await summaryOf(messages, [IBU, item({ message: 4, span: "mejor cuatro", quantity: "cuatro", kind: "correction", target: 1 })]);
  assert.deepEqual(row(untied.items[0]), ["ibuprofeno", "comprimidos", "600", "?dos|cuatro", "POSSIBLE_CORRECTION"]);
  assert.ok(note(untied).includes(`cantidad: ${PENDING_TEXT} (dijo: dos / cuatro)`));
  // Un segundo producto no es una corrección del primero: quedan los dos.
  const other = await summaryOf(flow(c(2, ORDER_TEXT), c(3, "mejor tres paracetamol")), [IBU, item({ message: 3, span: "tres paracetamol", product: "paracetamol", quantity: "tres", kind: "correction", target: 1 })]);
  assert.deepEqual(other.items.map(row), [["ibuprofeno", "comprimidos", "600", "dos", "POSSIBLE_CORRECTION"], ["paracetamol", "?", "?", "tres", "POSSIBLE_CORRECTION"]]);
  // Una "corrección" que está antes que lo que corrige no vale.
  const before = await summaryOf(messages, [item({ message: 3, span: "tres ibuprofeno", product: "ibuprofeno", quantity: "tres" }), { ...IBU, kind: "correction", target: 1 }]);
  assert.deepEqual(before.items.map((i) => [show(i.quantity), i.note]), [["tres", "POSSIBLE_CORRECTION"], ["dos", "POSSIBLE_CORRECTION"]]);
});

// ── Lo que copia el código ───────────────────────────────────────────────────────────

test("si el cliente nombró dos sucursales, el resumen muestra las dos", async () => {
  const messages = flow(c(2, ORDER_TEXT), c(3, "Retiro en sucursal"), c(4, "en TKL Inventada B, o si no en inventada a"));
  const s = await summaryOf(messages, [IBU]);
  assert.deepEqual(s.branchIds, [BRANCH_A, BRANCH_B]);
  assert.ok(note(s).includes(`Sucursal: TKL Inventada A / TKL Inventada B (más de una: ${PENDING_TEXT})`));
  // Nombró una sola, distinta de la que trae la conversación: también son dos.
  const one = await summaryOf(flow(c(2, ORDER_TEXT), c(3, "Inventada B")), [IBU]);
  assert.deepEqual(one.branchIds, [BRANCH_A, BRANCH_B]);
  // Sin sucursal en ningún lado.
  const none = await summaryOf(flow(c(2, ORDER_TEXT)), [IBU], { branchId: null });
  assert.ok(note(none).includes(`Sucursal: ${PENDING_TEXT}`));
});

test("la modalidad sale de la opción del menú; si hay dos, o no coincide con la de la conversación, falta confirmar", async () => {
  const home = await summaryOf(flow(c(2, ORDER_TEXT), c(3, "A mi domicilio")), [IBU]);
  assert.deepEqual(home.mode, { status: "ok", value: "delivery" });
  const both = await summaryOf(flow(c(2, ORDER_TEXT), c(3, "A mi domicilio"), c(4, "Retiro en sucursal")), [IBU]);
  assert.deepEqual(both.mode, { status: "pending", values: ["delivery", "pickup"] });
  assert.ok(note(both).includes(`Modalidad: ${PENDING_TEXT} (dijo: envío a domicilio / retiro en sucursal)`));
  const clash = await summaryOf(flow(c(2, ORDER_TEXT), c(3, "A mi domicilio")), [IBU], { orderMode: "pickup" });
  assert.equal(clash.mode.status, "pending");
  const fromSnapshot = await summaryOf(flow(c(2, ORDER_TEXT)), [IBU], { orderMode: "delivery" });
  assert.deepEqual(fromSnapshot.mode, { status: "ok", value: "delivery" });
  assert.deepEqual((await summaryOf(flow(c(2, ORDER_TEXT)), [IBU])).mode, { status: "pending", values: [] });
});

test("la cobertura la resuelve el código con la respuesta a la pregunta del menú; el modelo no la ve", async () => {
  const messages = flow(c(2, ORDER_TEXT), bot(3, "¿Tenés cobertura médica o lo abonás particular?"), c(4, "Tengo Alfa Salud"));
  const { summary: s, model } = await run(messages, { extract: { value: { items: [IBU] } } });
  assert.deepEqual([s!.coverage, s!.insurerIds], [{ status: "ok", value: "obra_social" }, ["os-alfa"]]);
  assert.ok(note(s!).includes("Cobertura: obra social (Obra Social Alfa)"));
  const sent = (model.calls[0].input as ExtractInput).messages.map((m) => readSafeText(m.text)).join(" ");
  assert.ok(!/alfa/i.test(sent));
  const priv = await summaryOf(flow(c(2, ORDER_TEXT), bot(3, "¿Tenés cobertura médica o lo abonás particular?"), c(4, "Particular")), [IBU]);
  assert.deepEqual(priv.coverage, { status: "ok", value: "particular" });
  assert.ok(note(await summaryOf(flow(c(2, ORDER_TEXT)), [IBU])).includes(`Cobertura: ${PENDING_TEXT}`));
});

test("un adjunto sin identificar queda como 'adjunto recibido'", async () => {
  const s = await summaryOf(flow(c(2, ORDER_TEXT), c(3, null, { attachment: "image" }), c(4, "ahí va", { attachment: "file" })), [IBU]);
  assert.equal(s.attachments, 2);
  assert.ok(note(s).includes("Adjuntos: 2 adjuntos recibidos, sin identificar"));
  assert.ok(!note(await summaryOf(flow(c(2, ORDER_TEXT)), [IBU])).includes("Adjuntos"));
});

// ── Qué llega al modelo y qué no ──────────────────────────────────────────────────────

test("al modelo le llegan solo los mensajes del cliente de esta vuelta, ya filtrados", async () => {
  const messages = [
    // La vuelta anterior, cerca en el tiempo: más de diez minutos después de un cierre sería "insistiendo".
    c(-3, "Pedir medicamentos"), c(-2.5, "un jarabe viejo"), bot(-2, CLOSING), c(-1, "Volver al menú"),
    ...flow(c(2, ORDER_TEXT), bot(3, "¿Cuál es tu DNI?"), c(4, "30111222"), msg("operator", 5, "nota del equipo", { isInternalNote: true })),
  ];
  const { model, summary, result } = await run(messages, { extract: { value: { items: [{ ...IBU, message: 2 }] } } });
  assert.ok(result.ok, JSON.stringify(result));
  const input = model.calls[0].input as ExtractInput;
  assert.deepEqual(model.calls.map((call) => call.task), ["extract"]);
  assert.deepEqual(input.messages.map((m) => [m.n, m.author, readSafeText(m.text)]), [[1, "cliente", "Pedir medicamentos"], [2, "cliente", ORDER_TEXT], [3, "cliente", "[DATO PERSONAL]"]]);
  assert.ok(!JSON.stringify(summary).includes("30111222") && !JSON.stringify(summary).includes("jarabe"));
  assert.equal(summary!.replaced.DATO_PERSONAL, 1);
});

test("control final: si queda algo con forma de dato no se llama al modelo; el resumen sale con lo del menú y marca", async () => {
  const messages = flow(c(2, "quiero ibuprofeno, mi código es 12345"), c(3, "Retiro en sucursal"));
  const { summary: s, model } = await run(messages, {});
  assert.equal(model.calls.length, 0);
  assert.deepEqual([s!.extraction, s!.leakCodes, s!.needsHuman, s!.items.length, s!.mode], ["FINAL_CHECK", ["DIGITS"], true, 0, { status: "ok", value: "pickup" }]);
  assert.ok(!JSON.stringify(s).includes("12345"));
  assert.ok(note(s!).includes(`Pedido: ${PENDING_TEXT}. Leer la conversación.`));
});

test("un fragmento con una marca del filtro no entra al resumen", async () => {
  const messages = flow(c(2, "quiero ibuprofeno para Lunoria Pérez"));
  const s = await summaryOf(messages, [item({ span: "ibuprofeno para [NOMBRE]", product: "ibuprofeno", presentation: "[NOMBRE]" })], { contactNames: ["Lunoria Pérez"] });
  assert.deepEqual(row(s.items[0]), ["ibuprofeno", "?", "?", "?", null]);
  assert.ok(!JSON.stringify(s).includes("Lunoria") && !note(s).includes("["));
});

test("negativa, error, excepción o salida inválida del modelo: el resumen sale igual, sin ítems y marcado", async () => {
  const messages = flow(c(2, ORDER_TEXT), c(3, "A mi domicilio"));
  const cases: [Script["extract"], string][] = [
    [{ failure: "refusal" }, "MODEL_REFUSAL"], [{ failure: "error" }, "MODEL_ERROR"], [{ throws: "se cayó" }, "MODEL_ERROR"], [{ failure: "toString" as never }, "MODEL_ERROR"],
    [{ value: null }, "MODEL_INVALID_OUTPUT"], [{ value: { items: "no" } }, "MODEL_INVALID_OUTPUT"], [{ value: { items: [null] } }, "MODEL_INVALID_OUTPUT"],
    [{ value: { items: [{ ...IBU, kind: "otra" }] } }, "MODEL_INVALID_OUTPUT"], [{ value: { items: [{ ...IBU, quantity: 2 }] } }, "MODEL_INVALID_OUTPUT"],
    [{ value: { items: Array.from({ length: MAX_ITEMS + 1 }, () => IBU) } }, "MODEL_INVALID_OUTPUT"],
  ];
  for (const [extract, state] of cases) {
    const { summary: s } = await run(messages, { extract });
    assert.deepEqual([s!.extraction, s!.needsHuman, s!.items.length, s!.mode], [state, true, 0, { status: "ok", value: "delivery" }], state);
  }
});

test("lo que el modelo le haga a lo que recibió no cambia contra qué se comprueba", async () => {
  const messages = flow(c(2, ORDER_TEXT));
  const { summary: s } = await run(messages, { extract: (input) => {
    (input.messages as unknown as Array<{ text: unknown }>)[1].text = "cien morfina";
    return { items: [item({ span: "cien morfina", product: "morfina", quantity: "cien" })] };
  } });
  assert.deepEqual([s!.items.length, s!.unverifiedItems], [0, 1]);
});

// ── Cuándo corresponde ───────────────────────────────────────────────────────────────

test("solo hay resumen cuando el menú cerró un pedido; por 'Asesor', con un reclamo o con una persona atendiendo, no", async () => {
  const none = async (messages: SnapshotMessage[], o: Partial<ConversationSnapshot> = {}) => {
    const { result, model } = await run(messages, {}, o);
    assert.deepEqual([result, model.calls.length], [{ ok: false, reason: "NOT_DUE" }, 0]);
  };
  await none([c(0, "Asesor"), c(2, ORDER_TEXT), bot(50, CLOSING)]);
  await none([c(0, "Pedir medicamentos"), c(2, ORDER_TEXT)]); // el menú todavía no cerró
  await none(flow(c(2, "quiero hacer un reclamo, me cobraron de más")));
  await none(flow(c(2, ORDER_TEXT)), { assignee: { kind: "human" } as never });
  await none(flow(c(2, ORDER_TEXT)), { masterSwitch: false });
  await none(flow(c(2, ORDER_TEXT)), { segmentStartAt: null });
  await none([c(0, "¿A qué hora cierran hoy?")]);
});

test("'quiero X a domicilio' escrito suelto tiene resumen aunque la respuesta al cliente se derive; sin ningún producto, no", async () => {
  const text = "Quiero un ibuprofeno 600 a domicilio";
  const s = await summaryOf([c(0, text)], [item({ message: 1, span: "un ibuprofeno 600", product: "ibuprofeno", concentration: "600", quantity: "un" })]);
  assert.deepEqual([s.items.map(row), s.closingMessageId], [[["ibuprofeno", "?", "600", "un", null]], null]);
  const { result } = await run([c(0, "¿hacen envíos a domicilio?")], { extract: { value: { items: [] } } });
  assert.deepEqual(result, { ok: false, reason: "NO_ORDER" });
  // Por el menú, un pedido sin ítems comprobados igual tiene su resumen: el operador tiene que saber que hay un pedido.
  const empty = await summaryOf(flow(c(2, "lo de siempre")), []);
  assert.deepEqual([empty.items.length, empty.extraction], [0, "ok"]);
  assert.ok(note(empty).includes(`Pedido: ${PENDING_TEXT}. Leer la conversación.`));
});

test("la nota la escribe el código y dice que hay que revisarla", async () => {
  const s = await summaryOf(flow(c(2, ORDER_TEXT)), [IBU]);
  const text = note(s);
  assert.ok(text.startsWith("Resumen del pedido, armado por el agente. Revisar contra la conversación."));
  assert.equal(text, note(s));
});

Promise.all(pending).then(() => {
  console.log(`\norder-summary: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
