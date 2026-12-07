/**
 * Pasa una expresión regular escrita para Postgres (la que usa el tablero con `~*`) a una de
 * JavaScript que da el mismo resultado.
 *
 * Las reglas de reclamo y de urgencia del tablero corren dentro de consultas SQL. El núcleo del
 * agente trabaja con mensajes en memoria. Para no tener dos listas escritas en dos notaciones,
 * la lista del agente se escribe en la misma notación y se traduce acá.
 *
 * Diferencias que se cubren:
 *  - `\m` y `\M` (principio y fin de palabra). El `\b` de JavaScript no sirve: no reconoce una
 *    letra con acento como letra. Se arman con clases Unicode.
 *  - En Postgres el punto y una clase negada toman también el salto de línea.
 *  - Las clases con nombre: `[[:space:]]`, `[[:alnum:]]`, `[[:alpha:]]`, `[[:digit:]]`.
 *
 * Lo que puede quedar distinto: Postgres clasifica los caracteres según la configuración
 * regional de la base, y JavaScript según Unicode. La traducción sigue a la base de producción
 * en los casos que se probaron allá; con un carácter raro que no se probó, puede coincidir de
 * más o de menos. Con el modo sin distinguir mayúsculas, JavaScript además iguala algunas
 * letras raras (la "s" larga con la "s").
 *
 * Lo que no está en esa lista NO se adivina: la función tira. Así una expresión nueva del
 * tablero con una construcción distinta se ve en las pruebas y no en producción.
 *
 * PURO, sin dependencias.
 */

// Qué es "parte de una palabra" para el Postgres de producción (configuración regional
// C.UTF-8), comprobado allá con comparaciones de constantes: las letras, los dígitos 0-9, los
// números con forma de letra (el romano de un solo carácter) y el guion bajo. No lo son los
// dígitos de otras escrituras, las fracciones ni los superíndices.
const WORD = "[\\p{L}\\p{Nl}0-9_]";
const WORD_START = `(?<!${WORD})(?=${WORD})`;
const WORD_END = `(?<=${WORD})(?!${WORD})`;

const NAMED_CLASSES: Record<string, string> = {
  space: "\\s",
  alnum: "\\p{L}\\p{N}",
  alpha: "\\p{L}",
  digit: "0-9",
};

const isAsciiAlnum = (c: string) => /^[A-Za-z0-9]$/.test(c);

function fail(pattern: string, at: number, what: string): never {
  throw new Error(`pg-regex: no se sabe traducir ${what} (posición ${at} de una expresión de ${pattern.length} caracteres)`);
}

/** Un carácter literal, escrito de forma que JavaScript no lo lea como un signo de la expresión. */
function literal(c: string): string {
  return /[\\^$.*+?()[\]{}|/-]/.test(c) ? `\\${c}` : c;
}

/** Traduce desde el `[` hasta su `]`. Devuelve el texto traducido y la posición siguiente. */
function bracket(pattern: string, start: number): [string, number] {
  let i = start + 1;
  let out = "[";
  if (pattern[i] === "^") { out += "^"; i++; }
  if (pattern[i] === "]") fail(pattern, i, "un corchete de cierre como primer carácter de una clase");
  for (;;) {
    const c = pattern[i];
    if (c === undefined) fail(pattern, start, "una clase sin cerrar");
    if (c === "]") return [out + "]", i + 1];
    if (c === "[") {
      const kind = pattern[i + 1];
      if (kind !== ":") fail(pattern, i, "un corchete adentro de una clase");
      const end = pattern.indexOf(":]", i + 2);
      const name = end === -1 ? "" : pattern.slice(i + 2, end);
      const mapped = NAMED_CLASSES[name];
      if (mapped === undefined) fail(pattern, i, "esa clase con nombre");
      out += mapped;
      i = end + 2;
      continue;
    }
    if (c === "\\") {
      const next = pattern[i + 1];
      if (next === undefined || isAsciiAlnum(next)) fail(pattern, i, "esa barra invertida adentro de una clase");
      out += literal(next);
      i += 2;
      continue;
    }
    // Un guion entre dos caracteres es un rango y se deja; cualquier otro signo va literal.
    out += c === "-" ? "-" : literal(c);
    i++;
  }
}

export function pgToRegExp(pattern: string): RegExp {
  let out = "";
  let i = 0;
  /** El elemento anterior es un cuantificador: un `?` pegado sería "el más corto", que no se traduce. */
  let afterQuantifier = false;
  while (i < pattern.length) {
    const c = pattern[i];
    let quantifier = false;
    if (c === "\\") {
      const next = pattern[i + 1];
      if (next === "m") out += WORD_START;
      else if (next === "M") out += WORD_END;
      else if (next !== undefined && !isAsciiAlnum(next)) out += literal(next);
      else fail(pattern, i, "esa barra invertida");
      i += 2;
    } else if (c === "[") {
      const [text, next] = bracket(pattern, i);
      out += text;
      i = next;
    } else if (c === "^" || c === "$") {
      fail(pattern, i, "un ancla de principio o de fin");
    } else if (c === "(") {
      if (pattern[i + 1] === "?") fail(pattern, i, "un grupo especial");
      out += "(";
      i++;
    } else if (c === "{") {
      const m = /^\{\d+(,\d*)?\}/.exec(pattern.slice(i));
      if (!m) fail(pattern, i, "esa llave");
      out += m[0];
      i += m[0].length;
      quantifier = true;
    } else if (c === "*" || c === "+" || c === "?") {
      if (afterQuantifier) fail(pattern, i, "un cuantificador sobre otro");
      out += c;
      i++;
      quantifier = true;
    } else if (c === "]" || c === "}") {
      fail(pattern, i, "un cierre sin su apertura");
    } else {
      // Incluye el punto, la barra vertical, el paréntesis de cierre y cualquier letra.
      out += c === "/" ? "\\/" : c;
      i++;
    }
    afterQuantifier = quantifier;
  }
  try {
    // i: sin distinguir mayúsculas (~*). s: el punto toma el salto de línea. u: clases Unicode.
    return new RegExp(out, "isu");
  } catch {
    return fail(pattern, 0, "la expresión entera");
  }
}
