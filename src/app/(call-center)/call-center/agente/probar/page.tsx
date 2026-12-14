import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { loginRedirectFor } from "@/lib/callback-url";
import { prisma } from "@/lib/prisma";
import { buildAgentClient } from "@/lib/agent/model/client";
import { tryAccess } from "@/lib/agent/try/access";
import { loadTrySpend, tryBudget, type TryBudget } from "@/lib/agent/try/budget";
import { loadTryKnowledge } from "@/lib/agent/try/knowledge";
import { tryOptionsOf } from "@/lib/agent/try/service";
import type { TryOptions } from "@/lib/agent/try/scenario";
import TryChat from "./TryChat";

export const metadata = { title: "Call Center — Probar el agente" };
export const dynamic = "force-dynamic";

// Chat de prueba del agente IA: una persona escribe como si fuera un cliente y el agente
// responde con el modelo real y el conocimiento vigente, por el mismo camino que una
// conversación real. Supervisión, Administrador y Dirección; el usuario se vuelve a leer de la
// base. No toca Emozion ni le escribe a ningún cliente, y no guarda lo que se escribe.
export default async function TryAgentPage() {
  const session = await auth();
  const access = await tryAccess(prisma, session?.user?.id);
  if (access.status === 401) redirect(loginRedirectFor("/call-center/agente/probar", !!session?.user));
  if (access.status === 403) redirect("/sin-acceso");

  const now = new Date();
  const client = buildAgentClient();
  let options: TryOptions = { branches: [], insurers: [] };
  let knowledgeVersion: number | null = null;
  let budget: TryBudget | null = null;
  let blockedBy: string | null = !client.ok
    ? client.code === "not_production" ? "El chat de prueba solo funciona en producción, que es donde está la clave del modelo."
      : client.code === "no_key" ? "Falta cargar la clave del modelo en el servidor."
      : "El servidor tiene activado el registro del SDK del modelo (ANTHROPIC_LOG). Hay que quitarlo antes de usar el chat de prueba."
    : null;
  try {
    const loaded = await loadTryKnowledge(prisma);
    if (loaded.ok) { options = tryOptionsOf(loaded.knowledge); knowledgeVersion = loaded.knowledge.source?.version ?? null; }
    else blockedBy ??= "La versión vigente del conocimiento no se puede leer. Avisá a soporte.";
  } catch {
    console.error("[agente] no se pudo leer el conocimiento para el chat de prueba");
    blockedBy ??= "No se pudo leer el conocimiento. Probá de nuevo.";
  }
  try { budget = tryBudget(await loadTrySpend(prisma, now)); }
  catch {
    // La columna de la marca de prueba todavía no existe, o la base no respondió. El error no se muestra.
    console.error("[agente] no se pudo leer el gasto del chat de prueba");
    blockedBy ??= "Falta aplicar el cambio de base de esta página, o la base no respondió. Avisá a soporte.";
  }

  return (
    <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
      <Link href="/call-center" className="text-xs text-gray-500 hover:text-gray-800">← Volver a conversaciones</Link>
      <h1 className="mt-3 text-xl font-bold text-gray-900">Probar el agente</h1>
      <p className="mt-1 text-sm text-gray-500">
        Escribí como si fueras un cliente. El agente responde con el modelo real y el conocimiento vigente
        {knowledgeVersion === null ? " (todavía no hay ninguna versión cargada)" : ` (versión ${knowledgeVersion})`}, por el mismo camino que una
        conversación real: compuertas, filtro de datos, control final, reglas de tono y textos fijos. Acá el agente corre siempre encendido, en modo
        responder y con todos los temas habilitados, esté como esté su configuración real: sirve para ver qué haría, no para saber si hoy está
        activo. No toca Emozion ni le escribe a ningún cliente.
      </p>

      <section className="mt-5 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3">
        <p className="text-sm font-semibold text-amber-900">No pegues datos de clientes reales.</p>
        <p className="mt-0.5 text-sm text-amber-900">
          Usá nombres, teléfonos, direcciones y recetas inventados. El filtro de datos personales corre igual que en una conversación real.
        </p>
      </section>

      <TryChat options={options} initialBudget={budget} blockedBy={blockedBy} serverNow={now.getTime()} />
    </main>
  );
}
