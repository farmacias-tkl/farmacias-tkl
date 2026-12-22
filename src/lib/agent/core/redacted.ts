/**
 * Modo redactado (Dirección, 17/12): una consulta informativa se contesta en un solo mensaje, que
 * redacta el modelo con los datos que le pasa el código.
 *
 *   1. Entender (modelo): de qué son las consultas y qué sucursal, días y servicios nombran, eligiendo
 *      de listas cerradas. Con eso corren, sin cambios, las compuertas y los asuntos de una persona.
 *   2. Elegir los datos (código): solo los de esa consulta, esa sucursal y ese día. Nunca la planilla.
 *   3. Redactar (modelo): oraciones, cada una con los datos que usa.
 *   4. Comprobar (código): cada oración contra sus datos (facts.ts), y una segunda lectura.
 *   5. Lo que no se puede contestar lo cierra el código (redacted-closing.ts).
 *
 * Si algo no coincide no se manda nada: pasa a una persona, con el aviso de siempre. Sin reintento.
 * Este archivo lo llama decide.ts, después de las compuertas y de lo que resuelve una persona.
 */
import { asksAddress, asksSeveralBranches, addressWithTown } from "./branch-address";
import { askedDays, asksOtherWeek, resolveDays, type KnownDay } from "./asked-day";
import { branchesAsSentences, joinNames, othersInZone } from "./branch-list";
import type { KnownBranch } from "./branch-question";
import { chatDayText, chatWeekText } from "./call-center-hours";
import type { ServiceOption } from "./choices";
import type { Decision, DecisionReason } from "./decide";
import { MAX_REDACTED_CHARS, checkComposed, type ComposedCheck, type Fact, type RedactedRule } from "./facts";
import { finalCheck, leakCodes } from "./final-check";
import { openBranchesOn } from "./open-branches";
import { branchLabel, dateSaid, hoursText, hoursWeekText, openElsewhereText, rangesSaid, type HoursDay } from "./hours-text";
import { specialShippingText } from "./special-shipping";
import { insurerTexts, isPlainName, type InsurerOutcome } from "./insurer-reply";
import {
  MAX_QUERIES, QUERY_KINDS, TOPICS, type ComposeFact, type ComposeInput, type ComposeOutput, type KnowledgeSource, type ModelEntry, type ModelFailure, type QueryKind, type RawEntry, type SelectFailure, type Topic,
  type UnderstoodQuery,
} from "./model";
import { filterKnowledgeText, type PiiFilterConfig, type SafeText } from "./pii-filter";
import { INSURER_DENIAL, MAX_DRAFT_CHARS, MAX_REPLY_CHARS } from "./post-rules";
import { relevantPromotions } from "./promo-relevance";
import { PRICE_ASK_TEXT } from "./price-inquiry";
import { answerWhen, closingText } from "./redacted-closing";
import { serviceAnswer, serviceKindOf, servicesOf } from "./service-flow";
import { DEFAULT_SHIPPING_ZONES } from "./shipping";

/** Cuántas sucursales de una zona entran en una respuesta con el dato de cada una. Con más, se pregunta cuál. */
const MAX_PLACES = 3;
const MAX_DAYS = 3;
/** Los días que el modelo puede elegir uno por uno. */
const DAYS_LISTED = 7;
const MAX_PROMOS = 3;
/** Cuántas promociones se le pasan al modelo, si el cliente no nombró un producto. */
const MAX_PROMOS_SENT = 40;

export { PRICE_ASK_TEXT };
/** Habla de un precio: "quiero saber un precio" no es un pedido. */
const SAYS_PRICE = /(?<!\p{L})(?:precios?|cu[aá]nto\s+(?:me\s+)?(?:sale|salen|cuesta|cuestan|est[aá]|vale|valen)|presupuesto|cotizaci[oó]n)(?!\p{L})/iu;
export const asksPrice = (text: string): boolean => SAYS_PRICE.test(text);

const WEEKDAY_NAMES = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
/** Los días que puede elegir el modelo: los siete que vienen, la semana, un feriado y otro. */
export function dayOptions(now: Date): Array<{ id: string; name: string }> {
  const today = new Date(now.getTime() - 3 * 3_600_000).getUTCDay();
  const name = (i: number) => WEEKDAY_NAMES[(today + i) % 7];
  return [
    ...Array.from({ length: DAYS_LISTED }, (_, i) => ({ id: `dia_${i}`, name: i === 0 ? `hoy (${name(0)})` : i === 1 ? `mañana (${name(1)})` : `el ${name(i)}` })),
    { id: "semana", name: "toda la semana, o de lunes a viernes" }, { id: "feriado", name: "un feriado" }, { id: "otro", name: "otro día o una fecha más adelante" },
  ];
}

export interface Query { kind: QueryKind; place: string | null; days: string[]; services: string[]; product: boolean }

/** Lo que entendió el modelo, comprobado contra las listas. `null`: no es una salida válida. Una opción que no existe se ignora. */
export function readQueries(value: unknown, options: { places: readonly string[]; days: readonly string[]; services: readonly string[] }): Query[] | null {
  if (!Array.isArray(value)) return null;
  const out: Query[] = [];
  const list = (v: unknown, known: readonly string[]) => (Array.isArray(v) ? known.filter((id) => v.includes(id)) : []);
  for (const q of value as Array<Partial<UnderstoodQuery> | null>) {
    if (q === null || typeof q !== "object" || !(QUERY_KINDS as readonly unknown[]).includes(q.kind)) return null;
    out.push({
      kind: q.kind as QueryKind, place: typeof q.place === "string" && options.places.includes(q.place) ? q.place : null,
      days: list(q.days, options.days), services: list(q.services, options.services), product: q.product === true,
    });
  }
  return out;
}

export interface RedactedContext {
  base: Decision;
  known: Partial<Decision>;
  needsHuman: boolean;
  now: Date;
  knowledge: KnowledgeSource;
  branches: readonly KnownBranch[];
  branchNames: Readonly<Record<string, string>>;
  filterConfig: PiiFilterConfig;
  queries: readonly Query[];
  /** El modelo encontró más consultas de las que entran. */
  more: boolean;
  /** Lo que está sin contestar, como lo escribió el cliente. */
  text: string;
  /** Pregunta qué sucursales abren un día, y no por una (open-branches.ts). */
  whichOpen: boolean;
  /** Alguna parte la escribió otro día. */
  otherDay: boolean;
  /** Qué sucursales valen para esa consulta: una, varias de una zona, o ninguna. */
  placeOf(query: Query): readonly string[];
  services: readonly ServiceOption[];
  /** Las obras sociales y los programas por los que pregunta, y qué se puede decir de cada uno. */
  insurers: readonly string[];
  insurerAt(id: string, places: readonly string[]): InsurerOutcome;
  /** El plan anticonceptivos con que consulta, si es ese: su envío dentro de CABA es sin cargo. */
  plan: string | null;
  /** El costo del envío lo calcula el código: el cierre pide la calle y la altura. */
  fareByCode?: boolean;
  /** El cálculo del costo está habilitado (la configuración y las zonas), haya o no servicio de mapas en este turno. */
  faresOn?: boolean;
  /** Ya se le preguntó de qué producto quiere el precio. */
  priceAsked: boolean;
  compose(input: Omit<ComposeInput, "messages">): Promise<{ ok: true; value: ComposeOutput } | { ok: false; failure: ModelFailure }>;
  verify(text: SafeText, entries: ModelEntry[]): Promise<{ ok: true; value: { supported?: unknown } } | { ok: false; failure: ModelFailure }>;
  failureReason: Readonly<Record<ModelFailure, DecisionReason>>;
  /** La pregunta por la sucursal, si todavía se puede hacer. `zone`: entre esas. */
  askBranch(topic: Topic, zone: readonly string[]): Decision | null;
  askServiceBranch(): Decision | null;
  /** Los beneficios que nombra el cliente (hoja "Descuentos y beneficios"), con el texto ya armado por el código. */
  benefits?: ReadonlyArray<{ text: string; insurerId: string | null }>;
  /** La pregunta por la zona del envío, para contestar por una obra social. `null`: ya se hizo, o el modo no deja. */
  askZone(text: string): Decision | null;
  /** Qué deja hacer el modo con esos temas. `null`: el agente está apagado. "derive": alguno no está habilitado y, con conversaciones reales, pasa entero a una persona (22/12). */
  allowed(topics: readonly Topic[]): "reply" | "suggest" | "derive" | null;
  derive(reason: DecisionReason, extra?: Partial<Decision>): Decision;
  withIdentity(text: string): string;
  mentionsContact(text: string): boolean;
}

/** Lo que hace falta recordar de una respuesta redactada para revalidarla antes de mandarla. */
export interface RedactedInfo {
  queries: QueryKind[]; topics: Topic[]; pending: QueryKind[]; closing: string;
  /** El plan anticonceptivos, si el cierre lo nombra. */
  plan?: string;
  /**
   * Con el costo del envío pendiente, cómo se armó el cierre: `on`, si el cálculo del costo estaba habilitado (la configuración y las zonas);
   * `byCode`, si el cierre pide la calle para calcularlo. Antes de enviar tiene que seguir igual (revisión de Codex).
   */
  fare?: { on: boolean; byCode: boolean };
}

const isTopic = (kind: QueryKind): kind is Topic => (TOPICS as readonly string[]).includes(kind);
/** De qué tema es lo que no es un tema: hace falta para el permiso. */
const topicOf = (kind: QueryKind): Topic | null => (isTopic(kind) ? kind : kind === "costo_envio" || kind === "plazo_envio" ? "envios" : null);
type HoursEntry = RawEntry & { hours: HoursDay; day: KnownDay };
interface NewFact extends Omit<Fact, "id" | "query" | "marks" | "data"> {
  data: (mark: string) => Record<string, string>;
  /** El valor de la marca del dato. Sin él, no lleva. */
  value?: { text: string; review?: string };
  /** Otras marcas del mismo dato: "{o1_donde}". */
  more?: Record<string, string>;
}

/** Corta el armado con una decisión: no hay nada que redactar. */
class Stop extends Error { constructor(readonly decision: Decision) { super("stop"); } }

export async function redactedReply(c: RedactedContext): Promise<Decision> {
  try { return await reply(c); } catch (e) { if (e instanceof Stop) return e.decision; throw e; }
}

async function reply(c: RedactedContext): Promise<Decision> {
  const { knowledge, now } = c;
  // El costo del envío no se dice: se contesta a dónde se llega, y el costo lo cierra el código.
  const read: Query[] = c.queries.slice(0, MAX_QUERIES).map((q) => ({ ...q }));
  // "¿Qué sucursales abren el 25?" es de horarios, aunque la haya leído como una consulta por las sucursales.
  const asked = !c.whichOpen ? read : read.some((q) => q.kind === "horarios") ? read.filter((q) => q.kind !== "sucursales") : read.map((q) => (q.kind === "sucursales" ? { ...q, kind: "horarios" as const } : q));
  const ownQueries = asked.length;
  if (asked.some((q) => q.kind === "costo_envio") && !asked.some((q) => q.kind === "envios")) asked.push({ kind: "envios", place: null, days: [], services: [], product: false });
  // Un beneficio nombrado (17/12): su texto va entero, con la consulta por promociones; si el modelo no leyó una, se agrega. Con un producto en la
  // consulta no va: no se confirma un beneficio para una compra. El que está cargado como obra social, y se pregunta por ella, va con esa consulta.
  const viaInsurer = (insurerId: string | null) => insurerId !== null && c.insurers.includes(insurerId) && asked.some((q) => q.kind === "obras_sociales");
  const benefits = asked.some((q) => q.product) ? [] : (c.benefits ?? []).filter((b) => !viaInsurer(b.insurerId)).map((b) => b.text);
  if (benefits.length > 0 && !asked.some((q) => q.kind === "promociones")) asked.push({ kind: "promociones", place: null, days: [], services: [], product: false });
  let benefitsSaid = false;
  const kinds = asked.map((q) => q.kind);
  const literal = readLiteralDays(c.text, daysAhead(knowledge, c.branches, now));
  const ownDays = asked.some((q) => q.kind === "horarios" || q.kind === "envios" || q.kind === "atencion_por_chat");
  // Un servicio, solo si pregunta por un día: lo dijo el modelo, o está escrito y no hay otra consulta de la que pueda ser.
  const serviceDay = (q: Query) => q.kind === "servicios" && (q.days.length > 0 || (literal.length > 0 && !ownDays));
  const topics = [...new Set(asked.flatMap((q) => [topicOf(q.kind) ?? [], serviceDay(q) ? ["horarios" as const] : []].flat()))];
  const info = (pending: QueryKind[] = [], closing = ""): { redacted: RedactedInfo } => ({ redacted: { queries: kinds, topics, pending, closing, ...(c.plan !== null && pending.includes("costo_envio") ? { plan: c.plan } : {}),
    ...(pending.includes("costo_envio") ? { fare: { on: c.faresOn === true, byCode: c.fareByCode === true } } : {}) } });
  const known: Partial<Decision> = { ...c.known, ...info() };
  const derive = (reason: DecisionReason, extra: Partial<Decision> = {}) => c.derive(reason, { ...known, ...extra });
  /** Los textos del modelo que no pasaron una regla. Con el primero se le pide que redacte de nuevo, una vez (17/12, caso 5). */
  const rejections: Array<{ rule: RedactedRule; sentence: string | null }> = [];
  let retried = false;
  const checkedBy = (v: Pick<Decision["verification"], "failedRule" | "secondReading">): Decision["verification"] => ({ ...v, ...(rejections.length > 0 ? { rejections: [...rejections], retried } : {}) });
  /** Lo rechazado queda anotado para Probar solo si se puede mostrar: sin forma de dato, sin nada que frene el filtro y sin el nombre del contacto. */
  const shown = (sentence: string | null): string | null => (sentence !== null && sentence.length <= MAX_REPLY_CHARS && leakCodes(sentence).length === 0 && filterKnowledgeText(sentence, c.filterConfig).ok && !c.mentionsContact(sentence) ? sentence : null);
  const rejected = (failedRule: RedactedRule, secondReading: Decision["verification"]["secondReading"] = "not_run") => derive("DRAFT_REJECTED", { verification: checkedBy({ failedRule, secondReading }) });
  const action = c.allowed(topics);
  if (action === null) return { ...c.base, ...known, action: "silent", reason: "MODE_OFF", gate: 1 };
  // Un tema apagado, solo o junto a uno habilitado (22/12): no se contesta la mitad ni se redacta nada. Una persona ve la consulta entera.
  if (action === "derive") return derive("TOPIC_NOT_DRAFTED");

  // Los días que escribió el cliente los lee también el código: si el modelo entendió otros, no se contesta.
  const dated = asked.filter((q) => q.kind === "horarios" || q.kind === "envios" || q.kind === "atencion_por_chat" || serviceDay(q));
  if (dated.length > 0 && c.otherDay) return derive("DAY_CHANGED");
  const calendar = daysAhead(knowledge, c.branches, now);
  const holiday = calendar.find((d) => d.holiday);
  // De un día a más de una semana el modelo solo puede decir "otro", o "un feriado": cuál es lo dice la fecha que está escrita (17/12).
  const saysHoliday = askedDays(c.text)?.some((d) => d.kind === "holiday") ?? false;
  const dayOf = (id: string) => calendar.find((d) => id === `dia_${d.offset}`);
  const further = literal.filter((id) => (dayOf(id)?.offset ?? 0) >= DAYS_LISTED);
  const furtherHolidays = further.filter((id) => dayOf(id)?.holiday);
  for (const q of dated) q.days = q.days.flatMap((id) => (id === "otro" && further.length > 0 ? further : id === "feriado" && !saysHoliday && furtherHolidays.length > 0 ? furtherHolidays : [id]));
  for (const q of dated) q.days = [...new Set(q.days.map((id) => (id === "feriado" && holiday !== undefined ? `dia_${holiday.offset}` : id)))];
  if (literal.length > 0 && dated.length > 0) {
    const understood = new Set(dated.flatMap((q) => q.days));
    if (understood.size === 0 && dated.length === 1) dated[0].days = literal;
    else if (!literal.every((id) => understood.has(id))) return rejected("DAY_CONFLICT");
  }

  const facts: Fact[] = [];
  /** Lo que se sabe de entrada que contesta una persona, además de lo que quede sin contestar. */
  const extra: QueryKind[] = c.more ? ["otra"] : [];
  let question: Decision | null = null;
  const ask = (topic: Topic, zone: readonly string[], service = false) => { question ??= (service && asked.length === 1 && zone.length === 0 ? c.askServiceBranch() : null) ?? c.askBranch(topic, zone); };
  const add = (query: number, letter: string, fact: NewFact) => {
    const id = `${letter}${facts.filter((f) => f.id.startsWith(letter)).length + 1}`;
    const { data, value, more, ...rest } = fact;
    facts.push({ ...rest, id, query, data: data(`{${id}}`), marks: { ...(value === undefined ? {} : { [id]: value }), ...Object.fromEntries(Object.entries(more ?? {}).map(([name, text]) => [`${id}_${name}`, { text }])) } });
  };
  /** Un texto que el código escribe entero. */
  const whole = (n: number, text: string, usedKeys: readonly string[], usedBranchIds: readonly string[] = [], all = false) =>
    add(n, "f", { kind: "frase", status: null, required: true, whole: true, data: (m) => ({ texto: m }), value: { text }, usedKeys, usedBranchIds, all });
  const nameOf = (id: string) => { const name = Object.hasOwn(c.branchNames, id) ? String(c.branchNames[id]) : ""; return isPlainName(name) ? name : null; };
  /** Una sucursal por dato: las de esa consulta, si son pocas. Si no, hay que preguntar cuál. */
  const places = (q: Query, topic: Topic, service = false): string[] => {
    const ids = [...c.placeOf(q)];
    if (ids.length > 0 && ids.length <= MAX_PLACES) return ids;
    ask(topic, ids, service);
    return [];
  };
  /** Las filas de texto de un tema: el modelo las puede decir con otras palabras. */
  const rowsOf = (topic: Topic, at: string | null, n: number) => {
    const selected = knowledge.select(topic, at, now);
    if (!selected.ok) return;
    for (const e of selected.entries) {
      add(n, "t", { kind: "texto", status: null, required: false, data: () => Object.fromEntries(Object.entries(e.fields).flatMap(([name, value]) => (value === null ? [] : [[name, value]]))), usedKeys: [e.key], usedBranchIds: [] });
    }
  };
  /** De un día que no abre, las de la misma zona que sí (16/12). */
  const elsewhere = (id: string, date: string, time: string | null): { text: string; keys: string[]; ids: string[] } | null => {
    const near = othersInZone(id, c.branches);
    if (near === null) return null;
    const open = near.others.flatMap((o) => {
      const found = knowledge.rangesOn?.(o.id, date) ?? null;
      return found === null || found.ranges.length === 0 || (time !== null && found.ranges.every((r) => r.to <= time)) ? [] : [{ ...o, ...found }];
    });
    const text = openElsewhereText(near.zone, open);
    return text === null ? null : { text, keys: open.map((o) => o.key), ids: open.map((o) => o.id) };
  };
  const addHours = (n: number, id: string, name: string, { key, hours, day }: HoursEntry) => {
    const opens = hours.ranges.length > 0;
    const said = hours.when === "today" ? "hoy" : hours.when === "tomorrow" ? "mañana" : `el ${hours.dayName}`;
    const time = new Date(now.getTime() - 3 * 3_600_000).toISOString().slice(11, 16);
    const openNow = hours.when !== "today" ? null : hours.ranges.some((r) => r.from <= time && time < r.to);
    const near = opens ? null : elsewhere(id, day.date, hours.when === "today" ? time : null);
    add(n, "h", {
      kind: "horario", status: opens, required: true, branchId: id, label: branchLabel(name), openNow,
      data: (m) => ({
        sucursal: branchLabel(name), dia: `${said}${hours.holiday ? ", feriado" : ""}`, ...(opens ? { abre: m } : { estado: "no abre" }),
        ...(openNow === null || !opens ? {} : { en_este_momento: openNow ? "abierta" : "cerrada" }),
      }),
      ...(opens ? { value: { text: rangesSaid(hours.ranges) } } : {}),
      day: { said, words: hours.when === "today" ? ["hoy", hours.dayName] : hours.when === "tomorrow" ? ["mañana", hours.dayName] : [hours.dayName] },
      ...(near === null ? {} : { tail: near.text }), usedKeys: [key, ...(near?.keys ?? [])], usedBranchIds: [id, ...(near?.ids ?? [])],
    });
  };

  /** Un día que se dice con su fecha ("el viernes 25 de diciembre, feriado"): la oración la escribe el código. */
  const addDatedDay = (n: number, id: string, name: string, day: KnownDay): boolean => {
    const found = knowledge.rangesOn?.(id, day.date) ?? null;
    if (found === null) return false;
    const near = found.ranges.length > 0 ? null : elsewhere(id, day.date, null);
    const text = hoursText({ when: "next", dayName: day.dayName, holiday: day.holiday, ranges: found.ranges, date: dateSaid(day.date) }, name);
    whole(n, near === null ? text : `${text} ${near.text}`, [found.key, ...(near?.keys ?? [])], [id, ...(near?.ids ?? [])]);
    return true;
  };

  /** El horario de esa sucursal para los días que pregunta. `false`: de alguno no hay dato, o son demasiados. */
  const addDays = (q: Query, n: number, id: string, name: string): boolean => {
    const selected = knowledge.select("horarios", id, now);
    if (!selected.ok) return false;
    const days = selected.entries.filter((e): e is HoursEntry => e.hours !== undefined && e.day !== undefined);
    if (q.days.includes("semana")) {
      const week = hoursWeekText(days.map((d) => d.hours), name);
      if (week !== null) whole(n, week, days.map((d) => d.key), [id]);
      return week !== null;
    }
    const wanted = q.days.length === 0 ? ["dia_0"] : q.days;
    const found = wanted.flatMap((day) => dayOf(day) ?? []);
    if (found.length !== wanted.length || found.length > MAX_DAYS) return false;
    const entry = (d: KnownDay) => days.find((e) => e.day.offset === d.offset);
    // Con su fecha: los que están a más de una semana, "el feriado", que hay que decir cuál es, y un día con horario especial.
    const withDate = (d: KnownDay) => d.offset >= DAYS_LISTED || (d.offset > 1 && ((d.holiday && saysHoliday) || entry(d)?.hours.special === true));
    if (found.some((d) => (withDate(d) ? (knowledge.rangesOn?.(id, d.date) ?? null) === null : entry(d) === undefined))) return false;
    for (const d of found) { if (withDate(d)) addDatedDay(n, id, name, d); else addHours(n, id, name, entry(d) as HoursEntry); }
    return true;
  };

  const build: Record<Topic, (q: Query, n: number) => void> = {
    horarios: (q, n) => {
      // Cuáles abren ese día (17/12): se listan, sin preguntar por cuál. Si de alguna no hay dato, no se contesta.
      if (c.whichOpen) {
        const days = (q.days.length === 0 ? ["dia_0"] : q.days).map(dayOf);
        const open = days.map((d) => (d === undefined ? null : openBranchesOn(d, { knowledge, branches: c.branches, branchNames: c.branchNames, now })));
        if (open.length > MAX_DAYS || open.some((o) => o === null)) return;
        for (const o of open) if (o !== null) whole(n, o.text, o.keys, o.branchIds, true);
        return;
      }
      for (const id of places(q, "horarios")) {
        const name = nameOf(id);
        // Si de algún día no hay dato, no se contesta con los demás.
        if (name !== null) addDays(q, n, id, name);
      }
    },
    sucursales: (q, n) => {
      // Sin una sucursal, si pregunta por la dirección de una hay que saber cuál; si no, van todas.
      if (c.placeOf(q).length === 0 && (!asksAddress(c.text) || asksSeveralBranches(c.text))) {
        if (c.branches.length > 0) whole(n, branchesAsSentences(c.branches.map((b) => ({ id: b.id, name: b.name, locality: b.locality }))), [], c.branches.map((b) => b.id), true);
        return;
      }
      for (const id of places(q, "sucursales")) {
        const name = nameOf(id), address = knowledge.branchAddress?.(id) ?? null;
        if (name === null || address === null) continue;
        add(n, "d", {
          kind: "direccion", status: true, required: true, branchId: id, label: branchLabel(name), data: (m) => ({ sucursal: branchLabel(name), direccion: m }),
          value: { text: addressWithTown(address.address, address.locality), review: "la dirección cargada" }, usedKeys: [`sucursales/${id}`], usedBranchIds: [id],
        });
      }
    },
    obras_sociales: (q, n) => {
      const ids = c.placeOf(q);
      const own = ids.length === 1 ? nameOf(ids[0]) : null;
      for (const insurer of c.insurers) {
        const outcome = c.insurerAt(insurer, ids);
        if (!outcome.ok) throw new Stop(derive(outcome.reason, { gate: 15, topic: "obras_sociales" }));
        // Depende de a qué zona va el envío: se le pregunta, una vez, y se contesta después.
        if (outcome.template === "INSURER_ASK_ZONE") {
          const zoneQuestion = c.askZone(outcome.text);
          if (zoneQuestion === null) throw new Stop(derive("INSURER_NO_DATA", { gate: 15, topic: "obras_sociales" }));
          question ??= zoneQuestion;
          continue;
        }
        const name = knowledge.insurerDisplayName(insurer) ?? "";
        const start = `Sí, trabajamos con ${name} `;
        // La consulta por una que se trabaja se redacta. Los demás textos (un retiro, un envío, un programa, otra sucursal) son los aprobados, enteros.
        const where = outcome.template !== "INSURER_ACCEPTED_CHAIN" ? null
          : own !== null && outcome.named.includes(ids[0]) ? `en ${branchLabel(own)}`
          : outcome.text === insurerTexts.allBranches(name) ? "en todas nuestras sucursales"
          : outcome.text.startsWith(start) ? outcome.text.slice(start.length, -1) : null;
        if (where === null) { whole(n, outcome.text, [], outcome.named, outcome.all); continue; }
        add(n, "o", {
          kind: "obra_social", status: true, required: true, ...(own === null ? {} : { branchId: ids[0], label: branchLabel(own) }),
          data: (m) => ({ cual: m, donde: m.replace("}", "_donde}"), estado: "se trabaja" }), value: { text: name, review: "la que consultó" }, more: { donde: where },
          usedKeys: [], usedBranchIds: own === null ? outcome.named : [ids[0]], all: own === null && outcome.all,
        });
      }
    },
    servicios: (q, n) => {
      const options = c.services.filter((o) => q.services.includes(o.id));
      if (options.length === 0) return;
      const rows = knowledge.services?.() ?? [];
      const serviceKinds = [...new Set(options.flatMap((o) => [...o.kinds]))];
      for (const id of places(q, "servicios", options.every((o) => o.kinds.length > 0))) {
        const name = nameOf(id);
        if (name === null) continue;
        const label = branchLabel(name);
        // Pregunta por un día: el servicio se contesta junto con si la sucursal abre ese día, o no se contesta.
        if (q.days.length > 0) {
          const offered = rows.filter((r) => r.branchId === id && r.available && options.some((o) => (o.kinds.length > 0 ? o.kinds.some((kind) => kind === serviceKindOf(r.service)) : r.service === o.name)));
          // Con días propios, el horario de la sucursal no lo contesta.
          if (offered.some((r) => r.ownSchedule)) continue;
          const told = asked.some((o) => o.kind === "horarios" && q.days.every((d) => o.days.includes(d)) && c.placeOf(o).includes(id));
          if (offered.length > 0 && !told && !addDays(q, n, id, name)) continue;
        }
        for (const kind of serviceKinds) {
          const services = servicesOf([kind], rows);
          const row = services?.[0].rows.find((r) => r.branchId === id);
          if (services === null || row === undefined) continue;
          const answer = serviceAnswer({
            services, general: false, place: { kind: "branches", ids: [id], by: "name" }, branches: c.branches, allKnown: Object.keys(c.branchNames).every((b) => knowledge.allBranchIds.includes(b)),
            address: (b) => knowledge.branchAddress?.(b) ?? null, hoursToday: (b) => knowledge.hoursToday?.(b, now) ?? null, maxChars: MAX_REPLY_CHARS,
          });
          if (answer === null) continue;
          // Con un "no", lo que sigue (dónde sí, con su dirección y su horario) es el texto del código, entero.
          const head = answer.text.indexOf(". ", answer.text.indexOf(label) + label.length);
          const tail = row.available || head === -1 ? "" : answer.text.slice(head + 2, answer.text.length - answer.conditions.length).trim();
          add(n, "s", {
            kind: "servicio", status: row.available, required: true, branchId: id, label, data: () => ({ servicio: row.service, sucursal: label, estado: row.available ? "se hace" : "no se hace" }),
            ...(tail === "" ? {} : { tail }), ...(answer.conditions === "" ? {} : { conditions: answer.conditions }),
            usedKeys: row.available ? [row.key] : answer.usedKeys, usedBranchIds: row.available ? [id] : answer.usedBranchIds, all: !row.available && answer.all,
          });
        }
        // Otro servicio de la hoja: con sus días y sus condiciones, como están cargados.
        const selected = knowledge.select("servicios", id, now);
        for (const option of options.filter((o) => o.kinds.length === 0)) {
          const row = rows.find((r) => r.branchId === id && r.service === option.name && serviceKindOf(r.service) === null);
          const fields = row === undefined || !selected.ok ? undefined : selected.entries.find((e) => e.key === row.key)?.fields;
          if (row === undefined || fields === undefined) continue;
          add(n, "s", {
            kind: "servicio", status: row.available, required: true, branchId: id, label,
            data: () => ({ servicio: row.service, sucursal: label, estado: row.available ? "hay" : "no hay", ...(fields.diasHorarios ? { dias: fields.diasHorarios } : {}), ...(fields.condiciones ? { condiciones: fields.condiciones } : {}) }),
            usedKeys: [row.key], usedBranchIds: [id],
          });
        }
      }
    },
    envios: (q, n) => {
      const loaded = knowledge.deliveryZones?.().map((zone) => zone.name) ?? [];
      const zones = loaded.length > 0 ? loaded : DEFAULT_SHIPPING_ZONES;
      if (!zones.every(isPlainName)) return;
      add(n, "z", { kind: "envio", status: true, required: true, data: (m) => ({ envios: "a domicilio", zonas: m }), value: { text: joinNames(zones) }, usedKeys: [], usedBranchIds: [] });
      const days = q.days.flatMap((id) => calendar.find((d) => id === `dia_${d.offset}`) ?? []);
      const today = calendar.find((d) => d.offset === 0);
      // Un día de la hoja "Envíos en días especiales" (17/12): lo de ese día lo escribe el código. Se dice si pregunta por él, o si es hoy.
      const special = knowledge.specialShippingDays?.() ?? [];
      const specialOf = (d: KnownDay) => special.find((x) => x.date === d.date);
      for (const day of new Set([...days, ...(q.days.length === 0 && today !== undefined ? [today] : [])].flatMap((d) => specialOf(d) ?? []))) {
        add(n, "e", { kind: "frase", status: null, required: true, whole: true, data: (m) => ({ texto: m }), value: { text: specialShippingText(day, today?.date ?? "") }, usedKeys: [], usedBranchIds: [] });
      }
      // Los domingos y feriados no hay: se dice si pregunta por uno, o si hoy es uno.
      const off = (d: KnownDay) => specialOf(d) !== undefined || d.holiday || d.dayName === "domingo";
      const plainOff = (d: KnownDay) => specialOf(d) === undefined && off(d);
      const about = [...days.filter(plainOff), ...(q.days.length === 0 && today !== undefined && plainOff(today) ? [today] : [])];
      if (about.length > 0 || q.days.includes("feriado") || q.days.includes("semana")) {
        add(n, "n", {
          kind: "envio", status: false, required: true, data: () => ({ cuando: "los domingos y feriados", estado: "no hay envíos" }),
          words: about.flatMap((d) => [d.dayName, ...(d.offset === 0 ? ["hoy"] : d.offset === 1 ? ["mañana"] : [])]), usedKeys: [], usedBranchIds: [],
        });
      }
      // Otro día: si ese día puede salir un envío lo dice una persona.
      if (days.some((d) => !off(d)) || q.days.includes("otro")) extra.push("plazo_envio");
      rowsOf("envios", null, n);
    },
    retiro: (q, n) => {
      const ids = c.placeOf(q);
      // Sin una sucursal alcanza la fila general, salvo que alguna tenga su propia forma de retiro.
      if (ids.length === 0 && knowledge.select("retiro", null, now).ok) rowsOf("retiro", null, n);
      else for (const id of places(q, "retiro").slice(0, 1)) rowsOf("retiro", id, n);
    },
    medios_de_pago: (_, n) => rowsOf("medios_de_pago", null, n),
    tienda_online: (_, n) => rowsOf("tienda_online", null, n),
    promociones: (q, n) => {
      // Nombró un beneficio: va su texto, y no las promociones de productos.
      if (benefits.length > 0) { if (!benefitsSaid) for (const text of benefits) whole(n, text, []); benefitsSaid = true; return; }
      const ids = c.placeOf(q);
      const at = ids.length === 1 ? ids[0] : null;
      const everywhere = at === null && Object.keys(c.branchNames).every((id) => knowledge.allBranchIds.includes(id));
      const selected = at === null && !everywhere ? { ok: false as const, reason: "NO_BRANCH" as SelectFailure } : knowledge.select("promociones", at, now);
      if (!selected.ok) { if (selected.reason === "NO_BRANCH") ask("promociones", ids); return; }
      const usable = selected.entries.flatMap((e) => {
        if (e.typedKey !== undefined ? leakCodes(e.typedKey).length > 0 : leakCodes(e.key).some((code) => code !== "LABELED_NUMBER")) return [];
        // Las condiciones no van al modelo. Pueden nombrar una obra social; con cualquier otro dato la promoción no se ofrece.
        const hidden = e.optional.flatMap((name) => { const value = e.fields[name]; const r = value ? filterKnowledgeText(value, c.filterConfig) : null; return r === null || r.ok ? [] : r.kinds; });
        const text = knowledge.approvedText(e.key, now);
        if (hidden.some((kind) => kind !== "OBRA_SOCIAL") || text === null || leakCodes(text).length > 0 || c.mentionsContact(text) || INSURER_DENIAL.test(text)) return [];
        const seen = Object.fromEntries(Object.entries(e.fields).flatMap(([name, value]) => (value === null || e.optional.includes(name) ? [] : [[name, value]])));
        return [{ fields: e.fields, related: e.related, key: e.key, text, seen }];
      });
      for (const e of relevantPromotions(usable, c.text).slice(0, MAX_PROMOS_SENT)) {
        add(n, "p", { kind: "frase", status: null, required: false, whole: true, data: (m) => ({ ...e.seen, texto: m }), value: { text: e.text }, usedKeys: [e.key], usedBranchIds: at === null ? [] : [at], all: at === null });
      }
    },
    atencion_por_chat: (q, n) => {
      const callCenter = knowledge.callCenter?.(now) ?? null;
      if (callCenter === null || q.days.includes("otro")) return;
      if (q.days.length === 0 || q.days.includes("semana")) { const text = chatWeekText(callCenter.week); if (text !== null) whole(n, text, ["atencionCallCenter"]); return; }
      const texts = q.days.map((id) => { const day = callCenter.days.find((d) => id === `dia_${d.offset}`); return day === undefined ? null : chatDayText(day); });
      if (texts.length <= MAX_DAYS && texts.every((t) => t !== null)) whole(n, texts.join(" "), ["atencionCallCenter"]);
    },
  };
  asked.forEach((q, i) => { if (isTopic(q.kind)) build[q.kind](q, i + 1); });
  // Falta saber la sucursal: se pregunta, una vez, y se contesta todo junto después.
  if (question !== null) return { ...(question as Decision), ...info() };

  // El precio: sin producto se pregunta cuál, una vez. Con el producto lo confirma una persona: todavía no hay catálogo (tools.ts).
  const price = asked.find((q) => q.kind === "precio");
  const askPrice = price !== undefined && !price.product && !c.priceAsked;

  let composed = { text: "", used: [] as Fact[], pending: asked.map((_, i) => i + 1) };
  let secondReading: Decision["verification"]["secondReading"] = "not_run";
  if (facts.length > 0) {
    const sent: ComposeFact[] = [];
    for (const f of facts) {
      const fields = safeFields(f.data, c.filterConfig);
      if (fields === null) return derive("KNOWLEDGE_ENTRY_REJECTED");
      sent.push({ id: f.id, query: f.query, says: f.status === null ? null : f.status ? "si" : "no", required: f.required, whole: f.whole === true, fields });
    }
    const leaked = (codes: Decision["leakCodes"]): Decision => ({ ...c.base, ...known, action: "silent", reason: "FINAL_CHECK", needsHuman: true, leakCodes: codes });
    const entries = finalCheck(sent.flatMap((f) => Object.values(f.fields)));
    if (!entries.ok) return leaked(entries.codes);
    const withFacts = asked.flatMap((q, i) => (facts.some((f) => f.query === i + 1) ? [{ n: i + 1, kind: q.kind }] : []));
    const input = { queries: withFacts, facts: sent, maxChars: asked.length > 1 ? MAX_REDACTED_CHARS : MAX_DRAFT_CHARS };
    const names = c.branches.flatMap((b) => [b.name.replace(/^tkl\s+/i, ""), ...(b.locality === null ? [] : [b.locality]), ...(b.neighborhoods ?? [])]);
    const check = (value: unknown): ComposedCheck => {
      const r = checkComposed(value, facts, asked.length, {
        names,
        // Varias promociones: la aclaración del precio va una sola vez.
        joinWhole: (own, text) => (own.every((f) => f.id.startsWith("p")) ? knowledge.joinApproved(own.map((f) => f.marks[f.id].text)) : text),
      });
      return r.ok && r.used.filter((f) => f.id.startsWith("p")).length > MAX_PROMOS ? { ok: false, rule: "TOO_LONG", sentence: null } : r;
    };
    let drafted = await c.compose(input);
    if (!drafted.ok) return derive(c.failureReason[drafted.failure]);
    let checked = check(drafted.value);
    if (!checked.ok) {
      // Un reintento (17/12, caso 5): el modelo recibe lo que escribió y la regla que no pasó, y redacta de nuevo. Si tampoco pasa, deriva.
      rejections.push({ rule: checked.rule, sentence: shown(checked.sentence) });
      const back = rejectedDraft(drafted.value, checked, c.filterConfig, c.mentionsContact);
      if (back === null) return rejected(checked.rule);
      retried = true;
      drafted = await c.compose({ ...input, rejected: back });
      if (!drafted.ok) return derive(c.failureReason[drafted.failure], { verification: checkedBy({ failedRule: null, secondReading: "not_run" }) });
      checked = check(drafted.value);
      if (!checked.ok) { rejections.push({ rule: checked.rule, sentence: shown(checked.sentence) }); return rejected(checked.rule); }
    }
    composed = checked;
    if (checked.review !== "") {
      // Segunda lectura: lo que escribió el modelo, contra los datos que citó.
      const review = filterKnowledgeText(checked.review, c.filterConfig);
      const read = checked.used.filter((f) => !f.whole).map((f) => ({
        key: f.id, fields: safeFields(Object.fromEntries(Object.entries(f.data).map(([name, value]) => [name, value.replace(/\{([a-z0-9_]+)\}/g, (_, id: string) => f.marks[id]?.review ?? f.marks[id]?.text ?? "")])), c.filterConfig),
      }));
      if (!review.ok || read.some((e) => e.fields === null)) return rejected("PERSONAL_DATA_SHAPE");
      const ready = finalCheck([review.text, ...read.flatMap((e) => Object.values(e.fields ?? {}))]);
      if (!ready.ok) return leaked(ready.codes);
      const verified = await c.verify(review.text, read as ModelEntry[]);
      if (!verified.ok) return derive(c.failureReason[verified.failure], { verification: checkedBy({ failedRule: null, secondReading: "failed" }) });
      if (verified.value?.supported !== true) return derive("NOT_SUPPORTED", { verification: checkedBy({ failedRule: null, secondReading: "unsupported" }) });
      secondReading = "supported";
    }
  }

  // Lo que queda para una persona. El envío que se sumó solo para decir las zonas no queda pendiente por su cuenta.
  const pending = [...new Set([...composed.pending.filter((n) => n <= ownQueries && !(askPrice && kinds[n - 1] === "precio")).map((n) => kinds[n - 1]), ...extra])];
  // Nada para decir: pasa a una persona, con el aviso de siempre.
  if (composed.text === "" && !askPrice && !pending.includes("costo_envio")) return derive(price !== undefined ? "PRICE_TO_PERSON" : "NO_ENTRY");
  const closing = closingText(pending, answerWhen(knowledge, now), c.plan, c.fareByCode === true);
  const text = [composed.text, closing, ...(askPrice ? [PRICE_ASK_TEXT] : [])].filter((t) => t !== "").join(" ");
  if (text.length > MAX_REPLY_CHARS) return rejected("TOO_LONG", secondReading);
  if (c.mentionsContact(text)) return rejected("PERSONAL_DATA_SHAPE", secondReading);
  const branchIds = [...new Set(composed.used.flatMap((f) => [...f.usedBranchIds]))];
  return {
    ...c.base, ...known, ...info(pending, closing), action, reason: composed.text === "" && closing === "" ? "PRICE_ASKED" : "REDACTED", text: c.withIdentity(text),
    needsHuman: c.needsHuman || pending.some((kind) => kind !== "costo_envio"),
    usedKeys: [...new Set(composed.used.flatMap((f) => [...f.usedKeys]))], usedBranchNames: Object.fromEntries(branchIds.map((id) => [id, String(c.branchNames[id])])),
    branchSet: composed.used.some((f) => f.all) ? Object.keys(c.branchNames).sort().join("|") : null, verification: checkedBy({ failedRule: null, secondReading }),
  };
}

/**
 * Lo que vuelve al modelo de un texto rechazado: sus oraciones, como las escribió (con las marcas, sin los valores), la que falló y la regla.
 * `null`: no se reintenta. El texto no tiene la forma esperada, o algo de lo que escribió tiene forma de dato o no pasa el filtro: eso no vuelve a salir.
 */
function rejectedDraft(value: unknown, failed: { rule: RedactedRule; sentence: string | null }, config: PiiFilterConfig, mentionsContact: (text: string) => boolean): ComposeInput["rejected"] | null {
  if (failed.rule === "PERSONAL_DATA_SHAPE") return null;
  const sentences = (value as { sentences?: unknown } | null)?.sentences;
  if (!Array.isArray(sentences)) return null;
  const safe = (text: unknown): SafeText | null => {
    // El filtro del conocimiento no mira el nombre del contacto de esta conversación: se mira aparte (revisión de Codex).
    if (typeof text !== "string" || text.length > MAX_REPLY_CHARS || leakCodes(text).length > 0 || mentionsContact(text)) return null;
    const r = filterKnowledgeText(text, config);
    return r.ok ? r.text : null;
  };
  const texts = sentences.map((s) => safe((s as { text?: unknown } | null)?.text));
  const one = failed.sentence === null ? null : safe(failed.sentence);
  if (texts.some((t) => t === null) || (failed.sentence !== null && one === null)) return null;
  return { sentences: texts as SafeText[], failed: one, rule: failed.rule };
}

/** Los campos de un dato, filtrados. `null`: alguno no puede ir al modelo. */
function safeFields(data: Readonly<Record<string, string>>, config: PiiFilterConfig): Record<string, SafeText> | null {
  const fields: Record<string, SafeText> = {};
  for (const [name, value] of Object.entries(data)) {
    const r = filterKnowledgeText(value, config);
    if (!r.ok) return null;
    fields[name] = r.text;
  }
  return fields;
}

/** Los días que vienen, con sus feriados: los 60 que se contestan (17/12). Si no están, los del chat, o los del horario de cualquier sucursal. Sin ninguno, se sabe igual qué día es. */
function daysAhead(knowledge: KnowledgeSource, branches: readonly KnownBranch[], now: Date): KnownDay[] {
  const ahead = knowledge.daysAhead?.(now) ?? [];
  if (ahead.length > 0) return ahead;
  const chat = knowledge.callCenter?.(now) ?? null;
  if (chat !== null) return chat.days.map(({ offset, date, dayName, holiday }) => ({ offset, date, dayName, holiday }));
  for (const b of branches) {
    const selected = knowledge.select("horarios", b.id, now);
    const days = selected.ok ? selected.entries.flatMap((e) => (e.day === undefined ? [] : [{ ...e.day }])) : [];
    if (days.length > 0) return days;
  }
  return Array.from({ length: 7 }, (_, offset) => {
    const d = new Date(now.getTime() - 3 * 3_600_000 + offset * 86_400_000);
    return { offset, date: d.toISOString().slice(0, 10), dayName: WEEKDAY_NAMES[d.getUTCDay()], holiday: false };
  });
}

/** Los días que el cliente escribió con todas las letras, con los identificadores de la lista. */
function readLiteralDays(text: string, calendar: readonly KnownDay[]): string[] {
  if (asksOtherWeek(text)) return ["otro"];
  const asked = askedDays(text);
  if (asked === null) return ["semana"];
  return [...new Set(asked.map((day) => {
    const found = resolveDays([day], calendar);
    return found !== null ? `dia_${found[0].offset}` : day.kind === "holiday" ? "feriado" : "otro";
  }))];
}
