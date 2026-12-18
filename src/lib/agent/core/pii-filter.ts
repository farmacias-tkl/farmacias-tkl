/**
 * Filtro de datos personales: lo que pasa entre una conversación y el modelo (plan 6.1).
 *
 * El modelo solo acepta `SafeText`, y un `SafeText` solo se puede crear acá adentro. Mandar un
 * texto sin filtrar no compila. El objeto no lleva el texto: se lee con `readSafeText`, que
 * mira un registro privado y tira si el objeto no salió del filtro.
 *
 * Reglas, en este orden:
 *   1. Links: `[RECETA DIGITAL: proveedor]` si el dominio es de una plataforma de receta;
 *      `[LINK]` si no. Del link no queda nada más.
 *   2. Correos: `[CORREO]`.
 *   3. Nombres y alias de las obras sociales de la lista: `[OBRA SOCIAL]`.
 *   4. Toda secuencia de seis dígitos o más, con signos entre dígito y dígito (menos los dos
 *      puntos de una hora): `[DNI]`, `[AFILIADO]`, `[TELÉFONO]` o `[NÚMERO]`. Se conserva una
 *      concentración (un número seguido de UI, mg, mcg, ml o g), salvo que en la misma frase
 *      haya una palabra de identificación o que el número sea demasiado largo para serlo.
 *   5. Una credencial corta dicha con su nombre ("afiliado AB12").
 *   6. Direcciones, por patrones: `[DIRECCIÓN]`.
 *   7. Un nombre presentado con una fórmula ("me llamo", "a nombre de"): `[NOMBRE]`.
 *   8. El nombre del contacto, si quien arma la foto lo conoce: `[NOMBRE]`.
 *   9. Lo que sigue a "obra social", "prepaga" o "afiliado a", aunque no esté en la lista.
 *  10. Turnos de identificación y de cobertura: la respuesta del cliente a un mensaje que pide
 *      un dato personal o la cobertura se reemplaza ENTERA, sea lo que sea. De la cobertura,
 *      el código resuelve el estado ("obra social" o "particular") y qué obra social de la
 *      lista se nombró; al modelo no le llega ningún nombre.
 *  11. No se incluyen las notas internas, los mensajes sin texto ni los de autor desconocido.
 *      Un mensaje más largo que el tope no se filtra: se reemplaza entero.
 *
 * Los textos del conocimiento pasan por las mismas reglas 1 a 9, pero no se corrigen: si una
 * sola coincide, el texto no se manda.
 *
 * LÍMITES. Es por patrones. Un nombre propio escrito adentro de un mensaje, sin fórmula, no se
 * detecta. Una dirección sin palabra de calle ("Los Inventados 742") escrita sola pasa, salvo en la
 * respuesta a una pregunta por la dirección: no se distingue de "ibuprofeno 600". Sí se tapa (18/12)
 * cuando el mensaje dice dónde: "cerca de…", "vivo en…", "¿hacen envíos a…?". Una obra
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

/** Los textos que salieron del filtro, con su contenido. El objeto no lo lleva: se lee solo con `readSafeText`. */
const issued = new WeakMap<object, string>();
/** Solo `issue` lo prende. El constructor se alcanza por el prototipo de cualquier texto filtrado, así que sin esto tira. */
let issuing = false;

class FilteredText {
  /** Campo privado: hace que un objeto cualquiera no sea un `SafeText` para el compilador. */
  readonly #filtered = true;
  constructor(text: string) {
    if (!issuing) throw new Error("pii-filter: un SafeText solo sale del filtro");
    void this.#filtered;
    Object.freeze(this);
    issued.set(this, text);
  }
}

/** Un texto que ya pasó por el filtro. La clase no se exporta: solo este archivo lo crea. */
export type SafeText = FilteredText;

function issue(text: string): SafeText {
  issuing = true;
  try { return new FilteredText(text); } finally { issuing = false; }
}

export function isSafeText(value: unknown): value is SafeText {
  return typeof value === "object" && value !== null && issued.has(value);
}

/**
 * El contenido de un texto filtrado. Es la única forma de leerlo, y tira si el objeto no salió
 * del filtro: una copia armada a mano compila con algún rodeo, pero acá no pasa.
 */
export function readSafeText(value: SafeText): string {
  const text = issued.get(value);
  if (text === undefined) throw new Error("pii-filter: ese texto no salió del filtro");
  return text;
}

// ── Marcas ───────────────────────────────────────────────────────────────────────────

export const PLACEHOLDER_KINDS = [
  "RECETA_DIGITAL", "LINK", "CORREO", "DNI", "AFILIADO", "TELEFONO", "NUMERO", "DIRECCION", "NOMBRE", "DATO_PERSONAL", "COBERTURA", "OBRA_SOCIAL",
  "TEXTO_LARGO",
] as const;
export type PlaceholderKind = (typeof PLACEHOLDER_KINDS)[number];
export type PiiCounts = Record<PlaceholderKind, number>;

export const PLACEHOLDER_LABELS: Readonly<Record<PlaceholderKind, string>> = Object.freeze({
  RECETA_DIGITAL: "RECETA DIGITAL", LINK: "LINK", CORREO: "CORREO", DNI: "DNI", AFILIADO: "AFILIADO", TELEFONO: "TELÉFONO", NUMERO: "NÚMERO",
  DIRECCION: "DIRECCIÓN", NOMBRE: "NOMBRE", DATO_PERSONAL: "DATO PERSONAL", COBERTURA: "COBERTURA", OBRA_SOCIAL: "OBRA SOCIAL",
  TEXTO_LARGO: "TEXTO DEMASIADO LARGO",
});

const emptyCounts = (): PiiCounts => Object.fromEntries(PLACEHOLDER_KINDS.map((k) => [k, 0])) as PiiCounts;

/**
 * Mientras se filtra, una marca es un carácter de uso privado (U+E000 a U+F8FF) y no su texto:
 * así una regla posterior no vuelve a leer "[OBRA SOCIAL]" como si lo hubiera escrito el
 * cliente. Esos caracteres se le sacan al texto de entrada antes de empezar.
 */
const MARK_BASE = 0xe100;
const MARK_OPEN = String.fromCharCode(0xe000);
const MARK_CLOSE = String.fromCharCode(0xe001);
/** Fragmento para usar adentro de una clase: cualquier carácter de uso privado. */
const MARK_RANGE = "\\uE000-\\uF8FF";
const PRIVATE_USE = new RegExp(`[${MARK_RANGE}]`, "g");
const MARK = new RegExp(`\\uE000([\\uE100-\\uF8FF])\\uE001`, "g");

/**
 * El texto más largo que se filtra. Uno más largo no se corta (cortar podría dejar la mitad de
 * un número): se reemplaza entero. Es un tope contra un texto armado para trabar las reglas.
 */
const MAX_LENGTH = 8_000;

class Work {
  readonly counts = emptyCounts();
  private readonly labels: string[] = [];
  mark(kind: PlaceholderKind, detail?: string): string {
    this.counts[kind]++;
    const index = this.labels.push(detail ? `${PLACEHOLDER_LABELS[kind]}: ${detail}` : PLACEHOLDER_LABELS[kind]) - 1;
    return MARK_OPEN + String.fromCharCode(MARK_BASE + index) + MARK_CLOSE;
  }
  render(text: string): string {
    return text.replace(MARK, (_, c: string) => `[${this.labels[c.charCodeAt(0) - MARK_BASE]}]`);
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
  /** Mensajes que piden un dato personal, en la notación de Postgres. La respuesta se reemplaza entera. */
  identityQuestions: readonly string[];
  /** Mensajes que preguntan por la cobertura, en la notación de Postgres. La respuesta se reemplaza entera. */
  coverageQuestions: readonly string[];
  /** El nombre del contacto según el canal, si se conoce. Se reemplaza donde aparezca. */
  contactNames: readonly string[];
}

/**
 * Lo que pide un dato personal. Un mensaje del menú o de un operador que lo nombra abre un
 * turno, pregunte o no ("Número de afiliado"). También lo abre uno que solo informa ("nuestra
 * dirección es…"): la respuesta del cliente se pierde, que es el lado seguro.
 */
/**
 * El recordatorio del token que el agente suma al aviso de la espera (12/12). Nombra el token y
 * la credencial, pero no pide ningún dato: no abre un turno de identificación. Lo que el cliente
 * escriba después se filtra como cualquier mensaje (un número sigue tapándose).
 */
export const TOKEN_REMINDER_TEXT = "Recordá tener a mano el token de la credencial porque lo vamos a necesitar para validar la orden.";

export const DEFAULT_IDENTITY_QUESTIONS: readonly string[] = [
  "(n[uú]mero|nro\\.?|n°) de (afiliad[oa]|soci[oa]|credencial|documento|dni|tel[eé]fono|contacto|celular)",
  "\\m(dni|documento|credencial|carnet|token)\\M",
  "nombre (y apellido|completo)|\\m(tu|su) (nombre|apellido)\\M|a nombre de qui[eé]n|c[oó]mo (te llam[aá]s|se llama)",
  "\\m(direcci[oó]n|domicilio)\\M",
  // 18/12: el agente pide la calle y la altura, o el barrio, para el costo del envío o la sucursal más cercana.
  "calle y (la )?altura|barrio o localidad",
  "\\m(tel[eé]fono|celular)\\M",
  "fecha de nacimiento",
  "\\m(mail|correo)\\M",
];

export const DEFAULT_COVERAGE_QUESTIONS: readonly string[] = [
  "cobertura m[eé]dica o lo abon[aá]s",
  "(cu[aá]l|qu[eé]) (es )?(tu |su )?(obra social|prepaga|cobertura)",
  "obra social o (prepaga|particular)",
  // Cualquier pregunta que nombre la cobertura: "¿Tenés obra social?".
  "\\m(obra social|prepaga|cobertura)\\M[^|]{0,80}\\?",
  "\\m(tu|su) (obra social|prepaga|cobertura)\\M",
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
const stripMarks = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "");

/** Una expresión que encuentra un nombre sin mirar mayúsculas, acentos ni cuántos espacios lleva. */
function nameRegex(name: string): RegExp | null {
  const plain = name.replace(PRIVATE_USE, "").normalize("NFC").trim().toLowerCase();
  if ([...plain].filter((c) => /[\p{L}\p{Nd}]/u.test(c)).length < 2) return null;
  let source = "";
  for (const c of plain.replace(/\s+/g, " ")) {
    const base = stripMarks(c);
    if (c === " ") source += "\\s+";
    else if (VOWELS[base]) source += `[${VOWELS[base]}${c}]`;
    // Una letra con un signo que no está en la tabla (una cedilla): vale con el signo y sin él.
    else if (/^[\p{L}\p{Nd}]$/u.test(c)) source += base !== c && /^[\p{L}\p{Nd}]$/u.test(base) ? `[${base}${c}]` : c;
    // Cualquier signo (un guion, un apóstrofo) va por su código: nunca se lee como parte de la expresión.
    else source += `\\u{${(c.codePointAt(0) as number).toString(16)}}`;
  }
  return new RegExp(`${NOT_AFTER_WORD}${source}${NOT_BEFORE_WORD}`, "giu");
}

/** El nombre de un proveedor de receta, sacado del fragmento de la configuración y nunca del link. */
function providerLabel(fragment: string): string {
  return fragment.replace(/\[[^\]]*\][*+?]?|\{[^}]*\}/g, "").replace(/[\\()|*+?]/g, "");
}

const byLength = (a: string, b: string) => b.length - a.length;

type StaticCompiled = Omit<Compiled, "contactNames">;
/** La parte de la configuración que no cambia de una conversación a otra, por su contenido y no por el objeto. */
let lastStatic: { key: string; value: StaticCompiled } | null = null;

function compileStatic(config: PiiFilterConfig): StaticCompiled {
  const key = JSON.stringify([config.prescriptionDomains, config.insurers.map((i) => [i.id, i.names]), config.identityQuestions, config.coverageQuestions]);
  if (lastStatic?.key === key) return lastStatic.value;
  const value: StaticCompiled = {
    providers: config.prescriptionDomains.map((fragment) => {
      const rx = pgToRegExp(`(${fragment})`);
      return { label: providerLabel(fragment), whole: new RegExp(`^(?:${rx.source})$`, rx.flags) };
    }),
    insurers: config.insurers
      .flatMap((insurer) => insurer.names.map((name) => ({ id: insurer.id, name })))
      .sort((a, b) => byLength(a.name, b.name))
      .flatMap(({ id, name }) => { const rx = nameRegex(name); return rx ? [{ id, rx }] : []; }),
    identity: config.identityQuestions.map(pgToRegExp),
    coverage: config.coverageQuestions.map(pgToRegExp),
  };
  lastStatic = { key, value };
  return value;
}

/**
 * Tira si una expresión de la configuración no se sabe traducir. El error nunca lleva un nombre
 * ni un fragmento de la configuración. El nombre del contacto se arma en cada llamada: es de
 * una conversación y no se guarda.
 */
function compile(config: PiiFilterConfig): Compiled {
  let contactNames: RegExp[];
  try {
    contactNames = config.contactNames
      .flatMap((name) => name.split(/[\s,]+/))
      .filter((token) => [...token].length >= 2)
      .sort(byLength)
      .flatMap((token) => nameRegex(token) ?? []);
  } catch {
    throw new Error("pii-filter: no se pudo armar la regla del nombre del contacto");
  }
  let rest: StaticCompiled;
  try {
    rest = compileStatic(config);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("pg-regex:")) throw e;
    throw new Error("pii-filter: no se pudo armar una regla de la configuración");
  }
  return { ...rest, contactNames };
}

// ── 1 y 2. Links y correos ───────────────────────────────────────────────────────────

/** Con "https://", o con "www." al principio de una palabra ("x@www.ejemplo.com" es un correo). */
const URL_WITH_SCHEME = new RegExp(`(?:https?:\\/\\/|(?<![${LN}@._-])www\\.)[^\\s${MARK_RANGE}]+`, "giu");
/** La parte de adelante de la arroba tiene tope: sin eso, un texto largo sin arroba se recorre muchas veces. */
const EMAIL = new RegExp(`[^\\s@${MARK_RANGE}]{1,64}\\s?@\\s?[${LN}-]+(?:\\.[${LN}-]+)+`, "gu");
/** Un dominio escrito sin "https://": letras y puntos, con o sin puerto y camino. */
const BARE_DOMAIN = new RegExp(`(?<![${LN}@._-])(?<!@\\s)((?:[a-z0-9-]+\\.)+([a-z]{2,24}))${NOT_BEFORE_WORD}(?!\\.[${LN}])(?!\\s?@)((?::\\p{Nd}+)?(?:[\\/?#][^\\s${MARK_RANGE}]*)?)`, "giu");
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
    // El dominio suelto va antes que el correo: un camino con una arroba adentro es parte del link.
    .replace(BARE_DOMAIN, (m, host: string, tld: string, tail: string) => {
      const provider = providerOf(host.toLowerCase(), c);
      if (provider) return w.mark("RECETA_DIGITAL", provider);
      return tail !== "" || STRONG_TLDS.has(tld.toLowerCase()) ? w.mark("LINK") : m;
    })
    .replace(EMAIL, () => w.mark("CORREO"));
}

// ── 4. Números ───────────────────────────────────────────────────────────────────────

/**
 * Seis dígitos o más. Entre dos dígitos puede haber hasta sesenta signos cualesquiera (un punto,
 * espacios, una raya larga, un asterisco, un salto de línea), menos letras y menos los dos
 * puntos: "08:00" es una hora.
 */
const SEPARATOR = `[^\\p{L}\\p{Nd}:${MARK_RANGE}]`;
const DIGIT_RUN = new RegExp(`\\+?\\p{Nd}(?:${SEPARATOR}{0,60}\\p{Nd}){5,}`, "gu");
const GLUED = /[\p{L}\p{Nd}]/u;
const UNIT_AFTER = /^\s{0,2}(ui|mcg|mg|ml|g)(?![\p{L}\p{Nd}])/iu;
/** El último número de la secuencia: con puntos de miles o todo junto. */
const LAST_NUMBER = /(\p{Nd}{1,3}(?:\.\p{Nd}{3})+|\p{Nd}+)$/u;
/** Lo único que puede ir adelante de una concentración sin ser otro dato: una cantidad ("2 100000 UI"). */
const QUANTITY_BEFORE = /^\p{Nd}{1,3}\s+$/u;
/** Cuántos dígitos puede tener una concentración. Más que eso es otra cosa, lleve o no una unidad. */
const MAX_CONCENTRATION_DIGITS = { ui: 7, other: 6 } as const;

const DOCUMENT_WORD = new RegExp(`(?<![${L}])(?:dni|d\\.n\\.i|documento|cuil|cuit)(?![${L}])`, "giu");
const MEMBER_WORD = new RegExp(`(?<![${L}])(?:afiliad[oa]s?|credencial|soci[oa]|carnet)(?![${L}])`, "giu");
const PHONE_WORD = new RegExp(`(?<![${L}])(?:tel[eé]fono|tel|cel|celu|celular|whatsapp|wsp|wpp|llam[${L}]*|contacto)(?![${L}])`, "giu");
const WORD_KINDS: [RegExp, PlaceholderKind][] = [[DOCUMENT_WORD, "DNI"], [MEMBER_WORD, "AFILIADO"], [PHONE_WORD, "TELEFONO"]];

/** Las palabras que anulan la excepción de concentración: las de documento, de afiliado y de teléfono. */
const hasIdentificationWord = (s: string) => WORD_KINDS.some(([rx]) => s.search(rx) !== -1);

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

/** Ventanas alrededor de un número. Para la excepción de concentración, hacia adelante solo vale la misma frase. */
const WINDOW = { before: 40, after: 30 } as const;
const sameClauseAfter = (s: string) => s.split(/[\n;!?]|\.(?=\s|$)/)[0];

function replaceNumbers(text: string, w: Work): string {
  let out = "";
  let last = 0;
  // Se busca de a una: después de un reemplazo que se llevó letras pegadas, la búsqueda sigue
  // desde ahí y no saltea el número que venga atrás.
  const run = new RegExp(DIGIT_RUN.source, DIGIT_RUN.flags);
  for (let m = run.exec(text); m !== null; m = run.exec(text)) {
    let start = m.index;
    let end = start + m[0].length;
    if (start < last) continue;
    const before = text.slice(Math.max(last, start - WINDOW.before), start);
    const after = text.slice(end, end + WINDOW.after);

    const unit = UNIT_AFTER.exec(text.slice(end));
    const gluedBefore = start > last && GLUED.test(text[start - 1]);
    if (unit && !gluedBefore && !hasIdentificationWord(before + " " + sameClauseAfter(after))) {
      const lastNumber = LAST_NUMBER.exec(m[0]);
      const limit = unit[1].toLowerCase() === "ui" ? MAX_CONCENTRATION_DIGITS.ui : MAX_CONCENTRATION_DIGITS.other;
      if (lastNumber && countDigits(lastNumber[0]) <= limit) {
        // La concentración se queda. Lo que venga antes en la misma secuencia se juzga solo, y
        // solo si está separado por espacios: "12-345-678 mg" no es una concentración.
        const rest = m[0].slice(0, lastNumber.index);
        if (rest === "" || QUANTITY_BEFORE.test(rest)) continue;
        if (/\s$/.test(rest) && countDigits(rest) >= 6) {
          out += text.slice(last, start) + w.mark(kindByWords(before, "") ?? kindByShape(rest.trimEnd())) +/\s+$/.exec(rest)?.[0] + lastNumber[0];
          last = end;
          continue;
        }
      }
    }
    // Las letras pegadas se van con el número: una credencial "AB123456C" es un solo dato.
    while (start > last && GLUED.test(text[start - 1])) start--;
    while (end < text.length && GLUED.test(text[end])) end++;
    out += text.slice(last, start) + w.mark(kindByWords(before, after) ?? kindByShape(m[0]));
    last = end;
    run.lastIndex = end;
  }
  return out + text.slice(last);
}

/** Comillas que pueden abrir un dato: no lo esconden. */
const QUOTE = `["'«“‘(]`;

/** Una credencial corta o con letras, dicha con su nombre: "afiliado AB12", "mi credencial es 44-B". */
const CREDENTIAL_FORMULA = new RegExp(
  `(?<![${L}])(?:` +
  // Con "es" o con dos puntos, lo que sigue es la credencial, tenga o no un dígito.
  `((afiliad[oa]|credencial|soci[oa]|carnet|dni|documento)(?:\\s+(?:n[uú]mero|nro\\.?|n[°º])(?![${L}]))*(?:\\s+es(?![${L}])\\s*:?\\s*|\\s*:\\s*)(?:(?:el\\s+)?(?:n[uú]mero|nro\\.?|n[°º])(?![${L}])\\s*)?${QUOTE}*)[${LN}/-]+` +
  // Sin eso, solo si lleva un dígito: "soy afiliado y quiero" no es una credencial.
  `|((afiliad[oa]|credencial|soci[oa]|carnet|dni|documento)(?:\\s+(?:n[uú]mero|nro\\.?|n[°º])(?![${L}]))*\\s+)[${LN}/-]*\\p{Nd}[${LN}/-]*)`, "giu");

// ── 5b. Número rotulado de cualquier largo, y alias bancario (revisión del 13/12, A1) ──

/** Lo que puede ir entre el rótulo y el dato: "es", "es el", "número", "nro de", dos puntos. */
const LABEL_FILLER = `(?:\\s*:\\s*|\\s+(?:es|el|la|mi|de|del|este|siguiente|seguridad|c[oó]digo|nro\\.?|n[uú]m\\.?|n[uú]mero|n[°º])(?![${L}])(?:\\s*:)?)*`;
/** Grupos de dígitos con hasta tres separadores entre uno y otro: "12 34 5", "20-1234", "77/01". */
const NUMBER_RUN = `\\p{Nd}(?:[ .:\\-/]{0,3}\\p{Nd})*[${LN}/-]*`;
const LABEL_WORDS = `d\\.?n\\.?i\\.?|documento|cuil|cuit|afiliad[oa]s?|credencial|soci[oa]|carnet|token`;
/** Un rótulo de dato y el número que le sigue, tenga el largo que tenga y venga como venga separado. */
const LABELED_RUN = new RegExp(`((?<![${L}])(${LABEL_WORDS})(?![${L}])${LABEL_FILLER}\\s*)${NUMBER_RUN}`, "giu");
const LABEL_WORD = new RegExp(`(?<![${L}])(${LABEL_WORDS})(?![${L}])`, "giu");
const labelKind = (word: string): PlaceholderKind => (/^(?:d|cui)/i.test(word) ? "DNI" : /^token/i.test(word) ? "NUMERO" : "AFILIADO");

/** Un alias dicho con su nombre. Con "es" o dos puntos, lo que sigue es el alias; sin eso, solo si tiene forma de alias. */
const ALIAS_STATED = new RegExp(`((?<![${L}])alias(?![${L}])(?:\\s+(?:bancario|de\\s+mp|de\\s+mercado\\s*pago|del\\s+banco|cbu|cvu)(?![${L}]))*(\\s+es(?![${L}])(?:\\s+(?:el|este)(?![${L}]))?(?:\\s+siguiente(?![${L}]))?\\s*:?\\s*|\\s*:\\s*|\\s+)${QUOTE}*)([${LN}](?:[${LN}.-]*[${LN}])?)`, "giu");
const ALIAS_SHAPE = /[.\-\p{Nd}]/u;
/** Tres palabras o más unidas por puntos: la forma más común de un alias ("nombre.apellido.mp"). */
const DOTTED_ALIAS = new RegExp(`(?<![${LN}.@-])[${LN}]{2,}(?:\\.[${LN}]{2,}){2,}(?![${LN}]|\\.[${LN}])`, "gu");

function replaceLabeledAndAlias(text: string, w: Work): string {
  let out = text.replace(LABELED_RUN, (_, lead: string, word: string) => lead + w.mark(labelKind(word)));
  out = out.replace(ALIAS_STATED, (all: string, lead: string, link: string, alias: string) =>
    (link.trim() !== "" ? alias.length >= 2 : alias.length >= 6 && ALIAS_SHAPE.test(alias)) ? lead + w.mark("DATO_PERSONAL") : all);
  return out.replace(DOTTED_ALIAS, () => w.mark("DATO_PERSONAL"));
}

// ── 6. Direcciones ───────────────────────────────────────────────────────────────────

const ADDRESS_STATED = new RegExp(
  `(?<![${L}])(?:mi\\s+(?:direcci[oó]n|domicilio)(?:\\s+es)?|(?:direcci[oó]n|domicilio)\\s*(?:es(?![${L}])|:)|vivo\\s+en|estoy\\s+en\\s+la\\s+calle)\\s*:?\\s*[^\\n;?${MARK_RANGE}]{1,80}`, "giu");
/** Lo que va después de "entre" y no es una calle: un día, una hora, una cantidad. */
const NOT_A_STREET = `(?!(?:el\\s+|la\\s+|las\\s+|los\\s+)?(?:\\p{Nd}+(?!\\p{Nd}|\\s+de\\s)|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bados?|domingos?|hoy|ma[nñ]ana|semana|feriados?|mediod[ií]a|tarde|noche|madrugada)(?![${L}]))`;
const ADDRESS_PATTERNS: RegExp[] = [
  // Calle y altura. El nombre puede llevar un punto ("Av. Dra. Inventada 742").
  new RegExp(`(?<![${L}])(?:calle|avenida|avda?\\.?|av\\.?|pasaje|pje\\.?|bv\\.?|boulevard|bulevar|diagonal|diag\\.?)\\s+(?:[^\\n;${MARK_RANGE}]{1,40}?[\\s,]+)?(?:n[°º]\\s*)?\\p{Nd}{1,5}[${L}]?${NOT_BEFORE_WORD}`, "giu"),
  new RegExp(`(?<![${L}])(?:n[°º]|nro\\.?|altura)\\s*\\p{Nd}{1,5}${NOT_BEFORE_WORD}`, "giu"),
  // Piso, departamento, casa, lote.
  new RegExp(`(?<![${L}])(?:piso\\s*\\p{Nd}{1,2}|\\p{Nd}{1,2}\\s*[°º]?\\s*piso|(?:depto|dpto|dto|departamento)\\.?\\s*(?:\\p{Nd}{1,3}\\s?[${L}]?|[${L}])|(?:casa|lote|torre|manzana|mz\\.?|timbre|uf)\\s*\\p{Nd}{1,4})${NOT_BEFORE_WORD}`, "giu"),
  // Entre calles y esquina.
  new RegExp(`(?<![${L}])entre\\s+${NOT_A_STREET}[^\\n,;.${MARK_RANGE}]{1,40}?\\s+y\\s+${NOT_A_STREET}[${LN}]+(?:\\s+[${L}][${LN}]*){0,2}`, "giu"),
  new RegExp(`(?<![${L}])esq(?:uina)?\\.?\\s+(?:de\\s+)?[${L}][${LN}]*(?:\\s+[${L}][${LN}]*)?`, "giu"),
];

/**
 * Una dirección sin palabra de calle ("cerca de Los Inventados 742", "¿hacen envíos a Los Inventados 742?") (18/12). Solo en
 * los mensajes del cliente, y solo cuando el mensaje dice dónde: sin eso no se distingue de "ibuprofeno 600".
 */
const LOOSE_STOP = "las|los|unas|unos|hasta|desde|horas?|casa|domicilio|siempre|ahora|hoy|ma[nñ]ana|partir|solo|casi|m[aá]s|menos|total|eso|esa|ese|esto|esta|este|todo|toda|cada|para|por|con|sin|que|mis?|tus?|sus?|stock|tratamiento|falta|existencia";
const LOOSE_WORD = `(?!(?:${LOOSE_STOP})(?![${L}]))[${L}]{3,}`;
const LOOSE_NAME = `(?:\\p{Nd}{1,2}\\s+de\\s+)?(?:(?:los|las|el|la|del|de|san|santa|dr|dra|doctor|doctora|general|gral|pte|presidente|ing|ingeniero)\\.?\\s+)*${LOOSE_WORD}(?:\\s+(?:de\\s+la\\s+|de\\s+los\\s+|del\\s+|de\\s+)?${LOOSE_WORD}){0,2}`;
/** El número es una altura: no una concentración, una cantidad, una hora ni un importe. */
const LOOSE_NUMBER = `\\p{Nd}{1,5}(?![${LN}])(?![.,:]\\p{Nd})(?!\\s*(?:mg|mcg|ml|cc|g|gr|grs|kg|ui|u|%|cm|mm|comp|comprimidos?|c[aá]psulas?|caps|tabletas?|unidades|cajas?|hs|h|horas?|min|minutos?|d[ií]as?|semanas?|mes(?:es)?|a[nñ]os?|pesos|cuotas?|veces|x)(?![${L}]))(?!\\s*[x×]\\s*\\p{Nd})`;
const LOOSE_ALWAYS = new RegExp(`((?<![${L}])(?:cerca\\s+de|a\\s+la\\s+altura\\s+de|altura\\s+de|vivo\\s+(?:en|por)|estoy\\s+(?:en|por)|mi\\s+(?:casa|depto|departamento|domicilio)\\s+queda\\s+(?:en|por)|esquina\\s+de)\\s+(?:la\\s+)?)${LOOSE_NAME}\\s+${LOOSE_NUMBER}`, "giu");
/** Una esquina sin altura ("estoy en Inventados y Supuestas"): solo si dice dónde está y la oración termina ahí. */
const LOOSE_CORNER = new RegExp(`((?<![${L}])(?:vivo\\s+(?:en|por)|estoy\\s+(?:en|por)|mi\\s+(?:casa|depto|departamento|domicilio)\\s+queda\\s+(?:en|por))\\s+(?:la\\s+)?)${LOOSE_NAME}\\s+(?:y|e|esquina|esq\\.?)\\s+${LOOSE_NAME}(?=\\s*(?:[.,;?!\\n]|$))`, "giu");
/** "¿Hacen envíos a Inventados esquina Supuestas?": lo que sigue a "esquina" ya se tapó; acá se va la primera calle, que quedó pegada a la marca. */
const LOOSE_CORNER_AFTER_PREPOSITION = new RegExp(`((?<![${L}])(?:a|en|hasta|por)\\s+)${LOOSE_NAME}\\s+(?=[${MARK_RANGE}])`, "giu");
const LOOSE_AFTER_PREPOSITION = new RegExp(`((?<![${L}])(?:a|en|hasta|por)\\s+)${LOOSE_NAME}\\s+${LOOSE_NUMBER}`, "giu");
/** El mensaje habla de un envío o de dónde está: ahí "a Los Inventados 742" es una dirección. */
const LOOSE_CUE = new RegExp(`(?<![${L}])(?:env[ií][oa]s?|env[ií]an?|enviar|mandan?|mandar|mand[aá]s|llevan?|llevar|llegan?|llegar|entregan?|entrega|delivery|cadete|reparto|zona|direcci[oó]n|vivo|estoy|cerca|altura|ubicad[oa])(?![${L}])`, "iu");

function replaceLooseAddresses(text: string, w: Work): string {
  const out = text.replace(LOOSE_ALWAYS, (_, lead: string) => lead + w.mark("DIRECCION")).replace(LOOSE_CORNER, (_, lead: string) => lead + w.mark("DIRECCION"));
  return LOOSE_CUE.test(text) ? out.replace(LOOSE_CORNER_AFTER_PREPOSITION, (_, lead: string) => lead + w.mark("DIRECCION")).replace(LOOSE_AFTER_PREPOSITION, (_, lead: string) => lead + w.mark("DIRECCION")) : out;
}

function replaceAddresses(text: string, w: Work, loose = false): string {
  let out = text.replace(ADDRESS_STATED, () => w.mark("DIRECCION"));
  for (const rx of ADDRESS_PATTERNS) out = out.replace(rx, () => w.mark("DIRECCION"));
  return loose ? replaceLooseAddresses(out, w) : out;
}

// ── 7 y 9. Lo que sigue a una fórmula ────────────────────────────────────────────────

const WORD_TOKEN = /[\p{L}\p{Nd}'’-]+/gu;
const FOLLOWING = `((?:[${LN}'’-]+[^\\S\\n]*){1,8})`;

const NAME_FORMULA = new RegExp(
  `(?<![${L}])((?:me\\s+llamo(?![${L}])\\s*:?|mi\\s+nombre(?:\\s+y\\s+apellido)?\\s+es(?![${L}])\\s*:?|nombre(?:\\s+y\\s+apellido)?\\s*:|titular\\s*:|titular\\s+es(?![${L}])\\s*:?|a\\s+nombre\\s+de(?![${L}])\\s*:?)\\s*${QUOTE}*)${FOLLOWING}`, "giu");
const INSURER_FORMULA = new RegExp(
  `(?<![${L}])((?:obra\\s+social|prepaga|afiliad[oa]\\s+(?:a|de|en)|cobertura\\s+de)(?:\\s+(?:es|la|el|de|se\\s+llama)(?![${L}]))*(?:\\s*:\\s*|\\s+)${QUOTE}*)${FOLLOWING}`, "giu");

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

// ── Un bono o programa de laboratorio que no está en la lista ───────────────────────────

/**
 * Cómo se reconoce que el cliente nombró un bono o programa de descuento (12/12): "bono",
 * "programa", "cupón" o "voucher" y, después, un nombre. "Beneficio" no cuenta: es una palabra
 * de todos los días ("¿qué beneficios tiene la crema?"). "De", "del", "de descuento", "del laboratorio" pueden ir en el
 * medio y no son el nombre. Sin un nombre no hay programa: "programa de puntos", "bono de
 * regalo" o "¿tienen algún programa de descuentos?" siguen su camino normal.
 *
 * Los que están en la lista se reconocen antes, por su nombre: acá llega solo lo que no lo está.
 * Es una regla gruesa: ante la duda marca de más, y lo que marca lo ve una persona.
 *
 * LO QUE NO PUEDE HACER: esconder un dato. El control final (final-check.ts) frena un mensaje
 * por una palabra de dato seguida de un número ("piso 4B") o por cinco dígitos seguidos. Si el
 * nombre del bono se llevara esa palabra o ese número, el mensaje pasaría. Por eso el nombre se
 * corta ante una palabra de dato, ante cualquier palabra con un dígito y ante una letra suelta
 * ("d.n.i"). Si justo después de "bono" viene una marca del filtro (el nombre del contacto), lo
 * que sigue se tapa igual: puede ser el apellido.
 */
const PROGRAM_WORD = new RegExp(`(?<![${L}])(?:bonos?|programas?|cup[oó]n|cupones|vouchers?)(?![${L}])`, "giu");
/** La palabra siguiente, con o sin comillas. */
const PROGRAM_TOKEN = new RegExp(`[^\\S\\n]+${QUOTE}*(\\uE000[\\uE100-\\uF8FF]\\uE001|[${LN}'’-]+)`, "yu");
/** "Tengo el bono: Tal". Solo pegado a la palabra "bono". */
const PROGRAM_COLON = /[^\S\n]*:/y;
/** Las palabras que anuncian un dato. Incluye todas las que mira el control final. */
const PROGRAM_DATA_LABEL = new Set([
  "dni", "afiliado", "afiliada", "credencial", "calle", "piso", "depto", "dpto", "departamento", "titular", "nombre", "apellido", "doc", "documento",
  "tel", "telefono", "teléfono", "cel", "celular", "direccion", "dirección", "domicilio", "mail", "email", "correo", "numero", "número", "nro", "num", "núm",
]);
const HAS_DIGIT = /\p{Nd}/u;
const PROGRAM_LINK = new Set(["de", "del", "la", "el", "los", "las", "un", "una", "descuento", "descuentos", "laboratorio", "laboratorios", "lab", "ahorro"]);
const PROGRAM_STOP = new Set([
  ...INSURER_STOP, "puntos", "fidelidad", "regalo", "regalos", "tkl", "farmacia", "farmacias", "tarjeta", "tarjetas", "banco", "club", "jubilado", "jubilados",
  "es", "son", "sigue", "siguen", "esta", "está", "estan", "están", "lo", "te", "se", "a", "al", "en", "hoy", "ahora", "ese", "esa", "este", "nuevo", "nueva",
  "vigente", "vigentes", "algun", "algún", "alguno", "medico", "médico", "vacunacion", "vacunación",
  // Una pregunta sobre el bono no lo nombra: "¿el cupón vence mañana?", "¿el bono sirve para la crema?".
  "vence", "vencen", "vencio", "venció", "vencido", "vencidos", "vencimiento", "sirve", "sirven", "vale", "valen", "tiene", "funciona", "funcionan",
  "aplica", "aplican", "puede", "ya", "todavia", "todavía", "aun", "aún", "cuanto", "cuánto", "cuando", "cuándo", "como", "cómo", "mañana", "manana",
  "pasado", "pasada", "anterior", "sale", "queda", "llega", "llego", "llegó",
]);
const PROGRAM_NAME_WORDS = 5;

function replaceUnlistedPrograms(text: string, w: Work, onHit: () => void): string {
  let out = "";
  let done = 0;
  PROGRAM_WORD.lastIndex = 0;
  for (let hit = PROGRAM_WORD.exec(text); hit !== null; hit = PROGRAM_WORD.exec(text)) {
    let cursor = hit.index + hit[0].length;
    let from = -1;
    let to = -1;
    PROGRAM_COLON.lastIndex = cursor;
    if (PROGRAM_COLON.test(text)) cursor = PROGRAM_COLON.lastIndex;
    for (let taken = 0; taken < PROGRAM_NAME_WORDS;) {
      PROGRAM_TOKEN.lastIndex = cursor;
      const token = PROGRAM_TOKEN.exec(text);
      if (token === null) break;
      if (token[1].startsWith(MARK_OPEN)) {
        // Una marca del filtro justo después de "bono": se deja, y el nombre sigue detrás. En el medio del nombre lo corta.
        if (from !== -1) break;
        cursor = PROGRAM_TOKEN.lastIndex;
        continue;
      }
      const word = token[1].toLowerCase();
      if (PROGRAM_STOP.has(word) || PROGRAM_DATA_LABEL.has(word) || HAS_DIGIT.test(word) || word.length === 1) break;
      cursor = PROGRAM_TOKEN.lastIndex;
      // "De", "del laboratorio": antes del nombre no son el nombre; en el medio ("Unión de Laboratorios del Sur") van si sigue otra palabra.
      if (PROGRAM_LINK.has(word)) continue;
      if (from === -1) from = cursor - token[1].length;
      to = cursor;
      taken++;
    }
    if (from === -1) continue;
    onHit();
    out += text.slice(done, from) + w.mark("OBRA_SOCIAL");
    done = to;
    PROGRAM_WORD.lastIndex = to;
  }
  return out + text.slice(done);
}

// ── Un texto ─────────────────────────────────────────────────────────────────────────

/** Saca los caracteres reservados para las marcas. `null` si el texto es demasiado largo para filtrarlo. */
function prepare(text: string): string | null {
  if (text.length > MAX_LENGTH * 2) return null;
  const clean = text.replace(PRIVATE_USE, "").normalize("NFC");
  return clean.length > MAX_LENGTH ? null : clean;
}

/** Qué obras sociales de la lista se nombran, y el texto con ellas reemplazadas. */
function replaceInsurers(text: string, c: Compiled, w: Work, found: Set<string>): string {
  let out = text;
  for (const { id, rx } of c.insurers) out = out.replace(rx, () => { found.add(id); return w.mark("OBRA_SOCIAL"); });
  return out;
}

/** Las reglas 1 a 9, las mismas para un mensaje y para un texto del conocimiento. */
function applyRules(text: string, c: Compiled, w: Work, named: Set<string>, onUnlistedInsurer: () => void, fromCustomer = false): string {
  let out = replaceLinks(text, c, w);
  out = replaceInsurers(out, c, w, named);
  out = replaceNumbers(out, w);
  out = replaceLabeledAndAlias(out, w);
  out = out.replace(CREDENTIAL_FORMULA, (_, lead1?: string, word1?: string, lead2?: string, word2?: string) =>
    (lead1 ?? lead2 ?? "") + w.mark(/^d/i.test(word1 ?? word2 ?? "") ? "DNI" : "AFILIADO"));
  out = replaceAddresses(out, w, fromCustomer);
  // La fórmula va antes que el nombre del contacto: "me llamo Nombre Apellido" se va entero
  // aunque el canal conozca solo el nombre.
  out = replaceFollowing(out, NAME_FORMULA, NAME_STOP, "NOMBRE", w);
  // Y la de obra social, también: un nombre de contacto corto no la parte al medio.
  out = replaceFollowing(out, INSURER_FORMULA, INSURER_STOP, "OBRA_SOCIAL", w, onUnlistedInsurer);
  for (const rx of c.contactNames) out = out.replace(rx, () => w.mark("NOMBRE"));
  return out;
}

/** Un mensaje sin letras y con algún dígito. */
const NUMERIC_ONLY = /^[^\p{L}]*\p{Nd}[^\p{L}]*$/u;
/** Lo mismo, con a lo sumo una cortesía atrás: "5678, gracias". */
const NUMBER_AND_COURTESY = /^[^\p{L}]*\p{Nd}[^\p{L}]*(?:(?:muchas\s+)?gracias|por\s+favor|porfa|listo|ese\s+es|eso\s+es|ah[ií]\s+(?:va|est[aá]))?[\s.!,]*$/iu;
/** "El siguiente:", "es": lo que puede abrir el mensaje antes del dato que quedó anunciado en el anterior. */
const CONNECTOR = `(?:(?:es|el|este)\\s+)?(?:siguiente\\s*)?:?\\s*`;
/** El número con el que empieza un mensaje, o una credencial con letras ("AB42"). */
const LEADING_RUN = new RegExp(`^(\\s*${CONNECTOR})(?:${NUMBER_RUN}|[${LN}/-]*\\p{Nd}[${LN}/-]*)`, "iu");
/** La primera palabra de un mensaje, para el alias que quedó anunciado en el anterior. */
const LEADING_WORD = new RegExp(`^(\\s*${CONNECTOR}${QUOTE}*)[${LN}](?:[${LN}.-]*[${LN}])?`, "iu");
/** Desde cuántos dígitos, sumados, dos o más mensajes seguidos de solo números son un dato. El mismo mínimo que en un mensaje. */
export const SPLIT_NUMBER_DIGITS = 6;

const ANNOUNCES = new RegExp(`(?<![${L}])(?:paso|pas[oó]|mando|env[ií]o|dejo|va|van|ac[aá]|ah[ií]|anot[aá]|tom[aá]|(?:este|esta|ese|esa)\\s+es)(?![${L}])`, "iu");
const ONLY_FILLER = new RegExp(`^${LABEL_FILLER}[\\s:.,;-]*$`, "iu");
const FILLER_AND_NUMBER = new RegExp(`^${LABEL_FILLER}\\s*${NUMBER_RUN}[\\s.,;!]*(?:(?:muchas\\s+)?gracias|por\\s+favor|porfa|listo|ese\\s+es|eso\\s+es|ah[ií]\\s+(?:va|est[aá]))?[\\s.,;!]*$`, "iu");
const ALIAS_WORD = new RegExp(`(?<![${L}])alias(?![${L}])`, "giu");

/**
 * El rótulo que deja abierto un mensaje del cliente, si alguno. Queda abierto si el mensaje
 * termina en el rótulo y lo anuncia ("mi dni es", "te paso el token", "DNI:"), o si termina en
 * el rótulo con su número ("dni 1234": puede seguir en el próximo mensaje). Nombrar el
 * documento en una consulta ("¿necesito el DNI para retirar?") no abre nada.
 */
function openLabelOf(text: string): { kind: PlaceholderKind; dangling: boolean } | null {
  const labels = [...text.matchAll(LABEL_WORD), ...text.matchAll(ALIAS_WORD)].sort((x, y) => x.index - y.index);
  const last = labels[labels.length - 1];
  if (!last) return null;
  const isAlias = /^alias$/i.test(last[0]);
  const tail = text.slice(last.index + last[0].length);
  const kind = isAlias ? "DATO_PERSONAL" : labelKind(last[1]);
  if (ONLY_FILLER.test(tail)) {
    const explicit = /(?:(?<![\p{L}])es(?![\p{L}])|:)/iu.test(tail);
    const fewWords = (text.match(/[\p{L}\p{Nd}]+/gu) ?? []).length <= 3;
    return explicit || fewWords || ANNOUNCES.test(text.slice(0, last.index)) ? { kind, dangling: true } : null;
  }
  return !isAlias && FILLER_AND_NUMBER.test(tail) ? { kind, dangling: false } : null;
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
  /**
   * Lo que resolvió el código en el último turno de cobertura que se pudo resolver. `null` si no
   * hubo ninguno o si el cliente no supo decir.
   */
  coverage: CoverageState | null;
  /** Obras sociales de la lista que nombró el cliente, por su identificador. */
  insurerIds: string[];
  /** El cliente nombró una obra social, o un bono o programa de laboratorio, que no está en la lista. */
  unlistedInsurer: boolean;
  /** Lo que nombró y no está en la lista es un bono o programa de laboratorio. */
  unlistedProgram: boolean;
  /** Los de la lista que nombró al contestar la pregunta de la cobertura, haya dicho que tiene o que paga particular. */
  coverageReplyIds: string[];
  /** Nombró un bono o programa que no está en la lista AL CONTESTAR la pregunta de la cobertura (no antes ni después). */
  coverageReplyUnlistedProgram: boolean;
  /** Cuántos datos se reemplazaron, por tipo. */
  counts: PiiCounts;
  omitted: { internalNotes: number; withoutText: number; unknownAuthor: number };
}

const SAYS_PRIVATE = new RegExp(`(?<![${L}])(?:particular|sin\\s+(?:obra\\s+social|cobertura|prepaga)|lo\\s+(?:abono|pago)|efectivo)(?![${L}])|^\\s*no[\\s.!,]*$`, "iu");
/** "No tengo": es particular solo si no nombra una obra social ("no tengo la credencial, tengo Tal" no lo es). */
const SAYS_HAS_NONE = new RegExp(`(?<![${L}])no\\s+tengo(?![${L}])`, "iu");
/** Un "tengo" que no viene después de un "no". */
const SAYS_HAS = new RegExp(`(?<!no\\s+)(?<![${L}])tengo(?![${L}])`, "iu");
const SAYS_UNSURE = new RegExp(`(?<![${L}])(?:no\\s+s[eé]|ni\\s+idea|no\\s+(?:me\\s+)?(?:acuerdo|recuerdo)|no\\s+estoy\\s+segur[oa])(?![${L}])`, "iu");
/** Dice que tiene cobertura sin decir cuál: el botón del menú, o un "sí". */
const SAYS_COVERED = /^\s*(?:obra\s+social|prepaga|cobertura(?:\s+m[eé]dica)?|s[ií]|tengo(?:\s+(?:obra\s+social|prepaga|cobertura))?)[\s.!]*$/iu;

/** Cuánto de la respuesta a una pregunta de cobertura se mira para resolver el estado. */
const COVERAGE_REPLY = { chars: 500, messages: 20 } as const;

export function filterConversation(messages: readonly SnapshotMessage[], config: PiiFilterConfig): FilteredConversation {
  const c = compile(config);
  const counts = emptyCounts();
  const omitted = { internalNotes: 0, withoutText: 0, unknownAuthor: 0 };
  const insurerIds = new Set<string>();
  let unlistedInsurer = false;
  let unlistedProgram = false;
  let coverageReplyUnlistedProgram = false;
  const unlistedProgramInReply = () => { unlistedInsurer = true; unlistedProgram = true; coverageReplyUnlistedProgram = true; };
  const coverageReplyIds = new Set<string>();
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
    const rest = replaceInsurers(reply, c, new Work(), named);
    for (const id of named) coverageReplyIds.add(id);
    // Un bono que no está en la lista se ve diga lo que diga de la cobertura ("particular, pero tengo el bono Tal").
    replaceUnlistedPrograms(rest, new Work(), unlistedProgramInReply);
    // Una negación manda sobre un nombre: "no tengo Tal, pago particular" es particular.
    if (SAYS_PRIVATE.test(reply)) { coverage = "particular"; return; }
    if (SAYS_UNSURE.test(reply)) return;
    // "No tengo Tal ni otra" es particular; "no tengo la credencial, tengo Tal" no lo es.
    if (SAYS_HAS_NONE.test(reply) && (named.size === 0 || !SAYS_HAS.test(reply))) { coverage = "particular"; return; }
    coverage = "obra_social";
    for (const id of named) insurerIds.add(id);
    if (named.size === 0 && !SAYS_COVERED.test(reply)) unlistedInsurer = true;
  };

  // Un dato partido en mensajes seguidos del cliente (revisión del 13/12, A1): el rótulo que
  // dijo en esta seguidilla, y los mensajes de solo números que todavía no hacen un dato.
  let openLabel: { kind: PlaceholderKind; dangling: boolean } | null = null;
  let loose: { index: number; digits: number }[] = [];
  const closeRun = () => { openLabel = null; loose = []; };

  for (const m of messages) {
    if (m.isInternalNote) { omitted.internalNotes++; continue; }
    if (m.author === "unknown") { omitted.unknownAuthor++; continue; }
    if (m.text === null || m.text.trim() === "") { omitted.withoutText++; continue; }
    const text = prepare(m.text);
    const w = new Work();
    let filtered: string;

    if (m.author !== "customer") {
      // Un mensaje demasiado largo para leerlo abre un turno de identificación: no se sabe qué pidió.
      const asking = m.author === "agent" && text !== null ? text.replace(TOKEN_REMINDER_TEXT, "") : text;
      const asksIdentity = asking === null || c.identity.some((rx) => rx.test(asking));
      const asksCoverage = !asksIdentity && text !== null && c.coverage.some((rx) => rx.test(text));
      // Una aclaración del menú antes de la respuesta deja el turno abierto.
      if (asksIdentity || asksCoverage || answered) {
        closeCoverageTurn();
        turn = asksIdentity ? "identity" : asksCoverage ? "coverage" : null;
        answered = false;
      }
    }

    if (m.author === "customer" && turn !== null) {
      answered = true;
      // La respuesta de un turno se resuelve junta, hasta el mismo tope que un mensaje.
      // Y con tope: el principio de cada respuesta y las últimas del turno. Una corrección
      // ("me corrijo, pago particular") llega al final y tiene que contar.
      if (turn === "coverage" && text !== null && text.trim() !== "") {
        coverageReply.push(text.slice(0, COVERAGE_REPLY.chars));
        // El bono se busca en la respuesta entera: puede venir al final de una respuesta larga, pasado ese tope.
        if (text.length > COVERAGE_REPLY.chars) replaceUnlistedPrograms(replaceInsurers(text, c, new Work(), new Set()), new Work(), unlistedProgramInReply);
        if (coverageReply.length > COVERAGE_REPLY.messages) coverageReply.shift();
      }
      filtered = w.mark(turn === "identity" ? "DATO_PERSONAL" : "COBERTURA");
      closeRun();
    } else if (text === null) {
      filtered = w.mark("TEXTO_LARGO");
      closeRun();
    } else if (m.author === "customer" && openLabel !== null && openLabel.kind !== "DATO_PERSONAL" && NUMBER_AND_COURTESY.test(text)) {
      // Solo números (y a lo sumo un "gracias") después de un rótulo o de un número ya tapado: es el dato, o lo que le faltaba.
      filtered = w.mark(openLabel.kind) + text.replace(/^[^\p{L}]*/u, "").replace(/^(?=\p{L})/u, ", ");
      openLabel = { kind: openLabel.kind, dangling: false };
    } else {
      const named = new Set<string>();
      let lead = "";
      let body = text;
      if (m.author === "customer" && openLabel?.dangling) {
        // El rótulo quedó sin su dato ("mi dni es", "mi alias es"): lo primero de este mensaje es ese dato.
        const start = (openLabel.kind === "DATO_PERSONAL" ? LEADING_WORD : LEADING_RUN).exec(text);
        if (start) { lead = start[1] + w.mark(openLabel.kind); body = text.slice(start[0].length); }
      }
      filtered = lead + applyRules(body, c, w, named, () => { if (m.author === "customer") unlistedInsurer = true; }, m.author === "customer");
      if (m.author === "customer") {
        for (const id of named) insurerIds.add(id);
        // Solo en lo que escribe el cliente: un texto de la farmacia puede nombrar un programa propio.
        filtered = replaceUnlistedPrograms(filtered, w, () => { unlistedInsurer = true; unlistedProgram = true; });
      }
      if (m.author !== "customer") closeRun();
      else if (NUMERIC_ONLY.test(text)) {
        // Solo números, sin rótulo. Si el filtro lo tapó solo, lo que siga de solo números es su continuación.
        if (!HAS_DIGIT.test(w.render(filtered))) { loose = []; openLabel = { kind: "NUMERO", dangling: false }; }
        else {
          loose.push({ index: out.length, digits: countDigits(text) });
          if (loose.length >= 2 && loose.reduce((n, l) => n + l.digits, 0) >= SPLIT_NUMBER_DIGITS) {
            for (const l of loose.slice(0, -1)) { out[l.index] = { ...out[l.index], text: issue(`[${PLACEHOLDER_LABELS.NUMERO}]`) }; counts.NUMERO++; }
            filtered = w.mark("NUMERO");
            loose = [];
            openLabel = { kind: "NUMERO", dangling: false };
          }
        }
      } else {
        loose = [];
        openLabel = lead !== "" && body.trim() === "" ? openLabel : openLabelOf(body);
      }
    }

    for (const kind of PLACEHOLDER_KINDS) counts[kind] += w.counts[kind];
    out.push({ id: m.id, author: m.author, at: m.at, text: issue(w.render(filtered)) });
  }
  closeCoverageTurn();

  return { messages: out, coverage, insurerIds: [...insurerIds], unlistedInsurer, unlistedProgram, coverageReplyIds: [...coverageReplyIds], coverageReplyUnlistedProgram, counts, omitted };
}

// ── Los textos del conocimiento ──────────────────────────────────────────────────────

export type KnowledgeTextResult =
  | { ok: true; text: SafeText }
  /** El texto tiene algo con forma de dato personal, o es demasiado largo: no se manda. Lleva el tipo, nunca el dato. */
  | { ok: false; kinds: PlaceholderKind[] };

/**
 * Un texto libre del conocimiento, justo antes de mandarlo al modelo. Pasa por las mismas
 * reglas que un mensaje, pero no se le reemplaza nada: si una sola coincide, la entrada entera
 * no se manda y el agente deriva. Eso incluye el nombre de una obra social: lo que se dice
 * sobre una obra social lo arma el código, no el modelo. La dirección de un local es un campo
 * estructurado que inserta el código; no pasa por acá.
 */
export function filterKnowledgeText(text: string, config: PiiFilterConfig): KnowledgeTextResult {
  // El conocimiento es de todos: el nombre del contacto de una conversación no entra acá.
  const c = compile({ ...config, contactNames: [] });
  const prepared = prepare(text);
  if (prepared === null) return { ok: false, kinds: ["TEXTO_LARGO"] };
  const w = new Work();
  applyRules(prepared, c, w, new Set(), () => {});
  const kinds = PLACEHOLDER_KINDS.filter((kind) => w.counts[kind] > 0);
  return kinds.length > 0 ? { ok: false, kinds } : { ok: true, text: issue(prepared) };
}

export type KnowledgeEntryResult<K extends string> =
  /** `hidden`: campos opcionales que no se mandan. La entrada sigue valiendo. */
  | { ok: true; fields: Record<K, SafeText | null>; hidden: K[] }
  /** Un campo necesario no se puede mandar: la entrada entera no llega al modelo. */
  | { ok: false; field: K; kinds: PlaceholderKind[] };

/**
 * Una entrada del conocimiento con varios textos (una promoción: producto, oferta, condiciones).
 *
 * Un campo `optional` que no pasa el filtro se oculta y la entrada sigue: el modelo puede elegir
 * la promoción por su identificador sin ver las condiciones, y el texto que lee el cliente lo
 * arma el código con la fila completa. Un campo necesario que no pasa descarta la entrada.
 */
export function filterKnowledgeEntry<K extends string>(
  fields: Readonly<Record<K, string | null>>, optional: readonly NoInfer<K>[], config: PiiFilterConfig,
): KnowledgeEntryResult<K> {
  const out = {} as Record<K, SafeText | null>;
  const hidden: K[] = [];
  for (const key of Object.keys(fields) as K[]) {
    const value = fields[key];
    if (value === null) { out[key] = null; continue; }
    const r = filterKnowledgeText(value, config);
    if (r.ok) out[key] = r.text;
    else if (optional.includes(key)) { out[key] = null; hidden.push(key); }
    else return { ok: false, field: key, kinds: r.kinds };
  }
  return { ok: true, fields: out, hidden };
}
