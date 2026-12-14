/**
 * Ida y vuelta entre la bandeja y una conversación. PURO.
 *
 *   npx tsx src/lib/call-center/inbox-return.test.ts
 */
import assert from "node:assert/strict";
import { inboxHref } from "./inbox-pagination";
import { inboxReturnFromStored, inboxReturnHref } from "./inbox-return";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

test("ida y vuelta: se vuelve a la misma bandeja", () => {
  const casos = [
    inboxHref(null, 1),
    inboxHref("ASIGNADA", 1),
    inboxHref(null, 7),
    inboxHref("PENDIENTE", 3, "9001", { q: "ana maría", sort: "wait" }),
    inboxHref(null, 1, null, { q: "50% & raro=?#", sort: "wait" }),
  ];
  for (const inbox of casos) assert.equal(inboxReturnFromStored(inbox), inbox, inbox);
});

test("lo guardado que no es un enlace de la bandeja se descarta", () => {
  for (const raro of [null, undefined, "", "/call-center", "//otro.sitio?status=ASIGNADA", "https://otro.sitio/call-center?page=2",
    "/call-center/abc?page=2", "/dashboard?page=2", "/call-center?status=ASIGNADA&status=PENDIENTE", "/call-center?" + "q=a&".repeat(600)]) {
    assert.equal(inboxReturnFromStored(raro), "/call-center", String(raro).slice(0, 60));
  }
  assert.equal(inboxReturnFromStored("/call-center?status=INVENTADO&page=2&otro=1"), "/call-center?page=2");
});

test("entrada directa, sin parámetros: vuelve a /call-center", () => {
  assert.equal(inboxReturnHref({}), "/call-center");
});

test("valores que no son válidos se descartan; nunca sale de /call-center", () => {
  assert.equal(inboxReturnHref({ status: "INVENTADO", operator: "a b/../x", sort: "otro", page: "-4", q: "   " }), "/call-center");
  assert.equal(inboxReturnHref({ status: "RESUELTA", page: "abc" }), "/call-center?status=RESUELTA");
  for (const q of ["//otro.sitio", "https://otro.sitio", "\\\\otro"]) {
    const href = inboxReturnHref({ q });
    assert.ok(href.startsWith("/call-center?q="), href);
    assert.equal(new URL(href, "http://interno.invalid").origin, "http://interno.invalid");
  }
  // Un parámetro repetido llega como lista: se descarta.
  const repetido = { status: ["ASIGNADA", "PENDIENTE"], q: ["a", "b"], page: ["2", "3"] } as unknown as Record<string, string>;
  assert.equal(inboxReturnHref(repetido), "/call-center");
});

console.log(`\ninbox-return: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
