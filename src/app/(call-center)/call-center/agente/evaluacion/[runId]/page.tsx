import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { formatDateAR, formatDateTimeAR } from "@/lib/dates/format";
import { NEXT_LABELS, kindLabel, noticeOf, sizeText, statusLabel } from "@/lib/agent/eval/display";
import { evalAccess, evalWritesAllowed } from "@/lib/agent/eval/http";
import { GROUP_LABELS, type EvalGroup, type QuotaResult } from "@/lib/agent/eval/plan";
import { isGateMissing } from "@/lib/agent/eval/purge";
import { loadEvalRun } from "@/lib/agent/eval/review-service";
import Report from "./Report";
import RunControls from "./RunControls";

export const metadata = { title: "Call Center — Evaluación del agente" };
export const dynamic = "force-dynamic";

const CASE_STATUS: Record<string, string> = { PENDING: "Sin correr", RUNNING: "Corriendo", DONE: "Con resultado", FAILED: "Sin resultado" };

// Una corrida de evaluación: con qué se armó, cuánto corrió, los casos para leer y el informe.
// No muestra texto de ninguna conversación: eso está en la pantalla de cada caso.
export default async function EvalRunPage({ params }: { params: { runId: string } }) {
  const access = await evalAccess();
  if (access.status === 401) redirect("/login");
  if (access.status === 403) redirect("/sin-acceso");
  let run;
  try { run = await loadEvalRun(prisma, { runId: params.runId, userId: access.userId, now: new Date() }); }
  catch (e) { if (isGateMissing(e)) redirect("/call-center/agente/evaluacion"); throw e; }
  if (!run) notFound();

  const quotas = (Array.isArray(run.quotas) ? run.quotas : []) as unknown as QuotaResult[];
  const notice = noticeOf(run.kind);
  const mine = run.cases.find((c) => c.next === "judge") ?? run.cases.find((c) => c.next === "resolve") ?? run.cases.find((c) => c.next === "expected") ?? null;
  const lastDay = (d: Date) => formatDateAR(new Date(d.getTime() - 1));
  return (
    <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
      <Link href="/call-center/agente/evaluacion" className="text-xs text-gray-500 hover:text-gray-800">← Volver a las corridas</Link>
      <h1 className="mt-3 text-xl font-bold text-gray-900">Corrida {run.number} · {kindLabel(run.kind)}</h1>
      <p className="mt-1 text-sm text-gray-700">
        <span className="font-semibold">Se midió con {sizeText(run.kind, run.sampleRequested, run.sampleSize)}.</span>{" "}
        {statusLabel(run.status, run.stopReason)}. Armada el {formatDateTimeAR(run.startedAt)}{run.closedAt ? `, terminada el ${formatDateTimeAR(run.closedAt)}` : ""}.
      </p>
      {notice && <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-sm font-medium text-amber-900">{notice}</p>}
      <p className="mt-3 text-xs text-gray-500">
        Muestra: conversaciones del {formatDateAR(run.windowFrom)} al {lastDay(run.windowTo)}. Semana reservada, sin tocar: del {formatDateAR(run.reservedFrom)} al {lastDay(run.reservedTo)}.
        Conocimiento versión {run.knowledgeVersion}. Filtro {run.filterFingerprint.slice(0, 12)}.
        {!run.textVisible && " El texto de esta corrida ya se borró: quedan la decisión de cada caso, las marcas y el informe."}
      </p>

      <RunControls
        runId={run.id} status={run.status} canWrite={evalWritesAllowed()}
        readyToClose={run.status === "REVIEW" && run.progress.complete === run.cases.length}
        initial={{ pending: run.progress.pending, done: run.progress.done, failed: run.progress.failed, spentMicroUsd: run.spentMicroUsd, capMicroUsd: run.capMicroUsd }}
      />

      <section className="mt-6">
        <h2 className="text-sm font-semibold text-gray-800">Cómo quedó repartida la muestra</h2>
        <p className="mt-1 text-xs text-gray-600">
          {quotas.filter((q) => q.wanted > 0 || q.got > 0).map((q) => `${GROUP_LABELS[q.group as EvalGroup] ?? q.group}: ${q.got}${q.got === q.wanted ? "" : ` (se buscaban ${q.wanted})`}`).join(" · ")}
        </p>
      </section>

      {run.status !== "READY" && (
        <section className="mt-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-gray-800">Casos</h2>
            {mine && <Link href={`/call-center/agente/evaluacion/${run.id}/${mine.id}`} className="rounded-md bg-[#1E2D5A] px-3 py-1.5 text-sm font-medium text-white">Seguir leyendo: caso {mine.position}</Link>}
          </div>
          <p className="mt-1 text-xs text-gray-500">Cada caso lo leen dos personas distintas. La segunda no ve lo que marcó la primera. Si no coinciden, queda para resolver.</p>
          <div className="mt-2 overflow-x-auto rounded-lg border border-gray-200 bg-white">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-gray-200 text-xs text-gray-500">
                <tr>{["Caso", "Grupo", "Corrida", "Lectura", ""].map((h, i) => <th key={i} className="px-3 py-2 font-medium">{h}</th>)}</tr>
              </thead>
              <tbody>
                {run.cases.map((c) => (
                  <tr key={c.id} className="border-b border-gray-100 last:border-0">
                    <td className="px-3 py-2 font-medium tabular-nums">{c.position}</td>
                    <td className="px-3 py-2">{c.groupLabel}</td>
                    <td className="px-3 py-2">{CASE_STATUS[c.status] ?? c.status}</td>
                    <td className="px-3 py-2">{run.status === "REVIEW" ? NEXT_LABELS[c.next] : "—"}</td>
                    <td className="px-3 py-2 text-right"><Link href={`/call-center/agente/evaluacion/${run.id}/${c.id}`} className="font-medium text-[#1E2D5A] hover:underline">Abrir</Link></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {run.report && <Report report={run.report} />}
      {run.status === "REVIEW" && <p className="mt-6 text-xs text-gray-500">El informe aparece cuando la corrida se cierra: mientras se lee, mostraría lo que marcó la otra persona.</p>}
    </main>
  );
}
