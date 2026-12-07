/**
 * ¿Un texto de la planilla tiene forma de teléfono, correo o documento?
 *
 * Es un control por patrones para las celdas de texto del conocimiento: frena la carga y dice
 * dónde está el problema, nunca qué decía la celda. No es el filtro de las conversaciones.
 *
 * PURO.
 */

const EMAIL = /[A-Za-z0-9._%+-]+\s*@\s*[A-Za-z0-9-]+(\s*\.\s*[A-Za-z0-9-]+)+/;
/**
 * Siete o más dígitos seguidos, separados a lo sumo por espacios, puntos, guiones o paréntesis.
 * La barra no es un separador: "31/12/2026" no llega a siete.
 */
const LONG_NUMBER = /\d(?:[\s.\-()]*\d){6,}/g;
/** Una fecha con puntos o guiones y año de cuatro cifras, sola: "31.12.2026", "31-12-2026". */
const WHOLE_DATE = /^(\d{1,2})([.-])(\d{1,2})\2(\d{4})$/;

function isDate(s: string): boolean {
  const m = s.match(WHOLE_DATE);
  return !!m && Number(m[1]) >= 1 && Number(m[1]) <= 31 && Number(m[3]) >= 1 && Number(m[3]) <= 12 && Number(m[4]) >= 1900 && Number(m[4]) <= 2100;
}

export type PiiKind = "correo" | "numero";

export function piiKind(text: string): PiiKind | null {
  if (EMAIL.test(text)) return "correo";
  // Un número largo solo se deja pasar si entero es una fecha: un teléfono que empieza
  // parecido a una fecha ("54-11-5555-0000") no lo es.
  if ((text.match(LONG_NUMBER) ?? []).some((n) => !isDate(n))) return "numero";
  return null;
}

export function piiMessage(kind: PiiKind): string {
  return kind === "correo"
    ? "parece un correo electrónico"
    : "tiene un número largo, con forma de teléfono o de documento";
}
