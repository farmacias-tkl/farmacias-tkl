/**
 * Vuelta después del login. PURO.
 *
 *   npx tsx src/lib/callback-url.test.ts
 */
import assert from "node:assert/strict";
import { afterLoginTarget, cleanLoginSearch, slashlessTarget, internalCallbackUrl, loginHref, loginRedirectFor, pathToReturn, searchWithoutSession } from "./callback-url";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

test("rutas internas: se aceptan con su consulta", () => {
  assert.equal(internalCallbackUrl("/call-center/agente/conocimiento"), "/call-center/agente/conocimiento");
  assert.equal(internalCallbackUrl("/call-center?status=PENDIENTE&page=2"), "/call-center?status=PENDIENTE&page=2");
  assert.equal(internalCallbackUrl("/"), "/");
  assert.equal(internalCallbackUrl("/executive"), "/executive");
});

test("lo que no es una ruta interna se descarta", () => {
  const malos = [
    null, undefined, "", "dashboard", "https://otro.sitio/x", "//otro.sitio/x", "/\\otro.sitio", "\\\\otro.sitio",
    "javascript:alert(1)", "/call-center\n/x", "/\t/otro.sitio", "http://interno.invalid/x", `/${"a".repeat(3000)}`,
  ];
  for (const m of malos) assert.equal(internalCallbackUrl(m), null, String(m));
});

test("una ruta que al normalizarse apunta a otro sitio se descarta", () => {
  for (const m of ["/.//otro.sitio", "/x/..//otro.sitio/y", "/././/otro.sitio", "/%2e//otro.sitio", "/x/%2e%2e//otro.sitio"]) {
    const r = internalCallbackUrl(m);
    assert.equal(r, null, m);
  }
  // Lo que se acepta, resuelto otra vez contra cualquier URL de la aplicación, sigue adentro.
  for (const ok of ["/call-center/./agente/../metricas", "/a//b", "/call-center?next=//otro.sitio"]) {
    const r = internalCallbackUrl(ok);
    assert.ok(r, ok);
    assert.equal(new URL(r!, "https://app.ejemplo.invalid/login").origin, "https://app.ejemplo.invalid", ok);
  }
});

test("no se vuelve al login, a sus pantallas ni a la API", () => {
  for (const m of ["/login", "/login?callbackUrl=/login", "/cambiar-password", "/sin-acceso", "/api/me", "/api", "/_next/static/x.js"]) {
    assert.equal(internalCallbackUrl(m), null, m);
  }
  // Empieza igual pero es otra ruta.
  assert.equal(internalCallbackUrl("/apis"), "/apis");
});

test("destino después de entrar", () => {
  assert.equal(afterLoginTarget("/call-center/agente/conocimiento", false), "/call-center/agente/conocimiento");
  assert.equal(afterLoginTarget("/call-center/agente/conocimiento", true), "/call-center/agente/conocimiento");
  assert.equal(afterLoginTarget(null, true), "/executive");
  assert.equal(afterLoginTarget(null, false), "/dashboard");
  assert.equal(afterLoginTarget("https://otro.sitio", true), "/executive");
  assert.equal(afterLoginTarget("//otro.sitio", false), "/dashboard");
});

test("enlace al login: la ruta viaja codificada y vuelve igual", () => {
  const href = loginHref("/call-center?status=PENDIENTE&q=ana maria");
  assert.ok(href.startsWith("/login?callbackUrl="));
  const back = new URL(href, "http://x").searchParams.get("callbackUrl");
  assert.equal(internalCallbackUrl(back), "/call-center?status=PENDIENTE&q=ana%20maria");
});

test("lo buscado en un enlace viejo de la bandeja no se copia a la dirección del login", () => {
  assert.equal(pathToReturn("/call-center", "?status=PENDIENTE&q=ana+mar%C3%ADa&page=2"), "/call-center?status=PENDIENTE&page=2");
  assert.equal(pathToReturn("/call-center", "?q=1100000000"), "/call-center");
  assert.equal(pathToReturn("/call-center", "?q=a&q=b"), "/call-center");
  // Lo demás vuelve igual, también la búsqueda cerrada.
  assert.equal(pathToReturn("/call-center", "?b=CERRADO&page=2"), "/call-center?b=CERRADO&page=2");
  assert.equal(pathToReturn("/empleados", "?q=algo"), "/empleados?q=algo");
  assert.equal(pathToReturn("/call-center", ""), "/call-center");
});

test("un enlace al login guardado antes, con lo buscado en la vuelta: después de entrar no se pide con eso", () => {
  assert.equal(afterLoginTarget("/call-center?status=PENDIENTE&q=ana&page=2", false), "/call-center?status=PENDIENTE&page=2");
  assert.equal(afterLoginTarget("/call-center?q=1100000000", true), "/call-center");
  assert.equal(afterLoginTarget("/call-center/agente/probar?q=algo", false), "/call-center/agente/probar?q=algo");
});

test("la bandeja con barra final también se limpia", () => {
  assert.equal(pathToReturn("/call-center/", "?q=ana&status=PENDIENTE"), "/call-center/?status=PENDIENTE");
  assert.equal(afterLoginTarget("/call-center/?q=ana", false), "/call-center/");
});

test("la pantalla del login con una vuelta que trae lo buscado: se pide de nuevo sin eso, antes de mostrarla", () => {
  assert.equal(cleanLoginSearch("?callbackUrl=%2Fcall-center%3Fq%3Dana%26status%3DPENDIENTE"), "?callbackUrl=%2Fcall-center%3Fstatus%3DPENDIENTE");
  assert.equal(cleanLoginSearch("?callbackUrl=%2Fcall-center%3Fq%3Dana&expired=1"), "?callbackUrl=%2Fcall-center&expired=1");
  // Lo que ya está limpio, o no es una vuelta válida, no cambia: null.
  assert.equal(cleanLoginSearch("?callbackUrl=%2Fcall-center%3Fstatus%3DPENDIENTE"), null);
  assert.equal(cleanLoginSearch(""), null);
  assert.equal(cleanLoginSearch("?expired=1"), null);
  // Una vuelta que no se acepta (otro sitio, la propia bandeja con la dirección entera, demasiado larga) se saca: no queda en la barra.
  assert.equal(cleanLoginSearch("?callbackUrl=https%3A%2F%2Fotro.sitio%2F%3Fq%3Da"), "");
  assert.equal(cleanLoginSearch(`?callbackUrl=${encodeURIComponent("https://app.ejemplo.invalid/call-center?q=ana")}&expired=1`), "?expired=1");
  assert.equal(cleanLoginSearch(`?callbackUrl=${encodeURIComponent("/call-center?q=" + "a".repeat(3000))}`), "");
});

test("sin la barra final: la bandeja sin lo buscado, el login sin una vuelta con lo buscado o inválida, lo demás igual", () => {
  assert.equal(slashlessTarget("/call-center/", "?q=ana&status=PENDIENTE"), "/call-center?status=PENDIENTE");
  assert.equal(slashlessTarget("/login/", `?callbackUrl=${encodeURIComponent("/call-center?q=ana&page=2")}`), `/login?callbackUrl=${encodeURIComponent("/call-center?page=2")}`);
  assert.equal(slashlessTarget("/login/", `?callbackUrl=${encodeURIComponent("https://otro.sitio/?q=ana")}&expired=1`), "/login?expired=1");
  assert.equal(slashlessTarget("/login//", "?expired=1"), "/login?expired=1");
  assert.equal(slashlessTarget("/empleados/", "?q=algo"), "/empleados?q=algo");
  assert.equal(slashlessTarget("/", "?q=algo"), null);
  assert.equal(slashlessTarget("/call-center", "?q=ana"), null);
});

test("el buscador sin sesión: nunca se reenvía el pedido al login", () => {
  assert.equal(searchWithoutSession("/api/call-center/search", "application/json"), 401);
  assert.equal(searchWithoutSession("/api/call-center/search", null), 401);
  assert.equal(searchWithoutSession("/api/call-center/search", "application/x-www-form-urlencoded"), "login");
  assert.equal(searchWithoutSession("/call-center", "application/json"), null);
});

test("401 de una página: con sesión abierta no se pide la vuelta", () => {
  assert.equal(loginRedirectFor("/call-center/agente/probar", true), "/login");
  assert.equal(loginRedirectFor("/call-center/agente/probar", false), "/login?callbackUrl=%2Fcall-center%2Fagente%2Fprobar");
});

console.log(`\n${passed} pasaron, ${failures.length} fallaron`);
if (failures.length) process.exit(1);
