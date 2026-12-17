/**
 * Los envíos de un día especial (Dirección, 17/12): hoja "Envíos en días especiales".
 *
 * Una fila por fecha en la que los envíos no son los de siempre (un 24/12, un 31/12): hasta qué
 * hora se entrega ese día, o que no hay envíos. Lo dice el código, con su texto fijo, cuando el
 * cliente pregunta por ese día, ese mismo día, y en un pedido con envío. De un día que no está en
 * la hoja no se dice nada distinto de lo de siempre.
 *
 * PURO.
 */
import { askedDays } from "./asked-day";
import { dateSaid } from "./hours-text";

export interface SpecialShippingDay {
  /** AAAA-MM-DD. */
  date: string;
  /** Hasta qué hora se entrega, "HH:MM". `null`: ese día no hay envíos. */
  until: string | null;
}

const WEEKDAYS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "");
const utc = (date: string) => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)));
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addDays = (date: string, days: number) => iso(utc(date) + days * 86_400_000);
const weekdayOf = (date: string) => WEEKDAYS[new Date(utc(date)).getUTCDay()];
/** "14:00" → "las 14"; "13:30" → "las 13:30"; "01:00" → "la 1". */
function hourSaid(hhmm: string): string {
  const [h, m] = hhmm.split(":");
  return `${Number(h) === 1 ? "la" : "las"} ${m === "00" ? String(Number(h)) : `${Number(h)}:${m}`}`;
}

/** "El jueves 24 de diciembre los envíos se entregan hasta las 14." Ese mismo día: "Hoy, 24 de diciembre, …". */
export function specialShippingText(day: SpecialShippingDay, today: string): string {
  const when = day.date === today ? `Hoy, ${dateSaid(day.date)},` : `El ${weekdayOf(day.date)} ${dateSaid(day.date)}`;
  return day.until === null ? `${when} no hay envíos.` : `${when} los envíos se entregan hasta ${hourSaid(day.until)}.`;
}

/** Esa fecha escrita sin el mes o sin el año: la próxima desde hoy. `null`: no existe. */
function nextDate(day: number, month: number | null, year: number | null, today: string): string | null {
  const valid = (y: number, m: number) => { const date = `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`; return iso(utc(date)) === date ? date : null; };
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  if (year !== null) return month === null ? null : valid(year, month);
  if (month !== null) { const date = valid(y, month); return date !== null && date >= today ? date : valid(y + 1, month); }
  const date = valid(y, m);
  return date !== null && date >= today ? date : m === 12 ? valid(y + 1, 1) : valid(y, m + 1);
}

/**
 * Los días de la hoja por los que pregunta ese texto. `other`: nombra además un día que no está en
 * la hoja, o uno que no se puede saber cuál es (un rango, "el feriado"): de ese no se dice nada.
 */
export function specialDaysAsked(text: string, today: string, special: readonly SpecialShippingDay[]): { days: SpecialShippingDay[]; other: boolean } {
  const asked = askedDays(text);
  if (asked === null) return { days: [], other: true };
  const days = new Map<string, SpecialShippingDay>();
  let other = false;
  const at = (date: string | null) => { const found = date === null ? undefined : special.find((d) => d.date === date); if (found) days.set(found.date, found); else other = true; };
  for (const a of asked) {
    if (a.kind === "offset") at(addDays(today, a.days));
    else if (a.kind === "weekday") at([0, 1, 2, 3, 4, 5, 6].map((n) => addDays(today, n)).find((date) => fold(weekdayOf(date)) === a.name) ?? null);
    else if (a.kind === "holiday") other = true;
    else at(nextDate(a.day, a.month, a.year, today));
  }
  return { days: [...days.values()].sort((x, y) => (x.date < y.date ? -1 : 1)), other };
}
