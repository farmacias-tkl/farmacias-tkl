/**
 * Ningún archivo de la aplicación imprime entero un error atrapado.
 *
 * El mensaje de un error de Prisma trae los argumentos de la consulta, así que
 * `console.error("...", e)` puede dejar en el registro una nota, un mail o un texto de cliente.
 * Lo que se imprime es safeErrorCode(e, etapa). PURO: solo lee el código fuente.
 *
 *   npx tsx src/lib/no-raw-error-log.test.ts
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";

/** Un error atrapado pasado tal cual, o su mensaje o su pila, a console.*. */
const CAUGHT = String.raw`(?:e|err|error|ex|exc|cause)`;
const RAW_ERROR = new RegExp(
  String.raw`console\.(?:error|warn|log|info|debug)\((?:[^;]*[,(\s])?(?:${CAUGHT}(?:\.(?:message|stack))?|String\(${CAUGHT}\))\s*[,)]`,
);
/** La única forma aceptada de imprimirlo entero: en la misma línea, y solo en desarrollo. */
const DEVELOPMENT_ONLY = /^\s*if \(process\.env\.NODE_ENV === "development"\) console\./;

/** ¿La línea imprime un error entero? No cuentan los comentarios ni lo que pasa por safeErrorCode. */
function printsRawError(line: string): boolean {
  if (/^\s*(\*|\/\/|\/\*)/.test(line) || DEVELOPMENT_ONLY.test(line)) return false;
  return RAW_ERROR.test(line.replace(/safeErrorCode\([^()]*\)/g, "SEGURO"));
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !/\.(test|smoke)\.tsx?$/.test(name) && name !== "smoke-db.ts" ? [path] : [];
  });
}

const found: string[] = [];
for (const path of sources("src")) {
  readFileSync(path, "utf8").split("\n").forEach((line, i) => {
    if (printsRawError(line)) found.push(`${path.split(sep).join("/")}:${i + 1}`);
  });
}

/**
 * En las sincronizaciones y en el alta de usuarios, además, el mensaje de un error no se copia
 * a ningún lado: lo que arman va a SyncLog, a la respuesta de la ruta y al registro de GitHub
 * Actions, que es público.
 */
const NO_MESSAGE_COPY = ["src/lib/sync/", "src/app/api/sync/", "src/lib/integrations/excel-parser.ts", "src/lib/permissions/apply-new-user-defaults.ts"];
const MESSAGE_COPY = new RegExp(String.raw`\b${CAUGHT}\.(?:message|stack)\b|String\(${CAUGHT}\)|\$\{${CAUGHT}\}`);
const copies: string[] = [];
for (const path of sources("src")) {
  const unix = path.split(sep).join("/");
  if (!NO_MESSAGE_COPY.some((prefix) => unix.startsWith(prefix))) continue;
  readFileSync(path, "utf8").split("\n").forEach((line, i) => {
    if (!/^\s*(\*|\/\/|\/\*)/.test(line) && MESSAGE_COPY.test(line)) copies.push(`${unix}:${i + 1}`);
  });
}

let failed = false;
if (copies.length) { failed = true; console.error(`  ✗ copian el mensaje de un error:\n    ${copies.join("\n    ")}`); }
else console.log("  ✓ las sincronizaciones y el alta de usuarios no copian el mensaje de un error");
try {
  assert.equal(printsRawError(`console.error("algo:", e);`), true);
  assert.equal(printsRawError(`}).catch((e) => console.error("algo", e));`), true);
  assert.equal(printsRawError(`console.error(err);`), true);
  assert.equal(printsRawError("console.error(`fallo ${x}`, error.message);"), true);
  assert.equal(printsRawError(`console.error("algo:", safeErrorCode(e, "x.y"));`), false);
  assert.equal(printsRawError(`console.error("algo", JSON.stringify({ code: safeErrorCode(e, "x") }));`), false);
  assert.equal(printsRawError(` * (`+"`console.error(e)`"+`): el mensaje trae los argumentos`), false);
  assert.equal(printsRawError(`if (process.env.NODE_ENV === "development") console.error("algo", e);`), false);
  assert.equal(printsRawError(`console.error("algo", e); // NODE_ENV === "development"`), true);
  console.log("  ✓ la regla reconoce un error impreso entero y no el código seguro");
} catch (e) { failed = true; console.error(`  ✗ la regla: ${e instanceof Error ? e.message : String(e)}`); }

if (found.length) { failed = true; console.error(`  ✗ imprimen un error entero:\n    ${found.join("\n    ")}`); }
else console.log("  ✓ ningún archivo imprime entero un error atrapado");

console.log(`\nno-raw-error-log: ${failed ? "fail" : "ok"}`);
if (failed) process.exit(1);
