/**
 * Ida y vuelta entre la bandeja y una conversación. PURO.
 *
 * La bandeja guarda en la pestaña (sessionStorage) cómo está: estado, operador, búsqueda, orden
 * y página. La conversación arma con eso "Volver a la bandeja". No va en la URL de la
 * conversación: lo buscado puede ser el nombre o el teléfono de un cliente, y ese enlace se
 * comparte. Lo guardado se vuelve a validar con las mismas funciones que usa la bandeja: lo
 * que no es válido se descarta, y sin nada válido se vuelve a /call-center.
 */
import { inboxHref, parsePage, parseQuery, parseSort } from "./inbox-pagination";
import { operatorFilterValue, parseOperatorFilter } from "./operator-display";
import { parseStatus } from "./status-display";

export interface InboxReturnParams {
  status?: string;
  operator?: string;
  q?: string;
  sort?: string;
  page?: string;
}

/** Clave de sessionStorage donde la bandeja deja su enlace actual. */
export const INBOX_RETURN_KEY = "call-center:bandeja";

/** Enlace de la bandeja a partir de sus parámetros, descartando lo que no es válido. */
export function inboxReturnHref(params: InboxReturnParams): string {
  return inboxHref(
    parseStatus(params.status),
    parsePage(params.page),
    operatorFilterValue(parseOperatorFilter(params.operator)),
    { q: parseQuery(params.q), sort: parseSort(params.sort) },
  );
}

/** Enlace de vuelta a la bandeja a partir de lo guardado en la pestaña; sin nada, /call-center. */
export function inboxReturnFromStored(stored: string | null | undefined): string {
  if (typeof stored !== "string" || stored.length > 1024) return "/call-center";
  const at = stored.indexOf("?");
  if (stored.slice(0, at === -1 ? stored.length : at) !== "/call-center" || at === -1) return "/call-center";
  const params = new URLSearchParams(stored.slice(at + 1));
  const one = (k: string) => (params.getAll(k).length === 1 ? params.get(k) ?? undefined : undefined);
  return inboxReturnHref({ status: one("status"), operator: one("operator"), q: one("q"), sort: one("sort"), page: one("page") });
}
