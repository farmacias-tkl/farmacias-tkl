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
test("con el costo calculado por el código (19/12) se pide la calle y la altura, sin prometer a nadie por el costo", () => {
  assert.equal(closingText(["costo_envio"], OPEN, null, true), "Pasame tu calle y altura, o una esquina, y te digo el costo.");
  // Fuera de horario tampoco se anuncia nada: falta un dato, no una persona.
  assert.equal(closingText(["costo_envio"], NIGHT, null, true), "Pasame tu calle y altura, o una esquina, y te digo el costo.");
  assert.equal(closingText(["precio", "costo_envio"], OPEN, null, true), "El precio te lo confirma un compañero en breve. Pasame tu calle y altura, o una esquina, y te digo el costo.");
  // Con el plan del envío sin cargo (revisión de Codex): el beneficio en CABA se conserva y, para afuera, se pide la calle. Tampoco se promete a nadie por el costo.
  assert.equal(closingText(["costo_envio"], OPEN, "Alfa Plan", true), "Con Alfa Plan, el envío dentro de CABA es sin cargo. Si es fuera de CABA, pasame tu calle y altura, o una esquina, y te digo el costo.");
  assert.equal(closingText(["costo_envio"], NIGHT, "Alfa Plan", true), closingText(["costo_envio"], OPEN, "Alfa Plan", true));
  assert.equal(closingText(["medios_de_pago", "costo_envio"], OPEN, "Alfa Plan", true), "Lo de los medios de pago te lo confirma un compañero en breve. Con Alfa Plan, el envío dentro de CABA es sin cargo. Si es fuera de CABA, pasame tu calle y altura, o una esquina, y te digo el costo.");
  assert.doesNotMatch(closingText(["medios_de_pago", "costo_envio"], NIGHT, "Alfa Plan", true), /confirma (?:también )?el costo|en breve/);
  // Sin el costo pendiente, queda como siempre.
  assert.equal(closingText(["precio"], OPEN, null, true), closingText(["precio"], OPEN));
  assert.equal(closingText(["precio"], OPEN, "Alfa Plan", true), closingText(["precio"], OPEN));
  const said = (text: string) => asksShippingAddress({ id: "a", author: "agent", isInternalNote: false, at: new Date(0), text, attachment: null });
  assert.equal(said(closingText(["precio", "costo_envio"], OPEN, null, true)), true);
  assert.equal(said(closingText(["precio", "costo_envio"], OPEN, "Alfa Plan", true)), true);
});
test("después de cualquiera de los dos pedidos de dirección se sabe que ya se la pidió", () => {
  const said = (text: string) => asksShippingAddress({ id: "a", author: "agent", isInternalNote: false, at: new Date(0), text, attachment: null });
  for (const when of [OPEN, NIGHT, UNKNOWN]) for (const pending of [["costo_envio"], ["precio", "costo_envio"]] as const) assert.equal(said(closingText(pending, when)), true);
  assert.equal(said("El precio te lo confirma un compañero."), false);
});

console.log(`\nredacted-closing: ${passed} ok, ${failures.length} fail`);
if (failures.length > 0) process.exit(1);
