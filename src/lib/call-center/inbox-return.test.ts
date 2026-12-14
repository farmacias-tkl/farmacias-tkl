/**
 * Ida y vuelta entre la bandeja y una conversación. PURO.
 *
 *   npx tsx src/lib/call-center/inbox-return.test.ts
 */
import assert from "node:assert/strict";
import { inboxHref } from "./inbox-pagination";
import { conversationHref, inboxReturnHref } from "./inbox-return";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

test("abrir una conversación lleva el estado de la bandeja", () => {
  assert.equal(conversationHref("abc", "/call-center"), "/call-center/abc");
  assert.equal(
    conversationHref("abc", inboxHref("PENDIENTE", 3, "9001", { q: "ana maría", sort: "wait" })),
    "/call-center/abc?status=PENDIENTE&operator=9001&q=ana+mar%C3%ADa&sort=espera&page=3",
  );
});

test("ida y vuelta: se vuelve a la misma bandeja", () => {
  const casos = [
    inboxHref(null, 1),
    inboxHref("ASIGNADA", 1),
    inboxHref(null, 7),
    inboxHref("PENDIENTE", 3, "9001", { q: "ana maría", sort: "wait" }),
    inboxHref(null, 1, null, { q: "50% & raro=?#", sort: "wait" }),
  ];
  for (const inbox of casos) {
    const url = new URL(conversationHref("abc", inbox), "http://interno.invalid");
    assert.equal(url.pathname, "/call-center/abc", inbox);
    assert.equal(inboxReturnHref(Object.fromEntries(url.searchParams)), inbox, inbox);
  }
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
