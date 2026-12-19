/**
 * Guardar la configuración del agente: quién puede y qué se guarda. Sin red y sin base.
 *
 *   npx tsx src/lib/agent/runtime/config-handler.test.ts
 */
import assert from "node:assert/strict";
import { DEFAULT_RUNTIME_CONFIG } from "./config";
import { configPost, type ConfigPostDeps } from "./config-handler";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => Promise<void>) {
  pending.push(fn().then(() => { passed++; console.log(`  ✓ ${name}`); }, (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }));
}

const shadow = { ...DEFAULT_RUNTIME_CONFIG, mode: "sombra", topics: ["horarios"], scopes: [{ accountId: "22", inboxId: "53", channel: "whatsapp" }] };
function deps(over: Partial<ConfigPostDeps> = {}) {
  const saved: unknown[] = [];
  const d: ConfigPostDeps = { user: { id: "u-1", role: "OWNER" }, body: shadow, save: async (config) => { saved.push(config); return { ok: true, number: 4 }; }, ...over };
  return { d, saved };
}

test("sin sesión, 401; y nadie más que Dirección puede cambiarla", async () => {
  const a = deps({ user: null });
  assert.equal((await configPost(a.d)).status, 401);
  for (const role of ["ADMIN", "SUPERVISOR", "HR", "BRANCH_MANAGER"] as const) {
    const b = deps({ user: { id: "u-2", role: role as never } });
    assert.equal((await configPost(b.d)).status, 403, role);
    assert.equal(b.saved.length, 0);
  }
  assert.equal(a.saved.length, 0);
});

test("lo que no es una configuración no se guarda", async () => {
  for (const body of [null, {}, { ...shadow, mode: "encendido" }, { ...shadow, extra: 1 }, "sombra"]) {
    const { d, saved } = deps({ body });
    assert.equal((await configPost(d)).status, 400);
    assert.equal(saved.length, 0);
  }
});

test("no se puede prender sin decir dónde actúa", async () => {
  const { d, saved } = deps({ body: { ...shadow, scopes: [] } });
  assert.equal((await configPost(d)).status, 400);
  assert.equal(saved.length, 0);
});

test("apagar se puede siempre, también sin alcance", async () => {
  const { d, saved } = deps({ body: DEFAULT_RUNTIME_CONFIG });
  assert.equal((await configPost(d)).status, 200);
  assert.equal(saved.length, 1);
});

test("Dirección guarda una versión nueva", async () => {
  const { d, saved } = deps();
  assert.deepEqual(await configPost(d), { status: 200, body: { data: { number: 4, mode: "sombra" } } });
  assert.equal(saved.length, 1);
});

test("si al guardar el usuario ya no es Dirección o está dado de baja (cambió mientras llegaba el pedido), 403 y no queda nada", async () => {
  const { d } = deps({ save: async () => ({ ok: false, code: "forbidden" }) });
  assert.deepEqual(await configPost(d), { status: 403, body: { error: "Solo Dirección puede cambiar la configuración del agente." } });
});

test("si no se puede guardar, 500 sin el mensaje del error", async () => {
  const { d } = deps({ save: async () => { throw new Error("dato de la base"); } });
  const r = await configPost(d);
  assert.equal(r.status, 500);
  assert.equal(JSON.stringify(r.body).includes("dato"), false);
});

void Promise.all(pending).then(() => {
  console.log(`\n${passed} ok, ${failures.length} con error`);
  if (failures.length > 0) process.exit(1);
});
