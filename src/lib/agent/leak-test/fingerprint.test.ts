/**
 * La huella guardada es la del código que está en el repo. PURO: solo lee archivos de código.
 *
 *   npx tsx src/lib/agent/leak-test/fingerprint.test.ts
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix, sep } from "node:path";
import { FILTER_FINGERPRINT, FINGERPRINT_ROOTS } from "./fingerprint";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const unix = (path: string) => path.split(sep).join("/");
/** Lo que un archivo importa para usar (no solo para los tipos), entre los archivos del repo. */
function valueImports(path: string, source: string): string[] {
  const out: string[] = [];
  const rx = /^(?:import|export)\s+(?!type\s)[^;]*?from\s+"(\.{1,2}\/[^"]+)"/gm;
  for (let m = rx.exec(source); m; m = rx.exec(source)) {
    const target = unix(posix.normalize(join(dirname(path), m[1]).split(sep).join("/")));
    const file = [`${target}.ts`, `${target}.tsx`, `${target}/index.ts`].find((f) => existsSync(f));
    assert.ok(file, `no encontré lo que importa ${path}: ${m[1]}`);
    out.push(file);
  }
  return out;
}

/** Los archivos de los que depende el resultado de la prueba de fuga, siguiendo lo que importan. */
function closure(roots: readonly string[]): string[] {
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const path = queue.pop() as string;
    if (seen.has(path)) continue;
    seen.add(path);
    queue.push(...valueImports(path, readFileSync(path, "utf8")));
  }
  return [...seen].sort();
}

function fingerprint(files: readonly string[]): string {
  const hash = createHash("sha256");
  // Los fines de línea no cuentan: el mismo código da la misma huella en cualquier máquina.
  for (const path of files) hash.update(`${path}\n${readFileSync(path, "utf8").replace(/\r\n/g, "\n")}\0`);
  return hash.digest("hex");
}

const files = closure(FINGERPRINT_ROOTS);

test("la huella sigue al filtro, al control final y a lo que usan", () => {
  for (const needed of ["src/lib/agent/core/pii-filter.ts", "src/lib/agent/core/final-check.ts", "src/lib/agent/core/pg-regex.ts", "src/lib/agent/core/gate-patterns.ts",
    "src/lib/agent/leak-test/evaluate.ts", "src/lib/agent/leak-test/photo.ts"]) {
    assert.ok(files.includes(needed), `falta ${needed}`);
  }
});

test("la huella guardada es la del código de ahora", () => {
  const now = fingerprint(files);
  assert.equal(FILTER_FINGERPRINT, now,
    `El filtro, el control final o algo que usan cambió. Si fue a propósito, poné FILTER_FINGERPRINT = "${now}" en fingerprint.ts. ` +
    "Toda corrida de la prueba de fuga hecha con la huella anterior deja de valer: hay que hacer otra.");
});

test("lo que se importa solo por sus tipos no entra en la huella", () => {
  assert.equal(files.includes("src/lib/agent/core/types.ts"), false);
});

console.log(`\nleak-test/fingerprint: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
