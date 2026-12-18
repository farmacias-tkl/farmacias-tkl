/**
 * Modo redactado (Dirección, 17/12): el modelo escribe la respuesta con los datos que le pasa el
 * código, y el código comprueba cada oración antes de mandarla.
 *
 * Cada dato es un `Fact`, con su identificador. Lo exacto (un horario, una dirección, una obra social,
 * las zonas de envío) va como una MARCA, `{h1}`: el modelo la pone en la oración y el valor lo escribe
 * el código, así que no lo puede cambiar. Lo que escribe alrededor se mira palabra por palabra: una
 * sucursal, un barrio, un día, un servicio, un medio de pago, un número o un nombre propio que no está
 * en los datos que cita esa oración no sale. Un "sí" o un "no" tiene que ser el del dato.
 *
 * Es un control grueso: rechaza de más. Un rechazo pasa a una persona; no se reintenta.
 * Devuelve el código de la regla, nunca el texto.
 *
 * PURO.
 */
import { leakCodes } from "./final-check";
import { withoutStreetWord } from "./branch-address";
import { INSURER_DENIAL, MAX_DRAFT_CHARS, textRule, type PostRule } from "./post-rules";
import { toneViolation } from "./tone-rules";

export type FactKind = "horario" | "direccion" | "obra_social" | "servicio" | "envio" | "texto" | "frase";

export interface Fact {
  /** Con esto la cita el modelo, y con esto empiezan sus marcas. */
  id: string;
  /** De qué consulta es, desde 1. */
  query: number;
  kind: FactKind;
  /** Lo que afirma: sí, no, o un texto que no es ni una cosa ni la otra. */
  status: boolean | null;
  /** Si la consulta no está contestada sin este dato. */
  required: boolean;
  /** Lo que ve el modelo. Un dato exacto va como su marca. */
  data: Readonly<Record<string, string>>;
  /** El valor de cada marca. `review`: con qué se la reemplaza para la segunda lectura, si el valor no puede ir al modelo. */
  marks: Readonly<Record<string, { text: string; review?: string }>>;
  /** Otras palabras que este dato respalda. */
  words?: readonly string[];
  /** La sucursal de la que habla, y cómo se la nombra. */
  branchId?: string;
  label?: string;
  /** El día de un horario: cómo lo escribe el código si la oración no lo dice, y con qué palabras puede estar dicho. */
  day?: { said: string; words: readonly string[] };
  /** Si a esta hora está abierta. `null`: el dato no es de hoy. */
  openNow?: boolean | null;
  /** Un texto que escribe el código entero: en su oración no va nada más. */
  whole?: boolean;
  /** Lo que el código agrega detrás de la oración que lo cita. */
  tail?: string;
  /** Lo que el código agrega al final de la respuesta (las condiciones de un servicio). */
  conditions?: string;
  usedKeys: readonly string[];
  usedBranchIds: readonly string[];
  /** Dice "todas nuestras sucursales": deja de valer si aparece una nueva. */
  all?: boolean;
}

export const REDACTED_RULES = ["MARK_UNKNOWN", "NO_BACKING", "DIGITS", "POLARITY", "OPEN_NOW", "FACTS_MIXED", "BRANCH_NOT_NAMED", "DAY_NOT_NAMED", "QUESTION", "INCOMPLETE",
  // Antes de redactar: el cliente escribió un día o un lugar, y el modelo entendió otro.
  "DAY_CONFLICT", "PLACE_CONFLICT"] as const;
export type RedactedRule = (typeof REDACTED_RULES)[number] | PostRule;

/** Largo máximo de lo que redacta el modelo con más de una consulta. Con una, `MAX_DRAFT_CHARS`. */
export const MAX_REDACTED_CHARS = 450;

export type ComposedCheck =
  | {
    ok: true;
    /** La respuesta, con los valores puestos. Vacía si no se contestó nada. */
    text: string;
    /** Lo que escribió el modelo, para la segunda lectura. Vacío: solo hay textos del código. */
    review: string;
    /** Los datos citados. */
    used: Fact[];
    /** Las consultas que quedan para una persona. */
    pending: number[];
  }
  | { ok: false; rule: RedactedRule; /** La oración que no pasó, como la escribió el modelo. `null`: la regla es del mensaje entero. */ sentence: string | null };

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const wordsOf = (text: string): string[] => fold(text).match(/[a-z0-9]+/g) ?? [];
/** "envío" y "envíos", "retiro" y "retirar": alcanza con que empiecen igual. */
const stem = (word: string) => (/^\d+$/.test(word) ? word : word.slice(0, 5));

const NUMBER_WORD = /^(?:dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieci[a-z]+|veint[a-z]+|treinta|cuarenta|cincuenta|media|medianoche|mediodia)$/;
/** Las palabras que afirman algo que tiene que estar en los datos. */
const CONTROLLED = new RegExp("^(?:"
  + "hoy|manana|pasado|lunes|martes|miercoles|jueves|viernes|sabados?|domingos?|feriados?|finde|semana|semanal[a-z]*|diari[a-z]*|noche|noches|tarde|tardes|madrugada"
  + "|vacun[a-z]*|inyec[a-z]*|inyect[a-z]*|aplic[a-z]*|coloc[a-z]*|presion|tension|certificad[a-z]*|carnets?|turnos?|anali[a-z]*|nebuliz[a-z]*|curacion[a-z]*|glucemia|test[a-z]*"
  + "|tarjetas?|debito|credito|efectivo|transfer[a-z]*|cuotas?|mercado|pago|modo|qr|cheques?|billetera[a-z]*"
  + "|promo[a-z]*|ofertas?|descuent[a-z]*|gratis|gratuit[a-z]*|bonific[a-z]*|precios?|costos?|cuesta[a-z]*|valor|importe|minimo|monto|recargo"
  + "|envi[a-z]*|domicilio|delivery|reparto|llevamos|retir[a-z]*|mostrador|stock|disponib[a-z]*|recetas?|obra|obras|social|sociales|prepaga[a-z]*|cobertura|cubr[a-z]*|programa[a-z]*|bonos?|credencial"
  + "|direccion|calle|avenida|esquina|barrio|localidad|zona|web|pagina|sitio|online|tienda|app|whatsapp|telefono|correo|mail"
  + "|tod[oa]s|cualquier[a]?|unic[oa][a-z]*|solo|solamente|laboratorio|magistral[a-z]*|medicament[a-z]*|remedios?|minutos?|horas?|dias?"
  + ")$");
/** Palabras de esa lista que un dato de esa clase respalda siempre. */
const OWN_WORDS: Readonly<Record<FactKind, string>> = {
  horario: "dia dias hora horas", direccion: "direccion", obra_social: "obra social", servicio: "aplicamos aplicar colocamos",
  envio: "envio enviamos domicilio zona delivery dias todos", texto: "dias", frase: "",
};
const NEGATIVE = /(?<![a-z])(?:no|ni|nunca|tampoco|ningun[a-z]*|sin|cerrad[a-z]*)(?![a-z])/;
/** Habla de si está abierto en este momento. */
const NOW = /(?<![a-z])(?:ahora|en este momento|todavia|aun|sigue[n]?|seguimos|ya (?:abri|cerr)[a-z]*|esta[ns]? (?:abiert|cerrad)[a-z]*|estamos (?:abiert|cerrad)[a-z]*)(?![a-z])/;
const CLOSED = /(?<![a-z])(?:cerrad[a-z]*|ya cerr[a-z]*|no (?:esta|estan|estamos|sigue) )/;
/** Una oración sin datos: solo un saludo o un agradecimiento. */
const GREETS = "hola|buenas(?: tardes| noches)?|buen dia|buenos dias|gracias por (?:tu consulta|escribirnos|consultarnos?)|dale|claro|por supuesto";
const COURTESY = new RegExp(`^(?:${GREETS})(?:,? (?:${GREETS}))?$`);
const MARK = /\{([a-z0-9_]+)\}/g;

const short = (label: string) => label.trim().replace(/^tkl\s+/i, "");
/** ¿El texto trae ese nombre, entero? */
const hasName = (text: string, name: string) => {
  const wanted = fold(name).replace(/[^a-z0-9]+/g, " ").trim();
  return wanted !== "" && ` ${fold(text).replace(/[^a-z0-9]+/g, " ")} `.includes(` ${wanted} `);
};

/** Las palabras con mayúscula que no empiezan una oración: un nombre propio. */
function properNouns(text: string): string[] {
  return [...text.matchAll(/\p{Lu}[\p{L}\p{Nd}]*/gu)].filter((m) => {
    const before = text.slice(0, m.index).trimEnd();
    return before !== "" && !/[.!?…:¡¿]$/u.test(before) && !/[\p{L}\p{Nd}]$/u.test(text.slice(0, m.index));
  }).map((m) => fold(m[0])).filter((w) => w !== "tkl");
}

/** La regla que no cumple una oración que cita datos, o `null`. `template`: la oración con las marcas sin reemplazar. */
function sentenceRule(template: string, cited: readonly Fact[], names: readonly string[]): RedactedRule | null {
  const marks = Object.assign({}, ...cited.map((f) => f.marks)) as Fact["marks"];
  for (const m of template.matchAll(MARK)) if (!Object.hasOwn(marks, m[1])) return "MARK_UNKNOWN";
  const outside = template.replace(MARK, " , ");
  if (/[{}]/.test(outside)) return "MARK_UNKNOWN";
  if (cited.some((f) => f.whole)) return cited.every((f) => f.whole) && !/[\p{L}\p{Nd}]/u.test(outside) ? null : "FACTS_MIXED";
  if (/[?¿]/.test(outside.normalize("NFKC"))) return "QUESTION";
  // Un horario, una dirección o una obra social por oración, y todo de la misma sucursal: con dos no se sabe cuál es de cuál.
  for (const kind of ["horario", "direccion", "obra_social"] as const) if (cited.filter((f) => f.kind === kind).length > 1) return "FACTS_MIXED";
  if (new Set(cited.flatMap((f) => (f.branchId === undefined ? [] : [f.branchId]))).size > 1) return "FACTS_MIXED";
  if (cited.some((f) => f.status === true) && cited.some((f) => f.status === false)) return "FACTS_MIXED";

  const backing = cited.flatMap((f) => [
    ...Object.entries(f.data).flatMap(([key, value]) => [key.replace(/_/g, " "), value.replace(MARK, (_, id: string) => f.marks[id]?.text ?? "")]),
    ...(f.words ?? []), ...(f.day?.words ?? []), ...(f.label === undefined ? [] : [f.label]), OWN_WORDS[f.kind],
  ]);
  const known = new Set(backing.flatMap(wordsOf));
  const stems = new Set([...known].map(stem));
  for (const word of wordsOf(outside)) {
    if (/\d/.test(word) ? !known.has(word) : NUMBER_WORD.test(word) && !known.has(word)) return "DIGITS";
    if (CONTROLLED.test(word) && !stems.has(stem(word))) return "NO_BACKING";
  }
  if (names.some((name) => hasName(outside, name) && !backing.some((b) => hasName(b, name)))) return "NO_BACKING";
  if (properNouns(outside).some((word) => !known.has(word))) return "NO_BACKING";

  const said = fold(outside);
  const hours = cited.find((f) => f.kind === "horario");
  const aboutNow = NOW.test(said);
  if (aboutNow && !(hours?.status === false && CLOSED.test(said))) {
    if (hours === undefined || hours.openNow === null || hours.openNow === undefined || CLOSED.test(said) === hours.openNow) return "OPEN_NOW";
  } else if (cited.some((f) => f.status !== null)) {
    if (NEGATIVE.test(said) !== cited.some((f) => f.status === false)) return "POLARITY";
  } else if (NEGATIVE.test(said) && !cited.some((f) => Object.values(f.data).some((value) => NEGATIVE.test(fold(value))))) return "POLARITY";
  if (hours !== undefined && !hours.day?.words.some((w) => wordsOf(outside).includes(fold(w))) && !template.includes(`{${hours.id}}`)) return "DAY_NOT_NAMED";
  // Un servicio se contesta nombrándolo, y que los domingos no haya envíos, diciendo cuándo.
  const stemsSaid = new Set(wordsOf(outside).map(stem));
  for (const f of cited) {
    const own = f.kind === "servicio" ? wordsOf(f.data.servicio ?? "").filter((w) => w.length > 4 && !/^(?:aplic|servi|tomar?$)/.test(w)) : f.kind === "envio" && f.status === false ? ["domingo", "feriado", ...(f.words ?? [])] : [];
    if (own.length > 0 && !own.some((w) => stemsSaid.has(stem(fold(w))))) return "INCOMPLETE";
  }
  // Un dato citado se dice: si tiene una marca, tiene que estar. La del horario sobra si solo se dice que está abierto.
  if (cited.some((f) => Object.keys(f.marks).some((id) => !template.includes(`{${id}}`)) && !(f === hours && aboutNow))) return "INCOMPLETE";
  return null;
}

/** La oración con los valores puestos. El horario lleva el día adelante si la oración no lo dice. */
function fill(template: string, cited: readonly Fact[], review: boolean): string {
  const outside = wordsOf(template.replace(MARK, " "));
  return template.replace(MARK, (_, id: string) => {
    const fact = cited.find((f) => Object.hasOwn(f.marks, id)) as Fact;
    const value = review ? fact.marks[id].review ?? fact.marks[id].text : fact.marks[id].text;
    return fact.day !== undefined && id === fact.id && !fact.day.words.some((w) => outside.includes(fold(w))) ? `${fact.day.said} ${value}` : value;
  });
}

/**
 * Lo que redactó el modelo, contra los datos que se le pasaron. `queries`: cuántas consultas hay.
 * `names`: las sucursales, las localidades y los barrios de la planilla, para reconocerlos en el texto.
 */
export function checkComposed(
  output: unknown, facts: readonly Fact[], queries: number,
  context: { names: readonly string[]; joinWhole?: (cited: readonly Fact[], text: string) => string },
): ComposedCheck {
  const fail = (rule: RedactedRule, sentence: string | null = null): ComposedCheck => ({ ok: false, rule, sentence });
  const value = output as { sentences?: unknown; unanswered?: unknown } | null;
  if (value === null || typeof value !== "object" || !Array.isArray(value.sentences) || !Array.isArray(value.unanswered)) return fail("EMPTY");
  const sentences: Array<{ text: string; facts: string[] }> = [];
  for (const s of value.sentences as unknown[]) {
    const one = s as { text?: unknown; facts?: unknown } | null;
    if (one === null || typeof one !== "object" || typeof one.text !== "string" || !Array.isArray(one.facts) || one.facts.some((f) => typeof f !== "string")) return fail("EMPTY");
    if (one.text.trim() !== "") sentences.push({ text: one.text.trim(), facts: [...new Set(one.facts as string[])] });
  }
  const unanswered = (value.unanswered as unknown[]).filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= queries);
  if (sentences.length === 0 && unanswered.length === 0) return fail("EMPTY");

  const used: Fact[] = [], said: string[] = [], review: string[] = [], written: string[] = [], templates: string[] = [];
  const citedBranches = new Set(sentences.flatMap((s) => s.facts).flatMap((id): string[] => { const at = facts.find((f) => f.id === id)?.branchId; return at === undefined ? [] : [at]; }));
  for (const { text, facts: ids } of sentences) {
    const cited = ids.map((id) => facts.find((f) => f.id === id));
    if (cited.some((f) => f === undefined)) return fail("UNKNOWN_CITATION", text);
    const own = cited as Fact[];
    if (own.length === 0) {
      if (/[{}]/.test(text)) return fail("MARK_UNKNOWN", text);
      if (!COURTESY.test(fold(text).replace(/[^a-z,\s]/g, "").trim())) return fail("NO_BACKING", text);
      said.push(text); written.push(text); templates.push(text);
      continue;
    }
    const broken = sentenceRule(text, own, context.names);
    if (broken !== null) return fail(broken, text);
    const whole = own.every((f) => f.whole);
    const full = whole && context.joinWhole ? context.joinWhole(own, fill(text, own, false)) : fill(text, own, false);
    said.push(full);
    if (!whole) { written.push(full); templates.push(text); review.push(fill(text, own, true)); }
    // De qué sucursal es el dato: tiene que estar dicho, en esa oración si en la respuesta hay más de una.
    for (const f of own) if (!f.whole && f.label !== undefined && !hasName((citedBranches.size > 1 ? [full] : said).join(" "), short(f.label))) return fail("BRANCH_NOT_NAMED", text);
    for (const f of own) if (f.tail !== undefined && !used.includes(f)) said.push(f.tail);
    used.push(...own.filter((f) => !used.includes(f)));
  }
  const pending: number[] = [];
  for (let q = 1; q <= queries; q++) {
    const mine = used.filter((f) => f.query === q);
    if (mine.length === 0) { pending.push(q); continue; }
    // Si algo dijo de esa consulta, lo obligatorio va: dejarla además pendiente no lo saltea.
    if (facts.some((f) => f.query === q && f.required && !used.includes(f))) return fail("INCOMPLETE");
    if (unanswered.includes(q)) pending.push(q);
  }
  // Lo que escribió el modelo, con las reglas de siempre. Los valores los puso el código: de ellos solo se mira la forma de dato.
  const own = templates.join(" ");
  if ([...written.join(" ")].length > (queries > 1 ? MAX_REDACTED_CHARS : MAX_DRAFT_CHARS)) return fail("TOO_LONG");
  const broken = textRule(own) ?? (INSURER_DENIAL.test(own) ? "INSURER_CLAIM" : null) ?? toneViolation(own);
  if (broken !== null) return fail(broken);
  const conditions = [...new Set(used.flatMap((f) => (f.conditions === undefined || f.conditions === "" ? [] : [f.conditions])))];
  const text = [...said, ...conditions].join(" ");
  if (leakCodes(withoutStreetWord(text)).length > 0) return fail("PERSONAL_DATA_SHAPE");
  return { ok: true, text, review: review.join(" "), used, pending };
}
