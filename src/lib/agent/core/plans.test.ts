/**
 * El plan anticonceptivos (core/plans.ts). Datos inventados.
 *
 *   npx tsx src/lib/agent/core/plans.test.ts
 */
import assert from "node:assert/strict";
import { insurerOutcome } from "./insurer-reply";
import { isContraceptivePlan, namesContraceptive, withContraceptivePlan, withoutContraceptivePlan, withoutVariantBase } from "./plans";
import { addItem, emptyForm, parseOrderForm, removeItem, setField, setInsurers, settlePlan, type OrderForm } from "./order-form";
import { KNOWLEDGE } from "../sim/cases";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
const PLAN = "os-alfa-anticonceptivos";
const INSURERS = [{ id: "os-alfa", kind: "obra_social" }, { id: PLAN, kind: "obra_social" }, { id: "os-beta", kind: "obra_social" }, { id: "p-x", kind: "programa" }, { id: "p-x-anticonceptivos", kind: "programa" }] as const;

test("la común pasa a ser el plan, si la planilla lo tiene", () => {
  assert.deepEqual(withContraceptivePlan(["os-alfa", "os-beta"], INSURERS), [PLAN, "os-beta"]);
  assert.deepEqual(withContraceptivePlan(["os-alfa", PLAN], INSURERS), [PLAN]);
  assert.deepEqual(withContraceptivePlan(["os-alfa"], [INSURERS[0]]), ["os-alfa"]);
  assert.deepEqual(withContraceptivePlan(["p-x"], INSURERS), ["p-x"]);
  assert.deepEqual(withoutContraceptivePlan([PLAN, "os-beta"]), ["os-alfa", "os-beta"]);
  assert.deepEqual([isContraceptivePlan(PLAN), isContraceptivePlan("os-alfa"), isContraceptivePlan("-anticonceptivos")], [true, false, false]);
});
test("la común y su variante: vale la variante", () => {
  assert.deepEqual(withoutVariantBase(["os-alfa", "os-alfa-delta"]), ["os-alfa-delta"]);
  assert.deepEqual(withoutVariantBase(["os-alfa-delta", "os-alfa", "os-beta"]), ["os-alfa-delta", "os-beta"]);
  assert.deepEqual(withoutVariantBase(["os-alfa"]), ["os-alfa"]);
  assert.deepEqual(withoutVariantBase(["os-alfa", "os-alfar"]), ["os-alfa", "os-alfar"], "otra que empieza igual no es una variante");
  assert.deepEqual(withoutVariantBase(["os-alfa", PLAN]), ["os-alfa", PLAN], "el plan anticonceptivos tiene su propia regla");
});
test("las palabras", () => {
  for (const t of ["pastillas anticonceptivas", "un ANTICONCEPTIVO", "anticonceptibas", "anticonseptivos", "tomo anticoncepción oral", "anovulatorios", "no consigo mis anticonceptivos", "¿no tienen anticonceptivos?"]) assert.equal(namesContraceptive(t), true, t);
  for (const t of ["preservativos", "un jarabe", "la pastilla del día después", "anticonceptivo de emergencia", "concepto", "No tomo anticonceptivos, es para un jarabe", "no es un anticonceptivo", "No estoy tomando anticonceptivos"]) assert.equal(namesContraceptive(t), false, t);
});
test("qué se contesta, según cómo lo recibe", () => {
  const { source, branchNames } = KNOWLEDGE.zonas_plan();
  const at = (mode: "pickup" | "delivery" | "inquiry", branchId: string | null) => { const o = insurerOutcome(PLAN, { knowledge: source!, mode, branchId, branchNames }); return o.ok ? o.text : o.reason; };
  const choose = "Con Alfa Plan Anticonceptivos atendemos en CABA: Ámbar, y en Provincia: Rosal (Pueblo Inventado). Podés retirar ahí o te lo enviamos: dentro de CABA es sin cargo. ¿Qué te queda mejor?";
  assert.equal(at("inquiry", null), "Sí, trabajamos con Alfa Plan Anticonceptivos en CABA: Ámbar, y en Provincia: Rosal (Pueblo Inventado).");
  for (const [mode, branch] of [["inquiry", "s-jazmin"], ["pickup", "s-jazmin"], ["pickup", "s-laurel"], ["pickup", null]] as const) assert.equal(at(mode, branch), choose, `${mode} ${branch}`);
  assert.match(at("pickup", "s-ambar"), /^Sí, en TKL Ámbar trabajamos con Alfa Plan Anticonceptivos\./);
  // La sucursal que despacha no es una de las del plan: el envío sale igual.
  assert.equal(at("delivery", null), "Sí, trabajamos con Alfa Plan Anticonceptivos. El envío dentro de CABA es sin cargo. Un operador te confirma la cobertura de tu receta.");
});

test("la ficha: el plan va y vuelve con los ítems, y la sucursal que no lo atiende deja de valer", () => {
  const at = { at: 1, messageId: "m1", by: "cliente" as const };
  const settle = (f: OrderForm) => settlePlan(f, INSURERS.map((i) => ({ ...i, names: [i.id], status: "se_trabaja" as const })), () => ["s1"], (id) => id, (id) => id, at);
  const f = emptyForm("c", 0);
  setField(f, "mode", "pickup", "cliente", at);
  setField(f, "branch", "s2", "cliente", at);
  setField(f, "coverage", "obra_social", "cliente", at);
  setInsurers(f, ["os-alfa"], (id) => id, at);
  const item = addItem(f, { product: "Marcaficticia", presentation: null, concentration: null, quantity: null, contraceptive: true }, null, at);
  settle(f);
  assert.deepEqual([f.insurerIds, f.branch.value, f.branch.state], [[PLAN], null, "falta_confirmar"]);
  assert.deepEqual(parseOrderForm(JSON.parse(JSON.stringify(f))), f);
  assert.equal(parseOrderForm({ ...JSON.parse(JSON.stringify(f)), contraceptive: "sí" }), null);
  removeItem(f, item.id, at);
  settle(f);
  assert.deepEqual(f.insurerIds, ["os-alfa"]);
  // Con un operador a cargo, la sucursal del pedido no se toca.
  const taken = { ...emptyForm("c", 0), taken: true, contraceptive: true as const, insurerIds: ["os-alfa"] };
  setField(taken, "mode", "pickup", "cliente", at); setField(taken, "branch", "s2", "cliente", at); setField(taken, "coverage", "obra_social", "cliente", at);
  settle(taken);
  assert.deepEqual([taken.insurerIds, taken.branch.value], [[PLAN], "s2"]);
});

console.log(`${passed} ok, ${failures.length} fail`);
process.exit(failures.length > 0 ? 1 : 0);
