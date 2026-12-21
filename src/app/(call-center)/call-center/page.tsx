import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { STATUS_META, STATUS_ORDER, parseStatus } from "@/lib/call-center/status-display";
import { formatDateTimeAR } from "@/lib/dates/format";
import { INBOX_PAGE_SIZE, inboxHref, inboxPageInfo, parsePage, parseSealed, parseSort, parseStuck } from "@/lib/call-center/inbox-pagination";
import { openSearch, sealedInboxHref } from "@/lib/call-center/inbox-search";
import { countInbox, lastActivity, loadInboxConfig, loadInboxPageIds, loadInboxRowDetails } from "@/lib/call-center/inbox-list";
import { WAIT_META, previewText, rowWait, type RowWait } from "@/lib/call-center/inbox-row";
import { BOT_STUCK_META, botStuck, type BotStuck } from "@/lib/call-center/bot-stuck";
import { loadLastResponders } from "@/lib/call-center/operator-directory";
import { operatorFilterValue, operatorInfo, operatorOptions, operatorWhere, parseOperatorFilter } from "@/lib/call-center/operator-display";
import { assigneeAccount } from "@/lib/call-center/metrics/account-label";
import { formatMinutes } from "@/lib/call-center/metrics/format";
import { purgeOnVisit } from "@/lib/agent/leak-test/purge";
import InboxFilters from "./InboxFilters";
import ConversationRowLink from "./ConversationRowLink";
import { auth } from "@/lib/auth";

export const metadata = { title: "Call Center — Conversaciones" };

// Bandeja: conversaciones con filtro por estado, por operador y de trabadas en el bot,
// búsqueda por nombre o teléfono y dos órdenes (actividad reciente, mayor espera). Todo queda
// en la URL; lo buscado, cerrado, porque puede ser el nombre o el teléfono de un cliente
// (inbox-search.ts).
// "Operador" es la cuenta de Emozion asignada; el nombre sale de la configuración de métricas.
// Paginada: trae INBOX_PAGE_SIZE filas por página y solo las columnas que muestra.
//
// DISTRIBUCIÓN. La lista ocupa el ancho disponible (hasta 1.600 px). Es la primera columna de
// la bandeja: cuando se sumen la conversación y el Asistente IA al lado, van como columnas
// nuevas de la grilla `inbox-columns` de abajo, sin tocar la barra ni el layout.

// Columnas de la fila en pantallas anchas: cliente y vista previa · estado · operador ·
// espera · fecha. Las mismas en el encabezado y en cada fila, para que queden alineadas.
const ROW_GRID = "lg:grid lg:grid-cols-[minmax(0,1fr)_7.5rem_13rem_11.5rem_8.5rem] lg:items-start lg:gap-x-4";

function StatusBadge({ status }: { status: keyof typeof STATUS_META }) {
  const m = STATUS_META[status];
  return (
    <span style={{ display: "inline-block", padding: "1px 10px", borderRadius: 999, fontSize: 12, fontWeight: 600, whiteSpace: "nowrap", background: m.bg, color: m.fg, border: `1px solid ${m.border}` }}>
      {m.label}
    </span>
  );
}

export default async function CallCenterPage({
  searchParams,
}: {
  searchParams: { status?: string; page?: string; operator?: string; b?: string; q?: string; sort?: string; trabados?: string };
}) {
  // Un enlace de antes, con lo buscado a la vista: lleva a la misma bandeja con lo buscado cerrado.
  if (searchParams.q !== undefined) redirect(sealedInboxHref(searchParams));

  // El texto filtrado de la prueba de fuga se borra a los 30 días de cerrada la revisión. No hay
  // una tarea programada de la que colgarlo: corre cada vez que alguien entra a la bandeja,
  // sea quien sea (no muestra ni devuelve nada: solo vacía lo vencido). Solo desde producción,
  // y si falla la bandeja sigue (purge.ts).
  await purgeOnVisit(prisma, new Date(), { VERCEL_ENV: process.env.VERCEL_ENV, DATABASE_URL: process.env.DATABASE_URL });

  const userId = (await auth())?.user?.id ?? "";
  const now = new Date();
  const status = parseStatus(searchParams.status);
  const operator = parseOperatorFilter(searchParams.operator);
  const operatorValue = operatorFilterValue(operator);
  const given = parseSealed(searchParams.b);
  const q = given ? openSearch(given) : null;
  // Lo que no se puede abrir no se arrastra a los demás enlaces: se avisa y se muestra la bandeja sin búsqueda.
  const sealed = q ? given : null;
  const unreadable = searchParams.b !== undefined && q === null;
  const sort = parseSort(searchParams.sort);
  const stuck = parseStuck(searchParams.trabados);
  const { accounts, wait } = await loadInboxConfig(now);
  const filters = { status, operator, q, stuck };
  const href = (page: number) => inboxHref(status, page, operatorValue, { sealed, sort, stuck });

  const total = await countInbox(filters, accounts);
  const pageInfo = inboxPageInfo(total, parsePage(searchParams.page));
  const ids = await loadInboxPageIds(filters, accounts, sort, { skip: pageInfo.skip, take: INBOX_PAGE_SIZE });

  // Los ids y las columnas se leen en dos consultas. Si entre una y otra un evento resuelve o
  // reasigna una conversación, acá se vuelve a exigir el estado y el operador elegidos: esa
  // fila sale de esta página en vez de mostrarse con un estado que contradice el filtro.
  const found = await prisma.conversation.findMany({
    where: { id: { in: ids }, ...(status ? { status } : {}), ...operatorWhere(operator, accounts) },
    select: {
      id: true,
      status: true,
      updatedAt: true,
      customerPhoneSnapshot: true,
      customer: { select: { displayName: true, phone: true } },
      assignedTo: { select: { name: true } },
      externalAssigneeId: true,
      externalAssigneeType: true,
      _count: { select: { messages: true } },
    },
  });
  // La consulta de ids ya trae el orden; acá se respeta.
  const byId = new Map(found.map((c) => [c.id, c]));
  const conversations = ids.flatMap((id) => byId.get(id) ?? []);

  // Por fila: último operador que respondió (dato detectado), vista previa y espera.
  const [lastResponders, details] = await Promise.all([loadLastResponders(ids), loadInboxRowDetails(ids)]);

  return (
    <main className="mx-auto w-full max-w-[1600px] px-4 py-6 sm:px-6">
      <h1 className="text-[22px] font-bold text-gray-900">Conversaciones</h1>
      <p className="mb-4 mt-1 text-[13px] text-gray-500">
        Conversaciones de WhatsApp que llegan por Emozion. Para responderle al cliente, usá Emozion.
      </p>

      <InboxFilters
        status={status}
        operator={operatorValue}
        q={q}
        sealed={sealed}
        sort={sort}
        stuck={stuck}
        page={pageInfo.page}
        statuses={STATUS_ORDER.map((s) => ({ value: s, label: STATUS_META[s].label }))}
        operators={operatorOptions(accounts, operator)}
      />

      {unreadable && (
        <p role="status" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[13px] text-amber-900">
          La búsqueda de este enlace ya no se puede leer. Escribila de nuevo.
        </p>
      )}

      <div data-layout="inbox-columns" className="grid grid-cols-1 gap-4">
        <section aria-label="Lista de conversaciones" className="min-w-0">
          {conversations.length === 0 ? (
            <p className="py-8 text-center text-sm text-gray-400">
              No hay conversaciones{stuck ? " trabadas en el bot" : ""}{status ? ` en estado "${STATUS_META[status].label}"` : ""}{operator ? " para ese operador" : ""}{q ? ` que coincidan con "${q}"` : ""}.
            </p>
          ) : (
            <div className="overflow-hidden rounded-xl border border-gray-200 bg-white">
              <div aria-hidden className={`hidden border-b border-gray-200 bg-gray-50 px-4 py-2 text-[11px] font-semibold uppercase tracking-wide text-gray-500 ${ROW_GRID}`}>
                <span>Cliente y último mensaje</span>
                <span>Estado</span>
                <span>Operador</span>
                <span>Espera</span>
                <span className="text-right">Última actividad</span>
              </div>
              {conversations.map((c, i) => {
                const last = lastResponders.get(c.id);
                const op = operatorInfo(assigneeAccount(c.externalAssigneeId, c.externalAssigneeType), last?.account ?? null, accounts);
                const detail = details.get(c.id);
                const preview = previewText(detail?.last ?? null);
                const waiting = detail ? rowWait(detail, now, wait) : null;
                const stuckNow = detail ? botStuck({ ...detail, resolved: c.status === "RESUELTA" }, now) : null;
                return (
                  <ConversationRowLink
                    key={c.id}
                    conversationId={c.id}
                    userId={userId}
                    inbox={href(pageInfo.page)}
                    className={`block px-4 py-3 text-inherit no-underline hover:bg-gray-50 ${i === 0 ? "" : "border-t border-gray-100"} ${ROW_GRID}`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-semibold text-gray-900">
                          {c.customer.displayName ?? c.customerPhoneSnapshot ?? c.customer.phone}
                        </span>
                        {/* En el celular el estado va junto al nombre; en pantallas anchas, en su columna. */}
                        <span className="shrink-0 lg:hidden"><StatusBadge status={c.status} /></span>
                      </div>
                      <div className="mt-0.5 truncate text-[12.5px] text-gray-500">
                        {preview ? (
                          <><span className={preview.who === "Bot" ? "font-medium text-violet-700" : "font-medium text-gray-600"}>{preview.who}:</span> {preview.text}</>
                        ) : (
                          <span className="text-gray-400">{detail ? "Sin mensajes" : " "}</span>
                        )}
                      </div>
                    </div>
                    <div className="hidden lg:block"><StatusBadge status={c.status} /></div>
                    <div className="mt-1.5 min-w-0 text-[12.5px] lg:mt-0">
                      <OperatorCell op={op} takenBy={c.assignedTo?.name ?? null} />
                    </div>
                    <div className="mt-1.5 min-w-0 text-[12.5px] lg:mt-0">
                      <WaitCell waiting={waiting} stuck={stuckNow} />
                    </div>
                    <div className="mt-1.5 flex gap-2 text-xs text-gray-400 lg:mt-0 lg:block lg:text-right">
                      <div className="whitespace-nowrap text-gray-500">{formatDateTimeAR(lastActivity(c.updatedAt, detail?.lastMessageAt))}</div>
                      <div className="whitespace-nowrap">{c._count.messages} mensaje{c._count.messages === 1 ? "" : "s"}</div>
                    </div>
                  </ConversationRowLink>
                );
              })}
            </div>
          )}

          {/* Paginación */}
          {total > 0 && (
            <nav aria-label="Paginación" className="mt-4 flex flex-wrap items-center justify-between gap-3 text-[13px] text-gray-500">
              <span>
                Mostrando {pageInfo.from.toLocaleString("es-AR")} a {pageInfo.to.toLocaleString("es-AR")} de {total.toLocaleString("es-AR")}
              </span>
              <span className="flex gap-2">
                <PageLink label="← Anterior" href={href(pageInfo.page - 1)} enabled={pageInfo.hasPrev} />
                <PageLink label="Siguiente →" href={href(pageInfo.page + 1)} enabled={pageInfo.hasNext} />
              </span>
            </nav>
          )}
        </section>
      </div>
    </main>
  );
}

// Operador de la fila: el asignado (medido) y, si falta o es otra cuenta, el último en responder (detectado).
function OperatorCell({ op, takenBy }: { op: { attendedBy: string; hasAssignee: boolean; lastResponder: string | null }; takenBy: string | null }) {
  return (
    <>
      <div className={`truncate ${op.hasAssignee ? "font-semibold text-gray-900" : "text-gray-500"}`}>
        <span className="font-normal text-gray-500 lg:hidden">Operador: </span>{op.attendedBy}
      </div>
      {op.lastResponder && (
        <div className="mt-0.5 truncate text-gray-500">
          <span className="mr-1 rounded border border-gray-300 px-1 text-[11px] font-semibold">Detectado</span>
          último en responder: {op.lastResponder}
        </div>
      )}
      {takenBy && <div className="mt-0.5 truncate text-gray-500">Tomada en esta plataforma por {takenBy}</div>}
    </>
  );
}

// Espera del cliente: el color siempre va con su texto. Sin espera, una raya en pantallas
// anchas (para que la columna no quede en blanco) y nada en el celular. Si está trabado en el
// bot, la señal va arriba, con el tiempo desde su primer mensaje.
function WaitCell({ waiting, stuck }: { waiting: RowWait | null; stuck: BotStuck | null }) {
  const stuckChip = stuck && (
    <div className={waiting ? "mb-1" : ""}>
      <span
        title={`El bot le pidió ${stuck.repeats} veces que ingrese la opción de nuevo y todavía no respondió ningún operador`}
        style={{ display: "inline-block", padding: "1px 8px", borderRadius: 999, fontSize: 12, fontWeight: 600, whiteSpace: "nowrap", background: BOT_STUCK_META.bg, color: BOT_STUCK_META.fg, border: `1px solid ${BOT_STUCK_META.border}` }}
      >
        {BOT_STUCK_META.label}{stuck.minutes !== null ? ` · ${formatMinutes(stuck.minutes)}` : ""}
      </span>
    </div>
  );
  if (!waiting) return stuckChip || <span aria-hidden className="hidden text-gray-300 lg:inline">—</span>;
  const m = WAIT_META[waiting.level ?? "SIN_DATO"];
  const note = waiting.windowClosed ? "Ventana de WhatsApp cerrada" : waiting.paused ? "Fuera de horario: el reloj no corre" : null;
  return (
    <>
      {stuckChip}
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <span style={{ padding: "1px 8px", borderRadius: 999, fontSize: 12, fontWeight: 600, whiteSpace: "nowrap", background: m.bg, color: m.fg, border: `1px solid ${m.border}` }}>
          {m.label}
        </span>
        <span className="whitespace-nowrap font-medium text-gray-800">
          <span className="font-normal text-gray-500 lg:hidden">espera </span>{formatMinutes(waiting.minutes)}
        </span>
      </div>
      {note && <div className="mt-0.5 text-[11.5px] text-gray-500">{note}</div>}
    </>
  );
}

function PageLink({ label, href, enabled }: { label: string; href: string; enabled: boolean }) {
  const cls = `rounded-full border border-gray-200 bg-white px-3.5 py-1 text-[13px] font-medium no-underline ${enabled ? "text-gray-700 hover:border-gray-400" : "text-gray-300"}`;
  // Deshabilitado: texto sin enlace, para no ofrecer una página que no existe.
  return enabled ? <Link href={href} className={cls}>{label}</Link> : <span aria-disabled="true" className={cls}>{label}</span>;
}
