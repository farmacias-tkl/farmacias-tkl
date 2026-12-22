/**
 * Paginación de la bandeja. PURO.
 *
 *   npx tsx src/lib/call-center/inbox-pagination.test.ts
 */
import assert from "node:assert/strict";
import { INBOX_PAGE_SIZE, INBOX_QUERY_MAX, inboxHref, inboxPageInfo, parsePage, parseQuery, parseSort, parseStuck, queryDigits } from "./inbox-pagination";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

test("parsePage: valores válidos y todo lo raro cae en 1", () => {
  assert.equal(parsePage("3"), 3);
  assert.equal(parsePage(undefined), 1);
  for (const raro of ["", "0", "-2", "1.5", "abc", "2; DROP", "9999999"]) assert.equal(parsePage(raro), 1, raro);
});

test("primera página de muchas", () => {
  const p = inboxPageInfo(22702, 1);
  assert.deepEqual([p.page, p.skip, p.from, p.to, p.hasPrev, p.hasNext], [1, 0, 1, INBOX_PAGE_SIZE, false, true]);
  assert.equal(p.totalPages, 455);
});

test("última página: incompleta, sin siguiente", () => {
  const p = inboxPageInfo(22702, 455);
  assert.deepEqual([p.from, p.to, p.hasPrev, p.hasNext], [22701, 22702, true, false]);
});

test("página pedida más allá de la última → la última", () => {
  const p = inboxPageInfo(120, 99);
  assert.deepEqual([p.page, p.skip, p.from, p.to], [3, 100, 101, 120]);
});

test("sin conversaciones: una página vacía, sin anterior ni siguiente", () => {
  const p = inboxPageInfo(0, 1);
  assert.deepEqual([p.page, p.totalPages, p.skip, p.from, p.to, p.hasPrev, p.hasNext], [1, 1, 0, 0, 0, false, false]);
});

test("total justo en el límite de página", () => {
  assert.equal(inboxPageInfo(50, 1).hasNext, false);
  assert.equal(inboxPageInfo(51, 1).hasNext, true);
  assert.deepEqual([inboxPageInfo(51, 2).from, inboxPageInfo(51, 2).to], [51, 51]);
});

test("enlaces: conservan el filtro de estado; la página 1 no lleva ?page", () => {
  assert.equal(inboxHref(null, 1), "/call-center");
  assert.equal(inboxHref(null, 3), "/call-center?page=3");
  assert.equal(inboxHref("RESUELTA", 1), "/call-center?status=RESUELTA");
  assert.equal(inboxHref("RESUELTA", 2), "/call-center?status=RESUELTA&page=2");
});

test("orden: solo \"espera\" cambia el orden", () => {
  assert.equal(parseSort("espera"), "wait");
  for (const otro of [undefined, "", "reciente", "wait", "ESPERA", "espera; DROP"]) assert.equal(parseSort(otro), "recent", String(otro));
});

test("búsqueda: se limpia, se acota y vacía es null", () => {
  assert.equal(parseQuery("  ana   maría "), "ana maría");
  for (const vacio of [undefined, "", "   ", "\n\t"]) assert.equal(parseQuery(vacio), null, JSON.stringify(vacio));
  assert.equal(parseQuery("x".repeat(500))?.length, INBOX_QUERY_MAX);
  // Un parámetro repetido llega como lista: no se busca.
  assert.equal(parseQuery(["a", "b"] as unknown as string), null);
});

test("búsqueda por teléfono: solo con 3 dígitos o más", () => {
  assert.equal(queryDigits("+54 9 11 5555-0000"), "5491155550000");
  assert.equal(queryDigits("ana 12"), null);
  assert.equal(queryDigits("ana"), null);
  assert.equal(queryDigits(null), null);
});

test("enlace: conserva lo buscado y el orden; el orden de siempre no va en la URL", () => {
  assert.equal(inboxHref(null, 1, null, { sealed: "CERRADO" }), "/call-center?b=CERRADO");
  assert.equal(inboxHref("PENDIENTE", 2, "9001", { sealed: "CERRADO", sort: "wait" }), "/call-center?status=PENDIENTE&operator=9001&b=CERRADO&sort=espera&page=2");
  assert.equal(inboxHref(null, 1, null, { sort: "recent" }), "/call-center");
  assert.equal(inboxHref(null, 1, null, { sealed: null, sort: "wait" }), "/call-center?sort=espera");
});

test("trabados en el bot: solo \"1\" activa el filtro, y el enlace lo conserva", () => {
  assert.equal(parseStuck("1"), true);
  for (const otro of [undefined, "", "0", "true", "si", "1; DROP"]) assert.equal(parseStuck(otro), false, String(otro));
  assert.equal(inboxHref(null, 1, null, { stuck: true }), "/call-center?trabados=1");
  assert.equal(inboxHref(null, 1, null, { stuck: false }), "/call-center");
  assert.equal(inboxHref("PENDIENTE", 2, "9001", { sealed: "CERRADO", sort: "wait", stuck: true }), "/call-center?status=PENDIENTE&operator=9001&trabados=1&b=CERRADO&sort=espera&page=2");
});

test("ningún enlace de la bandeja lleva barras repetidas ni lo buscado", () => {
  const sealed = "Abc-_123".repeat(10);
  for (const status of [null, "PENDIENTE", "RESUELTA"]) for (const operator of [null, "op-1"]) for (const page of [1, 2, 9])
    for (const s of [null, sealed]) for (const sort of ["recent", "wait"] as const) for (const stuck of [false, true]) {
      const href = inboxHref(status, page, operator, { sealed: s, sort, stuck });
      assert.ok(href.startsWith("/call-center") && !href.includes("//") && !/[?&]q=/.test(href), href);
      assert.equal(new URL(href, "http://x").pathname, "/call-center");
    }
});

console.log(`\ninbox-pagination: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
