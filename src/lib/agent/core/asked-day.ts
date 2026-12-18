/**
 * De qué día pregunta el cliente cuando pregunta por un horario (Dirección/Supervisión, 13/12).
 *
 * El día lo resuelve el código leyendo lo que escribió el cliente ("hoy", "mañana", el nombre de
 * un día, "el feriado", "el 25"), y con ese día arma la oración: no depende del día que cite el
 * modelo. Sin ninguna de esas palabras, la consulta es por hoy.
 *
 * Lo que no se puede resolver a días sueltos ("de lunes a viernes", "todos los días") devuelve
 * `null`: ahí el código no elige, y vale lo que redacta y cita el modelo, con sus controles.
 *
 * PURO.
 */

export type AskedDay =
  /** 0: hoy; 1: mañana; 2: pasado mañana. */
  | { kind: "offset"; days: number }
  /** "lunes" … "domingo", sin acentos. */
  | { kind: "weekday"; name: string }
  | { kind: "holiday" }
  /** "el 25", "25/12", "el 25/12/2026", "el 25 de diciembre". */
  | { kind: "date"; day: number; month: number | null; year: number | null };

/** Un día de los que trae el conocimiento, en orden desde hoy. */
export interface KnownDay {
  /** Días desde hoy. */
  offset: number;
  /** AAAA-MM-DD. */
  date: string;
  dayName: string;
  holiday: boolean;
}

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ");
const WEEKDAYS = ["lunes", "martes", "miercoles", "jueves", "viernes", "sabado", "domingo"];
const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const DAY = `(?:${WEEKDAYS.join("|")})s?`;
const B = "(?<![a-z0-9])";
const E = "(?![a-z0-9])";
/** Un rango o "todos los días": no son días sueltos. */
const RANGE = new RegExp(`${B}(?:${DAY} (?:a|al|hasta|hasta el) (?:el )?${DAY}|todos los dias|toda la semana|entre semana|dias habiles|dias de semana|cada dia|semana que viene|proxima semana)${E}`);
/** "A la mañana", "esta mañana", "de mañana": la parte del día, no el día siguiente. */
const TOMORROW = new RegExp(`(?<!${B}(?:la|esta|a|de|por|media) )${B}manana${E}`);
const TODAY = new RegExp(`${B}(?:hoy|ahora|esta (?:manana|tarde|noche)|en este momento)${E}`);

const DAY_AND_DATE = new RegExp(`${B}(?:el )?(?:${WEEKDAYS.join("|")}),? (?:el )?(?=\\d{1,2}${E}(?!:\\d|\\.\\d|\\s*[-–]\\s*\\d| ?(?:hs?|hrs?|horas?|am|pm)${E}| (?:a|hasta) (?:las? )?\\d| y (?:media|cuarto)${E}| de la ))`, "g");

const FEASTS: ReadonlyArray<[string, number, number]> = [["nochebuena", 24, 12], ["navidad", 25, 12], ["(?:fin de ano|ano viejo)", 31, 12], ["ano nuevo", 1, 1]];

const MONTH = `(?:${MONTHS.join("|")})`;
const YEAR = "(?:\\s+(?:de|del)\\s+\\d{4})?";
const WEEKDAY_WRITTEN = "(?:lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bados?|domingos?)";
/**
 * Una fecha escrita: "el 24", "el día 24 de diciembre", "el jueves 24", "24 de diciembre de 2026", "24/12".
 * Seguida de un número es una calle con su altura ("25 de Mayo 340"): esa no.
 */
const DATE_WRITTEN = new RegExp(
  `(?<![\\p{L}\\p{Nd}/])(?:(?:(?:(?:el|del)\\s+)?(?:d[ií]a|${WEEKDAY_WRITTEN})\\s+|(?:el|del)\\s+)\\d{1,2}(?:\\s+de\\s+${MONTH}${YEAR})?|\\d{1,2}\\s+de\\s+${MONTH}${YEAR}|\\d{1,2}/\\d{1,2}(?:/\\d{2}(?:\\d{2})?)?)(?![\\p{L}\\p{Nd}/]|\\s*[°º]|\\s+\\d)`, "giu");
/** El texto sin las fechas que trae: "para el 24 de diciembre" no es una dirección (17/12). */
export const withoutDates = (text: string): string => text.replace(DATE_WRITTEN, " ");
const DAY_WRITTEN = new RegExp(`(?<![\\p{L}\\p{Nd}])(?:(?:para|en|por)\\s+)?(?:(?:el|la|este|esta)\\s+)?(?:pasado\\s+ma[nñ]ana|ma[nñ]ana|hoy|${WEEKDAY_WRITTEN}|nochebuena|navidad|fin\\s+de\\s+a[nñ]o|a[nñ]o\\s+(?:nuevo|viejo))(?![\\p{L}\\p{Nd}])`, "giu");
/** El texto sin los días que nombra, con fecha o con palabras ("hoy", "el jueves", "en Nochebuena"). */
export const withoutDays = (text: string): string => withoutDates(text).replace(DAY_WRITTEN, " ");

/** "De lunes a viernes", "todos los días": pregunta por la semana. La que viene puede tener otro horario: esa no. */
export const asksWeek = (text: string): boolean => RANGE.test(fold(text)) && !asksOtherWeek(text);
/** Una semana que no es la de siempre: la que viene, o una con fechas ("del 21 al 25", "28/12", "en enero"). De esa no se sabe. */
const OTHER_WEEK = new RegExp(`${B}(?:semana que viene|proxima semana|semana (?:proxima|siguiente|entrante)|(?:la )?otra semana|del \\d{1,2} al \\d{1,2}|semana del \\d{1,2})${E}`);
/** Con un rango de días, una fecha suelta o un mes también dice que es otra semana. */
const DATED = new RegExp(`${B}(?:(?:desde|a partir) (?:el|del) \\d{1,2}|\\d{1,2}/\\d{1,2}|(?:${MONTHS.join("|")}))${E}`);
export function asksOtherWeek(text: string): boolean { const t = fold(text); return OTHER_WEEK.test(t) || (RANGE.test(t) && DATED.test(t)); }

/** Los días por los que pregunta ese texto. Vacío: ninguno nombrado (es por hoy). `null`: no son días sueltos. */
export function askedDays(text: string): AskedDay[] | null {
  let t = fold(text);
  if (RANGE.test(t)) return null;
  // "El viernes 25 de diciembre" es una fecha, no el próximo viernes. Un número que sigue con una hora ("lunes 9 a 13") no.
  t = t.replace(DAY_AND_DATE, "el ");
  const found: AskedDay[] = [];
  if (new RegExp(`${B}pasado manana${E}`).test(t)) { found.push({ kind: "offset", days: 2 }); t = t.replace(/pasado manana/g, " "); }
  if (TOMORROW.test(t)) found.push({ kind: "offset", days: 1 });
  if (TODAY.test(t)) found.push({ kind: "offset", days: 0 });
  for (const name of WEEKDAYS) if (new RegExp(`${B}${name}s?${E}`).test(t)) found.push({ kind: "weekday", name });
  if (new RegExp(`${B}(?:fin de semana|finde)${E}`).test(t)) for (const name of ["sabado", "domingo"]) if (!found.some((d) => d.kind === "weekday" && d.name === name)) found.push({ kind: "weekday", name });
  const date = (day: number, month: number | null, year: number | null) => {
    if (day >= 1 && day <= 31 && (month === null || (month >= 1 && month <= 12))) found.push({ kind: "date", day, month, year: year !== null && year < 100 ? 2000 + year : year });
  };
  // "25/12", "25/12/2026": con o sin "el" adelante.
  for (const m of t.matchAll(new RegExp(`${B}(\\d{1,2})/(\\d{1,2})(?:/(\\d{2}|\\d{4}))?${E}`, "g"))) date(Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : null);
  t = t.replace(/\d{1,2}\/\d{1,2}(?:\/\d{2,4})?/g, " ");
  // "el 25", "el día 25 de diciembre". "Tomo el 24" es un colectivo.
  for (const m of t.matchAll(new RegExp(`(?<!${B}(?:tomo|tomar|tomando|tome|colectivo|linea|bondi|micro|interno) )${B}(?:el|dia) (\\d{1,2})(?: de (${MONTHS.join("|")})(?: (?:de|del) (\\d{4}))?)?${E}`, "g"))) {
    date(Number(m[1]), m[2] ? MONTHS.indexOf(m[2]) + 1 : null, m[3] ? Number(m[3]) : null);
  }
  // "¿Abren en Navidad?": la fiesta por su nombre es una fecha (17/12), salvo que la fecha ya esté escrita.
  for (const [name, day, month] of FEASTS) if (new RegExp(`${B}${name}${E}`).test(t) && !found.some((d) => d.kind === "date" && d.day === day && (d.month === null || d.month === month))) date(day, month, null);
  // "¿Abren mañana, que es feriado?": el día ya está dicho. "El feriado" solo, o "mañana y el feriado": el próximo que haya.
  if (new RegExp(`${B}feriados?${E}`).test(t) && (found.length === 0 || new RegExp(`${B}(?:y|o|ni) (?:el |los |en |para el )?feriados?${E}`).test(t))) found.push({ kind: "holiday" });
  return found;
}

/**
 * Esos días, entre los que trae el conocimiento, en orden. `null` si alguno no está (un día que
 * no entra en los próximos, un feriado que no hay): no se contesta con otro día en su lugar.
 */
export function resolveDays<T extends KnownDay>(asked: readonly AskedDay[], known: readonly T[]): T[] | null {
  const wanted: readonly AskedDay[] = asked.length === 0 ? [{ kind: "offset", days: 0 }] : asked;
  const out = new Set<T>();
  for (const a of wanted) {
    const day = a.kind === "offset" ? known.find((k) => k.offset === a.days)
      : a.kind === "weekday" ? known.find((k) => fold(k.dayName) === a.name)
      : a.kind === "holiday" ? known.find((k) => k.holiday)
      : known.find((k) => Number(k.date.slice(8, 10)) === a.day && (a.month === null || Number(k.date.slice(5, 7)) === a.month) && (a.year === null || Number(k.date.slice(0, 4)) === a.year));
    if (!day) return null;
    out.add(day);
  }
  return [...out].sort((x, y) => x.offset - y.offset);
}
