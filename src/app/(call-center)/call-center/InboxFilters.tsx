"use client";
import Link from "next/link";
import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Search, X } from "lucide-react";
import { INBOX_QUERY_MAX, inboxHref, parseQuery, type InboxSort } from "@/lib/call-center/inbox-pagination";

interface Props {
  status: string | null;
  operator: string | null;
  q: string | null;
  sort: InboxSort;
  statuses: Array<{ value: string; label: string }>;
  operators: Array<{ value: string; label: string }>;
}

/** Pausa al escribir antes de buscar sola. Con Enter busca en el momento. */
const SEARCH_DELAY_MS = 500;

const control = "h-9 rounded-lg border border-gray-300 bg-white text-[13px] text-gray-800 focus:border-[#1E2D5A] focus:outline-none focus:ring-1 focus:ring-[#1E2D5A]";

// Filtros de la bandeja en una línea: buscador, estado, operador y orden. Se aplican al
// elegirlos y quedan en la URL (el enlace se puede guardar o compartir y "atrás" vuelve al
// filtro anterior). Cualquier cambio vuelve a la página 1. Sin JavaScript es un formulario
// GET común, con su botón.
export default function InboxFilters({ status, operator, q, sort, statuses, operators }: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [text, setText] = useState(q ?? "");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Si la URL cambia por otro lado (atrás, un enlace), el cuadro muestra lo que se está
  // buscando. Mientras se escribe no se toca: lo escrito ya equivale a lo buscado.
  useEffect(() => { setText((t) => (parseQuery(t) === q ? t : q ?? "")); }, [q]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const href = (next: { status?: string | null; operator?: string | null; q?: string | null; sort?: InboxSort }) =>
    inboxHref(
      next.status !== undefined ? next.status : status, 1,
      next.operator !== undefined ? next.operator : operator,
      { q: next.q !== undefined ? next.q : q, sort: next.sort ?? sort },
    );
  const go = (url: string, replace = false) => startTransition(() => (replace ? router.replace(url) : router.push(url)));

  const search = (value: string, replace: boolean) => {
    if (timer.current) clearTimeout(timer.current);
    const next = parseQuery(value);
    if (next !== q) go(href({ q: next }), replace);
  };
  const onType = (value: string) => {
    setText(value);
    if (timer.current) clearTimeout(timer.current);
    // Al escribir se reemplaza la entrada del historial: "atrás" no pasa letra por letra.
    timer.current = setTimeout(() => search(value, true), SEARCH_DELAY_MS);
  };

  return (
    <form
      method="get"
      action="/call-center"
      role="search"
      aria-busy={pending}
      onSubmit={(e) => { e.preventDefault(); search(text, false); }}
      className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2"
    >
      {status && <input type="hidden" name="status" value={status} />}

      <div className="relative w-full sm:w-72">
        <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
        <input
          type="search"
          name="q"
          value={text}
          maxLength={INBOX_QUERY_MAX}
          onChange={(e) => onType(e.target.value)}
          placeholder="Buscar por nombre o teléfono"
          aria-label="Buscar por nombre o teléfono del cliente"
          autoComplete="off"
          className={`${control} w-full pl-8 pr-8 [&::-webkit-search-cancel-button]:hidden`}
        />
        {text !== "" && (
          <button
            type="button"
            onClick={() => { setText(""); search("", false); }}
            aria-label="Borrar la búsqueda"
            className="absolute right-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded text-gray-400 hover:text-gray-700"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      <div role="group" aria-label="Estado" className="flex flex-wrap items-center gap-1.5">
        {[{ value: "", label: "Todas" }, ...statuses].map((s) => {
          const active = (status ?? "") === s.value;
          return (
            <Link
              key={s.value || "todas"}
              href={href({ status: s.value || null })}
              aria-current={active ? "true" : undefined}
              className={`inline-flex h-9 items-center rounded-full border px-3.5 text-[13px] font-medium no-underline ${
                active ? "border-gray-900 bg-gray-900 text-white" : "border-gray-200 bg-white text-gray-700 hover:border-gray-400"
              }`}
            >
              {s.label}
            </Link>
          );
        })}
      </div>

      <label className="flex items-center gap-1.5 text-[13px] font-semibold text-gray-700">
        Operador
        <select
          name="operator"
          value={operator ?? ""}
          onChange={(e) => go(href({ operator: e.target.value || null }))}
          className={`${control} max-w-[14rem] px-2 font-normal`}
        >
          <option value="">Todos</option>
          {operators.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </label>

      <label className="flex items-center gap-1.5 text-[13px] font-semibold text-gray-700">
        Orden
        <select
          name="sort"
          value={sort === "wait" ? "espera" : ""}
          onChange={(e) => go(href({ sort: e.target.value === "espera" ? "wait" : "recent" }))}
          className={`${control} px-2 font-normal`}
        >
          <option value="">Actividad reciente</option>
          <option value="espera">Mayor espera</option>
        </select>
      </label>

      <noscript>
        <button type="submit" className="h-9 rounded-lg border border-gray-900 bg-gray-900 px-3.5 text-[13px] font-medium text-white">Aplicar</button>
      </noscript>
    </form>
  );
}
