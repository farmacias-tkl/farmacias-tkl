/**
 * Textos de la planilla que dicen que no se trabaja con una obra social (Dirección/Supervisión, 13/12).
 *
 * El agente nunca le dice eso a un cliente: lo que se dice de una obra social lo arma el código.
 * Un texto cargado en la planilla ("no hay convenio", "no trabajamos con…") saldría tal cual. La
 * importación no lo frena: avisa en qué hoja está, para que se revise.
 *
 * PURO.
 */
import { fieldsWithDestination, normalizeName, SECTION_NAMES, type KnowledgeContent, type SectionName } from "./schema";

const COVER = "(?:obras? social(?:es)?|prepagas?|coberturas?|mutual(?:es)?|credencial(?:es)?|afiliados?)";
/** Sobre el texto en mayúsculas y sin acentos (`normalizeName`). */
const DENIAL = new RegExp(
  "(?<![A-Z])(?:NO HAY CONVENIO|NO TENEMOS CONVENIO|SIN CONVENIO|NO (?:SE )?TRABAJA(?:MOS)? CON"
  + `|NO (?:LA |LO |LAS |LOS |SE )?(?:TRABAJAMOS|TRABAJA|ACEPTAMOS|ACEPTA|ATENDEMOS|ATIENDE|TOMAMOS|TOMA|RECIBIMOS|RECIBE)N? (?:CON |A )?(?:ESA |ESTA |ESAS |ESTAS |TU |SU |LA |LAS |NINGUNA |OTRAS )?${COVER.toUpperCase()})(?![A-Z])`);

/** ¿Ese texto dice que no se trabaja con una obra social? */
export const deniesInsurer = (text: string): boolean => DENIAL.test(normalizeName(text));

/** Las secciones con algún texto para el cliente que lo dice. */
export function sectionsDenyingInsurer(content: KnowledgeContent): SectionName[] {
  return SECTION_NAMES.filter((section) => {
    const fields = fieldsWithDestination(section, "modelo");
    return (content[section] as Array<Record<string, unknown>>).some((row) => fields.some((f) => typeof row[f] === "string" && deniesInsurer(row[f] as string)));
  });
}
