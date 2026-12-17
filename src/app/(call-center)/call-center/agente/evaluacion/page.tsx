import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { formatDateTimeAR } from "@/lib/dates/format";
import { loadCurrentConditions } from "@/lib/agent/eval/assemble";
import { kindLabel, sizeText, statusLabel, usd } from "@/lib/agent/eval/display";
import { evalAccess, evalWritesAllowed } from "@/lib/agent/eval/http";
import { GROUP_LABELS, GROUP_SAMPLE, PLANS, RUN_CAP_MICRO_USD, type EvalGroup } from "@/lib/agent/eval/plan";
import { TEXT_RETENTION_DAYS, isGateMissing, purgeEvalTextSafely } from "@/lib/agent/eval/purge";
import { listEvalRuns } from "@/lib/agent/eval/review-service";
import StartEvalButton from "./StartEvalButton";

export const metadata = { title: "Call Center — Evaluación del agente" };
export const dynamic = "force-dynamic";

type Shown = "ajuste" | "medicion" | "medicion_redactado";
const quotaText = (kind: Shown) =>
  (Object.entries(PLANS[kind].quotas) as Array<[EvalGroup, number]>).map(([g, n]) => `${n} ${GROUP_LABELS[g].toLowerCase()}`).join(", ");
const hard = (kind: Shown) =>
  (Object.entries(PLANS[kind].quotas) as Array<[EvalGroup, number]>).filter(([g]) => GROUP_SAMPLE[g] === "dificil").reduce((n, [, v]) => n + v, 0);

// Evaluación offline del agente IA: una muestra de conversaciones ya resueltas, cortadas antes
// del primer mensaje de un operador, sobre las que el agente decide con el modelo real. No le
// escribe a ningún cliente. Supervisión, Administrador y Dirección; el usuario se vuelve a leer
// de la base. Esta pantalla no muestra texto de ninguna conversación.
export default async function EvalPage() {
  const access = await evalAccess();
  if (access.status === 401) redirect("/login");
  if (access.status === 403) redirect("/sin-acceso");

  let runs: Awaited<ReturnType<typeof listEvalRuns>>;
  try { runs = await listEvalRuns(prisma); }
  catch (e) {
    if (!isGateMissing(e)) throw e;
    return (
      <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
        <Link href="/call-center" className="text-xs text-gray-500 hover:text-gray-800">← Volver a conversaciones</Link>
        <h1 className="mt-3 text-xl font-bold text-gray-900">Evaluación del agente</h1>
        <p className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">Falta aplicar el cambio de base de la evaluación. Hasta entonces esta pantalla no se puede usar.</p>
      </main>
    );
  }
  const writes = evalWritesAllowed();
  if (writes) await purgeEvalTextSafely(prisma, new Date());
  const conditions = await loadCurrentConditions(prisma);
  const open = runs.find((r) => r.status === "READY" || r.status === "REVIEW") ?? null;
  const blockedBy = !writes ? "Desde este entorno no se puede armar una corrida. Hacelo desde producción."
    : open ? `La corrida ${open.number} está abierta. Cerrala o descartala antes de armar otra.`
    : conditions.ok ? null
    : conditions.code === "leak_gate" ? "La prueba de fuga no está aprobada con el filtro y el conocimiento de ahora. Sin eso no se arma una evaluación."
    : conditions.code === "no_knowledge" ? "Primero cargá el conocimiento del agente."
    : "La versión vigente del conocimiento no se puede leer. Avisá a soporte.";

  return (
    <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
      <Link href="/call-center" className="text-xs text-gray-500 hover:text-gray-800">← Volver a conversaciones</Link>
      <h1 className="mt-3 text-xl font-bold text-gray-900">Evaluación del agente</h1>
      <p className="mt-1 text-sm text-gray-500">
        Cada corrida toma conversaciones ya resueltas, las corta justo antes del primer mensaje de un operador y le pide al
        agente que decida, con el modelo real y por el mismo camino que una conversación de verdad. Después dos personas
        marcan qué correspondía y juzgan lo que hizo. No le escribe a ningún cliente y no toca Emozion.
      </p>

      <section className={`mt-5 rounded-lg border px-4 py-3 ${conditions.ok ? "border-green-200 bg-green-50" : "border-amber-200 bg-amber-50"}`}>
        <p className={`text-sm font-semibold ${conditions.ok ? "text-green-900" : "text-amber-900"}`}>
          {conditions.ok ? `Se puede evaluar: la prueba de fuga está aprobada (corrida ${conditions.leakRun}) y el conocimiento vigente es la versión ${conditions.conditions.knowledgeVersion}.` : "Ahora no se puede armar una evaluación."}
        </p>
        <p className={`mt-1 text-xs ${conditions.ok ? "text-green-800" : "text-amber-800"}`}>
          Al modelo le llega solo texto que pasó por el filtro de datos personales y por el control final. Si después de armada la
          corrida cambia el filtro, el conocimiento o las instrucciones del modelo, la corrida se detiene y hace falta una nueva.
        </p>
      </section>

      <section className="mt-6 rounded-lg border border-gray-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-gray-800">Armar una corrida</h2>
        <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-gray-600">
          <li>La muestra sale de las cuatro semanas completas anteriores a la última. La última semana completa queda reservada y no se toca.</li>
          <li>Las conversaciones no se modifican: solo se leen. Cada corrida usa conversaciones que no estuvieron en otra.</li>
          <li>Armar no llama al modelo. Correr sí: tope de gasto de {usd(RUN_CAP_MICRO_USD)} por corrida.</li>
          <li>Se guarda el texto ya filtrado y lo que escribió el modelo. Se borra a los {TEXT_RETENTION_DAYS} días de cerrada la corrida, o enseguida si se descarta.</li>
          <li>Con pocas conversaciones es una primera mirada. La medición amplia la da el modo sombra.</li>
        </ul>
        <StartEvalButton
          blockedBy={blockedBy}
          options={[
            { kind: "medicion", label: `Medición: ${PLANS.medicion.size} conversaciones (${PLANS.medicion.size - hard("medicion")} representativas y ${hard("medicion")} difíciles)`, detail: `${quotaText("medicion")}. Cuenta para los criterios.` },
            { kind: "medicion_redactado", label: `Medición, modo redactado: ${PLANS.medicion_redactado.size} conversaciones`, detail: "El mismo reparto, con el agente en modo redactado: el modelo redacta las consultas informativas con los datos de la planilla y el código comprueba cada dato. Son otras conversaciones." },
            { kind: "ajuste", label: `Ajuste: ${PLANS.ajuste.size} conversaciones`, detail: `${quotaText("ajuste")}. Sirve para ver que todo funciona y corregir. No cuenta para los criterios.` },
          ]}
        />
      </section>

      <section className="mt-8">
        <h2 className="text-sm font-semibold text-gray-800">Corridas</h2>
        {runs.length === 0 ? (
          <p className="mt-2 text-sm text-gray-500">Ninguna todavía.</p>
        ) : (
          <div className="mt-2 overflow-x-auto rounded-lg border border-gray-200 bg-white">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-gray-200 text-xs text-gray-500">
                <tr>{["Corrida", "Tipo", "Armada", "Se midió con", "Gasto", "Estado", ""].map((h, i) => <th key={i} className="px-3 py-2 font-medium">{h}</th>)}</tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id} className="border-b border-gray-100 last:border-0 tabular-nums">
                    <td className="px-3 py-2 font-medium">{r.number}</td>
                    <td className="px-3 py-2">{kindLabel(r.kind)}</td>
                    <td className="px-3 py-2">{formatDateTimeAR(r.startedAt)}</td>
                    <td className="px-3 py-2">{sizeText(r.kind, r.sampleRequested, r.sampleSize)}</td>
                    <td className="px-3 py-2">{usd(r.spentMicroUsd)}</td>
                    <td className="px-3 py-2">{statusLabel(r.status, r.stopReason)}</td>
                    <td className="px-3 py-2 text-right"><Link href={`/call-center/agente/evaluacion/${r.id}`} className="font-medium text-[#1E2D5A] hover:underline">Abrir</Link></td>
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
