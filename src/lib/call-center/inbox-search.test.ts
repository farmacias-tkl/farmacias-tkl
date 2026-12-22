/**
 * Lo buscado en la bandeja no va a la vista en la dirección ni en los registros. Sin red y sin base; datos inventados.
 *
 *   npx tsx src/lib/call-center/inbox-search.test.ts
 */
import assert from "node:assert/strict";
import { INBOX_QUERY_MAX, inboxHref, parseSealed } from "./inbox-pagination";
import { inboxReturnFor, inboxReturnHref, inboxReturnToStore } from "./inbox-return";
import { handleSearch, openSearch, sealSearch, sealedInboxHref } from "./inbox-search";
import { latestOnly, requestSeal } from "./search-navigation";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  pending.push((async () => fn())().then(() => { passed++; console.log(`  ✓ ${name}`); }, (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }));
}

const env = { AUTH_SECRET: "inventado-para-la-prueba-".padEnd(48, "x") };
const SEARCHES = ["ana maría", "+54 9 11 0000-0000", "1100000000", "ñandú & 50% ?q=#", "x".repeat(INBOX_QUERY_MAX), "日".repeat(INBOX_QUERY_MAX), "a"];

test("ida y vuelta: lo cerrado se abre igual, y el texto no se ve en la dirección de ninguna forma", () => {
  for (const q of SEARCHES) {
    const sealed = sealSearch(q, env);
    assert.equal(openSearch(sealed, env), q);
    const href = inboxHref("PENDIENTE", 2, "9001", { sealed, sort: "wait" });
    if (q.length > 3) for (const form of [q, encodeURIComponent(q), q.replace(/\D/g, "") || q, Buffer.from(q).toString("base64url"), Buffer.from(q).toString("hex")]) assert.equal(href.includes(form), false, form);
    assert.equal(parseSealed(sealed), sealed, "viaja entero en una dirección");
  }
});
test("la misma búsqueda no da dos veces el mismo valor: en los registros no se puede ver que se repite", () => {
  assert.notEqual(sealSearch("ana maría", env), sealSearch("ana maría", env));
});
test("el largo no dice si se buscó un nombre corto o un teléfono", () => {
  assert.equal(sealSearch("ana", env).length, sealSearch("+54 9 11 0000-0000", env).length);
});
test("lo alterado, cortado, de otra clave o inventado no se abre, y no tira", () => {
  const sealed = sealSearch("ana maría", env);
  const flipped = `${sealed.slice(0, 30)}${sealed[30] === "A" ? "B" : "A"}${sealed.slice(31)}`;
  for (const bad of [flipped, sealed.slice(0, -4), `${sealed}AAAA`, "", "ana maría", "A".repeat(80)]) assert.equal(openSearch(bad, env), null);
  assert.equal(openSearch(sealed, { AUTH_SECRET: "otra-clave-inventada-".padEnd(48, "y") }), null);
});
test("sin clave no se cierra nada (nunca sale el texto en su lugar) y no se abre nada", () => {
  for (const none of [{}, { AUTH_SECRET: "" }]) { assert.throws(() => sealSearch("ana", none)); assert.equal(openSearch(sealSearch("ana", env), none), null); }
});
test("un parámetro repetido, corto, enorme o con otros caracteres no se toma", () => {
  for (const bad of [undefined, "", "corto", "A".repeat(2000), `${"A".repeat(60)} `, `${"A".repeat(60)}&q=1`, ["a", "b"]]) assert.equal(parseSealed(bad as string), null);
});
test("volver a la bandeja conserva la búsqueda cerrada; lo guardado por la versión anterior vuelve sin el texto", () => {
  const owner = { userId: "u1", conversationId: "c1" };
  const inbox = inboxHref("PENDIENTE", 3, "9001", { sealed: sealSearch("ana maría", env), sort: "wait", stuck: true });
  assert.equal(inboxReturnFor(inboxReturnToStore(owner, inbox), owner), inbox);
  assert.equal(inboxReturnFor(inboxReturnToStore(owner, "/call-center?status=PENDIENTE&q=ana&page=2"), owner), "/call-center?status=PENDIENTE&page=2");
});

const post = (body: BodyInit, type?: string) => new Request("https://plataforma.invalid/api/call-center/search", { method: "POST", body, ...(type ? { headers: { "content-type": type } } : {}) });
test("el servicio: el texto entra en el cuerpo y vuelve cerrado; vacío vuelve sin búsqueda", async () => {
  const r = await handleSearch(post(JSON.stringify({ q: "  ana   maría " }), "application/json"), env);
  assert.equal(r.status, 200); assert.equal(r.headers.get("cache-control"), "no-store");
  const { b } = await r.json(); assert.equal(openSearch(b, env), "ana maría");
  assert.deepEqual(await (await handleSearch(post(JSON.stringify({ q: "   " }), "application/json"), env)).json(), { b: null });
});
test("el servicio, sin JavaScript: el formulario vuelve a la bandeja con todos sus filtros y sin el texto", async () => {
  const form = new URLSearchParams({ q: "ana maría", status: "PENDIENTE", operator: "9001", sort: "espera", trabados: "1" });
  const r = await handleSearch(post(form), env);
  assert.equal(r.status, 303);
  const to = new URL(r.headers.get("location")!, "https://plataforma.invalid");
  assert.equal(to.pathname, "/call-center"); assert.equal(to.searchParams.has("q"), false);
  assert.deepEqual(["status", "operator", "sort", "trabados"].map((k) => to.searchParams.get(k)), ["PENDIENTE", "9001", "espera", "1"]);
  assert.equal(openSearch(to.searchParams.get("b")!, env), "ana maría");
  // Un campo que no vale no sale de la bandeja.
  const odd = await handleSearch(post(new URLSearchParams({ q: "", status: "//otro.sitio", operator: "a b/../x" })), env);
  assert.equal(odd.headers.get("location"), "/call-center");
});
test("el servicio: lo que no se entiende es 400, y un error no copia lo buscado en la respuesta ni en la consola", async () => {
  for (const bad of ["no es json", "[]", "null", JSON.stringify({ q: 5 }), JSON.stringify({})]) assert.equal((await handleSearch(post(bad, "application/json"), env)).status, 400, bad);
  const logged: string[] = []; const original = console.error; console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  try {
    const r = await handleSearch(post(JSON.stringify({ q: "ana maría" }), "application/json"), {});
    assert.equal(r.status, 500); assert.equal((await r.text()).includes("ana"), false);
  } finally { console.error = original; }
  assert.equal(logged.join("\n").includes("ana maría"), false);
});

test("el pedido del navegador lleva el texto en el cuerpo, nunca en la dirección; si algo falla, tira", async () => {
  const calls: Array<[string, RequestInit]> = [];
  const ok = (async (url: string, init: RequestInit) => { calls.push([url, init]); return new Response(JSON.stringify({ b: "cerrado" })); }) as unknown as typeof fetch;
  assert.equal(await requestSeal("ana maría", ok), "cerrado");
  assert.equal(calls[0][0], "/api/call-center/search"); assert.equal(calls[0][1].method, "POST"); assert.match(String(calls[0][1].body), /ana maría/);
  for (const answer of [() => new Response("{}", { status: 500 }), () => new Response("{}"), () => new Response("<html>"), () => { throw new Error("sin red"); }]) {
    await assert.rejects(requestSeal("ana maría", (async () => answer()) as unknown as typeof fetch));
  }
});
test("solo vale la última búsqueda: una anterior que contesta después, o falla después, no navega", async () => {
  const turns = latestOnly();
  const gates: Array<{ ok: (v: string) => void; fail: (e: Error) => void }> = [];
  const slow = () => turns.run(() => new Promise<string>((ok, fail) => { gates.push({ ok, fail }); }));
  const first = slow(), second = slow(), third = slow();
  gates[2].ok("tercera"); gates[0].ok("primera"); gates[1].fail(new Error("x"));
  assert.deepEqual(await Promise.all([first, second, third]), [null, null, { value: "tercera" }]);
  // Al salir de la bandeja (o volver atrás) mientras se cierra, tampoco.
  const last = slow(); turns.cancel(); gates[3].ok("tarde"); assert.equal(await last, null);
  await assert.rejects(turns.run(async () => { throw new Error("la vigente sí avisa"); }));
});

test("enlace viejo con lo buscado: si no se puede cerrar, lleva a la bandeja con sus filtros y sin búsqueda, nunca a una página de error", () => {
  const errors: unknown[] = []; const orig = console.error; console.error = (...a: unknown[]) => { errors.push(a); };
  try {
    for (const env of [{}, { AUTH_SECRET: "" }]) {
      const href = sealedInboxHref({ q: "Zulema Inventada 1155550000", status: "PENDIENTE", operator: "op-1", trabados: "1" }, env);
      assert.equal(href, inboxReturnHref({ status: "PENDIENTE", operator: "op-1", trabados: "1" }));
      assert.ok(href.includes("trabados=1"), href);
      assert.ok(!/Zulema|1155550000|[?&]q=/.test(href), href);
    }
    assert.ok(!JSON.stringify(errors).includes("Zulema"), "el aviso no copia lo buscado");
    // Con clave, el de siempre: la misma bandeja con lo buscado cerrado.
    const ok = sealedInboxHref({ q: "Zulema", status: "PENDIENTE" }, { AUTH_SECRET: "x".repeat(40) });
    const b = new URL(ok, "http://x").searchParams.get("b");
    assert.ok(b && openSearch(b, { AUTH_SECRET: "x".repeat(40) }) === "Zulema" && !ok.includes("Zulema"), ok);
  } finally { console.error = orig; }
});

// La clave sale de la misma variable que usa el inicio de sesión (next-auth: AUTH_SECRET ?? NEXTAUTH_SECRET).
// Producción tiene solo NEXTAUTH_SECRET (22/12): con eso la búsqueda tiene que andar.
const A = "clave-auth-inventada-".padEnd(48, "a"), N = "clave-nextauth-inventada-".padEnd(48, "n");
test("clave: solo AUTH_SECRET", () => {
  const e = { AUTH_SECRET: A };
  assert.equal(openSearch(sealSearch("ana maría", e), e), "ana maría");
});
test("clave: solo NEXTAUTH_SECRET, como producción hoy", () => {
  const e = { NEXTAUTH_SECRET: N };
  assert.equal(openSearch(sealSearch("ana maría", e), e), "ana maría");
  // Es la misma clave que daría AUTH_SECRET con ese valor: no hay una derivación distinta por variable.
  assert.equal(openSearch(sealSearch("ana maría", e), { AUTH_SECRET: N }), "ana maría");
});
test("clave: con las dos, manda AUTH_SECRET, como en el inicio de sesión", () => {
  const both = { AUTH_SECRET: A, NEXTAUTH_SECRET: N };
  const sealed = sealSearch("ana maría", both);
  assert.equal(openSearch(sealed, { AUTH_SECRET: A }), "ana maría");
  assert.equal(openSearch(sealed, { NEXTAUTH_SECRET: N }), null);
});
test("clave: ausentes o vacías, no se cierra ni se abre nada; AUTH_SECRET vacía no cae en NEXTAUTH_SECRET", () => {
  const sealed = sealSearch("ana", { NEXTAUTH_SECRET: N });
  for (const none of [{}, { AUTH_SECRET: "" }, { NEXTAUTH_SECRET: "" }, { AUTH_SECRET: "", NEXTAUTH_SECRET: "" }, { AUTH_SECRET: "", NEXTAUTH_SECRET: N }, { AUTH_SECRET: undefined, NEXTAUTH_SECRET: undefined }]) {
    assert.throws(() => sealSearch("ana", none), JSON.stringify(none));
    assert.equal(openSearch(sealed, none), null, JSON.stringify(none));
  }
});
test("solo NEXTAUTH_SECRET: el servicio, el formulario con filtros, la paginación y el enlace viejo funcionan sin mostrar lo buscado", async () => {
  const e = { NEXTAUTH_SECRET: N };
  const r = await handleSearch(post(JSON.stringify({ q: "Zulema Inventada" }), "application/json"), e);
  assert.equal(r.status, 200);
  const { b } = await r.json(); assert.equal(openSearch(b, e), "Zulema Inventada");
  const f = await handleSearch(post(new URLSearchParams({ q: "Zulema Inventada", status: "PENDIENTE", operator: "9001", sort: "espera", trabados: "1" })), e);
  const to = new URL(f.headers.get("location")!, "https://plataforma.invalid");
  assert.deepEqual(["status", "operator", "sort", "trabados"].map((k) => to.searchParams.get(k)), ["PENDIENTE", "9001", "espera", "1"]);
  assert.equal(openSearch(to.searchParams.get("b")!, e), "Zulema Inventada"); assert.ok(!to.href.includes("Zulema"));
  const page = inboxHref("PENDIENTE", 3, "9001", { sealed: b, sort: "wait" });
  assert.equal(openSearch(new URL(page, "http://x").searchParams.get("b")!, e), "Zulema Inventada"); assert.ok(!page.includes("Zulema"));
  const old = sealedInboxHref({ q: "Zulema Inventada", status: "PENDIENTE", trabados: "1" }, e);
  assert.ok(!/Zulema|[?&]q=/.test(old), old);
  assert.equal(openSearch(new URL(old, "http://x").searchParams.get("b")!, e), "Zulema Inventada");
});
test("sin clave (las dos vacías): el enlace viejo limpia la dirección y el servicio da 500 sin copiar lo buscado", async () => {
  const none = { AUTH_SECRET: "", NEXTAUTH_SECRET: "" };
  const orig = console.error; const logged: string[] = []; console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  try {
    const old = sealedInboxHref({ q: "Zulema Inventada", status: "PENDIENTE", trabados: "1" }, none);
    assert.equal(old, inboxReturnHref({ status: "PENDIENTE", trabados: "1" }));
    const r = await handleSearch(post(JSON.stringify({ q: "Zulema Inventada" }), "application/json"), none);
    assert.equal(r.status, 500); assert.ok(!(await r.text()).includes("Zulema"));
  } finally { console.error = orig; }
  assert.ok(!logged.join("\n").includes("Zulema"));
});

void Promise.all(pending).then(() => {
  console.log(`\n${passed} ok, ${failures.length} con error`);
  if (failures.length > 0) process.exit(1);
});
