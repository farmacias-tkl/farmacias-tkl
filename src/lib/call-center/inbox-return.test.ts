/**
 * Ida y vuelta entre la bandeja y una conversación. PURO.
 *
 *   npx tsx src/lib/call-center/inbox-return.test.ts
 */
import assert from "node:assert/strict";
import { inboxHref } from "./inbox-pagination";
import { inboxReturnFor, inboxReturnHref, inboxReturnToStore, storedIsFromAnotherUser } from "./inbox-return";

/** Una búsqueda cerrada, con la forma que tiene de verdad. */
const CERRADA = "Ab_-9".repeat(20);
const YO = { userId: "u1", conversationId: "abc" };
/** Guardar desde la lista y leer desde la conversación, con el mismo usuario y conversación. */
const inboxReturnFromStored = (inbox: string | null | undefined) =>
  inboxReturnFor(typeof inbox === "string" ? inboxReturnToStore(YO, inbox) : inbox, YO);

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
    inboxHref("PENDIENTE", 3, "9001", { sealed: CERRADA, sort: "wait" }),
    inboxHref(null, 1, null, { sealed: CERRADA }),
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

test("lo guardado vale solo para la conversación abierta desde la lista y para quien la abrió", () => {
  const stored = inboxReturnToStore(YO, `/call-center?status=ASIGNADA&b=${CERRADA}`);
  assert.equal(inboxReturnFor(stored, YO), `/call-center?status=ASIGNADA&b=${CERRADA}`);
  // Otra conversación (abierta desde Métricas o por un enlace): bandeja sin filtros.
  assert.equal(inboxReturnFor(stored, { userId: "u1", conversationId: "otra" }), "/call-center");
  // Otro usuario en la misma pestaña: no ve lo que buscó el anterior, y se borra.
  assert.equal(inboxReturnFor(stored, { userId: "u2", conversationId: "abc" }), "/call-center");
  assert.equal(storedIsFromAnotherUser(stored, "u2"), true);
  assert.equal(storedIsFromAnotherUser(stored, "u1"), false);
  assert.equal(storedIsFromAnotherUser(null, "u1"), false);
  // Lo que no se puede leer se trata como ajeno: se borra y no se usa.
  for (const roto of ["", "no es json", "[]", "null", '{"u":"u1"}', '{"u":1,"c":"abc","h":"/call-center?page=2"}', "/call-center?page=2"]) {
    assert.equal(inboxReturnFor(roto, YO), "/call-center", roto);
    assert.equal(storedIsFromAnotherUser(roto, "u1"), true, roto);
  }
});

test("el filtro de trabados en el bot se conserva al volver", () => {
  assert.equal(inboxReturnHref({ trabados: "1", sort: "espera" }), "/call-center?trabados=1&sort=espera");
  assert.equal(inboxReturnHref({ trabados: "x" }), "/call-center");
});

test("entrada directa, sin parámetros: vuelve a /call-center", () => {
  assert.equal(inboxReturnHref({}), "/call-center");
});

test("valores que no son válidos se descartan; nunca sale de /call-center", () => {
  assert.equal(inboxReturnHref({ status: "INVENTADO", operator: "a b/../x", sort: "otro", page: "-4", b: "   " }), "/call-center");
  assert.equal(inboxReturnHref({ status: "RESUELTA", page: "abc" }), "/call-center?status=RESUELTA");
  // Lo que no tiene la forma de una búsqueda cerrada no pasa, tampoco un texto a la vista.
  for (const b of ["//otro.sitio", "https://otro.sitio", "\\\\otro", "ana maría", "1100000000"]) assert.equal(inboxReturnHref({ b }), "/call-center", b);
  // Un parámetro repetido llega como lista: se descarta.
  const repetido = { status: ["ASIGNADA", "PENDIENTE"], b: ["a", "b"], page: ["2", "3"] } as unknown as Record<string, string>;
  assert.equal(inboxReturnHref(repetido), "/call-center");
});

console.log(`\ninbox-return: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
