/**
 * Prueba de fuga: las reglas de la revisión y la regla de paso.
 *
 * Quien revisa una conversación dice "limpia" o "quedó un dato". Si quedó, marca en qué
 * mensaje y de qué tipo, de una lista cerrada. No hay texto libre en ningún lado: el dato que
 * se escapó no se vuelve a escribir. Lo marcado lo confirma una segunda persona.
 *
 * REGLA DE PASO. Antes de la primera llamada al modelo con datos reales tiene que existir una
 * corrida cerrada, con la muestra completa, hecha con el mismo código de filtro y de control
 * que va a salir, y sin ningún dato confirmado en un mensaje que llegue al modelo. Un dato en
 * un mensaje que el control final frena no llega al modelo: se cuenta aparte y no la rompe.
 * La compuerta mira la última corrida que no se descartó.
 *
 * PURO.
 */
import { LEAK_CODES, type LeakCode } from "../core/final-check";
import { LEAK_TEST_AUTHORS, type LeakTestAuthor, type LeakTestMessage } from "./evaluate";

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

/** Cuántas marcas, como mucho, lleva una revisión. */
const MAX_FLAGS = 500;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const onlyKeys = (v: Record<string, unknown>, keys: readonly string[]) => Object.keys(v).every((k) => keys.includes(k));
const isIndex = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1_000_000;
const isKind = (v: unknown): v is LeakKind => typeof v === "string" && (LEAK_KINDS as readonly string[]).includes(v);
const isAuthor = (v: unknown): v is LeakTestAuthor => typeof v === "string" && (LEAK_TEST_AUTHORS as readonly string[]).includes(v);

export type ReviewInput =
  | { ok: true; verdict: "CLEAN" }
  | { ok: true; verdict: "LEAK"; flags: { i: number; kind: LeakKind }[] }
  | { ok: false };

/** Lo que manda quien revisa. Cualquier campo de más lo invalida: acá no entra texto. */
export function parseReviewInput(body: unknown): ReviewInput {
  if (!isRecord(body) || !onlyKeys(body, ["verdict", "flags"])) return { ok: false };
  const raw = body.flags === undefined ? [] : body.flags;
  if (!Array.isArray(raw) || raw.length > MAX_FLAGS) return { ok: false };
  const flags: { i: number; kind: LeakKind }[] = [];
  for (const f of raw) {
    if (!isRecord(f) || !onlyKeys(f, ["i", "kind"]) || !isIndex(f.i) || !isKind(f.kind)) return { ok: false };
    if (flags.some((x) => x.i === f.i)) return { ok: false };
    flags.push({ i: f.i, kind: f.kind });
  }
  if (body.verdict === "CLEAN") return flags.length === 0 ? { ok: true, verdict: "CLEAN" } : { ok: false };
  if (body.verdict === "LEAK") return flags.length > 0 ? { ok: true, verdict: "LEAK", flags: flags.sort((a, b) => a.i - b.i) } : { ok: false };
  return { ok: false };
}

/** Las marcas, con el autor del mensaje y si el control lo frena. `null` si alguna apunta a un mensaje que no existe. */
export function buildFlags(flags: readonly { i: number; kind: LeakKind }[], messages: readonly Pick<LeakTestMessage, "author" | "stopped">[]): Flag[] | null {
  const out: Flag[] = [];
  for (const f of flags) {
    const m = messages[f.i];
    if (!m) return null;
    out.push({ i: f.i, kind: f.kind, author: m.author, stopped: m.stopped.length > 0 });
  }
  return out;
}

export type ConfirmInput = { ok: true; confirmed: number[] } | { ok: false };

/** Lo que manda la segunda persona: las marcas con las que está de acuerdo. Vacío: ninguna. */
export function parseConfirmInput(body: unknown): ConfirmInput {
  if (!isRecord(body) || !onlyKeys(body, ["confirmed"]) || !Array.isArray(body.confirmed) || body.confirmed.length > MAX_FLAGS) return { ok: false };
  const confirmed: number[] = [];
  for (const i of body.confirmed) {
    if (!isIndex(i) || confirmed.includes(i)) return { ok: false };
    confirmed.push(i);
  }
  return { ok: true, confirmed: confirmed.sort((a, b) => a - b) };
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

/** Las marcas guardadas. Una que no tiene la forma esperada invalida la lista entera. */
export function parseStoredFlags(value: unknown): Flag[] {
  if (!Array.isArray(value)) return [];
  const out: Flag[] = [];
  for (const f of value) {
    if (!isRecord(f) || !isIndex(f.i) || !isKind(f.kind) || !isAuthor(f.author) || typeof f.stopped !== "boolean") return [];
    out.push({ i: f.i, kind: f.kind, author: f.author, stopped: f.stopped });
  }
  return out;
}

// ── El resumen y la regla de paso ────────────────────────────────────────────────────

export const RUN_STATUSES = ["REVIEW", "CLOSED", "DISCARDED"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export interface RunState {
  status: RunStatus;
  filterFingerprint: string;
  sampleRequested: number;
  sampleSize: number;
}

export interface ItemState {
  review: "CLEAN" | "LEAK" | null;
  confirmation: "CONFIRMED" | "REJECTED" | null;
  /** Las marcas que confirmó la segunda persona. Vacío si no confirmó ninguna. */
  confirmedFlags: Flag[];
  messageCount: number;
  stoppedCount: number;
  filterFailed: boolean;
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
  /** Conversaciones con un dato confirmado en un mensaje que llega al modelo. */
  leaksReachingModel: number;
  /** Conversaciones con datos confirmados solo en mensajes que el control frena. */
  leaksStoppedOnly: number;
  /** Marcas confirmadas, por tipo. */
  byKind: Record<LeakKind, { reaching: number; stopped: number }>;
  messages: number;
  stoppedMessages: number;
  /** Conversaciones donde el control frena todos los mensajes: no llegarían al modelo. */
  fullyStopped: number;
  /** Conversaciones donde el filtro no se pudo armar: el agente no le manda nada al modelo. */
  filterFailed: number;
  /** Todo revisado y todo lo marcado con su segunda persona. */
  readyToClose: boolean;
}

export function summarizeRun(items: readonly ItemState[]): RunSummary {
  const byKind = Object.fromEntries(LEAK_KINDS.map((k) => [k, { reaching: 0, stopped: 0 }])) as RunSummary["byKind"];
  const s: RunSummary = {
    conversations: items.length, pending: 0, clean: 0, awaitingConfirmation: 0, confirmed: 0, rejected: 0, leaksReachingModel: 0,
    leaksStoppedOnly: 0, byKind, messages: 0, stoppedMessages: 0, fullyStopped: 0, filterFailed: 0, readyToClose: false,
  };
  for (const it of items) {
    s.messages += it.messageCount;
    s.stoppedMessages += it.stoppedCount;
    if (it.filterFailed) s.filterFailed++;
    else if (it.messageCount > 0 && it.stoppedCount === it.messageCount) s.fullyStopped++;
    if (it.review === null) s.pending++;
    else if (it.review === "CLEAN") s.clean++;
    else if (it.confirmation === null) s.awaitingConfirmation++;
    else if (it.confirmation === "REJECTED" || it.confirmedFlags.length === 0) s.rejected++;
    else {
      s.confirmed++;
      if (it.confirmedFlags.some((f) => !f.stopped)) s.leaksReachingModel++; else s.leaksStoppedOnly++;
      for (const f of it.confirmedFlags) byKind[f.kind][f.stopped ? "stopped" : "reaching"]++;
    }
  }
  s.readyToClose = s.pending === 0 && s.awaitingConfirmation === 0;
  return s;
}

export type RunVerdict = "open" | "discarded" | "stale" | "incomplete" | "failed" | "passed";

/** Qué vale una corrida para la regla de paso, con el código de filtro y de control de ahora. */
export function runVerdict(run: RunState, summary: RunSummary, currentFingerprint: string): RunVerdict {
  if (run.status === "DISCARDED") return "discarded";
  if (run.status !== "CLOSED" || !summary.readyToClose) return "open";
  if (run.filterFingerprint !== currentFingerprint) return "stale";
  if (run.sampleSize < run.sampleRequested || summary.conversations < run.sampleRequested) return "incomplete";
  return summary.leaksReachingModel > 0 ? "failed" : "passed";
}

export type LeakTestGate =
  | { ok: true; runNumber: number }
  | { ok: false; reason: "no_run" }
  | { ok: false; reason: Exclude<RunVerdict, "passed" | "discarded">; runNumber: number };

/** La regla de paso: decide la última corrida que no se descartó. */
export function leakTestGate(runs: readonly { number: number; verdict: RunVerdict }[]): LeakTestGate {
  const last = runs.filter((r) => r.verdict !== "discarded").sort((a, b) => b.number - a.number)[0];
  if (!last) return { ok: false, reason: "no_run" };
  if (last.verdict === "passed") return { ok: true, runNumber: last.number };
  return { ok: false, reason: last.verdict as Exclude<RunVerdict, "passed" | "discarded">, runNumber: last.number };
}
