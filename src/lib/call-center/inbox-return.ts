/**
 * Ida y vuelta entre la bandeja y una conversación. PURO.
 *
 * Al abrir una conversación desde la lista, se guarda en la pestaña (sessionStorage) cómo está
 * la bandeja: estado, operador, búsqueda, orden y página. La conversación arma con eso "Volver
 * a la bandeja". No va en la URL de la conversación: lo buscado puede ser el nombre o el
 * teléfono de un cliente, y ese enlace se comparte.
 *
 * Lo guardado vale solo para esa conversación y para quien la abrió: entrando a otra (desde
 * Métricas, o por un enlace), o con otro usuario en la misma pestaña, se vuelve a /call-center.
 * Además se vuelve a validar con las mismas funciones que usa la bandeja.
 */
import { inboxHref, parsePage, parseSealed, parseSort, parseStuck } from "./inbox-pagination";
import { operatorFilterValue, parseOperatorFilter } from "./operator-display";
import { parseStatus } from "./status-display";

export interface InboxReturnParams {
  status?: string;
  operator?: string;
  /** Lo buscado, cerrado (inbox-search.ts). */
  b?: string;
  sort?: string;
  page?: string;
  trabados?: string;
}

/** Clave de sessionStorage donde queda de qué bandeja se salió. */
export const INBOX_RETURN_KEY = "call-center:bandeja";

/** Enlace de la bandeja a partir de sus parámetros, descartando lo que no es válido. */
export function inboxReturnHref(params: InboxReturnParams): string {
  return inboxHref(
    parseStatus(params.status),
    parsePage(params.page),
    operatorFilterValue(parseOperatorFilter(params.operator)),
    { sealed: parseSealed(params.b), sort: parseSort(params.sort), stuck: parseStuck(params.trabados) },
  );
}

/** De quién es y para qué conversación vale lo guardado. */
export interface InboxReturnOwner {
  userId: string;
  conversationId: string;
}

/** Lo que se guarda al abrir una conversación desde la lista. */
export function inboxReturnToStore(owner: InboxReturnOwner, inbox: string): string {
  return JSON.stringify({ u: owner.userId, c: owner.conversationId, h: inbox });
}

/** Si lo guardado es de otro usuario: hay que borrarlo (puede tener lo que buscó). */
export function storedIsFromAnotherUser(stored: string | null | undefined, userId: string): boolean {
  const v = readStored(stored);
  return stored != null && (v === null || v.u !== userId);
}

/**
 * Enlace de vuelta a la bandeja: el guardado, si es de este usuario y de esta conversación;
 * si no, /call-center.
 */
export function inboxReturnFor(stored: string | null | undefined, owner: InboxReturnOwner): string {
  const v = readStored(stored);
  return v && v.u === owner.userId && v.c === owner.conversationId ? inboxHrefFromStored(v.h) : "/call-center";
}

function readStored(stored: string | null | undefined): { u: string; c: string; h: string } | null {
  if (typeof stored !== "string" || stored.length > 2048) return null;
  try {
    const v: unknown = JSON.parse(stored);
    if (typeof v !== "object" || v === null) return null;
    const { u, c, h } = v as Record<string, unknown>;
    return typeof u === "string" && typeof c === "string" && typeof h === "string" ? { u, c, h } : null;
  } catch { return null; }
}

function inboxHrefFromStored(stored: string): string {
  const at = stored.indexOf("?");
  if (stored.slice(0, at === -1 ? stored.length : at) !== "/call-center" || at === -1) return "/call-center";
  const params = new URLSearchParams(stored.slice(at + 1));
  const one = (k: string) => (params.getAll(k).length === 1 ? params.get(k) ?? undefined : undefined);
  return inboxReturnHref({ status: one("status"), operator: one("operator"), b: one("b"), sort: one("sort"), page: one("page"), trabados: one("trabados") });
}
