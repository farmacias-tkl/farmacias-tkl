/**
 * El cierre (Dirección/Supervisión, 12/12).
 *
 * Cuando el cliente solo agradece o cierra ("gracias", "ok", "dale") después de que lo atendió
 * un operador, el agente no responde: el cierre lo hace el operador. Acá está solo qué mensaje
 * es un cierre y nada más; cuándo se calla lo decide decide.ts.
 *
 * Rechaza de más a propósito: un "gracias" con cualquier otra cosa al lado sigue su camino.
 *
 * PURO.
 */

/** Un mensaje más largo que esto no es solo un cierre. */
export const CLOSING_MAX_CHARS = 60;

const WORD = String.raw`(?:mil |muchas |much[ií]simas )?gracias+(?: por todo| a (?:vos|ustedes|usted))?|ok+|oka|okey|okay|dale+|listo|perfecto|genial|excelente|buen[ií]simo|joya|b[aá]rbaro|bueno|muy amable|de nada`
  + String.raw`|igualmente|saludos|chau+|hasta luego|nos vemos|buen d[ií]a|buenas tardes|buenas noches|buen finde|buen fin de semana`;
const ONLY = new RegExp(String.raw`^(?:(?:${WORD})(?: |$))+$`, "iu");
/** Para que "Buen día" solo no sea un cierre: tiene que traer un agradecimiento o un cierre de verdad. */
const CLOSES = /(?<!\p{L})(?:gracias+|ok+|oka|okey|okay|dale+|listo|perfecto|genial|excelente|buen[ií]simo|joya|b[aá]rbaro|muy amable|de nada|igualmente|saludos|chau+|hasta luego|nos vemos)(?!\p{L})/iu;
const CLOSING_EMOJIS = /[👍🙏😊🙂☺❤👌🙌😀😁🤝✅]|️|[\u{1F3FB}-\u{1F3FF}]/gu;

/**
 * La despedida (Dirección/Supervisión, 13/12): si el cliente solo agradece después de una
 * respuesta del agente, y en la conversación no hay un operador, el agente se despide una vez.
 * El saludo final va con la hora de Argentina (UTC−3, sin horario de verano).
 */
export const FAREWELL_START = "Fue un placer ayudarte.";
export function farewellText(now: Date): string {
  const hour = new Date(now.getTime() - 3 * 60 * 60 * 1000).getUTCHours();
  const wish = hour >= 6 && hour < 12 ? "un buen día" : hour >= 12 && hour < 20 ? "una buena tarde" : "una buena noche";
  return `${FAREWELL_START} Cualquier duda, estamos a tu disposición. ¡Que tengas ${wish}!`;
}

/** ¿Ese texto es solo un agradecimiento o un cierre? */
export function isClosingOnly(text: string): boolean {
  if (text.length > CLOSING_MAX_CHARS) return false;
  // Una pregunta es otra consulta, aunque empiece con "gracias".
  if (/[?¿？]/.test(text)) return false;
  const withoutEmojis = text.replace(CLOSING_EMOJIS, "");
  // Otro emoji puede ser un pedido ("💊").
  if (/\p{Extended_Pictographic}/u.test(withoutEmojis)) return false;
  const plain = withoutEmojis.replace(/[^\p{L}\p{Nd}]+/gu, " ").trim();
  // Solo emojis de cierre ("👍").
  if (plain === "") return withoutEmojis.trim() === "" && text.trim() !== "";
  return ONLY.test(plain) && CLOSES.test(plain);
}
