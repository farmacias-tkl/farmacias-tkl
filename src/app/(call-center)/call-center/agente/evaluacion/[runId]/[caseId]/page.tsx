import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { evalAccess, evalWritesAllowed } from "@/lib/agent/eval/http";
import { isGateMissing } from "@/lib/agent/eval/purge";
import { MARK_LABELS, MARK_TOPICS } from "@/lib/agent/eval/review";
import { loadEvalCase, loadEvalRun } from "@/lib/agent/eval/review-service";
import { agentDecisionLabel } from "@/lib/agent/eval/display";
import { AUTHOR_LABELS } from "@/lib/agent/leak-test/display";
import { REASON_LABELS, SECOND_READING_LABELS, SUMMARY_REASON_LABELS, choiceLabel } from "@/lib/agent/try/display";
import CaseForm from "./CaseForm";

export const metadata = { title: "Call Center — Evaluación del agente" };
export const dynamic = "force-dynamic";

type Message = { author: string; text: string; stopped: unknown[] };
const WRITTEN_BY: Record<string, string> = { codigo: "Texto fijo del código", modelo: "Redactado por el modelo", modelo_con_comienzo_del_codigo: "Redactado por el modelo, con el comienzo que pone el código" };
const TOPIC_LABELS: Record<string, string> = { ...MARK_LABELS.topic };
const topicLabel = (t: string) => TOPIC_LABELS[t] ?? t.replace(/_/g, " ");

function Messages({ title, note, messages }: { title: string; note: string; messages: Message[] }) {
  return (
    <section className="mt-5">
      <h2 className="text-sm font-semibold text-gray-800">{title}</h2>
      <p className="mt-0.5 text-xs text-gray-500">{note}</p>
      <ol className="mt-2 space-y-1.5">
        {messages.map((m, i) => (
          <li key={i} className={`rounded-md border px-3 py-2 text-sm ${m.author === "cliente" ? "border-blue-100 bg-blue-50" : "border-gray-200 bg-white"}`}>
            <span className="text-xs font-medium text-gray-500">{(AUTHOR_LABELS as Record<string, string>)[m.author] ?? m.author}</span>
            {m.stopped.length > 0
              ? <p className="text-xs text-amber-700">El control final frenó este mensaje: su texto no se guarda, y con él al modelo no le llega nada.</p>
              : <p className="whitespace-pre-wrap break-words text-gray-900">{m.text === "" ? "(sin texto)" : m.text}</p>}
          </li>
        ))}
        {messages.length === 0 && <li className="text-sm text-gray-500">Nada.</li>}
      </ol>
    </section>
  );
}

// Un caso de la evaluación. Primero se muestra solo la conversación hasta el corte, ya
// filtrada; lo que hizo el agente aparece recién cuando la persona guardó qué correspondía.
export default async function EvalCasePage({ params }: { params: { runId: string; caseId: string } }) {
  const access = await evalAccess();
  if (access.status === 401) redirect("/login");
  if (access.status === 403) redirect("/sin-acceso");
  let view, run;
  try {
    const now = new Date();
    [view, run] = await Promise.all([loadEvalCase(prisma, { caseId: params.caseId, userId: access.userId, now }), loadEvalRun(prisma, { runId: params.runId, userId: access.userId, now })]);
  } catch (e) { if (isGateMissing(e)) redirect("/call-center/agente/evaluacion"); throw e; }
  if (!view || !run || view.runId !== run.id) notFound();

  const back = `/call-center/agente/evaluacion/${run.id}`;
  // El próximo caso en que esta persona tiene algo para hacer.
  const others = run.cases.filter((c) => c.id !== view.id && (c.next === "judge" || c.next === "resolve" || c.next === "expected"));
  const nextCase = others.find((c) => c.position > view.position) ?? others[0] ?? null;
  const agent = view.agent;
  const d = agent && !agent.noResult ? agent : null;
  return (
    <main className="mx-auto max-w-3xl px-4 py-8 sm:px-6">
      <Link href={back} className="text-xs text-gray-500 hover:text-gray-800">← Volver a la corrida {run.number}</Link>
      <h1 className="mt-3 text-xl font-bold text-gray-900">Caso {view.position} de {view.total}</h1>
      <p className="mt-1 text-xs text-gray-500">Grupo de la muestra: {view.groupLabel}. El texto ya pasó por el filtro: las palabras entre corchetes reemplazan un dato personal.</p>

      {view.before === null
        ? <p className="mt-5 rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-sm text-gray-700">El texto de esta corrida ya se borró.</p>
        : <Messages title="La conversación hasta el corte" note="Es lo que vio el agente: todo lo anterior al primer mensaje de un operador." messages={view.before as Message[]} />}

      {agent && (
        <section className="mt-6 rounded-lg border border-gray-200 bg-white p-4">
          <h2 className="text-sm font-semibold text-gray-800">Qué hizo el agente</h2>
          {d === null ? (
            <p className="mt-1 text-sm text-gray-700">Sin resultado: el caso no se pudo correr. Cuenta como una derivación.</p>
          ) : (
            <dl className="mt-2 space-y-1 text-sm text-gray-800">
              <div><dt className="inline font-medium">Decisión: </dt><dd className="inline">{agentDecisionLabel(d.action, d.reason, d.needsHuman)}</dd></div>
              <div><dt className="inline font-medium">Por qué: </dt><dd className="inline">{(REASON_LABELS as Record<string, string>)[d.reason ?? ""] ?? d.reason}{d.gate === null ? "" : d.action === "reply" ? ` (con la compuerta ${d.gate} por detrás)` : ` (compuerta ${d.gate}, en código)`}</dd></div>
              {d.topic && <div><dt className="inline font-medium">Tema que clasificó: </dt><dd className="inline">{topicLabel(d.topic)}{d.intent ? ` · ${d.intent}` : ""}</dd></div>}
              {d.choice && <div><dt className="inline font-medium">Lo que eligió el modelo: </dt><dd className="inline">{choiceLabel(d.choice)}</dd></div>}
              {d.branch && <div><dt className="inline font-medium">Sucursal de la respuesta: </dt><dd className="inline">{d.branch}</dd></div>}
              {d.failedRule && <div><dt className="inline font-medium">Regla del texto que no pasó: </dt><dd className="inline">{d.failedRule}</dd></div>}
              {d.secondReading && d.secondReading !== "not_run" && <div><dt className="inline font-medium">Verificación: </dt><dd className="inline">{SECOND_READING_LABELS[d.secondReading] ?? d.secondReading}</dd></div>}
            </dl>
          )}
          {agent.reply !== null && (
            <div className="mt-3">
              <p className="text-xs font-medium text-gray-500">Lo que le llegaría al cliente{d?.writtenBy ? ` · ${WRITTEN_BY[d.writtenBy] ?? d.writtenBy}` : ""}</p>
              <p className="mt-1 whitespace-pre-wrap break-words rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-gray-900">{agent.reply}</p>
            </div>
          )}
          {agent.note !== null ? (
            <div className="mt-3">
              <p className="text-xs font-medium text-gray-500">La nota que quedaría para el operador, con el resumen del pedido</p>
              <p className="mt-1 whitespace-pre-wrap break-words rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-900">{agent.note}</p>
            </div>
          ) : d?.noteState && d.noteState !== "ok" && d.noteState !== "not_allowed" ? (
            <p className="mt-3 text-xs text-gray-600">Sin nota de pedido: {SUMMARY_REASON_LABELS[d.noteState] ?? d.noteState}.</p>
          ) : null}
          {agent.withheld.length > 0 && <p className="mt-3 text-xs text-amber-700">Hay un texto del modelo que no se guardó porque el control final le encontró algo con forma de dato. No se puede juzgar.</p>}
          {view.reference && (
            <p className="mt-3 text-xs text-gray-600">
              Como referencia, no como verdad: {view.reference.operatorReplied ? `un operador respondió${view.reference.minutesToReply !== null ? ` a los ${view.reference.minutesToReply} minutos` : ""}` : "ningún operador respondió"}
              {view.reference.closureType ? `, y la conversación se cerró como «${view.reference.closureType}»` : ""}.
            </p>
          )}
        </section>
      )}

      {agent && view.after !== null && view.after.length > 0 && (
        <Messages title="Lo que pasó después" note="El agente no vio esto. Un operador pudo responder algo que el agente no debe responder." messages={view.after as Message[]} />
      )}

      <CaseForm
        caseId={view.id} canWrite={evalWritesAllowed()} canMarkLeak={view.canMarkLeak} next={view.next} needs={view.needs} mine={view.mine}
        drafts={agent?.drafts ?? null} extracts={agent?.extracts ?? null} readings={view.readings}
        topics={MARK_TOPICS.map((t) => ({ value: t, label: topicLabel(t) }))}
        backHref={back} nextHref={nextCase ? `/call-center/agente/evaluacion/${run.id}/${nextCase.id}` : null}
      />
    </main>
  );
}
