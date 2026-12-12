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
export const ASSISTANT_IDENTITY_TEXT = "Soy el asistente de TKL. Si preferís, te paso con una persona del equipo.";

/** Hasta qué largo un mensaje del cliente se toma como esa pregunta y nada más. */
export const IDENTITY_QUESTION_MAX_CHARS = 80;

/** Sin acentos y en minúscula: las expresiones de este archivo se escriben así. */
const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const word = (source: string) => new RegExp(`(?<!\\p{L})(?:${source})(?!\\p{L})`, "u");

const HUMAN = "persona|humano|humana|ser humano|operador|operadora";
const MACHINE = "bot|robot|maquina|ia|inteligencia artificial|programa|asistente virtual|contestador|respuesta automatica";

const IDENTITY_CLAIM = word(
  `soy\\s+(?:un\\s+|una\\s+)?(?:${HUMAN})`
  + `|no\\s+soy\\s+(?:un\\s+|una\\s+)?(?:${MACHINE})`
  + `|(?:hablas|estas\\s+hablando|estas\\s+chateando)\\s+con\\s+(?:un\\s+|una\\s+)(?:${HUMAN})`
  + `|te\\s+esta\\s+atendiendo\\s+(?:un\\s+|una\\s+)(?:${HUMAN})`);

const TONE_PHRASE = word(
  "estimad[oa]s?\\s+client[ea]s?|su\\s+solicitud|asistir(?:le|lo|la|les|los|las|te)|procesando|procesad[oa]s?"
  // "El sistema", "nuestro sistema", "en el sistema": el de la farmacia por dentro. Un sistema de puntos es un beneficio, no un tecnicismo.
  + "|(?:el|del|al|los|nuestros?)\\s+sistemas?(?!\\s+de\\s+(?:puntos|beneficios|descuentos))|base\\s+de\\s+datos"
  + "|derivando|(?:te|lo|la|los|las|le|les)\\s+deriv(?:o|amos|are|aremos)"
  // "Te paso con un agente", "te comunico con un agente". "Un agente hidratante" es otra cosa.
  + "|(?:pas|comunic|conect|contact|transf)[a-z]*\\s+(?:con|a)\\s+(?:un|una|el|la|nuestr[oa])\\s+agente");

/** Cuántas preguntas trae el texto: cada cierre cuenta una, "??" cuenta una. */
export function questionCount(text: string): number {
  return text.match(/\?+/g)?.length ?? 0;
}

/** Un emoji compuesto (con tono de piel, con unión, una bandera, una tecla) cuenta uno. */
const EMOJI = /\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|[\u{1F3FB}-\u{1F3FF}]|\u200D\p{Extended_Pictographic})*/gu;
export function emojiCount(text: string): number {
  return text.match(EMOJI)?.length ?? 0;
}

/** Cuántos signos de exclamación de cierre: "¡Hola!" es uno, "!!" son dos. */
export function exclamationCount(text: string): number {
  return text.match(/!/g)?.length ?? 0;
}

/** La primera regla de tono que no cumple, o `null`. */
export function toneViolation(text: string): ToneRule | null {
  const t = plain(text);
  if (IDENTITY_CLAIM.test(t)) return "IDENTITY_CLAIM";
  if (TONE_PHRASE.test(t)) return "TONE_PHRASE";
  if (questionCount(text) > MAX_QUESTIONS) return "MULTIPLE_QUESTIONS";
  if (emojiCount(text) > MAX_EMOJIS) return "TOO_MANY_EMOJIS";
  if (exclamationCount(text) > MAX_EXCLAMATIONS) return "TOO_MANY_EXCLAMATIONS";
  return null;
}

// "¿Es una persona mayor?" habla de otro: con "es" a secas solo cuentan las palabras de máquina.
const IDENTITY_QUESTION = word(
  "(?:sos|eres|es\\s+usted|usted\\s+es|hablo\\s+con|estoy\\s+hablando\\s+con|estoy\\s+chateando\\s+con|me\\s+atiende|me\\s+esta\\s+atendiendo|me\\s+responde|me\\s+contesta)"
  + `\\s+(?:un\\s+|una\\s+)?(?:${HUMAN}|${MACHINE})`
  + `|(?:esto\\s+es|es)\\s+(?:un\\s+|una\\s+)?(?:${MACHINE})`);

/**
 * El cliente pregunta si lo atiende un bot o una persona, y el mensaje es corto: esa pregunta y
 * poco más. Un mensaje largo trae otra consulta y sigue su camino normal. Pedir que lo pasen con
 * una persona no es esta pregunta.
 */
export function isIdentityQuestion(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && t.length <= IDENTITY_QUESTION_MAX_CHARS && IDENTITY_QUESTION.test(plain(t));
}
