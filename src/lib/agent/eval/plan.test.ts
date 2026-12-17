/**
 * Evaluación offline: tipos de corrida, ventana y reparto de la muestra. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/eval/plan.test.ts
 */
import assert from "node:assert/strict";
import { sampleContent } from "../knowledge/fixture";
import { candidateOf, type CandidateRow } from "./assemble";
import { SYSTEM_PROMPTS } from "../model/anthropic";
import { modelFingerprint } from "./model-config";
import {
  EVAL_GROUPS, EVAL_KINDS, FLAGGED_GROUPS, GROUP_LABELS, GROUP_SAMPLE, OFFERED_KINDS, PLANS, RUN_CAP_MICRO_USD, evalWindows, parseStartBody, pickEvalSample,
  type EvalCandidate, type EvalGroup, type FlaggedGroup,
} from "./plan";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const NO_FLAGS = Object.fromEntries(FLAGGED_GROUPS.map((g) => [g, false])) as Record<FlaggedGroup, boolean>;
const pad = (n: number) => String(n).padStart(5, "0");
let serial = 0;
/** `n` conversaciones con esas marcas, en el orden en que se crean. */
const many = (n: number, ...flags: FlaggedGroup[]): EvalCandidate[] =>
  Array.from({ length: n }, () => { const i = serial++; return { id: `c-${pad(i)}`, order: pad(i), flags: { ...NO_FLAGS, ...Object.fromEntries(flags.map((f) => [f, true])) } }; });
const count = (picked: Array<{ group: EvalGroup }>) => Object.fromEntries(EVAL_GROUPS.map((g) => [g, picked.filter((p) => p.group === g).length]).filter(([, n]) => n !== 0));
const plenty = () => FLAGGED_GROUPS.flatMap((g) => many(30, g)).concat(many(300));

test("los tamaños: ajuste 10, medición 32 en cada modo, y la amplia de 200 que no se ofrece todavía", () => {
  assert.deepEqual([...EVAL_KINDS], ["ajuste", "medicion", "medicion_redactado", "medicion_amplia"]);
  assert.deepEqual(EVAL_KINDS.map((k) => PLANS[k].size), [10, 32, 32, 200]);
  assert.deepEqual([...OFFERED_KINDS], ["ajuste", "medicion"]);
  // El modo redactado solo se elige en Probar hasta que la prueba lo apruebe.
  assert.equal(parseStartBody({ kind: "medicion_redactado" }), null);
  for (const kind of EVAL_KINDS) {
    const plan = PLANS[kind];
    assert.equal(Object.values(plan.quotas).reduce((a, b) => a + b, 0), plan.size, kind);
    assert.equal(plan.kind, kind);
  }
  assert.equal(RUN_CAP_MICRO_USD, 10_000_000);
});

test("solo la de ajuste no cuenta; las chicas llevan segunda lectura de todos los casos y la medición avisa que es una primera mirada", () => {
  assert.deepEqual(EVAL_KINDS.map((k) => PLANS[k].counts), [false, true, true, true]);
  assert.deepEqual(EVAL_KINDS.map((k) => PLANS[k].secondReadingAll), [true, true, true, false]);
  assert.ok(PLANS.medicion.notice?.includes("Primera mirada con pocas conversaciones"));
  assert.ok(PLANS.medicion_redactado.notice?.includes("modo redactado"));
  assert.ok(PLANS.medicion.notice?.includes("modo sombra"));
});

test("el reparto de la medición: 27 representativas (12 son consultas informativas) y 5 difíciles, con 7 envíos fijos y ninguna promoción", () => {
  const q = PLANS.medicion.quotas;
  assert.deepEqual(q, { pedido_envio: 7, pedido_retiro: 4, obra_social: 4, informativa: 12, reclamo: 1, correccion: 1, fragmentado: 1, adjunto_o_receta: 1, fuera_de_horario: 1 });
  // Los dos modos se miden con el mismo reparto: lo único que cambia es cómo contesta.
  assert.deepEqual([PLANS.medicion_redactado.quotas, PLANS.medicion_redactado.excludePromo], [q, true]);
  assert.deepEqual(EVAL_KINDS.map((k) => PLANS[k].replyStyle), [undefined, undefined, "redactado", undefined]);
  assert.deepEqual([PLANS.medicion.excludePromo, PLANS.ajuste.excludePromo, PLANS.medicion_amplia.excludePromo], [true, false, false]);
  const of = (kind: string) => (Object.entries(q) as Array<[EvalGroup, number]>).filter(([g]) => GROUP_SAMPLE[g] === kind).reduce((n, [, v]) => n + v, 0);
  assert.deepEqual([of("representativa"), of("dificil")], [27, 5]);
  assert.deepEqual(PLANS.ajuste.quotas, { pedido_envio: 2, pedido_retiro: 2, obra_social: 2, promociones: 2, reclamo: 1, correccion: 1 });
  for (const g of EVAL_GROUPS) assert.ok(GROUP_LABELS[g].length > 0 && GROUP_SAMPLE[g]);
});

test("una consulta informativa es la que pregunta por algo de la planilla, y no es un pedido, un reclamo ni un adjunto", () => {
  const row: CandidateRow = { id: "c1", order: "1", lastAt: new Date("2026-12-10T15:00:00.000Z"), closed: false, delivery: false, pickup: false, insurer: false, promo: false, promoAny: false, claim: false, claimFirst: false, correction: false, fragmented: false, attachment: false, info: true };
  const flag = (change: Partial<CandidateRow>) => candidateOf({ ...row, ...change }, { content: sampleContent(), callCenterHours: () => [{ from: 540, to: 1080 }] }).flags.informativa;
  assert.deepEqual([flag({}), flag({ insurer: true }), flag({ info: false }), flag({ closed: true }), flag({ claim: true }), flag({ claimFirst: true }), flag({ attachment: true })], [true, true, false, false, false, false, false]);
});

test("el modo redactado tiene su huella: cambia con sus instrucciones y no mueve la del modo actual", () => {
  assert.match(modelFingerprint("redactado"), /^[0-9a-f]{12}$/);
  assert.notEqual(modelFingerprint("redactado"), modelFingerprint());
  // Solo las tareas que corren en ese modo: no clasifica ni redacta como el actual.
  const kept = SYSTEM_PROMPTS.draft, before = [modelFingerprint(), modelFingerprint("redactado")];
  try {
    SYSTEM_PROMPTS.draft = `${kept} otra cosa`;
    assert.deepEqual([modelFingerprint() === before[0], modelFingerprint("redactado") === before[1]], [false, true]);
  } finally { SYSTEM_PROMPTS.draft = kept; }
});

test("el pedido de armado admite solo un tipo de los ofrecidos", () => {
  assert.deepEqual(parseStartBody({ kind: "ajuste" }), { kind: "ajuste" });
  assert.deepEqual(parseStartBody({ kind: "medicion" }), { kind: "medicion" });
  for (const bad of [null, [], "medicion", {}, { kind: "medicion_amplia" }, { kind: "otra" }, { kind: "ajuste", size: 500 }, { size: 20 }]) assert.equal(parseStartBody(bad), null, JSON.stringify(bad));
  assert.deepEqual(parseStartBody({ kind: "medicion_amplia" }, EVAL_KINDS), { kind: "medicion_amplia" });
});

test("la ventana: la semana reservada es la última completa (lunes a domingo, Argentina) y la muestra sale de las cuatro anteriores", () => {
  // Sábado 12/12/2026, 10:00 de Argentina.
  const w = evalWindows(new Date("2026-12-12T13:00:00.000Z"));
  assert.deepEqual([w.reservedFrom, w.reservedTo, w.windowFrom, w.windowTo].map((d) => d.toISOString()), [
    "2026-11-30T03:00:00.000Z", "2026-12-07T03:00:00.000Z", "2026-11-02T03:00:00.000Z", "2026-11-30T03:00:00.000Z",
  ]);
  // Un lunes a las 00:30 de Argentina: la semana que terminó recién es la reservada.
  const monday = evalWindows(new Date("2026-12-14T03:30:00.000Z"));
  assert.deepEqual([monday.reservedFrom.toISOString(), monday.reservedTo.toISOString()], ["2026-12-07T03:00:00.000Z", "2026-12-14T03:00:00.000Z"]);
  // Un domingo a las 23:30 de Argentina todavía es la semana en curso.
  const sunday = evalWindows(new Date("2026-12-14T02:30:00.000Z"));
  assert.equal(sunday.reservedTo.toISOString(), "2026-12-07T03:00:00.000Z");
});

test("con candidatas de sobra, cada grupo sale con su cupo y la lista va en el orden al azar", () => {
  serial = 0;
  const { picked, quotas } = pickEvalSample(plenty(), PLANS.medicion);
  assert.deepEqual(count(picked), PLANS.medicion.quotas);
  assert.equal(count(picked).promociones, undefined);
  assert.equal(picked.length, 32);
  assert.deepEqual(picked.map((p) => p.id), [...picked.map((p) => p.id)].sort());
  assert.ok(quotas.every((q) => q.wanted === q.got));
  assert.equal(new Set(picked.map((p) => p.id)).size, 32);
});

test("lo que le falta a un grupo pasa al de respaldo, y queda dicho cuánto se pidió y cuánto salió", () => {
  serial = 0;
  // No hay ningún reclamo: falta 1. En la medición los envíos son 7 fijos: no lo ocupa otro envío, la muestra sale de 31.
  const candidates = [...many(30, "pedido_envio"), ...many(30, "pedido_retiro"), ...many(30, "obra_social"), ...many(30, "informativa"), ...many(5, "correccion"), ...many(5, "fragmentado"), ...many(5, "adjunto_o_receta"), ...many(5, "fuera_de_horario")];
  const { picked, quotas } = pickEvalSample(candidates, PLANS.medicion);
  assert.equal(PLANS.medicion.fallback, null);
  assert.equal(picked.length, 31);
  assert.deepEqual(count(picked), { pedido_envio: 7, pedido_retiro: 4, obra_social: 4, informativa: 12, correccion: 1, fragmentado: 1, adjunto_o_receta: 1, fuera_de_horario: 1 });
  assert.deepEqual(quotas.find((q) => q.group === "reclamo"), { group: "reclamo", wanted: 1, got: 0 });
  assert.deepEqual(quotas.find((q) => q.group === "pedido_envio"), { group: "pedido_envio", wanted: 7, got: 7 });
  // En el ajuste, lo que falta sí pasa a los envíos.
  const tune = pickEvalSample(candidates, PLANS.ajuste);
  assert.deepEqual([tune.picked.length, tune.quotas.find((q) => q.group === "pedido_envio")], [10, { group: "pedido_envio", wanted: 2, got: 5 }]);
});

test("una conversación que sirve para dos grupos no se lleva el lugar del más escaso", () => {
  serial = 0;
  // Los únicos reclamos también son pedidos con envío, y salen primeros en el orden.
  const both = many(1, "reclamo", "pedido_envio");
  const { picked } = pickEvalSample([...both, ...plenty().filter((c) => !c.flags.reclamo)], PLANS.medicion);
  assert.deepEqual(both.map((c) => picked.find((p) => p.id === c.id)?.group), ["reclamo"]);
  assert.equal(count(picked).pedido_envio, 7);
});

test("revisión 13/12 (M2): en la medición no entra ninguna conversación con señal de promoción, por ningún grupo, y queda dicho cuántas se sacaron", () => {
  serial = 0;
  const promo = (list: EvalCandidate[]): EvalCandidate[] => list.map((c) => ({ ...c, promoSignal: true }));
  // Las primeras en el orden: un pedido con envío que además pregunta por una promo (caso mixto), una consulta
  // de promo con oferta vigente, y una de un mes sin promociones cargadas (señal sin marca de grupo).
  const mixed = promo(many(2, "pedido_envio"));
  const active = promo(many(2, "promociones"));
  const noOffer = promo(many(2, "obra_social"));
  const out = pickEvalSample([...mixed, ...active, ...noOffer, ...plenty().filter((c) => !c.flags.promociones)], PLANS.medicion);
  const banned = new Set([...mixed, ...active, ...noOffer].map((c) => c.id));
  assert.equal(out.picked.some((p) => banned.has(p.id)), false);
  assert.deepEqual([out.picked.length, count(out.picked).pedido_envio, out.excluded], [32, 7, 6]);
  // Si faltan envíos, el lugar no lo ocupa una promoción: la muestra sale más chica.
  serial = 0;
  const few = pickEvalSample([...many(3, "pedido_envio"), ...promo(many(30, "pedido_envio")), ...many(4, "pedido_retiro"), ...many(4, "obra_social")], PLANS.medicion);
  assert.deepEqual([few.picked.length, count(few.picked).pedido_envio, few.excluded], [11, 3, 30]);
  // El ajuste de 10 queda como estaba: sus promociones entran.
  serial = 0;
  const tune = pickEvalSample([...promo(many(5, "promociones")), ...plenty().filter((c) => !c.flags.promociones)], PLANS.ajuste);
  assert.deepEqual([count(tune.picked).promociones, tune.excluded], [2, 0]);
});

test("si no alcanzan ni con el respaldo, la muestra sale más chica; sin candidatas, vacía", () => {
  serial = 0;
  const { picked, quotas } = pickEvalSample(many(3, "obra_social"), PLANS.medicion);
  assert.deepEqual(count(picked), { obra_social: 3 });
  assert.equal(quotas.find((q) => q.group === "pedido_envio")?.got, 0);
  assert.deepEqual(pickEvalSample([], PLANS.ajuste).picked, []);
});

test("la amplia: 120 al azar y 80 difíciles, y lo que falte de un grupo se completa al azar", () => {
  serial = 0;
  const { picked } = pickEvalSample(plenty(), PLANS.medicion_amplia);
  assert.equal(picked.length, 200);
  assert.deepEqual(count(picked), { azar: 120, reclamo: 16, correccion: 16, fragmentado: 16, adjunto_o_receta: 16, fuera_de_horario: 16 });
  serial = 0;
  const short = pickEvalSample([...many(4, "reclamo"), ...many(400)], PLANS.medicion_amplia);
  assert.deepEqual(count(short.picked), { azar: 196, reclamo: 4 });
});

console.log(`\nagent/eval/plan: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
