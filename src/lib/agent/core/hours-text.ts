/**
 * El texto con que el agente dice un horario (Dirección/Supervisión, 12/12).
 *
 * El horario siempre nombra la sucursal: "Hoy TKL Inventada A abre de 8:30 a 21." Al modelo le
 * llega el nombre junto con el horario y se le pide que lo diga. Si lo que redacta no la nombra,
 * ese texto no sale: el código escribe la oración con el horario de los días que el modelo citó
 * y el nombre de la sucursal. No lleva ninguna pregunta al final.
 *
 * PURO.
 */

import { joinNames } from "./branch-list";

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ");

/** ¿El texto nombra a la sucursal ("TKL Inventada A")? Sin mirar mayúsculas ni acentos. */
export function namesBranch(text: string, branchName: string): boolean {
  return fold(text).includes(fold(branchLabel(branchName)));
}

/**
 * ¿El texto nombra a esa sucursal y a ninguna otra? "TKL Centro Norte" no nombra a "TKL Centro",
 * aunque empiece igual; y un texto que además nombra otra sucursal tampoco sirve como horario de esta.
 */
export function namesOnlyBranch(text: string, branchName: string, allNames: readonly string[]): boolean {
  if (!namesBranch(text, branchName)) return false;
  const own = fold(branchLabel(branchName));
  let rest = fold(text);
  // Primero se sacan las de nombre más largo: lo que queda dice si la propia está nombrada por sí sola.
  const others = allNames.map((n) => fold(branchLabel(n))).filter((n) => n !== own).sort((a, b) => b.length - a.length);
  let other = false;
  for (const name of others) {
    // Una de nombre más corto que está adentro del propio ("TKL Centro" en "TKL Centro Norte") no cuenta.
    if (own.includes(name)) continue;
    if (rest.includes(name)) { other = true; rest = rest.split(name).join(" "); }
  }
  return !other && rest.includes(own);
}

/** Un día del horario de una sucursal, como lo deja elegido el conocimiento. */
export interface HoursDay {
  /** Hoy, mañana, o uno de los días siguientes de la semana. */
  when: "today" | "tomorrow" | "next";
  /** "lunes" … "domingo". */
  dayName: string;
  /** "25 de diciembre": va cuando el nombre del día no alcanza para saber cuál es (17/12). */
  date?: string;
  holiday: boolean;
  /** No es feriado, pero tiene su propia fila en la hoja Feriados (un 24/12 que cierra antes): no es el horario de siempre (17/12). */
  special?: true;
  /** Vacío: ese día no abre. Las horas, como están cargadas ("08:30"). */
  ranges: ReadonlyArray<{ from: string; to: string }>;
}

/** "TKL Centro", venga el nombre con o sin "TKL" adelante. Es como se nombra la sucursal en un horario. */
export const branchLabel = (name: string) => `TKL ${name.trim().replace(/^tkl\s+/i, "")}`;
const tkl = branchLabel;

/** "08:30" → "8:30"; "21:00" → "21". */
function hour(hhmm: string): string {
  const [h, m] = hhmm.split(":");
  return m === "00" ? String(Number(h)) : `${Number(h)}:${m}`;
}

const allDay = (ranges: HoursDay["ranges"]) => ranges.length === 1 && ranges[0].from === "00:00" && ranges[0].to === "24:00";

export const rangesSaid = (ranges: HoursDay["ranges"]) => (allDay(ranges) ? "las 24 horas" : ranges.map((r) => `de ${hour(r.from)} a ${hour(r.to)}`).join(" y "));

/**
 * Después de "ese día no abre" (16/12): las de la misma zona que sí, con su horario. "En CABA sí
 * abren TKL X y TKL Z, de 9 a 13; TKL W, las 24 horas." Las del mismo horario van juntas. `null`: ninguna.
 */
export function openElsewhereText(zone: string, open: ReadonlyArray<{ name: string; ranges: HoursDay["ranges"] }>): string | null {
  if (open.length === 0) return null;
  const groups = new Map<string, string[]>();
  for (const b of open) { const said = rangesSaid(b.ranges); groups.set(said, [...(groups.get(said) ?? []), b.name]); }
  return `En ${zone} sí ${open.length === 1 ? "abre" : "abren"} ${[...groups].map(([said, names]) => `${joinNames(names)}, ${said}`).join("; ")}.`;
}

const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
/** "2026-12-25" → "25 de diciembre". */
export const dateSaid = (date: string): string => `${Number(date.slice(8, 10))} de ${MONTHS[Number(date.slice(5, 7)) - 1]}`;

/** "Hoy, feriado,", "Mañana, viernes,", "El viernes 25 de diciembre, feriado,". */
export function whenSaid(day: Pick<HoursDay, "when" | "dayName" | "holiday" | "date">): string {
  const holiday = day.holiday ? ", feriado," : "";
  return day.when === "today" ? `Hoy${holiday}` : day.when === "tomorrow" ? `Mañana, ${day.dayName}${holiday || ","}` : `El ${day.dayName}${day.date === undefined ? "" : ` ${day.date}`}${holiday}`;
}

export const hoursText = (day: HoursDay, branchName: string): string => sentence(day, `${tkl(branchName)} `);
function sentence(day: HoursDay, who: string): string {
  const opens = day.ranges.length === 0 ? "no abre" : `abre ${rangesSaid(day.ranges)}`;
  return `${whenSaid(day)} ${who}${opens}.`;
}

/** "Hoy abre de 8:30 a 20:30.": el horario de hoy de una sucursal que se acaba de nombrar. */
export const hoursTextUnnamed = (day: HoursDay): string => sentence(day, "");

/**
 * El horario de la semana, para "de lunes a viernes" o "todos los días" (16/12): los siete días
 * que vienen, juntando los seguidos con el mismo horario. `null` si falta alguno, o si uno es
 * feriado o tiene un horario especial: esa semana no es la de siempre.
 */
export function hoursWeekText(days: readonly HoursDay[], branchName: string): string | null {
  const week = WEEK.map((name) => days.find((d) => d.dayName === name));
  if (days.length !== WEEK.length || week.some((d) => d === undefined || d.holiday || d.special)) return null;
  const plural = (i: number) => (i >= 5 ? `${WEEK[i]}s` : WEEK[i]);
  const list = (parts: readonly string[]) => (parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} y ${parts[parts.length - 1]}`);
  const groups: Array<{ from: number; to: number; said: string }> = [];
  (week as HoursDay[]).forEach((d, i) => {
    if (d.ranges.length === 0) return;
    const said = allDay(d.ranges) ? "las 24 horas" : d.ranges.map((r) => `de ${hour(r.from)} a ${hour(r.to)}`).join(" y ");
    const last = groups[groups.length - 1];
    if (last && last.to === i - 1 && last.said === said) last.to = i;
    else groups.push({ from: i, to: i, said });
  });
  if (groups.length === 0) return null;
  const open = groups.map((g) => `${g.from === 0 && g.to === 6 ? "todos los días" : g.from === g.to ? `los ${plural(g.from)}` : g.to === g.from + 1 ? `los ${plural(g.from)} y ${plural(g.to)}` : `de ${WEEK[g.from]} a ${WEEK[g.to]}`} ${g.said}`);
  const closed = (week as HoursDay[]).flatMap((d, i) => (d.ranges.length === 0 ? [plural(i)] : []));
  return `${tkl(branchName)} abre ${list(open)}.${closed.length > 0 ? ` Los ${list(closed)} no abre.` : ""}`;
}
const WEEK = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"];

/** Varios días en la misma respuesta: una oración por día. */
export const joinHoursTexts = (texts: readonly string[]): string => texts.join(" ");
