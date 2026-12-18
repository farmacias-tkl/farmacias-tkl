/**
 * Los descuentos y beneficios (hoja "Descuentos y beneficios", 17/12): qué se contesta. Datos inventados.
 *
 *   npx tsx src/lib/agent/core/benefits.test.ts
 */
import assert from "node:assert/strict";
import { benefitText, benefitsNamed, readBenefitTurn, type Benefit, type BenefitContext } from "./benefits";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
const BRANCHES = { a: "Ámbar", b: "Jazmín", c: "Rosal", d: "Laurel" };
const row = (o: Partial<Benefit["rows"][number]> = {}) => ({ category: "medicamentos" as const, percent: "20", amount: null, excludes: [], minimum: null, onePerPurchase: false, branchIds: [], ...o });
const benefit = (o: Partial<Benefit>): Benefit => ({ name: "Club Ficticio", aliases: [], insurerId: null, days: [], places: ["mostrador"], adds: [], notAdds: [], until: null, rows: [row()], ...o });
const CLUB = benefit({ aliases: ["Ficticio 365"], insurerId: "conv-club-ficticio", days: [3], notAdds: ["obra_social", "efectivo", "promociones"], rows: [row({ branchIds: ["a", "b", "c"] })] });
const DIARIO = benefit({ name: "Club Inventado", days: [5], notAdds: ["efectivo", "promociones"], rows: [row(), row({ category: "perfumeria_masiva", percent: "10", excludes: ["dermocosmetica"] })] });
const CUPON = benefit({ name: "Cupones Imaginarios", places: ["mostrador", "envio"], adds: ["obra_social", "efectivo"], notAdds: ["promociones"], rows: [row({ category: "toda_la_compra", percent: null, amount: "2000", minimum: "20000", onePerPurchase: true })] });
const WALLET = benefit({ name: "Billetera Inventada", days: [1], notAdds: ["obra_social", "efectivo", "promociones"] });
const CASH = benefit({ name: "pago en efectivo", notAdds: ["promociones"], rows: [row({ category: "toda_la_compra", percent: "21", branchIds: ["a"] }), row({ category: "toda_la_compra", percent: "15", branchIds: ["b", "c"] })] });
const ALL = [CLUB, DIARIO, CUPON, WALLET, CASH];
const ctx = (o: Partial<BenefitContext> = {}): BenefitContext => ({ branchId: null, namedBranchId: null, branchNames: BRANCHES, publicBranchIds: Object.keys(BRANCHES), asked: [], ...o });
const said = (b: Benefit, o: Partial<BenefitContext> = {}) => { const r = benefitText(b, ctx(o)); return r === null ? null : r.kind === "text" ? r.text : r.kind; };

test("el texto de cada beneficio lo arma el código", () => {
  assert.equal(said(CLUB), "Con Club Ficticio, los miércoles tenés 20% de descuento en medicamentos, sobre el precio de venta al público. Si ese día es feriado, no aplica. Vale solo en el mostrador, en todas las sucursales menos Laurel. No se suma al descuento de la obra social, al descuento por efectivo ni a las promociones.");
  assert.equal(said(DIARIO), "Con Club Inventado, los viernes tenés 20% de descuento en medicamentos y 10% en perfumería masiva, sobre el precio de venta al público. No incluye dermocosmética. Si ese día es feriado, no aplica. Vale solo en el mostrador. No se suma al descuento por efectivo ni a las promociones.");
  assert.equal(said(CUPON), "Con Cupones Imaginarios tenés $2.000 de descuento por compra si lo que queda a tu cargo, después de la obra social, es de $20.000 o más. Con menos no aplica. Es uno por compra. Vale en el mostrador y en envíos, no en la tienda online. Se suma al descuento de la obra social y al descuento por efectivo. No se suma a las promociones.");
});
test("un beneficio que cambia con la sucursal: con la sucursal se dice el suyo, y sin ella hay que preguntarla", () => {
  assert.equal(said(CASH), "branch");
  assert.equal(said(CASH, { branchId: "a" }), "Con pago en efectivo, en TKL Ámbar tenés 21% de descuento, sobre el precio de venta al público. Vale solo en el mostrador. No se suma a las promociones.");
  assert.equal(said(CASH, { branchId: "c" }), "Con pago en efectivo, en TKL Rosal tenés 15% de descuento, sobre el precio de venta al público. Vale solo en el mostrador. No se suma a las promociones.");
  assert.equal(said(CASH, { branchId: "d" }), "Con pago en efectivo, en TKL Laurel no aplica.");
});
test("si pregunta por un día, primero va si ese día aplica", () => {
  const day = (offset: number, date: string, dayName: string, holiday = false) => ({ offset, date, dayName, holiday });
  const general = said(CLUB) as string;
  assert.equal(said(CLUB, { asked: [day(0, "2026-12-15", "martes")] }), `Hoy no aplica: vale los miércoles. ${general}`);
  assert.equal(said(CLUB, { asked: [day(1, "2026-12-16", "miércoles")] }), `Mañana aplica. ${general}`);
  assert.equal(said(DIARIO, { asked: [day(10, "2026-12-25", "viernes", true)] }), `El viernes 25 de diciembre no aplica porque es feriado. ${said(DIARIO)}`);
  // Uno de todos los días no tiene nada que decir del día.
  assert.equal(said(CUPON, { asked: [day(0, "2026-12-15", "martes")] }), said(CUPON));
});
test("revisión 17/12: rubros con sucursales distintas, un mínimo común, y un día después de que vence", () => {
  // Cada rubro en su sucursal: no se ofrece el de una en la otra.
  const split = benefit({ name: "Club Inventado", rows: [row({ branchIds: ["a"] }), row({ category: "perfumeria", percent: "10", branchIds: ["b"] })] });
  assert.equal(said(split), "branch");
  assert.equal(said(split, { branchId: "a" }), "Con Club Inventado, en TKL Ámbar tenés 20% de descuento en medicamentos, sobre el precio de venta al público. Vale solo en el mostrador.");
  assert.equal(said(split, { namedBranchId: "b" }), "Con Club Inventado, en TKL Jazmín tenés 10% de descuento en perfumería, sobre el precio de venta al público. Vale solo en el mostrador.");
  // El mismo mínimo en todas las filas se dice; con mínimos distintos no hay una frase que valga.
  const floor = (second: string | null) => benefit({ name: "Club Inventado", rows: [row({ minimum: "20000" }), row({ category: "perfumeria", percent: "10", minimum: second })] });
  assert.match(said(floor("20000")) as string, /tenés 20% de descuento en medicamentos y 10% en perfumería, sobre el precio de venta al público si lo que queda a tu cargo, después de la obra social, es de \$20\.000 o más\. Con menos no aplica\./);
  assert.equal(said(floor(null)), null);
  // Pregunta por un día en que ya no está vigente.
  const ends = benefit({ name: "Club Inventado", days: [5], until: "2026-12-17" });
  assert.match(said(ends, { asked: [{ offset: 1, date: "2026-12-18", dayName: "viernes", holiday: false }] }) as string, /^Mañana no aplica: vale hasta el 17 de diciembre\. Con Club Inventado/);
  assert.match(said(ends, { asked: [{ offset: 0, date: "2026-12-11", dayName: "viernes", holiday: false }] }) as string, /^Hoy aplica\./);
});
test("una sucursal que nombra y no lo tiene", () => {
  assert.equal(said(CLUB, { namedBranchId: "d" }), `En TKL Laurel no vale. ${said(CLUB)}`);
  assert.equal(said(CLUB, { namedBranchId: "a" }), said(CLUB));
});
test("un nombre que no se puede escribir: no hay texto", () => {
  assert.equal(said(CLUB, { branchNames: { ...BRANCHES, d: "Laurel (ex 123)" } }), null);
});

const names = (text: string, insurerIds: string[] = []) => benefitsNamed(text, ALL, insurerIds).map((b) => b.name);
test("qué beneficio nombra", () => {
  assert.deepEqual(names("¿Tienen descuento con Billetera Inventada?"), ["Billetera Inventada"]);
  assert.deepEqual(names("hola, tengo ficticio 365"), ["Club Ficticio"]);
  assert.deepEqual(names("¿Trabajan con [OBRA SOCIAL]?", ["conv-club-ficticio"]), ["Club Ficticio"]);
  assert.deepEqual(names("¿Hacen descuento pagando en efectivo?"), ["pago en efectivo"]);
  assert.deepEqual(names("¿tienen algún beneficio si pago de contado?"), ["pago en efectivo"]);
  assert.deepEqual(names("¿Puedo pagar en efectivo?"), [], "el medio de pago solo no es el descuento");
  assert.deepEqual(names("¿Tienen descuentos?"), []);
  assert.deepEqual(names("¿Trabajan con [OBRA SOCIAL]?", ["os-alfa"]), []);
});

const turn = (text: string, insurerIds: string[] = [], branchNames = Object.values(BRANCHES)) => { const r = readBenefitTurn([text], { benefits: ALL, insurerIds, branchNames }); return r === null ? null : [r.benefits.map((b) => b.name), r.targets]; };
test("la consulta es solo por el beneficio", () => {
  assert.deepEqual(turn("Hola, ¿tienen descuento con Billetera Inventada?"), [["Billetera Inventada"], []]);
  assert.deepEqual(turn("¿Hoy me hacen el descuento de Club Inventado?"), [["Club Inventado"], []]);
  assert.deepEqual(turn("¿En Laurel toman [OBRA SOCIAL] el miércoles 23?", ["conv-club-ficticio"]), [["Club Ficticio"], []]);
  assert.deepEqual(turn("¿Cupones Imaginarios vale para envíos?"), [["Cupones Imaginarios"], []]);
  assert.deepEqual(turn("¿Cómo es el descuento en efectivo?"), [["pago en efectivo"], []]);
});
test("con otra cosa en la misma consulta, no", () => {
  assert.equal(turn("¿Cuánto me sale el ibuprofeno con Billetera Inventada?"), null);
  assert.equal(turn("¿Tienen descuento con Billetera Inventada? ¿Y a qué hora cierran?"), null);
  assert.equal(turn("Quiero comprar 2 cremas con Club Inventado"), null);
  assert.equal(turn("Billetera Inventada, mi DNI es [DOCUMENTO]"), null);
  assert.equal(turn("¿Tienen descuentos?"), null, "sin nombrar ninguno");
  assert.equal(turn("¿Hacen envíos? ¿Y tienen descuento con Billetera Inventada?"), null, "otra pregunta, en otra oración");
  assert.equal(turn("¿Hacen envíos y tienen descuento con Billetera Inventada?"), null, "otra pregunta, en la misma");
  assert.equal(turn("¿Cuánto pago por mi compra con Club Inventado?"), null, "cuánto paga");
  assert.equal(turn("¿Cuánto me sale con Club Inventado?"), null, "cuánto sale");
  assert.equal(turn("¿Qué medicamentos tienen en oferta con Club Inventado?"), null, "qué productos");
  assert.equal(turn("¿Tienen descuento con Billetera Inventada? ¿Tienen promociones?"), null);
  // Lo que sigue a la consulta sin cambiarla: un saludo, un día, con qué se suma.
  assert.deepEqual(turn("Hola, buenas tardes. ¿Tienen descuento con Billetera Inventada? ¿Y hoy? Gracias"), [["Billetera Inventada"], []]);
  assert.deepEqual(turn("¿Tienen descuento con Billetera Inventada? ¿Y se suma con la obra social?"), [["Billetera Inventada"], ["obra_social"]]);
});
test("revisión 17/12: nombrar con qué lo quiere usar es preguntar si se suma, con o sin el verbo", () => {
  assert.deepEqual(turn("¿Puedo usar Club Inventado con el descuento de la obra social?"), [["Club Inventado"], ["obra_social"]]);
  assert.deepEqual(turn("¿Club Inventado vale pagando en efectivo?"), [["Club Inventado"], ["efectivo"]]);
  assert.deepEqual(turn("¿Billetera Inventada sirve con las promos?"), [["Billetera Inventada"], ["promociones"]]);
});
test("si pregunta con qué se suma, con qué", () => {
  assert.deepEqual(turn("¿Billetera Inventada se suma con la obra social?"), [["Billetera Inventada"], ["obra_social"]]);
  assert.deepEqual(turn("¿[OBRA SOCIAL] se acumula con [OBRA SOCIAL]?", ["conv-club-ficticio", "os-alfa"]), [["Club Ficticio"], ["obra_social"]]);
  assert.deepEqual(turn("Tengo [OBRA SOCIAL], ¿me hacen además el descuento de Billetera Inventada?", ["os-alfa"]), [["Billetera Inventada"], ["obra_social"]]);
  assert.deepEqual(turn("¿Club Inventado se puede combinar con las promos y con el efectivo?"), [["Club Inventado"], ["efectivo", "promociones"]]);
  assert.deepEqual(turn("¿Cupones Imaginarios se suma con Billetera Inventada?"), [["Cupones Imaginarios", "Billetera Inventada"], "unknown"], "dos beneficios entre sí: no se sabe");
  assert.deepEqual(turn("¿Billetera Inventada se suma?"), [["Billetera Inventada"], "unknown"], "sin decir con qué");
});

console.log(`\nagent/core/benefits: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
