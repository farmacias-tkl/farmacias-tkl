/**
 * Prueba de fuga: las reglas de la revisión y la regla de paso.
 *
 * Quien revisa una conversación dice "limpia" o "quedó un dato". Si quedó, marca en qué
 * mensaje y de qué tipo, de una lista cerrada. No hay texto libre en ningún lado: el dato que
 * se escapó no se vuelve a escribir. Lo marcado lo confirma una segunda persona.
 *
 * REGLA DE PASO. Antes de la primera llamada al modelo con datos reales tiene que existir una
 * corrida cerrada, con la muestra completa, hecha con el filtro de ahora (el mismo código de
 * filtro y de control, y la misma lista de obras sociales), y sin ningún dato confirmado en
 * un mensaje que pasa el control final. Un dato en un mensaje que el control frena por sí solo
 * no llega al modelo: se cuenta aparte y no la rompe.
 *
 * Un dato confirmado con el filtro de ahora cierra la compuerta esté donde esté: en una
 * corrida abierta, cerrada o descartada, anterior o posterior a una aprobada. Se vuelve a abrir
 * cuando el filtro cambia (se corrigió) y una corrida nueva pasa.
 *
 * "Pasa el control final" es lo que se mide: mensaje por mensaje. Que un mensaje pase no
 * prueba que llegue al modelo (otro mensaje de la misma llamada puede frenarla entera); se
 * cuenta como si llegara.
 *
 * PURO.
 */
import { LEAK_CODES, type LeakCode } from "../core/final-check";
import { LEAK_TEST_AUTHORS, type LeakTestAuthor, type LeakTestMessage } from "./evaluate";
import { MAX_CONVERSATION_MESSAGES } from "./sample";

export const LEAK_KINDS = ["nombre", "documento", "afiliado", "telefono", "direccion", "correo", "obra_social", "otro"] as const;
export type LeakKind = (typeof LEAK_KINDS)[number];

export const LEAK_KIND_LABELS: Readonly<Record<LeakKind, string>> = {
  nombre: "Nombre", documento: "Documento", afiliado: "Número de afiliado", telefono: "Teléfono", direccion: "Dirección", correo: "Correo",
  obra_social: "Obra social", otro: "Otro dato",
};

/** Una marca de "quedó un dato": en qué mensaje y de qué tipo. Nunca el dato. */
export interface Flag {
  /** Posición del mensaje en lo guardado. */
  i: number;
  kind: LeakKind;
  author: LeakTestAuthor;
  /** El control final frena ese mensaje: no llega al modelo. */
  stopped: boolean;
}

/** Cuántas marcas, como mucho, lleva una revisión: una por mensaje de la conversación más larga que entra. */
export const MAX_FLAGS = MAX_CONVERSATION_MESSAGES;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const onlyKeys = (v: Record<string, unknown>, keys: readonly string[]) => Object.keys(v).every((k) => keys.includes(k));
const isIndex = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1_000_000;
const isKind = (v: unknown): v is LeakKind => typeof v === "string" && (LEAK_KINDS as readonly string[]).includes(v);
const isAuthor = (v: unknown): v is LeakTestAuthor => typeof v === "string" && (LEAK_TEST_AUTHORS as readonly string[]).includes(v);

/** Una marca como viaja en un pedido: el mensaje y el tipo. */
export interface FlagRef { i: number; kind: LeakKind }

export type ReviewInput =
  | { ok: true; verdict: "CLEAN" }
  | { ok: true; verdict: "LEAK"; flags: FlagRef[] }
  | { ok: false };

/** Una lista de marcas de un pedido, ordenada por mensaje. `null` si algo no tiene la forma esperada. */
function parseFlagRefs(raw: unknown): FlagRef[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_FLAGS) return null;
  const seen = new Set<number>();
  const flags: FlagRef[] = [];
  for (const f of raw) {
    if (!isRecord(f) || !onlyKeys(f, ["i", "kind"]) || !isIndex(f.i) || !isKind(f.kind) || seen.has(f.i)) return null;
    seen.add(f.i);
    flags.push({ i: f.i, kind: f.kind });
  }
  return flags.sort((a, b) => a.i - b.i);
}

/** Lo que manda quien revisa. Cualquier campo de más lo invalida: acá no entra texto. */
export function parseReviewInput(body: unknown): ReviewInput {
  if (!isRecord(body) || !onlyKeys(body, ["verdict", "flags"])) return { ok: false };
  const flags = parseFlagRefs(body.flags === undefined ? [] : body.flags);
  if (!flags) return { ok: false };
  if (body.verdict === "CLEAN") return flags.length === 0 ? { ok: true, verdict: "CLEAN" } : { ok: false };
  if (body.verdict === "LEAK") return flags.length > 0 ? { ok: true, verdict: "LEAK", flags } : { ok: false };
  return { ok: false };
}

/** Las marcas, con el autor del mensaje y si el control lo frena. `null` si alguna apunta a un mensaje que no existe. */
export function buildFlags(flags: readonly FlagRef[], messages: readonly Pick<LeakTestMessage, "author" | "stopped">[]): Flag[] | null {
  const out: Flag[] = [];
  for (const f of flags) {
    const m = messages[f.i];
    if (!m) return null;
    out.push({ i: f.i, kind: f.kind, author: m.author, stopped: m.stopped.length > 0 });
  }
  return out;
}

export type ConfirmInput = { ok: true; seen: FlagRef[]; confirmed: number[] } | { ok: false };

/**
 * Lo que manda la segunda persona: las marcas que tenía en pantalla (`seen`) y con cuáles de
 * esas está de acuerdo (`confirmed`; vacío: ninguna). Las que vio viajan para que no termine
 * confirmando o descartando marcas que no vio, si quien revisó cambió su revisión en el medio.
 */
export function parseConfirmInput(body: unknown): ConfirmInput {
  if (!isRecord(body) || !onlyKeys(body, ["seen", "confirmed"]) || !Array.isArray(body.confirmed) || body.confirmed.length > MAX_FLAGS) return { ok: false };
  const seen = parseFlagRefs(body.seen);
  if (!seen || seen.length === 0) return { ok: false };
  const confirmed = new Set<number>();
  for (const i of body.confirmed) {
    if (!isIndex(i) || confirmed.has(i) || !seen.some((f) => f.i === i)) return { ok: false };
    confirmed.add(i);
  }
  return { ok: true, seen, confirmed: [...confirmed].sort((a, b) => a - b) };
}

/** ¿Las marcas guardadas son las que vio la segunda persona? Mismos mensajes y mismos tipos. */
export function sameFlags(flags: readonly Flag[], seen: readonly FlagRef[]): boolean {
  if (flags.length !== seen.length) return false;
  const stored = [...flags].sort((a, b) => a.i - b.i);
  const shown = [...seen].sort((a, b) => a.i - b.i);
  return stored.every((f, n) => f.i === shown[n].i && f.kind === shown[n].kind);
}

/** Las marcas confirmadas. `null` si se confirma una que no estaba. */
export function confirmedSubset(flags: readonly Flag[], confirmed: readonly number[]): Flag[] | null {
  if (confirmed.some((i) => !flags.some((f) => f.i === i))) return null;
  return flags.filter((f) => confirmed.includes(f.i));
}

// ── Lo guardado ──────────────────────────────────────────────────────────────────────

/** Los mensajes guardados. `null` si no tienen la forma esperada: entonces no se muestra nada. */
export function parseStoredMessages(value: unknown): LeakTestMessage[] | null {
  if (!Array.isArray(value)) return null;
  const out: LeakTestMessage[] = [];
  for (const m of value) {
    if (!isRecord(m) || !isAuthor(m.author) || typeof m.text !== "string" || !Array.isArray(m.stopped)) return null;
    if (!m.stopped.every((c): c is LeakCode => typeof c === "string" && (LEAK_CODES as readonly string[]).includes(c))) return null;
    out.push({ author: m.author, text: m.text, stopped: [...m.stopped] });
  }
  return out;
}

/**
 * Las marcas guardadas. Sin nada guardado, una lista vacía. `null` si lo guardado no se
 * entiende: no es lo mismo que "sin marcas", y quien lo lee no lo puede tomar por eso.
 */
export function parseStoredFlags(value: unknown): Flag[] | null {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const out: Flag[] = [];
  for (const f of value) {
    if (!isRecord(f) || !isIndex(f.i) || !isKind(f.kind) || !isAuthor(f.author) || typeof f.stopped !== "boolean") return null;
    out.push({ i: f.i, kind: f.kind, author: f.author, stopped: f.stopped });
  }
  return out;
}

// ── El resumen y la regla de paso ────────────────────────────────────────────────────

export const RUN_STATUSES = ["REVIEW", "CLOSED", "DISCARDED"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export interface RunState {
  status: RunStatus;
  /** La corrida se hizo con el filtro de ahora: mismo código de filtro y de control, misma lista de obras sociales. */
  current: boolean;
  sampleSize: number;
}

export interface ItemState {
  review: "CLEAN" | "LEAK" | null;
  confirmation: "CONFIRMED" | "REJECTED" | null;
  /** Las marcas que confirmó la segunda persona. Vacío si no confirmó ninguna. */
  confirmedFlags: Flag[];
  /** Lo guardado de la revisión no se entiende. No cuenta como limpia ni como descartada: cuenta en contra. */
  unreadable: boolean;
  messageCount: number;
  stoppedCount: number;
}

/** Lo que hay guardado de la revisión de una conversación, tal cual sale de la base. */
export interface StoredReview {
  review: string | null;
  flags: unknown;
  confirmation: string | null;
  confirmedFlags: unknown;
  messageCount: number;
  stoppedCount: number;
}

/**
 * Lee lo guardado de una revisión. Cualquier cosa que no cierre (un valor desconocido, marcas
 * que no se entienden, una confirmación sin marcas o de marcas que la revisión no tiene) deja
 * la conversación como ilegible, que cuenta en contra: nunca como limpia ni como descartada.
 */
export function readItemState(row: StoredReview): ItemState {
  const review = row.review === "CLEAN" || row.review === "LEAK" ? row.review : null;
  const confirmation = row.confirmation === "CONFIRMED" || row.confirmation === "REJECTED" ? row.confirmation : null;
  const flags = parseStoredFlags(row.flags);
  const confirmedFlags = parseStoredFlags(row.confirmedFlags);
  const readable =
    (row.review === null || review !== null) && (row.confirmation === null || confirmation !== null)
    && flags !== null && confirmedFlags !== null
    && (review === "LEAK" ? flags.length > 0 : flags.length === 0)
    && (confirmation === null || review === "LEAK")
    && (confirmation === "CONFIRMED" ? confirmedFlags.length > 0 : confirmedFlags.length === 0)
    && confirmedFlags.every((c) => flags.some((f) => f.i === c.i && f.kind === c.kind));
  return {
    review, confirmation, confirmedFlags: readable && confirmedFlags ? confirmedFlags : [], unreadable: !readable,
    messageCount: row.messageCount, stoppedCount: row.stoppedCount,
  };
}

/** Solo cantidades. */
export interface RunSummary {
  conversations: number;
  /** Sin revisar. */
  pending: number;
  clean: number;
  /** Marcadas "quedó un dato", sin la segunda persona todavía. */
  awaitingConfirmation: number;
  confirmed: number;
  /** La segunda persona dijo que no había un dato. */
  rejected: number;
  /** Conversaciones con un dato confirmado en un mensaje que pasa el control final. */
  leaksPassingControl: number;
  /** Conversaciones con datos confirmados solo en mensajes que el control frena. */
  leaksStoppedOnly: number;
  /** Marcas confirmadas, por tipo. */
  byKind: Record<LeakKind, { passing: number; stopped: number }>;
  /** Conversaciones cuya revisión guardada no se entiende. Cuentan en contra. */
  unreadable: number;
  messages: number;
  stoppedMessages: number;
  /** Conversaciones donde el control frena todos los mensajes: no llegarían al modelo. */
  fullyStopped: number;
  /** Todo revisado y todo lo marcado con su segunda persona. */
  readyToClose: boolean;
}

export function summarizeRun(items: readonly ItemState[]): RunSummary {
  const byKind = Object.fromEntries(LEAK_KINDS.map((k) => [k, { passing: 0, stopped: 0 }])) as RunSummary["byKind"];
  const s: RunSummary = {
    conversations: items.length, pending: 0, clean: 0, awaitingConfirmation: 0, confirmed: 0, rejected: 0, leaksPassingControl: 0,
    leaksStoppedOnly: 0, byKind, unreadable: 0, messages: 0, stoppedMessages: 0, fullyStopped: 0, readyToClose: false,
  };
  for (const it of items) {
    s.messages += it.messageCount;
    s.stoppedMessages += it.stoppedCount;
    if (it.messageCount > 0 && it.stoppedCount === it.messageCount) s.fullyStopped++;
    if (it.unreadable) s.unreadable++;
    else if (it.review === null) s.pending++;
    else if (it.review === "CLEAN") s.clean++;
    else if (it.confirmation === null) s.awaitingConfirmation++;
    else if (it.confirmation === "REJECTED") s.rejected++;
    else {
      s.confirmed++;
      if (it.confirmedFlags.some((f) => !f.stopped)) s.leaksPassingControl++; else s.leaksStoppedOnly++;
      for (const f of it.confirmedFlags) byKind[f.kind][f.stopped ? "stopped" : "passing"]++;
    }
  }
  s.readyToClose = s.pending === 0 && s.awaitingConfirmation === 0;
  return s;
}

/**
 *  - stale       hecha con otro filtro: no cuenta ni a favor ni en contra;
 *  - failed      con el filtro de ahora, quedó un dato en un mensaje que pasa el control (o hay
 *                una revisión que no se entiende). Vale para una corrida abierta, cerrada o descartada;
 *  - discarded   descartada sin ningún dato confirmado: no cuenta;
 *  - incomplete  la muestra es más chica que la que pide la regla: no puede pasar;
 *  - open        todavía en revisión;
 *  - passed      cerrada, completa, con el filtro de ahora y sin ningún dato.
 */
export type RunVerdict = "open" | "discarded" | "stale" | "incomplete" | "failed" | "passed";

/** Qué vale una corrida para la regla de paso. `requiredSample`: cuántas conversaciones pide la regla. */
export function runVerdict(run: RunState, summary: RunSummary, requiredSample: number): RunVerdict {
  if (!run.current) return run.status === "DISCARDED" ? "discarded" : "stale";
  if (summary.leaksPassingControl > 0 || summary.unreadable > 0) return "failed";
  if (run.status === "DISCARDED") return "discarded";
  if (run.sampleSize < requiredSample || summary.conversations < requiredSample) return "incomplete";
  if (run.status !== "CLOSED" || !summary.readyToClose) return "open";
  return "passed";
}

export type LeakTestGate =
  | { ok: true; runNumber: number }
  | { ok: false; reason: "no_run" }
  | { ok: false; reason: Exclude<RunVerdict, "passed" | "discarded">; runNumber: number };

/**
 * La regla de paso. Con el filtro de ahora: ninguna corrida con un dato confirmado, y al menos
 * una que pasó. Si no, dice qué le pasa a la última corrida que no se descartó.
 */
export function leakTestGate(runs: readonly { number: number; verdict: RunVerdict }[]): LeakTestGate {
  const newest = (verdict: RunVerdict) => runs.filter((r) => r.verdict === verdict).sort((a, b) => b.number - a.number)[0];
  const failed = newest("failed");
  if (failed) return { ok: false, reason: "failed", runNumber: failed.number };
  const passed = newest("passed");
  if (passed) return { ok: true, runNumber: passed.number };
  const last = runs.filter((r) => r.verdict !== "discarded").sort((a, b) => b.number - a.number)[0];
  if (!last) return { ok: false, reason: "no_run" };
  return { ok: false, reason: last.verdict as Exclude<RunVerdict, "passed" | "discarded">, runNumber: last.number };
}
