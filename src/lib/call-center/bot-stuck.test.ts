/**
 * "Trabado en el bot". PURO. Textos del bot (plantillas), ninguno de clientes.
 *
 *   npx tsx src/lib/call-center/bot-stuck.test.ts
 */
import assert from "node:assert/strict";
import { BOT_INVALID_OPTION_LIKE, BOT_STUCK_MIN_REPEATS, botStuck, isInvalidOptionMessage, type BotStuckInput } from "./bot-stuck";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const NOW = new Date("2026-03-10T18:00:00.000Z");
const minAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const conv = (o: Partial<BotStuckInput> = {}): BotStuckInput =>
  ({ resolved: false, hasHumanResponse: false, invalidOptionCount: 0, firstCustomerAt: minAgo(7), ...o });

test("el umbral es 2 repeticiones", () => {
  assert.equal(BOT_STUCK_MIN_REPEATS, 2);
});

test("con 1 repetición no marca", () => {
  assert.equal(botStuck(conv({ invalidOptionCount: 1 }), NOW), null);
  assert.equal(botStuck(conv({ invalidOptionCount: 0 }), NOW), null);
});

test("con 2 repeticiones marca, con el tiempo real desde el primer mensaje del cliente", () => {
  assert.deepEqual(botStuck(conv({ invalidOptionCount: 2 }), NOW), { minutes: 7, repeats: 2 });
  assert.deepEqual(botStuck(conv({ invalidOptionCount: 5, firstCustomerAt: minAgo(95) }), NOW), { minutes: 95, repeats: 5 });
});

test("con 2 repeticiones y ya respondida por un operador no marca", () => {
  assert.equal(botStuck(conv({ invalidOptionCount: 2, hasHumanResponse: true }), NOW), null);
  assert.equal(botStuck(conv({ invalidOptionCount: 6, hasHumanResponse: true }), NOW), null);
});

test("resuelta no marca; sin hora del primer mensaje marca sin tiempo", () => {
  assert.equal(botStuck(conv({ invalidOptionCount: 3, resolved: true }), NOW), null);
  assert.deepEqual(botStuck(conv({ invalidOptionCount: 2, firstCustomerAt: null }), NOW), { minutes: null, repeats: 2 });
});

test("el mensaje se reconoce por el texto, con otros emojis o sin ninguno", () => {
  assert.equal(isInvalidOptionMessage("🙋🏻‍♂️ Por favor ingresa nuevamente la opción 🤗"), true);
  assert.equal(isInvalidOptionMessage("Por favor ingresa nuevamente la opción"), true);
  assert.equal(isInvalidOptionMessage("⚠️ POR FAVOR INGRESA NUEVAMENTE LA OPCION ⚠️"), true);
  assert.equal(isInvalidOptionMessage("🙂 por favor ingresa nuevamente la opción."), true);
  for (const otro of ["👋 ¡Hola! Bienvenido", "¿Necesitás agregar algo más a tu pedido?", "Por favor ingresa tu zona", "", null, undefined]) {
    assert.equal(isInvalidOptionMessage(otro), false, String(otro));
  }
  // El patrón de la consulta es el mismo texto, en cualquier parte del mensaje.
  assert.equal(BOT_INVALID_OPTION_LIKE, "%por favor ingresa nuevamente la opci%");
});

console.log(`\nbot-stuck: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
