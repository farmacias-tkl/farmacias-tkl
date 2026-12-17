/**
 * Resumen de pedido (7b), de punta a punta con el modelo guionado. PURO. Textos inventados.
 *
 *   npx tsx src/lib/agent/order-summary.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_PRESCRIPTION_DOMAINS } from "./core/gate-patterns";
import type { ExtractInput, ExtractedItem } from "./core/model";
import { MAX_ITEMS, MAX_MESSAGES, PENDING_TEXT, renderOrderNote, summarizeOrder, type Field, type OrderSummary } from "./core/order-summary";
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
  ({ message: 2, span: "", product: null, presentation: null, concentration: null, quantity: null, kind: "item", ...o });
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

test("17/12 · la obra social que escribió en el menú figura en la nota: la de la lista, o tal cual; si no la indicó, lo dice", async () => {
  const content = sampleContent();
  content.obrasSociales.push({ id: "os-osin", nombre: "OSIN (ex IOSIN)", tipo: "obra_social", estado: "se_trabaja", nota: null });
  const knowledge = knowledgeSource(content, 7);
  const ask = bot(3, "¿Tu pedido es con cobertura médica o lo abonás de forma particular?");
  const askName = bot(5, "Por favor, indícame el nombre de la Obra Social:");
  const lineOf = async (...rest: SnapshotMessage[]) => {
    const result = await summarizeOrder(snap(flow(c(2, ORDER_TEXT), ask, c(4, "Obra Social"), ...rest)), { model: scriptedModel({ extract: { value: { items: [IBU] } } }), knowledge, branchNames: NAMES });
    assert.ok(result.ok);
    return renderOrderNote(result.summary, { knowledge, branchNames: NAMES }).split("\n").find((l) => l.startsWith("Cobertura:"));
  };
  const affiliate = [bot(7, "Por favor, indícame el número de afiliado:"), c(8, "61234567")];
  assert.equal(await lineOf(askName, c(6, "OSIN"), ...affiliate), "Cobertura: obra social (nombró: OSIN (ex IOSIN))");
  assert.equal(await lineOf(askName, c(6, "Zafiro Salud"), ...affiliate), "Cobertura: obra social (escribió: Zafiro Salud; no está en la lista)");
  assert.equal(await lineOf(askName, c(6, "Particular")), "Cobertura: particular");
  assert.equal(await lineOf(c(6, "te paso la receta", { attachment: "image" })), "Cobertura: obra social (no la indicó; ver receta)");
  assert.equal(await lineOf(), "Cobertura: obra social (no la indicó)");
  // Un comprobante no es una receta.
  assert.equal(await lineOf(c(6, "te paso el comprobante de pago", { attachment: "image" })), "Cobertura: obra social (no la indicó)");
});

test("un programa de laboratorio figura en la nota como programa de descuento, no como obra social", async () => {
  const content = sampleContent();
  content.obrasSociales.push({ id: "prog-gamma", nombre: "Programa Gamma", estado: "se_trabaja", nota: null });
  content.obrasSocialesAlias.push({ obraSocialId: "prog-gamma", alias: "Bono Gamma" });
  const knowledge = knowledgeSource(content, 7);
  const noteOf = async (...middle: SnapshotMessage[]) => {
    const result = await summarizeOrder(snap(flow(c(2, ORDER_TEXT), ...middle)), { model: scriptedModel({ extract: { value: { items: [IBU] } } }), knowledge, branchNames: NAMES });
    assert.ok(result.ok);
    return renderOrderNote(result.summary, { knowledge, branchNames: NAMES });
  };
  const ask = bot(3, "¿Tenés cobertura médica o lo abonás particular?");
  // Contestó la pregunta de la cobertura con el bono.
  const only = await noteOf(ask, c(4, "Solo tengo el Bono Gamma."));
  assert.ok(only.includes("Cobertura: Programa de descuento (nombró: Programa Gamma)\n"), only);
  assert.ok(!only.includes("obra social"), only);
  // Obra social y programa: cada uno con su nombre.
  const both = await noteOf(ask, c(4, "Tengo Alfa Salud y el Bono Gamma"));
  assert.ok(both.includes("Cobertura: obra social (nombró: Obra Social Alfa) — Programa de descuento (nombró: Programa Gamma)\n"), both);
  // Particular, y nombró el programa en el pedido: el operador lo tiene que ver igual.
  const priv = await noteOf(c(2.5, "Tengo el Bono Gamma para la crema"), ask, c(4, "Particular"));
  assert.ok(priv.includes("Cobertura: particular — Programa de descuento (nombró: Programa Gamma)\n"), priv);
  // Un bono que no está en la lista: se avisa, sin el nombre.
  const unlisted = await noteOf(c(2.5, "Tengo el bono Zeta para la crema"), ask, c(4, "Particular"));
  assert.ok(unlisted.includes("Cobertura: particular — nombró un bono o programa que no está en la lista\n"), unlisted);
  assert.ok(!/zeta/i.test(unlisted), unlisted);
  // Lo nombró al contestar la cobertura, pagando particular o junto con una obra social.
  assert.ok((await noteOf(ask, c(4, "Particular, pero tengo Programa Gamma"))).includes("Cobertura: particular — Programa de descuento (nombró: Programa Gamma)\n"));
  assert.ok((await noteOf(ask, c(4, "Tengo Alfa Salud y el bono Zeta"))).includes("Cobertura: obra social (nombró: Obra Social Alfa) — nombró un bono o programa que no está en la lista\n"));
  // Nombró el programa antes y después contestó que tiene obra social: la obra social no se pierde.
  const later = await noteOf(c(2.5, "Tengo Programa Gamma"), ask, c(4, "Tengo obra social"));
  assert.ok(later.includes("Cobertura: obra social (no la indicó) — Programa de descuento (nombró: Programa Gamma)\n"), later);
  // Nombró un bono fuera de la lista antes y después contestó que tiene obra social: la obra social tampoco se pierde.
  const laterUnlisted = await noteOf(c(2.5, "Tengo el bono Zeta"), ask, c(4, "Tengo obra social"));
  assert.ok(laterUnlisted.includes("Cobertura: obra social (no la indicó) — nombró un bono o programa que no está en la lista\n"), laterUnlisted);
  // Contestó la cobertura solo con un bono que no está en la lista: no se le inventa una obra social.
  const onlyUnlisted = await noteOf(ask, c(4, "Tengo el bono Zeta"));
  assert.ok(onlyUnlisted.includes("Cobertura: nombró un bono o programa que no está en la lista\n"), onlyUnlisted);
  // Un nombre cargado con forma de dato no se escribe en la nota.
  const bad = sampleContent();
  bad.obrasSociales.push({ id: "prog-aurora", nombre: "Programa Aurora (DNI 12345678)", estado: "se_trabaja", nota: null });
  bad.obrasSocialesAlias.push({ obraSocialId: "prog-aurora", alias: "Bono Aurora" });
  const badKnowledge = knowledgeSource(bad, 7);
  const badResult = await summarizeOrder(snap(flow(c(2, ORDER_TEXT), c(2.5, "Tengo el Bono Aurora"), ask, c(4, "Particular"))), { model: scriptedModel({ extract: { value: { items: [IBU] } } }), knowledge: badKnowledge, branchNames: NAMES });
  assert.ok(badResult.ok);
  const badNote = renderOrderNote(badResult.summary, { knowledge: badKnowledge, branchNames: NAMES });
  assert.ok(badNote.includes("Cobertura: particular — Programa de descuento (nombró: programa sin nombre cargado)\n") && !badNote.includes("12345678"), badNote);
  // Sin contestar la cobertura.
  const pending = await noteOf(c(2.5, "Tengo el Bono Gamma para la crema"));
  assert.ok(pending.includes(`Cobertura: ${PENDING_TEXT} — Programa de descuento (nombró: Programa Gamma)\n`), pending);
});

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
  const wide = await summaryOf(flow(c(2, "dos ibuprofeno 600 comprimidos mas una crema hidratante")), [
    { ...IBU, span: "dos ibuprofeno 600 comprimidos mas una", quantity: "una" }, CREMA]);
  assert.deepEqual([wide.items.length, wide.unverifiedItems, wide.needsHuman], [0, 2, true]);
  assert.ok(note(wide).includes("2 ítems que no se pudieron comprobar"));
  // Un tramo que cruza un separador de ítems tampoco se usa, aunque no pise a nadie: "dos cremas y tres" + "jabones".
  const split = await summaryOf(flow(c(2, "dos cremas y tres jabones")), [
    item({ span: "dos cremas y tres", product: "cremas", quantity: "tres" }), item({ span: "jabones", product: "jabones" })]);
  assert.deepEqual([split.items.map(row), split.unverifiedItems, split.needsHuman], [[["jabones", "?", "?", "?", null]], 1, true]);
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

test("una negación no borra el ítem: queda marcado para confirmar, y a cuál se refiere lo ata el código por el producto", async () => {
  const messages = flow(c(2, ORDER_TEXT), c(3, "no, mejor la crema no"));
  const cancel = (o: Partial<ExtractedItem>) => item({ message: 3, span: "no, mejor la crema no", kind: "cancellation", ...o });
  // "la crema" por "crema hidratante": alcanza para marcar.
  const s = await summaryOf(messages, [IBU, CREMA, cancel({ product: "crema" })]);
  assert.deepEqual([s.items.map((i) => i.note), s.cancellationSeen], [[null, "POSSIBLY_CANCELLED"], false]);
  assert.ok(note(s).includes(`puede haberlo cancelado: ${PENDING_TEXT}`));
  // Sin producto y con dos ítems no se sabe cuál: queda el aviso general y no se marca ninguno.
  const loose = await summaryOf(messages, [IBU, CREMA, cancel({})]);
  assert.deepEqual([loose.items.map((i) => i.note), loose.cancellationSeen], [[null, null], true]);
  assert.ok(note(loose).includes("dio algo de baja y no se pudo saber qué"));
  // Sin producto y con un solo ítem, es ese.
  const single = await summaryOf(messages, [CREMA, cancel({})]);
  assert.deepEqual(single.items.map((i) => i.note), ["POSSIBLY_CANCELLED"]);
  // Una cancelación que está antes que el ítem no lo marca.
  const before = await summaryOf(flow(c(2, "el jabón no"), c(3, "quiero un jabón")), [item({ message: 3, span: "un jabón", product: "jabón" }), item({ message: 2, span: "el jabón no", product: "jabón", kind: "cancellation" })]);
  assert.deepEqual([before.items.map((i) => i.note), before.cancellationSeen], [[null], true]);
});

test("una corrección vale solo si es del mismo producto; ante la duda se muestran los dos valores", async () => {
  const messages = flow(c(2, ORDER_TEXT), c(3, "perdón, que sean tres ibuprofeno"), c(4, "mejor cuatro"));
  const fix3 = item({ message: 2, span: "tres ibuprofeno", product: "ibuprofeno", quantity: "tres", kind: "correction" });
  // Mismo producto, en un mensaje posterior: vale.
  const same = await summaryOf(messages, [IBU, { ...fix3, message: 3 }]);
  assert.deepEqual(same.items.map(row), [["ibuprofeno", "comprimidos", "600", "tres", "CORRECTED"]]);
  // Sin producto y con un solo ítem: los dos valores y "falta confirmar".
  const untied = await summaryOf(messages, [IBU, item({ message: 4, span: "mejor cuatro", quantity: "cuatro", kind: "correction" })]);
  assert.deepEqual(row(untied.items[0]), ["ibuprofeno", "comprimidos", "600", "?dos|cuatro", "POSSIBLE_CORRECTION"]);
  assert.ok(note(untied).includes(`cantidad: ${PENDING_TEXT} (dijo: dos / cuatro)`));
  // Sin producto y con dos ítems: no se sabe de cuál. No se toca ninguno y queda el aviso.
  const two = await summaryOf(messages, [IBU, CREMA, item({ message: 4, span: "mejor cuatro", quantity: "cuatro", kind: "correction" })]);
  assert.deepEqual([two.items.map((i) => [show(i.quantity), i.note]), two.correctionSeen], [[["dos", null], ["una", null]], true]);
  assert.ok(note(two).includes("corrigió algo y no se pudo saber qué"));
  // Un segundo producto no es una corrección del primero: quedan los dos.
  const other = await summaryOf(flow(c(2, ORDER_TEXT), c(3, "mejor tres paracetamol")), [IBU, item({ message: 3, span: "tres paracetamol", product: "paracetamol", quantity: "tres", kind: "correction" })]);
  assert.deepEqual(other.items.map(row), [["ibuprofeno", "comprimidos", "600", "dos", null], ["paracetamol", "?", "?", "tres", "POSSIBLE_CORRECTION"]]);
  // Una "corrección" que está antes que lo que corrige no pisa nada.
  const before = await summaryOf(messages, [item({ message: 3, span: "tres ibuprofeno", product: "ibuprofeno", quantity: "tres" }), { ...IBU, kind: "correction" }]);
  assert.deepEqual(before.items.map((i) => [show(i.quantity), i.note]), [["tres", null], ["dos", "POSSIBLE_CORRECTION"]]);
});

test("con dos ítems del mismo producto, una corrección no elige cuál: quedan los tres para confirmar", async () => {
  const messages = flow(c(2, "un ibuprofeno 400 y tres ibuprofeno 600"), c(3, "mejor dos ibuprofeno"));
  const s = await summaryOf(messages, [
    item({ span: "un ibuprofeno 400", product: "ibuprofeno", concentration: "400", quantity: "un" }),
    item({ span: "tres ibuprofeno 600", product: "ibuprofeno", concentration: "600", quantity: "tres" }),
    item({ message: 3, span: "dos ibuprofeno", product: "ibuprofeno", quantity: "dos", kind: "correction" }),
  ]);
  assert.deepEqual(s.items.map((i) => [show(i.concentration), show(i.quantity), i.note]), [["400", "un", "POSSIBLE_CORRECTION"], ["600", "tres", "POSSIBLE_CORRECTION"], ["?", "dos", "POSSIBLE_CORRECTION"]]);
});

test("una corrección con un valor que no se pudo comprobar no deja el ítem como 'corregido'", async () => {
  const messages = flow(c(2, "un jarabe de 20 mg"), c(3, "corrijo el jarabe a 160 mg"));
  const s = await summaryOf(messages, [
    item({ span: "un jarabe de 20 mg", product: "jarabe", concentration: "20 mg", quantity: "un" }),
    item({ message: 3, span: "el jarabe a 160 mg", product: "jarabe", concentration: "60 mg", kind: "correction" }),
  ]);
  assert.deepEqual([s.items.map((i) => [show(i.concentration), i.note]), s.needsHuman, s.uncheckedCorrection], [[["20 mg", "POSSIBLE_CORRECTION"]], true, true]);
  assert.ok(note(s).includes("corrigió un valor que el agente no pudo comprobar"));
});

test("un aviso de cancelación no se borra con una aclaración posterior", async () => {
  const messages = flow(c(2, "un jarabe"), c(3, "cancelar el jarabe"), c(4, "el jarabe era de 5 ml"));
  const s = await summaryOf(messages, [
    item({ span: "un jarabe", product: "jarabe", quantity: "un" }),
    item({ message: 3, span: "cancelar el jarabe", product: "jarabe", kind: "cancellation" }),
    item({ message: 4, span: "el jarabe era de 5 ml", product: "jarabe", presentation: "5 ml", kind: "correction" }),
  ]);
  assert.deepEqual(s.items.map((i) => [show(i.presentation), i.note]), [["5 ml", "POSSIBLY_CANCELLED"]]);
});

test("una corrección que nombra el producto por una parte no elige entre dos presentaciones", async () => {
  const messages = flow(c(2, "un ibuprofeno 400 mas tres ibuprofeno de 600"), c(3, "mejor dos ibuprofeno"));
  const s = await summaryOf(messages, [
    item({ span: "un ibuprofeno 400", product: "ibuprofeno 400", quantity: "un" }),
    item({ span: "tres ibuprofeno de 600", product: "ibuprofeno", concentration: "600", quantity: "tres" }),
    item({ message: 3, span: "dos ibuprofeno", product: "ibuprofeno", quantity: "dos", kind: "correction" }),
  ]);
  assert.deepEqual(s.items.map((i) => [show(i.quantity), i.note]), [["un", "POSSIBLE_CORRECTION"], ["tres", "POSSIBLE_CORRECTION"], ["dos", "POSSIBLE_CORRECTION"]]);
});

test("de dos correcciones gana la última de la conversación, no la última de la lista del modelo", async () => {
  const messages = flow(c(2, "una crema"), c(3, "mejor dos crema"), c(4, "mejor tres crema"));
  const base = item({ span: "una crema", product: "crema", quantity: "una" });
  const to2 = item({ message: 3, span: "dos crema", product: "crema", quantity: "dos", kind: "correction" });
  const to3 = item({ message: 4, span: "tres crema", product: "crema", quantity: "tres", kind: "correction" });
  for (const items of [[base, to2, to3], [base, to3, to2], [to3, to2, base]]) {
    assert.deepEqual((await summaryOf(messages, items)).items.map(row), [["crema", "?", "?", "tres", "CORRECTED"]]);
  }
});

test("un fragmento que corta un número o una palabra no vale: '60 mg' dentro de '160 mg' queda en falta confirmar", async () => {
  const s = await summaryOf(flow(c(2, "quiero ibuprofeno 160 mg y amoxicilina 2,5 ml")), [
    item({ span: "ibuprofeno 160 mg", product: "ibuprofeno", concentration: "60 mg" }),
    item({ span: "amoxicilina 2,5 ml", product: "amoxicilina", concentration: "5 ml" }),
  ]);
  assert.deepEqual(s.items.map((i) => show(i.concentration)), ["?", "?"]);
  const whole = await summaryOf(flow(c(2, "quiero ibuprofeno 160 mg y amoxicilina 2,5 ml")), [
    item({ span: "ibuprofeno 160 mg", product: "ibuprofeno", concentration: "160 mg" }),
    item({ span: "amoxicilina 2,5 ml", product: "amoxicilina", concentration: "2,5 ml" }),
  ]);
  assert.deepEqual(whole.items.map((i) => show(i.concentration)), ["160 mg", "2,5 ml"]);
  // El producto tampoco puede ser un pedazo de palabra, ni el tramo empezar en el medio de una.
  const cut = await summaryOf(flow(c(2, "quiero ibuprofeno 160 mg")), [item({ span: "ibuprofeno 160 mg", product: "profeno" }), item({ span: "buprofeno 160", product: "buprofeno" })]);
  assert.deepEqual([cut.items.length, cut.unverifiedItems], [0, 2]);
  // Un número escrito con espacio es un solo número.
  const spaced = await summaryOf(flow(c(2, "quiero ibuprofeno 1 250 mg")), [item({ span: "ibuprofeno 1 250 mg", product: "ibuprofeno", concentration: "250 mg" })]);
  assert.equal(show(spaced.items[0].concentration), "?");
  // Dos productos seguidos, sin "y" ni coma ("400 1"): son dos números, no uno. Un grupo de miles tiene tres cifras.
  const run = await summaryOf(flow(c(2, "1 analgesico inventado 400 1 venda inventada")), [
    item({ span: "1 analgesico inventado 400", product: "analgesico inventado", concentration: "400", quantity: "1" }),
    item({ span: "1 venda inventada", product: "venda inventada", quantity: "1" }),
  ]);
  assert.deepEqual([run.items.map((i) => `${show(i.product)} ${show(i.concentration)} ${show(i.quantity)}`), run.unverifiedItems], [["analgesico inventado 400 1", "venda inventada ? 1"], 0]);
  // Con tres cifras después del espacio puede ser un número solo: ante la duda, no vale.
  const doubt = await summaryOf(flow(c(2, "quiero analgesico inventado 400 100 comprimidos")), [item({ span: "analgesico inventado 400", product: "analgesico inventado", concentration: "400" })]);
  assert.deepEqual([doubt.items.length, doubt.unverifiedItems], [0, 1]);
  // Un valor que aparece dos veces en el tramo: no se sabe cuál es.
  const twice = await summaryOf(flow(c(2, "quiero 2 cajas de 2 mg de clonazepam")), [item({ span: "2 cajas de 2 mg de clonazepam", product: "clonazepam", quantity: "2", concentration: "2 mg" })]);
  assert.deepEqual([show(twice.items[0].quantity), show(twice.items[0].concentration)], ["?", "2 mg"]);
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
  // Sin sucursal en la conversación, una que solo nombró el cliente queda para confirmar.
  const onlyNamed = await summaryOf(flow(c(2, ORDER_TEXT), c(3, "Inventada B")), [IBU], { branchId: null });
  assert.ok(note(onlyNamed).includes(`Sucursal: TKL Inventada B (la nombró el cliente: ${PENDING_TEXT})`));
  // Un mensaje con una dirección no nombra una sucursal: "inventada a" ahí es parte de su domicilio.
  const address = await summaryOf(flow(c(2, ORDER_TEXT), c(3, "mandalo a Av. Siempreviva 742, barrio inventada a")), [IBU], { branchId: null });
  assert.deepEqual(address.branchIds, []);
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
  assert.ok(note(s!).includes("Cobertura: obra social (nombró: Obra Social Alfa)"));
  const sent = (model.calls[0].input as ExtractInput).messages.map((m) => readSafeText(m.text)).join(" ");
  assert.ok(!/alfa/i.test(sent));
  const priv = await summaryOf(flow(c(2, ORDER_TEXT), bot(3, "¿Tenés cobertura médica o lo abonás particular?"), c(4, "Particular")), [IBU]);
  assert.deepEqual(priv.coverage, { status: "ok", value: "particular" });
  assert.ok(note(await summaryOf(flow(c(2, ORDER_TEXT)), [IBU])).includes(`Cobertura: ${PENDING_TEXT}`));
  // Una obra social que solo mencionó no es su cobertura.
  const mentioned = await summaryOf(flow(c(2, "antes usaba Alfa Salud, quiero una crema"), bot(3, "¿Tenés cobertura médica o lo abonás particular?"), c(4, "Particular")), []);
  assert.deepEqual([mentioned.coverage, mentioned.insurerIds], [{ status: "ok", value: "particular" }, []]);
  assert.ok(note(mentioned).includes("Cobertura: particular\n"));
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
  // Un tramo que toca la marca no se usa; un campo tampoco.
  const touching = await summaryOf(messages, [item({ span: "ibuprofeno para [NOMBRE]", product: "ibuprofeno", presentation: "[NOMBRE]" })], { contactNames: ["Lunoria Pérez"] });
  assert.deepEqual([touching.items.length, touching.unverifiedItems], [0, 1]);
  // Ni una palabra de adentro de la marca: no la escribió el cliente.
  const inside = await summaryOf(messages, [item({ span: "NOMBRE", product: "NOMBRE" })], { contactNames: ["Lunoria Pérez"] });
  assert.deepEqual([inside.items.length, inside.unverifiedItems], [0, 1]);
  const s = await summaryOf(messages, [item({ span: "quiero ibuprofeno", product: "ibuprofeno" })], { contactNames: ["Lunoria Pérez"] });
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

// ── Segunda vuelta: lo que encontró la revisión ────────────────────────────────────────

test("una pregunta de identificación anterior a esta vuelta sigue tapando su respuesta", async () => {
  // El menú pidió la credencial antes de la reapertura; el cliente la contesta en el tramo nuevo.
  const messages = [bot(-700, "Número de credencial"), c(0, "ZXB7"), c(1, "Quiero una crema a domicilio")];
  const { model, result } = await run(messages, { extract: { value: { items: [item({ message: 2, span: "una crema", product: "crema", quantity: "una" })] } } });
  // El turno sigue abierto hasta que el menú vuelva a hablar: se tapan los dos mensajes, y no hay ítem que comprobar.
  const sent = (model.calls[0].input as ExtractInput).messages.map((m) => readSafeText(m.text));
  assert.deepEqual(sent, ["[DATO PERSONAL]", "[DATO PERSONAL]"]);
  assert.deepEqual(result, { ok: false, reason: "NO_ORDER" });
});

test("sin conocimiento cargado no se llama al modelo: el filtro no reconocería las obras sociales", async () => {
  const model = scriptedModel({});
  const menu = await summarizeOrder(snap(flow(c(2, "Quiero una crema con Alfa Salud"), c(3, "Retiro en sucursal"))), { model, knowledge: null, branchNames: NAMES });
  assert.ok(menu.ok);
  assert.deepEqual([menu.summary.extraction, menu.summary.needsHuman, menu.summary.items.length, menu.summary.mode.status, model.calls.length], ["KNOWLEDGE_NOT_LOADED", true, 0, "ok", 0]);
  const loose = await summarizeOrder(snap([c(0, "Quiero una crema con Alfa Salud a domicilio")]), { model, knowledge: null, branchNames: NAMES });
  assert.deepEqual([loose, model.calls.length], [{ ok: false, reason: "KNOWLEDGE_NOT_LOADED" }, 0]);
});

test("una consulta de envío después de un pedido cerrado no arma una segunda nota de ese pedido", async () => {
  const messages = [c(0, "Pedir medicamentos"), c(1, "una crema"), bot(2, CLOSING), c(3, "¿Hacen envíos?")];
  const { result, model } = await run(messages, { extract: { value: { items: [] } } });
  assert.deepEqual(result, { ok: false, reason: "NO_ORDER" });
  assert.deepEqual((model.calls[0].input as ExtractInput).messages.map((m) => readSafeText(m.text)), ["¿Hacen envíos?"]);
});

test("un nombre de sucursal con forma de dato no se escribe en la nota", async () => {
  const s = await summaryOf(flow(c(2, ORDER_TEXT)), [IBU, CREMA]);
  const text = renderOrderNote(s, { knowledge: KNOWLEDGE, branchNames: { ...NAMES, [BRANCH_A]: "Mostrador DNI 30111222" } });
  assert.ok(!text.includes("30111222") && text.includes("Sucursal: sucursal sin nombre cargado"), text);
});

test("escrito suelto: un 'gracias' después de la respuesta no arma otra nota del mismo pedido", async () => {
  const messages = [c(0, "Quiero una crema a domicilio"), msg("agent", 1, "Te paso con un operador"), c(2, "Gracias")];
  const { result, model } = await run(messages, { extract: { value: { items: [] } } });
  assert.deepEqual(result, { ok: false, reason: "NO_ORDER" });
  assert.deepEqual((model.calls[0].input as ExtractInput).messages.map((m) => readSafeText(m.text)), ["Gracias"]);
});

test("en un pedido escrito suelto, si el control final frena o el modelo falla, el resultado lo dice", async () => {
  const { result, model } = await run([c(0, "Quiero crema a domicilio, código 12345")], {});
  assert.deepEqual([result, model.calls.length], [{ ok: false, reason: "FINAL_CHECK", leakCodes: ["DIGITS"] }, 0]);
  const refused = await run([c(0, "Quiero una crema a domicilio")], { extract: { failure: "refusal" } });
  assert.deepEqual(refused.result, { ok: false, reason: "EXTRACTION_FAILED", extraction: "MODEL_REFUSAL", modelUsage: [{ task: "extract", model: "guionado", inputTokens: 0, outputTokens: 0, ms: 0 }] });
});

test("una vuelta más larga que lo que se le manda al modelo queda marcada: puede faltar un producto", async () => {
  const many = Array.from({ length: MAX_MESSAGES }, (_, i) => c(3 + i / 10, `sigo escribiendo ${i}`));
  const messages = [c(0, "Pedir medicamentos"), c(2, "una crema"), ...many, bot(50, CLOSING)];
  const { summary: s, model } = await run(messages, { extract: { value: { items: [] } } });
  assert.equal((model.calls[0].input as ExtractInput).messages.length, MAX_MESSAGES);
  assert.deepEqual([s!.truncated, s!.needsHuman], [true, true]);
  assert.ok(note(s!).includes("no leyó todos los mensajes"));
  // Un solo mensaje demasiado largo para leerlo también lo marca.
  const long = await summaryOf(flow(c(2, `una crema ${"x".repeat(9000)}`), c(3, "y un jabón")), [item({ message: 3, span: "un jabón", product: "jabón", quantity: "un" })]);
  assert.deepEqual([long.truncated, long.needsHuman, long.items.length], [true, true, 1]);
  // Escrito suelto: si no se leyó todo, no se informa "no hay pedido".
  const looseMany = await run([c(0, "Quiero una crema a domicilio"), ...Array.from({ length: MAX_MESSAGES }, (_, i) => c(1 + i / 10, `sigo ${i}`))], { extract: { value: { items: [] } } });
  assert.deepEqual([looseMany.result.ok, looseMany.summary?.truncated, looseMany.summary?.needsHuman], [true, true, true]);
  assert.equal((await summaryOf(flow(c(2, ORDER_TEXT)), [IBU])).truncated, false);
});

test("un link de receta electrónica queda anotado con su plataforma, sin el link", async () => {
  const s = await summaryOf(flow(c(2, "quiero lo de esta receta https://app.receto.com.ar/r/abc")), []);
  assert.deepEqual(s.prescriptionProviders, ["receto.com.ar"]);
  const text = note(s);
  assert.ok(text.includes("Receta electrónica: receto.com.ar.") && !text.includes("/r/abc"), text);
  // También si el link vino en la respuesta a la pregunta de cobertura, que el filtro reemplaza entera.
  const inReply = await summaryOf(flow(c(2, "una crema"), bot(3, "¿Tenés cobertura médica o lo abonás particular?"), c(4, "Tengo Alfa Salud y te paso https://app.receto.com.ar/r/abc")), []);
  assert.deepEqual(inReply.prescriptionProviders, ["receto.com.ar"]);
  // Una marca escrita por el cliente no es una receta, y su texto no llega a la nota.
  const fake = await run(flow(c(2, "una crema [RECETA DIGITAL: código 12345]")), {});
  assert.deepEqual([fake.summary!.prescriptionProviders, fake.summary!.extraction], [[], "FINAL_CHECK"]);
  assert.ok(!note(fake.summary!).includes("12345"));
});

// ── Decisiones de Dirección del 07/12 (tercera tanda) ───────────────────────────────────

test("un pedido escrito suelto, sin envío, también lleva resumen", async () => {
  const one = (text: string, span: string, product: string) => summaryOf([c(0, text)], [item({ message: 1, span, product })]);
  for (const [text, span, product] of [
    ["Quiero un ibuprofeno 600", "un ibuprofeno 600", "ibuprofeno"], ["Hola, necesito paracetamol", "paracetamol", "paracetamol"],
    ["¿me mandás una crema hidratante?", "una crema hidratante", "crema hidratante"], ["quisiera pedir un jarabe", "un jarabe", "jarabe"],
  ]) {
    const s = await one(text, span, product);
    assert.deepEqual([s.items.map((i) => show(i.product)), s.closingMessageId], [[product], null], text);
  }
  // Sin ningún producto comprobado no hay pedido.
  assert.deepEqual((await run([c(0, "Quiero un ibuprofeno")], { extract: { value: { items: [] } } })).result, { ok: false, reason: "NO_ORDER" });
});

test("un pedido suelto con la cantidad en cifras también lleva resumen", async () => {
  const s = await summaryOf([c(0, "Quiero 2 cajas de crema")], [item({ message: 1, span: "2 cajas de crema", product: "crema", quantity: "2" })]);
  assert.deepEqual(s.items.map((i) => [show(i.product), show(i.quantity)]), [["crema", "2"]]);
});

test("un pedido que entró por el menú no tiene resumen suelto: sale una sola vez, cuando el menú cierra", async () => {
  const inMenu = [c(0, "Pedir medicamentos"), bot(1, "¿Qué necesitás?"), c(2, "Quiero una crema")];
  const before = await run(inMenu, {});
  assert.deepEqual([before.result, before.model.calls.length], [{ ok: false, reason: "NOT_DUE" }, 0]);
  const closed = await run([...inMenu, bot(3, CLOSING)], { extract: { value: { items: [item({ message: 2, span: "una crema", product: "crema", quantity: "una" })] } } });
  assert.equal(closed.summary?.closingMessageId !== null, true);
  // Después de ese cierre, otro pedido escrito suelto sí tiene el suyo.
  const later = await run([...inMenu, bot(3, CLOSING), msg("agent", 4, "Ya te atienden"), c(5, "Quiero también un jabón")], { extract: { value: { items: [item({ message: 1, span: "un jabón", product: "jabón", quantity: "un" })] } } });
  assert.deepEqual(later.summary?.items.map((i) => show(i.product)), ["jabón"]);
});

test("el pedido suelto se busca solo en este tramo", async () => {
  // Una opción del menú de antes de la reapertura no frena un pedido nuevo.
  const old = await run([c(-700, "Pedir medicamentos"), c(0, "Quiero una crema")], { extract: { value: { items: [item({ message: 1, span: "una crema", product: "crema", quantity: "una" })] } } });
  assert.deepEqual(old.summary?.items.map((i) => show(i.product)), ["crema"]);
  // Y un pedido de antes de la reapertura no arma un resumen con un "gracias" de ahora.
  const stale = await run([c(-700, "Quiero una crema"), c(0, "Gracias")], {});
  assert.deepEqual([stale.result, stale.model.calls.length], [{ ok: false, reason: "NOT_DUE" }, 0]);
});

test("pedir otra cosa que un producto no arma un resumen, ni llama al modelo", async () => {
  for (const text of ["Quiero saber si puedo comprar crema", "No quiero crema", "no necesito ibuprofeno", "¿Se puede pedir una crema por acá?", "¿Cómo hago para comprar una crema?","¿A qué hora cierran hoy?", "Quiero saber el horario", "necesito hablar con alguien", "quiero consultar por una obra social", "Hola, buenas tardes", "necesito ayuda"]) {
    const { result, model } = await run([c(0, text)], {});
    assert.deepEqual([result, model.calls.length], [{ ok: false, reason: "NOT_DUE" }, 0], text);
  }
});

test("un pedido suelto pasa por las mismas compuertas: con reclamo, urgencia o una persona atendiendo no hay resumen", async () => {
  const none = async (messages: SnapshotMessage[], o: Partial<ConversationSnapshot> = {}) => {
    const { result, model } = await run(messages, {}, o);
    assert.deepEqual([result, model.calls.length], [{ ok: false, reason: "NOT_DUE" }, 0]);
  };
  await none([c(0, "Quiero un ibuprofeno, y quiero hacer un reclamo: me cobraron de más")]);
  await none([c(0, "Quiero un ibuprofeno, es urgente")]);
  await none([c(0, "Quiero un ibuprofeno")], { assignee: { kind: "human", id: "op-1" } });
  await none([c(0, "Quiero un ibuprofeno"), msg("operator", 1, "Hola, ya te atiendo")]);
  await none([c(0, "Quiero un ibuprofeno")], { masterSwitch: false });
  // Ya contestado: un "gracias" posterior no arma otra nota.
  await none([c(0, "Quiero un ibuprofeno"), msg("agent", 1, "Te paso con un operador"), c(2, "Gracias")]);
});

test("un segundo pedido por el menú tiene su propio resumen aunque pasen más de diez minutos del cierre anterior", async () => {
  const first = [c(-40, "Pedir medicamentos"), c(-39, "un jarabe"), bot(-38, CLOSING)];
  const second = [c(0, "Volver al menú"), c(1, "Pedir medicamentos"), bot(2, "¿Qué necesitás?"), c(20, "una crema"), bot(21, CLOSING)];
  const { model, summary: s } = await run([...first, ...second], { extract: { value: { items: [item({ message: 2, span: "una crema", product: "crema", quantity: "una" })] } } });
  assert.deepEqual(s!.items.map(row), [["crema", "?", "?", "una", null]]);
  assert.equal(s!.closingMessageId, second[second.length - 1].id);
  assert.ok(!(model.calls[0].input as ExtractInput).messages.some((m) => readSafeText(m.text).includes("jarabe")));
  // Un reclamo o una urgencia en ese segundo pedido sí lo frenan.
  for (const text of ["una crema, y es urgente", "una crema. Quiero hacer un reclamo"]) {
    const stopped = await run([...first, c(0, "Volver al menú"), c(1, "Pedir medicamentos"), c(20, text), bot(21, CLOSING)], {});
    assert.deepEqual([stopped.result, stopped.model.calls.length], [{ ok: false, reason: "NOT_DUE" }, 0], text);
  }
});

test("el resumen y sus fragmentos no llegan a ningún registro: ni a la consola, ni a SyncLog, ni a AuditLog", async () => {
  // Las otras pruebas corren a la vez y escriben su resultado: se espera a que terminen.
  await Promise.all(pending.slice());
  // 1. Al armarlo y al escribir la nota no se llama a la consola, salga bien o mal.
  const methods = ["log", "info", "warn", "error", "debug", "trace", "dir", "table"] as const;
  const original = methods.map((m) => console[m]);
  const written: string[] = [];
  methods.forEach((m) => { (console as unknown as Record<string, unknown>)[m] = (...args: unknown[]) => { written.push(`${m}: ${args.map(String).join(" ")}`); }; });
  const out = process.stdout.write.bind(process.stdout), err = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown) => { written.push(`stdout: ${String(chunk)}`); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => { written.push(`stderr: ${String(chunk)}`); return true; }) as typeof process.stderr.write;
  try {
    const messages = flow(c(2, ORDER_TEXT), c(3, "Retiro en sucursal"));
    for (const script of [{ extract: { value: { items: [IBU, CREMA] } } }, { extract: { throws: `falló con ${ORDER_TEXT}` } }, { extract: { value: { items: "no" } } }] as Script[]) {
      const result = await summarizeOrder(snap(messages), { model: scriptedModel(script), knowledge: KNOWLEDGE, branchNames: NAMES });
      if (result.ok) renderOrderNote(result.summary, { knowledge: KNOWLEDGE, branchNames: NAMES });
    }
    await summarizeOrder(snap([c(0, "Quiero un ibuprofeno, código 12345")]), { model: scriptedModel({}), knowledge: KNOWLEDGE, branchNames: NAMES });
  } finally {
    methods.forEach((m, i) => { (console as unknown as Record<string, unknown>)[m] = original[i]; });
    process.stdout.write = out; process.stderr.write = err;
  }
  assert.deepEqual(written, []);

  // 2. Ningún archivo del proyecto que toque el resumen escribe en un registro. Si mañana alguien
  // lo conecta a la consola, a SyncLog o a AuditLog, esta prueba falla y hay que decidirlo a propósito.
  const root = path.resolve(__dirname, "..", "..");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/[.]tsx?$/.test(entry.name) && !/[.](test|smoke)[.]tsx?$/.test(entry.name)) files.push(full);
    }
  };
  walk(root);
  const touches = /order-summary|summarizeOrder|renderOrderNote|(?<![A-Za-z])OrderSummary/;
  const logs = /console[.]|syncLog|auditLog|SyncLog|AuditLog|logger[.]|process[.]std(out|err)/;
  const touching = files.filter((f) => touches.test(fs.readFileSync(f, "utf8")));
  // La lista de quiénes tocan el resumen es cerrada. Un archivo nuevo que lo use hace fallar esta
  // prueba aunque no escriba nada él mismo: puede pasarle el resumen a otro que sí. Antes de
  // agregarlo acá hay que revisar a mano adónde lo manda.
  assert.deepEqual(touching.map((f) => path.relative(root, f).split(path.sep).join("/")).sort(), [
    // La entrada del agente con la ficha de pedido (rama 3): devuelve a quien la llama el resumen
    // del pedido que cerró el menú. No escribe nada.
    "lib/agent/core/order-agent.ts",
    // La lectura de lo nuevo para la ficha: usa el resumen para leer, una vez, el pedido que cerró
    // el menú, y la comprobación de los ítems. Lo pasa a la ficha y a quien llama; no escribe nada.
    "lib/agent/core/order-intake.ts",
    "lib/agent/core/order-summary.ts",
    // El motor del simulador: devuelve el resumen a quien lo llama y no escribe nada. El script
    // de la terminal (scripts/agente-simulador.ts) sí lo muestra, en la pantalla de quien lo corre.
    "lib/agent/sim/runner.ts",
    // El chat de prueba (página Probar): le devuelve la nota a quien escribió la prueba, que es
    // quien escribió ese texto. No la guarda ni la escribe en ningún registro.
    "lib/agent/try/service.ts",
  ]);
  const offenders = touching.filter((f) => logs.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(root, f));
  assert.deepEqual(offenders, []);
});

Promise.all(pending).then(() => {
  console.log(`\norder-summary: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
});
