/**
 * Prueba de fuga: cómo se reparte la muestra. PURO. Datos inventados.
 *
 *   npx tsx src/lib/agent/leak-test/sample.test.ts
 */
import assert from "node:assert/strict";
import { SAMPLE_QUOTAS, SAMPLE_SIZE, SAMPLE_SIZES, STRATA, parseStartBody, pickSample, pickSampleFor, requiredSample, samplePlan, type Candidate, type Stratum } from "./sample";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const pad = (n: number) => String(n).padStart(5, "0");
/** `n` conversaciones con esas marcas. El orden al azar es el del número. */
const many = (prefix: string, n: number, flags: Partial<Candidate> = {}, from = 0): Candidate[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}-${pad(from + i)}`, order: `${pad(from + i)}-${prefix}`, menu: false, insurer: false, prescription: false, long: false, ...flags }));
const count = (picked: { stratum: string }[]) => Object.fromEntries(STRATA.map((s) => [s, picked.filter((p) => p.stratum === s).length]));

test("la muestra es de 200 y los cupos suman eso", () => {
  assert.equal(SAMPLE_SIZE, 200);
  assert.equal(STRATA.reduce((n, s) => n + SAMPLE_QUOTAS[s], 0), SAMPLE_SIZE);
});

test("el tamaño se elige de una lista: 20, solo del grupo de pedido de datos, o 200 con los cinco grupos", () => {
  assert.deepEqual([...SAMPLE_SIZES], [20, 200]);
  assert.deepEqual(samplePlan(20), { size: 20, only: "menu", minimum: 1, quotas: { menu: 20, obra_social: 0, receta: 0, largo: 0, azar: 0 } });
  assert.deepEqual(samplePlan(200), { size: 200, only: null, minimum: 200, quotas: SAMPLE_QUOTAS });
  // Lo que llega de afuera: el pedido tiene que decir un tamaño de la lista. Sin tamaño, o con otro valor, no se arma nada.
  assert.deepEqual([parseStartBody({ sampleSize: 20 }), parseStartBody({ sampleSize: 200 })], [{ sampleSize: 20 }, { sampleSize: 200 }]);
  for (const bad of [0, 1, 19, 80, 1000, -20, 20.5, "20", "veinte", {}, [], true, NaN, null, undefined]) assert.equal(parseStartBody({ sampleSize: bad }), null, String(bad));
  for (const bad of [null, undefined, 20, "20", [], [20], {}, { size: 20 }, { sampleSize: 20, otro: 1 }]) assert.equal(parseStartBody(bad), null, JSON.stringify(bad));
  // Cuántas conversaciones pide la regla a una corrida: 20 si se armó chica; si no, 200.
  assert.deepEqual([requiredSample(20), requiredSample(200), requiredSample(10), requiredSample(0), requiredSample(80)], [20, 200, 200, 200, 200]);
});

test("la corrida chica toma hasta 20, todas del grupo de pedido de datos, y nunca completa con otras", () => {
  const others = [...many("o", 60, { insurer: true }), ...many("r", 60, { prescription: true }), ...many("l", 60, { long: true }), ...many("x", 300)];
  const picked = pickSampleFor([...many("m", 60, { menu: true }), ...others], 20);
  assert.deepEqual([picked.length, count(picked).menu], [20, 20]);
  assert.ok(picked.every((p) => p.id.startsWith("m-")));
  // Con menos de 20 en la ventana, las que haya. Sin ninguna, ninguna.
  const few = pickSampleFor([...many("m", 7, { menu: true }), ...others], 20);
  assert.deepEqual([few.length, count(few).menu, count(few).azar], [7, 7, 0]);
  assert.deepEqual(pickSampleFor(others, 20), []);
  // Una que además entra en otro grupo sirve igual, y sale como pedido de datos.
  const mixed = pickSampleFor([...many("mo", 3, { menu: true, insurer: true, long: true }), ...others], 20);
  assert.deepEqual(mixed.map((p) => p.stratum), ["menu", "menu", "menu"]);
  // La de 200 no cambia.
  const all = [...many("m", 60, { menu: true }), ...others];
  assert.deepEqual(pickSampleFor(all, 200), pickSample(all));
});

test("con conversaciones de sobra, cada grupo se lleva su cupo", () => {
  const picked = pickSample([
    ...many("menu", 300, { menu: true }), ...many("os", 300, { insurer: true }), ...many("receta", 300, { prescription: true }),
    ...many("largo", 300, { long: true }), ...many("resto", 300),
  ]);
  assert.deepEqual(count(picked), { menu: 50, obra_social: 40, receta: 40, largo: 20, azar: 50 });
  assert.equal(new Set(picked.map((p) => p.id)).size, 200);
});

test("una conversación que entra en varios grupos sale una sola vez", () => {
  const picked = pickSample(many("todo", 10, { menu: true, insurer: true, prescription: true, long: true }));
  assert.equal(picked.length, 10);
  assert.equal(new Set(picked.map((p) => p.id)).size, 10);
  assert.equal(picked.filter((p) => p.stratum === "azar").length, 0);
});

test("el grupo al que menos le sobran elige primero: uno abundante no le saca las que el escaso necesita", () => {
  // 40 sirven para menú y para receta, y vienen primeras en el orden al azar. Si el menú eligiera
  // antes se las llevaría, y receta quedaría en cero habiendo de sobra para los dos.
  const candidates = [
    ...many("mixta", 40, { menu: true, prescription: true }, 0), ...many("menu", 50, { menu: true }, 100),
    ...many("os", 40, { insurer: true }, 200), ...many("largo", 20, { long: true }, 300), ...many("resto", 100, {}, 400),
  ];
  assert.deepEqual(count(pickSample(candidates)), { menu: 50, obra_social: 40, receta: 40, largo: 20, azar: 50 });
});

test("si los cupos se pueden cubrir, se cubren: una conversación que sirve para dos grupos va al que la necesita", () => {
  // 40 solo de pedido de datos, 30 solo de obra social y 20 que sirven para los dos, que salen
  // primero. Alcanza para los 50 y los 40, pero solo si las 20 se reparten: 10 y 10.
  const picked = pickSample([
    ...many("ambas", 20, { menu: true, insurer: true }), ...many("menu", 40, { menu: true }, 100), ...many("os", 30, { insurer: true }, 200),
    ...many("resto", 300, {}, 300),
  ]);
  assert.deepEqual(count(picked), { menu: 50, obra_social: 40, receta: 0, largo: 0, azar: 110 });
  assert.equal(new Set(picked.map((p) => p.id)).size, 200);
});

test("si los cupos se pueden cubrir moviendo una cadena de conversaciones entre tres grupos, también se cubren", () => {
  // Pedido de datos se lleva las 50 que también son de obra social; obra social queda con las
  // que también son de receta; y receta, que elige antes, ya se las llevó. Hay para los tres.
  const picked = pickSample([
    ...many("menu-os", 50, { menu: true, insurer: true }), ...many("os-receta", 40, { insurer: true, prescription: true }, 100),
    ...many("receta", 40, { prescription: true }, 200), ...many("menu", 40, { menu: true }, 300), ...many("resto", 300, {}, 400),
  ]);
  assert.deepEqual(count(picked), { menu: 50, obra_social: 40, receta: 40, largo: 0, azar: 70 });
});

test("con cualquier mezcla de marcas, los grupos quedan tan llenos como se puede y nadie sale en un grupo que no le corresponde", () => {
  const FLAGS = ["menu", "insurer", "prescription", "long"] as const;
  const STRATUM_OF = { menu: "menu", insurer: "obra_social", prescription: "receta", long: "largo" } as const;
  let state = 20261207;
  const random = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return state % n; };
  /** Lo más que se puede repartir entre los grupos, probando todas las formas. */
  const best = (candidates: Candidate[], quotas: Record<Stratum, number>): number => {
    const left = { ...quotas };
    const go = (i: number): number => {
      if (i === candidates.length) return 0;
      let top = go(i + 1);
      for (const flag of FLAGS) {
        const stratum = STRATUM_OF[flag];
        if (!candidates[i][flag] || left[stratum] === 0) continue;
        left[stratum]--;
        top = Math.max(top, 1 + go(i + 1));
        left[stratum]++;
      }
      return top;
    };
    return go(0);
  };
  for (let round = 0; round < 300; round++) {
    const candidates: Candidate[] = Array.from({ length: 1 + random(7) }, (_, i) => ({
      id: `c${i}`, order: `${pad(random(1000))}-${i}`, menu: random(2) === 0, insurer: random(2) === 0, prescription: random(3) === 0, long: random(3) === 0,
    }));
    const quotas = { menu: random(3), obra_social: random(3), receta: random(3), largo: random(2), azar: random(3) };
    const picked = pickSample(candidates, quotas);
    const label = JSON.stringify({ candidates, quotas });
    const byId = new Map(candidates.map((c) => [c.id, c]));
    assert.equal(new Set(picked.map((p) => p.id)).size, picked.length, label);
    assert.equal(picked.length, Math.min(candidates.length, STRATA.reduce((n, s) => n + quotas[s], 0)), label);
    for (const p of picked) {
      if (p.stratum !== "azar") assert.equal(byId.get(p.id)![FLAGS.find((f) => STRATUM_OF[f] === p.stratum)!], true, label);
    }
    const counts = count(picked);
    for (const s of STRATA) if (s !== "azar") assert.ok(counts[s] <= quotas[s], label);
    assert.equal(picked.filter((p) => p.stratum !== "azar").length, best(candidates, quotas), label);
  }
});

test("a igual holgura, eligen en el orden de la lista de grupos", () => {
  const picked = pickSample(many("todo", 4, { menu: true, insurer: true }), { menu: 2, obra_social: 2, receta: 0, largo: 0, azar: 0 });
  assert.deepEqual(picked.map((p) => p.stratum), ["menu", "menu", "obra_social", "obra_social"]);
});

test("lo que le falta a un grupo se completa al azar", () => {
  const picked = pickSample([...many("largo", 5, { long: true }), ...many("resto", 500)]);
  assert.deepEqual(count(picked), { menu: 0, obra_social: 0, receta: 0, largo: 5, azar: 195 });
});

test("el grupo al azar toma de todas las que quedan, tengan la marca que tengan", () => {
  const picked = pickSample(many("menu", 300, { menu: true }));
  assert.deepEqual(count(picked), { menu: 50, obra_social: 0, receta: 0, largo: 0, azar: 150 });
});

test("si no alcanzan las conversaciones, salen todas las que hay; sin ninguna, ninguna", () => {
  assert.equal(pickSample(many("resto", 7)).length, 7);
  assert.deepEqual(pickSample([]), []);
});

test("dentro de cada grupo se toman por el orden al azar que trae cada una, no por el orden de la lista", () => {
  const candidates = [...many("menu", 100, { menu: true })].reverse();
  const picked = pickSample(candidates, { menu: 3, obra_social: 0, receta: 0, largo: 0, azar: 0 });
  assert.deepEqual(picked.map((p) => p.id), ["menu-00000", "menu-00001", "menu-00002"]);
});

test("la lista final va mezclada: sigue el orden al azar y no un grupo detrás de otro", () => {
  const candidates = [...many("resto", 3, {}, 0), ...many("menu", 3, { menu: true }, 3), ...many("resto", 3, {}, 6)];
  const picked = pickSample(candidates, { menu: 2, obra_social: 0, receta: 0, largo: 0, azar: 2 });
  assert.deepEqual(picked, [
    { id: "resto-00000", stratum: "azar" }, { id: "resto-00001", stratum: "azar" },
    { id: "menu-00003", stratum: "menu" }, { id: "menu-00004", stratum: "menu" },
  ]);
});

test("la misma lista da siempre la misma muestra", () => {
  const candidates = [...many("menu", 80, { menu: true }), ...many("os", 80, { insurer: true }), ...many("resto", 200)];
  assert.deepEqual(pickSample(candidates), pickSample([...candidates].reverse()));
});

console.log(`\nleak-test/sample: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
