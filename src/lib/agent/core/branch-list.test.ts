/**
 * La lista de sucursales agrupada por zona, y las preguntas que la llevan. Datos inventados.
 *
 *   npx tsx src/lib/agent/core/branch-list.test.ts
 */
import assert from "node:assert/strict";
import { branchesInText, hasTwoZones, type ListedBranch } from "./branch-list";
import { askBranchText, matchBranch, readBranchDialog, askBranchAmongText } from "./branch-question";
import { askPickupBranchText } from "./order-texts";
import { askedIn } from "./order-texts";
import { emptyForm } from "./order-form";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const b = (name: string, locality: string | null): ListedBranch => ({ id: name.toLowerCase().replace(/\s+/g, "-"), name, locality });
// Cargadas en cualquier orden, con y sin "TKL" adelante.
const CHAIN = [b("Tilo", "CABA"), b("Laurel", "Villa Ficticia"), b("Ámbar", "Ciudad Autónoma de Buenos Aires"), b("TKL Rosal", "Pueblo Inventado"), b("Villa Ficticia", "Villa Ficticia"), b("Ceibo", "Capital Federal")];
const FULL = "En CABA: Ámbar, Ceibo y Tilo. En Provincia: Rosal (Pueblo Inventado), Villa Ficticia y Laurel (Villa Ficticia).";

test("la pregunta general: por zona, en orden alfabético, sin TKL y sin repetir la localidad que ya es el nombre", () => {
  assert.equal(askBranchText(CHAIN), `¿Por qué sucursal consultás? ${FULL}`);
});
test("la del retiro mantiene su pregunta, con la misma lista", () => {
  assert.equal(askPickupBranchText(CHAIN), `¿En qué sucursal lo retirás? ${FULL}`);
});
test("con una sola zona, o sin la localidad de alguna, la lista es corrida", () => {
  const one = [b("Tilo", "CABA"), b("Ceibo", "CABA")];
  assert.equal(hasTwoZones(one), false);
  assert.equal(askBranchText(one), "¿Por qué sucursal consultás? Tenemos TKL Tilo y TKL Ceibo.");
  assert.equal(askPickupBranchText([b("Tilo", "CABA"), b("Rosal", null)]), "¿En qué sucursal lo retirás? Tenemos TKL Tilo y TKL Rosal.");
});
test("en medio de una oración: agrupada; con una sola, por su nombre", () => {
  assert.equal(branchesInText([CHAIN[0], CHAIN[5], CHAIN[3]], CHAIN), "en CABA: Ceibo y Tilo, y en Provincia: Rosal (Pueblo Inventado)");
  assert.equal(branchesInText([CHAIN[0], CHAIN[5]], CHAIN), "en CABA: Ceibo y Tilo");
  assert.equal(branchesInText([CHAIN[3]], CHAIN), "en TKL Rosal");
  assert.equal(branchesInText([b("Tilo", "CABA"), b("Ceibo", "CABA")], [b("Tilo", "CABA"), b("Ceibo", "CABA")]), "en TKL Tilo y TKL Ceibo");
});
test("la respuesta del cliente se lee igual con la pregunta nueva y con la de antes", () => {
  for (const ask of [askBranchText(CHAIN), "¿De qué sucursal? Tenemos TKL Tilo y TKL Rosal."]) {
    const dialog = (answer: string) => readBranchDialog([{ author: "customer", text: "¿A qué hora cierran?" }, { author: "agent", text: ask }, { author: "customer", text: answer }], CHAIN);
    assert.equal(dialog("en la del rosal").branchId, CHAIN[3].id);
    assert.equal(dialog("ambar").branchId, CHAIN[2].id);
    assert.deepEqual(dialog("villa ficticia").among, ["laurel", "villa-ficticia"]);
    // Copiar la pregunta no es elegir.
    assert.equal(dialog(ask).branchId, null);
  }
});
test("«¿Cuál de ellas?» sola, sin la pregunta general antes, también se lee", () => {
  const ask = askBranchAmongText(["Laurel", "Villa Ficticia"]);
  const dialog = readBranchDialog([{ author: "customer", text: "¿A qué hora cierra la de Villa Ficticia?" }, { author: "agent", text: ask }, { author: "customer", text: "Laurel" }], CHAIN);
  assert.equal(dialog.asked, true);
  assert.equal(dialog.pending, true);
  assert.equal(dialog.pendingFrom, 1);
  assert.equal(dialog.branchId, "laurel");
  const byName = readBranchDialog([{ author: "customer", text: "¿…?" }, { author: "agent", text: ask }, { author: "customer", text: "villa ficticia" }], CHAIN);
  assert.equal(byName.branchId, "villa-ficticia");
  // Una que no se ofreció no queda elegida.
  assert.equal(readBranchDialog([{ author: "customer", text: "¿…?" }, { author: "agent", text: ask }, { author: "customer", text: "Rosal" }], CHAIN).branchId, null);
});
test("la pregunta del retiro se reconoce con la lista nueva", () => {
  assert.equal(askedIn(askPickupBranchText(CHAIN), emptyForm("k", 0))?.kind, "pickup_branch");
  assert.equal(askedIn("¿En qué sucursal lo retirás? Tenemos TKL Tilo y TKL Rosal.", emptyForm("k", 0))?.kind, "pickup_branch");
});
test("un nombre con tilde se reconoce escrito sin tilde", () => {
  assert.deepEqual(matchBranch("la de ambar", CHAIN), { kind: "one", id: CHAIN[2].id });
});

console.log(`\n${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
