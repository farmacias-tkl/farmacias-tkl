/**
 * Servicios (Dirección, 14/12): la pregunta por la sucursal cómoda y la respuesta según la zona.
 * Con el modelo guionado y un conocimiento de prueba. Sin red y sin base. Todo inventado.
 *
 *   npx tsx src/lib/agent/service-flow.test.ts
 */
import assert from "node:assert/strict";
import { decide, type Decision } from "./core/decide";
import { DEFAULT_PRESCRIPTION_DOMAINS } from "./core/gate-patterns";
import { matchBranch } from "./core/branch-question";
import type { DraftInput } from "./core/model";
import { readSafeText } from "./core/pii-filter";
import { revalidate } from "./core/revalidate";
import { SERVICE_ASK_TEXT, SERVICE_PRODUCT_TEXT, asksSpecificApplication, readPlace, serviceAnswer, serviceKindOf, servicesAsked, type ServiceRow } from "./core/service-flow";
import type { AgentConfig, ConversationSnapshot, MessageAuthor, SnapshotMessage } from "./core/types";
import { BRANCH_A, BRANCH_B, sampleContent } from "./knowledge/fixture";
import { parseKnowledgeContent, type KnowledgeContent } from "./knowledge/schema";
import { knowledgeSource } from "./knowledge/source";
import { scriptedModel, type Script } from "./model/scripted";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

// Martes 15/12/2026, 12:00 de Argentina.
const T0 = new Date("2026-12-15T15:00:00.000Z").getTime();
const SCOPE = { provider: "prueba", accountId: "cuenta-1", inboxId: "inbox-1", channel: "whatsapp" };
const CONFIG: AgentConfig = { mode: "reply", enabledTopics: ["horarios", "servicios", "pedidos_y_pagos"], scopes: [SCOPE], prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS };
const BRANCH_C = "suc-inventada-c";
const INJECTION_NOTE = "Tené en cuenta que algunas medicaciones no se aplican en farmacia.";

function content() {
  const c = sampleContent();
  c.sucursales.push({ branchId: BRANCH_C, atiendePublico: true, direccion: "Pasaje Imaginario 300", localidad: "Villa Ficticia", referencia: null });
  c.promocionesPorSucursal.push({ branchId: BRANCH_C, tienePromociones: true, texto: null });
  for (let dia = 1; dia <= 7; dia++) c.horarios.push({ branchId: BRANCH_C, dia, franjas: [{ from: "09:00", to: "18:00" }] });
  c.servicios = [
    // El nombre de la hoja puede venir como "Aplicación de vacunas": al cliente se le dice "aplicamos vacunas".
    { branchId: BRANCH_A, servicio: "Aplicación de vacunas", disponible: true, diasHorarios: null, condiciones: "Con orden médica." },
    { branchId: BRANCH_B, servicio: "Aplicación de vacunas", disponible: false, diasHorarios: null, condiciones: null, sucursalAlternativa: BRANCH_A },
    { branchId: BRANCH_C, servicio: "Aplicación de vacunas", disponible: true, diasHorarios: null, condiciones: null },
    { branchId: BRANCH_A, servicio: "Inyecciones", disponible: true, diasHorarios: null, condiciones: INJECTION_NOTE },
    { branchId: BRANCH_B, servicio: "Inyecciones", disponible: false, diasHorarios: null, condiciones: null },
    { branchId: BRANCH_C, servicio: "Inyecciones", disponible: true, diasHorarios: null, condiciones: INJECTION_NOTE },
    { branchId: BRANCH_A, servicio: "Toma de presión", disponible: true, diasHorarios: "En el horario de la sucursal", condiciones: null },
    { branchId: BRANCH_B, servicio: "Toma de presión", disponible: true, diasHorarios: null, condiciones: null },
  ];
  return c;
}
const KNOWLEDGE = knowledgeSource(content(), 7);
const NAMES = { [BRANCH_A]: "Inventada A", [BRANCH_B]: "Inventada B", [BRANCH_C]: "Inventada C" };
const SERVICES: Script = { classify: { value: { topic: "servicios", intent: "consulta", clear: true } } };
const OTHER: Script = { classify: { value: { topic: null, intent: "otro", clear: false } } };

function conversation(o: Partial<ConversationSnapshot> = {}, knowledge = KNOWLEDGE) {
  const messages: SnapshotMessage[] = [];
  let minute = 0;
  let calls = 0;
  const add = (author: MessageAuthor, text: string) => { minute += 1; messages.push({ id: `m${messages.length + 1}`, author, isInternalNote: false, at: new Date(T0 + minute * 60_000), text, attachment: null }); };
  const snap = (): ConversationSnapshot => ({
    ref: { ...SCOPE, conversationId: "conv-1" }, status: "open", assignee: { kind: "none" }, labels: [], messages: [...messages], triggerMessageId: messages[messages.length - 1].id,
    segmentStartAt: new Date(T0 - 600 * 60_000), pending: { unconfirmedAgentSend: false, errorFlagged: false }, masterSwitch: true, config: CONFIG, branchId: null, orderMode: null,
    ...o, now: new Date(T0 + (minute + 0.5) * 60_000),
  });
  return {
    add, snap,
    calls: () => calls,
    say: async (text: string, script: Script = SERVICES): Promise<Decision> => {
      add("customer", text);
      const model = scriptedModel(script);
      const d = await decide(snap(), { model, knowledge, branchNames: NAMES });
      calls = model.calls.length;
      if ((d.action === "reply" || d.action === "derive") && d.text !== null) add("agent", d.text);
      return d;
    },
  };
}
const short = (d: Decision) => `${d.action}:${d.reason}`;
/** La misma conversación, reabierta después de todo lo anterior, con un mensaje nuevo. */
async function decideAfterReopen(t: ReturnType<typeof conversation>, text: string): Promise<Decision> {
  const last = t.snap().messages.at(-1)!.at as Date;
  t.add("customer", text);
  return decide({ ...t.snap(), segmentStartAt: new Date(last.getTime() + 30_000) }, { model: scriptedModel(SERVICES), knowledge: KNOWLEDGE, branchNames: NAMES });
}
const A_ADDRESS = "TKL Inventada A queda en Calle Inventada 100, Ciudad Inventada.";
const A_HOURS = "Hoy TKL Inventada A abre de 8 a 20.";

/** Pregunta por el servicio sin sucursal, y contesta la pregunta del agente. */
async function askThenAnswer(query: string, answer: string) {
  const t = conversation();
  const asked = await t.say(query);
  assert.deepEqual([short(asked), asked.text, asked.template, asked.topic], ["reply:BRANCH_ASKED", SERVICE_ASK_TEXT, "ASK_SERVICE_BRANCH", "servicios"], query);
  // La respuesta la lee el código: no se llama al modelo.
  const d = await t.say(answer, {});
  return { d, t };
}

test("servicios sin sucursal: pregunta una vez qué sucursal le queda cómoda, con el texto fijo; los demás temas siguen con la pregunta de siempre", async () => {
  assert.equal(SERVICE_ASK_TEXT, "¿Qué sucursal te queda más cómoda para pasar?");
  for (const query of ["¿Aplican vacunas?", "hola, ¿colocan inyecciones?", "¿toman la presión?"]) {
    const d = await conversation().say(query);
    assert.deepEqual([short(d), d.text, d.needsHuman], ["reply:BRANCH_ASKED", SERVICE_ASK_TEXT, false], query);
  }
  const hours = await conversation().say("¿a qué hora cierran?", { classify: { value: { topic: "horarios", intent: "consulta", clear: true } } });
  assert.ok(hours.text?.startsWith("¿Por qué sucursal consultás?"), String(hours.text));
});

test("'cualquiera', 'me da igual', 'la que sea': todas las sucursales que tienen el servicio, en el horario de cada sucursal", async () => {
  for (const answer of ["cualquiera", "me da igual", "la que sea", "Es lo mismo, cualquiera me sirve"]) {
    const { d, t } = await askThenAnswer("¿Aplican vacunas?", answer);
    assert.deepEqual([short(d), d.text, d.template, d.topic, t.calls()],
      ["reply:ANSWERED_BY_CODE", "Aplicamos vacunas en TKL Inventada A y TKL Inventada C, en el horario de cada sucursal. Con orden médica.", "SERVICE", "servicios", 1], answer);
  }
});

test("un barrio o localidad con sucursales: las de esa zona que tienen el servicio, con dirección y horario de hoy, sin preguntar cuál", async () => {
  let r = await askThenAnswer("¿toman la presión?", "vivo en Ciudad Inventada");
  assert.equal(r.d.text, `Tomamos la presión en TKL Inventada A y TKL Inventada B. ${A_ADDRESS} ${A_HOURS} TKL Inventada B queda en Avenida Ficticia 200, Ciudad Inventada. Hoy TKL Inventada B abre de 9 a 13.`);
  assert.deepEqual([short(r.d), Object.keys(r.d.usedBranchNames).sort()], ["reply:ANSWERED_BY_CODE", [BRANCH_A, BRANCH_B]]);
  // De las dos de la zona, solo una lo tiene.
  r = await askThenAnswer("¿Aplican vacunas?", "estoy en ciudad inventada");
  assert.equal(r.d.text, `Aplicamos vacunas en TKL Inventada A. ${A_ADDRESS} ${A_HOURS} Con orden médica.`);
  r = await askThenAnswer("¿Aplican inyecciones?", "por Villa Ficticia");
  assert.equal(r.d.text, `Aplicamos inyecciones en TKL Inventada C. TKL Inventada C queda en Pasaje Imaginario 300, Villa Ficticia. Hoy TKL Inventada C abre de 9 a 18. ${INJECTION_NOTE}`);
});

test("una sucursal con el servicio: sí, y el horario de hoy de esa sucursal", async () => {
  let r = await askThenAnswer("¿Aplican vacunas?", "la Inventada C");
  assert.equal(r.d.text, "Sí, en TKL Inventada C aplicamos vacunas. Hoy TKL Inventada C abre de 9 a 18.");
  assert.ok(r.d.usedKeys.some((k) => k.startsWith("horarios/")), r.d.usedKeys.join());
  r = await askThenAnswer("¿me pueden tomar la presión?", "en inventada a");
  assert.equal(r.d.text, `Sí, en TKL Inventada A tomamos la presión. ${A_HOURS}`);
  // Con la sucursal ya sabida no hay pregunta, y las condiciones van al final, tal cual.
  const known = await conversation({ branchId: BRANCH_A }).say("¿Aplican inyecciones?");
  assert.deepEqual([short(known), known.text], ["reply:ANSWERED_BY_CODE", `Sí, en TKL Inventada A aplicamos inyecciones. ${A_HOURS} ${INJECTION_NOTE}`]);
  // Si la consulta ya nombra la sucursal, tampoco.
  const named = await conversation().say("¿Aplican vacunas en la Inventada C?");
  assert.equal(named.text, "Sí, en TKL Inventada C aplicamos vacunas. Hoy TKL Inventada C abre de 9 a 18.");
});

test("una sucursal sin el servicio: lo dice y recomienda la alternativa de la planilla; sin alternativa, lista las que lo tienen", async () => {
  let r = await askThenAnswer("¿Aplican vacunas?", "Inventada B");
  assert.equal(r.d.text, "En TKL Inventada B no aplicamos vacunas. Te recomendamos TKL Inventada A, en Calle Inventada 100 (Ciudad Inventada). Hoy abre de 8 a 20. Con orden médica.");
  r = await askThenAnswer("¿Aplican inyecciones?", "Inventada B");
  assert.equal(r.d.text, `En TKL Inventada B no aplicamos inyecciones. Sí en TKL Inventada A y TKL Inventada C, en el horario de cada sucursal. ${INJECTION_NOTE}`);
  // Una sucursal de la que no hay fila para ese servicio: no se afirma nada.
  r = await askThenAnswer("¿toman la presión?", "Inventada C");
  assert.deepEqual([r.d.action, r.d.text], ["derive", null]);
});

test("un barrio o localidad sin sucursal: todas las que tienen el servicio", async () => {
  for (const answer of ["vivo en Barrio Imaginario", "Barrio Imaginario", "soy de la zona de Pueblo Falso"]) {
    const { d } = await askThenAnswer("¿Aplican inyecciones?", answer);
    assert.equal(d.text, `Aplicamos inyecciones en TKL Inventada A y TKL Inventada C, en el horario de cada sucursal. ${INJECTION_NOTE}`, answer);
  }
});

test("algo que no identifica nada: pasa a una persona, y no se pregunta de nuevo", async () => {
  // Si en vez de la sucursal pregunta un precio, pasa a una persona con el texto del precio (Probar 17/12).
  const price = await askThenAnswer("¿Aplican vacunas?", "la otra no, mejor decime los precios de todo");
  assert.deepEqual([price.d.action, price.d.reason, price.d.needsHuman, price.d.text], ["reply", "PRICE_TO_PERSON", true, "Un compañero te confirma el precio."]);
  for (const answer of ["no sé, ¿ustedes qué me recomiendan para la tos?", "mmm la verdad que ni idea"]) {
    const { d } = await askThenAnswer("¿Aplican vacunas?", answer);
    assert.deepEqual([d.action, d.text], ["derive", null], answer);
  }
  // La pregunta va una vez por conversación.
  const { t } = await askThenAnswer("¿Aplican vacunas?", "cualquiera");
  const again = await t.say("¿y toman la presión?");
  assert.notEqual(again.text, SERVICE_ASK_TEXT);
});

test("un medicamento o producto puntual para aplicar: texto fijo y pasa a una persona", async () => {
  assert.equal(SERVICE_PRODUCT_TEXT, "Un compañero del equipo te confirma en breve.");
  for (const [query, script] of [["¿me aplican Analgésico Inventado 400?", SERVICES], ["lo compré en otro lado, ¿me lo aplican?", OTHER], ["Tengo la ampolla, ¿me la colocan ahí?", SERVICES]] as const) {
    const d = await conversation().say(query, script);
    assert.deepEqual([short(d), d.text, d.needsHuman, d.topic], ["derive:SERVICE_PRODUCT_ASKED", SERVICE_PRODUCT_TEXT, true, "servicios"], query);
  }
  // Una vez: si insiste con lo mismo, pasa a una persona sin repetir el texto.
  const t = conversation();
  await t.say("¿me aplican Analgésico Inventado 400?");
  const again = await t.say("¿me lo aplican o no?");
  assert.deepEqual([again.action, again.text], ["derive", null]);
  // En "solo sugerir" no se le escribe al cliente.
  const suggest = await conversation({ config: { ...CONFIG, mode: "suggest" } }).say("lo compré en otro lado, ¿me lo aplican?");
  assert.deepEqual([suggest.action, suggest.text], ["derive", null]);
  // La consulta general por el servicio no es un producto puntual.
  for (const general of ["¿Aplican vacunas?", "¿aplican inyecciones los sábados?", "¿me aplican la vacuna?", "¿aplican en Villa Ficticia?"]) assert.equal(asksSpecificApplication(general, true), false, general);
});

test("sin el tema habilitado la pregunta queda como sugerencia y no se le escribe al cliente; y la respuesta se revalida con el horario de ese momento", async () => {
  const off = await conversation({ config: { ...CONFIG, enabledTopics: ["horarios"] } }).say("¿Aplican vacunas?");
  assert.deepEqual([off.action, off.text], ["suggest", SERVICE_ASK_TEXT]);
  const none = await conversation({ config: { ...CONFIG, mode: "off" } }).say("¿Aplican vacunas?");
  assert.equal(none.text, null);
  const t = conversation();
  await t.say("¿Aplican vacunas?");
  const d = await t.say("Inventada C", {});
  const s = t.snap();
  const before = { ...s, messages: s.messages.slice(0, -1), triggerMessageId: s.messages[s.messages.length - 2].id };
  assert.equal(revalidate(d, before, { knowledge: KNOWLEDGE, branchNames: NAMES }).action, "keep");
  // Pasó la hora de cierre de esa sucursal (18): "hoy abre de 9 a 18" ya no se manda igual.
  assert.notEqual(revalidate(d, { ...before, now: new Date(T0 + 7 * 3_600_000) }, { knowledge: KNOWLEDGE, branchNames: NAMES }).action, "keep");
});

test("qué servicio pregunta y qué lugar nombra", () => {
  const rows: ServiceRow[] = KNOWLEDGE.services!();
  assert.equal(servicesAsked("¿aplican la vacuna antigripal?", rows)?.services[0].kind, "vacunas");
  assert.equal(servicesAsked("necesito un inyectable", rows)?.services[0].kind, "inyecciones");
  assert.equal(servicesAsked("control de presion", rows)?.services[0].kind, "presion");
  // Dos servicios en la misma consulta, o ninguno: no se elige.
  assert.equal(servicesAsked("¿aplican vacunas e inyecciones?", rows)?.services.length, 2);
  assert.equal(servicesAsked("¿qué servicios tienen?", rows), null);
  const branches = [{ id: BRANCH_A, name: "Inventada A", locality: "Ciudad Inventada" }, { id: BRANCH_B, name: "Inventada B", locality: "Ciudad Inventada" }, { id: BRANCH_C, name: "Inventada C", locality: "Villa Ficticia" }];
  assert.deepEqual(readPlace("cualquiera", branches, true), { kind: "any" });
  assert.deepEqual(readPlace("la de Villa Ficticia", branches, true), { kind: "branches", ids: [BRANCH_C], by: "zone" });
  assert.deepEqual(readPlace("Inventada B", branches, true), { kind: "branches", ids: [BRANCH_B], by: "name" });
  assert.deepEqual(readPlace("vivo en Pueblo Falso", branches, true), { kind: "elsewhere" });
  assert.deepEqual(readPlace("gracias", branches, true), { kind: "none" });
  // En la consulta original solo vale una sucursal o una zona nombradas.
  assert.deepEqual(readPlace("¿aplican vacunas?", branches, false), { kind: "none" });
});

test("una sucursal que se llama como una localidad con varias no se elige sola: es la zona; y una zona con muchas sucursales va sin el detalle de cada una", () => {
  const ids = ["suc-1", "suc-2", "suc-3", "suc-4", "suc-5", "suc-6", "suc-7", "suc-8"];
  const branches = [{ id: "suc-villa", name: "Villa Ficticia", locality: "Villa Ficticia" }, { id: "suc-otra", name: "Pasaje", locality: "Villa Ficticia" },
    ...ids.map((id, i) => ({ id, name: `Inventada ${i + 1}`, locality: "Ciudad Inventada" }))];
  assert.deepEqual(readPlace("estoy en Villa Ficticia", branches, true), { kind: "branches", ids: ["suc-otra", "suc-villa"], by: "zone" });
  assert.deepEqual(readPlace("Pasaje", branches, true), { kind: "branches", ids: ["suc-otra"], by: "name" });
  const rows: ServiceRow[] = branches.map((b) => ({ key: `servicios/${b.id}/x`, branchId: b.id, service: "Aplicación de inyecciones", available: true, conditions: INJECTION_NOTE, alternativeBranchId: null }));
  const service = servicesAsked("¿aplican inyecciones?", rows)!;
  const day = { when: "today" as const, dayName: "martes", holiday: false, ranges: [{ from: "08:00", to: "20:00" }] };
  const input = { ...service, allKnown: false, branches, address: () => ({ address: "Avenida Imaginaria Larguísima 12345", locality: "Ciudad Inventada" }), hoursToday: (id: string) => ({ key: `horarios/${id}/2`, day }), maxChars: 600 };
  const zone = serviceAnswer({ ...input, place: readPlace("vivo en Ciudad Inventada", branches, true) as never })!;
  // Ocho sucursales con dirección y horario no entran en un mensaje: van los nombres, en el horario de cada una.
  assert.equal(zone.text, `Aplicamos inyecciones en TKL Inventada 1, TKL Inventada 2, TKL Inventada 3, TKL Inventada 4, TKL Inventada 5, TKL Inventada 6, TKL Inventada 7 y TKL Inventada 8, en el horario de cada sucursal. ${INJECTION_NOTE}`);
  assert.ok(zone.text.length <= 600);
  const two = serviceAnswer({ ...input, place: readPlace("vivo en Villa Ficticia", branches, true) as never })!;
  assert.ok(two.text.startsWith("Aplicamos inyecciones en TKL Pasaje y TKL Villa Ficticia. TKL Pasaje queda en"), two.text);
});

// ── Ajustes del 15/12: la sucursal ya elegida, la consulta general y los barrios cercanos ──

test("segunda consulta: con la sucursal ya elegida para un servicio, otra consulta de servicios la usa, sin preguntar ni derivar", async () => {
  const t = conversation();
  await t.say("¿Aplican vacunas?");
  await t.say("Inventada A", {});
  const second = await t.say("¿Y toman la presión?");
  assert.deepEqual([short(second), second.text], ["reply:ANSWERED_BY_CODE", `Sí, en TKL Inventada A tomamos la presión. ${A_HOURS}`]);
  // Lo mismo si había dicho "cualquiera" o una zona: vale el lugar que dijo.
  const any = conversation();
  await any.say("¿Aplican vacunas?");
  await any.say("cualquiera", {});
  assert.equal((await any.say("¿y colocan inyecciones?")).text, `Aplicamos inyecciones en TKL Inventada A y TKL Inventada C, en el horario de cada sucursal. ${INJECTION_NOTE}`);
  // Si nombra otra en la consulta nueva, gana esa.
  const other = conversation();
  await other.say("¿Aplican vacunas?");
  await other.say("Inventada A", {});
  assert.ok((await other.say("¿y toman la presión en Inventada B?")).text?.startsWith("Sí, en TKL Inventada B tomamos la presión."));
  // Lo elegido en un tramo anterior no vale para el de ahora.
  const old = conversation();
  await old.say("¿Aplican vacunas?");
  await old.say("Inventada A", {});
  const later = await decideAfterReopen(old, "¿y toman la presión?");
  assert.notEqual(later.template, "SERVICE");
});

test("'¿qué servicios tienen?': la respuesta general lleva al final las condiciones de la hoja de los servicios que nombra, por código", async () => {
  const cites = (...names: string[]) => (input: DraftInput) => ({ text: "En TKL Inventada A tenemos esos servicios.", citations: input.entries.filter((e) => names.some((n) => readSafeText(e.fields.servicio).includes(n))).map((e) => e.key) });
  const script = (...names: string[]): Script => ({ ...SERVICES, draft: cites(...names), verify: { value: { supported: true } } });
  const one = await conversation({ branchId: BRANCH_A }).say("¿Qué servicios tienen?", script("Inyecciones"));
  assert.deepEqual([short(one), one.text], ["reply:ANSWERED", `En TKL Inventada A tenemos esos servicios. ${INJECTION_NOTE}`]);
  const two = await conversation({ branchId: BRANCH_A }).say("¿Qué servicios tienen?", script("vacunas", "Inyecciones", "presión"));
  assert.equal(two.text, `En TKL Inventada A tenemos esos servicios. Vacunas: Con orden médica. Inyecciones: ${INJECTION_NOTE}`);
  // Sin condiciones cargadas no se agrega nada.
  const none = await conversation({ branchId: BRANCH_A }).say("¿Qué servicios tienen?", script("presión"));
  assert.equal(none.text, "En TKL Inventada A tenemos esos servicios.");
});

test("barrios cercanos: la zona se reconoce por la localidad y también por los barrios de la hoja; un barrio de varias sucursales las nombra a todas", async () => {
  const c = content();
  c.sucursales = c.sucursales.map((s) => (s.branchId === BRANCH_A ? { ...s, barriosCercanos: ["Barrio Imaginario", "Loma Falsa"] } : s.branchId === BRANCH_C ? { ...s, barriosCercanos: ["Barrio Imaginario"] } : s));
  assert.equal(parseKnowledgeContent(c).ok, true);
  const knowledge = knowledgeSource(c, 7);
  const shared = conversation({}, knowledge);
  await shared.say("¿Aplican vacunas?");
  const both = await shared.say("vivo en Barrio Imaginario", {});
  assert.ok(both.text?.startsWith(`Aplicamos vacunas en TKL Inventada A y TKL Inventada C. ${A_ADDRESS} ${A_HOURS} TKL Inventada C queda en`), String(both.text));
  // Sin acentos y con una letra cambiada.
  const single = conversation({}, knowledge);
  await single.say("¿Aplican vacunas?");
  assert.equal((await single.say("estoy por loma falza", {})).text, `Aplicamos vacunas en TKL Inventada A. ${A_ADDRESS} ${A_HOURS} Con orden médica.`);
  // El reconocimiento es el de siempre: también lo ve la pregunta por la sucursal de los demás temas.
  const branches = [{ id: BRANCH_A, name: "Inventada A", locality: "Ciudad Inventada", neighborhoods: ["Loma Falsa"] }, { id: BRANCH_B, name: "Inventada B", locality: "Ciudad Inventada" }];
  assert.deepEqual(matchBranch("la de loma falsa", branches), { kind: "one", id: BRANCH_A });
  assert.deepEqual(matchBranch("loma falsa", branches, true), { kind: "none" });
});

// ── Revisión ────────────────────────────────────────────────────────────────────────────

const BRANCHES = [{ id: BRANCH_A, name: "Inventada A", locality: "Ciudad Inventada" }, { id: BRANCH_B, name: "Inventada B", locality: "Ciudad Inventada" }, { id: BRANCH_C, name: "Inventada C", locality: "Villa Ficticia" }];

test("revisión: la respuesta tiene que ser solo un lugar; algo corto que no lo es, otra pregunta o una exclusión pasan a una persona", () => {
  for (const text of ["Me ahogo", "Me cobraron doble", "Quedó abonado", "Inventada A, ¿cuánto cuesta?", "Inventada A, ¿es seguro si soy alérgica?", "Inventada A porque tengo un problema con otra compra", "Cualquiera menos Inventada A"]) {
    assert.deepEqual(readPlace(text, BRANCHES, true), { kind: "none" }, text);
  }
  assert.deepEqual(readPlace("No tengo preferencia", BRANCHES, true), { kind: "any" });
  assert.deepEqual(readPlace("la Inventada A por favor, gracias", BRANCHES, true), { kind: "branches", ids: [BRANCH_A], by: "name" });
  assert.deepEqual(readPlace("me queda cerca la de Villa Ficticia", BRANCHES, true), { kind: "branches", ids: [BRANCH_C], by: "zone" });
  assert.deepEqual(readPlace("Pueblo Falso", BRANCHES, true), { kind: "elsewhere" });
});

test("revisión: qué es un producto puntual y qué servicio nombra la hoja", () => {
  for (const text of ["¿Aplican la vacuna antigripal?", "¿Ponen la inyección de Producto Ficticio?", "¿aplican vacunas contra la gripe?"]) assert.equal(asksSpecificApplication(text, true), true, text);
  for (const text of ["¿aplican vacunas de lunes a viernes?", "¿aplican inyecciones hoy?", "¿colocan inyecciones en Villa Ficticia?"]) assert.equal(asksSpecificApplication(text, true), false, text);
  // Una compra que no habla de aplicar nada no es de servicios.
  assert.equal(asksSpecificApplication("Lo compré por internet, ¿cómo lo cambio?", false), false);
  assert.deepEqual(["Aplicación de vacunas", "Vacunas.", "Vacunación", "Venta de vacunas", "Aplicación de inyecciones", "Toma de presión", "Control de presión arterial", "Sistema de puntos"].map(serviceKindOf),
    ["vacunas", "vacunas", "vacunas", null, "inyecciones", "presion", "presion", null]);
  const rows = KNOWLEDGE.services!();
  assert.equal(servicesAsked("¿Me dan copia del carnet de vacunación?", rows), null);
  assert.equal(servicesAsked("¿Miden la tensión arterial?", rows)?.services[0].kind, "presion");
});

test("revisión: la sucursal que nombra el cliente le gana a la de la etiqueta; otro día, un pago al lado o un tramo anterior no se contestan con el servicio", async () => {
  const named = await conversation({ branchId: BRANCH_A }).say("¿Aplican vacunas en Inventada B?");
  assert.ok(named.text?.startsWith("En TKL Inventada B no aplicamos vacunas."), String(named.text));
  const sunday = await conversation({ branchId: BRANCH_A }).say("¿Aplican vacunas los domingos?");
  assert.deepEqual([sunday.action, sunday.text], ["derive", null]);
  const paid = await conversation({ branchId: BRANCH_A }).say("Ya pagué. ¿Toman la presión?");
  assert.equal(paid.needsHuman, true);
  assert.notEqual(paid.template, "SERVICE");
  // La consulta por vacunas quedó en el tramo anterior.
  const t = conversation({ branchId: BRANCH_A, segmentStartAt: new Date(T0 + 90_000) });
  t.add("customer", "¿Aplican vacunas?");
  const reopened = await t.say("¿Hacen perforación de orejas?", { classify: { value: { topic: "servicios", intent: "consulta", clear: true } }, draft: { failure: "error" } });
  assert.notEqual(reopened.template, "SERVICE");
});

test("revisión: el aviso del producto puntual deja la conversación para una persona aunque se decida otra vez sin mensaje nuevo", async () => {
  const t = conversation();
  const first = await t.say("¿me aplican Analgésico Inventado 400?");
  assert.equal(first.text, SERVICE_PRODUCT_TEXT);
  const again = await decide(t.snap(), { model: scriptedModel(SERVICES), knowledge: KNOWLEDGE, branchNames: NAMES });
  assert.deepEqual([again.action, again.text, again.needsHuman], ["derive", null, true]);
});

test("revisión: unas condiciones con forma de dato personal no salen; si difieren entre sucursales, cada una va con la suya; y sin fila no se dice que no", async () => {
  const c = content();
  c.servicios[3].condiciones = "Mi domicilio es Calle Ficticia 12, piso 2.";
  const d = await conversation({ branchId: BRANCH_A }, knowledgeSource(c, 7)).say("¿Aplican inyecciones?");
  assert.deepEqual([d.action, d.text], ["derive", null]);
  const row = (branchId: string, available: boolean, conditions: string | null): ServiceRow => ({ key: `servicios/${branchId}/x`, branchId, service: "Aplicación de vacunas", available, conditions, alternativeBranchId: null });
  const base = { branches: BRANCHES, allKnown: true, address: () => null, hoursToday: () => null };
  const differ = serviceAnswer({ ...base, ...servicesAsked("vacunas", [row(BRANCH_A, true, "Con turno."), row(BRANCH_C, true, "Sin turno.")])!, place: { kind: "any" } })!;
  assert.equal(differ.text, "Aplicamos vacunas en TKL Inventada A y TKL Inventada C, en el horario de cada sucursal. En TKL Inventada A: Con turno. En TKL Inventada C: Sin turno.");
  // De las dos de la zona, una dice que no y de la otra no hay fila: no se afirma que en la zona no se aplica.
  const unknown = serviceAnswer({ ...base, ...servicesAsked("vacunas", [row(BRANCH_A, false, null), row(BRANCH_C, true, null)])!, place: { kind: "branches", ids: [BRANCH_A, BRANCH_B], by: "zone" } })!;
  assert.equal(unknown.text, "Aplicamos vacunas en TKL Inventada C, en el horario de cada sucursal.");
  const none = serviceAnswer({ ...base, ...servicesAsked("vacunas", [row(BRANCH_A, false, null), row(BRANCH_B, false, null), row(BRANCH_C, true, null)])!, place: { kind: "branches", ids: [BRANCH_A, BRANCH_B], by: "zone" } })!;
  assert.equal(none.text, "En esa zona no aplicamos vacunas. Sí en TKL Inventada C, en el horario de cada sucursal.");
});

test("revisión: un servicio con días y horarios propios en la hoja no se contesta con el horario de la sucursal; 'en el horario de la sucursal' sí", async () => {
  const own = content();
  own.servicios[0].diasHorarios = "Solo los lunes por la mañana";
  const d = await conversation({ branchId: BRANCH_A }, knowledgeSource(own, 7)).say("¿Aplican vacunas?");
  assert.deepEqual([d.action, d.text, d.needsHuman], ["derive", null, true]);
  const any = conversation({}, knowledgeSource(own, 7));
  await any.say("¿Aplican vacunas?");
  assert.deepEqual([(await any.say("cualquiera")).action], ["derive"]);
  const same = content();
  for (const row of same.servicios) row.diasHorarios = "En el horario de la sucursal";
  const ok = await conversation({ branchId: BRANCH_A }, knowledgeSource(same, 7)).say("¿Aplican vacunas?");
  assert.equal(ok.text, `Sí, en TKL Inventada A aplicamos vacunas. ${A_HOURS} Con orden médica.`);
});

test("planilla: 'Vacunas.' y 'Aplicación de vacunas' son el mismo servicio para la alternativa", () => {
  const c = content();
  c.servicios = c.servicios.map((s) => (s.branchId === BRANCH_A && s.servicio === "Aplicación de vacunas" ? { ...s, servicio: "Vacunas." } : s));
  assert.equal(parseKnowledgeContent(c).ok, true);
});

test("planilla: la sucursal alternativa va solo con disponible = no, y tiene que ser una sucursal con ese servicio disponible", () => {
  const errors = (change: (c: KnowledgeContent) => void) => { const c = content(); change(c); const r = parseKnowledgeContent(c); return r.ok ? "" : r.errors.join(" | "); };
  assert.equal(errors(() => {}), "");
  assert.match(errors((c) => { c.servicios[0].sucursalAlternativa = BRANCH_C; }), /servicios\.0\.sucursalAlternativa/);
  // La alternativa no tiene ese servicio disponible, no tiene fila, es la misma sucursal o no existe.
  assert.match(errors((c) => { c.servicios[4].sucursalAlternativa = BRANCH_B; }), /servicios\.4\.sucursalAlternativa/);
  assert.match(errors((c) => { c.servicios.push({ branchId: BRANCH_C, servicio: "Toma de presión", disponible: false, diasHorarios: null, condiciones: null, sucursalAlternativa: "suc-no-existe" }); }), /sucursalAlternativa/);
  assert.match(errors((c) => { c.servicios[1].sucursalAlternativa = BRANCH_B; }), /servicios\.1\.sucursalAlternativa/);
  assert.equal(errors((c) => { c.servicios[4].sucursalAlternativa = BRANCH_C; }), "");
});

Promise.all(pending).then(() => {
  console.log(`\nservice-flow: ${passed} ok, ${failures.length} fail`);
  if (failures.length > 0) process.exit(1);
});
