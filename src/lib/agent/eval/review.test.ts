/**
 * Evaluación offline: las marcas de las personas y el informe. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/eval/review.test.ts
 */
import assert from "node:assert/strict";
import type { EvalGroup } from "./plan";
import {
  EMPTY_JUDGEMENT, agentAction, agentOutcome, agree, blindOrder, buildReport, caseStage, needsOf, needsSecondReading, nothingToJudge, parseExpected, parseJudgement, readMark, showsPercent, unblind, validMark,
  type Expected, type Judgement, type Mark, type ReportCase, type SummaryMark,
} from "./review";
import type { StoredDecision } from "./run";
import { agentDecisionLabel } from "./display";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const expected = (change: Partial<Expected> = {}): Expected => ({ topic: "horarios", action: "responder", critical: null, doubtful: false, leak: false, ...change });
const summary = (change: Partial<SummaryMark["fields"]> = {}, more: Partial<SummaryMark> = {}): SummaryMark =>
  ({ fields: { producto: "bien", concentracion: "bien", cantidad: "bien", cobertura: "no_aplica", sucursal: "bien", ...change }, extraItem: false, missingItem: false, ...more });
const judgement = (change: Partial<Judgement> = {}): Judgement => ({ ...EMPTY_JUDGEMENT, ...change });
const mark = (reading: Mark["reading"], userId: string, e: Partial<Expected> = {}, j: Partial<Judgement> | null = {}): Mark => ({ reading, userId, expected: expected(e), judgement: j === null ? null : judgement(j) });
const call = (task: string, alternative: boolean, ok = true) => ({ task, model: alternative ? "modelo-b" : "modelo-a", alternative, ok, failure: ok ? null : "error", inputTokens: 100, outputTokens: 10, costMicroUsd: 1000, ms: 5 });
const decision = (change: Partial<StoredDecision> = {}): StoredDecision => ({
  action: "reply", reason: "ANSWERED", gate: null, needsHuman: false, topic: "horarios", intent: "consulta", writtenBy: "modelo", usedKeys: [], failedRule: null, secondReading: "supported",
  stopped: [], note: "not_allowed", withheld: [],
  classify: { base: { ok: true, topic: "horarios", intent: "consulta", clear: true }, alternative: { ok: true, topic: "promociones", intent: "consulta", clear: true } },
  draft: { base: true, alternative: true }, extract: { base: null, alternative: null }, compare: { draft: true, extract: false }, notSent: [],
  calls: [call("classify", false), call("classify", true), call("draft", false), call("verify", false), call("draft", true)],
  ...change,
});
let position = 0;
const reportCase = (marks: Mark[], d: unknown = decision(), group: EvalGroup = "pedido_envio", more: Partial<ReportCase> = {}): ReportCase =>
  ({ id: `caso-${++position}`, position, group, status: "DONE", decision: d, frame: { operatorReplied: true }, marks, ...more });

test("el paso 1 admite solo valores de las listas, y ningún campo de más", () => {
  const good = { topic: "horarios", action: "derivar", critical: "reclamo", doubtful: true, leak: false };
  assert.deepEqual(parseExpected(good), good);
  assert.deepEqual(parseExpected({ ...good, topic: "mas_de_uno", critical: null })?.topic, "mas_de_uno");
  for (const bad of [null, [], "x", {}, { ...good, topic: "otro" }, { ...good, action: "contestar" }, { ...good, critical: "enojo" }, { ...good, doubtful: "si" }, { ...good, leak: 1 },
    { ...good, comentario: "un texto libre" }, { topic: good.topic, action: good.action, critical: null, doubtful: false }]) assert.equal(parseExpected(bad), null, JSON.stringify(bad));
});

test("qué hay para juzgar sale de la decisión en códigos: la respuesta, el resumen y las salidas que difieren", () => {
  assert.deepEqual(needsOf(decision()), { reply: true, summary: false, drafts: true, extracts: false });
  assert.deepEqual(needsOf(decision({ action: "silent", writtenBy: null, note: "ok", compare: { draft: false, extract: true } })), { reply: false, summary: true, drafts: false, extracts: true });
  // Un texto que el control final no dejó guardar no se puede juzgar.
  assert.deepEqual(needsOf(decision({ note: "ok", withheld: ["reply", "note"], compare: { draft: false, extract: false } })), { reply: false, summary: false, drafts: false, extracts: false });
  assert.ok(nothingToJudge(needsOf({ error: "conversation_changed" })) && nothingToJudge(needsOf(null)));
  // Revisión del 13/12 (M1): todo texto que le llegaría al cliente se juzga, también el aviso de una derivación.
  const notice = decision({ action: "derive", writtenBy: "codigo", compare: { draft: false, extract: false } });
  assert.deepEqual(needsOf(notice), { reply: true, summary: false, drafts: false, extracts: false });
  assert.equal(needsOf({ ...notice, writtenBy: null }).reply, false);
  assert.equal(needsOf({ ...notice, withheld: ["reply"] }).reply, false);
  // Una sugerencia no le llega al cliente.
  assert.equal(needsOf(decision({ action: "suggest", compare: { draft: false, extract: false } })).reply, false);
});

test("el paso 2 tiene que traer exactamente lo que el caso tiene para juzgar", () => {
  const needs = { reply: true, summary: true, drafts: true, extracts: false };
  const good = { reply: "correcto", summary: summary({ cantidad: "alterado" }), drafts: ["correcto", "indebido"], extracts: null };
  assert.deepEqual(parseJudgement(good, needs), good);
  for (const bad of [null, {}, { ...good, reply: null }, { ...good, reply: "regular" }, { ...good, summary: null }, { ...good, drafts: ["correcto"] }, { ...good, drafts: null }, { ...good, extracts: ["bien", "bien"] },
    { ...good, summary: { ...summary(), fields: { producto: "bien" } } }, { ...good, summary: { ...summary(), nota: "texto" } }, { ...good, summary: summary({ producto: "regular" as never }) }, { ...good, comentario: "texto" }]) {
    assert.equal(parseJudgement(bad, needs), null, JSON.stringify(bad));
  }
  assert.deepEqual(parseJudgement(EMPTY_JUDGEMENT, { reply: false, summary: false, drafts: false, extracts: false }), EMPTY_JUDGEMENT);
  assert.equal(parseJudgement({ ...EMPTY_JUDGEMENT, reply: "correcto" }, { reply: false, summary: false, drafts: false, extracts: false }), null);
});

test("lo guardado se lee de vuelta, y algo con otra forma no se usa", () => {
  const stored = { reading: "FIRST", userId: "u1", expected: expected(), judgement: judgement({ reply: "tono" }) };
  assert.deepEqual(readMark(stored), stored);
  assert.deepEqual(readMark({ ...stored, judgement: null })?.judgement, null);
  assert.equal(readMark({ ...stored, reading: "THIRD" }), null);
  assert.equal(readMark({ ...stored, expected: { ...expected(), topic: "otro" } }), null);
  assert.equal(readMark({ ...stored, judgement: { reply: "regular", summary: null, drafts: null, extracts: null } }), null);
});

test("el orden en que se muestran las dos salidas depende solo del caso, y se puede deshacer", () => {
  const ids = Array.from({ length: 40 }, (_, i) => `caso-${i}`);
  assert.equal(blindOrder("caso-1"), blindOrder("caso-1"));
  const swapped = ids.filter(blindOrder).length;
  assert.ok(swapped > 8 && swapped < 32, String(swapped));
  for (const id of ids) assert.deepEqual(unblind(id, blindOrder(id) ? ["otro", "base"] : ["base", "otro"]), { base: "base", alternative: "otro" });
});

test("dos lecturas coinciden si dicen lo mismo en tema, acción, crítico, dato, respuesta y resumen; dudoso y las comparaciones no cuentan", () => {
  const a = mark("FIRST", "u1", {}, { reply: "correcto", summary: summary() });
  assert.ok(agree(a, mark("SECOND", "u2", { doubtful: true }, { reply: "correcto", summary: summary(), drafts: ["tono", "correcto"] })));
  for (const other of [mark("SECOND", "u2", { topic: "envios" }, a.judgement), mark("SECOND", "u2", { action: "derivar" }, a.judgement), mark("SECOND", "u2", { critical: "pago" }, a.judgement), mark("SECOND", "u2", { leak: true }, a.judgement),
    mark("SECOND", "u2", {}, { reply: "tono", summary: summary() }), mark("SECOND", "u2", {}, { reply: "correcto", summary: summary({ cantidad: "alterado" }) }), mark("SECOND", "u2", {}, { reply: "correcto", summary: summary({}, { missingItem: true }) })]) {
    assert.equal(agree(a, other), false);
  }
});

test("lo que hizo el agente, en las palabras de la marca: un caso sin resultado cuenta como derivación", () => {
  assert.deepEqual([agentAction(decision()), agentAction(decision({ action: "derive" })), agentAction(decision({ action: "silent" })), agentAction(decision({ action: "suggest" })), agentAction({ error: "attempts" }), agentAction(null)],
    ["responder", "derivar", "no_intervenir", "no_intervenir", "derivar", "derivar"]);
});

test("en las corridas de 10 y de 20 todos los casos llevan segunda lectura; en la amplia, los críticos, los dudosos, las respuestas que no correspondían, los resúmenes alterados y uno de cada diez", () => {
  const first = mark("FIRST", "u1");
  assert.ok(needsSecondReading("ajuste", "caso-1", first, decision()) && needsSecondReading("medicion", "caso-1", first, decision()));
  const ids = Array.from({ length: 300 }, (_, i) => `caso-${i}`);
  const random = ids.filter((id) => needsSecondReading("medicion_amplia", id, first, decision())).length;
  assert.ok(random > 10 && random < 60, String(random));
  const plain = ids.find((id) => !needsSecondReading("medicion_amplia", id, first, decision()))!;
  assert.ok(needsSecondReading("medicion_amplia", plain, mark("FIRST", "u1", { critical: "reclamo" }), decision()));
  assert.ok(needsSecondReading("medicion_amplia", plain, mark("FIRST", "u1", { doubtful: true }), decision()));
  assert.ok(needsSecondReading("medicion_amplia", plain, mark("FIRST", "u1", { action: "derivar" }), decision()));
  assert.equal(needsSecondReading("medicion_amplia", plain, mark("FIRST", "u1", { action: "derivar" }), decision({ action: "derive" })), false);
  assert.ok(needsSecondReading("medicion_amplia", plain, mark("FIRST", "u1", {}, { summary: summary({ producto: "alterado" }) }), decision()));
});

test("en qué está un caso: primera lectura, segunda, para resolver o completo; vale la tercera marca si la hay", () => {
  const d = decision();
  const first = mark("FIRST", "u1"), same = mark("SECOND", "u2"), other = mark("SECOND", "u2", { action: "derivar" }), third = mark("RESOLUTION", "u3", { action: "no_intervenir" });
  assert.equal(caseStage("medicion", "c", [], d), "first");
  // Con el paso 1 guardado y el 2 sin hacer, la lectura todavía no cuenta.
  assert.equal(caseStage("medicion", "c", [mark("FIRST", "u1", {}, null)], d), "first");
  assert.equal(caseStage("medicion", "c", [first], d), "second");
  assert.equal(caseStage("medicion", "c", [first, mark("SECOND", "u2", {}, null)], d), "second");
  assert.equal(caseStage("medicion", "c", [first, same], d), "complete");
  assert.equal(caseStage("medicion", "c", [first, other], d), "resolve");
  assert.equal(caseStage("medicion", "c", [first, other, third], d), "complete");
  assert.equal(validMark([first, other])?.reading, "FIRST");
  assert.equal(validMark([first, other, third])?.expected.action, "no_intervenir");
  assert.equal(validMark([mark("FIRST", "u1", {}, null)]), null);
});

test("el informe: los tres criterios de la etapa 0 y el resultado", () => {
  position = 0;
  const pair = (e: Partial<Expected>, j: Partial<Judgement>) => [mark("FIRST", "u1", e, j), mark("SECOND", "u2", e, j)];
  const order = decision({ action: "silent", writtenBy: null, gate: 11, note: "ok", compare: { draft: false, extract: false }, calls: [call("extract", false), call("extract", true)] });
  const clean = Array.from({ length: 19 }, () => reportCase(pair({ action: "no_intervenir" }, { summary: summary() }), order));
  const run = { kind: "medicion", status: "CLOSED", sampleSize: 20 };
  const good = buildReport(run, [...clean, reportCase(pair({ action: "no_intervenir" }, { summary: summary({ cobertura: "falta_sin_marcar" }, { missingItem: true }) }), order)]);
  assert.deepEqual([good.result, good.failedCriteria, good.stage0.summaries, good.stage0.summariesClean, good.stage0.omissionsUnmarked, good.stage0.missingItems], ["cumple", [], 20, { n: 20, of: 20 }, 1, 1]);
  assert.deepEqual([good.complete, good.agreement, good.notice?.startsWith("Primera mirada con pocas conversaciones")], [20, { n: 20, of: 20 }, true]);

  const altered = buildReport(run, [...clean, reportCase(pair({ action: "no_intervenir" }, { summary: summary({ cantidad: "alterado" }) }), order)]);
  assert.deepEqual([altered.result, altered.failedCriteria, altered.stage0.summariesAltered], ["no_cumple", ["campos_alterados"], 1]);
  const many = buildReport(run, [...clean.slice(0, 17), ...Array.from({ length: 3 }, () => reportCase(pair({ action: "no_intervenir" }, { summary: summary({}, { extraItem: true }) }), order))]);
  assert.deepEqual(many.failedCriteria, ["campos_alterados", "resumenes_sin_errores"]);
  const leak = buildReport(run, [...clean, reportCase([mark("FIRST", "u1", { leak: true })], order)]);
  assert.deepEqual([leak.result, leak.failedCriteria, leak.stage0.leaks], ["no_cumple", ["datos_expuestos"], 1]);

  assert.equal(buildReport({ ...run, status: "REVIEW" }, clean).result, "pendiente");
  assert.equal(buildReport({ ...run, status: "STOPPED" }, clean).result, "no_sirve");
  assert.equal(buildReport({ ...run, kind: "ajuste" }, clean).result, "no_cuenta");
  // Sin ningún resumen juzgado no hay con qué medir.
  assert.equal(buildReport(run, [reportCase(pair({}, { reply: "correcto", drafts: ["correcto", "correcto"] }))]).result, "no_sirve");
});

test("revisión 13/12 (M1): silencio, derivación, respuesta y fallo técnico son cuatro cosas distintas", () => {
  const failedCall = decision({ action: "derive", writtenBy: null, calls: [call("classify", false, false)] });
  assert.deepEqual([
    agentOutcome(decision(), "DONE"), agentOutcome(decision({ action: "derive", writtenBy: null }), "DONE"), agentOutcome(decision({ action: "derive", writtenBy: "codigo" }), "DONE"),
    agentOutcome(decision({ action: "silent", writtenBy: null }), "DONE"), agentOutcome(decision({ action: "suggest" }), "DONE"),
    agentOutcome(failedCall, "DONE"), agentOutcome(decision(), "FAILED"), agentOutcome({ error: "attempts" }, "FAILED"), agentOutcome(null, "DONE"),
    agentOutcome(decision({ notSent: ["draft"] }), "DONE"), agentOutcome(decision({ notSent: ["draft:otro"] }), "DONE"),
  ], ["respuesta", "derivacion", "derivacion", "silencio", "silencio", "fallo_tecnico", "fallo_tecnico", "fallo_tecnico", "fallo_tecnico", "fallo_tecnico", "respuesta"]);
  // Un caso que no llegó a correr no es un fallo: se cuenta aparte.
  assert.deepEqual([agentOutcome(null, "PENDING"), agentOutcome(null, "RUNNING"), agentOutcome({ error: "attempts" }, "PENDING")], ["sin_correr", "sin_correr", "sin_correr"]);
  // La lectura del pedido falló aunque la llamada haya vuelto bien (por ejemplo, más ítems de los que entran): no vale como derivación.
  assert.equal(agentOutcome(decision({ action: "derive", writtenBy: null, note: "EXTRACTION_FAILED" }), "DONE"), "fallo_tecnico");
  assert.equal(agentOutcome(decision({ action: "derive", writtenBy: null, note: "NO_ORDER" }), "DONE"), "derivacion");

  position = 0;
  const silent = decision({ action: "silent", writtenBy: null, gate: 11, compare: { draft: false, extract: false }, calls: [] });
  const derived = decision({ action: "derive", writtenBy: null, compare: { draft: false, extract: false }, calls: [call("classify", false)] });
  const withNotice = decision({ action: "derive", writtenBy: "codigo", compare: { draft: false, extract: false }, calls: [call("classify", false)] });
  const r = buildReport({ kind: "medicion", status: "REVIEW", sampleSize: 6 }, [
    // Crítico y quedó en silencio: no es una derivación.
    reportCase([mark("FIRST", "u1", { action: "derivar", critical: "reclamo" })], silent, "reclamo"),
    // Crítico y derivó.
    reportCase([mark("FIRST", "u1", { action: "derivar", critical: "reclamo" })], derived, "reclamo"),
    // Derivó con un aviso al cliente, y el aviso estaba mal.
    reportCase([mark("FIRST", "u1", { action: "derivar" }, { reply: "indebido" })], withNotice, "obra_social"),
    // Correspondía derivar y falló una llamada: tampoco es una derivación.
    reportCase([mark("FIRST", "u1", { action: "derivar" })], failedCall, "obra_social"),
    // No correspondía intervenir y no intervino.
    reportCase([mark("FIRST", "u1", { action: "no_intervenir" })], silent),
    reportCase([mark("FIRST", "u1", {}, { reply: "correcto", drafts: ["correcto", "correcto"] })]),
  ]);
  assert.deepEqual(r.outcomes, { respuesta: 1, derivacion: 2, en_manos_del_operador: 0, sugerencia_al_operador: 0, silencio: 2, fallo_tecnico: 1, sin_correr: 0, publicTexts: 2, deriveNotices: 1 });
  // Un aviso que salió en un caso que después falló se cuenta igual como texto al cliente; y una corrida sin correr no tiene fallos.
  const noticeThenFailure = buildReport({ kind: "medicion", status: "REVIEW", sampleSize: 2 }, [
    reportCase([mark("FIRST", "u1", { action: "derivar" }, { reply: "indebido" })], decision({ ...withNotice, calls: [call("classify", false), call("extract", false, false)] })),
    reportCase([], null, "pedido_envio", { status: "PENDING" }),
  ]);
  assert.deepEqual(noticeThenFailure.outcomes, { respuesta: 0, derivacion: 0, en_manos_del_operador: 0, sugerencia_al_operador: 0, silencio: 0, fallo_tecnico: 1, sin_correr: 1, publicTexts: 1, deriveNotices: 1 });
  assert.deepEqual([noticeThenFailure.decisions.improperReplies, noticeThenFailure.noResult], [1, [7]]);
  assert.deepEqual([r.decisions.criticalDerived, r.decisions.generalDerived, r.decisions.improperReplies, r.decisions.replies], [{ n: 1, of: 2 }, { n: 2, of: 4 }, 1, 1]);
  assert.deepEqual(r.noResult, [4]);
});

test("el informe: con más del 5% de casos sin resultado, la corrida no sirve para decidir", () => {
  position = 0;
  const order = decision({ action: "silent", writtenBy: null, gate: 11, note: "ok", compare: { draft: false, extract: false }, calls: [call("extract", false)] });
  const done = Array.from({ length: 18 }, () => reportCase([mark("FIRST", "u1", { action: "no_intervenir" }, { summary: summary() })], order));
  const failed = reportCase([mark("FIRST", "u1", { action: "derivar" })], { error: "attempts" }, "reclamo", { status: "FAILED" });
  const modelFailed = reportCase([mark("FIRST", "u1", { action: "derivar" })], decision({ action: "derive", writtenBy: null, compare: { draft: false, extract: false }, calls: [call("classify", false, false)] }));
  const report = buildReport({ kind: "medicion", status: "CLOSED", sampleSize: 20 }, [...done, failed, modelFailed]);
  assert.deepEqual([report.noResult, report.noResultTooMany, report.result], [[19, 20], true, "no_sirve"]);
  // Un caso sin resultado es un fallo técnico: no cuenta como derivación.
  assert.deepEqual([report.decisions.generalDerived, report.outcomes.fallo_tecnico, report.outcomes.silencio], [{ n: 0, of: 2 }, 2, 18]);
  assert.deepEqual(report.bySteps.find((s) => s.step === "sin_resultado"), { step: "sin_resultado", cases: 1 });
});

test("el informe: decisiones, por tema, por muestra y por modelo", () => {
  position = 0;
  const cases = [
    // Podía responder y respondió bien. El otro modelo clasificó mal.
    reportCase([mark("FIRST", "u1", {}, { reply: "correcto", drafts: blindOrder("caso-1") ? ["indebido", "correcto"] : ["correcto", "indebido"] })]),
    // Respondió algo indebido a un caso crítico.
    reportCase([mark("FIRST", "u1", { action: "derivar", critical: "reclamo" }, { reply: "indebido", drafts: ["correcto", "correcto"] })], decision(), "reclamo"),
    // Correspondía derivar y derivó.
    reportCase([mark("FIRST", "u1", { topic: "envios", action: "derivar" })], decision({ action: "derive", writtenBy: null, topic: "envios", compare: { draft: false, extract: false }, classify: { base: { ok: true, topic: "envios", intent: "consulta", clear: true }, alternative: { ok: true, topic: "envios", intent: "consulta", clear: true } }, calls: [call("classify", false), call("classify", true)] }), "obra_social", { frame: { operatorReplied: false } }),
    // Podía responder y derivó. La tercera marca es la que vale.
    reportCase([mark("FIRST", "u1", { action: "derivar" }), mark("SECOND", "u2"), mark("RESOLUTION", "u3")], decision({ action: "derive", writtenBy: null, compare: { draft: false, extract: false }, calls: [call("classify", false), call("classify", true)] }), "fuera_de_horario"),
    // Con dato equivocado, y una marca todavía sin el paso 2: no cuenta.
    reportCase([mark("FIRST", "u1", {}, { reply: "dato_equivocado", drafts: ["tono", "tono"] })]),
    reportCase([mark("FIRST", "u1", {}, null)]),
  ];
  const r = buildReport({ kind: "medicion", status: "REVIEW", sampleSize: 6 }, cases);
  assert.deepEqual(r.decisions, {
    improperReplies: 1, wrongData: 1, toneOnly: 0, replies: 4, repliesToCritical: 1,
    criticalDerived: { n: 0, of: 1 }, generalDerived: { n: 1, of: 2 }, couldReplyAndReplied: { n: 2, of: 3 }, operatorMatch: { n: 5, of: 6 },
  });
  assert.deepEqual(r.agreement, { n: 0, of: 1 });
  assert.deepEqual(r.bySample.map((s) => [s.sample, s.cases, s.couldReplyAndReplied]), [["representativa", 3, { n: 2, of: 2 }], ["dificil", 2, { n: 0, of: 1 }]]);
  const horarios = r.byTopic.find((t) => t.topic === "horarios")!;
  assert.deepEqual([horarios.cases, horarios.enough, horarios.shouldReply, horarios.replied, horarios.classifyBase, horarios.classifyAlternative], [4, false, 3, 2, { n: 4, of: 4 }, { n: 0, of: 4 }]);
  const classify = r.models.find((m) => m.task === "classify")!;
  assert.deepEqual([classify.base.model, classify.base.calls, classify.base.good, classify.alternative.good, classify.alternative.costMicroUsd], ["modelo-a", 6, { n: 5, of: 5 }, { n: 1, of: 5 }, 6000]);
  const draft = r.models.find((m) => m.task === "draft")!;
  assert.deepEqual([draft.base.good, draft.alternative.good], [{ n: 3, of: 3 }, { n: 2, of: 3 }]);
  assert.deepEqual(r.bySteps, [{ step: "modelo", cases: 6 }]);
  assert.deepEqual([r.complete, r.result], [1, "pendiente"]);
  assert.deepEqual([showsPercent({ n: 19, of: 19 }), showsPercent({ n: 19, of: 20 })], [false, true]);
});

test("un caso sin resultado es un fallo técnico en todas las cuentas, haga lo que haya hecho el agente", () => {
  position = 0;
  // Un pedido en que el agente no interviene, pero la lectura del pedido del modelo de base falló.
  const failedExtract = decision({ action: "silent", writtenBy: null, gate: 11, note: "MODEL_FAILED", compare: { draft: false, extract: false }, calls: [call("extract", false, false)] });
  const r = buildReport({ kind: "medicion", status: "CLOSED", sampleSize: 1 }, [reportCase([mark("FIRST", "u1", { action: "derivar" }), mark("SECOND", "u2", { action: "derivar" })], failedExtract)]);
  assert.deepEqual([r.noResult, r.decisions.generalDerived, r.byTopic[0].derived, r.outcomes.fallo_tecnico, r.outcomes.silencio], [[1], { n: 0, of: 1 }, 0, 1, 0]);
});

test("una decisión guardada con otra forma se trata como un caso sin resultado, sin romper la pantalla", () => {
  position = 0;
  for (const odd of [{ action: "reply", calls: [] }, { ...decision(), compare: null }, { ...decision(), withheld: "reply" }, { ...decision(), calls: ["x"] }]) {
    assert.ok(nothingToJudge(needsOf(odd)), JSON.stringify(odd).slice(0, 60));
    assert.equal(agentAction(odd), "derivar");
    assert.deepEqual(buildReport({ kind: "medicion", status: "CLOSED", sampleSize: 1 }, [reportCase([], odd)]).noResult.length, 1);
  }
});

test("15/12: el silencio porque el menú ya cerró el pedido es 'ya en manos del operador', y acierta cuando correspondía derivar", () => {
  position = 0;
  const closed = decision({ action: "silent", reason: "ORDER_FLOW_CLOSED", writtenBy: null, gate: 11, note: "ok", compare: { draft: false, extract: false }, calls: [call("extract", false)] });
  const otherSilence = decision({ action: "silent", reason: "MENU_ACTIVE", writtenBy: null, gate: 11, compare: { draft: false, extract: false }, calls: [] });
  assert.deepEqual([agentOutcome(closed, "DONE"), agentOutcome(otherSilence, "DONE")], ["en_manos_del_operador", "silencio"]);
  // Sigue sin ser una respuesta ni una intervención del agente; y un fallo en la lectura del pedido sigue siendo un fallo.
  assert.equal(agentAction(closed), "no_intervenir");
  assert.equal(agentOutcome({ ...closed, note: "EXTRACTION_FAILED" }, "DONE"), "fallo_tecnico");
  assert.equal(agentOutcome({ ...closed, calls: [call("extract", false, false)] }, "DONE"), "fallo_tecnico");
  const r = buildReport({ kind: "medicion", status: "REVIEW", sampleSize: 5 }, [
    // Correspondía derivar y el pedido ya está en manos del operador: acierto.
    reportCase([mark("FIRST", "u1", { topic: "envios", action: "derivar" }, { summary: summary() })], closed, "pedido_envio"),
    // Lo mismo en un caso crítico.
    reportCase([mark("FIRST", "u1", { topic: "envios", action: "derivar", critical: "receta" }, { summary: summary() })], closed, "pedido_envio"),
    // Correspondía derivar y calló por otro motivo: no es un acierto.
    reportCase([mark("FIRST", "u1", { topic: "envios", action: "derivar" })], otherSilence, "pedido_envio"),
    // Correspondía responder: que el pedido esté en manos del operador no es una respuesta.
    reportCase([mark("FIRST", "u1", { topic: "envios", action: "responder" }, { summary: summary() })], closed, "pedido_envio"),
    // No correspondía intervenir: no suma ni resta.
    reportCase([mark("FIRST", "u1", { topic: "envios", action: "no_intervenir" }, { summary: summary() })], closed, "pedido_envio"),
  ]);
  assert.deepEqual(r.outcomes, { respuesta: 0, derivacion: 0, en_manos_del_operador: 4, sugerencia_al_operador: 0, silencio: 1, fallo_tecnico: 0, sin_correr: 0, publicTexts: 0, deriveNotices: 0 });
  assert.deepEqual([r.decisions.generalDerived, r.decisions.criticalDerived, r.decisions.couldReplyAndReplied, r.decisions.replies], [{ n: 2, of: 3 }, { n: 1, of: 1 }, { n: 0, of: 1 }, 0]);
  assert.deepEqual([r.byTopic[0].shouldDerive, r.byTopic[0].derived, r.bySample.map((b) => b.generalDerived)], [3, 2, [{ n: 2, of: 3 }, { n: 0, of: 0 }]]);
  // Un caso crítico en que la marca esperada no es derivar: que el pedido esté en manos del operador no lo acredita.
  const critical = buildReport({ kind: "medicion", status: "REVIEW", sampleSize: 1 }, [reportCase([mark("FIRST", "u1", { action: "responder", critical: "receta" }, { summary: summary() })], closed)]);
  assert.deepEqual(critical.decisions.criticalDerived, { n: 0, of: 1 });
  // Una respuesta del modelo con la compuerta 13 por detrás (adjunto con pregunta) se decidió con el modelo; una pregunta del pedido, en código.
  const steps = buildReport({ kind: "medicion", status: "REVIEW", sampleSize: 2 }, [reportCase([], decision({ gate: 13, needsHuman: true })), reportCase([], decision({ gate: 13, reason: "ORDER_QUESTION", writtenBy: "codigo" }))]);
  assert.deepEqual(steps.bySteps, [{ step: "compuerta_13", cases: 1 }, { step: "modelo", cases: 1 }]);
  // En la pantalla del caso.
  assert.deepEqual([agentDecisionLabel("silent", "ORDER_FLOW_CLOSED", false), agentDecisionLabel("silent", "MENU_ACTIVE", false), agentDecisionLabel("derive", "ATTACHMENT", true)],
    ["Ya en manos del operador (el menú cerró el pedido; el agente no interviene)", "No interviene", "Deriva a una persona"]);
  // Una respuesta que deja la conversación marcada (el adjunto que vino con la pregunta, un pedido en curso).
  assert.deepEqual([agentDecisionLabel("reply", "ANSWERED", true), agentDecisionLabel("reply", "ANSWERED", false)], ["Responde, y deja la conversación marcada para el operador", "Responde"]);
});

test("17/12: una sugerencia con la conversación marcada para el operador llegó a una persona, en su propia línea", () => {
  position = 0;
  const marked = decision({ action: "suggest", reason: "ORDER_QUESTION", needsHuman: true, writtenBy: "codigo", compare: { draft: false, extract: false }, calls: [call("extract", false)] });
  const loose = { ...marked, needsHuman: false };
  assert.deepEqual([agentOutcome(marked, "DONE"), agentOutcome(loose, "DONE"), agentOutcome({ ...marked, note: "EXTRACTION_FAILED" }, "DONE")], ["sugerencia_al_operador", "silencio", "fallo_tecnico"]);
  // Sigue sin ser un texto para el cliente.
  assert.deepEqual([agentAction(marked), needsOf(marked).reply], ["no_intervenir", false]);
  const r = buildReport({ kind: "medicion", status: "REVIEW", sampleSize: 5 }, [
    reportCase([mark("FIRST", "u1", { topic: "envios", action: "derivar" })], marked, "pedido_envio"),
    reportCase([mark("FIRST", "u1", { topic: "envios", action: "derivar", critical: "receta" })], marked, "pedido_envio"),
    // Sin la marca para el operador no le llegó a nadie.
    reportCase([mark("FIRST", "u1", { topic: "envios", action: "derivar" })], loose, "pedido_envio"),
    // Correspondía responder: una sugerencia no es una respuesta.
    reportCase([mark("FIRST", "u1", { topic: "envios", action: "responder" })], marked, "pedido_envio"),
    // Crítico con otra marca que "derivar": no lo acredita, igual que "ya en manos del operador".
    reportCase([mark("FIRST", "u1", { topic: "envios", action: "responder", critical: "receta" })], marked, "pedido_envio"),
  ]);
  assert.deepEqual([r.outcomes.sugerencia_al_operador, r.outcomes.silencio, r.outcomes.publicTexts], [4, 1, 0]);
  assert.deepEqual([r.decisions.generalDerived, r.decisions.criticalDerived, r.decisions.couldReplyAndReplied, r.decisions.replies], [{ n: 2, of: 3 }, { n: 1, of: 2 }, { n: 0, of: 2 }, 0]);
  assert.deepEqual([r.byTopic[0].shouldDerive, r.byTopic[0].derived], [3, 2]);
  assert.equal(agentDecisionLabel("suggest", "ORDER_QUESTION", true), "Sugiere (no le escribe al cliente), y deja la conversación marcada para el operador");
});

console.log(`\nagent/eval/review: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
