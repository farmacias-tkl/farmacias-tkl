/**
 * La ficha de pedido: campos, estados, eventos de cambio y compromisos del operador.
 * PURO. Productos y datos inventados.
 *
 *   npx tsx src/lib/agent/core/order-form.test.ts
 */
import assert from "node:assert/strict";
import {
  COMMITMENT_MINUTES, addCommitment, addItem, cancelForm, commitmentKind, emptyForm, eventsNotice, markReady, markTaken, matchOption, missingStep, notePrescription, parseOrderForm,
  removeItem, renderFormNote, setDetail, setField, setItemField, settleCommitments, tickCommitments, type OrderForm,
} from "./order-form";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const T0 = Date.parse("2026-12-15T15:00:00.000Z");
const fresh = (): OrderForm => emptyForm("conv-1", T0);
const by = (messageId: string, minute = 0) => ({ at: T0 + minute * 60_000, messageId, by: "cliente" as const });
const CLAR = { key: "aclaracionesProductos/x", product: "Analgésico Inventado 400", questions: [{ ask: "presentación", options: ["x10", "x20"] }] };
const TWO = { key: "aclaracionesProductos/y", product: "venda inventada", questions: [{ ask: "tipo", options: ["elástica", "de gasa"] }, { ask: "ancho", options: ["5 cm", "7,5 cm", "10 cm"] }] };

test("una ficha nueva está en armado, sin nada preguntado y con los comprobantes de SIAF previstos y vacíos", () => {
  const f = fresh();
  assert.deepEqual([f.status, f.items.length, f.forToday.state, f.payment.state, f.receipts, f.events.length], ["en_armado", 0, "no_se_pregunto", "no_se_pregunto", [], 0]);
  assert.deepEqual(f.billing, { dni: false, affiliate: false, address: false });
});

test("completar un dato que faltaba durante el armado deja un evento que no es importante", () => {
  const f = fresh();
  const events = setField(f, "mode", "delivery", "cliente", by("m1"));
  assert.deepEqual(events.map((e) => [e.field, e.before, e.after, e.important, e.messageId]), [["modalidad", null, "envío a domicilio", false, "m1"]]);
  assert.deepEqual([f.mode.value, f.mode.state, f.mode.source, f.mode.messageId], ["delivery", "confirmado", "cliente", "m1"]);
  // El mismo valor otra vez no es un cambio.
  assert.deepEqual(setField(f, "mode", "delivery", "cliente", by("m2")), []);
});

test("un cambio después de que la ficha quedó lista es importante y la deja modificada", () => {
  const f = fresh();
  setField(f, "mode", "delivery", "cliente", by("m1"));
  f.status = "lista";
  const events = setField(f, "mode", "pickup", "cliente", by("m5", 9));
  assert.deepEqual(events.map((e) => [e.field, e.before, e.after, e.important]), [["modalidad", "envío a domicilio", "retiro en sucursal", true]]);
  assert.equal(f.status, "modificada");
  // Al pasar a retiro, la dirección deja de hacer falta y la sucursal vuelve a faltar.
  assert.deepEqual([f.billing.address, f.branch.value], [false, null]);
});

test("cambiar la modalidad después de lista deja sin valor lo que dependía de ella, y eso se vuelve a preguntar; lo que vino del menú, no", () => {
  const ctx = { closed: false, paymentMethods: 1, branches: 2 };
  const f = fresh();
  addItem(f, { product: "jarabe inventado", presentation: null, concentration: null, quantity: null }, null, by("m1"));
  setField(f, "mode", "pickup", "cliente", by("m2"));
  setField(f, "branch", "suc-b", "cliente", { ...by("m3"), show: "TKL Inventada B" });
  setField(f, "coverage", "particular", "cliente", by("m4"));
  markReady(f, by("m5"));
  assert.equal(missingStep(f, ctx).kind, "complete");
  setField(f, "mode", "delivery", "cliente", by("m6", 9));
  assert.equal(missingStep(f, ctx).kind, "address");
  setField(f, "mode", "pickup", "cliente", by("m7", 10));
  assert.equal(missingStep(f, ctx).kind, "pickup_branch");
  // Un pedido que cerró el menú con envío: la dirección la pide el equipo, como hasta ahora.
  const menu = fresh();
  setField(menu, "mode", "delivery", "menu", by("m1"));
  markReady(menu, by("m2"));
  assert.equal(missingStep(menu, ctx).kind, "complete");
});

test("el cambio de sucursal se muestra con los nombres, no con el identificador", () => {
  const f = fresh();
  setField(f, "mode", "pickup", "cliente", by("m1"));
  setField(f, "branch", "suc-b", "cliente", { ...by("m2"), show: "TKL Inventada B" });
  f.status = "lista";
  const events = setField(f, "branch", "suc-a", "cliente", { ...by("m3", 5), show: "TKL Inventada A", showBefore: "TKL Inventada B" });
  assert.deepEqual(events.map((e) => [e.before, e.after, e.important]), [["TKL Inventada B", "TKL Inventada A", true]]);
});

test("ítems: un producto que está en la hoja queda 'a confirmar' hasta la respuesta; uno que no está, 'falta confirmar' sin pregunta", () => {
  const f = fresh();
  const a = addItem(f, { product: "analgesico inventado 400", quantity: "1", presentation: null, concentration: null }, CLAR, by("m1"));
  const b = addItem(f, { product: "jarabe inventado", quantity: null, presentation: null, concentration: null }, null, by("m1"));
  assert.deepEqual([a.details.map((d) => [d.ask, d.answer.state]), a.presentation.state], [[["presentación", "a_confirmar"]], "a_confirmar"]);
  assert.deepEqual([b.details, b.presentation.state, b.quantity.state], [[], "falta_confirmar", "falta_confirmar"]);
  assert.deepEqual(f.events.map((e) => [e.field, e.after, e.important]), [["ítem agregado", "analgesico inventado 400", false], ["ítem agregado", "jarabe inventado", false]]);
});

test("ítems: lo que el cliente ya dijo no se vuelve a preguntar (la opción escrita en el pedido contesta la aclaración)", () => {
  const f = fresh();
  const item = addItem(f, { product: "analgesico inventado 400", quantity: "2", presentation: "x20", concentration: null }, CLAR, by("m1"));
  assert.deepEqual(item.details.map((d) => [d.answer.value, d.answer.state]), [["x20", "confirmado"]]);
  assert.equal(missingStep(f, { closed: false, paymentMethods: 0, branches: 2 }).kind, "mode");
});

test("la respuesta a una aclaración: una opción la confirma; otra cosa queda tal cual, a confirmar por el operador", () => {
  assert.deepEqual([matchOption("por 10", ["x10", "x20"]), matchOption("la de 20 porfa", ["x10", "x20"]), matchOption("x 10", ["x10", "x20"])], ["x10", "x20", "x10"]);
  assert.deepEqual([matchOption("7,5", ["5 cm", "7,5 cm", "10 cm"]), matchOption("la de 5", ["5 cm", "7,5 cm", "10 cm"]), matchOption("elastica", ["elástica", "de gasa"])], ["7,5 cm", "5 cm", "elástica"]);
  // Ninguna, o más de una: no se elige.
  assert.deepEqual([matchOption("la más barata", ["x10", "x20"]), matchOption("10 o 20", ["x10", "x20"]), matchOption("hipoalergénica", ["hipoalergénica Alfa", "hipoalergénica Beta", "clásica"])], [null, null, null]);
  const f = fresh();
  const item = addItem(f, { product: "venda inventada", quantity: null, presentation: null, concentration: null }, TWO, by("m1"));
  setDetail(f, item.id, 0, "elástica", "confirmado", by("m3"));
  setDetail(f, item.id, 1, "la más ancha que tengan", "a_confirmar_operador", by("m5"));
  assert.deepEqual(item.details.map((d) => [d.answer.value, d.answer.state]), [["elástica", "confirmado"], ["la más ancha que tengan", "a_confirmar_operador"]]);
});

test("qué falta, en orden y una cosa por vez: productos, modalidad, sucursal o dirección, cobertura, aclaraciones", () => {
  const ctx = { closed: false, paymentMethods: 0, branches: 2 };
  const f = fresh();
  assert.equal(missingStep(f, ctx).kind, "items");
  const item = addItem(f, { product: "analgesico inventado 400", quantity: "1", presentation: null, concentration: null }, CLAR, by("m1"));
  assert.equal(missingStep(f, ctx).kind, "mode");
  setField(f, "mode", "pickup", "cliente", by("m2"));
  assert.equal(missingStep(f, ctx).kind, "pickup_branch");
  setField(f, "branch", "suc-inventada-a", "cliente", by("m3"));
  assert.equal(missingStep(f, ctx).kind, "coverage");
  setField(f, "coverage", "particular", "cliente", by("m4"));
  assert.deepEqual(missingStep(f, ctx), { kind: "clarification", itemId: item.id, detail: 0 });
  setDetail(f, item.id, 0, "x10", "confirmado", by("m5"));
  // Retiro, en horario: ni "para hoy" ni el medio de pago hacen falta.
  assert.equal(missingStep(f, ctx).kind, "complete");
});

test("'para hoy' y el medio de pago se preguntan solo cuando corresponde, y nunca dos veces", () => {
  const f = fresh();
  addItem(f, { product: "jarabe inventado", quantity: "1", presentation: null, concentration: null }, null, by("m1"));
  setField(f, "mode", "delivery", "cliente", by("m2"));
  f.billing.address = true;
  setField(f, "coverage", "particular", "cliente", by("m3"));
  const ctx = { closed: false, paymentMethods: 2, branches: 2 };
  assert.equal(missingStep(f, ctx).kind, "today");
  f.askedKinds.push("today");
  // Se preguntó y no contestó: no se repite. Sigue con lo que falta.
  assert.equal(missingStep(f, ctx).kind, "payment");
  // Con un solo medio cargado no hay nada que elegir.
  assert.equal(missingStep(f, { ...ctx, paymentMethods: 1 }).kind, "complete");
  // Un dato obligatorio ya preguntado y que sigue faltando no se pregunta de nuevo: pasa a una persona.
  const g = fresh();
  addItem(g, { product: "jarabe inventado", quantity: "1", presentation: null, concentration: null }, null, by("m1"));
  // Una pregunta obligatoria se puede repetir una vez (si en el medio contestó otra cosa); dos, no.
  g.askedKinds.push("mode");
  assert.equal(missingStep(g, ctx).kind, "mode");
  g.askedKinds.push("mode");
  assert.equal(missingStep(g, ctx).kind, "stuck");
});

test("una receta alcanza para empezar: no se pregunta qué necesita", () => {
  const f = fresh();
  const events = notePrescription(f, { providers: ["recetas.inventada.example"], attachments: 0 }, by("m1"));
  assert.deepEqual(events.map((e) => [e.field, e.after, e.important]), [["receta", "recibida", false]]);
  // Otra del mismo proveedor no es una novedad.
  assert.deepEqual(notePrescription(f, { providers: ["recetas.inventada.example"], attachments: 0 }, by("m2")), []);
  assert.equal(missingStep(f, { closed: false, paymentMethods: 0, branches: 2 }).kind, "mode");
});

test("fuera de horario, 'para hoy' se pregunta enseguida después de la modalidad: de eso depende qué sucursal conviene", () => {
  const f = fresh();
  addItem(f, { product: "jarabe inventado", quantity: "1", presentation: null, concentration: null }, null, by("m1"));
  setField(f, "mode", "pickup", "cliente", by("m2"));
  assert.equal(missingStep(f, { closed: true, paymentMethods: 0, branches: 2 }).kind, "today");
  assert.equal(missingStep(f, { closed: false, paymentMethods: 0, branches: 2 }).kind, "pickup_branch");
});

test("estados: lista cuando pasa al equipo, tomada cuando escribe un operador; ninguno de los dos pasos es un cambio importante", () => {
  const f = fresh();
  addItem(f, { product: "jarabe inventado", quantity: "1", presentation: null, concentration: null }, null, by("m1"));
  markReady(f, { at: T0 + 60_000, messageId: "a1", by: "agente" });
  assert.deepEqual([f.status, f.readyAt, f.taken], ["lista", T0 + 60_000, false]);
  markTaken(f, { at: T0 + 120_000, messageId: "o1", by: "operador" });
  assert.deepEqual([f.status, f.taken, f.readyAt], ["tomada", true, T0 + 60_000]);
  assert.equal(f.events.some((e) => e.important), false);
  // Tomada en pleno armado: ya no es del agente, y no hay pregunta pendiente.
  const g = fresh();
  g.started = true;
  g.asked = { kind: "mode", itemId: null, detail: null, messageId: "a1" };
  markTaken(g, { at: T0, messageId: "o1", by: "operador" });
  assert.deepEqual([g.status, g.asked], ["tomada", null]);
});

test("una ficha que vuelve de afuera se acepta solo con la forma exacta de una ficha", () => {
  const f = fresh();
  addItem(f, { product: "analgesico inventado 400", quantity: "1", presentation: null, concentration: null }, CLAR, by("m1"));
  setField(f, "mode", "delivery", "cliente", by("m2"));
  assert.deepEqual(parseOrderForm(JSON.parse(JSON.stringify(f))), f);
  assert.equal(parseOrderForm({ ...f, status: "pagada" }), null);
  // La obra social que escribió: un nombre vuelve; un dato personal, no.
  assert.equal(parseOrderForm({ ...f, writtenInsurer: "Zafiro Salud" })?.writtenInsurer, "Zafiro Salud");
  assert.equal(parseOrderForm({ ...f, writtenInsurer: "DNI 12345678" }), null);
  assert.deepEqual(parseOrderForm({ ...f, registeredInsurer: { text: "OSIN (ex IOSIN)" } })?.registeredInsurer, { text: "OSIN (ex IOSIN)" });
  assert.equal(parseOrderForm({ ...f, registeredInsurer: { text: "DNI 12345678" } }), null);
  assert.equal(parseOrderForm({ ...f, receipts: [{ type: "factura", number: "1", date: "2026-12-15", status: "emitida" }] }), null);
  assert.equal(parseOrderForm({ ...f, items: [{ ...f.items[0], product: 7 }] }), null);
  assert.equal(parseOrderForm(null), null);
  // Ni un campo de más, en ningún nivel: lo que no es de la ficha no viaja con ella.
  setField(f, "branch", "suc-a", "cliente", by("m3"));
  addCommitment(f, "averiguar", { ...by("m4"), by: "operador" });
  f.asked = { kind: "mode", itemId: null, detail: null, messageId: "m5" };
  f.offer = { key: "promociones/x", messageId: "m5" };
  const whole = JSON.parse(JSON.stringify(f));
  assert.deepEqual(parseOrderForm(whole), f);
  const extra = <T extends object>(o: T) => ({ ...o, direccion: "Calle Falsa 742" });
  for (const bad of [
    extra(whole), { ...whole, mode: extra(whole.mode) }, { ...whole, billing: extra(whole.billing) }, { ...whole, prescription: extra(whole.prescription) },
    { ...whole, items: [extra(whole.items[0])] }, { ...whole, items: [{ ...whole.items[0], quantity: extra(whole.items[0].quantity) }] },
    { ...whole, items: [{ ...whole.items[0], details: [extra(whole.items[0].details[0])] }] }, { ...whole, events: [extra(whole.events[0])] },
    { ...whole, commitments: [extra(whole.commitments[0])] }, { ...whole, asked: extra(whole.asked) }, { ...whole, offer: extra(whole.offer) },
  ]) assert.equal(parseOrderForm(bad), null);
  const { turnConsumed: _dropped, ...missing } = whole;
  assert.equal(parseOrderForm(missing), null);
});

test("quitar un ítem y cambiar una cantidad después de lista son cambios importantes, con su antes y después", () => {
  const f = fresh();
  const a = addItem(f, { product: "jarabe inventado", quantity: "1", presentation: null, concentration: null }, null, by("m1"));
  const b = addItem(f, { product: "crema inventada", quantity: "1", presentation: null, concentration: null }, null, by("m1"));
  f.status = "tomada";
  const events = [...setItemField(f, a.id, "quantity", "2", by("m7", 20)), ...removeItem(f, b.id, by("m8", 21))];
  assert.deepEqual(events.map((e) => [e.field, e.before, e.after, e.important]), [["cantidad de jarabe inventado", "1", "2", true], ["ítem quitado", "crema inventada", null, true]]);
  assert.deepEqual([f.status, b.status, f.items.length], ["modificada", "quitado", 2]);
  assert.equal(eventsNotice(events), "Cambios en el pedido:\n- cantidad de jarabe inventado: 1 → 2\n- ítem quitado: crema inventada");
  // Lo que no es importante no avisa.
  assert.equal(eventsNotice(events.map((e) => ({ ...e, important: false }))), null);
});

test("después de tomada, completar por primera vez la sucursal o la cobertura no es un cambio: cambiarlas, sí", () => {
  const f = fresh();
  f.started = true;
  setField(f, "mode", "pickup", "cliente", by("m1"));
  f.status = "tomada";
  assert.deepEqual(setField(f, "branch", "suc-a", "cliente", by("m2")).map((e) => e.important), [false]);
  assert.deepEqual(setField(f, "coverage", "particular", "cliente", by("m3")).map((e) => e.important), [false]);
  assert.deepEqual(setField(f, "branch", "suc-b", "cliente", by("m4")).map((e) => [e.before, e.after, e.important]), [["suc-a", "suc-b", true]]);
  assert.equal(f.status, "modificada");
});

test("un dato de facturación en la ficha es solo su presencia: el evento dice que se recibió, nunca el valor", () => {
  const f = fresh();
  const events = setField(f, "dni", true, "cliente", by("m2"));
  assert.deepEqual(events.map((e) => [e.field, e.before, e.after]), [["DNI", null, "recibido"]]);
  assert.equal(JSON.stringify(f).includes("30111222"), false);
});

test("compromisos del operador: se reconocen por lo que escribe, vencen a los 15 minutos y pueden quedar cumplidos o cancelados", () => {
  assert.deepEqual(["Ahora te averiguo y te digo", "en un rato te confirmo", "Te llamo en un ratito", "apenas llegue te aviso", "Sí, tenemos stock"].map(commitmentKind),
    ["averiguar", "confirmar", "llamar", "avisar", null]);
  assert.equal(COMMITMENT_MINUTES, 15);
  const f = fresh();
  f.status = "tomada";
  const c = addCommitment(f, "averiguar", { at: T0, messageId: "o1", by: "operador" });
  assert.deepEqual([c.status, c.dueAt - c.at], ["pendiente", 15 * 60_000]);
  // A los 14 minutos sigue pendiente; a los 15, pendiente de revisión, con aviso.
  assert.deepEqual(tickCommitments(f, T0 + 14 * 60_000), []);
  const due = tickCommitments(f, T0 + 15 * 60_000);
  assert.deepEqual([c.status, due.map((e) => [e.field, e.after, e.important])], ["pendiente_de_revision", [["compromiso del operador (averiguar)", "pendiente de revisión", true]]]);
  // Se avisa una vez: otro tic no repite nada.
  assert.deepEqual(tickCommitments(f, T0 + 40 * 60_000), []);
  // El operador contesta: queda cumplido, también si ya estaba para revisar.
  settleCommitments(f, "cumplido", { at: T0 + 41 * 60_000, messageId: "o2", by: "operador" });
  assert.equal(c.status, "cumplido");
  const other = addCommitment(f, "llamar", { at: T0 + 50 * 60_000, messageId: "o3", by: "operador" });
  cancelForm(f, by("m9", 52));
  assert.deepEqual([f.status, other.status], ["cancelada", "cancelado"]);
});

test("la nota de la ficha: una sola, consolidada, con lo que falta confirmar y sin ningún dato de facturación", () => {
  const f = fresh();
  const a = addItem(f, { product: "analgesico inventado 400", quantity: "1", presentation: null, concentration: null }, CLAR, by("m1"));
  addItem(f, { product: "jarabe inventado", quantity: null, presentation: null, concentration: null }, null, by("m1"));
  setField(f, "mode", "delivery", "cliente", by("m2"));
  setField(f, "address", true, "cliente", by("m3"));
  setField(f, "coverage", "obra_social", "cliente", by("m4"));
  f.insurerIds = ["os-alfa"];
  setDetail(f, a.id, 0, "x10", "confirmado", by("m5"));
  setField(f, "forToday", true, "cliente", by("m6"));
  f.status = "lista";
  const note = renderFormNote(f, { insurerName: (id) => (id === "os-alfa" ? "Obra Social Alfa" : null), branchName: () => null });
  assert.deepEqual(note.split("\n"), [
    "Ficha del pedido, armada por el agente. Revisar contra la conversación.",
    "Estado: lista",
    "Modalidad: envío a domicilio",
    "Dirección: recibida",
    "Cobertura: obra social (nombró: Obra Social Alfa)",
    "Pedido:",
    "1. analgesico inventado 400 · presentación: x10 · cantidad: 1",
    "2. jarabe inventado · presentación: falta confirmar · cantidad: falta confirmar",
    "Lo necesita para hoy: sí",
    "Medio de pago preferido: no se preguntó",
  ]);
});

console.log(`\nagent/core/order-form: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
