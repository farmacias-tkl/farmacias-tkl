/**
 * La lista propia de las compuertas contra la del tablero. PURO.
 *
 * La lista del agente está copiada, no importada, para que un cambio en el conteo del tablero
 * no angoste la compuerta sin que nadie lo decida. Esta prueba es el aviso: si el tablero
 * cambia una regla, falla acá, y quien la cambió decide qué hace la compuerta (que solo se
 * amplía). También comprueba que toda expresión de la lista se sabe traducir.
 *
 *   npx tsx src/lib/agent/core/gate-patterns.test.ts
 */
import assert from "node:assert/strict";
import { CLAIM_PATTERNS, CUSTOMER_HOME_DELIVERY_OPTION, NOTHING_ARRIVED as BOARD_NOTHING_ARRIVED } from "../../call-center/metrics/detected-patterns";
import { BOT_BUTTONS } from "../../call-center/metrics/kinds-patterns";
import { BOT_ORDER_FLOW_LIKE, CUSTOMER_ORDER_OPTION } from "../../call-center/metrics/management-type";
import { BOT_ORDER_COMPLETE_PREFIX, INSISTING as BOARD_INSISTING, PRESCRIPTION_LINK_REGEX, URGENT_CUSTOMER_REGEX } from "../../call-center/metrics/patterns";
import { WHATSAPP_WINDOW_HOURS } from "../../call-center/metrics/whatsapp-window";
import {
  BOARD_CLAIM_PATTERNS, DEFAULT_PRESCRIPTION_DOMAINS, HOME_DELIVERY_OPTION, INSISTING, LEGACY_CLAIM_PATTERNS, MENU_CLOSING_PREFIX,
  MENU_LEAVE_ORDER_OPTIONS, MENU_ORDER_FLOW_FRAGMENT, MENU_ORDER_OPTION, NOTHING_ARRIVED, PAYMENT_LINK_REGEX, URGENT_REGEX, prescriptionLinkRegex, type MessagePattern,
} from "./gate-patterns";
import { WINDOW_HOURS } from "./gates";
import { pgToRegExp } from "./pg-regex";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

test("la regla de reclamo del tablero y la copia del agente son iguales", () => {
  assert.deepEqual(BOARD_CLAIM_PATTERNS, CLAIM_PATTERNS);
  assert.deepEqual(Object.keys(BOARD_CLAIM_PATTERNS), Object.keys(CLAIM_PATTERNS));
  assert.deepEqual(NOTHING_ARRIVED, BOARD_NOTHING_ARRIVED);
  assert.equal(HOME_DELIVERY_OPTION, CUSTOMER_HOME_DELIVERY_OPTION);
});

test("urgente e insistiendo son los del tablero", () => {
  // La del tablero, sin "hay alguien" (para el agente es una insistencia) y con "lo necesito ya" (14/12).
  assert.equal(URGENT_REGEX, `${URGENT_CUSTOMER_REGEX.replace("|hay alguien", "")}|l[oa]s? necesito ya`);
  assert.equal(URGENT_CUSTOMER_REGEX.includes("|hay alguien|"), true);
  assert.deepEqual(INSISTING, BOARD_INSISTING);
});

test("los textos del menú son los del tablero", () => {
  assert.equal(MENU_CLOSING_PREFIX, BOT_ORDER_COMPLETE_PREFIX);
  assert.equal(MENU_ORDER_OPTION, CUSTOMER_ORDER_OPTION);
  assert.equal(`%${MENU_ORDER_FLOW_FRAGMENT}%`, BOT_ORDER_FLOW_LIKE);
});

test("los dominios de receta por defecto son los siete del tablero más PAMI, que el plan (6.6) cuenta entre los ocho", () => {
  assert.equal(DEFAULT_PRESCRIPTION_DOMAINS.length, 8);
  assert.equal(DEFAULT_PRESCRIPTION_DOMAINS[7], "pami\\.org\\.ar");
  assert.equal(prescriptionLinkRegex(DEFAULT_PRESCRIPTION_DOMAINS.slice(0, 7)), PRESCRIPTION_LINK_REGEX);
  assert.equal(pgToRegExp(prescriptionLinkRegex(DEFAULT_PRESCRIPTION_DOMAINS)).test("https://www.pami.org.ar/receta-electronica"), true);
});

test("las opciones que sacan al cliente del recorrido de pedido son botones conocidos del menú", () => {
  for (const option of MENU_LEAVE_ORDER_OPTIONS) assert.ok((BOT_BUTTONS as readonly string[]).includes(option), option);
  assert.equal((MENU_LEAVE_ORDER_OPTIONS as readonly string[]).includes(MENU_ORDER_OPTION), false);
});

test("la ventana de 24 horas es la del tablero", () => {
  assert.equal(WINDOW_HOURS, WHATSAPP_WINDOW_HOURS);
});

test("la regla vieja está entera: los cinco motivos que eran más amplios", () => {
  assert.deepEqual(Object.keys(LEGACY_CLAIM_PATTERNS), ["DEMORA_SUELTA", "INCORRECTO_SUELTO", "STOCK", "PRECIO_SUELTO", "PAGO_SUELTO"]);
  // Las palabras sueltas que nombra el plan (6.4.1) derivan.
  const legacy = (Object.values(LEGACY_CLAIM_PATTERNS) as ReadonlyArray<readonly MessagePattern[]>).flat();
  for (const word of ["demora", "tarda", "sin stock", "en falta", "devolución", "reintegro", "más caro", "no cubre", "equivocado", "vencido"]) {
    assert.ok(legacy.some((p) => p.all.every((rx) => pgToRegExp(rx).test(`algo ${word} algo`))), word);
  }
});

test("toda expresión de la lista se sabe traducir", () => {
  const all: string[] = [URGENT_REGEX, PAYMENT_LINK_REGEX, prescriptionLinkRegex(DEFAULT_PRESCRIPTION_DOMAINS)];
  for (const group of [BOARD_CLAIM_PATTERNS, LEGACY_CLAIM_PATTERNS, { NOTHING_ARRIVED }]) {
    for (const patterns of Object.values(group) as ReadonlyArray<readonly MessagePattern[]>) {
      for (const p of patterns) all.push(...p.all, ...(p.none ?? []));
    }
  }
  assert.ok(all.length > 30);
  for (const rx of all) assert.doesNotThrow(() => pgToRegExp(rx));
});

console.log(`\ngate-patterns: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
