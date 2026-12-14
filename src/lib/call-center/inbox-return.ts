/**
 * Ida y vuelta entre la bandeja y una conversación. PURO.
 *
 * Al abrir una conversación desde la lista, el enlace lleva el estado de la bandeja (estado,
 * operador, búsqueda, orden y página). La conversación arma con eso "Volver a la bandeja".
 * Cada valor se vuelve a validar con las mismas funciones que usa la bandeja: lo que no es
 * válido se descarta, y sin nada válido se vuelve a /call-center.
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

/** Enlace a una conversación que conserva el estado de la bandeja de la que se sale. */
export function conversationHref(id: string, inbox: string): string {
  const at = inbox.indexOf("?");
  return at === -1 ? `/call-center/${id}` : `/call-center/${id}${inbox.slice(at)}`;
}

/** Enlace de vuelta a la bandeja, con el estado que trajo la conversación en su URL. */
export function inboxReturnHref(params: InboxReturnParams): string {
  return inboxHref(
    parseStatus(params.status),
    parsePage(params.page),
    operatorFilterValue(parseOperatorFilter(params.operator)),
    { q: parseQuery(params.q), sort: parseSort(params.sort) },
  );
}
