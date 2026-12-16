/**
 * Servicios (16/12): varios a la vez, "aplicaciones" sin decir cuál, "todas menos…" y la
 * alternativa sin repetir el nombre. Datos inventados.
 *
 *   npx tsx src/lib/agent/core/service-flow.test.ts
 */
import assert from "node:assert/strict";
import type { KnownBranch } from "./branch-question";
import { asksSpecificApplication, serviceAnswer, servicesAsked, servicesOf, type ServiceAnswerInput, type ServiceRow } from "./service-flow";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const BRANCHES: KnownBranch[] = [
  { id: "tilo", name: "Tilo", locality: "CABA" }, { id: "ambar", name: "Ámbar", locality: "CABA" }, { id: "rosal", name: "Rosal", locality: "Pueblo Inventado" },
  { id: "villa", name: "Villa Ficticia", locality: "Villa Ficticia" }, { id: "laurel", name: "Laurel", locality: "Villa Ficticia" },
];
const row = (branchId: string, service: string, available = true, extra: Partial<ServiceRow> = {}): ServiceRow =>
  ({ key: `servicios/${branchId}/${service}`, branchId, service, available, conditions: null, alternativeBranchId: null, ...extra });
const INY = "Inyecciones", VAC = "Aplicación de vacunas";
/** Los dos servicios en todas, menos donde se diga. */
const rows = (no: Partial<Record<string, string[]>> = {}, extra: (id: string, service: string) => Partial<ServiceRow> = () => ({})) =>
  BRANCHES.flatMap((b) => [INY, VAC].map((s) => row(b.id, s, !(no[s] ?? []).includes(b.id), extra(b.id, s))));
const answer = (services: ServiceAnswerInput["services"], place: ServiceAnswerInput["place"], extra: Partial<ServiceAnswerInput> = {}) => serviceAnswer({
  services, place, branches: BRANCHES, allKnown: true, general: false,
  address: (id) => (id === "tilo" ? { address: "Av. Inventada 2318", locality: "CABA" } : null),
  hoursToday: (id) => ({ key: `horarios/${id}/2`, day: { when: "today", dayName: "martes", holiday: false, ranges: [{ from: "08:30", to: "20:30" }] } }), ...extra,
});
const at = (id: string): ServiceAnswerInput["place"] => ({ kind: "branches", ids: [id], by: "name" });
const only = (kind: "inyecciones" | "vacunas", r: ServiceRow[]) => servicesOf([kind], r)!;

test("la alternativa: el nombre una vez, la dirección con la localidad y el horario", () => {
  const r = answer(only("inyecciones", rows({ [INY]: ["laurel"] }, (id) => (id === "laurel" ? { alternativeBranchId: "tilo" } : {}))), at("laurel"));
  assert.equal(r?.text, "En TKL Laurel no aplicamos inyecciones. Te recomendamos TKL Tilo, en Av. Inventada 2318 (CABA). Hoy abre de 8:30 a 20:30.");
});
test("la alternativa sin dirección cargada", () => {
  const r = answer(only("inyecciones", rows({ [INY]: ["laurel"] }, (id) => (id === "laurel" ? { alternativeBranchId: "rosal" } : {}))), at("laurel"));
  assert.equal(r?.text, "En TKL Laurel no aplicamos inyecciones. Te recomendamos TKL Rosal. Hoy abre de 8:30 a 20:30.");
});
test("faltan una o dos: todas menos esas; si faltan más, la lista por zona", () => {
  assert.equal(answer(only("inyecciones", rows({ [INY]: ["laurel"] })), { kind: "any" })?.text, "Aplicamos inyecciones en todas nuestras sucursales menos TKL Laurel, en el horario de cada sucursal.");
  assert.equal(answer(only("inyecciones", rows({ [INY]: ["laurel", "rosal"] })), { kind: "any" })?.text, "Aplicamos inyecciones en todas nuestras sucursales menos TKL Rosal y TKL Laurel, en el horario de cada sucursal.");
  assert.equal(answer(only("inyecciones", rows({ [INY]: ["laurel", "rosal", "villa"] })), { kind: "any" })?.text, "Aplicamos inyecciones en CABA: Ámbar y Tilo, en el horario de cada sucursal.");
  assert.equal(answer(only("inyecciones", rows()), { kind: "any" })?.text, "Aplicamos inyecciones en todas nuestras sucursales, en el horario de cada sucursal.");
});
test("«todas menos» queda anotado, y solo se dice si la hoja dice que no y están todas las sucursales", () => {
  assert.equal(answer(only("inyecciones", rows({ [INY]: ["laurel"] })), { kind: "any" })?.all, true);
  const missing = rows().filter((r) => r.branchId !== "laurel");
  const listed = "Aplicamos inyecciones en CABA: Ámbar y Tilo, y en Provincia: Rosal (Pueblo Inventado) y Villa Ficticia, en el horario de cada sucursal.";
  assert.equal(answer(only("inyecciones", missing), { kind: "any" })?.text, listed);
  assert.equal(answer(only("inyecciones", rows({ [INY]: ["laurel"] })), { kind: "any" }, { allKnown: false })?.text, listed);
  assert.equal(answer(only("inyecciones", missing), { kind: "any" })?.all, false);
});
test("la nombrada no lo tiene y no hay alternativa: en todas las demás", () => {
  assert.equal(answer(only("inyecciones", rows({ [INY]: ["laurel"] })), at("laurel"))?.text, "En TKL Laurel no aplicamos inyecciones. Sí en todas las demás, en el horario de cada sucursal.");
  assert.equal(answer(only("inyecciones", rows({ [INY]: ["laurel", "rosal"] })), at("laurel"))?.text, "En TKL Laurel no aplicamos inyecciones. Sí en todas las demás menos TKL Rosal, en el horario de cada sucursal.");
});
test("los dos servicios juntos, con las condiciones de cada uno", () => {
  const both = servicesOf(["vacunas", "inyecciones"], rows({}, (_, s) => ({ conditions: s === VAC ? "Con orden médica." : "Con receta." })))!;
  assert.equal(answer(both, at("tilo"))?.text, "Sí, en TKL Tilo aplicamos inyecciones y vacunas. Hoy TKL Tilo abre de 8:30 a 20:30. Inyecciones: Con receta. Vacunas: Con orden médica.");
  assert.deepEqual(answer(both, at("tilo"))?.usedKeys, ["horarios/tilo/2", `servicios/tilo/${VAC}`, `servicios/tilo/${INY}`]);
  // Una sola condición va tal cual, sin decir de qué servicio es (16/12).
  const one = servicesOf(["vacunas", "inyecciones"], rows({}, (_, s) => ({ conditions: s === VAC ? null : "Tené en cuenta esto." })))!;
  assert.ok(answer(one, at("tilo"))?.text.endsWith("20:30. Tené en cuenta esto."));
  const same = servicesOf(["vacunas", "inyecciones"], rows({}, () => ({ conditions: "Con receta." })))!;
  assert.ok(answer(same, at("tilo"))?.text.endsWith("20:30. Con receta."));
});
test("los dos juntos en la sucursal nombrada, aunque en otra falte uno", () => {
  const both = servicesOf(["vacunas", "inyecciones"], rows({ [VAC]: ["laurel"] }))!;
  assert.equal(answer(both, at("tilo"))?.text, "Sí, en TKL Tilo aplicamos inyecciones y vacunas. Hoy TKL Tilo abre de 8:30 a 20:30.");
});
test("ninguno de los dos en esa sucursal", () => {
  const both = servicesOf(["vacunas", "inyecciones"], rows({ [INY]: ["laurel"], [VAC]: ["laurel"] }))!;
  assert.equal(answer(both, at("laurel"))?.text, "En TKL Laurel no aplicamos inyecciones ni vacunas. Sí en todas las demás, en el horario de cada sucursal.");
});
test("uno sí y el otro no: se dice cada uno, sin repetir el horario", () => {
  const mixed = servicesOf(["vacunas", "inyecciones"], rows({ [VAC]: ["laurel"] }, (id, s) => (id === "laurel" && s === VAC ? { alternativeBranchId: "tilo" } : {})))!;
  assert.equal(answer(mixed, at("laurel"))?.text,
    "Sí, en TKL Laurel aplicamos inyecciones. Hoy TKL Laurel abre de 8:30 a 20:30. En TKL Laurel no aplicamos vacunas. Te recomendamos TKL Tilo, en Av. Inventada 2318 (CABA). Hoy abre de 8:30 a 20:30.");
});
test("«aplicaciones» sin decir cuál: si de uno no hay dato, se contesta el otro; si lo nombró, no", () => {
  const some = rows().filter((r) => !(r.branchId === "laurel" && r.service === VAC));
  const both = servicesOf(["vacunas", "inyecciones"], some)!;
  assert.equal(answer(both, at("laurel"), { general: true })?.text, "Sí, en TKL Laurel aplicamos inyecciones. Hoy TKL Laurel abre de 8:30 a 20:30.");
  assert.equal(answer(both, at("laurel")), null);
});
test("el resguardo por palabras: uno, varios o «aplicaciones»", () => {
  const kinds = (text: string) => { const r = servicesAsked(text, rows()); return r === null ? null : { kinds: r.services.map((s) => s.kind), general: r.general }; };
  assert.deepEqual(kinds("¿aplican vacunas?"), { kinds: ["vacunas"], general: false });
  assert.deepEqual(kinds("¿aplican vacunas e inyecciones?"), { kinds: ["inyecciones", "vacunas"], general: false });
  assert.deepEqual(kinds("Hola, hacen aplicaciones?"), { kinds: ["inyecciones", "vacunas"], general: true });
  assert.deepEqual(kinds("¿me pueden aplicar un inyectable?"), { kinds: ["inyecciones"], general: false });
  assert.equal(kinds("¿qué servicios tienen?"), null);
  assert.equal(kinds("¿me dan copia del carnet de vacunación?"), null);
});
test("«aplicaciones de» un producto puntual lo confirma una persona", () => {
  for (const text of ["¿hacen aplicaciones de Producto Ficticio?", "aplicacion de la toxina inventada?"]) assert.equal(asksSpecificApplication(text, true), true, text);
  for (const text of ["¿hacen aplicaciones?", "¿hacen aplicaciones de inyecciones?", "aplicaciones de vacunas", "¿hacen aplicaciones de lunes a viernes?", "¿me ponen una inyectable?", "¿me pueden aplicar una inyección?"]) assert.equal(asksSpecificApplication(text, true), false, text);
});

console.log(`\ncore/service-flow: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
