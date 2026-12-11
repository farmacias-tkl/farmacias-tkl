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
 * Qué sigue: los archivos del repo que esos archivos importan para usar, con camino relativo o
 * con el alias "@/". Los imports se leen con el analizador de TypeScript (el mismo que usa el
 * build), no buscando texto: no importa cómo estén escritos, y un comentario no es un import.
 *
 * Qué NO sigue, y por eso corta en vez de dejarlo afuera:
 *  - un paquete: la huella no cubre el código de los paquetes ni su versión;
 *  - un archivo cuyo nombre se arma al correr: no se puede saber cuál es.
 * Tampoco cubre la versión de Node ni lo que es solo de tipos.
 *
 * Está en JavaScript porque next.config.js no puede cargar TypeScript. Solo lee archivos de
 * código: no usa la base, la red ni ninguna variable de entorno.
 */
const { createHash } = require("node:crypto");
const { existsSync, readFileSync, statSync } = require("node:fs");
const { builtinModules } = require("node:module");
const path = require("node:path");

/** La carpeta del repo. No depende de desde dónde se corra. */
const REPO = path.resolve(__dirname, "..");
const STORED_FILE = "src/lib/agent/leak-test/fingerprint.json";
const CANNOT = "No se puede calcular la huella del filtro.";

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
  // Un editor puede dejar una marca invisible al principio del archivo: no es parte del JSON.
  try { data = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw); }
  catch { throw fail("no es JSON."); }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw fail('tiene que tener "roots" y "fingerprint".');
  const { roots, fingerprint } = data;
  if (!Array.isArray(roots) || roots.length === 0 || !roots.every(insideRepo)) throw fail('"roots" tiene que ser la lista de archivos del repo de los que parte la huella.');
  if (typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint)) throw fail('"fingerprint" tiene que ser un sha256.');
  return { roots: [...roots], fingerprint };
}

/** El analizador de TypeScript. El build de Next ya lo necesita, así que está. */
function loadTypeScript() {
  try { return require("typescript"); }
  catch { throw new Error(`No se pudo cargar typescript. ${CANNOT}`); }
}

/**
 * Lo que ese archivo importa para usar, tal como está escrito. No cuenta lo que es solo de tipos.
 * @param {typeof import("typescript")} ts
 * @param {string} file
 * @param {string} source
 * @returns {string[]}
 */
function specifiersOf(ts, file, source) {
  const kind = /\.[jt]sx$/.test(file) ? ts.ScriptKind.TSX : /\.jsx?$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, kind);
  /** @type {string[]} */
  const found = [];
  const visit = (/** @type {import("typescript").Node} */ node) => {
    if (ts.isImportDeclaration(node)) {
      // import x from "y", import { x } from "y", import "y"
      if (!node.importClause?.isTypeOnly && ts.isStringLiteralLike(node.moduleSpecifier)) found.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node)) {
      // export { x } from "y", export * from "y"
      if (!node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) found.push(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node)) {
      // import x = require("y")
      const reference = node.moduleReference;
      if (!node.isTypeOnly && ts.isExternalModuleReference(reference) && ts.isStringLiteralLike(reference.expression)) found.push(reference.expression.text);
    } else if (ts.isCallExpression(node)) {
      // import("y") y require("y")
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) {
        const argument = node.arguments[0];
        if (!argument || !ts.isStringLiteralLike(argument)) throw new Error(`${file} carga un archivo con un nombre que se arma al correr. ${CANNOT}`);
        found.push(argument.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

/**
 * Los archivos del repo que ese archivo importa para usar.
 * @param {typeof import("typescript")} ts
 * @param {string} root
 * @param {string} file
 * @returns {string[]}
 */
function importsOf(ts, root, file) {
  // Un archivo que no es código (un .json) no importa nada.
  if (!/\.[jt]sx?$/.test(file)) return [];
  const found = [];
  for (const specifier of specifiersOf(ts, file, readFileSync(path.join(root, file), "utf8"))) {
    const relative = specifier.startsWith("./") || specifier.startsWith("../");
    const alias = specifier.startsWith("@/");
    if (!relative && !alias) {
      // Lo que trae Node no es código del repo ni de un paquete.
      if (specifier.startsWith("node:") || builtinModules.includes(specifier)) continue;
      throw new Error(`${file} usa el paquete "${specifier}". La huella del filtro no sigue el código de los paquetes: hay que decidir cómo se cubre antes de usar uno en el filtro.`);
    }
    const base = alias ? path.posix.join("src", specifier.slice(2)) : path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
    const candidates = [base, ...[".ts", ".tsx", ".js", ".jsx"].map((ext) => base + ext), ...["index.ts", "index.tsx", "index.js"].map((name) => `${base}/${name}`)];
    const target = candidates.find((candidate) => !candidate.startsWith("..") && isFile(root, candidate));
    // Si no se encuentra, se corta: dejarlo afuera sería una huella que no sigue a todo el código.
    if (!target) throw new Error(`${file} importa "${specifier}" y ese archivo no está. ${CANNOT}`);
    found.push(target);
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
  const ts = loadTypeScript();
  const seen = new Set();
  const queue = [...roots];
  while (queue.length > 0) {
    const file = /** @type {string} */ (queue.pop());
    if (seen.has(file)) continue;
    if (!isFile(root, file)) throw new Error(`${file} no está. ${CANNOT}`);
    seen.add(file);
    queue.push(...importsOf(ts, root, file));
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
