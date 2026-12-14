import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { loginRedirectFor } from "@/lib/callback-url";
import { prisma } from "@/lib/prisma";
import { usageAccess } from "@/lib/agent/usage/access";
import { MODEL_PRICES, PRICES_AS_OF } from "@/lib/agent/usage/pricing";
import { loadTryUsage, loadUsageSummary, monthRange, type UsageRow, type UsageSummary } from "@/lib/agent/usage/report";

export const metadata = { title: "Call Center — Consumo del modelo" };
export const dynamic = "force-dynamic";

const TASK_TEXT: Record<string, string> = { classify: "Clasificar", draft: "Redactar", verify: "Verificar", extract: "Resumen del pedido", other: "Otra" };
const number = new Intl.NumberFormat("es-AR");
/** Millonésimas de dólar a dólares. Por debajo de un centavo se muestran más decimales. */
function usd(microUsd: number): string {
  const value = microUsd / 1_000_000;
  return `USD ${value.toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: value !== 0 && value < 1 ? 4 : 2 })}`;
}
const monthName = (from: Date) => new Intl.DateTimeFormat("es-AR", { month: "long", year: "numeric", timeZone: "America/Argentina/Buenos_Aires" }).format(from);
const day = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

function Table({ title, first, rows, label }: { title: string; first: string; rows: UsageRow[]; label: (key: string) => string }) {
  return (
    <div className="mt-4">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">{title}</h3>
      <div className="mt-1 overflow-x-auto">
        <table className="w-full min-w-[520px] text-left text-sm">
          <thead className="text-xs text-gray-500">
            <tr>
              <th className="py-1 pr-3 font-medium">{first}</th>
              <th className="py-1 pr-3 text-right font-medium">Llamadas</th>
              <th className="py-1 pr-3 text-right font-medium">Con error</th>
              <th className="py-1 pr-3 text-right font-medium">Tokens de entrada</th>
              <th className="py-1 pr-3 text-right font-medium">Tokens de salida</th>
              <th className="py-1 text-right font-medium">Costo estimado</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key} className="border-t border-gray-100">
                <td className="py-1.5 pr-3 text-gray-900">{label(r.key)}</td>
                <td className="py-1.5 pr-3 text-right tabular-nums">{number.format(r.calls)}</td>
                <td className="py-1.5 pr-3 text-right tabular-nums">{number.format(r.errors)}</td>
                <td className="py-1.5 pr-3 text-right tabular-nums">{number.format(r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens)}</td>
                <td className="py-1.5 pr-3 text-right tabular-nums">{number.format(r.outputTokens)}</td>
                <td className="py-1.5 text-right tabular-nums">{usd(r.costMicroUsd)}{r.unpricedCalls > 0 ? " *" : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Month({ title, summary, tryUsage }: { title: string; summary: UsageSummary; tryUsage: { calls: number; costMicroUsd: number } | null }) {
  const { total } = summary;
  return (
    <section className="mt-6 rounded-lg border border-gray-200 bg-white p-4">
      <h2 className="text-sm font-semibold capitalize text-gray-800">{title}</h2>
      {total.calls === 0 ? (
        <p className="mt-2 text-sm text-gray-500">Sin llamadas al modelo en este mes.</p>
      ) : (
        <>
          <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div><dt className="text-xs text-gray-500">Costo estimado</dt><dd className="text-lg font-semibold tabular-nums text-gray-900">{usd(total.costMicroUsd)}</dd></div>
            <div><dt className="text-xs text-gray-500">Llamadas</dt><dd className="text-lg font-semibold tabular-nums text-gray-900">{number.format(total.calls)}</dd></div>
            <div><dt className="text-xs text-gray-500">Conversaciones</dt><dd className="text-lg font-semibold tabular-nums text-gray-900">{number.format(summary.conversations)}</dd></div>
            <div>
              <dt className="text-xs text-gray-500">Promedio por conversación</dt>
              <dd className="text-lg font-semibold tabular-nums text-gray-900">
                {summary.averagePerConversationMicroUsd === null ? "—" : usd(summary.averagePerConversationMicroUsd)}{total.unpricedCalls > 0 && summary.averagePerConversationMicroUsd !== null ? " *" : ""}
              </dd>
            </div>
          </dl>
          {tryUsage !== null && tryUsage.calls > 0 && (
            <p className="mt-3 text-xs text-gray-600">
              De este total, {usd(tryUsage.costMicroUsd)} ({number.format(tryUsage.calls)} llamadas) son pruebas hechas desde la página «Probar el agente», no conversaciones con clientes.
            </p>
          )}
          <Table title="Por modelo" first="Modelo" rows={summary.byModel} label={(key) => key} />
          <Table title="Por función" first="Función" rows={summary.byTask} label={(key) => TASK_TEXT[key] ?? key} />
          {total.unpricedCalls > 0 && (
            <p className="mt-3 text-xs text-amber-800">
              * {number.format(total.unpricedCalls)} llamadas no tienen costo estimado (el modelo no tiene precio cargado, o la llamada falló
              sin informar cuánto consumió): están contadas, pero su costo no está en el total ni en el promedio, que por eso quedan por debajo del real.
            </p>
          )}
        </>
      )}
    </section>
  );
}

// Consumo del modelo del agente IA: totales del mes y del mes anterior. Supervisión,
// Administrador y Dirección; el usuario se vuelve a leer de la base. Solo lectura, y sin texto
// de ninguna conversación: la tabla de la que sale no lo guarda.
export default async function AgentUsagePage() {
  const session = await auth();
  const access = await usageAccess(prisma, session?.user?.id);
  if (access.status === 401) redirect(loginRedirectFor("/call-center/agente/consumo", !!session?.user));
  if (access.status === 403) redirect("/sin-acceso");

  const { from, to, previousFrom } = monthRange(new Date());
  let months: { current: UsageSummary; previous: UsageSummary } | null = null;
  try {
    const [current, previous] = await Promise.all([loadUsageSummary(prisma, from, to), loadUsageSummary(prisma, previousFrom, from)]);
    months = { current, previous };
  } catch {
    // La tabla todavía no existe (falta aplicar el cambio de base) o la base no respondió. El error no se muestra.
    console.error("[agente] no se pudo leer el consumo del modelo");
  }

  // Las pruebas, aparte: si la columna de la marca todavía no existe, el resumen se muestra igual.
  let tries: { current: { calls: number; costMicroUsd: number }; previous: { calls: number; costMicroUsd: number } } | null = null;
  try {
    const [current, previous] = await Promise.all([loadTryUsage(prisma, from, to), loadTryUsage(prisma, previousFrom, from)]);
    tries = { current, previous };
  } catch { /* sin el dato */ }

  return (
    <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
      <Link href="/call-center" className="text-xs text-gray-500 hover:text-gray-800">← Volver a conversaciones</Link>
      <h1 className="mt-3 text-xl font-bold text-gray-900">Consumo del modelo</h1>
      <p className="mt-1 text-sm text-gray-500">
        Cada llamada del agente a un modelo de lenguaje queda registrada: qué modelo, cuántos tokens, para qué y por qué
        conversación. No se guarda ningún texto. El costo es una estimación con los precios del {day(PRICES_AS_OF)}; lo que
        se factura es lo que informa el proveedor.
      </p>

      {months === null ? (
        <section className="mt-5 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3">
          <p className="text-sm font-semibold text-amber-900">Todavía no se puede mostrar el consumo.</p>
          <p className="mt-0.5 text-sm text-amber-900">Falta aplicar el cambio de base de este registro, o la base no respondió. Avisá a soporte.</p>
        </section>
      ) : (
        <>
          <Month title={monthName(from)} summary={months.current} tryUsage={tries?.current ?? null} />
          <Month title={monthName(previousFrom)} summary={months.previous} tryUsage={tries?.previous ?? null} />
        </>
      )}

      <section className="mt-6 rounded-lg border border-gray-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-gray-800">Precios usados para estimar</h2>
        <p className="mt-1 text-xs text-gray-500">
          Dólares por millón de tokens, al {day(PRICES_AS_OF)}. Cada llamada guarda con qué fecha de precios se estimó: si los precios
          cambiaron durante el mes, las llamadas anteriores quedan con el precio de su momento.
        </p>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full min-w-[520px] max-w-2xl text-left text-sm">
            <thead className="text-xs text-gray-500">
              <tr>
                <th className="py-1 pr-3 font-medium">Modelo</th>
                <th className="py-1 pr-3 text-right font-medium">Entrada</th>
                <th className="py-1 pr-3 text-right font-medium">Salida</th>
                <th className="py-1 pr-3 text-right font-medium">Lectura de caché</th>
                <th className="py-1 text-right font-medium">Escritura de caché</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(MODEL_PRICES).flatMap(([model, price]) => [
                { key: model, label: price.above ? `${model} (pedidos de hasta ${number.format(price.above.inputTokens)} tokens)` : model, rates: price },
                ...(price.above ? [{ key: `${model}-above`, label: `${model} (pedidos más grandes)`, rates: price.above }] : []),
              ]).map(({ key, label, rates }) => (
                <tr key={key} className="border-t border-gray-100">
                  <td className="py-1.5 pr-3 text-gray-900">{label}</td>
                  {[rates.input, rates.output, rates.cacheRead, rates.cacheWrite].map((value, i) => (
                    <td key={i} className={`py-1.5 text-right tabular-nums ${i < 3 ? "pr-3" : ""}`}>{value.toLocaleString("es-AR", { maximumFractionDigits: 4 })}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}
