/**
 * "¿Qué sucursales abren el feriado?" (Dirección, 17/12): no pregunta por una sucursal sino por
 * cuáles abren ese día. No se le repregunta cuál: se listan, por zona, con su horario.
 *
 * Sale todo de las hojas Horarios y Feriados. Como el texto dice que las demás están cerradas,
 * tiene que haber dato de todas: si de una falta, o si una sucursal activa no está en la
 * planilla, no hay texto y la consulta pasa a una persona.
 *
 * PURO.
 */
import { askedDays, type KnownDay } from "./asked-day";
import { openByZone } from "./branch-list";
import type { KnownBranch } from "./branch-question";
import { dateSaid, rangesSaid, whenSaid } from "./hours-text";
import type { KnowledgeSource } from "./model";
import { isPlainName } from "./insurer-reply";

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9/]+/g, " ").trim();
const PLACES = "(?:sucursal(?:es)?|farmacias?|local(?:es)?)";
const OPENS = "(?:abren?|abran?|abrir|abriran?|abiert[ao]s?|atienden?|atiendan?|atender|atenderan?|trabajan?|trabajen?|trabajar|trabajaran?)";
/** Hasta cinco palabras en el medio. Con "horario", "hora" o "días" pregunta cuándo, no cuál; "más cerca" y "de turno" son otra cosa. */
const GAP = "(?:(?!(?:horarios?|horas?|dias?|cerca|cercana|turno|direccion)(?: |$))\\S+ ){0,5}";
const WHICH = [
  new RegExp(`(?:^| )(?:que|cual|cuales) (?:de (?:las|los|sus|tus) )?${PLACES} ${GAP}${OPENS}(?: |$)`),
  new RegExp(`(?:^| )(?:cual|cuales) ${GAP}${OPENS}(?: |$)`),
  new RegExp(`(?:^| )(?:alguna?|algunas|algunos|hay) (?:${PLACES} )?(?:que )?(?:este |esten |va a |van a )?${OPENS}(?: |$)`),
  new RegExp(`(?:^| )${OPENS} alguna?(?: ${PLACES})?(?: |$)`),
  new RegExp(`(?:^| )(?:sucursales|locales|farmacias) (?:que )?(?:estan? )?(?:abren|abiert[ao]s)(?: |$)`),
];
const OPEN_NOW = /(?:^| )abiert[ao]s?(?: |$)/;

/** ¿Pregunta cuáles abren un día? Tiene que decir el día; "abiertas", sin ninguno, es hoy. */
export function asksWhichOpen(text: string): boolean {
  const days = askedDays(text);
  if (days === null) return false;
  return text.split(/[?¿!¡\n;]|\.(?=\s|$)/).some((part) => { const t = fold(part); return WHICH.some((r) => r.test(t)) && (days.length > 0 || OPEN_NOW.test(t)); });
}

export interface OpenBranches { text: string; keys: string[]; branchIds: string[] }

/** Las que abren ese día, por zona, con su horario. `null`: de alguna no hay dato. */
export function openBranchesOn(day: KnownDay, input: { knowledge: KnowledgeSource; branches: readonly KnownBranch[]; branchNames: Readonly<Record<string, string>>; now: Date }): OpenBranches | null {
  const { knowledge, branchNames } = input;
  if (knowledge.publicBranchIds.length === 0 || !Object.keys(branchNames).every((id) => knowledge.allBranchIds.includes(id))) return null;
  const keys: string[] = [];
  const open: Array<KnownBranch & { said: string }> = [];
  const time = new Date(input.now.getTime() - 3 * 3_600_000).toISOString().slice(11, 16);
  let opened = 0;
  for (const id of knowledge.publicBranchIds) {
    const branch = input.branches.find((b) => b.id === id);
    const found = knowledge.rangesOn?.(id, day.date) ?? null;
    if (branch === undefined || !isPlainName(branch.name) || found === null) return null;
    keys.push(found.key);
    if (found.ranges.length === 0) continue;
    opened++;
    // Una que hoy ya cerró no se ofrece.
    if (day.offset !== 0 || found.ranges.some((r) => r.to > time)) open.push({ ...branch, said: rangesSaid(found.ranges) });
  }
  const when = whenSaid({ when: day.offset === 0 ? "today" : day.offset === 1 ? "tomorrow" : "next", dayName: day.dayName, holiday: day.holiday, date: dateSaid(day.date) });
  const total = knowledge.publicBranchIds.length;
  const all = input.branches.filter((b) => knowledge.publicBranchIds.includes(b.id));
  const said = opened === 0 ? `${when} no abre ninguna de nuestras sucursales.`
    : open.length === 0 ? "Nuestras sucursales ya cerraron por hoy."
    : `${when} ${openByZone(open, all)}${open.length < total ? " Las demás están cerradas." : ""}`;
  const shipping = day.holiday || day.dayName === "domingo" ? ` ${day.offset === 0 ? "Hoy" : "Ese día"} no hay envíos.` : "";
  return { text: said + shipping, keys, branchIds: open.map((b) => b.id) };
}
