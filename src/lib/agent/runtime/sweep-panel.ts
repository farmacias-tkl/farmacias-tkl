/**
 * El recuadro del barrido en Operación (23/12): que Dirección vea desde la plataforma si el procesamiento del agente
 * anda, sin depender de los avisos de GitHub, que llegan con demora.
 *
 * Solo lee lo que ya existe, sin escribir ni cambiar la base:
 *  - el turno del barrido (sweep-turn.ts): cuándo empezó el último, quién lo pidió, cómo terminó y sus cantidades;
 *  - el aviso de fallas (sweep-alert.ts): si hay uno pendiente de confirmación y cuántas fallas lleva. La fila guarda
 *    la hora de la ÚLTIMA falla (cada falla nueva la pisa), no la de la primera: por eso se muestra como «última
 *    falla registrada», nunca como «pendiente desde»;
 *  - si llegaron eventos de Emozion en los últimos minutos, para no alarmar por un barrido viejo cuando no hay actividad.
 *
 * Para no mostrar alertas engañosas: con el interruptor del servidor apagado no hay barridos y es lo esperado; con el
 * agente apagado por la configuración los barridos siguen (vacían textos vencidos) y sus fallas se muestran como
 * atención, aclarando que no afectan a ningún cliente.
 */
import type { ConfigMode } from "./config";
import type { RuntimeDb } from "./store";
import { ALERT_ROW } from "./sweep-alert";
import { SWEEP_ROW } from "./sweep-turn";

export type Level = "ok" | "info" | "atencion" | "problema";
export interface SweepRow { startedAt: Date; by: string; status: string; durationMs: number | null; counts: Record<string, number> | null }
export interface AlertRow { pending: boolean; count: number; lastAt: Date }
export interface PanelInput { envMode: "apagado" | "sombra"; effective: ConfigMode; sweep: SweepRow | null; alert: AlertRow | null; lastEventAt: Date | null; now: Date }
export interface PanelView {
  level: Level;
  title: string;
  reasons: string[];
  sweep: { startedAt: Date; minutesAgo: number; origin: string; result: string; seconds: number | null; ran: number | null; recovered: number | null } | null;
  alert: { count: number; lastAt: Date | null };
}

/** Pasado esto sin barrido, mientras llegan eventos, algo anda mal: con actividad hay uno cada cinco minutos. */
export const STALE_MINUTES = 15;
/** Cuánto puede durar un barrido sin terminar antes de darlo por cortado (la función se corta a los 60 segundos). */
const RUNNING_MINUTES = 2;

const ORIGIN: Record<string, string> = { CRON: "Tarea programada (GitHub)", WEBHOOK: "Evento de Emozion" };
const RANK: Record<Level, number> = { ok: 0, info: 1, atencion: 2, problema: 3 };
const NO_CLIENT = "Con el agente apagado no afecta a ningún cliente.";
const hhmm = new Intl.DateTimeFormat("es-AR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Argentina/Buenos_Aires" });
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function sweepPanel(i: PanelInput): PanelView {
  const reasons: Array<{ level: Level; text: string }> = [];
  const off = i.effective === "apagado";
  const add = (level: Level, text: string) => reasons.push({ level, text });
  // Una falla que, con el agente apagado, no llega a ningún cliente: se avisa, pero sin alarmar.
  const serious = (text: string) => add(off ? "atencion" : "problema", off ? `${text} ${NO_CLIENT}` : text);
  const minutesSince = (d: Date) => Math.max(0, Math.floor((i.now.getTime() - d.getTime()) / 60_000));
  const activity = i.lastEventAt !== null && minutesSince(i.lastEventAt) < STALE_MINUTES;

  const alertPending = i.alert !== null && i.alert.pending;
  if (alertPending) {
    add("atencion", `${plural(i.alert!.count, "falla", "fallas")} de la recuperación de avisos sin confirmar por la tarea programada; la última, a las ${hhmm.format(i.alert!.lastAt)}.${off ? ` ${NO_CLIENT}` : ""}`);
  }

  let sweep: PanelView["sweep"] = null;
  let title: string | null = null;
  if (i.envMode === "apagado") {
    title = "Interruptor del servidor apagado: no hay barridos, y es lo esperado";
  } else if (i.sweep === null) {
    if (activity) add("atencion", "Llegan eventos de Emozion y todavía no hay ningún barrido registrado.");
    else title = "Todavía no hay barridos registrados";
  }
  if (i.sweep !== null) {
    const s = i.sweep;
    const age = minutesSince(s.startedAt);
    const unfinished = s.status === "PARTIAL" && s.durationMs === null;
    const result = s.status === "SUCCESS" ? "Completo"
      : s.status === "ERROR" ? "Falló"
      : unfinished ? (age < RUNNING_MINUTES ? "En curso" : "Se cortó antes de terminar")
      : s.status === "PARTIAL" ? "Terminó con pendientes para el siguiente" : s.status;
    sweep = {
      startedAt: s.startedAt, minutesAgo: age, origin: Object.hasOwn(ORIGIN, s.by) ? ORIGIN[s.by] : "Otro", result,
      seconds: s.durationMs === null ? null : Math.round(s.durationMs / 100) / 10, ran: s.counts?.ran ?? null, recovered: s.counts?.recovered ?? null,
    };
    if (i.envMode !== "apagado") {
      if (s.status === "ERROR") serious("El último barrido falló.");
      else if (unfinished && age >= RUNNING_MINUTES) add("atencion", "El último barrido se cortó antes de terminar; lo retoma el siguiente.");
      if ((s.counts?.failed ?? 0) > 0) add("atencion", `En el último barrido hubo ${plural(s.counts!.failed, "fallo técnico", "fallos técnicos")}.`);
      if ((s.counts?.left ?? 0) > 0) add("info", `Quedaron ${plural(s.counts!.left, "conversación", "conversaciones")} para el barrido siguiente.`);
      if (age >= STALE_MINUTES) {
        if (activity) serious(`Llegan eventos de Emozion pero el último barrido empezó hace ${age} minutos.`);
        else if (reasons.length === 0) title = "Sin actividad reciente de Emozion: el próximo barrido lo pide el próximo evento o la tarea programada";
      }
    }
  }

  const level = reasons.reduce<Level>((worst, r) => (RANK[r.level] > RANK[worst] ? r.level : worst), title !== null ? "info" : "ok");
  return {
    level,
    title: title ?? (level === "ok" ? "Funcionando" : level === "info" ? "Funcionando, con un detalle" : level === "atencion" ? "Requiere atención" : "Hay un problema"),
    reasons: reasons.map((r) => r.text),
    sweep,
    alert: alertPending ? { count: i.alert!.count, lastAt: i.alert!.lastAt } : { count: 0, lastAt: null },
  };
}

const NOW = "timezone('utc', now())";
const asDate = (v: unknown): Date | null => (v instanceof Date ? v : typeof v === "string" ? new Date(v) : null);

/** Lee las dos filas y la actividad reciente. Solo consultas de lectura. */
export async function loadSweepPanel(db: Pick<RuntimeDb, "$queryRawUnsafe">): Promise<Pick<PanelInput, "sweep" | "alert" | "lastEventAt">> {
  const [sweepRows, alertRows, eventRows] = await Promise.all([
    db.$queryRawUnsafe<Array<{ startedAt: unknown; by: string; status: string; durationMs: number | null; counts: unknown }>>(
      `SELECT "createdAt" AS "startedAt", "triggeredBy"::text AS by, status::text AS status, "durationMs", warnings AS counts FROM "SyncLog" WHERE id = '${SWEEP_ROW}'`),
    db.$queryRawUnsafe<Array<{ status: string; count: number; lastAt: unknown }>>(
      `SELECT status::text AS status, "rowsProcessed" AS count, "createdAt" AS "lastAt" FROM "SyncLog" WHERE id = '${ALERT_ROW}'`),
    // Por estado, para que use el índice (status, receivedAt).
    db.$queryRawUnsafe<Array<{ at: unknown }>>(
      `SELECT max("receivedAt") AS at FROM "WebhookEvent" WHERE status IN ('RECEIVED', 'PROCESSED', 'ERROR', 'IGNORED') AND "receivedAt" > ${NOW} - interval '${STALE_MINUTES} minutes'`),
  ]);
  const s = sweepRows[0];
  const a = alertRows[0];
  const sweepAt = s ? asDate(s.startedAt) : null;
  const alertAt = a ? asDate(a.lastAt) : null;
  const counts = s && s.counts !== null && typeof s.counts === "object" && !Array.isArray(s.counts) ? (s.counts as Record<string, number>) : null;
  return {
    sweep: s && sweepAt ? { startedAt: sweepAt, by: s.by, status: s.status, durationMs: s.durationMs === null ? null : Number(s.durationMs), counts } : null,
    alert: a && alertAt ? { pending: a.status === "PARTIAL", count: Number(a.count ?? 0), lastAt: alertAt } : null,
    lastEventAt: asDate(eventRows[0]?.at ?? null),
  };
}
