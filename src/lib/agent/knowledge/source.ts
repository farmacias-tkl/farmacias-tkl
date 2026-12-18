/**
 * El conocimiento confirmado, como lo consume el núcleo del agente (core/model.ts).
 *
 * El código elige qué se le manda al modelo: las entradas de ese tema, para esa sucursal y esa
 * fecha. Solo salen campos con destino "modelo" (schema.ts, FIELD_DESTINATIONS), ya pasados a
 * texto. Ante un dato que falta no se inventa nada: se devuelve el motivo y el agente deriva.
 *
 *   - Sucursal desconocida o que no atiende público ........ NO_BRANCH
 *   - Sin fila para esa sucursal y ese día ................. NO_ENTRY
 *   - Fecha de un año sin calendario de feriados ........... OUT_OF_CALENDAR
 *   - Feriado sin fila para esa sucursal ................... HOLIDAY_WITHOUT_ROW
 *   Un día que no es feriado puede tener fila en Feriados (24/12, 31/12): vale esa. Sin fila, el horario de siempre.
 *
 * PURO: recibe el contenido y el calendario; no lee la base.
 */
import { AR_HOLIDAYS_2026 } from "../../holidays/ar-2026";
import type { SpecialShippingDay } from "../core/special-shipping";
import type { Benefit } from "../core/benefits";
import { AR_HOLIDAYS_2027 } from "../../holidays/ar-2027";
import type { InsurerAtBranch, KnowledgeInsurer, KnowledgeSource, RawEntry, SelectResult, Topic } from "../core/model";
import { joinOfferTexts, promotionOfferText, promotionParts } from "./offer-text";
import { HOLIDAY_ROW, type CallCenterDay, type CallCenterWeekRow } from "../core/call-center-hours";
import { dateSaid } from "../core/hours-text";
import { isOwnSchedule, serviceKindOf, type ServiceRow } from "../core/service-flow";
import { DEFAULT_DOUBT_KM, type DeliveryZone, type GeoPoint } from "../core/geo";
import { activePromotions, arDayISO, dispatchBranchIds, entryKey, insurerKind, normalizeName, programNames, type DayRanges, type KnowledgeContent } from "./schema";

/** Qué días son feriado, y para qué años se sabe. Un año sin lista NO es un año sin feriados. */
export interface HolidayCalendar {
  hasYear(year: number): boolean;
  isHoliday(dayISO: string): boolean;
  /** Un día cerca de un feriado cuya fecha todavía no está fijada: no se sabe si es feriado. */
  isUncertain?(dayISO: string): boolean;
}

const ALL_NATIONAL = [...AR_HOLIDAYS_2026, ...AR_HOLIDAYS_2027];
const NATIONAL = ALL_NATIONAL.map((h) => h.date);
const UNCONFIRMED = ALL_NATIONAL.filter((h) => h.unconfirmed).map((h) => Date.parse(`${h.date}T00:00:00.000Z`));
/** Un feriado sin fecha fijada puede pasar al viernes anterior o al lunes siguiente: tres días para cada lado. */
const UNCERTAIN_DAYS = 3;
export const NATIONAL_CALENDAR: HolidayCalendar = {
  hasYear: (year) => NATIONAL.some((d) => Number(d.slice(0, 4)) === year),
  isHoliday: (dayISO) => NATIONAL.includes(dayISO),
  isUncertain: (dayISO) => UNCONFIRMED.some((t) => Math.abs(Date.parse(`${dayISO}T00:00:00.000Z`) - t) <= UNCERTAIN_DAYS * 86_400_000),
};

/** Cuántos días, contando hoy, se le mandan al modelo en una consulta de horarios. */
export const HOURS_DAYS_AHEAD = 7;
/** Hasta qué día se contesta un horario (17/12). Más allá, la consulta pasa a una persona. */
export const DAYS_ANSWERED = 60;

const DAY_NAMES = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"] as const;
const VALE_EN: Record<KnowledgeContent["mediosDePago"][number]["valeEn"][number], string> = {
  sucursal: "en sucursal", envio: "con envío", tienda_online: "en la tienda online",
};

const rangesText = (ranges: DayRanges) => (ranges.length === 0 ? "cerrado" : ranges.map((r) => `de ${r.from} a ${r.to}`).join(" y "));
const addDays = (dayISO: string, n: number) => new Date(Date.parse(`${dayISO}T00:00:00.000Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** 1 = lunes … 7 = domingo. */
const weekday = (dayISO: string) => ((new Date(`${dayISO}T00:00:00.000Z`).getUTCDay() + 6) % 7) + 1;

type HoursDay = { ok: true; entry: RawEntry } | { ok: false; reason: "NO_ENTRY" | "OUT_OF_CALENDAR" | "HOLIDAY_WITHOUT_ROW" };

export function knowledgeSource(content: KnowledgeContent, version: number, calendar: HolidayCalendar = NATIONAL_CALENDAR): KnowledgeSource {
  const publicBranch = (branchId: string | null) =>
    branchId !== null && content.sucursales.some((s) => s.branchId === branchId && s.atiendePublico) ? branchId : null;

  const insurers: KnowledgeInsurer[] = content.obrasSociales.map((o) => {
    const kind = insurerKind(o);
    const loaded = [
      o.nombre,
      ...content.obrasSocialesAlias.filter((a) => a.obraSocialId === o.id).map((a) => a.alias),
      ...content.obrasSocialesSiaf.filter((a) => a.obraSocialId === o.id).map((a) => a.nombreSiaf),
    ];
    return { id: o.id, kind, status: o.estado, names: kind === "programa" ? [...new Set(loaded.flatMap(programNames))] : loaded };
  });

  /** Lo cargado a mano manda sobre lo que sale de las ventas. Sin fila: sin dato. */
  function insurerAtBranch(insurerId: string, branchId: string): InsurerAtBranch {
    if (publicBranch(branchId) === null) return "sin_dato";
    const manual = content.obrasSocialesManual.filter((r) => r.branchId === branchId && r.obraSocialId === insurerId);
    const rows = manual.length > 0 ? manual : content.obrasSocialesSiaf.filter((r) => r.branchId === branchId && r.obraSocialId === insurerId);
    if (rows.length === 0) return "sin_dato";
    return rows.every((r) => r.seTrabaja) ? "se_trabaja" : rows.some((r) => r.seTrabaja) ? "sin_dato" : "no_se_trabaja";
  }

  /** El horario de una sucursal en un día concreto: la fila de esa fecha en Feriados si hay, sea feriado o no; la del día de la semana si no. Un feriado sin fila no usa la del día. */
  function hoursOn(branchId: string, dayISO: string, label: string, day: { when: "today" | "tomorrow" | "next"; dayName: string }): HoursDay {
    if (!calendar.hasYear(Number(dayISO.slice(0, 4))) || calendar.isUncertain?.(dayISO)) return { ok: false, reason: "OUT_OF_CALENDAR" };
    const dia = weekday(dayISO);
    const ownRow = content.feriados.find((f) => f.fecha === dayISO && f.branchId === branchId);
    if (calendar.isHoliday(dayISO)) {
      const row = ownRow;
      if (!row) return { ok: false, reason: "HOLIDAY_WITHOUT_ROW" };
      return { ok: true, entry: { key: entryKey("feriados", row), typedKey: "", fields: { fecha: `${label}, feriado`, franjas: rangesText(row.franjas) }, optional: [], hours: { ...day, holiday: true, ranges: row.franjas } } };
    }
    if (ownRow) {
      // Con la fecha: "el jueves" solo parecería el horario de todos los jueves.
      const date = day.when === "next" ? dateSaid(dayISO) : null;
      const when = date === null ? label : `el ${day.dayName} ${date}`;
      return { ok: true, entry: { key: entryKey("feriados", ownRow), typedKey: "", fields: { fecha: `${when}, con horario especial`, franjas: rangesText(ownRow.franjas) }, optional: [], hours: { ...day, ...(date === null ? {} : { date }), holiday: false, special: true, ranges: ownRow.franjas } } };
    }
    const row = content.horarios.find((h) => h.branchId === branchId && h.dia === dia);
    if (!row) return { ok: false, reason: "NO_ENTRY" };
    return { ok: true, entry: { key: entryKey("horarios", row), typedKey: "", fields: { dia: label, franjas: rangesText(row.franjas) }, optional: [], hours: { ...day, holiday: false, ranges: row.franjas } } };
  }

  const label = (i: number, name: string) => (i === 0 ? `hoy, ${name}` : i === 1 ? `mañana, ${name}` : `el ${name} que viene`);

  function hours(branchId: string, at: Date): SelectResult {
    const today = arDayISO(at);
    const entries: RawEntry[] = [];
    for (let i = 0; i < HOURS_DAYS_AHEAD; i++) {
      const dayISO = addDays(today, i);
      const name = DAY_NAMES[weekday(dayISO) - 1];
      const r = hoursOn(branchId, dayISO, label(i, name), { when: i === 0 ? "today" : i === 1 ? "tomorrow" : "next", dayName: name });
      if (r.ok) { entries.push({ ...r.entry, day: { offset: i, date: dayISO, dayName: name, holiday: r.entry.hours?.holiday ?? false } }); continue; }
      // Hoy tiene que estar. De un día siguiente sin dato va una entrada que lo dice: si el modelo
      // la cita, la consulta es sobre ese día y el núcleo deriva. No se manda en su lugar la fila de otro día.
      if (i === 0) return r;
      entries.push({ key: `sin-dato/${branchId}/${dayISO}`, typedKey: "", fields: { dia: label(i, name), franjas: "sin dato" }, optional: [], noData: true, day: { offset: i, date: dayISO, dayName: name, holiday: r.reason === "HOLIDAY_WITHOUT_ROW" } });
    }
    return { ok: true, entries, writtenByCode: false };
  }

  function promotions(branchId: string, at: Date): SelectResult {
    const branch = content.promocionesPorSucursal.find((p) => p.branchId === branchId);
    if (!branch) return { ok: false, reason: "NO_ENTRY" };
    if (!branch.tienePromociones) {
      if (branch.texto === null) return { ok: false, reason: "NO_ENTRY" };
      return { ok: true, writtenByCode: true, entries: [{ key: entryKey("promocionesPorSucursal", branch), typedKey: "", fields: { texto: branch.texto }, optional: [] }] };
    }
    // Esto responde cuando el cliente pregunta por promociones. El ofrecimiento por iniciativa del
    // agente todavía no existe. REGLA PARA CUANDO SE IMPLEMENTE (Dirección y Supervisión, 11/12):
    //  - una sola oferta por conversación;
    //  - excepción: si el producto pedido tiene su promoción y otra promoción vigente lo lleva en
    //    "equivale a" (misma fórmula), pueden ir las dos en el mismo mensaje. Nunca más de dos: la
    //    del producto pedido y una equivalente;
    //  - las dos las elige el modelo por identificador y el texto lo arma el código. La segunda solo
    //    vale si su `equivaleA` incluye el producto de la primera: eso lo comprueba el código;
    //  - no se ofrece en un reclamo o una urgencia, no se repite si el cliente dijo que no, con
    //    medicamentos la equivalente es solo informativa y no se afirma stock;
    //  - el descuento por pago en efectivo no se suma a ninguna promoción: no se aclara al ofrecer,
    //    solo se responde si el cliente pregunta.
    const entries = activePromotions(content, at).map((p): RawEntry => ({
      key: entryKey("promociones", p), typedKey: p.id,
      fields: { producto: p.producto, oferta: p.oferta, canal: p.canal, condiciones: p.condiciones },
      related: p.equivaleA,
      // Si las condiciones nombran una obra social no llegan al modelo, pero la promoción se puede elegir igual.
      optional: ["condiciones"],
    }));
    return entries.length === 0 ? { ok: false, reason: "NO_ENTRY" } : { ok: true, entries, writtenByCode: true };
  }

  function select(topic: Topic, branchId: string | null, at: Date): SelectResult {
    const branch = publicBranch(branchId);
    const drafted = (entries: RawEntry[]): SelectResult => (entries.length === 0 ? { ok: false, reason: "NO_ENTRY" } : { ok: true, entries, writtenByCode: false });
    switch (topic) {
      case "horarios":
        return branch === null ? { ok: false, reason: "NO_BRANCH" } : hours(branch, at);
      case "promociones":
        if (branch !== null) return promotions(branch, at);
        // Sin sucursal (16/12): si todas las que atienden público tienen las de la cadena, la respuesta es la misma en cualquiera.
        return branchId === null && publicBranchIds.length > 0 && publicBranchIds.every((id) => content.promocionesPorSucursal.some((p) => p.branchId === id && p.tienePromociones))
          ? promotions(publicBranchIds[0], at) : { ok: false, reason: "NO_BRANCH" };
      case "servicios":
        if (branch === null) return { ok: false, reason: "NO_BRANCH" };
        return drafted(content.servicios.filter((r) => r.branchId === branch).map((r) => ({
          key: entryKey("servicios", r), typedKey: "",
          // Las condiciones de vacunas, inyecciones y toma de presión las agrega el código, tal cual (14/12): al modelo no le llegan.
          fields: { servicio: r.servicio, disponible: r.disponible ? "sí" : "no", diasHorarios: r.diasHorarios, condiciones: serviceKindOf(r.servicio) === null ? r.condiciones : null },
          optional: [],
        })));
      case "retiro": {
        // La fila de la sucursal, y si no la hay, la general. Sin sucursal, solo la general.
        // Sin sucursal, si alguna tiene su propia forma de retiro, la general puede no valer para esta.
        if (branch === null && content.retiro.some((r) => r.branchId !== "todas")) return { ok: false, reason: "NO_BRANCH" };
        const own = branch === null ? [] : content.retiro.filter((r) => r.branchId === branch);
        const rows = own.length > 0 ? own : content.retiro.filter((r) => r.branchId === "todas");
        return drafted(rows.map((r) => ({ key: entryKey("retiro", r), typedKey: "", fields: { texto: r.texto }, optional: [] })));
      }
      case "envios":
        return drafted(content.envios.filter((r) => r.regla === "informacion_general").map((r) => ({ key: entryKey("envios", r), typedKey: "", fields: { texto: r.texto }, optional: [] })));
      case "tienda_online":
        // La dirección del sitio es un link, y el WhatsApp y el correo de atención (con su horario)
        // son el contacto del negocio: los inserta el código, no van al modelo. Solo salen las filas de texto.
        // REQUISITO DE LA ETAPA 2 (Dirección, 07/12 y 08/12): insertar por código el link y el contacto. Sin eso, este tema no se habilita.
        return drafted(content.tiendaOnline.filter((r) => r.texto !== null).map((r) => ({ key: entryKey("tiendaOnline", r), typedKey: "", fields: { texto: r.texto }, optional: [] })));
      case "medios_de_pago":
        return drafted(content.mediosDePago.map((r) => ({
          key: entryKey("mediosDePago", r), typedKey: "",
          fields: { medio: r.medio, valeEn: r.valeEn.map((v) => VALE_EN[v]).join(", "), condiciones: r.condiciones },
          optional: [],
        })));
      // La dirección de un local la inserta el código y la respuesta sobre una obra social la arma el código.
      // El horario del chat lo arma el código con la hoja "Atención del Call Center" (callCenter), y la
      // dirección de una sucursal también la arma el código (branchAddress): ninguno pasa por acá.
      case "atencion_por_chat":
      case "sucursales":
      case "obras_sociales":
        return { ok: false, reason: "TOPIC_NOT_DRAFTED" };
    }
  }

  function approvedText(key: string, at: Date): string | null {
    const promotion = activePromotions(content, at).find((p) => entryKey("promociones", p) === key);
    if (promotion) return promotionOfferText(promotion, at);
    const branch = content.promocionesPorSucursal.find((p) => entryKey("promocionesPorSucursal", p) === key);
    return branch && !branch.tienePromociones ? branch.texto : null;
  }

  /** Minutos desde la medianoche de Argentina. */
  const minuteOfDay = (at: Date) => { const d = new Date(at.getTime() - 3 * 60 * 60 * 1000); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
  const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

  function stillHolds(keys: readonly string[], decidedAt: Date, now: Date): boolean {
    return keys.every((key) => {
      const section = key.split("/")[0];
      // Sigue vigente y dice lo mismo: al cambiar el mes, "Este mes" puede pasar a "Hasta el dd/mm".
      if (section === "promociones" || section === "promocionesPorSucursal") { const text = approvedText(key, now); return text !== null && text === approvedText(key, decidedAt); }
      if (section !== "horarios" && section !== "feriados") return true;
      // "Hoy" y "mañana" dejan de ser los mismos días.
      if (arDayISO(decidedAt) !== arDayISO(now)) return false;
      const row = section === "horarios" ? content.horarios.find((r) => entryKey("horarios", r) === key) : content.feriados.find((r) => entryKey("feriados", r) === key);
      if (!row) return false;
      // Una fila de otro día (la de mañana) no cambia con el reloj de hoy.
      const today = arDayISO(now);
      const isToday = "fecha" in row ? row.fecha === today : row.dia === weekday(today) && !calendar.isHoliday(today);
      if (!isToday) return true;
      // Pasó una apertura o un cierre: lo que se dijo abierto puede estar cerrado, y al revés.
      const from = minuteOfDay(decidedAt), to = minuteOfDay(now);
      return !row.franjas.some((r) => [toMinutes(r.from), toMinutes(r.to)].some((edge) => from < edge && edge <= to));
    });
  }

  const insurerDisplayName = (insurerId: string) => content.obrasSociales.find((o) => o.id === insurerId)?.nombre ?? null;
  const branchesAccepting = (insurerId: string) =>
    content.sucursales.filter((s) => s.atiendePublico && insurerAtBranch(insurerId, s.branchId) === "se_trabaja").map((s) => s.branchId).sort();
  const dispatch = dispatchBranchIds(content).filter((id) => publicBranch(id) !== null);

  const publicBranchIds = content.sucursales.filter((s) => s.atiendePublico).map((s) => s.branchId).sort();

  const allBranchIds = content.sucursales.map((s) => s.branchId).sort();

  const branchLocality = (branchId: string) => content.sucursales.find((s) => s.branchId === branchId)?.localidad ?? null;
  const branchPoint = (branchId: string): GeoPoint | null => {
    const row = content.sucursales.find((s) => s.branchId === branchId);
    return row && row.atiendePublico && row.latitud !== undefined && row.longitud !== undefined ? { lat: row.latitud, lng: row.longitud } : null;
  };
  const toNumber = (written: string) => Number(written.replace(",", "."));
  const deliveryZones = (): DeliveryZone[] => content.zonasEnvio.map((z) => ({
    name: z.zona, originBranchId: z.branchId, localities: [...z.localidades],
    fare: z.limiteKm !== null && z.importeHasta !== null && z.importeMas !== null ? { limitKm: toNumber(z.limiteKm), upTo: toNumber(z.importeHasta), beyond: toNumber(z.importeMas) } : null,
  }));
  const specialShippingDays = (): SpecialShippingDay[] => content.enviosDiasEspeciales.map((e) => ({ date: e.fecha, until: e.hasta })).sort((a, b) => (a.date < b.date ? -1 : 1));
  /** Los beneficios vigentes ese día, cada uno con sus filas. */
  const benefits = (at: Date): Benefit[] => {
    const today = arDayISO(at);
    const out = new Map<string, Benefit & { aliases: string[]; rows: Benefit["rows"][number][] }>();
    for (const r of content.beneficios) {
      if ((r.desde !== null && today < r.desde) || (r.hasta !== null && today > r.hasta)) continue;
      const key = normalizeName(r.beneficio);
      const b = out.get(key) ?? { name: r.beneficio, aliases: [], insurerId: r.obraSocialId, days: [...r.dias], places: [...r.valeEn], adds: [...r.seSumaA], notAdds: [...r.noSeSumaA], until: r.hasta, rows: [] };
      for (const alias of r.alias) if (!b.aliases.includes(alias)) b.aliases.push(alias);
      b.rows.push({ category: r.rubro, percent: r.porcentaje, amount: r.importe, excludes: [...r.noIncluye], minimum: r.minimo, onePerPurchase: r.unoPorCompra, branchIds: [...r.sucursales] });
      out.set(key, b);
    }
    return [...out.values()];
  };
  /** El margen de duda de la hoja Envíos; sin la regla, el de siempre. */
  const deliveryDoubtKm = (): number => {
    const written = content.envios.find((e) => e.regla === "margen_de_duda_km")?.valor ?? null;
    const n = written === null ? NaN : toNumber(written);
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DOUBT_KM;
  };
  const branchNeighborhoods = (branchId: string) => [...(content.sucursales.find((s) => s.branchId === branchId)?.barriosCercanos ?? [])];

  const branchAddress = (branchId: string) => {
    const row = content.sucursales.find((s) => s.branchId === branchId && s.atiendePublico);
    return row && row.direccion !== null && row.direccion.trim() !== "" ? { address: row.direccion, locality: row.localidad } : null;
  };
  /**
   * El horario del Call Center desde ese momento. Un feriado usa la fila de los feriados. Un día
   * sin fila, o de una fecha que el calendario no puede asegurar, va sin dato: no se completa.
   */
  function callCenter(at: Date): { days: CallCenterDay[]; week: CallCenterWeekRow[]; time: string } | null {
    if (content.atencionCallCenter.length === 0) return null;
    const today = arDayISO(at);
    const row = (dia: number) => content.atencionCallCenter.find((r) => r.dia === dia)?.franjas ?? null;
    const days = Array.from({ length: HOURS_DAYS_AHEAD }, (_, offset): CallCenterDay => {
      const date = addDays(today, offset);
      const known = calendar.hasYear(Number(date.slice(0, 4))) && !calendar.isUncertain?.(date);
      const holiday = known && calendar.isHoliday(date);
      return { offset, date, dayName: DAY_NAMES[weekday(date) - 1], holiday, ranges: !known ? null : row(holiday ? HOLIDAY_ROW : weekday(date)) };
    });
    // Argentina no cambia la hora: siempre tres horas menos que UTC.
    const time = new Date(at.getTime() - 3 * 3_600_000).toISOString().slice(11, 16);
    return { days, week: content.atencionCallCenter.map((r) => ({ dia: r.dia, ranges: r.franjas })), time };
  }
  const wordsOf = (text: string) => normalizeName(text).split(" ").filter(Boolean);
  /**
   * La aclaración cargada para ese producto. Una fila vale si todas las palabras de alguna de sus
   * formas están, enteras, en el producto. Si valen varias, gana la más específica (más palabras
   * y, a igualdad, más larga); si siguen iguales, la primera de la hoja.
   */
  function productClarification(product: string) {
    const have = new Set(wordsOf(product));
    let best: { row: KnowledgeContent["aclaracionesProductos"][number]; words: number; chars: number } | null = null;
    for (const row of content.aclaracionesProductos) {
      for (const form of row.producto) {
        const wanted = wordsOf(form);
        if (wanted.length === 0 || !wanted.every((w) => have.has(w))) continue;
        const chars = wanted.join(" ").length;
        if (best === null || wanted.length > best.words || (wanted.length === best.words && chars > best.chars)) best = { row, words: wanted.length, chars };
      }
    }
    if (best === null) return null;
    const { row } = best;
    return {
      key: entryKey("aclaracionesProductos", row), product: row.producto[0],
      questions: [{ ask: row.pregunta, options: [...row.opciones] }, ...(row.pregunta2 === null ? [] : [{ ask: row.pregunta2, options: [...row.opciones2] }])],
    };
  }
  /** La promoción vigente de ese producto con esa opción, para un pedido por chat (sucursales). Con más de una, ninguna: no se elige. */
  function optionPromotion(product: string, option: string, at: Date, branchId: string | null = null) {
    // La sucursal elegida dice que no tiene las promociones de la cadena: no se nombra.
    if (branchId !== null && content.promocionesPorSucursal.some((p) => p.branchId === branchId && !p.tienePromociones)) return null;
    const wanted = new Set([...wordsOf(product), ...wordsOf(option)]);
    const found = activePromotions(content, at).filter((p) => {
      const have = new Set(wordsOf(p.producto));
      // Ese producto con esa opción, ni una palabra más (otra variante es otro producto). Con condiciones no se nombra: la pregunta no las puede decir.
      return p.canal !== "online" && p.condiciones === null && wanted.size > 0 && have.size === wanted.size && [...wanted].every((w) => have.has(w));
    });
    return found.length === 1 ? { key: entryKey("promociones", found[0]), ...promotionParts(found[0], at) } : null;
  }
  const paymentMethods = (mode: "pickup" | "delivery") => content.mediosDePago.filter((m) => m.valeEn.includes(mode === "pickup" ? "sucursal" : "envio")).map((m) => m.medio);
  const insurerAsksToken = (insurerId: string) => content.obrasSociales.some((o) => o.id === insurerId && o.pideToken === true);
  const orderHours = (branchId: string) => content.horarioPedidos.find((r) => r.branchId === branchId)?.franjas ?? null;
  /** Las sucursales que atienden público y están abiertas en ese momento, con la hora hasta la que atienden. Una sin dato para hoy no figura. */
  function openBranchesNow(at: Date): Array<{ id: string; until: string }> {
    const today = arDayISO(at);
    const time = new Date(at.getTime() - 3 * 3_600_000).toISOString().slice(11, 16);
    return publicBranchIds.flatMap((id) => {
      const day = hoursOn(id, today, "", { when: "today", dayName: DAY_NAMES[weekday(today) - 1] });
      const range = day.ok ? (day.entry.hours?.ranges ?? []).find((r) => r.from <= time && time < r.to) : undefined;
      return range ? [{ id, until: range.to }] : [];
    });
  }

  const services = (): ServiceRow[] => content.servicios.filter((r) => publicBranch(r.branchId) !== null).map((r) => ({
    key: entryKey("servicios", r), branchId: r.branchId, service: r.servicio, available: r.disponible, conditions: r.condiciones, alternativeBranchId: r.sucursalAlternativa ?? null, ownSchedule: isOwnSchedule(r.diasHorarios),
  }));
  function hoursToday(branchId: string, at: Date) {
    const today = arDayISO(at);
    const r = hoursOn(branchId, today, "", { when: "today", dayName: DAY_NAMES[weekday(today) - 1] });
    return r.ok && r.entry.hours ? { key: r.entry.key, day: r.entry.hours } : null;
  }

  function rangesOn(branchId: string, date: string) {
    const r = publicBranch(branchId) === null ? null : hoursOn(branchId, date, "", { when: "next", dayName: DAY_NAMES[weekday(date) - 1] });
    return r !== null && r.ok && r.entry.hours ? { key: r.entry.key, ranges: r.entry.hours.ranges } : null;
  }

  /** Un feriado figura aunque su fecha no esté confirmada: de ese día `rangesOn` no da nada, y no se contesta con el siguiente. */
  function daysAhead(at: Date) {
    const today = arDayISO(at);
    return Array.from({ length: DAYS_ANSWERED + 1 }, (_, offset) => { const date = addDays(today, offset); return { offset, date, dayName: DAY_NAMES[weekday(date) - 1], holiday: calendar.isHoliday(date) }; });
  }

  return { version, services, hoursToday, rangesOn, daysAhead, insurers, insurerAtBranch, insurerDisplayName, branchesAccepting, allBranchIds, publicBranchIds, branchLocality, branchNeighborhoods, branchPoint, deliveryZones, specialShippingDays, benefits, deliveryDoubtKm, branchAddress, callCenter, orderHours, openBranchesNow, insurerAsksToken, productClarification, optionPromotion, paymentMethods, dispatchBranchIds: dispatch, select, approvedText, joinApproved: joinOfferTexts, stillHolds };
}
