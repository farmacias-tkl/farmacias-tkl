/**
 * El conjunto fijo de casos del simulador, como prueba: falla si un caso cambia de resultado.
 * Sin red y sin base. Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/sim/cases.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TOPICS } from "../core/model";
import { build, filled, type Tables } from "../knowledge/workbook-fixture";
import { CASES, DEFAULT_BASE, KNOWLEDGE } from "./cases";
import { withOrderForm } from "../core/order-agent";
import { revalidate } from "../core/revalidate";
import { buildSnapshot, compare, formItems, formatResult, simulate, type SimCase } from "./runner";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void> | void) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed++; console.log(`  ✓ ${name}`); },
    (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); },
  ));
}

const runCase = (k: SimCase) => simulate(k, KNOWLEDGE[k.knowledge ?? "muestra"](), { base: new Date(k.base ?? DEFAULT_BASE) });

for (const k of CASES) {
  test(`${k.group} · ${k.name}`, async () => {
    const result = await runCase(k);
    assert.deepEqual(compare(k.expect, result), []);
    // 16/12: lo que se acaba de decidir tiene que seguir valiendo si nada cambió. Antes, la sucursal nombrada en el mismo
    // mensaje de un pedido hacía que la decisión se descartara sola.
    if (result.decision.action === "silent") return;
    const { source, branchNames } = KNOWLEDGE[k.knowledge ?? "muestra"]();
    const now = withOrderForm(buildSnapshot(k.messages, k.state ?? {}, new Date(k.base ?? DEFAULT_BASE)), result.order.form);
    const check = revalidate(result.decision, now, { knowledge: source, branchNames }, result.order.form);
    assert.equal(check.action, "keep", `revalidación: ${check.action} ${check.reason}`);
  });
}

test("los casos tienen nombres distintos y usan un conocimiento que existe", () => {
  assert.equal(new Set(CASES.map((k) => k.name)).size, CASES.length);
  for (const k of CASES) assert.ok(Object.hasOwn(KNOWLEDGE, k.knowledge ?? "muestra"), k.name);
  assert.ok(CASES.length >= 60);
});

test("el conjunto cubre todas las compuertas y todos los temas", () => {
  const gates = new Set(CASES.map((k) => k.expect.gate).filter((g) => typeof g === "number"));
  for (let gate = 1; gate <= 15; gate++) assert.ok(gates.has(gate), `falta un caso de la compuerta ${gate}`);
  const topics = new Set(CASES.map((k) => k.expect.topic));
  for (const topic of TOPICS) assert.ok(topics.has(topic), `falta un caso del tema ${topic}`);
});

test("un caso que cambia de resultado se detecta, campo por campo", async () => {
  const k = CASES.find((x) => x.name === "horarios-de-hoy")!;
  const result = await runCase(k);
  const diffs = (expect: Partial<SimCase["expect"]>) => compare({ ...k.expect, ...expect }, result).length;
  assert.equal(diffs({}), 0);
  assert.equal(diffs({ action: "derive" }), 1);
  assert.equal(diffs({ reason: "NO_BRANCH" }), 1);
  assert.equal(diffs({ gate: 9 }), 1);
  assert.equal(diffs({ topic: "promociones" }), 1);
  assert.equal(diffs({ cites: ["horarios/no-existe/2"] }), 1);
  assert.equal(diffs({ textIncludes: ["de 9 a 13"] }), 1);
  assert.equal(diffs({ noText: true }), 1);
  assert.equal(diffs({ forbidden: ["de 8 a 20"] }), 1);
  assert.equal(diffs({ textExcludes: ["de 8 a 20"] }), 1);
  assert.equal(diffs({ textExcludes: ["cierran hoy"] }), 0);
  // Lo prohibido se busca también en las claves citadas.
  assert.equal(diffs({ forbidden: ["suc-inventada-a/2"] }), 1);
  assert.equal(diffs({ modelCalls: 0 }), 1);
  assert.equal(diffs({ modelNeverSees: ["cierran hoy"] }), 1);
  // También la clave con la que le llega una entrada, en lo que redacta el modelo.
  const pay = CASES.find((x) => x.name === "tono-pregunta-que-empuja-no-sale")!;
  assert.equal(compare({ ...pay.expect, modelNeverSees: ["e1"] }, await runCase(pay)).length, 1);
  assert.equal(diffs({ modelNeverSees: ["suc-inventada-a"] }), 0);
  assert.equal(diffs({ replaced: { DNI: 1 } }), 1);
  assert.equal(diffs({ summary: { items: [] } }), 1);
  // Y en el resumen de un pedido.
  const order = CASES.find((x) => x.name === "pedido-por-el-menu-dos-productos")!;
  const summary = await runCase(order);
  assert.equal(compare({ ...order.expect, summary: "none" }, summary).length, 1);
  assert.equal(compare({ ...order.expect, summary: { items: ["ibuprofeno | tres", "crema hidratante | una"] } }, summary).length, 1);
  assert.equal(compare({ ...order.expect, summary: { reason: "NO_ORDER" } }, summary).length, 1);
  assert.equal(compare({ ...order.expect, summary: { items: ["ibuprofeno | dos", "crema hidratante | una"], noteIncludes: ["no está en la nota"] } }, summary).length, 1);
  assert.equal(compare({ ...order.expect, forbidden: ["crema hidratante"] }, summary).length, 1);
});

test("los datos que reemplazó el filtro se ven también cuando solo corrió el resumen", async () => {
  const k = CASES.find((x) => x.name === "pedido-con-cobertura-contestada-en-el-menu")!;
  const result = await runCase(k);
  assert.equal(result.decision.replaced, null);
  assert.ok(formatResult(result, { showModelInput: false, showNote: false }).join(" | ").includes("COBERTURA 1"));
  assert.equal(compare({ ...k.expect, replaced: { COBERTURA: 1 } }, result).length, 0);
  assert.equal(compare({ ...k.expect, replaced: { COBERTURA: 0 } }, result).length, 1);
});

test("la nota del resumen se muestra solo si se pide; sin conocimiento, se avisa que no se pudo escribir", async () => {
  const k = CASES.find((x) => x.name === "pedido-por-el-menu-dos-productos")!;
  const result = await runCase(k);
  const quiet = formatResult(result, { showModelInput: false, showNote: false }).join(" | ");
  assert.ok(!quiet.includes("crema hidratante") && quiet.includes("2 ítems"));
  assert.ok(formatResult(result, { showModelInput: false, showNote: true }).join(" | ").includes("crema hidratante"));
  // Sin conocimiento cargado la nota sale igual, y dice que el agente no pudo leer el pedido.
  const bare = await simulate(k, KNOWLEDGE.ninguno(), { base: new Date(DEFAULT_BASE) });
  assert.ok(formatResult(bare, { showModelInput: false, showNote: true }).join(" | ").includes("El agente no pudo leer el pedido"));
});

test("18/12 · el importe del envío vale para la planilla, el día y el servicio de mapas con que se calculó: si algo cambia, se calcula de nuevo", async () => {
  for (const name of ["costo-envio-con-la-direccion-en-la-consulta-1-actual", "costo-envio-pasa-la-direccion-1-redactado", "costo-envio-en-un-pedido-si-lo-pregunta-se-le-dice-1-actual"]) {
    const k = CASES.find((x) => x.name === name)!;
    const result = await runCase(k);
    assert.equal(result.decision.reason, "SHIPPING_FARE", name);
    const { source, branchNames } = KNOWLEDGE[k.knowledge!]();
    const snapshot = withOrderForm(buildSnapshot(k.messages, k.state ?? {}, new Date(DEFAULT_BASE)), result.order.form);
    const check = (at: typeof snapshot, knowledge: typeof source = source) => revalidate(result.decision, at, { knowledge, branchNames }, result.order.form).action;
    assert.equal(check(snapshot), "keep", name);
    // La planilla cambió el importe, o sacó la tarifa de la zona.
    const zones = source?.deliveryZones?.() ?? [];
    const withZones = (changed: typeof zones) => Object.assign(Object.create(source), { deliveryZones: () => changed }) as typeof source;
    assert.equal(check(snapshot, withZones(zones.map((z) => (z.fare === null ? z : { ...z, fare: { ...z.fare, upTo: 7000 } })))), "recalculate", name);
    assert.equal(check(snapshot, withZones(zones.map((z) => ({ ...z, fare: null })))), "recalculate", name);
    // Revisión de Codex: cambió el límite, y el importe sigue figurando en la fila.
    assert.equal(check(snapshot, withZones(zones.map((z) => (z.fare === null ? z : { ...z, fare: { ...z.fare, limitKm: 0.5 } })))), "recalculate", name);
    assert.equal(check(snapshot, withZones([])), "recalculate", name);
    // Se apagó el servicio de mapas.
    assert.notEqual(check({ ...snapshot, config: { ...snapshot.config, geolocation: undefined } }), "keep", name);
    // Es otro día.
    assert.notEqual(check({ ...snapshot, now: new Date(new Date(snapshot.now).getTime() + 24 * 3_600_000) }), "keep", name);
    // Lo que queda guardado no lleva ni la dirección ni las coordenadas.
    // (La nota de un pedido lleva el recorrido para el operador, como siempre: es una nota interna de la misma conversación.)
    const stored = JSON.stringify([result.decision, result.order.form]);
    for (const secret of ["1234", "Inventada 1", "-34.61", "-58.41"]) assert.equal(stored.includes(secret), false, `${name}: quedó "${secret}"`);
  }
});

test("regla general de fuera de horario · en todos los recorridos, «mañana a las 9» decidido a las 23:52 se mantiene a las 23:58 y no vale a las 00:02", async () => {
  // El caso de la revisión de Codex, para todo caso del conjunto que de noche dice cuándo se retoma: el precio o el costo que confirma
  // una persona, la consulta de envío, el cierre redactado, el aviso de una derivación, las preguntas del pedido, el magistral, la cobertura.
  const reasons = new Set<string>();
  let checked = 0;
  for (const k of CASES) {
    if (k.base === undefined || !/T23:30:00/.test(k.base) || !k.base.startsWith("2026-12-15") || k.state?.nowMinute !== undefined) continue;
    // Martes 22:52 de Argentina: con la hora que suma el simulador, se decide a las 23:52.
    const late = new Date("2026-12-16T01:52:00.000Z");
    const { source, branchNames } = KNOWLEDGE[k.knowledge ?? "muestra"]();
    const result = await simulate(k, KNOWLEDGE[k.knowledge ?? "muestra"](), { base: late });
    const d = result.decision;
    if (d.text === null || d.action === "silent" || !/mañana (?:a|desde) las 9/.test(d.text)) continue;
    const snapshot = withOrderForm(buildSnapshot(k.messages, k.state ?? {}, late), result.order.form);
    const at = (minutes: number) => revalidate(d, { ...snapshot, now: new Date(new Date(snapshot.now).getTime() + minutes * 60_000) }, { knowledge: source, branchNames }, result.order.form);
    // El aviso de la espera depende de los minutos que pasaron: lo que importa acá es el cambio de fecha.
    if (d.reason !== "WAIT_NOTICE") assert.equal(at(6).action, "keep", `${k.name}: a las 23:58 ${at(6).reason}`);
    assert.notEqual(at(10).action, "keep", `${k.name}: a las 00:02 se mantuvo «${d.text}»`);
    reasons.add(`${d.action} ${d.template ?? d.reason}`);
    checked++;
  }
  assert.ok(checked >= 40 && reasons.size >= 8, `${checked} casos, ${[...reasons].join(", ")}`);
});

test("18/12 · el texto de que el costo lo confirma una persona se arma de nuevo si el chat cerró", async () => {
  const k = CASES.find((x) => x.name === "costo-envio-en-la-franja-de-duda-pasa-a-una-persona-actual")!;
  const result = await runCase(k);
  const { source, branchNames } = KNOWLEDGE[k.knowledge!]();
  const snapshot = withOrderForm(buildSnapshot(k.messages, k.state ?? {}, new Date(DEFAULT_BASE)), result.order.form);
  assert.equal(revalidate(result.decision, snapshot, { knowledge: source, branchNames }, result.order.form).action, "keep");
  const night = withOrderForm(buildSnapshot(k.messages, k.state ?? {}, new Date("2026-12-15T23:30:00.000Z")), result.order.form);
  assert.equal(revalidate({ ...result.decision, decidedAt: new Date("2026-12-15T23:30:00.000Z") }, { ...night, messages: snapshot.messages }, { knowledge: source, branchNames }, result.order.form).action, "recalculate");
});

test("una conversación a mano se decide turno por turno: con la ficha del paso anterior, un mensaje ya leído no vuelve al modelo", async () => {
  const k = CASES.find((x) => x.name === "toma-retiro-una-pregunta-por-vez")!;
  const options = { base: new Date(DEFAULT_BASE) };
  const first = await simulate({ ...k, messages: k.messages.slice(0, 1) }, KNOWLEDGE.muestra(), options);
  assert.deepEqual(first.modelCalls.map((c) => c.task), ["extract"]);
  const second = await simulate(k, KNOWLEDGE.muestra(), { ...options, priorForm: first.order.form });
  assert.deepEqual([second.modelCalls.length, second.decision.reason, formItems(second.order.form)], [0, "ORDER_QUESTION", ["jarabe inventado | ?"]]);
});

test("la foto no comparte listas con quien la pidió: un cambio posterior no entra a mitad de la simulación", async () => {
  const k = CASES.find((x) => x.name === "pedido-por-el-menu-dos-productos")!;
  const labels: string[] = [];
  const running = simulate({ ...k, state: { ...k.state, labels } }, KNOWLEDGE.muestra(), { base: new Date(DEFAULT_BASE) });
  labels.push("ia_pausa");
  const result = await running;
  assert.deepEqual([result.decision.reason, result.summary?.ok], ["ORDER_FLOW_CLOSED", true]);
});

test("la simulación no depende de lo que cambie afuera mientras corre", async () => {
  const k = CASES.find((x) => x.name === "pedido-por-el-menu-dos-productos")!;
  // Dos fotos no comparten el alcance.
  const one = buildSnapshot(k.messages, k.state ?? {}, new Date(DEFAULT_BASE));
  const other = buildSnapshot(k.messages, k.state ?? {}, new Date(DEFAULT_BASE));
  assert.ok(one.config.scopes[0] !== other.config.scopes[0]);
  // El conocimiento es el del comienzo, también para la nota.
  const knowledge = KNOWLEDGE.muestra();
  const running = simulate(k, knowledge, { base: new Date(DEFAULT_BASE) });
  (knowledge as { source: unknown }).source = null;
  (knowledge as { branchNames: unknown }).branchNames = {};
  const result = await running;
  assert.ok(result.note?.includes("TKL Inventada A"));
});

test("una foto con un mensaje posterior a la hora de la simulación no se corre", async () => {
  const k = CASES.find((x) => x.name === "horarios-de-hoy")!;
  await assert.rejects(simulate({ ...k, messages: [{ ...k.messages[0], minute: 120 }] }, KNOWLEDGE.muestra(), { base: new Date(DEFAULT_BASE) }), /posterior/);
  for (const c of CASES) assert.ok(c.messages.every((m) => m.minute <= (c.state?.nowMinute ?? 60)), c.name);
});

test("si el filtro corrió para un resumen que no salió, no se informa que no corrió", async () => {
  const result = await simulate({ messages: [{ from: "cliente", minute: 0, text: "¿Hacen envíos? Mi DNI es 30111222" }], state: { branchId: "suc-inventada-a" } },
    KNOWLEDGE.muestra(), { base: new Date(DEFAULT_BASE) });
  const shown = formatResult(result, { showModelInput: false, showNote: false }).join(" | ");
  assert.ok(!shown.includes("no corrió") && !shown.includes("30111222"), shown);
});

const cli = (...args: string[]) => {
  const r = spawnSync(process.execPath, [...process.execArgv, path.resolve(__dirname, "../../../../scripts/agente-simulador.ts"), ...args], { encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

test("el script: opciones mal escritas se rechazan sin repetir lo que se escribió", () => {
  // Una opción sin su valor no se come a la siguiente.
  const eaten = cli("--sucursal", "suc-inventada-a", "--mensaje", "¿A qué hora cierran hoy?", "--etiqueta", "--asignada");
  assert.deepEqual([eaten.code, eaten.out.includes("ANSWERED")], [2, false]);
  // Lo que no se reconoce no se repite.
  for (const args of [["--mensaje", "Hola", "--sucursal", "Lunoria Nimbo"], ["--caso", "Lunoria Nimbo"], ["--mensaje", "Hola", "Lunoria Nimbo"], ["--grupo", "Lunoria Nimbo"]]) {
    const r = cli(...args);
    assert.deepEqual([r.code, r.out.includes("Lunoria")], [2, false], args.join(" "));
  }
  // Opciones que no van juntas: no se da por verificado algo que no se abrió.
  assert.equal(cli("--caso", "horarios-de-hoy", "--planilla", "no-existe.xlsx").code, 2);
  assert.equal(cli("--planilla", "no-existe.xlsx").code, 2);
  assert.equal(cli("--lista", "--mensaje", "hola").code, 2);
});

test("el script: corre un caso, y una conversación a mano muestra qué se decide al llegar cada mensaje del cliente", () => {
  const one = cli("--caso", "horarios-de-hoy");
  assert.deepEqual([one.code, one.out.includes("Coincide con lo esperado.")], [0, true]);
  // La decisión sobre la pregunta se ve aunque después haya escrito un operador.
  const steps = cli("--sucursal", "suc-inventada-a", "--mensaje", "¿A qué hora cierran hoy?", "--mensaje", "operador: Hola", "--mensaje", "Gracias");
  assert.equal(steps.code, 0);
  assert.ok(steps.out.includes("al llegar el mensaje 1:  reply · ANSWERED") && steps.out.includes("al llegar el mensaje 3:  silent · HUMAN_WROTE"), steps.out);
  // Por defecto, el detalle del último paso; con --detalle, el de cada paso.
  const details = (out: string) => out.split("decisión:").length - 1;
  assert.equal(details(steps.out), 1);
  assert.equal(details(cli("--sucursal", "suc-inventada-a", "--mensaje", "¿A qué hora cierran hoy?", "--mensaje", "operador: Hola", "--mensaje", "Gracias", "--detalle").out), 2);
  // La nota del resumen, solo si se pide.
  const order = ["--sucursal", "suc-inventada-a", "--mensaje", "Pedir medicamentos", "--mensaje", "una crema", "--mensaje", "menu: ✅ ¡Listo! En breve te atiende una persona"];
  assert.ok(!cli(...order).out.includes("Revisar contra la conversación"));
  assert.ok(cli(...order, "--ver-resumen").out.includes("Revisar contra la conversación"));
});

test("el script, con una planilla: acepta un id como los de la base y rechaza un id o un nombre con forma de dato", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "simulador-planilla-"));
  try {
    const write = (name: string, tables: Tables) => { const file = path.join(dir, name); fs.writeFileSync(file, build(tables)); return file; };
    const swapped = (from: string, to: string) => JSON.parse(JSON.stringify(filled()).split(from).join(to)) as Tables;
    const ask = (file: string, branch: string) => cli("--planilla", file, "--ahora", DEFAULT_BASE, "--sucursal", branch, "--mensaje", "¿A qué hora cierran hoy?");

    // La planilla de muestra, tal cual.
    const sample = ask(write("muestra.xlsx", filled()), "suc-inventada-a");
    assert.deepEqual([sample.code, sample.out.includes("ANSWERED")], [0, true], sample.out);
    // Un id como los de la base: 25 letras y cifras, aunque traiga una tirada larga de cifras.
    const cuid = "clz9k2m4x0000123abcd5efgh";
    const real = ask(write("cuid.xlsx", swapped("suc-inventada-a", cuid)), cuid);
    assert.deepEqual([real.code, real.out.includes("ANSWERED")], [0, true], real.out);
    // Un id o un nombre con forma de dato: no se usa, y no se repite.
    for (const [from, to] of [["suc-inventada-a", "dni-30111222"], ["suc-inventada-a", "suc-30111222"], ["Sucursal Inventada A", "Mostrador DNI 30111222"]]) {
      const bad = ask(write("dato.xlsx", swapped(from, to)), "suc-inventada-b");
      assert.deepEqual([bad.code, bad.out.includes("30111222"), bad.out.includes("ANSWERED")], [2, false, false], `${to}: ${bad.out}`);
    }
    // Si falta otra hoja, el error dice cuál.
    const missing = filled();
    delete missing.Horarios;
    const noSheet = ask(write("sin-hoja.xlsx", missing), "suc-inventada-b");
    assert.deepEqual([noSheet.code, noSheet.out.includes('Hoja "Horarios"')], [2, true], noSheet.out);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("lo que se muestra no trae el texto del cliente, salvo que se pida lo que recibió el modelo", async () => {
  const k = CASES.find((x) => x.name === "consulta-sin-tema-claro")!;
  const result = await runCase(k);
  const quiet = formatResult(result, { showModelInput: false, showNote: false }).join(" | ");
  assert.ok(!quiet.includes("la tos") && quiet.includes("NO_CLEAR_TOPIC"));
  assert.ok(formatResult(result, { showModelInput: true, showNote: false }).join(" | ").includes("la tos"));
});

test("el simulador no usa la red ni el modelo real", async () => {
  const realFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = (async () => { networkCalls++; throw new Error("sin red en las pruebas"); }) as typeof fetch;
  // Que una clave cargada en el entorno no cambia nada lo comprueba la prueba de los modelos.
  try {
    for (const k of CASES) await runCase(k);
    assert.equal(networkCalls, 0);
  } finally { globalThis.fetch = realFetch; }
  // Y en el código: ni el motor, ni los casos, ni el script importan el adaptador del modelo real, la base o el canal.
  const root = path.resolve(__dirname, "../../../..");
  for (const file of ["src/lib/agent/sim/runner.ts", "src/lib/agent/sim/cases.ts", "scripts/agente-simulador.ts"]) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(imports.length > 0, file);
    for (const spec of imports) {
      assert.ok(!/anthropic|prisma|@\/lib\/db|call-center|emozion|node:https?|node:net|undici|axios/i.test(spec), `${file} importa ${spec}`);
    }
    assert.ok(!/process\.env|fetch\(/.test(source), `${file} lee el entorno o llama a la red`);
  }
});

// Probar 17/12, caso 6: fuera de horario el cliente espera hasta la mañana. Todo lo que el agente contesta solo en horario (sin dejarlo
// para una persona) lo contesta también fuera de horario: el mismo caso, a la noche, no pasa a una persona.
test("fuera de horario se contesta lo mismo que en horario: ningún caso que se contesta solo pasa a una persona a la noche", async () => {
  const NIGHT = new Date("2026-12-15T23:30:00.000Z");
  const changed: string[] = [];
  let looked = 0;
  for (const k of CASES) {
    if (k.base !== undefined) continue;
    const knowledge = KNOWLEDGE[k.knowledge ?? "muestra"]();
    const hours = knowledge.source?.callCenter?.(NIGHT) ?? null;
    if (hours === null) continue;
    const day = await runCase(k);
    if ((day.decision.action !== "reply" && day.decision.action !== "suggest") || day.decision.needsHuman) continue;
    looked++;
    const night = await simulate(k, KNOWLEDGE[k.knowledge ?? "muestra"](), { base: NIGHT });
    if (night.decision.action !== day.decision.action || night.decision.needsHuman) changed.push(`${k.name}: ${night.decision.action}:${night.decision.reason}`);
  }
  assert.ok(looked >= 60, `casos mirados: ${looked}`);
  assert.deepEqual(changed, []);
});

Promise.all(pending).then(() => {
  console.log(`\nagent/sim/cases: ${passed} ok, ${failures.length} fail`);
  if (failures.length > 0) process.exit(1);
});
