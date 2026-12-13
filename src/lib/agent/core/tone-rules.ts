/**
 * Control de tono: lo que se puede comprobar en código de la guía de conversación con el cliente
 * (plan, "Tono de conversación con el cliente", 11/12). Se aplica a lo que redacta el modelo,
 * igual que el control de datos personales: si algo no cumple, no se envía y se deriva.
 *
 *  - Frases de trato formal o de trámite ("estimado cliente", "su solicitud", "asistirle",
 *    "procesando") y tecnicismos ("el sistema", "base de datos", "derivando", "te paso con un
 *    agente"). "Sistema" y "agente" sueltos no cuentan: "tenemos sistema de puntos" sale.
 *  - Decir que es una persona, o negar que es un bot. El agente nunca lo dice.
 *  - Más de una pregunta, más de un emoji o más de un signo de exclamación en el mismo mensaje.
 *
 * Lo que no se puede comprobar así (voseo, calidez, adaptarse a un cliente formal) va en las
 * instrucciones del modelo y se mira en la evaluación.
 *
 * Son reglas gruesas: rechazan de más. Devuelven el código de la regla, nunca el texto.
 *
 * PURO.
 */

export const TONE_RULES = ["IDENTITY_CLAIM", "TONE_PHRASE", "MULTIPLE_QUESTIONS", "TOO_MANY_EMOJIS", "TOO_MANY_EXCLAMATIONS"] as const;
export type ToneRule = (typeof TONE_RULES)[number];

/** Cuántas preguntas puede llevar un mensaje. */
export const MAX_QUESTIONS = 1;
/** Cuántos emojis y cuántos signos de exclamación. Definido por Dirección y Supervisión (11/12). */
export const MAX_EMOJIS = 1;
export const MAX_EXCLAMATIONS = 1;

/** Lo que responde el agente cuando le preguntan si es un bot o una persona. Texto fijo, definido por Dirección. */
export const ASSISTANT_IDENTITY_PREFIX = "Soy el asistente de TKL.";
export const ASSISTANT_IDENTITY_TEXT = `${ASSISTANT_IDENTITY_PREFIX} Si preferís, te paso con una persona del equipo.`;

/** Hasta qué largo un mensaje del cliente se toma como esa pregunta y nada más. */
export const IDENTITY_QUESTION_MAX_CHARS = 80;

/**
 * Sin acentos, en minúscula y sin caracteres invisibles (un espacio de ancho cero, un guion
 * opcional): las expresiones de este archivo se escriben así. Un espacio duro queda como espacio.
 */
const plain = (text: string, invisible = "") =>
  // Un guion opcional o un carácter de unión van dentro de una palabra: se sacan siempre. Los demás invisibles, según la lectura.
  text.normalize("NFKD").replace(/[\p{M}\u00AD\u200C\u200D\u2060\uFEFF]/gu, "").replace(/\p{Cf}/gu, invisible).toLowerCase();
const word = (source: string) => new RegExp(`(?<!\\p{L})(?:${source})(?!\\p{L})`, "u");

const HUMAN = "persona|humano|humana|ser humano|operador|operadora";
/** Quién atiende, dicho con su oficio: tampoco lo dice el agente de sí mismo. */
const STAFF = `${HUMAN}|empleado|empleada|farmaceutico|farmaceutica|vendedor|vendedora|asesor|asesora`;
const MACHINE = "bot|robot|maquina|ia|inteligencia artificial|programa|asistente virtual|contestador|respuesta automatica";
/** Con "es" a secas, "programa" no cuenta: "¿es un programa de puntos?" pregunta por un beneficio. */
const MACHINE_BARE = "bot|robot|maquina|ia|inteligencia artificial|asistente virtual|contestador|respuesta automatica";
const SAYS_ASSISTANT = "soy\\s+el\\s+asistente\\s+de\\s+tkl";

// Lo único que el agente dice de sí mismo es "Soy el asistente de TKL.", y ahí termina la frase:
// cualquier otro "soy…" (una persona, la operadora, un nombre) no sale, y tampoco un "no soy…".
const IDENTITY_CLAIM = word(
  `no\\s+soy|soy(?!\\s+el\\s+asistente\\s+de\\s+tkl\\s*(?:[.!](?![.!])|$))`
  + `|(?:hablas|estas\\s+hablando|estas\\s+chateando)\\s+con\\s+(?:un|una|el|la)\\s+(?:${STAFF})`
  + `|te\\s+esta\\s+atendiendo\\s+(?:un|una|el|la)\\s+(?:${STAFF})`);

const TONE_PHRASE = word(
  "estimad[oa]s?\\s+client[ea]s?|su\\s+solicitud|asistir(?:le|lo|la|les|los|las|te)|procesando|procesad[oa]s?"
  // "El sistema", "nuestro sistema", "en el sistema": el de la farmacia por dentro. Un sistema de puntos es un beneficio, no un tecnicismo.
  + "|(?:el|del|al|los|nuestros?)\\s+sistemas?(?!\\s+de\\s+(?:puntos|beneficios|descuentos))|base\\s+de\\s+datos"
  + "|derivando|(?:te|lo|la|los|las|le|les)\\s+deriv(?:o|amos|are|aremos)"
  // "Te paso con un agente", "te comunico con un agente". "Un agente hidratante" o "pasta con un agente" son otra cosa.
  + "|(?:pas(?:o|a|e|amos|ar|are|aremos|ando)|comunic[a-z]*|conect[a-z]*|contact[a-z]*|transf[a-z]*)\\s+(?:con|a)\\s+(?:un|una|el|la|nuestr[oa])\\s+agente");

const count = (text: string, rx: RegExp) => text.match(rx)?.length ?? 0;
/** Un signo de ancho completo cuenta como el común. */
const marks = (text: string) => text.normalize("NFKC");

/**
 * Cuántas unidades abre o cierra un signo. Sin apertura, cuenta cada cierre. Desde cada apertura
 * cuenta sus cierres, o una si no tiene ninguno: "Venís hoy? ¿Te lo guardo" son dos.
 */
function units(text: string, opening: RegExp, closing: RegExp): number {
  const [first, ...opened] = text.replace(opening, "\u0000").split("\u0000");
  return count(first, closing) + opened.reduce((n, part) => n + Math.max(1, count(part, closing)), 0);
}

/** Cuántas preguntas trae el texto: "¿…?" es una y "??" cuenta una. */
export function questionCount(text: string): number {
  return units(marks(text), /¿+/g, /[?\u061F\u2E2E]+/g);
}

/** Un emoji compuesto (con tono de piel, con unión, una bandera, una tecla) cuenta uno. Un símbolo de marca no es un emoji. */
const EMOJI = /\p{Regional_Indicator}{2}|[0-9#*]️?⃣|(?![©®™])\p{Extended_Pictographic}(?:️|[\u{1F3FB}-\u{1F3FF}]|‍\p{Extended_Pictographic})*/gu;
export function emojiCount(text: string): number {
  return count(text, EMOJI);
}

/** Cuántos signos de exclamación: "¡Hola!" es uno, "!!" son dos. */
export function exclamationCount(text: string): number {
  const t = marks(text);
  // Cada signo cuenta, el de apertura también: "¡¡Dale" son dos.
  return Math.max(units(t, /¡+/g, /!/g), count(t, /¡/g), count(t, /!/g));
}

/**
 * Una respuesta informativa no cierra con una pregunta que empuja ("¿Pasás por la farmacia?")
 * (Dirección/Supervisión, 12/12). Si lo que redactó el modelo dice algo y termina con una
 * pregunta, la pregunta se saca (y la anterior, si también es una pregunta): lo que queda es lo
 * que se revisa y se manda. Si el texto es solo una pregunta, queda como está y lo miran las demás reglas.
 */
export function dropClosingQuestion(text: string): string {
  let kept = text;
  for (let i = 0; i < 5; i++) {
    const next = dropOne(kept);
    if (next === kept) break;
    kept = next;
  }
  return kept;
}

function dropOne(text: string): string {
  // El final, sin espacios ni emojis: si no es un signo de pregunta, no hay nada que sacar.
  const body = text.replace(/(?:\s|\uFE0F|\u200D|[\u{1F3FB}-\u{1F3FF}]|\p{Extended_Pictographic})+$/u, "");
  if (!/[?\u061F\u2E2E\uFF1F]$/.test(body)) return text;
  const before = body.replace(/[?\u061F\u2E2E\uFF1F]+$/, "");
  // Dónde empieza la última oración: después del último cierre de oración seguido de un espacio.
  let start = -1;
  for (const m of before.matchAll(/[.!?…]\s+/gu)) start = (m.index as number) + m[0].length;
  // La pregunta empieza en su signo de apertura, si está dentro de esa oración ("Con crédito hay
  // recargo, ¿venís?"): lo de antes es contenido y queda.
  const cut = Math.max(start, before.lastIndexOf("¿"));
  if (cut <= 0) return text;
  const kept = body.slice(0, cut).replace(/[\s,;:–—-]+$/u, "");
  if (!/[\p{L}\p{Nd}]/u.test(kept)) return text;
  return /[\p{L}\p{Nd}]$/u.test(kept) ? `${kept}.` : kept;
}

/** La primera regla de tono que no cumple, o `null`. */
export function toneViolation(text: string): ToneRule | null {
  // Un carácter invisible puede estar partiendo una palabra o haciendo de espacio: se mira de las dos formas.
  const readings = [plain(text), plain(text, " ")];
  if (readings.some((t) => IDENTITY_CLAIM.test(t))) return "IDENTITY_CLAIM";
  if (readings.some((t) => TONE_PHRASE.test(t))) return "TONE_PHRASE";
  if (questionCount(text) > MAX_QUESTIONS) return "MULTIPLE_QUESTIONS";
  if (emojiCount(text) > MAX_EMOJIS) return "TOO_MANY_EMOJIS";
  if (exclamationCount(text) > MAX_EXCLAMATIONS) return "TOO_MANY_EXCLAMATIONS";
  return null;
}

// "¿Es una persona mayor?" habla de otro: con "es" a secas solo cuentan las palabras de máquina.
const IDENTITY_QUESTION = word(
  "(?:sos|eres|es\\s+usted|usted\\s+es|hablo\\s+con|estoy\\s+hablando\\s+con|estoy\\s+chateando\\s+con|me\\s+atiende|me\\s+esta\\s+atendiendo|me\\s+responde|me\\s+contesta)"
  + `\\s+(?:un\\s+|una\\s+)?(?:${HUMAN}|${MACHINE})`
  + `|(?:esto\\s+es|es)\\s+(?:un\\s+|una\\s+)?(?:${MACHINE_BARE})`
  // "¿Quién me atiende?", "¿con quién hablo?".
  + "|quien\\s+me\\s+(?:atiende|esta\\s+atendiendo|responde|contesta|escribe|habla)|con\\s+quien\\s+(?:hablo|estoy\\s+hablando|estoy\\s+chateando)");
const IDENTITY_QUESTION_ALL = new RegExp(IDENTITY_QUESTION.source, "gu");
/** Lo que puede acompañar a la pregunta sin ser otra consulta: un saludo, una disculpa, "o una máquina", "de verdad". */
const IDENTITY_FILLER_ALL = new RegExp(word(
  `${HUMAN}|${MACHINE}|hola|buenas|buenos|buen|dia|dias|tardes|noches|disculpe|disculpa|disculpame|perdon|perdona|che|por\\s+favor|gracias|muchas`
  + "|una\\s+pregunta|una\\s+consulta|real|reales|realmente|de\\s+verdad|en\\s+serio|posta|acaso|ahora|entonces|pero|usted|vos|quien|que|no|eh|o|u|y|con|un|una|es|esto|me|cierto|verdad|tkl|la\\s+farmacia|de(?=\\s+(?:tkl|la\\s+farmacia))").source, "gu");
/**
 * Cuántas palabras más puede traer la pregunta y seguir siendo solo esa pregunta. Ninguna: una
 * sola palabra ya puede ser otra consulta ("¿sos un bot, horarios?", "¿es una máquina de afeitar?").
 */
const IDENTITY_EXTRA_WORDS = 0;
const extraWords = (text: string) => count(text.replace(IDENTITY_FILLER_ALL, " "), /\p{L}+/gu);

/**
 * El cliente pregunta si lo atiende un bot o una persona, y el mensaje es esa pregunta y nada
 * más: corto, y sin otra consulta al lado. Se mira frase por frase: fuera de la pregunta solo
 * puede haber un saludo, una disculpa o un "de verdad" ("¿Sos un bot? ¿Horarios?" trae otra
 * consulta). Pedir que lo pasen con una persona no es esta pregunta.
 */
export function isIdentityQuestion(text: string): boolean {
  const t = plain(marks(text).trim());
  if (t.length === 0 || t.length > IDENTITY_QUESTION_MAX_CHARS || !IDENTITY_QUESTION.test(t)) return false;
  let spare = IDENTITY_EXTRA_WORDS;
  for (const part of t.split(/[?!.;\n]+/)) {
    if (!IDENTITY_QUESTION.test(part)) { if (extraWords(part) > 0) return false; continue; }
    spare -= extraWords(part.replace(IDENTITY_QUESTION_ALL, " "));
    if (spare < 0) return false;
  }
  return true;
}

/**
 * El mensaje trae esa pregunta, sola o junto con otra consulta. Cuando viene con otra consulta,
 * la consulta sigue su camino y el código antepone qué es (`ASSISTANT_IDENTITY_PREFIX`).
 */
export function asksIdentity(text: string): boolean {
  return IDENTITY_QUESTION.test(plain(text));
}

/** El texto ya dice que es el asistente (y no lo niega): no hace falta anteponerlo. */
export function statesIdentity(text: string): boolean {
  return new RegExp(`(?<!no\\s+)(?<!\\p{L})${SAYS_ASSISTANT}(?![\\p{L}\\p{Nd}])`, "u").test(plain(text));
}
