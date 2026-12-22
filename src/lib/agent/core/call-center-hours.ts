/**
 * El horario del Call Center principal (el del WhatsApp de la cadena), en palabras. Los textos
 * los arma el código con lo cargado en la hoja "Atención del Call Center" de la planilla:
 *
 *   - el horario del chat, cuando preguntan por la atención por acá (un día o la semana);
 *   - cuándo retoma la atención, para avisar fuera de horario;
 *   - el horario de pedidos de una sucursal donde difiere del horario del local.
 *
 * Un día sin dato no se completa con otro: sin dato no hay texto.
 *
 * PURO.
 */
import { branchLabel } from "./hours-text";

export type Ranges = ReadonlyArray<{ from: string; to: string }>;

/** Un día del Call Center, contando desde hoy. `ranges` vacío: no atiende. `null`: sin dato. */
export interface CallCenterDay {
  /** 0: hoy; 1: mañana… */
  offset: number;
  date: string;
  /** "lunes" … "domingo". */
  dayName: string;
  holiday: boolean;
  ranges: Ranges | null;
}
/** Una fila de la hoja: 1 = lunes … 7 = domingo, 8 = feriados. */
export interface CallCenterWeekRow { dia: number; ranges: Ranges }
export const HOLIDAY_ROW = 8;

const hour = (hhmm: string): string => { const [h, m] = hhmm.split(":"); return m === "00" ? String(Number(h)) : `${Number(h)}:${m}`; };
// Sin "h" después de la hora: así se dice en el chat ("de 9 a 19").
const rangesText = (ranges: Ranges) => ranges.map((r) => `de ${hour(r.from)} a ${hour(r.to)}`).join(" y ");

/** "Hoy atendemos por este chat de 9 a 19." `null` si de ese día no hay dato. */
export function chatDayText(day: CallCenterDay): string | null {
  if (day.ranges === null) return null;
  const holiday = day.holiday ? ", feriado," : "";
  const when = day.offset === 0 ? `Hoy${holiday}` : day.offset === 1 ? `Mañana, ${day.dayName}${holiday || ","}` : `El ${day.dayName}${holiday}`;
  return day.ranges.length === 0 ? `${when} no atendemos por este chat.` : `${when} atendemos por este chat ${rangesText(day.ranges)}.`;
}

/** Con esto empieza el horario de la semana entera: no depende del día en que se diga. */
export const CHAT_WEEK_PREFIX = "Por este chat atendemos";

const NAMES = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"];
const plural = (dia: number) => (dia >= 6 ? `${NAMES[dia - 1]}s` : NAMES[dia - 1]);
const list = (parts: readonly string[]) => (parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} y ${parts[parts.length - 1]}`);

/**
 * El horario de toda la semana, juntando los días seguidos con el mismo horario. `null` si
 * falta la fila de algún día de la semana. Sin la fila de los feriados, no se los nombra.
 */
export function chatWeekText(rows: readonly CallCenterWeekRow[]): string | null {
  const week = [1, 2, 3, 4, 5, 6, 7].map((dia) => rows.find((r) => r.dia === dia));
  if (week.some((r) => r === undefined)) return null;
  const same = (a: Ranges, b: Ranges) => a.length === b.length && a.every((r, i) => r.from === b[i].from && r.to === b[i].to);
  const groups: Array<{ from: number; to: number; ranges: Ranges }> = [];
  for (const row of week as CallCenterWeekRow[]) {
    const last = groups[groups.length - 1];
    if (row.ranges.length === 0) continue;
    if (last && last.to === row.dia - 1 && same(last.ranges, row.ranges)) last.to = row.dia;
    else groups.push({ from: row.dia, to: row.dia, ranges: row.ranges });
  }
  const holidays = rows.find((r) => r.dia === HOLIDAY_ROW);
  const open = groups.map((g) => {
    const span = g.to - g.from;
    const who = span === 0 ? `los ${plural(g.from)}` : span === 1 ? `${NAMES[g.from - 1]} y ${NAMES[g.to - 1]}` : `de ${NAMES[g.from - 1]} a ${NAMES[g.to - 1]}`;
    return `${who} ${rangesText(g.ranges)}`;
  });
  if (holidays && holidays.ranges.length > 0) open.push(`los feriados ${rangesText(holidays.ranges)}`);
  if (open.length === 0) return null;
  const closed = (week as CallCenterWeekRow[]).filter((r) => r.ranges.length === 0).map((r) => plural(r.dia));
  if (holidays && holidays.ranges.length === 0) closed.push("feriados");
  return `${CHAT_WEEK_PREFIX} ${list(open)}.${closed.length > 0 ? ` Los ${list(closed)} no atendemos.` : ""}`;
}

/** ¿A esa hora ("HH:MM", de Argentina) está dentro de alguna franja? */
export const isOpenAt = (ranges: Ranges, hhmm: string): boolean => ranges.some((r) => r.from <= hhmm && hhmm < r.to);

/**
 * Cuándo retoma la atención, mirando desde ahora: "hoy a las 9", "mañana a las 8", "el lunes
 * a las 9". `null` si no se sabe: el próximo día no tiene dato (no se lo saltea), o ninguno de
 * los próximos atiende.
 */
export function resumesText(days: readonly CallCenterDay[], hhmm: string): string | null {
  const next = nextOpening(days, hhmm);
  if (next === null) return null;
  const when = next.offset === 0 ? "hoy" : next.offset === 1 ? "mañana" : `el ${next.dayName}`;
  return `${when} a las ${hour(next.from)}`;
}

/** La próxima apertura, con su fecha. Con las mismas reglas: un día sin dato no se saltea. */
export function nextOpening(days: readonly CallCenterDay[], hhmm: string): { date: string; from: string; offset: number; dayName: string } | null {
  for (const day of [...days].sort((a, b) => a.offset - b.offset)) {
    if (day.ranges === null) return null;
    const from = day.ranges.map((r) => r.from).filter((f) => day.offset > 0 || f > hhmm).sort()[0];
    if (from !== undefined) return { date: day.date, from, offset: day.offset, dayName: day.dayName };
  }
  return null;
}

/** Con esto empieza el aviso de fuera de horario: sirve para no repetirlo. */
export const OUT_OF_HOURS_PREFIX = "En este momento no estamos atendiendo por este chat.";
export const outOfHoursText = (resumes: string): string => `${OUT_OF_HOURS_PREFIX} Retomamos ${resumes}. Dejanos tu consulta o tu pedido y te respondemos apenas volvamos.`;

/** Con el aviso ya dicho (Probar 17/12): fuera de horario una derivación no queda sin texto. "Te respondemos mañana desde las 9." */
export const answersLaterText = (resumes: string): string => `Te respondemos ${resumes.replace(" a las ", " desde las ")}.`;

/**
 * Las tres formas con que un texto del agente dice cuándo se retoma la atención: «Retomamos mañana a las 9.»,
 * «…apenas retomemos, mañana a las 9.» y «Te respondemos mañana desde las 9.». Todos los textos las arman con
 * `resumesText`, así que se pueden leer de vuelta: la regla general de fuera de horario (Dirección, 21/12) las usa
 * para no decirlo dos veces en una respuesta, y la revalidación para saber si lo dicho sigue siendo lo de ese instante.
 */
export const saysWhenResumes = (text: string): boolean => /(?:Retomamos |apenas retomemos, |Te respondemos )/.test(text);
/** ¿Lo que dice es ese momento de reapertura, y no otro? */
export const saysResumes = (text: string, resumes: string): boolean => [`Retomamos ${resumes}.`, `apenas retomemos, ${resumes}.`, answersLaterText(resumes)].some((form) => text.includes(form));

/**
 * Un aviso fijo que termina prometiendo una respuesta inmediata («en breve», «a la brevedad»), con el chat cerrado
 * (precisión de Dirección): en vez de eso dice cuándo se retoma la atención, con la misma forma que el aviso de un
 * reclamo. Cerrado y sin saber cuándo se retoma, no dice ni una cosa ni la otra. Sin el dato de hoy no se sabe si
 * está atendiendo: queda como está.
 */
export function closedWaitText(text: string, callCenter: { days: readonly CallCenterDay[]; time: string } | null): string {
  const today = callCenter?.days.find((day) => day.offset === 0) ?? null;
  if (callCenter === null || today === null || today.ranges === null || isOpenAt(today.ranges, callCenter.time)) return text;
  const resumes = resumesText(callCenter.days, callCenter.time);
  return text.replace(/ (?:en breve|a la brevedad)\.$/, resumes === null ? "." : ` apenas retomemos, ${resumes}.`);
}

/**
 * El día en que se retoma viene después de un domingo o de un feriado (17/12): el aviso suma que esos
 * días no hay envíos. `yesterdayHoliday`: si ayer fue feriado, para cuando se retoma hoy mismo.
 */
export function resumesAfterNoShippingDay(days: readonly CallCenterDay[], hhmm: string, yesterdayHoliday: boolean): boolean {
  const next = nextOpening(days, hhmm);
  if (next === null) return false;
  if (next.dayName === "lunes") return true;
  return next.offset === 0 ? yesterdayHoliday : days.find((day) => day.offset === next.offset - 1)?.holiday === true;
}

/** Las sucursales abiertas en este momento, para quien lo necesita hoy (17/12). `null`: ninguna. */
export function openNowText(open: ReadonlyArray<{ name: string; until: string }>): string | null {
  if (open.length === 0) return null;
  return `Si lo necesitás hoy, ahora ${open.length === 1 ? "está abierta" : "están abiertas"}: ${open.map((b) => `${branchLabel(b.name)} (hasta las ${hour(b.until)})`).join(", ")}.`;
}

/** Con esto empieza el aviso del horario de pedidos de una sucursal. */
export const ORDER_HOURS_PREFIX = "Los pedidos para";
/**
 * Después del último cierre de pedidos del día dice además qué puede hacer. Antes de que abran,
 * solo el horario: se toman hoy mismo, y no se sabe si el local ya abrió. Con el local cerrado
 * (`storeOpen` en `false`) no se le dice que puede comprar ahí.
 */
export function orderHoursText(branchName: string, ranges: Ranges, hhmm: string, storeOpen = true): string {
  const hours = `${ORDER_HOURS_PREFIX} ${branchLabel(branchName)} se toman ${rangesText(ranges)}.`;
  return ranges.every((r) => r.to <= hhmm) ? `${hours} ${storeOpen ? "Podés comprar en la sucursal, o lo" : "Lo"} tomamos cuando vuelva a abrir el sector de pedidos.` : hours;
}
