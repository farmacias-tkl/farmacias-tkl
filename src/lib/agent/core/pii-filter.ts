/**
 * Filtro de datos personales: lo que pasa entre una conversación y el modelo (plan 6.1).
 *
 * El modelo solo acepta `SafeText`, y un `SafeText` solo se puede construir acá adentro. Mandar
 * un texto sin filtrar no compila, y si alguien fuerza el tipo, `isSafeText` lo rechaza.
 *
 * Reglas, en este orden:
 *   1. Links: `[RECETA DIGITAL: proveedor]` si el dominio es de una plataforma de receta;
 *      `[LINK]` si no. Del link no queda nada más.
 *   2. Correos: `[CORREO]`.
 *   3. Nombres y alias de las obras sociales de la lista: `[OBRA SOCIAL]`.
 *   4. Toda secuencia de seis dígitos o más, con hasta tres signos cualesquiera entre dígito y
 *      dígito (menos los dos puntos de una hora): `[DNI]`, `[AFILIADO]`, `[TELÉFONO]` o `[NÚMERO]`. Se conserva una
 *      concentración (un número seguido de UI, mg, mcg, ml o g), salvo que en la misma frase
 *      haya una palabra de identificación o que el número sea demasiado largo para serlo.
 *   5. Direcciones, por patrones: `[DIRECCIÓN]`.
 *   6. El nombre del contacto, si quien arma la foto lo conoce: `[NOMBRE]`.
 *   7. Un nombre presentado con una fórmula ("me llamo", "a nombre de"): `[NOMBRE]`.
 *   8. Lo que sigue a "obra social", "prepaga" o "afiliado a", aunque no esté en la lista.
 *   9. Turnos de identificación y de cobertura: la respuesta del cliente a una pregunta que
 *      pide un dato personal o la cobertura se reemplaza ENTERA, sea lo que sea. De la
 *      cobertura, el código resuelve el estado ("obra social" o "particular") y qué obra
 *      social de la lista se nombró; al modelo no le llega ningún nombre.
 *  10. No se incluyen las notas internas, los mensajes sin texto ni los de autor desconocido.
 *
 * LÍMITES. Es por patrones. Un nombre propio escrito adentro de un mensaje, sin fórmula, no se
 * detecta. Una dirección sin palabra de calle ("Los Inventados 742") pasa, salvo en la
 * respuesta a una pregunta por la dirección: no se distingue de "ibuprofeno 600". Una obra
 * social que no está en la lista, nombrada suelta, pasa. Una credencial corta que nadie pidió
 * y que el cliente escribe sin decir qué es, también. Un importe de seis cifras o más se
 * reemplaza como cualquier otro número.
 *
 * La salida lleva cantidades por tipo e identificadores de la configuración, nunca texto del
 * cliente. Ningún error lleva texto.
 *
 * PURO. No importa nada del Call Center ni de la base.
 */
import { DEFAULT_PRESCRIPTION_DOMAINS } from "./gate-patterns";
import { pgToRegExp } from "./pg-regex";
import type { MessageAuthor, SnapshotMessage } from "./types";

// ── El texto que acepta el modelo ────────────────────────────────────────────────────

class FilteredText {
  /** Campo privado: hace que un objeto con la misma forma no sea un `SafeText`. */
  readonly #filtered = true;
  constructor(readonly text: string) {
    void this.#filtered;
    Object.freeze(this);
  }
}

/** Un texto que ya pasó por el filtro. La clase no se exporta: solo este archivo lo construye. */
export type SafeText = FilteredText;

export function isSafeText(value: unknown): value is SafeText {
  return value instanceof FilteredText;
}

// ── Marcas ───────────────────────────────────────────────────────────────────────────

export const PLACEHOLDER_KINDS = [
  "RECETA_DIGITAL", "LINK", "CORREO", "DNI", "AFILIADO", "TELEFONO", "NUMERO", "DIRECCION", "NOMBRE", "DATO_PERSONAL", "COBERTURA", "OBRA_SOCIAL",
] as const;
export type PlaceholderKind = (typeof PLACEHOLDER_KINDS)[number];
export type PiiCounts = Record<PlaceholderKind, number>;

const LABELS: Record<PlaceholderKind, string> = {
  RECETA_DIGITAL: "RECETA DIGITAL", LINK: "LINK", CORREO: "CORREO", DNI: "DNI", AFILIADO: "AFILIADO", TELEFONO: "TELÉFONO", NUMERO: "NÚMERO",
  DIRECCION: "DIRECCIÓN", NOMBRE: "NOMBRE", DATO_PERSONAL: "DATO PERSONAL", COBERTURA: "COBERTURA", OBRA_SOCIAL: "OBRA SOCIAL",
};

const emptyCounts = (): PiiCounts => Object.fromEntries(PLACEHOLDER_KINDS.map((k) => [k, 0])) as PiiCounts;

/**
 * Mientras se filtra, una marca es un carácter de uso privado y no su texto: así una regla
 * posterior no vuelve a leer "[OBRA SOCIAL]" como si lo hubiera escrito el cliente. Esos
 * caracteres se le sacan al texto de entrada antes de empezar.
 */
const MARK_OPEN = "";
const MARK_CLOSE = "";
const MARK_BASE = 0xe100;
const PRIVATE_USE = /[-]/g;
/** Fragmento para usar adentro de una clase negada: una marca corta cualquier regla. */
const NOT_MARK = "\\uE000-\\uF8FF";

/** El texto más largo que se filtra. WhatsApp no deja pasar tanto; es un tope contra un texto armado para trabar las reglas. */
const MAX_LENGTH = 8_000;
const CUT_NOTE = " [TEXTO CORTADO]";

class Work {
  readonly counts = emptyCounts();
  private readonly labels: string[] = [];
  mark(kind: PlaceholderKind, detail?: string): string {
    this.counts[kind]++;
    const index = this.labels.push(detail ? `${LABELS[kind]}: ${detail}` : LABELS[kind]) - 1;
    return MARK_OPEN + String.fromCharCode(MARK_BASE + index) + MARK_CLOSE;
  }
  render(text: string): string {
    return text.replace(/([-])/g, (_, c: string) => `[${this.labels[c.charCodeAt(0) - MARK_BASE]}]`);
  }
}

// ── Configuración ────────────────────────────────────────────────────────────────────

export interface PiiFilterInsurer {
  /** Identificador de la obra social en el conocimiento. Sale en el resultado: no es un nombre. */
  id: string;
  /** Nombre y alias. */
  names: readonly string[];
}

export interface PiiFilterConfig {
  /** Dominios de las plataformas de receta, como fragmentos de expresión (gate-patterns.ts). */
  prescriptionDomains: readonly string[];
  insurers: readonly PiiFilterInsurer[];
  /** Preguntas que piden un dato personal, en la notación de Postgres. La respuesta se reemplaza entera. */
  identityQuestions: readonly string[];
  /** Preguntas por la cobertura, en la notación de Postgres. La respuesta se reemplaza entera. */
  coverageQuestions: readonly string[];
  /** El nombre del contacto según el canal, si se conoce. Se reemplaza donde aparezca. */
  contactNames: readonly string[];
}

/**
 * Preguntas que piden un dato personal. Cuentan solo si el mensaje pregunta o pide (un signo de
 * pregunta o un verbo de pedido): "nuestra dirección es…" no abre un turno.
 */
export const DEFAULT_IDENTITY_QUESTIONS: readonly string[] = [
  "(n[uú]mero|nro\\.?|n°) de (afiliad[oa]|soci[oa]|credencial|documento|dni|tel[eé]fono|contacto|celular)",
  "\\m(dni|documento|credencial|carnet)\\M",
  "nombre (y apellido|completo)|\\m(tu|su) nombre\\M|a nombre de qui[eé]n",
  "\\m(direcci[oó]n|domicilio)\\M",
  "\\m(tel[eé]fono|celular)\\M",
  "fecha de nacimiento",
  "\\m(mail|correo)\\M",
];

export const DEFAULT_COVERAGE_QUESTIONS: readonly string[] = [
  "cobertura m[eé]dica o lo abon[aá]s",
  "(cu[aá]l|qu[eé]) (es )?(tu |su )?(obra social|prepaga|cobertura)",
  "obra social o (prepaga|particular)",
];

export const DEFAULT_PII_FILTER_CONFIG: PiiFilterConfig = {
  prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS,
  insurers: [],
  identityQuestions: DEFAULT_IDENTITY_QUESTIONS,
  coverageQuestions: DEFAULT_COVERAGE_QUESTIONS,
  contactNames: [],
};

interface Compiled {
  providers: { label: string; whole: RegExp }[];
  insurers: { id: string; rx: RegExp }[];
  contactNames: RegExp[];
  identity: RegExp[];
  coverage: RegExp[];
}

const L = "\\p{L}";
const LN = "\\p{L}\\p{Nd}";
const NOT_AFTER_WORD = `(?<![${LN}])`;
const NOT_BEFORE_WORD = `(?![${LN}])`;

const VOWELS: Record<string, string> = { a: "aáàäâã", e: "eéèëê", i: "iíìïî", o: "oóòöôõ", u: "uúùüû", n: "nñ" };

/** Una expresión que encuentra un nombre sin mirar mayúsculas, acentos ni cuántos espacios lleva. */
function nameRegex(name: string): RegExp | null {
  const plain = name.normalize("NFD").replace(/\p{M}/gu, "").trim().toLowerCase();
  if ([...plain].filter((c) => /[\p{L}\p{Nd}]/u.test(c)).length < 2) return null;
  let source = "";
  for (const c of plain.replace(/\s+/g, " ")) {
    if (c === " ") source += "\\s+";
    else if (VOWELS[c]) source += `[${VOWELS[c]}]`;
    else source += /[\p{L}\p{Nd}]/u.test(c) ? c : `\\${c}`;
  }
  return new RegExp(`${NOT_AFTER_WORD}${source}${NOT_BEFORE_WORD}`, "giu");
}

/** El nombre de un proveedor de receta, sacado del fragmento de la configuración y nunca del link. */
function providerLabel(fragment: string): string {
  return fragment.replace(/\[[^\]]*\][*+?]?|\{[^}]*\}/g, "").replace(/[\\()|*+?]/g, "");
}

const cache = new WeakMap<PiiFilterConfig, Compiled>();

/** Tira si una expresión de la configuración no se sabe traducir. */
function compile(config: PiiFilterConfig): Compiled {
  const hit = cache.get(config);
  if (hit) return hit;
  const byLength = (a: string, b: string) => b.length - a.length;
  const compiled: Compiled = {
    providers: config.prescriptionDomains.map((fragment) => {
      const rx = pgToRegExp(`(${fragment})`);
      return { label: providerLabel(fragment), whole: new RegExp(`^(?:${rx.source})$`, rx.flags) };
    }),
    insurers: config.insurers
      .flatMap((insurer) => insurer.names.map((name) => ({ id: insurer.id, name })))
      .sort((a, b) => byLength(a.name, b.name))
      .flatMap(({ id, name }) => { const rx = nameRegex(name); return rx ? [{ id, rx }] : []; }),
    contactNames: config.contactNames
      .flatMap((name) => name.split(/\s+/))
      .filter((token) => [...token].length >= 3)
      .sort(byLength)
      .flatMap((token) => nameRegex(token) ?? []),
    identity: config.identityQuestions.map(pgToRegExp),
    coverage: config.coverageQuestions.map(pgToRegExp),
  };
  cache.set(config, compiled);
  return compiled;
}

// ── 1 y 2. Links y correos ───────────────────────────────────────────────────────────

const URL_WITH_SCHEME = new RegExp(`(?:https?:\\/\\/|www\\.)[^\\s${NOT_MARK}]+`, "giu");
const EMAIL = /[A-Za-z0-9._%+-]+\s?@\s?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/gu;
/** Un dominio escrito sin "https://": letras y puntos, con o sin camino. */
const BARE_DOMAIN = new RegExp(`(?<![${LN}@._-])((?:[a-z0-9-]+\\.)+([a-z]{2,24}))${NOT_BEFORE_WORD}([\\/?#][^\\s${NOT_MARK}]*)?`, "giu");
/** Terminaciones que alcanzan para tomar un dominio sin camino como link. "gracias.me" no lo es. */
const STRONG_TLDS = new Set(["com", "net", "org", "ar", "io", "app"]);

function hostOf(url: string): string {
  const authority = url.replace(/^https?:\/\//i, "").split(/[/?#]/)[0];
  return authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d*$/, "").replace(/\.+$/, "").toLowerCase();
}

/** El proveedor de receta de un host: el dominio entero o un subdominio suyo, nunca un fragmento del medio. */
function providerOf(host: string, c: Compiled): string | null {
  for (let i = 0; i < host.length; i++) {
    if (i > 0 && host[i - 1] !== ".") continue;
    const rest = host.slice(i);
    const provider = c.providers.find((p) => p.whole.test(rest));
    if (provider) return provider.label;
  }
  return null;
}

function replaceLinks(text: string, c: Compiled, w: Work): string {
  const link = (url: string) => {
    const provider = providerOf(hostOf(url), c);
    return provider ? w.mark("RECETA_DIGITAL", provider) : w.mark("LINK");
  };
  return text
    .replace(URL_WITH_SCHEME, (m) => link(m))
    .replace(EMAIL, () => w.mark("CORREO"))
    .replace(BARE_DOMAIN, (m, host: string, tld: string, path: string | undefined) => {
      const provider = providerOf(host.toLowerCase(), c);
      if (provider) return w.mark("RECETA_DIGITAL", provider);
      return path !== undefined || STRONG_TLDS.has(tld.toLowerCase()) ? w.mark("LINK") : m;
    });
}

// ── 4. Números ───────────────────────────────────────────────────────────────────────

/**
 * Seis dígitos o más. Entre dos dígitos puede haber hasta tres signos cualesquiera (un punto, un
 * espacio, una raya larga, un asterisco, un salto de línea), menos letras y menos los dos
 * puntos: "08:00" es una hora.
 */
const SEPARATOR = `[^\\p{L}\\p{Nd}:${NOT_MARK}]`;
const DIGIT_RUN = new RegExp(`\\+?\\p{Nd}(?:${SEPARATOR}{0,3}\\p{Nd}){5,}`, "gu");
const TRAILING_SEPARATORS = new RegExp(`${SEPARATOR}+$`, "u");
const GLUED = /[\p{L}\p{Nd}]/u;
const UNIT_AFTER = /^\s{0,2}(ui|mcg|mg|ml|g)(?![\p{L}\p{Nd}])/iu;
/** El último número de la secuencia: con puntos de miles o todo junto. */
const LAST_NUMBER = /(\p{Nd}{1,3}(?:\.\p{Nd}{3})+|\p{Nd}+)$/u;
/** Cuántos dígitos puede tener una concentración. Más que eso es otra cosa, lleve o no una unidad. */
const MAX_CONCENTRATION_DIGITS = { ui: 7, other: 6 } as const;

const DOCUMENT_WORD = new RegExp(`(?<![${L}])(?:dni|d\\.n\\.i|documento|cuil|cuit)(?![${L}])`, "giu");
const MEMBER_WORD = new RegExp(`(?<![${L}])(?:afiliad[oa]s?|credencial|soci[oa]|carnet)(?![${L}])`, "giu");
const PHONE_WORD = new RegExp(`(?<![${L}])(?:tel[eé]fono|tel|cel|celu|celular|whatsapp|wsp|wpp|llam[${L}]*|contacto)(?![${L}])`, "giu");
const WORD_KINDS: [RegExp, PlaceholderKind][] = [[DOCUMENT_WORD, "DNI"], [MEMBER_WORD, "AFILIADO"], [PHONE_WORD, "TELEFONO"]];

/** Las palabras que anulan la excepción de concentración: documento, DNI, afiliado, credencial, socio. */
const hasIdentificationWord = (s: string) => [DOCUMENT_WORD, MEMBER_WORD].some((rx) => s.search(rx) !== -1);

const countDigits = (s: string) => (s.match(/\p{Nd}/gu) ?? []).length;

/** La palabra de identificación más cercana: la última de antes; si no hay, la primera de después. */
function kindByWords(before: string, after: string): PlaceholderKind | null {
  let best: { kind: PlaceholderKind; at: number } | null = null;
  for (const [rx, kind] of WORD_KINDS) {
    for (const m of before.matchAll(rx)) if (!best || m.index > best.at) best = { kind, at: m.index };
  }
  if (best) return best.kind;
  for (const [rx, kind] of WORD_KINDS) {
    for (const m of after.matchAll(rx)) if (!best || m.index < best.at) best = { kind, at: m.index };
  }
  return best ? best.kind : null;
}

function kindByShape(raw: string): PlaceholderKind {
  if (raw.startsWith("+")) return "TELEFONO";
  if (/^\p{Nd}{1,2}\.\p{Nd}{3}\.\p{Nd}{3}$/u.test(raw)) return "DNI";
  const digits = countDigits(raw);
  if (digits >= 10 && digits <= 13 && /^(?:54|0|11|15)/.test(raw)) return "TELEFONO";
  return "NUMERO";
}

/** Ventanas alrededor de un número. Para la excepción de concentración solo vale la misma frase. */
const WINDOW = { before: 40, after: 30 } as const;
const sameClauseBefore = (s: string) => s.slice(Math.max(s.lastIndexOf("\n"), s.lastIndexOf(";"), s.lastIndexOf("!"), s.lastIndexOf("?"), s.search(/\.\s[^.]*$/)) + 1);
const sameClauseAfter = (s: string) => s.split(/[\n;!?]|\.(?=\s|$)/)[0];

function replaceNumbers(text: string, w: Work): string {
  let out = "";
  let last = 0;
  for (const m of text.matchAll(DIGIT_RUN)) {
    let start = m.index;
    let end = start + m[0].length;
    if (start < last) continue;
    const before = text.slice(Math.max(last, start - WINDOW.before), start);
    const after = text.slice(end, end + WINDOW.after);
    const kind = () => kindByWords(before, after) ?? kindByShape(m[0]);

    const unit = UNIT_AFTER.exec(text.slice(end));
    const gluedBefore = start > last && GLUED.test(text[start - 1]);
    if (unit && !gluedBefore && !hasIdentificationWord(sameClauseBefore(before) + " " + sameClauseAfter(after))) {
      const lastNumber = LAST_NUMBER.exec(m[0]);
      const limit = unit[1].toLowerCase() === "ui" ? MAX_CONCENTRATION_DIGITS.ui : MAX_CONCENTRATION_DIGITS.other;
      if (lastNumber && countDigits(lastNumber[0]) <= limit) {
        // La concentración se queda. Lo que venga antes en la misma secuencia se juzga solo.
        const rest = m[0].slice(0, lastNumber.index);
        if (countDigits(rest) >= 6) {
          const tail = /\s+$/.exec(rest)?.[0] ?? " ";
          out += text.slice(last, start) + w.mark(kindByWords(before, "") ?? kindByShape(rest.replace(TRAILING_SEPARATORS, ""))) + tail + lastNumber[0];
          last = end;
        }
        continue;
      }
    }
    // Las letras pegadas se van con el número: una credencial "AB123456C" es un solo dato.
    while (start > last && GLUED.test(text[start - 1])) start--;
    while (end < text.length && GLUED.test(text[end])) end++;
    out += text.slice(last, start) + w.mark(kind());
    last = end;
  }
  return out + text.slice(last);
}

// ── 5. Direcciones ───────────────────────────────────────────────────────────────────

const ADDRESS_STATED = new RegExp(
  `(?<![${L}])(?:mi\\s+(?:direcci[oó]n|domicilio)(?:\\s+es)?|(?:direcci[oó]n|domicilio)\\s*(?:es(?![${L}])|:)|vivo\\s+en|estoy\\s+en\\s+la\\s+calle)\\s*:?\\s*[^\\n;?${NOT_MARK}]{1,80}`, "giu");
const ADDRESS_PATTERNS: RegExp[] = [
  // Calle y altura.
  new RegExp(`(?<![${L}])(?:calle|avenida|avda?\\.?|av\\.?|pasaje|pje\\.?|bv\\.?|boulevard|bulevar|diagonal|diag\\.?)\\s+(?:[^\\n,;.${NOT_MARK}]{1,40}?\\s+)?(?:n[°º]\\s*)?\\p{Nd}{1,5}${NOT_BEFORE_WORD}`, "giu"),
  new RegExp(`(?<![${L}])(?:n[°º]|nro\\.?|altura)\\s*\\p{Nd}{1,5}${NOT_BEFORE_WORD}`, "giu"),
  // Piso, departamento, casa, lote.
  new RegExp(`(?<![${L}])(?:piso\\s*\\p{Nd}{1,2}|\\p{Nd}{1,2}\\s*[°º]?\\s*piso|(?:depto|dpto|dto|departamento)\\.?\\s*(?:\\p{Nd}{1,3}\\s?[${L}]?|[${L}])|(?:casa|lote|torre|manzana|mz\\.?|timbre|uf)\\s*\\p{Nd}{1,4})${NOT_BEFORE_WORD}`, "giu"),
  // Entre calles y esquina.
  new RegExp(`(?<![${L}])entre\\s+[^\\n,;.${NOT_MARK}]{1,40}?\\s+y\\s+[${L}][${LN}]*(?:\\s+[${L}][${LN}]*)?`, "giu"),
  new RegExp(`(?<![${L}])esq(?:uina)?\\.?\\s+(?:de\\s+)?[${L}][${LN}]*(?:\\s+[${L}][${LN}]*)?`, "giu"),
];

function replaceAddresses(text: string, w: Work): string {
  let out = text.replace(ADDRESS_STATED, () => w.mark("DIRECCION"));
  for (const rx of ADDRESS_PATTERNS) out = out.replace(rx, () => w.mark("DIRECCION"));
  return out;
}

// ── 7 y 8. Lo que sigue a una fórmula ────────────────────────────────────────────────

const WORD_TOKEN = /[\p{L}\p{Nd}'’-]+/gu;
const FOLLOWING = `((?:[${LN}'’-]+[^\\S\\n]*){1,4})`;

const NAME_FORMULA = new RegExp(
  `(?<![${L}])((?:me\\s+llamo|mi\\s+nombre(?:\\s+y\\s+apellido)?\\s+es|nombre(?:\\s+y\\s+apellido)?\\s*:|a\\s+nombre\\s+de)\\s+)${FOLLOWING}`, "giu");
const INSURER_FORMULA = new RegExp(
  `(?<![${L}])((?:obra\\s+social|prepaga|afiliad[oa]\\s+(?:a|de|en)|cobertura\\s+de)(?:\\s+(?:es|la|el|de|se\\s+llama)(?![${L}]))*\\s*:?\\s+)${FOLLOWING}`, "giu");

/** Una credencial corta o con letras, dicha con su nombre: "afiliado AB12", "mi credencial es 44-B". */
const CREDENTIAL_FORMULA = new RegExp(
  `(?<![${L}])((afiliad[oa]|credencial|soci[oa]|carnet|dni|documento)(?:\\s+(?:es|n[uú]mero|nro\\.?|n[°º])(?![${L}]))*\\s*:?\\s+)[${LN}/-]*\\p{Nd}[${LN}/-]*`, "giu");

const NAME_STOP = new Set([
  "y", "e", "pero", "que", "para", "con", "quiero", "queria", "quería", "necesito", "tengo", "mi", "mis", "dni", "documento", "tel", "telefono",
  "teléfono", "cel", "vivo", "soy", "obra", "afiliado", "afiliada", "gracias", "hola", "por",
]);
const INSURER_STOP = new Set([
  ...NAME_STOP, "o", "ni", "no", "si", "sí", "me", "les", "hay", "tienen", "tenes", "tenés", "trabajan", "aceptan", "toman", "reciben", "cubre",
  "cubren", "atienden", "puedo", "cual", "cuál", "cuales", "cuáles", "tambien", "también", "nada", "alguna", "ninguna", "particular",
]);

/** Reemplaza las palabras que siguen a la fórmula, hasta la primera que ya no es parte del dato. */
function replaceFollowing(text: string, formula: RegExp, stop: ReadonlySet<string>, kind: PlaceholderKind, w: Work, onHit?: () => void): string {
  return text.replace(formula, (whole, lead: string, following: string) => {
    let takenEnd = 0;
    for (const token of following.matchAll(WORD_TOKEN)) {
      if (stop.has(token[0].toLowerCase())) break;
      takenEnd = token.index + token[0].length;
    }
    if (takenEnd === 0) return whole;
    onHit?.();
    return lead + w.mark(kind) + following.slice(takenEnd);
  });
}

// ── Un texto ─────────────────────────────────────────────────────────────────────────

function prepare(text: string): { text: string; cut: boolean } {
  const clean = text.replace(PRIVATE_USE, "").normalize("NFC");
  return clean.length > MAX_LENGTH ? { text: clean.slice(0, MAX_LENGTH), cut: true } : { text: clean, cut: false };
}

/** Qué obras sociales de la lista se nombran, y el texto con ellas reemplazadas. */
function replaceInsurers(text: string, c: Compiled, w: Work, found: Set<string>): string {
  let out = text;
  for (const { id, rx } of c.insurers) out = out.replace(rx, () => { found.add(id); return w.mark("OBRA_SOCIAL"); });
  return out;
}

// ── La conversación ──────────────────────────────────────────────────────────────────

export type CoverageState = "obra_social" | "particular";

export interface FilteredMessage {
  id: string;
  author: Exclude<MessageAuthor, "unknown">;
  at: Date;
  text: SafeText;
}

export interface FilteredConversation {
  messages: FilteredMessage[];
  /** Lo que resolvió el código en el último turno de cobertura; `null` si no hubo ninguno. */
  coverage: CoverageState | null;
  /** Obras sociales de la lista que nombró el cliente, por su identificador. */
  insurerIds: string[];
  /** El cliente nombró una obra social que no está en la lista. */
  unlistedInsurer: boolean;
  /** Cuántos datos se reemplazaron, por tipo. */
  counts: PiiCounts;
  omitted: { internalNotes: number; withoutText: number; unknownAuthor: number };
}

/** El mensaje pide algo: lleva un signo de pregunta o un verbo de pedido. */
const ASKS = new RegExp(`\\?|(?<![${L}])(?:indic|ingres|envi|pas[aá]|escrib|dec[ií]|complet|inform|necesit|brind|dej[aá]|mand|por\\s+favor|porfa)`, "iu");

const SAYS_PRIVATE = new RegExp(`(?<![${L}])(?:particular|sin\\s+(?:obra\\s+social|cobertura|prepaga)|no\\s+tengo|lo\\s+(?:abono|pago)|efectivo)(?![${L}])`, "iu");
/** Dice que tiene cobertura sin decir cuál: el botón del menú, o un "sí". */
const SAYS_COVERED = /^\s*(?:obra\s+social|prepaga|cobertura(?:\s+m[eé]dica)?|s[ií]|tengo(?:\s+(?:obra\s+social|prepaga|cobertura))?)[\s.!]*$/iu;

export function filterConversation(messages: readonly SnapshotMessage[], config: PiiFilterConfig): FilteredConversation {
  const c = compile(config);
  const counts = emptyCounts();
  const omitted = { internalNotes: 0, withoutText: 0, unknownAuthor: 0 };
  const insurerIds = new Set<string>();
  let unlistedInsurer = false;
  let coverage: CoverageState | null = null;
  const out: FilteredMessage[] = [];

  // El turno abierto: qué se preguntó, si el cliente ya contestó, y lo que contestó sobre la cobertura.
  let turn: "identity" | "coverage" | null = null;
  let answered = false;
  let coverageReply: string[] = [];
  const closeCoverageTurn = () => {
    if (coverageReply.length === 0) return;
    const reply = coverageReply.join(" ");
    coverageReply = [];
    const named = new Set<string>();
    replaceInsurers(reply, c, new Work(), named);
    if (named.size > 0) {
      coverage = "obra_social";
      for (const id of named) insurerIds.add(id);
    } else if (SAYS_PRIVATE.test(reply)) {
      coverage = "particular";
    } else {
      coverage = "obra_social";
      if (!SAYS_COVERED.test(reply)) unlistedInsurer = true;
    }
  };

  for (const m of messages) {
    if (m.isInternalNote) { omitted.internalNotes++; continue; }
    if (m.author === "unknown") { omitted.unknownAuthor++; continue; }
    if (m.text === null || m.text.trim() === "") { omitted.withoutText++; continue; }
    const { text, cut } = prepare(m.text);
    const w = new Work();
    let filtered: string;

    if (m.author === "customer" && turn !== null) {
      answered = true;
      if (turn === "coverage") coverageReply.push(text);
      filtered = w.mark(turn === "identity" ? "DATO_PERSONAL" : "COBERTURA");
    } else {
      if (m.author !== "customer") {
        const asksIdentity = ASKS.test(text) && c.identity.some((rx) => rx.test(text));
        const asksCoverage = !asksIdentity && c.coverage.some((rx) => rx.test(text));
        // Una aclaración del menú antes de la respuesta deja el turno abierto.
        if (asksIdentity || asksCoverage || answered) {
          closeCoverageTurn();
          turn = asksIdentity ? "identity" : asksCoverage ? "coverage" : null;
          answered = false;
        }
      }
      const named = new Set<string>();
      filtered = replaceLinks(text, c, w);
      filtered = replaceInsurers(filtered, c, w, named);
      filtered = replaceNumbers(filtered, w);
      filtered = filtered.replace(CREDENTIAL_FORMULA, (_, lead: string, word: string) => lead + w.mark(/^d/i.test(word) ? "DNI" : "AFILIADO"));
      filtered = replaceAddresses(filtered, w);
      for (const rx of c.contactNames) filtered = filtered.replace(rx, () => w.mark("NOMBRE"));
      filtered = replaceFollowing(filtered, NAME_FORMULA, NAME_STOP, "NOMBRE", w);
      filtered = replaceFollowing(filtered, INSURER_FORMULA, INSURER_STOP, "OBRA_SOCIAL", w, () => { if (m.author === "customer") unlistedInsurer = true; });
      if (m.author === "customer") for (const id of named) insurerIds.add(id);
    }

    for (const kind of PLACEHOLDER_KINDS) counts[kind] += w.counts[kind];
    out.push({ id: m.id, author: m.author, at: m.at, text: new FilteredText(w.render(filtered) + (cut ? CUT_NOTE : "")) });
  }
  closeCoverageTurn();

  return { messages: out, coverage, insurerIds: [...insurerIds], unlistedInsurer, counts, omitted };
}

// ── Los textos del conocimiento ──────────────────────────────────────────────────────

export type KnowledgeTextResult =
  | { ok: true; text: SafeText }
  /** El texto tiene algo con forma de dato personal: no se manda. Lleva el tipo, nunca el dato. */
  | { ok: false; kinds: PlaceholderKind[] };

/**
 * Un texto libre del conocimiento, justo antes de mandarlo al modelo. No se le reemplaza nada:
 * si algo tiene forma de dato personal, la entrada entera no se manda y el agente deriva. La
 * dirección de un local es un campo estructurado que inserta el código; no pasa por acá.
 */
export function filterKnowledgeText(text: string, config: PiiFilterConfig): KnowledgeTextResult {
  const c = compile(config);
  const prepared = prepare(text);
  const w = new Work();
  let filtered = replaceLinks(prepared.text, c, w);
  filtered = replaceNumbers(filtered, w);
  filtered = replaceAddresses(filtered, w);
  replaceFollowing(filtered, NAME_FORMULA, NAME_STOP, "NOMBRE", w);
  const kinds = PLACEHOLDER_KINDS.filter((kind) => w.counts[kind] > 0);
  if (kinds.length > 0 || prepared.cut) return { ok: false, kinds };
  return { ok: true, text: new FilteredText(prepared.text) };
}
