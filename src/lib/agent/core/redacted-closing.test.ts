/** El cierre del modo redactado: qué queda para una persona y cuándo lo contesta. Correr: npx tsx src/lib/agent/core/redacted-closing.test.ts */
import assert from "node:assert/strict";
import { closingText, type AnswerWhen } from "./redacted-closing";
import { asksShippingAddress, SHIPPING_ASK_ADDRESS } from "./shipping";

let passed = 0; const failures: string[] = [];
const test = (name: string, run: () => void) => { try { run(); passed++; } catch (e) { failures.push(name); console.error(`FALLA ${name}\n  ${(e as Error).message}`); } };
const OPEN: AnswerWhen = { kind: "open" }, NIGHT: AnswerWhen = { kind: "closed", resumes: "mañana a las 9" }, UNKNOWN: AnswerWhen = { kind: "unknown" };

test("en horario, en breve", () => {
  assert.equal(closingText(["precio"], OPEN), "El precio te lo confirma un compañero en breve.");
  assert.equal(closingText(["precio", "stock"], OPEN), "El precio y la disponibilidad te los confirma un compañero en breve.");
  assert.equal(closingText(["costo_envio"], OPEN), SHIPPING_ASK_ADDRESS);
});
test("fuera de horario dice cuándo, y nunca en breve", () => {
  assert.equal(closingText(["precio"], NIGHT), "El precio te lo confirma un compañero apenas retomemos, mañana a las 9.");
  assert.equal(closingText(["costo_envio"], NIGHT), "Pasame tu dirección y un compañero te confirma el costo apenas retomemos, mañana a las 9.");
  assert.equal(closingText(["costo_envio"], UNKNOWN), "Pasame tu dirección y un compañero te confirma el costo.");
});
test("con varias cosas, cuándo contesta va una sola vez", () => {
  assert.equal(closingText(["precio", "costo_envio"], OPEN), "El precio te lo confirma un compañero. Pasame tu dirección y te confirma también el costo del envío en breve.");
  assert.equal(closingText(["otra", "otra"], OPEN), "Lo demás te lo confirma un compañero en breve.");
  assert.equal(closingText([], OPEN), "");
});
test("después de cualquiera de los dos pedidos de dirección se sabe que ya se la pidió", () => {
  const said = (text: string) => asksShippingAddress({ id: "a", author: "agent", isInternalNote: false, at: new Date(0), text, attachment: null });
  for (const when of [OPEN, NIGHT, UNKNOWN]) for (const pending of [["costo_envio"], ["precio", "costo_envio"]] as const) assert.equal(said(closingText(pending, when)), true);
  assert.equal(said("El precio te lo confirma un compañero."), false);
});

console.log(`\nredacted-closing: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
