import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { loginRedirectFor } from "@/lib/callback-url";
import { prisma } from "@/lib/prisma";
import { canConfigureAgentRuntime, canViewAgentOperation } from "@/lib/permissions";
import { loadRuntimeSpend, runtimeBudget } from "@/lib/agent/runtime/budget";
import { CONFIG_TOPICS, DEFAULT_RUNTIME_CONFIG, EMOZION_ACCOUNT_ID, effectiveMode, retentionDaysOf, type ConfigMode } from "@/lib/agent/runtime/config";
import { loadCurrentConfig, recentTurns, turnTotals, type CurrentConfig, type TurnRow } from "@/lib/agent/runtime/config-store";
import { SKIP_TEXT } from "@/lib/agent/runtime/skip-text";
import { runtimeMode } from "@/lib/agent/runtime/trigger";
import { loadSweepPanel, sweepPanel, type Level, type PanelView } from "@/lib/agent/runtime/sweep-panel";
import { ACTION_LABELS, REASON_LABELS } from "@/lib/agent/try/display";
import { loadLeakClearance } from "@/lib/agent/eval/assemble";
import ConfigForm from "./ConfigForm";

export const metadata = { title: "Call Center — Operación del agente" };
export const dynamic = "force-dynamic";

const MODE_TEXT: Record<ConfigMode, string> = { apagado: "Apagado", sombra: "Sombra", sugerencias: "Sugerencias internas", respuestas: "Respuestas al cliente" };
const TOPIC_TEXT: Record<string, string> = {
  horarios: "Horarios", sucursales: "Sucursales y direcciones", obras_sociales: "Obras sociales", envios: "Envíos", retiro: "Retiro en sucursal", servicios: "Servicios",
  tienda_online: "Tienda online", medios_de_pago: "Medios de pago", promociones: "Promociones", atencion_por_chat: "Atención por chat", pedidos_y_pagos: "Pedidos y pagos",
};
const STATUS_TEXT: Record<string, string> = { DECIDIDO: "Decidido", REEMPLAZADO: "Reemplazado por un mensaje posterior", DESCARTADO: "Descartado", FALLO: "Fallo técnico" };
const CHECK_TEXT: Record<string, string> = { ...SKIP_TEXT, HUMAN_ASSIGNED: "Una persona tomó la conversación" };
const usd = (microUsd: number) => `USD ${(microUsd / 1_000_000).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = new Intl.DateTimeFormat("es-AR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "America/Argentina/Buenos_Aires" });
const label = (map: Readonly<Record<string, string>>, key: string | null) => (key === null ? "—" : Object.hasOwn(map, key) ? map[key] : key);

const hhmm = new Intl.DateTimeFormat("es-AR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Argentina/Buenos_Aires" });
const LEVEL_STYLE: Record<Level, { box: string; dot: string; word: string }> = {
  ok: { box: "border-green-200 bg-green-50", dot: "bg-green-600", word: "Bien" },
  info: { box: "border-gray-200 bg-gray-50", dot: "bg-gray-400", word: "Información" },
  atencion: { box: "border-amber-300 bg-amber-50", dot: "bg-amber-500", word: "Atención" },
  problema: { box: "border-red-300 bg-red-50", dot: "bg-red-600", word: "Problema" },
};

// El procesamiento del agente: último barrido y fallas pendientes de confirmación (sweep-panel.ts). Solo lectura.
function SweepBox({ v }: { v: PanelView | null }) {
  if (v === null) return <p className="mt-2 text-sm text-gray-500">No se pudo leer el estado del barrido.</p>;
  const style = LEVEL_STYLE[v.level];
  return (
    <>
      <div className={`mt-3 rounded-md border p-3 ${style.box}`} role="status">
        <p className="flex items-center gap-2 text-sm font-medium text-gray-900">
          <span className={`inline-block h-2.5 w-2.5 rounded-full ${style.dot}`} aria-hidden="true" />
          <span>{style.word}: {v.title}</span>
        </p>
        {v.reasons.length > 0 && <ul className="mt-1 list-disc pl-6 text-xs text-gray-800">{v.reasons.map((r) => <li key={r}>{r}</li>)}</ul>}
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
        <div><dt className="text-xs text-gray-500">Último barrido</dt><dd className="text-sm font-medium tabular-nums text-gray-900">{v.sweep === null ? "—" : `${hhmm.format(v.sweep.startedAt)} (hace ${v.sweep.minutesAgo} min)`}</dd></div>
        <div><dt className="text-xs text-gray-500">Lo pidió</dt><dd className="text-sm font-medium text-gray-900">{v.sweep?.origin ?? "—"}</dd></div>
        <div><dt className="text-xs text-gray-500">Resultado</dt><dd className="text-sm font-medium text-gray-900">{v.sweep === null ? "—" : `${v.sweep.result}${v.sweep.seconds !== null ? ` · ${v.sweep.seconds.toLocaleString("es-AR")} s` : ""}`}</dd></div>
        <div><dt className="text-xs text-gray-500">Fallas sin confirmar</dt><dd className="text-sm font-medium tabular-nums text-gray-900">{v.alert.count}</dd></div>
        <div><dt className="text-xs text-gray-500">Última falla registrada</dt><dd className="text-sm font-medium tabular-nums text-gray-900">{v.alert.lastAt === null ? "—" : when.format(v.alert.lastAt)}</dd></div>
      </dl>
    </>
  );
}

function Turn({ t }: { t: TurnRow }) {
  const why = t.status === "FALLO" ? `Código: ${t.failure ?? "—"}` : t.status === "DESCARTADO" ? label(CHECK_TEXT, t.checkReason) : label(REASON_LABELS, t.reason);
  return (
    <li className="border-t border-gray-100 py-2">
      <p className="text-xs text-gray-500">
        {when.format(t.createdAt)} · {label(MODE_TEXT, t.mode)} · {label(STATUS_TEXT, t.status)}
        {t.topic ? ` · ${label(TOPIC_TEXT, t.topic)}` : ""}{t.ms !== null ? ` · ${(t.ms / 1000).toLocaleString("es-AR", { maximumFractionDigits: 1 })} s` : ""}
      </p>
      <p className="text-sm text-gray-900">{label(ACTION_LABELS, t.action)}{t.needsHuman ? " · necesita una persona" : ""} <span className="text-gray-500">— {why}</span></p>
      {t.text !== null && <p className="mt-1 whitespace-pre-wrap rounded bg-gray-50 px-2 py-1 text-sm text-gray-800">{t.text}</p>}
      {t.note !== null && <p className="mt-1 whitespace-pre-wrap rounded bg-amber-50 px-2 py-1 text-xs text-gray-700">{t.note}</p>}
    </li>
  );
}

// Operación del agente sobre conversaciones reales: el modo vigente, el gasto de hoy, las últimas
// decisiones y, para Dirección, la configuración. Supervisión, Administrador y Dirección; el usuario
// se vuelve a leer de la base. Acá no se muestra ningún mensaje de un cliente: solo lo que el agente
// decidió y el texto que habría mandado, que se guarda unos días y después se vacía.
export default async function AgentOperationPage() {
  const session = await auth();
  const id = session?.user?.id;
  const user = id ? await prisma.user.findUnique({ where: { id }, select: { active: true, role: true } }) : null;
  if (!user || !user.active) redirect(loginRedirectFor("/call-center/agente/operacion", !!session?.user));
  if (!canViewAgentOperation(user)) redirect("/sin-acceso");

  const now = new Date();
  const envMode = runtimeMode(process.env);
  let ready = true;
  let current: CurrentConfig | null = null;
  let turns: TurnRow[] = [];
  let totals: Awaited<ReturnType<typeof turnTotals>> = [];
  let spent: number | null = null;
  try {
    current = await loadCurrentConfig(prisma);
    const retentionDays = retentionDaysOf(current);
    [turns, totals] = await Promise.all([recentTurns(prisma, { limit: 50, retentionDays, now }), turnTotals(prisma, new Date(now.getTime() - 24 * 60 * 60 * 1000))]);
    spent = runtimeBudget(await loadRuntimeSpend(prisma, now), current?.config?.dailyCapMicroUsd ?? 0).spentMicroUsd;
  } catch {
    // Las tablas todavía no existen (falta aplicar el cambio de base) o la base no respondió. El error no se muestra.
    ready = false;
    console.error("[agente] no se pudo leer la operación del agente");
  }
  // La prueba de fuga: sin ella aprobada y vigente, ninguna conversación real sale al modelo. Si no se puede leer, se muestra como sin comprobar.
  let leak: "ok" | "blocked" | "unknown" = "unknown";
  if (ready) {
    try { leak = (await loadLeakClearance(prisma)).ok ? "ok" : "blocked"; }
    catch { console.error("[agente] no se pudo leer la prueba de fuga"); }
  }
  const config = current?.config ?? null;
  const effective = effectiveMode(envMode, config);
  // El barrido se lee aparte: si falla, el resto de la pantalla se muestra igual.
  let sweepView: PanelView | null = null;
  if (ready) {
    try { sweepView = sweepPanel({ envMode, effective, ...(await loadSweepPanel(prisma as unknown as Parameters<typeof loadSweepPanel>[0])), now }); }
    catch { console.error("[agente] no se pudo leer el estado del barrido"); }
  }
  const decided = totals.reduce((sum, r) => sum + r.n, 0);
  const count = (pick: (r: (typeof totals)[number]) => boolean) => totals.filter(pick).reduce((sum, r) => sum + r.n, 0);

  return (
    <main className="mx-auto max-w-5xl px-4 pb-8 pt-6 sm:px-6">
      <h1 className="text-xl font-bold text-gray-900">Operación del agente</h1>
      <p className="mt-1 text-sm text-gray-500">
        El agente sobre conversaciones reales. En sombra decide y registra, pero no le escribe a ningún cliente ni deja nada en Emozion.
      </p>

      {!ready ? (
        <p className="mt-6 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">Todavía no se puede mostrar: falta aplicar el cambio de base de esta pantalla, o la base no respondió.</p>
      ) : (
        <>
          <section className="mt-6 rounded-lg border border-gray-200 bg-white p-4">
            <h2 className="text-sm font-semibold text-gray-800">Estado</h2>
            <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
              <div><dt className="text-xs text-gray-500">Modo que vale ahora</dt><dd className="text-lg font-semibold text-gray-900">{MODE_TEXT[effective]}</dd></div>
              <div><dt className="text-xs text-gray-500">Interruptor del servidor</dt><dd className="text-sm font-medium text-gray-900">{envMode === "sombra" ? "Permite hasta sombra" : "Apagado"}</dd></div>
              <div><dt className="text-xs text-gray-500">Configuración</dt><dd className="text-sm font-medium text-gray-900">{current === null ? "Ninguna guardada" : config === null ? `Versión ${current.number}: no es válida` : `Versión ${current.number}: ${MODE_TEXT[config.mode]}`}</dd></div>
              <div><dt className="text-xs text-gray-500">Prueba de fuga</dt><dd className="text-sm font-medium text-gray-900">{leak === "ok" ? "Aprobada y vigente" : leak === "blocked" ? "Sin aprobar o vencida" : "No se pudo comprobar"}</dd></div>
              <div><dt className="text-xs text-gray-500">Gasto de hoy</dt><dd className="text-sm font-medium tabular-nums text-gray-900">{spent === null ? "—" : usd(spent)}{config ? ` de ${usd(config.dailyCapMicroUsd)}` : ""}</dd></div>
            </dl>
            {effective !== "apagado" && leak !== "ok" && (
              <p className="mt-3 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
                Mientras la prueba de fuga no esté aprobada y vigente para el filtro de ahora, el agente no manda ninguna conversación al modelo: cada mensaje queda registrado como descartado por ese motivo.
              </p>
            )}
            {effective === "apagado" && (
              <p className="mt-3 text-xs text-gray-600">
                Apagado: no se decide ninguna conversación ni se llama al modelo.
                {envMode === "apagado" ? " El interruptor del servidor está apagado; la configuración sola no lo prende." : current === null || config === null ? " No hay una configuración válida guardada." : ""}
              </p>
            )}
          </section>

          <section className="mt-6 rounded-lg border border-gray-200 bg-white p-4">
            <h2 className="text-sm font-semibold text-gray-800">Procesamiento</h2>
            <p className="mt-1 text-xs text-gray-500">
              El barrido retoma lo pendiente cada cinco minutos como máximo: lo piden los eventos de Emozion y la tarea programada de GitHub, que puede demorarse.
            </p>
            <SweepBox v={sweepView} />
          </section>

          <section className="mt-6 rounded-lg border border-gray-200 bg-white p-4">
            <h2 className="text-sm font-semibold text-gray-800">Últimas 24 horas</h2>
            {decided === 0 ? <p className="mt-2 text-sm text-gray-500">Sin decisiones.</p> : (
              <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
                <div><dt className="text-xs text-gray-500">Decisiones</dt><dd className="text-lg font-semibold tabular-nums">{decided}</dd></div>
                <div><dt className="text-xs text-gray-500">Habría respondido</dt><dd className="text-lg font-semibold tabular-nums">{count((r) => r.status === "DECIDIDO" && r.action === "reply")}</dd></div>
                <div><dt className="text-xs text-gray-500">Habría derivado</dt><dd className="text-lg font-semibold tabular-nums">{count((r) => r.status === "DECIDIDO" && r.action === "derive")}</dd></div>
                <div><dt className="text-xs text-gray-500">En silencio</dt><dd className="text-lg font-semibold tabular-nums">{count((r) => r.status === "DECIDIDO" && r.action === "silent")}</dd></div>
                <div><dt className="text-xs text-gray-500">Fallos técnicos</dt><dd className="text-lg font-semibold tabular-nums">{count((r) => r.status === "FALLO")}</dd></div>
              </dl>
            )}
          </section>

          {canConfigureAgentRuntime(user) && (
            <section className="mt-6 rounded-lg border border-gray-200 bg-white p-4">
              <h2 className="text-sm font-semibold text-gray-800">Configuración</h2>
              <p className="mt-1 text-xs text-gray-500">Cada cambio se guarda como una versión nueva y queda registrado. Guardar «Apagado» frena al agente al instante.</p>
              <ConfigForm initial={config ?? DEFAULT_RUNTIME_CONFIG} topics={CONFIG_TOPICS.map((key) => ({ key, label: label(TOPIC_TEXT, key) }))} account={EMOZION_ACCOUNT_ID} />
            </section>
          )}

          <section className="mt-6 rounded-lg border border-gray-200 bg-white p-4">
            <h2 className="text-sm font-semibold text-gray-800">Últimas decisiones</h2>
            <p className="mt-1 text-xs text-gray-500">
              El texto es lo que el agente habría mandado; no le llegó a nadie. Se guarda {retentionDaysOf(current)} {retentionDaysOf(current) === 1 ? "día" : "días"} y después se vacía.
            </p>
            {turns.length === 0 ? <p className="mt-2 text-sm text-gray-500">Todavía no hay decisiones.</p> : <ul className="mt-2">{turns.map((t) => <Turn key={t.id} t={t} />)}</ul>}
          </section>
        </>
      )}
    </main>
  );
}
