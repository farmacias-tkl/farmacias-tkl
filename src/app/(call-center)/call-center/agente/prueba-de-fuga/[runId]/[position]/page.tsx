import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { formatDateTimeAR } from "@/lib/dates/format";
import { leakTestAccess, leakTestWritesAllowed } from "@/lib/agent/leak-test/access";
import { AUTHOR_LABELS, STOP_LABELS, itemStateLabel, marksAreTheFilters, parsePosition, replacedSummary, splitMarks } from "@/lib/agent/leak-test/display";
import { purgeOnVisit } from "@/lib/agent/leak-test/purge";
import { LEAK_KINDS, LEAK_KIND_LABELS } from "@/lib/agent/leak-test/review";
import { STRATA, STRATUM_LABELS, type Stratum } from "@/lib/agent/leak-test/sample";
import { loadLeakTestItem, loadLeakTestRun } from "@/lib/agent/leak-test/service";
import ReviewPanel, { type PanelMessage } from "./ReviewPanel";

export const metadata = { title: "Call Center — Prueba de fuga" };
export const dynamic = "force-dynamic";

const ID = /^[a-z0-9]{10,40}$/;

// Una conversación de una corrida: el texto ya filtrado, que es lo que le llegaría al modelo.
// Es la única pantalla de la prueba que muestra texto. No se puede bajar ni exportar.
// Supervisión, Administrador y Dirección; el usuario se vuelve a leer de la base. El texto se
// lee y se muestra solo desde producción (o contra una base local): una versión de prueba, que
// usa la misma base, no lo trae.
export default async function LeakTestItemPage({ params }: { params: { runId: string; position: string } }) {
  const session = await auth();
  const access = await leakTestAccess(prisma, session?.user?.id);
  if (access.status === 401) redirect("/login");
  if (access.status === 403) redirect("/sin-acceso");
  const position = parsePosition(params.position);
  if (!ID.test(params.runId) || position === null) notFound();

  const now = new Date();
  const env = { VERCEL_ENV: process.env.VERCEL_ENV, DATABASE_URL: process.env.DATABASE_URL };
  const here = leakTestWritesAllowed(env);
  await purgeOnVisit(prisma, now, env);

  const item = await loadLeakTestItem(prisma, { runId: params.runId, position, now, includeText: here });
  if (!item) notFound();
  const run = await loadLeakTestRun(prisma, params.runId);
  if (!run) notFound();

  const me = access.userId;
  const base = `/call-center/agente/prueba-de-fuga/${run.id}`;
  const others = run.items.filter((i) => i.position !== position);
  // Lo que sigue: otra sin revisar, o una que marcó otra persona y espera confirmación.
  const after = (list: typeof others) => list.find((i) => i.position > position) ?? list[0] ?? null;
  const nextPending = access.firstReview ? after(others.filter((i) => !i.state.unreadable && i.state.review === null)) : null;
  const nextToConfirm = after(others.filter((i) => !i.state.unreadable && i.state.review === "LEAK" && i.state.confirmation === null && i.reviewedByUserId !== me));
  const next = nextPending ?? nextToConfirm;

  const people = await prisma.user.findMany({
    where: { id: { in: [item.reviewedByUserId, item.confirmedByUserId].filter((id): id is string => id !== null) } },
    select: { id: true, name: true },
  });
  const nameOf = (id: string | null) => people.find((p) => p.id === id)?.name ?? "—";

  const open = run.status === "REVIEW";
  const canWrite = open && here && item.messages !== null && !item.state.unreadable;
  // La primera revisión es de Supervisión. El resto puede confirmar lo que marcó otra persona.
  const mode = !canWrite ? "view"
    : item.state.review === null ? (access.firstReview ? "review" : "view")
    : item.state.review === "LEAK" && item.state.confirmation === null && item.reviewedByUserId !== me ? "confirm"
    : "view";
  // Si el cliente escribió algo con forma de marca, no se resalta ninguna como puesta por el filtro.
  const trusted = marksAreTheFilters((item.messages ?? []).map((m) => m.text), item.counts);
  const messages: PanelMessage[] = (item.messages ?? []).map((m, i) => ({
    i, author: AUTHOR_LABELS[m.author], parts: trusted ? splitMarks(m.text) : [{ text: m.text, mark: false }],
    stopped: m.stopped.map((code) => STOP_LABELS[code]),
  }));
  const replaced = replacedSummary(item.counts);

  return (
    <main className="mx-auto max-w-3xl px-4 py-8 sm:px-6">
      <Link href={base} className="text-xs text-gray-500 hover:text-gray-800">← Volver a la corrida {run.number}</Link>
      <div className="mt-3 flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-xl font-bold text-gray-900">Conversación {item.position} de {run.sampleSize}</h1>
        <div className="flex gap-3 text-xs">
          {position > 1 && <Link href={`${base}/${position - 1}`} className="text-[#1E2D5A] hover:underline">← Anterior</Link>}
          {position < run.sampleSize && <Link href={`${base}/${position + 1}`} className="text-[#1E2D5A] hover:underline">Siguiente →</Link>}
        </div>
      </div>
      <p className="mt-1 text-xs text-gray-500">
        Grupo de la muestra: {(STRATA as readonly string[]).includes(item.stratum) ? STRATUM_LABELS[item.stratum as Stratum] : "—"}
        {here && (
          <>
            {" · "}
            <a href={`/call-center/${item.conversationId}`} target="_blank" rel="noopener noreferrer" className="font-medium text-[#1E2D5A] hover:underline">Ver la conversación original</a>
          </>
        )}
      </p>
      <p className="mt-2 rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-700">
        Estado: <span className="font-medium">{itemStateLabel(item.state)}</span>
        {item.reviewedAt && ` · revisó ${nameOf(item.reviewedByUserId)} el ${formatDateTimeAR(item.reviewedAt)}`}
        {item.confirmedAt && ` · segunda persona: ${nameOf(item.confirmedByUserId)} el ${formatDateTimeAR(item.confirmedAt)}`}
      </p>

      {item.state.unreadable && (
        <p className="mt-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          La revisión guardada de esta conversación no se puede leer. Cuenta como dato hasta que se corrija. Avisá a soporte.
        </p>
      )}
      {!item.textAvailable ? (
        <p className="mt-4 rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-700">
          El texto filtrado de esta conversación ya no está: se borra a los 30 días de cerrada la revisión, o al descartar la corrida.
        </p>
      ) : !here ? (
        <p className="mt-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          Desde este entorno no se muestra el texto ni se puede revisar. Abrí esta conversación desde producción.
        </p>
      ) : item.messages === null ? (
        <p className="mt-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          El texto guardado de esta conversación no se puede leer o no está entero, así que no se puede revisar. Avisá a soporte.
        </p>
      ) : (
        <>
          <p className="mt-4 text-xs text-gray-500">
            Abajo está lo que le llegaría al modelo.{" "}
            {trusted
              ? <>Las marcas resaltadas son datos que el filtro reemplazó{replaced && ` (${replaced})`}.</>
              : <>El filtro reemplazó{replaced ? `: ${replaced}` : " nada"}.</>}
            {" "}Buscá lo que haya quedado sin reemplazar: un nombre, un documento, un teléfono, una dirección, un correo, una obra social.
          </p>
          {!trusted && (
            <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              En esta conversación hay texto con forma de marca (entre corchetes) que no puso el filtro: alguien lo escribió así.
              Por eso no se resalta ninguna. No des nada por reemplazado sin mirar la conversación original.
            </p>
          )}
        </>
      )}

      {canWrite && item.state.review === null && !access.firstReview && (
        <p className="mt-3 rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-700">
          La primera revisión de cada conversación la hace Supervisión. Cuando alguien de Supervisión marque &quot;Quedó un dato&quot;, vas a poder confirmarlo.
        </p>
      )}

      <ReviewPanel
        key={`${item.id}:${item.state.review ?? ""}:${item.state.confirmation ?? ""}`}
        itemId={item.id} mode={mode} messages={messages}
        kinds={LEAK_KINDS.map((k) => ({ value: k, label: LEAK_KIND_LABELS[k] }))}
        flags={item.flags.map((f) => ({ i: f.i, kind: f.kind }))}
        confirmedFlags={item.state.confirmedFlags.map((f) => f.i)}
        canUndoReview={canWrite && item.state.review !== null && item.state.confirmation === null && item.reviewedByUserId === me}
        canUndoConfirm={canWrite && item.state.confirmation !== null && item.confirmedByUserId === me}
        waitingForOther={open && !item.state.unreadable && item.state.review === "LEAK" && item.state.confirmation === null && item.reviewedByUserId === me}
        nextHref={next ? `${base}/${next.position}` : base}
      />
    </main>
  );
}
