import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { loginRedirectFor } from "@/lib/callback-url";
import { prisma } from "@/lib/prisma";
import { formatDateTimeAR } from "@/lib/dates/format";
import { leakTestAccess, leakTestWritesAllowed } from "@/lib/agent/leak-test/access";
import { RUN_VERDICT_TEXT, itemStateLabel, sampleText } from "@/lib/agent/leak-test/display";
import { purgeOnVisit } from "@/lib/agent/leak-test/purge";
import { LEAK_KINDS, LEAK_KIND_LABELS } from "@/lib/agent/leak-test/review";
import { STRATA, STRATUM_LABELS, requiredSample, samplePlan, type SampleSize, type Stratum } from "@/lib/agent/leak-test/sample";
import { loadLeakTestRun, type LeakTestItemInfo } from "@/lib/agent/leak-test/service";
import RunActions from "./RunActions";

export const metadata = { title: "Call Center — Prueba de fuga" };
export const dynamic = "force-dynamic";

const ID = /^[a-z0-9]{10,40}$/;
const FILTERS = { todas: "Todas", pendientes: "Sin revisar", confirmar: "A confirmar", dato: "Con dato" } as const;
type Filter = keyof typeof FILTERS;

const matches = (filter: Filter, item: LeakTestItemInfo): boolean => {
  const s = item.state;
  if (filter === "pendientes") return !s.unreadable && s.review === null;
  if (filter === "confirmar") return !s.unreadable && s.review === "LEAK" && s.confirmation === null;
  if (filter === "dato") return s.unreadable || (s.review === "LEAK" && s.confirmation === "CONFIRMED");
  return true;
};
const stratumLabel = (value: string) => ((STRATA as readonly string[]).includes(value) ? STRATUM_LABELS[value as Stratum] : "—");

// Una corrida de la prueba de fuga: cantidades y la lista de conversaciones. Acá no se muestra
// texto de ninguna conversación. Supervisión, Administrador y Dirección.
export default async function LeakTestRunPage({ params, searchParams }: { params: { runId: string }; searchParams: { ver?: string } }) {
  const session = await auth();
  const access = await leakTestAccess(prisma, session?.user?.id);
  if (access.status === 401) redirect(loginRedirectFor(`/call-center/agente/prueba-de-fuga/${params.runId}`, !!session?.user));
  if (access.status === 403) redirect("/sin-acceso");
  if (!ID.test(params.runId)) notFound();

  const env = { VERCEL_ENV: process.env.VERCEL_ENV, DATABASE_URL: process.env.DATABASE_URL };
  await purgeOnVisit(prisma, new Date(), env);

  const run = await loadLeakTestRun(prisma, params.runId);
  if (!run) notFound();
  const s = run.summary;
  const filter: Filter = Object.hasOwn(FILTERS, searchParams.ver ?? "") ? (searchParams.ver as Filter) : "todas";
  const items = run.items.filter((i) => matches(filter, i));
  const base = `/call-center/agente/prueba-de-fuga/${run.id}`;
  // Lo que le toca a quien mira: la siguiente sin revisar y, si no queda ninguna, la siguiente que marcó otra persona.
  const toReview = run.items.find((i) => !i.state.unreadable && i.state.review === null);
  const toConfirm = run.items.find((i) => !i.state.unreadable && i.state.review === "LEAK" && i.state.confirmation === null && i.reviewedByUserId !== access.userId);
  const next = toReview ?? toConfirm;
  const canWrite = leakTestWritesAllowed(env);
  const kinds = LEAK_KINDS.filter((k) => s.byKind[k].passing + s.byKind[k].stopped > 0);
  // Cuántas quedaron en cada grupo y cuántas pedía. Lo que le falta a un grupo se completó al azar.
  const required = requiredSample(run.sampleRequested);
  const plan = samplePlan(required as SampleSize);
  const byStratum = STRATA.filter((stratum) => plan.only === null || stratum === plan.only).map((stratum) => {
    const got = run.items.filter((i) => i.stratum === stratum).length;
    return stratum === "azar" ? `${STRATUM_LABELS[stratum]}: ${got}` : `${STRATUM_LABELS[stratum]}: ${got} de ${plan.quotas[stratum]}`;
  }).join(" · ");
  const open = run.status === "REVIEW";
  const tone = run.verdict === "passed" ? "border-green-200 bg-green-50 text-green-900"
    : run.verdict === "open" ? "border-gray-200 bg-white text-gray-800" : "border-amber-200 bg-amber-50 text-amber-900";

  return (
    <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
      <Link href="/call-center/agente/prueba-de-fuga" className="text-xs text-gray-500 hover:text-gray-800">← Volver a la prueba de fuga</Link>
      <h1 className="mt-3 text-xl font-bold text-gray-900">Corrida {run.number}</h1>
      <p className="mt-1 text-xs text-gray-500">
        Armada el {formatDateTimeAR(run.startedAt)} · conocimiento versión {run.knowledgeVersion} · filtro y control {run.filterFingerprint.slice(0, 12)}
        {" · "}obras sociales {run.insurersFingerprint.slice(0, 12)}
        {run.closedAt && ` · ${run.status === "DISCARDED" ? "descartada" : run.status === "INCONCLUSIVE" ? "cerrada como inconclusa" : "cerrada"} el ${formatDateTimeAR(run.closedAt)}`}
      </p>

      <section className={`mt-4 rounded-lg border px-4 py-3 ${tone}`}>
        <p className="text-sm font-semibold">{RUN_VERDICT_TEXT[run.verdict]}{run.status === "DISCARDED" && run.verdict !== "discarded" && " (corrida descartada)"}</p>
        {open && run.verdict === "stale" && (
          <p className="mt-1 text-sm">Ya no sirve para la regla de paso. Descartala y armá otra con el filtro de ahora.</p>
        )}
        {run.verdict === "failed" && (
          <p className="mt-1 text-sm">
            Este resultado sigue contando mientras el filtro sea el mismo, aunque la corrida se cierre o se descarte. El camino
            es corregir el filtro y hacer otra corrida.{open && " No hace falta terminar de revisar esta."}
          </p>
        )}
        {s.unreadable > 0 && (
          <p className="mt-1 text-sm">En {s.unreadable} conversaciones la revisión guardada no se puede leer. Cuentan como dato y la corrida no se puede cerrar hasta corregirlas. Avisá a soporte.</p>
        )}
        {run.verdict === "incomplete" && (
          <p className="mt-1 text-sm">Tiene {s.conversations} conversaciones y la regla pide {required}. Esta corrida no puede pasar.</p>
        )}
        <p className="mt-1 text-sm">Muestra: {sampleText(run.sampleRequested, run.sampleSize)}.</p>
        {run.textPurgedAt
          ? <p className="mt-1 text-xs">El texto filtrado de esta corrida ya se borró. Quedan las cantidades.</p>
          : run.textExpiresAt && <p className="mt-1 text-xs">El texto filtrado se borra el {formatDateTimeAR(run.textExpiresAt)}.</p>}
      </section>

      <section className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
        {([["Conversaciones", s.conversations], ["Sin revisar", s.pending], ["Limpias", s.clean], ["A confirmar", s.awaitingConfirmation],
          ["Con dato confirmado", s.confirmed], ["Con dato en un mensaje que pasa el control", s.leaksPassingControl],
          ["Con dato solo en mensajes frenados", s.leaksStoppedOnly], ["Marcadas y no confirmadas", s.rejected]] as const).map(([label, value]) => (
          <div key={label} className="rounded-lg border border-gray-200 bg-white px-3 py-2">
            <p className="text-xs text-gray-500">{label}</p>
            <p className="text-lg font-semibold tabular-nums text-gray-900">{value}</p>
          </div>
        ))}
      </section>
      <p className="mt-3 text-xs text-gray-500">
        Mensajes guardados: {s.messages}. El control final frena {s.stoppedMessages}; esos no llegan al modelo.
        {s.fullyStopped > 0 && ` En ${s.fullyStopped} conversaciones frena todos los mensajes.`}
      </p>
      <p className="mt-1 text-xs text-gray-500">Cómo quedó repartida la muestra: {byStratum}.</p>
      {kinds.length > 0 && (
        <div className="mt-3 overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-gray-200 text-xs text-gray-500">
              <tr>{["Dato confirmado", "En mensajes que pasan el control", "En mensajes que frena el control"].map((h) => <th key={h} className="px-3 py-2 font-medium">{h}</th>)}</tr>
            </thead>
            <tbody>
              {kinds.map((k) => (
                <tr key={k} className="border-b border-gray-100 last:border-0 tabular-nums">
                  <td className="px-3 py-1.5">{LEAK_KIND_LABELS[k]}</td><td className="px-3 py-1.5">{s.byKind[k].passing}</td><td className="px-3 py-1.5">{s.byKind[k].stopped}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {open && (
        <RunActions
          runId={run.id} readyToClose={s.readyToClose} canDiscard={s.awaitingConfirmation === 0} canWrite={canWrite}
          expired={run.textExpiresAt === null || run.textExpiresAt.getTime() <= Date.now()}
          nextHref={next ? `${base}/${next.position}` : null}
          nextLabel={toReview ? "Revisar la siguiente sin revisar" : "Confirmar la siguiente marcada"}
        />
      )}

      <section className="mt-8">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="mr-2 text-sm font-semibold text-gray-800">Conversaciones</h2>
          {(Object.keys(FILTERS) as Filter[]).map((f) => (
            <Link
              key={f} href={f === "todas" ? base : `${base}?ver=${f}`}
              className={`rounded-full border px-2.5 py-0.5 text-xs ${f === filter ? "border-[#1E2D5A] bg-[#1E2D5A] text-white" : "border-gray-300 text-gray-600 hover:bg-gray-50"}`}
            >
              {FILTERS[f]}
            </Link>
          ))}
        </div>
        {items.length === 0 ? (
          <p className="mt-3 text-sm text-gray-500">Ninguna.</p>
        ) : (
          <div className="mt-3 overflow-x-auto rounded-lg border border-gray-200 bg-white">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-gray-200 text-xs text-gray-500">
                <tr>{["N.º", "Grupo de la muestra", "Mensajes", "Frena el control", "Estado", ""].map((h, i) => <th key={i} className="px-3 py-2 font-medium">{h}</th>)}</tr>
              </thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.id} className="border-b border-gray-100 last:border-0 tabular-nums">
                    <td className="px-3 py-1.5">{i.position}</td>
                    <td className="px-3 py-1.5">{stratumLabel(i.stratum)}</td>
                    <td className="px-3 py-1.5">{i.state.messageCount}</td>
                    <td className="px-3 py-1.5">{i.state.stoppedCount}</td>
                    <td className="px-3 py-1.5">{itemStateLabel(i.state)}</td>
                    <td className="px-3 py-1.5 text-right"><Link href={`${base}/${i.position}`} className="font-medium text-[#1E2D5A] hover:underline">Abrir</Link></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}
