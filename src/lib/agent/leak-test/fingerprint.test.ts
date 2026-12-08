/**
 * La huella guardada es la del código que está en el repo, y el build no sale si no lo es.
 * PURO: solo lee archivos de código y escribe copias en una carpeta temporal.
 *
 *   npx tsx src/lib/agent/leak-test/fingerprint.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { FILTER_FINGERPRINT, FINGERPRINT_ROOTS } from "./fingerprint";

// La comprobación está en JavaScript porque next.config.js no puede cargar TypeScript. Se trae
// con require para que la prueba y el build usen el mismo objeto.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const check = require("../../../../scripts/filter-fingerprint.js") as typeof import("../../../../scripts/filter-fingerprint.js");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const nextConfig = require("../../../../next.config.js") as (phase: string) => { experimental?: unknown };

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const REPO = resolve(__dirname, "../../../..");
const STORED = "src/lib/agent/leak-test/fingerprint.json";
const real = check.checkFilterFingerprint();

/** Una carpeta temporal con esos archivos. Se borra al terminar. */
function project(files: Record<string, string>, run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "tkl-huella-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    run(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

/** Los archivos del filtro que están en el repo, con ese fin de línea. */
function copyOfTheRepo(eol: "\n" | "\r\n"): Record<string, string> {
  const files: Record<string, string> = {};
  for (const path of [STORED, ...real.files]) files[path] = readFileSync(join(REPO, path), "utf8").replace(/\r\n/g, "\n").replace(/\n/g, eol);
  return files;
}

const stored = (roots: string[], fingerprint = "0".repeat(64)) => JSON.stringify({ roots, fingerprint });

test("la huella sigue al filtro, al control final y a lo que usan", () => {
  for (const needed of ["src/lib/agent/core/pii-filter.ts", "src/lib/agent/core/final-check.ts", "src/lib/agent/core/pg-regex.ts", "src/lib/agent/core/gate-patterns.ts",
    "src/lib/agent/leak-test/evaluate.ts", "src/lib/agent/leak-test/photo.ts"]) {
    assert.ok(real.files.includes(needed), `falta ${needed}`);
  }
});

test("la huella guardada es la del código de ahora", () => {
  assert.equal(real.stored, real.current,
    `El filtro, el control final o algo que usan cambió. Si fue a propósito, poné "fingerprint": "${real.current}" en ${STORED}. ` +
    "Toda corrida de la prueba de fuga hecha con la huella anterior deja de valer: hay que hacer otra.");
  assert.equal(real.ok, true);
});

test("lo que se importa solo por sus tipos no entra en la huella", () => {
  assert.equal(real.files.includes("src/lib/agent/core/types.ts"), false);
});

test("la huella que usa la aplicación es la misma que comprueba el build", () => {
  const read = check.readStored(REPO);
  assert.equal(FILTER_FINGERPRINT, read.fingerprint);
  assert.deepEqual([...FINGERPRINT_ROOTS], read.roots);
  assert.match(FILTER_FINGERPRINT, /^[0-9a-f]{64}$/);
});

test("con fines de línea de Windows o de Linux la huella es la misma: lo que pasa en una máquina pasa en el build", () => {
  for (const eol of ["\n", "\r\n"] as const) {
    project(copyOfTheRepo(eol), (root) => {
      const r = check.checkFilterFingerprint(root);
      assert.equal(r.current, real.current, JSON.stringify(eol));
      assert.equal(r.ok, true);
      assert.doesNotThrow(() => check.assertFilterFingerprint(root));
    });
  }
});

test("si cambia el filtro o el control final y no se actualiza la huella, la comprobación falla y dice el valor nuevo", () => {
  for (const changed of ["src/lib/agent/core/pii-filter.ts", "src/lib/agent/core/final-check.ts", "src/lib/agent/core/pg-regex.ts", "src/lib/agent/leak-test/evaluate.ts"]) {
    const files = copyOfTheRepo("\n");
    files[changed] += "\nexport const CAMBIO = 1;\n";
    project(files, (root) => {
      const r = check.checkFilterFingerprint(root);
      assert.equal(r.ok, false, changed);
      assert.equal(r.stored, real.stored);
      assert.notEqual(r.current, real.current);
      assert.throws(() => check.assertFilterFingerprint(root), (e: unknown) => {
        const message = e instanceof Error ? e.message : "";
        assert.ok(message.includes(`"fingerprint": "${r.current}"`), "dice el valor nuevo");
        assert.ok(message.includes(STORED), "dice dónde ponerlo");
        assert.equal(message.includes("CAMBIO"), false, "no copia código");
        return true;
      });
    });
  }
});

test("si la huella guardada se actualiza al valor nuevo, la comprobación pasa", () => {
  const files = copyOfTheRepo("\n");
  files["src/lib/agent/core/pii-filter.ts"] += "\nexport const CAMBIO = 1;\n";
  project(files, (root) => {
    const { current } = check.checkFilterFingerprint(root);
    writeFileSync(join(root, STORED), stored([...FINGERPRINT_ROOTS], current));
    assert.doesNotThrow(() => check.assertFilterFingerprint(root));
  });
});

test("sigue lo que un archivo importa para usar: relativo, con alias, sin nombres, reexportado o cargado más tarde", () => {
  project({
    [STORED]: stored(["src/a.ts"]),
    "src/a.ts": 'import { b } from "@/lib/b";\nimport "./c";\nexport * from "./d";\nexport const later = () => import("./e");\nconst f = require("./f");\nimport type { T } from "./solo-tipos";\nimport { x } from "node:crypto";\nimport { y } from "@prisma/client";\n',
    "src/lib/b.ts": "import { g } from '../g';\nexport const b = 1;\n",
    "src/c.ts": "", "src/d.ts": "", "src/e.ts": "", "src/f.ts": "", "src/g.tsx": "", "src/solo-tipos.ts": "",
  }, (root) => {
    assert.deepEqual(check.checkFilterFingerprint(root).files, ["src/a.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts", "src/g.tsx", "src/lib/b.ts"]);
  });
});

test("si algo que importa el filtro no se encuentra, la comprobación falla en vez de dejarlo afuera", () => {
  project({ [STORED]: stored(["src/a.ts"]), "src/a.ts": 'import { b } from "./no-existe";\n' }, (root) => {
    assert.throws(() => check.assertFilterFingerprint(root), /no-existe/);
  });
  project({ [STORED]: stored(["src/falta.ts"]) }, (root) => {
    assert.throws(() => check.assertFilterFingerprint(root), /falta\.ts/);
  });
});

test("si la huella guardada falta o no se puede leer, la comprobación falla", () => {
  const cases: Record<string, string | null> = {
    "no está": null, "no es JSON": "{", "sin archivos": stored([]), "huella que no es una huella": stored(["src/a.ts"], "abc"),
    "archivo fuera del repo": stored(["../a.ts"]), "otra forma": JSON.stringify(["src/a.ts"]),
  };
  for (const [name, content] of Object.entries(cases)) {
    project({ "src/a.ts": "", ...(content === null ? {} : { [STORED]: content }) }, (root) => {
      // El error es sobre el archivo de la huella, no el de "cambió el código": no propone un valor nuevo.
      assert.throws(() => check.assertFilterFingerprint(root), (e: unknown) => {
        const message = e instanceof Error ? e.message : "";
        assert.ok(message.startsWith(`${STORED}: `), `${name}: ${message}`);
        return true;
      });
    });
  }
});

test("el build corre la comprobación: next.config.js la llama al compilar para producción, y solo ahí", () => {
  const original = check.assertFilterFingerprint;
  let calls = 0;
  check.assertFilterFingerprint = () => { calls++; throw new Error("huella distinta"); };
  try {
    assert.throws(() => nextConfig("phase-production-build"), /huella distinta/);
    assert.equal(calls, 1);
    // En desarrollo y al servir lo ya compilado no se comprueba: ahí puede no estar el código.
    for (const phase of ["phase-development-server", "phase-production-server"]) assert.ok(nextConfig(phase).experimental);
    assert.equal(calls, 1);
  } finally { check.assertFilterFingerprint = original; }
  assert.ok(nextConfig("phase-production-build").experimental, "con la huella al día, el build sigue");
});

console.log(`\nleak-test/fingerprint: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
