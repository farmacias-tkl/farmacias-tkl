"use client";
import Link from "next/link";
import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Search, X } from "lucide-react";
import { latestOnly, requestSeal } from "@/lib/call-center/search-navigation";
import { INBOX_QUERY_MAX, inboxHref, parseQuery, type InboxSort } from "@/lib/call-center/inbox-pagination";

interface Props {
  status: string | null;
  operator: string | null;
  q: string | null;
  /** Lo mismo que `q`, cerrado: es lo que va en la URL. */
  sealed: string | null;
  sort: InboxSort;
  /** Filtro "Trabados en el bot" activo. */
  stuck: boolean;
  /** La página que se está mostrando. */
  page: number;
  statuses: Array<{ value: string; label: string }>;
  operators: Array<{ value: string; label: string }>;
}

/** Una bandeja: lo buscado, los filtros, el orden y la página. Cualquier cambio desde acá vuelve a la primera. */
interface View { status: string | null; operator: string | null; q: string | null; sort: InboxSort; stuck: boolean; page: number }
const viewKey = (v: View) => JSON.stringify([v.status, v.operator, v.q, v.sort, v.stuck, v.page]);

/** Pausa al escribir antes de buscar sola. Con Enter busca en el momento. */
const SEARCH_DELAY_MS = 500;

const control = "h-9 rounded-lg border border-gray-300 bg-white text-[13px] text-gray-800 focus:border-[#1E2D5A] focus:outline-none focus:ring-1 focus:ring-[#1E2D5A]";

// Filtros de la bandeja en una línea: buscador, estado, trabados en el bot, operador y orden. Se aplican al
// elegirlos y quedan en la URL (el enlace se puede guardar o compartir y "atrás" vuelve al
// filtro anterior). Lo buscado va cerrado: puede ser el nombre o el teléfono de un cliente. Cualquier
// cambio vuelve a la página 1. Sin JavaScript es un formulario común, con su botón; manda el texto en el
// cuerpo y vuelve a la bandeja con la búsqueda cerrada.
export default function InboxFilters({ status, operator, q, sealed, sort, stuck, page, statuses, operators }: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [text, setText] = useState(q ?? "");
  const [sealing, setSealing] = useState(false);
  const [failed, setFailed] = useState(false);
  // Lo que se pidió con el interruptor de trabados mientras carga la vista. `null`: lo que se ve.
  const [wantStuck, setWantStuck] = useState<boolean | null>(null);
  const turns = useRef(latestOnly()).current;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const form = useRef<HTMLFormElement>(null);
  // La bandeja que se está mostrando, la última que se pidió desde acá (texto, filtros y orden juntos) y las
  // anteriores que todavía pueden estar cargando.
  const shown = useRef<View>({ status, operator, q, sort, stuck, page });
  shown.current = { status, operator, q, sort, stuck, page };
  const latest = useRef<View>(shown.current);
  const sent = useRef(new Set<string>());
  // Lo que se pidió y no se pudo cerrar (falló el servidor): buscar de nuevo lo mismo lo reintenta tal cual, con sus filtros.
  const retry = useRef<View | null>(null);
  const here = viewKey(shown.current);

  // El cuadro tiene un borrador (lo que se escribe) y la URL tiene lo buscado. Cuando llega
  // una búsqueda que mandó este mismo cuadro, el borrador NO se toca: si era una anterior y
  // la persona siguió escribiendo, pisarlo le borraría letras. Solo cuando la URL cambia por
  // otro lado (atrás, adelante, un enlace) el cuadro pasa a mostrar lo que se está buscando, y
  // una búsqueda que todavía se estaba preparando ya no vale. Se compara la bandeja entera: volver
  // atrás puede cambiar un filtro y dejar el mismo texto.
  useEffect(() => {
    if (here === viewKey(latest.current)) { sent.current.clear(); return; }
    if (sent.current.delete(here)) return;
    sent.current.clear();
    retry.current = null;
    setFailed(false); setWantStuck(null);
    latest.current = shown.current;
    if (timer.current) clearTimeout(timer.current);
    turns.cancel();
    setSealing(false);
    setText(shown.current.q ?? "");
  }, [here, turns]);
  // Llegó una vista: el interruptor muestra la que se ve.
  useEffect(() => { setWantStuck(null); }, [here]);
  // Atrás o adelante: lo que se estaba preparando ya no vale, aunque solo cambie la página.
  useEffect(() => {
    const onHistory = () => {
      if (timer.current) clearTimeout(timer.current);
      turns.cancel();
      setSealing(false);
      sent.current.clear();
      retry.current = null;
      setFailed(false); setWantStuck(null);
      latest.current = shown.current;
      // Dos entradas pueden mostrar la misma bandeja: lo escrito y cancelado vuelve a ser lo que se ve.
      setText(shown.current.q ?? "");
    };
    window.addEventListener("popstate", onHistory);
    return () => window.removeEventListener("popstate", onHistory);
  }, [turns]);
  // Elegir un enlace de afuera del buscador (abrir una conversación, otra página de la bandeja) ya es irse, aunque
  // tarde en cargar: la búsqueda que se estaba preparando no puede salir después y llevar a otro lado. Lo escrito
  // sin buscar vuelve a ser lo que se ve. Abrirlo en otra pestaña no es irse.
  useEffect(() => {
    const onLeave = (e: MouseEvent) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      const link = e.target instanceof Element ? e.target.closest("a") : null;
      if (link === null || !link.href || (link.target !== "" && link.target !== "_self") || form.current?.contains(link)) return;
      if (timer.current) clearTimeout(timer.current);
      turns.cancel();
      setSealing(false);
      // Lo cancelado no cuenta como pedido: escribirlo de nuevo lo busca.
      sent.current.clear();
      retry.current = null;
      setFailed(false); setWantStuck(null);
      latest.current = shown.current;
      setText(shown.current.q ?? "");
    };
    document.addEventListener("click", onLeave, true);
    return () => document.removeEventListener("click", onLeave, true);
  }, [turns]);
  // Al salir de la bandeja no queda ninguna búsqueda que después la traiga de vuelta.
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); turns.cancel(); }, [turns]);

  // Todo enlace y todo cambio de filtro lleva el texto que está escrito en el cuadro, aunque
  // todavía no se haya buscado: así elegir un estado mientras se escribe no pierde ninguno de
  // los dos.
  const draft = parseQuery(text);
  type Next = { status?: string | null; operator?: string | null; sort?: InboxSort; stuck?: boolean };
  // Los enlaces a la vista llevan la última búsqueda hecha. Lo que se está escribiendo se suma al elegirlos (go).
  const href = (next: Next) =>
    inboxHref(
      next.status !== undefined ? next.status : status, 1,
      next.operator !== undefined ? next.operator : operator,
      { sealed, sort: next.sort ?? sort, stuck: next.stuck ?? stuck },
    );
  /**
   * Navega llevando `nextQ` como búsqueda y cancela la automática pendiente: hay una sola navegación. Si
   * ese texto todavía no está cerrado, primero se lo pide al servidor; nunca navega con el texto a la vista.
   */
  const go = async (next: Next, nextQ: string | null, replace = false) => {
    if (timer.current) clearTimeout(timer.current);
    sent.current.add(viewKey(latest.current));
    // Parte de lo último que se pidió, no de lo que se ve: un filtro recién elegido puede no haber llegado todavía.
    const target: View = { ...(retry.current ?? latest.current), ...next, q: nextQ, page: 1 };
    retry.current = null;
    latest.current = target;
    setFailed(false);
    const open = (search: string | null) => {
      const url = inboxHref(target.status, 1, target.operator, { sealed: search, sort: target.sort, stuck: target.stuck });
      startTransition(() => (replace ? router.replace(url) : router.push(url)));
    };
    if (nextQ === null || nextQ === q) { turns.cancel(); setSealing(false); open(nextQ === null ? null : sealed); return; }
    setSealing(true);
    try {
      const done = await turns.run(() => requestSeal(nextQ));
      if (done === null) return;
      setSealing(false);
      open(done.value);
    } catch {
      // Queda como estaba, con lo escrito en el cuadro: se puede volver a buscar.
      latest.current = shown.current;
      retry.current = target;
      setWantStuck(null);
      setSealing(false);
      setFailed(true);
    }
  };

  const search = (value: string, replace: boolean) => {
    if (timer.current) clearTimeout(timer.current);
    const next = parseQuery(value);
    if (next !== latest.current.q || retry.current !== null) void go({}, next, replace);
  };
  const onType = (value: string) => {
    setText(value);
    if (timer.current) clearTimeout(timer.current);
    // Al escribir se reemplaza la entrada del historial: "atrás" no pasa letra por letra.
    timer.current = setTimeout(() => search(value, true), SEARCH_DELAY_MS);
  };

  return (
    <form
      ref={form}
      method="post"
      action="/api/call-center/search"
      role="search"
      aria-busy={pending || sealing}
      onSubmit={(e) => { e.preventDefault(); search(text, false); }}
      className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2"
    >
      {status && <input type="hidden" name="status" value={status} />}
      {stuck && <input type="hidden" name="trabados" value="1" />}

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
              onClick={(e) => {
                // Con una tecla de abrir en otra pestaña se deja al navegador.
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                e.preventDefault();
                void go({ status: s.value || null }, draft);
              }}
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

      {/* Se prende y se apaga; se combina con el estado, el operador y la búsqueda. */}
      <Link
        href={href({ stuck: !stuck })}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          e.preventDefault();
          // Sobre lo último que se pidió, no sobre lo que se ve: dos clics mientras carga vuelven a como estaba.
          const next = !latest.current.stuck;
          setWantStuck(next);
          void go({ stuck: next }, draft);
        }}
        role="switch"
        aria-checked={wantStuck ?? stuck}
        title="Sin respuesta de un operador y con el mensaje de opción inválida del bot repetido"
        className={`inline-flex h-9 items-center rounded-full border px-3.5 text-[13px] font-medium no-underline ${
          (wantStuck ?? stuck) ? "border-[#9A3412] bg-[#FFEDD5] text-[#9A3412]" : "border-gray-200 bg-white text-gray-700 hover:border-gray-400"
        }`}
      >
        Trabados en el bot
      </Link>

      <label className="flex items-center gap-1.5 text-[13px] font-semibold text-gray-700">
        Operador
        <select
          name="operator"
          value={operator ?? ""}
          onChange={(e) => void go({ operator: e.target.value || null }, draft)}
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
          onChange={(e) => void go({ sort: e.target.value === "espera" ? "wait" : "recent" }, draft)}
          className={`${control} px-2 font-normal`}
        >
          <option value="">Actividad reciente</option>
          <option value="espera">Mayor espera</option>
        </select>
      </label>

      {failed && <p role="alert" className="w-full text-[13px] text-red-700">No se pudo buscar. Probá de nuevo; si venció tu sesión, volvé a entrar.</p>}

      <noscript>
        <button type="submit" className="h-9 rounded-lg border border-gray-900 bg-gray-900 px-3.5 text-[13px] font-medium text-white">Aplicar</button>
      </noscript>
    </form>
  );
}
