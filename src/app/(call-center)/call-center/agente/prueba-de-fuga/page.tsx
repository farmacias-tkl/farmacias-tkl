import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { loginRedirectFor } from "@/lib/callback-url";
import { prisma } from "@/lib/prisma";
import { formatDateTimeAR } from "@/lib/dates/format";
import { leakTestAccess, leakTestWritesAllowed } from "@/lib/agent/leak-test/access";
import { RUN_VERDICT_TEXT, sampleText } from "@/lib/agent/leak-test/display";
import { FILTER_FINGERPRINT } from "@/lib/agent/leak-test/fingerprint";
import { TEXT_RETENTION_DAYS, purgeOnVisit } from "@/lib/agent/leak-test/purge";
import { leakTestGate, type LeakTestGate } from "@/lib/agent/leak-test/review";
import { SAMPLE_SIZE, SAMPLE_WINDOW_DAYS, SMALL_SAMPLE_SIZE } from "@/lib/agent/leak-test/sample";
import { listLeakTestRuns } from "@/lib/agent/leak-test/service";
import { KnowledgeInvalidError, loadCurrentKnowledge } from "@/lib/agent/knowledge/service";
import StartRunButton from "./StartRunButton";

export const metadata = { title: "Call Center — Prueba de fuga" };
export const dynamic = "force-dynamic";

function gateText(gate: Exclude<LeakTestGate, { ok: true }>): string {
  switch (gate.reason) {
    case "no_run": return "Todavía no hay ninguna corrida.";
    case "open": return `La corrida ${gate.runNumber} está en revisión. Mientras haya una corrida abierta la regla no se cumple, aunque una anterior haya pasado.`;
    case "stale": return `Hace falta una corrida nueva con el filtro que está en uso. La corrida ${gate.runNumber} se hizo con otro (cambió el filtro, el control o la lista de obras sociales), o encontró un dato después de la última que pasó.`;
    case "incomplete": return `La corrida ${gate.runNumber} no tiene la muestra que pide la regla.`;
    case "inconclusive": return `La corrida ${gate.runNumber} venció sin terminar la revisión y tenía algo marcado sin confirmar. Hace falta una corrida nueva.`;
    case "failed": return `En la corrida ${gate.runNumber} quedó un dato en un mensaje que el control final deja pasar. Mientras el filtro sea el mismo no se cumple: primero se corrige el filtro y después se hace otra corrida.`;
  }
}

// Prueba de fuga del agente IA: una muestra de conversaciones reales pasada por el filtro de
// datos personales, para que una persona revise si quedó algún dato. Supervisión, Administrador
// y Dirección; el usuario se vuelve a leer de la base. Esta pantalla no muestra texto de
// ninguna conversación.
export default async function LeakTestPage() {
  const session = await auth();
  const access = await leakTestAccess(prisma, session?.user?.id);
  if (access.status === 401) redirect(loginRedirectFor("/call-center/agente/prueba-de-fuga", !!session?.user));
  if (access.status === 403) redirect("/sin-acceso");

  const env = { VERCEL_ENV: process.env.VERCEL_ENV, DATABASE_URL: process.env.DATABASE_URL };
  await purgeOnVisit(prisma, new Date(), env);

  const runs = await listLeakTestRuns(prisma);
  const gate = leakTestGate(runs.map((r) => r.gate));
  const open = runs.find((r) => r.status === "REVIEW") ?? null;
  // Con qué corrida se cumple la regla: su tamaño y su grupo se dicen en la pantalla.
  const passedWith = gate.ok ? runs.find((r) => r.number === gate.runNumber) ?? null : null;
  let knowledge: "ok" | "missing" | "broken" = "ok";
  try { if (!(await loadCurrentKnowledge(prisma))) knowledge = "missing"; }
  catch (e) { if (e instanceof KnowledgeInvalidError) knowledge = "broken"; else throw e; }
  const blockedBy = !leakTestWritesAllowed(env) ? "Desde este entorno no se puede armar una corrida. Hacelo desde producción."
    : open ? `La corrida ${open.number} está abierta. Terminá de revisarla o descartala antes de armar otra.`
    : knowledge === "missing" ? "Primero cargá el conocimiento del agente: sin la lista de obras sociales la prueba no sirve."
    : knowledge === "broken" ? "La versión vigente del conocimiento no se puede leer. Avisá a soporte."
    : null;

  return (
    <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
      <Link href="/call-center" className="text-xs text-gray-500 hover:text-gray-800">← Volver a conversaciones</Link>
      <h1 className="mt-3 text-xl font-bold text-gray-900">Prueba de fuga</h1>
      <p className="mt-1 text-sm text-gray-500">
        Antes de que el agente le mande una conversación real a un modelo hay que comprobar que el filtro saca los datos
        personales. Cada corrida toma conversaciones de los últimos {SAMPLE_WINDOW_DAYS} días ({SAMPLE_SIZE} de muestra general, o hasta {SMALL_SAMPLE_SIZE} del grupo «Pedido de datos»), las pasa por el
        filtro y guarda el resultado para revisarlo acá. No se llama a ningún modelo y nada sale de la plataforma.
      </p>

      <section className={`mt-5 rounded-lg border px-4 py-3 ${gate.ok ? "border-green-200 bg-green-50" : "border-amber-200 bg-amber-50"}`}>
        <p className={`text-sm font-semibold ${gate.ok ? "text-green-900" : "text-amber-900"}`}>
          {gate.ok ? `Regla de paso: cumplida con la corrida ${gate.runNumber}.` : "Regla de paso: no cumplida."}
        </p>
        {passedWith && <p className="mt-0.5 text-sm text-green-900">Se cumplió con {sampleText(passedWith.sampleRequested, passedWith.sampleSize)}.</p>}
        {!gate.ok && <p className="mt-0.5 text-sm text-amber-900">{gateText(gate)}</p>}
        <p className={`mt-1 text-xs ${gate.ok ? "text-green-800" : "text-amber-800"}`}>
          Hace falta una corrida cerrada, con todas sus conversaciones revisadas ({SAMPLE_SIZE} de muestra general, o las {SMALL_SAMPLE_SIZE} del
          grupo «Pedido de datos»), hecha con el filtro que está en uso
          (el código del filtro y del control, y la lista de obras sociales), y sin ningún dato en un mensaje que el control
          final deje pasar. Un dato confirmado con ese mismo filtro, en cualquier corrida, la deja sin cumplir. La corrida
          que pasa tiene que ser posterior al último dato confirmado, y no puede haber otra en revisión.
        </p>
      </section>

      <section className="mt-6 rounded-lg border border-gray-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-gray-800">Armar una corrida</h2>
        <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-gray-600">
          <li>Las conversaciones no se modifican: solo se leen.</li>
          <li>Cada corrida usa conversaciones que no estuvieron en ninguna anterior. La de {SAMPLE_SIZE} no se arma si no hay {SAMPLE_SIZE}. La de {SMALL_SAMPLE_SIZE} toma las que haya del grupo «Pedido de datos»; con menos de {SMALL_SAMPLE_SIZE} se puede revisar, pero no alcanza para la regla de paso.</li>
          <li>Lo que se guarda es el texto ya filtrado. Se borra a los {TEXT_RETENTION_DAYS} días de cerrada la revisión, o enseguida si la corrida se descarta.</li>
          <li>Una persona de Supervisión, Administración o Dirección revisa cada conversación. Lo que marque como &quot;Quedó un dato&quot; lo confirma otra.</li>
        </ul>
        <StartRunButton blockedBy={blockedBy} />
      </section>

      <section className="mt-8">
        <h2 className="text-sm font-semibold text-gray-800">Corridas</h2>
        {runs.length === 0 ? (
          <p className="mt-2 text-sm text-gray-500">Ninguna todavía.</p>
        ) : (
          <div className="mt-2 overflow-x-auto rounded-lg border border-gray-200 bg-white">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-gray-200 text-xs text-gray-500">
                <tr>{["Corrida", "Armada", "Conversaciones", "Muestra", "Sin revisar", "A confirmar", "Con dato", "Resultado", ""].map((h, i) => <th key={i} className="px-3 py-2 font-medium">{h}</th>)}</tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id} className="border-b border-gray-100 last:border-0 tabular-nums">
                    <td className="px-3 py-2 font-medium">{r.number}</td>
                    <td className="px-3 py-2">{formatDateTimeAR(r.startedAt)}</td>
                    <td className="px-3 py-2">{r.summary.conversations}</td>
                    <td className="px-3 py-2">{sampleText(r.sampleRequested, r.sampleSize)}</td>
                    <td className="px-3 py-2">{r.summary.pending}</td>
                    <td className="px-3 py-2">{r.summary.awaitingConfirmation}</td>
                    <td className="px-3 py-2">{r.summary.confirmed + r.summary.unreadable}</td>
                    <td className="px-3 py-2">
                      {RUN_VERDICT_TEXT[r.verdict]}
                      {r.status === "DISCARDED" && r.verdict !== "discarded" && " (descartada)"}
                    </td>
                    <td className="px-3 py-2 text-right"><Link href={`/call-center/agente/prueba-de-fuga/${r.id}`} className="font-medium text-[#1E2D5A] hover:underline">Abrir</Link></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="mt-3 text-xs text-gray-400">Filtro y control en uso: {FILTER_FINGERPRINT.slice(0, 12)}</p>
      </section>
    </main>
  );
}
