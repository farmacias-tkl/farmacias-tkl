/**
 * Comprueba que la huella guardada del filtro de datos personales es la del código.
 *
 * La huella es el sha256 de los archivos de los que depende el resultado de la prueba de fuga:
 * el filtro, el control final y lo que usan. Está guardada en
 * src/lib/agent/leak-test/fingerprint.json. Si alguien cambia ese código y no la actualiza,
 * una corrida aprobada con el filtro anterior seguiría valiendo. Por eso el build no sale.
 *
 * Lo llaman next.config.js, al compilar para producción, y fingerprint.test.ts.
 *
 * Está en JavaScript y sin dependencias porque next.config.js no puede cargar TypeScript.
 * Solo lee archivos de código: no usa la base, la red ni ninguna variable de entorno.
 */
const { createHash } = require("node:crypto");
const { existsSync, readFileSync, statSync } = require("node:fs");
const path = require("node:path");

/** La carpeta del repo. No depende de desde dónde se corra. */
const REPO = path.resolve(__dirname, "..");
const STORED_FILE = "src/lib/agent/leak-test/fingerprint.json";

/** Un archivo de código del repo, escrito con barras comunes y sin salir de la carpeta. */
const insideRepo = (/** @type {unknown} */ file) =>
  typeof file === "string" && /^[^\\:*?"<>|]+\.tsx?$/.test(file) && !file.startsWith("/") && !file.split("/").includes("..") && !file.split("/").includes(".");

const isFile = (/** @type {string} */ root, /** @type {string} */ file) => {
  const full = path.join(root, file);
  return existsSync(full) && statSync(full).isFile();
};

/**
 * La huella guardada y los archivos de los que parte.
 * @param {string} root
 * @returns {{ roots: string[], fingerprint: string }}
 */
function readStored(root) {
  const fail = (/** @type {string} */ why) => new Error(`${STORED_FILE}: ${why}`);
  let raw;
  try { raw = readFileSync(path.join(root, STORED_FILE), "utf8"); }
  catch { throw fail("no se puede leer la huella guardada del filtro."); }
  let data;
  try { data = JSON.parse(raw.replace(/^﻿/, "")); }
  catch { throw fail("no es JSON."); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw fail('tiene que tener "roots" y "fingerprint".');
  const { roots, fingerprint } = data;
  if (!Array.isArray(roots) || roots.length === 0 || !roots.every(insideRepo)) throw fail('"roots" tiene que ser la lista de archivos del repo de los que parte la huella.');
  if (typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint)) throw fail('"fingerprint" tiene que ser un sha256.');
  return { roots: [...roots], fingerprint };
}

// Lo que un archivo importa del repo: con camino relativo o con el alias "@/" (que es src/).
const SPECIFIER = "[\"'](\\.{1,2}/[^\"']+|@/[^\"']+)[\"']";
const IMPORTS = [
  // import … from "x" y export … from "x". Los que son solo de tipos no cuentan: no cambian lo que hace el código.
  new RegExp(`^(?:import|export)\\s+(?!type\\s)[^;]*?\\bfrom\\s+${SPECIFIER}`, "gm"),
  // import "x"
  new RegExp(`^import\\s+${SPECIFIER}`, "gm"),
  // import("x") y require("x")
  new RegExp(`\\b(?:import|require)\\(\\s*${SPECIFIER}\\s*\\)`, "g"),
];

/**
 * Los archivos del repo que ese archivo importa para usar.
 * @param {string} root
 * @param {string} file
 * @param {string} source
 * @returns {string[]}
 */
function importsOf(root, file, source) {
  const found = [];
  for (const pattern of IMPORTS) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      const base = specifier.startsWith("@/")
        ? path.posix.join("src", specifier.slice(2))
        : path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
      const target = [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find((candidate) => !candidate.startsWith("..") && isFile(root, candidate));
      // Si no se encuentra, se corta: dejarlo afuera sería una huella que no sigue a todo el código.
      if (!target) throw new Error(`${file} importa "${specifier}" y ese archivo no está. No se puede calcular la huella del filtro.`);
      found.push(target);
    }
  }
  return found;
}

/**
 * Los archivos de los que depende el resultado de la prueba de fuga, siguiendo lo que importan.
 * @param {string} root
 * @param {readonly string[]} roots
 * @returns {string[]}
 */
function closure(root, roots) {
  const seen = new Set();
  const queue = [...roots];
  while (queue.length > 0) {
    const file = /** @type {string} */ (queue.pop());
    if (seen.has(file)) continue;
    if (!isFile(root, file)) throw new Error(`${file} no está. No se puede calcular la huella del filtro.`);
    seen.add(file);
    queue.push(...importsOf(root, file, readFileSync(path.join(root, file), "utf8")));
  }
  return [...seen].sort();
}

/**
 * @param {string} root
 * @param {readonly string[]} files
 * @returns {string}
 */
function fingerprintOf(root, files) {
  const hash = createHash("sha256");
  // Los fines de línea no cuentan: el mismo código da la misma huella en cualquier máquina.
  for (const file of files) hash.update(`${file}\n${readFileSync(path.join(root, file), "utf8").replace(/\r\n/g, "\n")}\0`);
  return hash.digest("hex");
}

/**
 * Compara la huella guardada con la del código.
 * @param {string} [root] la carpeta del repo
 * @returns {{ ok: boolean, stored: string, current: string, files: string[] }}
 */
function checkFilterFingerprint(root = REPO) {
  const { roots, fingerprint } = readStored(root);
  const files = closure(root, roots);
  const current = fingerprintOf(root, files);
  return { ok: current === fingerprint, stored: fingerprint, current, files };
}

/**
 * Lo mismo, para el build: si la huella no es la del código, tira un error que dice qué hacer.
 * @param {string} [root] la carpeta del repo
 * @returns {void}
 */
function assertFilterFingerprint(root = REPO) {
  const result = checkFilterFingerprint(root);
  if (result.ok) return;
  throw new Error(
    "El código del filtro de datos personales o del control final cambió y la huella guardada no.\n" +
    `Si el cambio fue a propósito, poné "fingerprint": "${result.current}" en ${STORED_FILE}.\n` +
    "Toda corrida de la prueba de fuga hecha con la huella anterior deja de valer: hay que hacer otra.",
  );
}

module.exports = { STORED_FILE, readStored, checkFilterFingerprint, assertFilterFingerprint };
