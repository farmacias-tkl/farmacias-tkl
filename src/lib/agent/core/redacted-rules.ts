/**
 * Qué pide cada regla del texto redactado, en palabras (17/12, caso 5). PURO.
 *
 * Sirve para dos cosas: decirle al modelo por qué se rechazó su primer intento, cuando se le pide
 * que redacte de nuevo, y mostrar el motivo en Probar. No decide nada: las reglas están en facts.ts,
 * post-rules.ts y tone-rules.ts.
 */
import type { RedactedRule } from "./facts";

export const RULE_HINTS: Record<RedactedRule, string> = {
  MARK_UNKNOWN: "Usa una marca entre llaves que no es de los datos que cita esa oración, o la marca está mal escrita.",
  NO_BACKING: "Dice algo que no está en los datos que cita: un tema (costo, precio, entrega, cobertura), un nombre o un lugar. Sin datos, una oración solo puede ser un saludo.",
  DIGITS: "Escribe un número o una cantidad que no está en los datos que cita.",
  POLARITY: "Afirma algo que el dato niega, o niega algo que el dato afirma.",
  OPEN_NOW: "Dice que está abierto o cerrado ahora, y el dato no dice eso.",
  FACTS_MIXED: "Mezcla en una oración dos sucursales, dos horarios, un sí con un no, o un dato entero con otro texto.",
  BRANCH_NOT_NAMED: "No nombra la sucursal de la que es el dato.",
  DAY_NOT_NAMED: "No dice el día del que es el horario.",
  QUESTION: "Hace una pregunta. Las preguntas las agrega el sistema.",
  INCOMPLETE: "Contesta una consulta sin usar un dato obligatorio de esa consulta.",
  DAY_CONFLICT: "El día que se entendió no es el que escribió el cliente.",
  PLACE_CONFLICT: "El lugar que se entendió no es el que escribió el cliente.",
  EMPTY: "No trae ninguna oración ni deja ninguna consulta sin contestar.",
  TOO_LONG: "Pasa el largo máximo, o usa más de tres promociones.",
  NO_CITATION: "No cita ningún dato.",
  UNKNOWN_CITATION: "Cita un dato que no está en la lista.",
  PLACEHOLDER: "Deja una marca o un texto para completar.",
  PERSONAL_DATA_SHAPE: "Tiene algo con forma de dato personal o de contacto.",
  AMOUNT: "Da un importe o un precio.",
  DOSE: "Da una dosis.",
  INDICATION: "Indica o recomienda un medicamento.",
  DELIVERY_PROMISE: "Promete una entrega o un plazo.",
  PAYMENT_CONFIRMATION: "Confirma un pago.",
  COVERAGE_PROMISE: "Promete una cobertura o un descuento.",
  INSURER_CLAIM: "Afirma o niega algo sobre una obra social que no sale de un dato.",
  IDENTITY_CLAIM: "Dice quién o qué es el que escribe.",
  TONE_PHRASE: "Usa una frase que no va con el tono del chat.",
  MULTIPLE_QUESTIONS: "Hace más de una pregunta.",
  TOO_MANY_EMOJIS: "Tiene demasiados emojis.",
  TOO_MANY_EXCLAMATIONS: "Tiene demasiados signos de exclamación.",
};
export const ruleHint = (rule: string): string => (Object.hasOwn(RULE_HINTS, rule) ? RULE_HINTS[rule as RedactedRule] : rule);
