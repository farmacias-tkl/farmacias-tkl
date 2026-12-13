/**
 * El saludo (Dirección/Supervisión, 12/12).
 *
 * Si lo que escribió el cliente es solo un saludo, o avisa que tiene una consulta sin decir
 * cuál ("Hola", "Buen día", "Consulta", "Una pregunta"), el agente contesta con un texto fijo
 * del código en vez de derivar. Una vez por conversación: que ya lo dijo sale de los mensajes.
 * Lo reconoce el código, sin llamar al modelo. Un saludo con una consulta al lado no entra acá.
 *
 * PURO.
 */
export const GREETING_TEXT = "¡Hola! ¿En qué te puedo ayudar?";

/** Un mensaje más largo que esto no es solo un saludo. */
export const GREETING_MAX_CHARS = 80;

const GREETING = String.raw`hola+|holis|buenas|buen(?:os)? d[ií]as?|buenas (?:tardes|noches)|qu[eé] tal|c[oó]mo (?:est[aá]n?|and[aá]n?|va)`;
const OPENING = String.raw`(?:(?:tengo|ten[ií]a|quer[ií]a hacer(?:les|te|le)?|quiero hacer(?:les|te|le)?|(?:les?|te) hago|para hacer(?:les|te|le)?) )?(?:una? )?(?:consult(?:a|ita)|pregunt(?:a|ita))|disculp[aáeé]n?|perd[oó]n`;
const ONLY = new RegExp(String.raw`^(?:(?:${GREETING}|${OPENING})(?: |$))+$`, "iu");

/** ¿Ese texto es solo un saludo, o un "tengo una consulta" sin la consulta? */
export function isGreetingOnly(text: string): boolean {
  if (text.length > GREETING_MAX_CHARS) return false;
  // Un emoji que no es un saludo puede ser la consulta ("💊?").
  if (/\p{Extended_Pictographic}/u.test(text.replace(/[👋🙂😊🙋☺]/gu, ""))) return false;
  // Sin signos ni emojis: quedan las palabras, separadas por un espacio.
  const plain = text.replace(/[^\p{L}\p{Nd}]+/gu, " ").trim();
  return plain !== "" && ONLY.test(plain);
}
