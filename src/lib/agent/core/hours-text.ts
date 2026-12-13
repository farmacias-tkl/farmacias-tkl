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
  holiday: boolean;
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

export function hoursText(day: HoursDay, branchName: string): string {
  const holiday = day.holiday ? ", feriado," : "";
  const when = day.when === "today" ? `Hoy${holiday}` : day.when === "tomorrow" ? `Mañana, ${day.dayName}${holiday || ","}` : `El ${day.dayName}${holiday}`;
  const opens = day.ranges.length === 0 ? "no abre" : allDay(day.ranges) ? "abre las 24 horas" : `abre ${day.ranges.map((r) => `de ${hour(r.from)} a ${hour(r.to)}`).join(" y ")}`;
  return `${when} ${tkl(branchName)} ${opens}.`;
}

/** Varios días en la misma respuesta: una oración por día. */
export const joinHoursTexts = (texts: readonly string[]): string => texts.join(" ");
