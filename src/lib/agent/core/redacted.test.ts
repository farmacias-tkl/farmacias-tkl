/**
 * El modo redactado, de punta a punta con un modelo guionado (nada sale a la red). Todo inventado.
 * Correr: npx tsx src/lib/agent/core/redacted.test.ts
 */
import assert from "node:assert/strict";
import { HANDOFF_TEXT } from "./handoff";
import type { ComposeFact, ComposeInput, UnderstandInput } from "./model";
import { readSafeText } from "./pii-filter";
import { PRICE_ASK_TEXT } from "./redacted";
import { revalidate } from "./revalidate";
import { SERVICE_ASK_TEXT } from "./service-flow";
import type { Script } from "../model/scripted";
import { DEFAULT_BASE, KNOWLEDGE } from "../sim/cases";
import { buildSnapshot, simulate, type SimMessage, type SimResult, type SimState } from "../sim/runner";

let passed = 0; const failures: string[] = [];
const test = async (name: string, run: () => Promise<void> | void) => { try { await run(); passed++; } catch (e) { failures.push(name); console.error(`FALLA ${name}\n  ${(e as Error).message}`); } };

const c = (minute: number, text: string, extra: Partial<SimMessage> = {}): SimMessage => ({ from: "cliente", minute, text, ...extra });
const a = (minute: number, text: string): SimMessage => ({ from: "agente", minute, text });
type Q = { kind: string; place?: string | null; days?: string[]; services?: string[]; product?: boolean };
/** Lo que entendió el modelo. El lugar y el servicio se eligen por su nombre, de las listas que recibió. */
const reads = (queries: Q[], o: { intent?: string; matter?: string | null; more?: boolean } = {}) => (input: UnderstandInput) => ({
  intent: o.intent ?? "consulta", matter: o.matter ?? null, more: o.more ?? false,
  queries: queries.map((q) => ({
    kind: q.kind, days: q.days ?? [], product: q.product ?? false,
    place: q.place == null ? null : (input.places ?? []).find((p) => readSafeText(p.name) === q.place)?.id ?? "no_existe",
    services: (q.services ?? []).map((s) => (input.services ?? []).find((x) => readSafeText(x.name) === s)?.id ?? "no_existe"),
  })),
});
/** Redacta: cada oración dice con qué letras de dato se arma. "h1" es el primer horario. */
const writes = (...sentences: Array<[string, ...string[]]>) => ({ value: { sentences: sentences.map(([text, ...facts]) => ({ text, facts })), unanswered: [] } });
const YES = { value: { supported: true } };
interface Opts { k?: string; base?: string; state?: SimState }
const run = (messages: SimMessage[], script: Script, o: Opts = {}): Promise<SimResult> =>
  simulate({ messages, script, state: { replyStyle: "redactado", ...o.state } }, KNOWLEDGE[o.k ?? "con_call_center"](), { base: new Date(o.base ?? DEFAULT_BASE) });
const tasks = (r: SimResult) => r.modelCalls.map((x) => x.task);
const NIGHT = "2026-12-15T23:30:00.000Z";

void (async () => {
  await test("caso 1: envíos a domicilio y cuánto valen, en un solo mensaje, sin el costo", async () => {
    const r = await run([c(0, "Hacene envios a domicilios ? Cuanto valen?")], { understand: reads([{ kind: "envios" }, { kind: "costo_envio" }]), compose: writes(["Sí, hacemos envíos a domicilio en {z1}.", "z1"]), verify: YES });
    assert.equal(r.decision.action, "reply");
    assert.equal(r.decision.reason, "REDACTED");
    assert.equal(r.decision.text, "Sí, hacemos envíos a domicilio en CABA, Munro y San Miguel. Pasame tu dirección y un compañero te confirma el costo en breve.");
    assert.equal(r.decision.needsHuman, false);
    assert.equal(r.decision.gate, 14);
    assert.deepEqual(tasks(r), ["understand", "compose", "verify"]);
  });
  await test("caso 1, solo el costo: las zonas van igual", async () => {
    const r = await run([c(0, "¿cuánto sale el envío?")], { understand: reads([{ kind: "costo_envio" }]), compose: writes(["Hacemos envíos a domicilio en {z1}.", "z1"]), verify: YES });
    assert.equal(r.decision.text, "Hacemos envíos a domicilio en CABA, Munro y San Miguel. Pasame tu dirección y un compañero te confirma el costo en breve.");
  });
  await test("caso 2: los domingos no hay envíos", async () => {
    const script: Script = { understand: reads([{ kind: "envios", days: ["dia_5"] }]), compose: writes(["Hacemos envíos a domicilio en {z1}.", "z1"], ["Los domingos y feriados no hay envíos.", "n1"]), verify: YES };
    const r = await run([c(0, "¿Hacen envíos el domingo?")], script);
    assert.equal(r.decision.text, "Hacemos envíos a domicilio en CABA, Munro y San Miguel. Los domingos y feriados no hay envíos.");
    const silent = await run([c(0, "¿Hacen envíos el domingo?")], { ...script, compose: writes(["Sí, hacemos envíos a domicilio en {z1}.", "z1"]) });
    assert.deepEqual([silent.decision.action, silent.decision.verification.failedRule], ["derive", "INCOMPLETE"]);
    assert.equal(silent.decision.text, HANDOFF_TEXT);
  });
  await test("un sí para el domingo no sale", async () => {
    const r = await run([c(0, "¿Hacen envíos el domingo?")], { understand: reads([{ kind: "envios", days: ["dia_5"] }]), compose: writes(["Sí, el domingo hacemos envíos a domicilio en {z1}.", "z1"], ["Los domingos y feriados no hay envíos.", "n1"]), verify: YES });
    assert.deepEqual([r.decision.action, r.decision.verification.failedRule], ["derive", "NO_BACKING"]);
  });
  await test("caso 3: un precio no es un pedido, se pregunta el producto una vez, y después lo pasa una persona", async () => {
    const first = await run([c(0, "quiero saber un precio")], { understand: reads([{ kind: "precio" }], { intent: "pedido" }) });
    assert.deepEqual([first.decision.action, first.decision.reason, first.decision.text, first.decision.needsHuman], ["reply", "PRICE_ASKED", PRICE_ASK_TEXT, false]);
    assert.equal(first.order.form === null || first.order.form.started === false, true);
    const then = await run([c(0, "quiero saber un precio"), a(1, PRICE_ASK_TEXT), c(2, "crema ficticia 50 g")], { understand: reads([{ kind: "precio", product: true }]) });
    assert.deepEqual([then.decision.action, then.decision.reason, then.decision.text, then.decision.needsHuman], ["reply", "PRICE_TO_PERSON", "Un compañero te confirma el precio de Crema ficticia 50 g en breve.", true]);
    const asOrder = await run([c(0, "quiero saber un precio"), a(1, PRICE_ASK_TEXT), c(2, "es para saber un precio")], { understand: reads([], { intent: "pedido" }) });
    assert.deepEqual([asOrder.decision.action, asOrder.decision.reason, asOrder.decision.text], ["reply", "PRICE_TO_PERSON", "Un compañero te confirma el precio en breve."]);
  });
  await test("caso 4: fuera de horario dice cuándo, sin en breve", async () => {
    const r = await run([c(0, "¿Hacen envíos? ¿Cuánto salen?")], { understand: reads([{ kind: "envios" }, { kind: "costo_envio" }]), compose: writes(["Sí, hacemos envíos a domicilio en {z1}.", "z1"]), verify: YES }, { base: NIGHT });
    assert.equal(r.decision.text, "Sí, hacemos envíos a domicilio en CABA, Munro y San Miguel. Pasame tu dirección y un compañero te confirma el costo apenas retomemos, mañana a las 9.");
  });
  await test("caso 5: obra social y horario en un mensaje, y el nombre no llega a la segunda lectura", async () => {
    const r = await run([c(0, "¿atienden Obra Social Alfa en Inventada A y hasta qué hora?")], {
      understand: reads([{ kind: "obras_sociales", place: "Inventada A" }, { kind: "horarios", place: "Inventada A" }]),
      compose: writes(["Sí, trabajamos con {o1} {o1_donde}.", "o1"], ["Hoy TKL Inventada A abre {h1}.", "h1"]), verify: YES,
    });
    assert.equal(r.decision.text, "Sí, trabajamos con Obra Social Alfa en TKL Inventada A. Hoy TKL Inventada A abre de 8 a 20.");
    assert.ok(!JSON.stringify(r.modelCalls).includes("Alfa"), "el nombre de la obra social no va al modelo");
  });
  await test("caso 6: con errores, una repregunta por el día y otra por la sucursal", async () => {
    const before = [c(0, "asta q ora abrn hoy inventda A"), a(1, "Hoy TKL Inventada A abre de 8 a 20.")];
    const day = await run([...before, c(2, "¿y mañana?")], { understand: reads([{ kind: "horarios", place: "Inventada A", days: ["dia_1"] }]), compose: writes(["Mañana TKL Inventada A abre {h1}.", "h1"]), verify: YES });
    assert.equal(day.decision.text, "Mañana TKL Inventada A abre de 8 a 20.");
    const place = await run([...before, c(2, "¿y en Inventada B?")], { understand: reads([{ kind: "horarios", place: "Inventada B" }]), compose: writes(["TKL Inventada B abre {h1}.", "h1"]), verify: YES });
    assert.match(place.decision.text ?? "", /^TKL Inventada B abre hoy de \d/);
  });
  await test("el modelo entendió otro día que el que está escrito: no se contesta", async () => {
    const r = await run([c(0, "¿a qué hora abre Inventada A el domingo?")], { understand: reads([{ kind: "horarios", place: "Inventada A", days: ["dia_1"] }]) });
    assert.deepEqual([r.decision.action, r.decision.verification.failedRule], ["derive", "DAY_CONFLICT"]);
  });
  await test("al modelo no le llega la planilla: solo los datos de esa consulta", async () => {
    let seen: readonly ComposeFact[] = [];
    await run([c(0, "¿hasta qué hora abre Inventada A?")], { understand: reads([{ kind: "horarios", place: "Inventada A" }]), compose: (input: ComposeInput) => { seen = input.facts; return { sentences: [{ text: "Hoy TKL Inventada A abre {h1}.", facts: ["h1"] }], unanswered: [] }; }, verify: YES });
    assert.equal(seen.length, 1);
    assert.equal(readSafeText(seen[0].fields.abre), "{h1}");
  });
  await test("sin sucursal se pregunta, y después se contesta todo junto", async () => {
    const query = "¿atienden Obra Social Alfa y hasta qué hora?";
    const script: Script = { understand: reads([{ kind: "obras_sociales" }, { kind: "horarios" }]), compose: writes(["Sí, trabajamos con {o1} {o1_donde}.", "o1"], ["Hoy TKL Inventada A abre {h1}.", "h1"]), verify: YES };
    const first = await run([c(0, query)], script);
    assert.deepEqual([first.decision.reason, tasks(first)], ["BRANCH_ASKED", ["understand"]]);
    const then = await run([c(0, query), a(1, first.decision.text as string), c(2, "Inventada A")], script);
    assert.equal(then.decision.text, "Sí, trabajamos con Obra Social Alfa en TKL Inventada A. Hoy TKL Inventada A abre de 8 a 20.");
  });
  await test("servicios: el sí con sus condiciones, el no con la otra sucursal, y la pregunta de siempre sin sucursal", async () => {
    const vaccines = (place: string | null) => reads([{ kind: "servicios", place, services: ["Aplicación de vacunas"] }]);
    const yes = await run([c(0, "¿vacunan en Inventada A?")], { understand: vaccines("Inventada A"), compose: writes(["Sí, en TKL Inventada A aplicamos vacunas.", "s1"]), verify: YES }, { k: "servicios" });
    assert.equal(yes.decision.text, "Sí, en TKL Inventada A aplicamos vacunas. Con orden médica.");
    const no = await run([c(0, "¿vacunan en Inventada B?")], { understand: vaccines("Inventada B"), compose: writes(["En TKL Inventada B no aplicamos vacunas.", "s1"]), verify: YES }, { k: "servicios" });
    assert.match(no.decision.text ?? "", /^En TKL Inventada B no aplicamos vacunas\. .*Inventada A/);
    const lie = await run([c(0, "¿vacunan en Inventada B?")], { understand: vaccines("Inventada B"), compose: writes(["Sí, en TKL Inventada B aplicamos vacunas.", "s1"]), verify: YES }, { k: "servicios" });
    assert.deepEqual([lie.decision.action, lie.decision.verification.failedRule], ["derive", "POLARITY"]);
    const ask = await run([c(0, "¿vacunan?")], { understand: vaccines(null) }, { k: "servicios" });
    assert.equal(ask.decision.text, SERVICE_ASK_TEXT);
  });
  await test("un servicio con un día: va también si ese día abre, y sin eso no sale", async () => {
    const asked = (days: string[]) => reads([{ kind: "servicios", place: "Inventada A", services: ["Aplicación de vacunas"], days }]);
    const yes: [string, ...string[]] = ["Sí, en TKL Inventada A aplicamos vacunas.", "s1"];
    const q = [c(0, "¿Vacunan el domingo en Inventada A?")];
    // Aunque el modelo no haya anotado el día, lo lee el código.
    for (const days of [["dia_5"], []]) {
      const silent = await run(q, { understand: asked(days), compose: writes(yes), verify: YES }, { k: "servicios" });
      assert.deepEqual([silent.decision.action, silent.decision.verification.failedRule], ["derive", "INCOMPLETE"]);
    }
    const closed = await run(q, { understand: asked(["dia_5"]), compose: writes(yes, ["El domingo TKL Inventada A no abre.", "h1"]), verify: YES }, { k: "servicios" });
    assert.equal(closed.decision.action, "reply", JSON.stringify(closed.decision));
    assert.match(closed.decision.text ?? "", /El domingo TKL Inventada A no abre\./);
    // Con el horario del día también se contesta de horarios: hace falta ese permiso.
    const noHours = await run(q, { understand: asked(["dia_5"]), compose: writes(yes, ["El domingo TKL Inventada A no abre.", "h1"]), verify: YES }, { k: "servicios", state: { enabledTopics: ["servicios"] } });
    assert.equal(noHours.decision.action, "suggest");
    // Citar el servicio sin nombrarlo no lo contesta.
    const unsaid = await run([c(0, "¿Vacunan mañana en Inventada A?")], { understand: asked(["dia_1"]), compose: writes(["Mañana TKL Inventada A abre {h1}.", "h1", "s1"]), verify: YES }, { k: "servicios" });
    assert.equal(unsaid.decision.verification.failedRule, "INCOMPLETE");
    // El día es de la otra pregunta.
    const apart = await run([c(0, "¿Vacunan en Inventada A? ¿A qué hora abre el domingo?")], {
      understand: reads([{ kind: "servicios", place: "Inventada A", services: ["Aplicación de vacunas"] }, { kind: "horarios", place: "Inventada A" }]),
      compose: writes(yes, ["El domingo TKL Inventada A no abre.", "h1"]), verify: YES,
    }, { k: "servicios" });
    assert.equal(apart.decision.action, "reply", JSON.stringify(apart.decision.verification));
    const wrong = await run(q, { understand: asked(["dia_1"]) }, { k: "servicios" });
    assert.equal(wrong.decision.verification.failedRule, "DAY_CONFLICT");
  });
  await test("el cliente dice con palabras que pagó, o insiste: pasa a una persona aunque el modelo no lo haya marcado", async () => {
    const vaccines: Script = { understand: reads([{ kind: "servicios", place: "Inventada A", services: ["Aplicación de vacunas"] }]), compose: writes(["Sí, en TKL Inventada A aplicamos vacunas.", "s1"]), verify: YES };
    const paid = await run([c(0, "Ya pagué. ¿Vacunan en Inventada A?")], vaccines, { k: "servicios" });
    assert.deepEqual([paid.decision.reason, paid.decision.needsHuman], ["PAYMENT_REPORTED", true]);
    const insists = await run([c(0, "¿Hay alguien? ¿Vacunan en Inventada A?")], vaccines, { k: "servicios" });
    assert.deepEqual([insists.decision.action, insists.decision.needsHuman], ["derive", true]);
    const someone = await run([c(0, "¿Hay alguien que aplique vacunas en Inventada A?")], vaccines, { k: "servicios" });
    assert.equal(someone.decision.reason, "REDACTED");
    const how = await run([c(0, "¿Aceptan transferencia si les mando el comprobante después?")], { understand: reads([{ kind: "medios_de_pago" }]), compose: writes(["Aceptamos efectivo.", "t1"]), verify: YES });
    assert.notEqual(how.decision.reason, "PAYMENT_REPORTED");
  });
  await test("una dirección con altura de una cifra, o un envío en curso junto con otra consulta, no llegan al modelo", async () => {
    for (const text of ["¿Hacen envíos a Rivadavia 7?", "hacen envios a la calle inventada 7", "¿Cuándo llega mi pedido? ¿Cuánto sale el envío?", "¿Cuánto sale el envío? ¿Cuándo llega mi pedido?"]) {
      const r = await run([c(0, text)], { understand: reads([{ kind: "envios" }]), compose: writes(["Hacemos envíos a domicilio en {z1}.", "z1"]), verify: YES });
      assert.deepEqual([r.decision.action, tasks(r)], ["derive", []], text);
    }
    for (const text of ["¿Hacen envíos a partir de las 9?", "¿Hacen envíos en aproximadamente 2 horas?", "Si lo compro mañana, ¿cuándo llega?"]) {
      const r = await run([c(0, text)], { understand: reads([{ kind: "envios" }]), compose: writes(["Hacemos envíos a domicilio en {z1}.", "z1"]), verify: YES });
      assert.ok(tasks(r).length > 0, `${text}: no es una dirección ni un envío en curso`);
    }
  });
  await test("lo que no se puede contestar lo dice el código, y la conversación queda marcada", async () => {
    const r = await run([c(0, "¿a qué hora abre hoy Inventada A? ¿tienen crema ficticia?")], { understand: reads([{ kind: "horarios", place: "Inventada A", days: ["dia_0"] }, { kind: "stock", product: true }]), compose: writes(["Hoy TKL Inventada A abre {h1}.", "h1"]), verify: YES });
    assert.equal(r.decision.text, "Hoy TKL Inventada A abre de 8 a 20. La disponibilidad te la confirma un compañero en breve.");
    assert.equal(r.decision.needsHuman, true);
  });
  await test("una dirección sale de la planilla, y la segunda lectura no la ve", async () => {
    const r = await run([c(0, "¿dónde queda Ámbar?")], { understand: reads([{ kind: "sucursales", place: "Ámbar" }]), compose: writes(["TKL Ámbar queda en {d1}.", "d1"]), verify: YES }, { k: "zonas" });
    assert.equal(r.decision.text, "TKL Ámbar queda en Calle Inventada 100 (CABA).");
    assert.ok(!JSON.stringify(r.modelCalls).includes("Inventada 100"));
  });
  await test("una zona con dos sucursales: el dato de cada una", async () => {
    const r = await run([c(0, "¿hasta qué hora abren hoy en Villa Ficticia?")], { understand: reads([{ kind: "horarios", place: "Villa Ficticia", days: ["dia_0"] }]), compose: writes(["Hoy TKL Villa Ficticia abre {h2}.", "h2"], ["Hoy TKL Laurel abre {h1}.", "h1"]), verify: YES }, { k: "zonas" });
    assert.equal(r.decision.text, "Hoy TKL Villa Ficticia abre de 8 a 20. Hoy TKL Laurel abre de 8 a 20.");
    const half = await run([c(0, "¿hasta qué hora abren hoy en Villa Ficticia?")], { understand: reads([{ kind: "horarios", place: "Villa Ficticia", days: ["dia_0"] }]), compose: writes(["Hoy TKL Laurel abre {h1}.", "h1"]), verify: YES }, { k: "zonas" });
    assert.equal(half.decision.verification.failedRule, "INCOMPLETE");
  });
  await test("dos sucursales con consultas distintas", async () => {
    const r = await run([c(0, "¿abre hoy Ámbar? ¿y dónde queda Rosal?")], { understand: reads([{ kind: "horarios", place: "Ámbar", days: ["dia_0"] }, { kind: "sucursales", place: "Rosal" }]), compose: writes(["Hoy TKL Ámbar abre {h1}.", "h1"], ["TKL Rosal queda en {d1}.", "d1"]), verify: YES }, { k: "zonas" });
    assert.equal(r.decision.text, "Hoy TKL Ámbar abre de 8 a 20. TKL Rosal queda en Pasaje Imaginario 300 (Pueblo Inventado).");
    const wrong = await run([c(0, "¿abre hoy Ámbar? ¿y dónde queda Rosal?")], { understand: reads([{ kind: "horarios", place: "Ámbar", days: ["dia_0"] }, { kind: "sucursales", place: "Laurel" }]) }, { k: "zonas" });
    assert.equal(wrong.decision.verification.failedRule, "PLACE_CONFLICT");
  });
  await test("promociones, medios de pago y horario del chat", async () => {
    const promo = await run([c(0, "¿qué promos tienen?")], { understand: reads([{ kind: "promociones" }]), compose: writes(["{p1}", "p1"]) }, { k: "promociones_en_todas" });
    assert.equal(promo.decision.reason, "REDACTED", JSON.stringify(promo.decision));
    const pay = await run([c(0, "¿cómo se puede pagar?")], { understand: reads([{ kind: "medios_de_pago" }]), compose: (i: ComposeInput) => ({ sentences: [{ text: `Podés pagar con ${readSafeText(i.facts[0].fields.medio)}.`, facts: [i.facts[0].id] }], unanswered: [] }), verify: YES });
    assert.match(pay.decision.text ?? "", /^Podés pagar con /);
    const payWith = await run([c(0, "¿Con qué puedo pagar?")], { understand: reads([{ kind: "medios_de_pago" }]), compose: (i: ComposeInput) => ({ sentences: [{ text: `Podés pagar con ${readSafeText(i.facts[0].fields.medio)}.`, facts: [i.facts[0].id] }], unanswered: [] }), verify: YES });
    assert.deepEqual([payWith.decision.action, payWith.decision.reason], ["reply", "REDACTED"]);
    const chat = await run([c(0, "¿hasta qué hora atienden por acá?")], { understand: reads([{ kind: "atencion_por_chat" }]), compose: writes(["{f1}", "f1"]) });
    assert.match(chat.decision.text ?? "", /lunes a viernes/i);
    assert.deepEqual(tasks(chat), ["understand", "compose"], "un texto del código no necesita la segunda lectura");
  });
  await test("las compuertas no cambian", async () => {
    const same = async (messages: SimMessage[], script: Script, reason: string, o: Opts = {}) => { const r = await run(messages, script, o); assert.equal(r.decision.action, "derive", reason); assert.equal(r.decision.reason, reason); };
    await same([c(0, "Me vendieron un producto vencido, quiero hacer una denuncia")], {}, "CLAIM");
    await same([c(0, "¿cuándo llega mi pedido?")], {}, "SHIPPING_IN_PROGRESS");
    await same([c(0, "¿puedo tomar ibuprofeno con alcohol?")], {}, "CLINICAL_QUESTION");
    const paid = await run([c(0, "ya pagué, ¿hacen envíos?")], { understand: reads([{ kind: "envios" }], { matter: "pago_realizado" }) });
    assert.deepEqual([paid.decision.reason, paid.decision.needsHuman], ["PAYMENT_REPORTED", true]);
    await same([c(0, "", { attachment: "image", text: null as never })], {}, "ATTACHMENT");
    await same([c(0, "¿me mandan a Calle Falsa 1234? ¿cuánto sale el envío?")], {}, "SHIPPING_COST");
  });
  await test("una falla del modelo, un dato sin respaldo o una segunda lectura en contra: deriva con el aviso, sin el texto", async () => {
    const q = [c(0, "¿hasta qué hora abre Inventada A?")], understand = reads([{ kind: "horarios", place: "Inventada A" }]);
    for (const [script, reason] of [
      [{ understand: { failure: "error" } }, "MODEL_ERROR"], [{ understand: { value: { intent: "consulta", matter: null, more: false, queries: "x" } } }, "MODEL_INVALID_OUTPUT"],
      [{ understand, compose: { failure: "refusal" } }, "MODEL_REFUSAL"], [{ understand, compose: writes(["Hoy TKL Inventada A abre de 8 a 22.", "h1"]) }, "DRAFT_REJECTED"],
      [{ understand, compose: writes(["Hoy TKL Inventada A abre {h1}.", "h1"]), verify: { value: { supported: false } } }, "NOT_SUPPORTED"],
    ] as Array<[Script, string]>) {
      const r = await run(q, script);
      assert.deepEqual([r.decision.action, r.decision.reason, r.decision.text], ["derive", reason, HANDOFF_TEXT]);
    }
  });
  await test("el permiso es de todos los temas que contesta", async () => {
    const r = await run([c(0, "¿atienden Obra Social Alfa en Inventada A y hasta qué hora?")], {
      understand: reads([{ kind: "obras_sociales", place: "Inventada A" }, { kind: "horarios", place: "Inventada A" }]),
      compose: writes(["Sí, trabajamos con {o1} {o1_donde}.", "o1"], ["Hoy TKL Inventada A abre {h1}.", "h1"]), verify: YES,
    }, { state: { enabledTopics: ["obras_sociales"] } });
    assert.equal(r.decision.action, "suggest");
  });
  await test("la revalidación: se mantiene en el momento, y se decide de nuevo al otro día o si el chat abrió", async () => {
    const messages = [c(0, "¿Hacen envíos? ¿Cuánto salen?")], state: SimState = { replyStyle: "redactado" };
    const r = await run(messages, { understand: reads([{ kind: "envios" }, { kind: "costo_envio" }]), compose: writes(["Sí, hacemos envíos a domicilio en {z1}.", "z1"]), verify: YES }, { base: NIGHT });
    const knowledge = KNOWLEDGE.con_call_center(), deps = { knowledge: knowledge.source, branchNames: knowledge.branchNames };
    const at = (nowMinute: number, extra: SimState = {}) => revalidate(r.decision, buildSnapshot(messages, { ...state, nowMinute, ...extra }, new Date(NIGHT)), deps);
    assert.deepEqual(at(61), { action: "keep", reason: "UNCHANGED" });
    assert.equal(at(60 * 13).action, "recalculate");
    assert.equal(at(61, { enabledTopics: ["horarios"] }).action, "recalculate");
    assert.equal(at(61, { replyStyle: undefined }).action, "recalculate");
  });
  await test("17/12, caso 5: un texto que no pasa una regla se redacta una vez más, con las oraciones y la regla", async () => {
    const seen: ComposeInput[] = [];
    const bad = [{ text: "Sí, hacemos envíos a domicilio en {z1}.", facts: ["z1"] }, { text: "El costo depende de la zona.", facts: ["z1"] }];
    const good = [{ text: "Sí, hacemos envíos a domicilio en {z1}.", facts: ["z1"] }];
    const compose = (input: ComposeInput) => { seen.push(input); return { sentences: input.rejected === undefined ? bad : good, unanswered: [2] }; };
    const r = await run([c(0, "hola, hacen envios? que valen?")], { understand: reads([{ kind: "envios" }, { kind: "costo_envio" }]), compose, verify: YES });
    assert.deepEqual([r.decision.action, r.decision.reason], ["reply", "REDACTED"]);
    assert.equal(r.decision.text, "Sí, hacemos envíos a domicilio en CABA, Munro y San Miguel. Pasame tu dirección y un compañero te confirma el costo en breve.");
    assert.deepEqual(tasks(r), ["understand", "compose", "compose", "verify"]);
    assert.equal(seen[0].rejected, undefined);
    assert.deepEqual({ sentences: seen[1].rejected?.sentences.map(readSafeText), failed: seen[1].rejected?.failed === null ? null : readSafeText(seen[1].rejected!.failed), rule: seen[1].rejected?.rule },
      { sentences: ["Sí, hacemos envíos a domicilio en {z1}.", "El costo depende de la zona."], failed: "El costo depende de la zona.", rule: "NO_BACKING" });
    // Queda anotado qué se rechazó, aunque la respuesta haya salido.
    assert.deepEqual(r.decision.verification, { failedRule: null, secondReading: "supported", rejections: [{ rule: "NO_BACKING", sentence: "El costo depende de la zona." }], retried: true });
  });
  await test("17/12, caso 5: si el segundo texto tampoco pasa, deriva; no hay un tercero", async () => {
    const script: Script = { understand: reads([{ kind: "envios" }, { kind: "costo_envio" }]), compose: (input: ComposeInput) => ({ sentences: [{ text: "Sí, hacemos envíos en {z1}.", facts: ["z1"] }, { text: input.rejected === undefined ? "El costo depende de la zona." : "¿A qué zona sería?", facts: ["z1"] }], unanswered: [2] }), verify: YES };
    const r = await run([c(0, "hola, hacen envios? que valen?")], script);
    assert.deepEqual([r.decision.action, r.decision.reason, r.decision.text], ["derive", "DRAFT_REJECTED", HANDOFF_TEXT]);
    assert.deepEqual(tasks(r), ["understand", "compose", "compose"]);
    assert.deepEqual(r.decision.verification, { failedRule: "QUESTION", secondReading: "not_run", rejections: [{ rule: "NO_BACKING", sentence: "El costo depende de la zona." }, { rule: "QUESTION", sentence: "¿A qué zona sería?" }], retried: true });
  });
  await test("17/12, caso 5: un texto rechazado con forma de dato no vuelve al modelo", async () => {
    const r = await run([c(0, "hola, hacen envios?")], { understand: reads([{ kind: "envios" }]), compose: writes(["Sí, hacemos envíos en {z1}, llamá al 11 5555 0000.", "z1"]), verify: YES });
    assert.equal(r.decision.action === "reply", false);
    assert.deepEqual(tasks(r), ["understand", "compose"]);
    // Revisión de Codex: tampoco queda anotado para mostrar, y no se dice que hubo un reintento.
    assert.deepEqual([r.decision.verification.rejections?.map((x) => x.sentence), r.decision.verification.retried], [[null], false]);
  });
  await test("17/12, caso 5 (revisión de Codex): un texto rechazado que nombra al contacto no vuelve al modelo ni se muestra", async () => {
    const r = await run([c(0, "hola, hacen envios?")], { understand: reads([{ kind: "envios" }]), compose: writes(["¿Hacemos envíos a Alma Nacar en {z1}?", "z1"]), verify: YES }, { state: { contactNames: ["Alma Nacar"] } });
    assert.deepEqual(tasks(r), ["understand", "compose"]);
    assert.deepEqual([r.decision.action, r.decision.verification.rejections?.map((x) => x.sentence), r.decision.verification.retried], ["derive", [null], false]);
  });
  await test("17/12, caso 5: una falla del modelo en el segundo intento deriva por la falla", async () => {
    let n = 0;
    const r = await run([c(0, "hola, hacen envios?")], { understand: reads([{ kind: "envios" }]), compose: () => { if (++n > 1) throw new Error("caído"); return { sentences: [{ text: "El costo depende de la zona.", facts: ["z1"] }], unanswered: [] }; }, verify: YES });
    assert.equal(r.decision.action, "derive");
    assert.notEqual(r.decision.reason, "DRAFT_REJECTED");
    assert.equal(r.decision.verification.rejections?.length, 1);
  });
  await test("revisión de Codex: pedir la calle para la sucursal más cercana vale solo con el servicio de mapas encendido", async () => {
    for (const style of [undefined, "redactado"] as const) {
      const messages = [c(0, "¿Qué sucursal me queda más cerca?")], state: SimState = { branchId: null, replyStyle: style, geolocation: "georef" };
      const knowledge = KNOWLEDGE.cercania(), deps = { knowledge: knowledge.source, branchNames: knowledge.branchNames };
      const r = await simulate({ messages, script: {}, state, geo: { places: {} } }, KNOWLEDGE.cercania(), { base: new Date(DEFAULT_BASE) });
      assert.equal(r.decision.text, "Pasame una calle y altura, o una esquina, y te digo qué sucursal te queda más cerca.");
      const at = (extra: SimState) => revalidate(r.decision, buildSnapshot(messages, { ...state, nowMinute: 1, ...extra }, new Date(DEFAULT_BASE)), deps).action;
      assert.deepEqual([at({}), at({ geolocation: undefined })], ["keep", "recalculate"], String(style));
    }
  });
  await test("revisión de Codex: el precio en un pedido con un beneficio de solo mostrador: el aviso va detrás y la decisión sigue valiendo", async () => {
    for (const style of [undefined, "redactado"] as const) {
      const messages = [c(0, "¿Cuánto cuesta el jarabe inventado?")];
      const state: SimState = { replyStyle: style };
      const knowledge = KNOWLEDGE.con_call_center(), deps = { knowledge: knowledge.source, branchNames: knowledge.branchNames };
      const r = await simulate({ messages, script: {}, state }, KNOWLEDGE.con_call_center(), { base: new Date(DEFAULT_BASE) });
      assert.equal(r.decision.reason, "PRICE_TO_PERSON", String(style));
      const withNotice = { ...r.decision, text: `${r.decision.text} El descuento de Club Ficticio vale solo comprando en el mostrador.` };
      const at = (nowMinute: number) => revalidate(withNotice, buildSnapshot(messages, { ...state, nowMinute }, new Date(DEFAULT_BASE)), deps).action;
      // Sigue valiendo en el momento; si el chat cerró, se arma de nuevo.
      assert.deepEqual([at(1), at(60 * 9)], ["keep", "recalculate"], `${style}: ${withNotice.text}`);
    }
  });
  await test("sin el interruptor, nada de esto corre", async () => {
    const r = await simulate({ messages: [c(0, "¿Hacen envíos?")], state: {} }, KNOWLEDGE.con_call_center(), { base: new Date(DEFAULT_BASE) });
    assert.deepEqual([r.decision.reason, "redacted" in r.decision], ["SHIPPING_INFO", false]);
  });

  // ── Prueba del 17/12: feriados ──
  const D17 = "2026-12-17T15:00:00.000Z", OPEN_25 = "El viernes 25 de diciembre, feriado, abren estas sucursales. En CABA: Ámbar y Jazmín, de 9 a 21. En Provincia: Rosal (Pueblo Inventado), de 9 a 13. Las demás están cerradas. Ese día no hay envíos.";
  const holidays = { k: "zonas_feriados", base: D17 };
  await test("qué sucursales abren el feriado: se listan, entienda el modelo el día como lo entienda", async () => {
    for (const [text, kind, days] of [["¿Qué sucursal abre el feriado?", "horarios", ["feriado"]], ["¿Qué sucursales abren el 25?", "horarios", ["otro"]], ["¿Qué sucursales abren el 25 de diciembre?", "horarios", ["feriado"]], ["¿Cuáles abren el 25/12?", "sucursales", []]] as const) {
      const r = await run([c(0, text)], { understand: reads([{ kind, days: [...days] }]), compose: writes(["{f1}", "f1"]), verify: YES }, holidays);
      assert.deepEqual([r.decision.action, r.decision.reason, r.decision.text, tasks(r)], ["reply", "REDACTED", OPEN_25, ["understand", "compose"]], text);
    }
    const january = await run([c(0, "¿Qué sucursales abren el 1/1?")], { understand: reads([{ kind: "horarios", days: ["feriado"] }]), compose: writes(["{f1}", "f1"]), verify: YES }, holidays);
    assert.equal(january.decision.text, "El viernes 1 de enero, feriado, abre TKL Ámbar, de 10 a 20. Las demás están cerradas. Ese día no hay envíos.");
  });
  await test("qué sucursales abren, y falta el dato de una: pasa a una persona", async () => {
    const r = await run([c(0, "¿Qué sucursales abren el 1 de enero?")], { understand: reads([{ kind: "horarios", days: ["otro"] }]) }, { ...holidays, k: "zonas_feriados_falta_una" });
    assert.deepEqual([r.decision.action, r.decision.reason], ["derive", "NO_ENTRY"]);
  });
  await test("una sucursal, un día a más de una semana: la fila de esa fecha", async () => {
    const at = async (text: string, place: string, days: string[]) => (await run([c(0, text)], { understand: reads([{ kind: "horarios", place, days }]), compose: writes(["{f1}", "f1"]), verify: YES }, holidays)).decision;
    for (const days of [["otro"], ["feriado"], []]) assert.equal((await at("¿Ámbar abre el 25 de diciembre?", "Ámbar", days)).text, "El viernes 25 de diciembre, feriado, TKL Ámbar abre de 9 a 21.");
    assert.equal((await at("¿Jazmín abre el 1/1?", "Jazmín", ["otro"])).text, "El viernes 1 de enero, feriado, TKL Jazmín no abre. En CABA sí abre TKL Ámbar, de 10 a 20.");
    assert.equal((await at("¿Ámbar abre el feriado?", "Ámbar", ["feriado"])).text, "El viernes 25 de diciembre, feriado, TKL Ámbar abre de 9 a 21.");
    assert.equal((await at("¿Ámbar abre el 20 de marzo?", "Ámbar", ["otro"])).action, "derive");
    // El modelo entendió mañana y está escrito el 25: no se contesta.
    assert.equal((await at("¿Ámbar abre el 25 de diciembre?", "Ámbar", ["dia_1"])).verification.failedRule, "DAY_CONFLICT");
  });

  await test("un día con horario especial que no es feriado: con su fecha, y sin decir que es feriado", async () => {
    const at = async (text: string, place: string | null, days: string[], base = D17) => (await run([c(0, text)], { understand: reads([{ kind: "horarios", ...(place === null ? {} : { place }), days }]), compose: writes(["{f1}", "f1"]), verify: YES }, { k: "zonas_dia_especial", base })).decision;
    const MONDAY = "2026-12-21T15:00:00.000Z", said = "El jueves 24 de diciembre TKL Ámbar abre de 9 a 13.";
    assert.equal((await at("¿Ámbar abre el 24 de diciembre?", "Ámbar", ["otro"])).text, said);
    assert.equal((await at("¿Ámbar abre en Nochebuena?", "Ámbar", ["dia_3"], MONDAY)).text, said);
    assert.equal((await at("¿A qué hora abre Ámbar el jueves?", "Ámbar", ["dia_3"], MONDAY)).text, said);
    assert.equal((await at("¿Laurel abre el 24?", "Laurel", ["otro"])).text, "El jueves 24 de diciembre TKL Laurel abre de 8 a 20.");
    assert.equal((await at("¿Qué sucursales abren el 24?", null, ["otro"])).text, "El jueves 24 de diciembre abren estas sucursales. En CABA: Ámbar y Jazmín, de 9 a 13. En Provincia: Villa Ficticia y Laurel (Villa Ficticia), de 8 a 20. Las demás están cerradas.");
    // La semana que lo incluye no es la de siempre: pasa a una persona, como con un feriado.
    assert.equal((await at("¿Qué horario tiene Ámbar de lunes a viernes?", "Ámbar", ["semana"], "2026-12-18T15:00:00.000Z")).action, "derive");
  });

  await test("envíos en un día especial: lo dice el código, cuando preguntan por ese día y ese mismo día", async () => {
    const k = "envios_especiales";
    const zones = "Hacemos envíos a domicilio en CABA, Munro y San Miguel.";
    const script = (days: string[]): Script => ({ understand: reads([{ kind: "envios", days }]), compose: writes(["Hacemos envíos a domicilio en {z1}.", "z1"], ["{e1}", "e1"]), verify: YES });
    const r = await run([c(0, "¿Hacen envíos el 24?")], script(["otro"]), { k });
    assert.equal(r.decision.text, `${zones} El jueves 24 de diciembre los envíos se entregan hasta las 14.`);
    assert.equal(r.decision.needsHuman, false, "no queda nada para una persona");
    assert.equal((await run([c(0, "¿Hacen envíos el 26/12?")], script(["otro"]), { k })).decision.text, `${zones} El sábado 26 de diciembre no hay envíos.`);
    // Ese mismo día, sin preguntar por el día.
    assert.equal((await run([c(0, "¿Hacen envíos?")], script([]), { k, base: "2026-12-24T15:00:00.000Z" })).decision.text, `${zones} Hoy, 24 de diciembre, los envíos se entregan hasta las 14.`);
    // Si el modelo no lo pone, no sale.
    const silent = await run([c(0, "¿Hacen envíos el 24?")], { ...script(["otro"]), compose: writes(["Sí, el 24 hacemos envíos a domicilio en {z1}.", "z1"]) }, { k });
    assert.equal(silent.decision.action, "derive");
    // Un día que no está en la hoja: lo confirma una persona, como siempre.
    const other = await run([c(0, "¿Hacen envíos el 23?")], { understand: reads([{ kind: "envios", days: ["otro"] }]), compose: writes(["Hacemos envíos a domicilio en {z1}.", "z1"]), verify: YES }, { k });
    assert.equal(other.decision.needsHuman, true);
    // Sin la hoja, el 24 es un día como cualquier otro.
    const before = await run([c(0, "¿Hacen envíos el 24?")], { understand: reads([{ kind: "envios", days: ["otro"] }]), compose: writes(["Hacemos envíos a domicilio en {z1}.", "z1"]), verify: YES });
    assert.equal(before.decision.needsHuman, true);
    assert.ok(!(before.decision.text ?? "").includes("se entregan"));
  });

  await test("un beneficio junto con otra consulta: el texto del beneficio lo escribe el código y va con lo demás", async () => {
    const k = "beneficios";
    const wallet = "Con Billetera Inventada, los lunes tenés 20% de descuento en medicamentos, sobre el precio de venta al público. Si ese día es feriado, no aplica. Vale solo en el mostrador. No se suma al descuento de la obra social, al descuento por efectivo ni a las promociones.";
    const zones = "Hacemos envíos a domicilio en CABA, Munro y San Miguel.";
    const compose = writes(["Hacemos envíos a domicilio en {z1}.", "z1"], ["{f1}", "f1"]);
    const state = { branchId: null };
    for (const queries of [[{ kind: "envios" }, { kind: "promociones" }], [{ kind: "envios" }]]) {
      const r = await run([c(0, "¿Hacen envíos? ¿Y tienen descuento con Billetera Inventada?")], { understand: reads(queries), compose, verify: YES }, { k, state });
      assert.equal(r.decision.text, `${zones} ${wallet}`, JSON.stringify(queries));
      assert.equal(r.decision.action, "reply");
    }
    // Si el modelo no lo pone, el descuento no sale: lo confirma una persona.
    const silent = await run([c(0, "¿Hacen envíos? ¿Y tienen descuento con Billetera Inventada?")], { understand: reads([{ kind: "envios" }, { kind: "promociones" }]), compose: writes(["Hacemos envíos a domicilio en {z1}.", "z1"]), verify: YES }, { k, state });
    assert.equal(silent.decision.text, `${zones} Lo de las promociones te lo confirma un compañero.`);
    assert.equal(silent.decision.needsHuman, true);
    // Y si el modelo escribe el descuento por su cuenta, tampoco.
    const own = await run([c(0, "¿Hacen envíos? ¿Y tienen descuento con Billetera Inventada?")], { understand: reads([{ kind: "envios" }, { kind: "promociones" }]), compose: writes(["Hacemos envíos a domicilio en {z1}.", "z1"], ["Con Billetera Inventada tenés 20% los lunes.", "f1"]), verify: YES }, { k, state });
    assert.equal(own.decision.action, "derive");
  });

  await test("un beneficio que cambia con la sucursal, junto con otra consulta: va el de la sucursal que nombra, no el de la conversación", async () => {
    const compose = writes(["Hacemos envíos a domicilio en {z1}.", "z1"], ["{f1}", "f1"]);
    const ask = (text: string) => run([c(0, text)], { understand: reads([{ kind: "envios" }, { kind: "promociones" }]), compose, verify: YES }, { k: "beneficios", state: { branchId: "s-jazmin" } });
    const named = await ask("¿Hacen envíos? ¿Y qué descuento hay por pago en efectivo en Ámbar?");
    assert.ok(named.decision.text?.includes("en TKL Ámbar tenés 21%") && !named.decision.text.includes("15%"), String(named.decision.text));
    const own = await ask("¿Hacen envíos? ¿Y qué descuento hay por pago en efectivo?");
    assert.ok(own.decision.text?.includes("en TKL Jazmín tenés 15%"), String(own.decision.text));
    // Con dos sucursales nombradas no hay un texto solo: el descuento no sale.
    const two = await ask("¿Hacen envíos? ¿Y qué descuento hay por pago en efectivo en Ámbar y en Rosal?");
    assert.ok(!/\d+%/.test(two.decision.text ?? ""), String(two.decision.text));
  });

  console.log(`\nredacted: ${passed} ok, ${failures.length} fail`);
  if (failures.length > 0) process.exit(1);
})();
