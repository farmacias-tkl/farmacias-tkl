/**
 * Paginación de la bandeja del Call Center. PURO.
 *
 * La bandeja traía y dibujaba TODAS las conversaciones (más de 22.000): la página pesaba
 * decenas de MB. Ahora trae de a INBOX_PAGE_SIZE, de la más reciente a la más antigua.
 */

export const INBOX_PAGE_SIZE = 50;

/** ?page= → número de página válido (1 en adelante). Cualquier valor raro → 1. */
export function parsePage(value: string | undefined): number {
  if (!value || !/^\d{1,6}$/.test(value)) return 1;
  const n = Number(value);
  return n >= 1 ? n : 1;
}

export interface InboxPageInfo {
  /** Página efectiva: si se pide una posterior a la última, es la última. */
  page: number;
  totalPages: number;
  /** Filas a saltear en la consulta. */
  skip: number;
  /** Posición de la primera y la última fila mostradas (1 en adelante); 0 si no hay filas. */
  from: number;
  to: number;
  hasPrev: boolean;
  hasNext: boolean;
}

export function inboxPageInfo(total: number, requestedPage: number, pageSize: number = INBOX_PAGE_SIZE): InboxPageInfo {
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, requestedPage), totalPages);
  const skip = (page - 1) * pageSize;
  return {
    page,
    totalPages,
    skip,
    from: total === 0 ? 0 : skip + 1,
    to: Math.min(total, skip + pageSize),
    hasPrev: page > 1,
    hasNext: page < totalPages,
  };
}

/** Orden de la bandeja: por actividad reciente (el de siempre) o por mayor espera. */
export type InboxSort = "recent" | "wait";

/** ?sort= → orden válido. Solo "espera" cambia el orden; cualquier otro valor es el de siempre. */
export function parseSort(value: string | undefined): InboxSort {
  return value === "espera" ? "wait" : "recent";
}

/** ?trabados= → filtro "Trabados en el bot". Solo "1" lo activa. */
export function parseStuck(value: string | undefined): boolean {
  return value === "1";
}

/** Largo máximo de lo que se busca. */
export const INBOX_QUERY_MAX = 80;

/** ?b= → lo buscado, cerrado (inbox-search.ts lo abre). null si no tiene esa forma. */
export function parseSealed(value: string | undefined): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_-]{80,600}$/.test(value) ? value : null;
}

/** Texto a buscar, sin espacios de más y con largo acotado; null si queda vacío. */
export function parseQuery(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const q = value.replace(/\s+/g, " ").trim().slice(0, INBOX_QUERY_MAX).trim();
  return q === "" ? null : q;
}

/** Dígitos de lo buscado, para buscar por teléfono. Con menos de 3 no se busca por teléfono. */
export function queryDigits(q: string | null): string | null {
  const digits = (q ?? "").replace(/\D/g, "");
  return digits.length >= 3 ? digits : null;
}

/**
 * Enlace de la bandeja conservando los filtros de estado, de operador y de trabados en el
 * bot, lo buscado y el orden. La página 1 y el orden de siempre no van en la URL. Lo buscado va
 * cerrado (`sealed`): el texto puede ser un nombre o un teléfono y la URL queda en los registros.
 */
export function inboxHref(
  status: string | null, page: number, operator: string | null = null,
  extra: { sealed?: string | null; sort?: InboxSort; stuck?: boolean } = {},
): string {
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (operator) params.set("operator", operator);
  if (extra.stuck) params.set("trabados", "1");
  if (extra.sealed) params.set("b", extra.sealed);
  if (extra.sort === "wait") params.set("sort", "espera");
  if (page > 1) params.set("page", String(page));
  const qs = params.toString();
  return qs ? `/call-center?${qs}` : "/call-center";
}
