"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { GeoProvider } from "@/lib/agent/core/types";
import { GEO_CREDITS, GEO_PROVIDERS, GEO_PROVIDER_LABELS } from "@/lib/agent/geo/options";
import type { TryBudget } from "@/lib/agent/try/budget";
import { TASK_LABELS, choiceLabel } from "@/lib/agent/try/display";
import {
  CLOCK_STEP_MS, MAX_CHAT_MESSAGES, MAX_MESSAGE_CHARS, MAX_SESSION_MS, TRY_KINDS, TRY_KIND_LABELS, TRY_MODES, TRY_MODE_LABELS, chatPayload, presetMessages, stylesOf, withStyle,
  type ChatEntry, type LocalFile, type TryCoverage, type TryKind, type TryMode, type TryOptions, type TryScenario,
} from "@/lib/agent/try/scenario";
import type { TryTurn } from "@/lib/agent/try/service";

// El chat de prueba. Todo lo que se escribe vive en esta pestaña: el servidor no lo guarda. Se
// pierde al borrar la prueba, al recargar o al cerrar la página.
//
// Un archivo adjunto NO se manda al servidor: queda en el navegador, y al servidor se le dice
// solo que hay un adjunto y si es una imagen o un archivo.

const STOP_TEXT: Record<string, string> = {
  DIGITS: "cinco dígitos seguidos o más",
  AT_SIGN: "una arroba",
  LABELED_NUMBER: "una palabra de dato seguida de un número",
};
const WRITTEN_BY: Record<string, string> = {
  codigo: "El código, con un texto fijo o aprobado",
  modelo: "El modelo",
  modelo_con_comienzo_del_codigo: "El modelo, con el comienzo puesto por el código",
};

function usd(microUsd: number): string {
  const value = microUsd / 1_000_000;
  return `USD ${value.toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: value !== 0 && value < 1 ? 4 : 2 })}`;
}

/** `reloj`: se adelantó el reloj de la prueba; `minutes` es el total adelantado hasta ahí. */
type Entry = ChatEntry | { type: "turno"; turn: TryTurn } | { type: "reloj"; minutes: number };

/** La conversación con un modo. Con "Los dos" hay dos, con los mismos mensajes del cliente: cada una lleva sus respuestas y su ficha. */
interface Lane { style: "actual" | "redactado"; entries: Entry[] }

function Detail({ turn }: { turn: TryTurn }) {
  const cost = turn.modelCalls.reduce((sum, c) => sum + (c.costMicroUsd ?? 0), 0);
  const unknownCosts = turn.modelCalls.filter((c) => c.costMicroUsd === null).length;
  const row = (label: string, value: React.ReactNode) => (
    <div className="grid grid-cols-[9rem_1fr] gap-2 py-1">
      <dt className="text-xs text-gray-500">{label}</dt>
      <dd className="text-xs text-gray-900">{value}</dd>
    </div>
  );
  return (
    <details className="mt-1 rounded-md border border-gray-200 bg-gray-50 px-3 py-2">
      <summary className="cursor-pointer text-xs font-medium text-gray-700">
        {turn.actionLabel}: {turn.reasonLabel}
      </summary>
      <dl className="mt-2 divide-y divide-gray-200">
        {row("Qué decidió", <>{turn.actionLabel}{turn.needsHuman ? " · queda marcada para una persona" : ""}{turn.priority ? " · prioridad para el operador" : ""}</>)}
        {row("Por qué", <>{turn.reasonLabel} <span className="text-gray-400">({turn.reason}{turn.gate !== null ? `, compuerta ${turn.gate}` : ""})</span></>)}
        {row("Qué clasificó", turn.topic === null && turn.intent === null ? "No llegó a clasificar" : <>Tema: {turn.topic ?? "ninguno"} · Intención: {turn.intent ?? "—"}</>)}
        {row("Qué eligió el modelo", turn.choice === null ? "Nada: no llegó a elegir" : choiceLabel(turn.choice))}
        {row("Sucursal de la respuesta", turn.branch ?? "Ninguna")}
        {row("Texto para el cliente", turn.reply ?? "Ninguno")}
        {turn.redecided !== null && row("Revalidación", `La primera decisión dejó de valer mientras se armaba (${turn.redecided}). Se decidió de nuevo en el mismo turno, como en una conversación real.`)}
        {turn.expired !== null && row("Freno", `Apareció un freno mientras se armaba (${turn.expired}). No se manda nada.`)}
        {turn.suggestion !== null && row("Sugerencia interna", turn.suggestion)}
        {row("Quién lo escribió", turn.writtenBy === null ? "—" : WRITTEN_BY[turn.writtenBy])}
        {row("Conocimiento usado", turn.usedKeys.length > 0 ? turn.usedKeys.join(", ") : "Ninguna entrada")}
        {row("Reglas y verificación", <>{turn.failedRule ? `El texto no pasó la regla ${turn.failedRule}; ` : ""}{turn.secondReading}</>)}
        {turn.rejections.length > 0 && row("Texto rechazado", (
          <ul className="space-y-1">
            {turn.rejections.map((r, i) => (
              <li key={i}>
                {i === 0 ? "Primer intento" : "Segundo intento"}: {r.sentence === null ? "el texto (no se muestra)" : <>«{r.sentence}»</>} no pasó la regla {r.rule}. {r.ruleText}
                {i === 0 && turn.retried ? " Se le pidió al modelo que redacte de nuevo." : ""}
                {i === 0 && !turn.retried ? " No se le pidió de nuevo: lo que escribió no puede volver al modelo." : ""}
              </li>
            ))}
          </ul>
        ))}
        {row("Filtro de datos", turn.replaced === null ? "No llegó a correr" : turn.replaced.length === 0 ? "No reemplazó nada" : turn.replaced.map((r) => `${r.label}: ${r.count}`).join(" · "))}
        {row("Control final", turn.stopped.length === 0 ? "No frenó nada" : `Frenó por ${turn.stopped.map((c) => STOP_TEXT[c] ?? c).join(", ")}`)}
        {row("Ficha del pedido", turn.note === null ? turn.noteState : (
          <>
            <pre className="whitespace-pre-wrap font-sans">{turn.note}</pre>
            {turn.noteState !== "Hay ficha del pedido" && <p className="mt-1 text-gray-500">{turn.noteState}</p>}
          </>
        ))}
        {turn.orderNotice !== null && row("Aviso para el operador", <pre className="whitespace-pre-wrap font-sans">{turn.orderNotice}</pre>)}
        {row("Llamadas al modelo", turn.modelCalls.length === 0 ? "Ninguna" : (
          <ul className="space-y-0.5">
            {turn.modelCalls.map((c, i) => (
              <li key={i}>
                {TASK_LABELS[c.task] ?? c.task} · {c.model} · {c.ok ? "bien" : "falló"} · {c.inputTokens} tokens de entrada, {c.outputTokens} de salida ·{" "}
                {c.costMicroUsd === null ? "sin costo estimado" : usd(c.costMicroUsd)}
              </li>
            ))}
            <li className="font-medium">
              {unknownCosts === 0 ? `Total de este mensaje: ${usd(cost)}`
                : unknownCosts === turn.modelCalls.length ? "Total de este mensaje: costo desconocido (para el tope cuenta por el máximo)"
                : `Subtotal conocido de este mensaje: ${usd(cost)}. Lo que no se conoce cuenta por el máximo para el tope.`}
            </li>
          </ul>
        ))}
        {row("Lo que recibió el modelo", turn.modelInput === null
          ? "No se muestra: el control final encontró algo con forma de dato."
          : turn.modelInput.length === 0 ? "Nada" : (
            <ul className="space-y-1">
              {turn.modelInput.map((c, i) => (
                <li key={i}><span className="font-medium">{TASK_LABELS[c.task] ?? c.task}:</span> {c.texts.join(" | ")}</li>
              ))}
            </ul>
          ))}
      </dl>
      {turn.notSent.length > 0 && (
        <p className="mt-2 text-xs text-amber-800">
          No salió hacia el modelo ({turn.notSent.map((t) => TASK_LABELS[t] ?? t).join(", ")}): el pedido era más grande que el máximo. No gastó nada, y el agente lo toma como una falla del modelo.
        </p>
      )}
      {turn.repeated.length > 0 && (
        <p className="mt-2 text-xs text-amber-800">
          El agente pidió dos veces la misma tarea ({turn.repeated.map((t) => TASK_LABELS[t] ?? t).join(", ")}) y la segunda no salió: el tope del día cuenta una llamada de cada tarea por decisión. No gastó nada de más.
        </p>
      )}
      {turn.outOfTime.length > 0 && (
        <p className="mt-2 text-xs text-amber-800">
          No se llamó al modelo ({turn.outOfTime.map((t) => TASK_LABELS[t] ?? t).join(", ")}): ya no entraba en el plazo del mensaje. No gastó nada, y el agente lo toma como una falla del modelo.
        </p>
      )}
    </details>
  );
}

export default function TryChat({ options, initialBudget, blockedBy, serverNow }: {
  options: TryOptions; initialBudget: TryBudget | null; blockedBy: string | null; serverNow: number;
}) {
  // La hora es la del servidor: el reloj de esta computadora puede estar corrido.
  const clockOffset = useRef(serverNow - Date.now());
  // El reloj de la prueba se puede adelantar: no hay que esperar 15 minutos de verdad.
  const [advanced, setAdvanced] = useState(0);
  const advancedRef = useRef(0);
  const now = () => Date.now() + clockOffset.current + advancedRef.current;

  const [kind, setKind] = useState<TryKind>("nueva");
  const [branchId, setBranchId] = useState("");
  const [coverage, setCoverage] = useState("sin_contestar");
  const [order, setOrder] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [geolocation, setGeolocation] = useState<GeoProvider | "">("");

  const [mode, setMode] = useState<TryMode>("actual");

  const [session, setSession] = useState<{ startedAt: number; scenario: TryScenario; mode: TryMode } | null>(null);
  const [lanes, setLanes] = useState<Lane[]>([]);
  /** Con "Los dos": un modo contestó y el otro no. Lo contestado queda (ya se gastó) y se reintenta solo el que falta. */
  const [missing, setMissing] = useState<{ style: Lane["style"]; tick: boolean } | null>(null);
  const [draft, setDraft] = useState("");
  const [file, setFile] = useState<LocalFile | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [budget, setBudget] = useState<TryBudget | null>(initialBudget);
  const fileInput = useRef<HTMLInputElement>(null);
  const urls = useRef<string[]>([]);

  useEffect(() => () => { for (const url of urls.current) URL.revokeObjectURL(url); }, []);

  const scenario: TryScenario | null = useMemo(() => {
    const cov: TryCoverage = coverage === "sin_contestar" || kind === "nueva" ? { type: "sin_contestar" } : coverage === "particular" ? { type: "particular" } : { type: "obra_social", insurerId: coverage };
    // La geolocalización va solo si se prendió: apagada, el pedido es el de siempre.
    const geo = geolocation ? { geolocation } : {};
    if (kind === "nueva") return { kind, branchId: branchId || null, coverage: cov, order: null, ...geo };
    if (order.trim() === "") return null;
    if (kind === "retiro") return branchId ? { kind, branchId, coverage: cov, order, waiting, ...geo } : null;
    return { kind, branchId: null, coverage: cov, order, waiting, ...geo };
  }, [kind, branchId, coverage, order, waiting, geolocation]);

  const chatCount = Math.max(0, ...lanes.map((lane) => lane.entries.filter((e) => e.type === "cliente" || e.type === "agente").length));

  /**
   * Decide cada conversación, una por modo (`only`: solo esa). Devuelve `false` si no salió ninguna, y quien
   * llama vuelve atrás. Si salió la primera y la segunda no, lo contestado queda y la otra se puede reintentar.
   */
  async function send(current: { startedAt: number; scenario: TryScenario }, list: Lane[], tick = false, only?: Lane["style"]): Promise<boolean> {
    setBusy(true); setError(null);
    let done = list, answered = 0;
    let failed: Lane["style"] | null = null;
    // De a una: el tope del día se mira antes de cada decisión, con lo que gastó la anterior.
    for (const lane of list.filter((l) => only === undefined || l.style === only)) {
      const added = await decideLane({ ...current, scenario: withStyle(current.scenario, lane.style) }, lane.entries, tick);
      if (added === null) { failed = lane.style; break; }
      done = done.map((l) => (l.style === lane.style ? { ...l, entries: [...l.entries, ...added] } : l));
      answered++;
    }
    setBusy(false);
    if (answered === 0) return false;
    setLanes(done);
    setMissing(failed === null ? null : { style: failed, tick });
    return true;
  }

  /** Manda la conversación entera. Devuelve lo que hay que agregar, o `null` si no salió. */
  async function decideLane(current: { startedAt: number; scenario: TryScenario }, list: Entry[], tick: boolean): Promise<Entry[] | null> {
    try {
      const res = await fetch("/api/call-center/agent/try", {
        method: "POST", headers: { "Content-Type": "application/json" },
        // De un archivo viaja solo el tipo (chatPayload). Y no se siguen redirecciones: si la
        // sesión venció, lo escrito no se reenvía a la página de ingreso.
        body: JSON.stringify(chatPayload(current.startedAt, current.scenario, list, advancedRef.current, tick)),
        redirect: "manual",
      });
      if (res.type === "opaqueredirect" || res.status === 401) {
        setError("La sesión venció. Volvé a entrar a la plataforma y empezá la prueba de nuevo.");
        return null;
      }
      const body = (await res.json().catch(() => ({}))) as { data?: { turn: TryTurn; budget: TryBudget }; error?: string; budget?: TryBudget };
      if (body.budget) setBudget(body.budget);
      if (res.ok && body.data) {
        const { turn } = body.data;
        setBudget(body.data.budget);
        return [{ type: "turno", turn }, ...(turn.reply !== null ? [{ type: "agente" as const, text: turn.reply, at: now() }] : [])];
      }
      setError(body.error ?? "No se pudo procesar el mensaje.");
    } catch { setError("No se pudo conectar. Probá de nuevo."); }
    return null;
  }

  async function start() {
    if (!scenario) return;
    const current = { startedAt: now(), scenario, mode };
    const empty: Lane[] = stylesOf(mode).map((style) => ({ style, entries: [] }));
    advancedRef.current = 0; setAdvanced(0);
    setSession(current); setLanes(empty); setDraft(""); setError(null);
    // Si hubo menú, el agente decide al cierre del menú, antes de que el cliente escriba nada más.
    // Si esa decisión no salió, la prueba no queda abierta a medias: se vuelve a la situación de partida.
    if (scenario.kind !== "nueva" && !(await send(current, empty))) setSession(null);
  }

  /** Saca el archivo pendiente. `forget`: además libera su vista previa (no quedó en ningún mensaje). */
  function clearFile(forget: boolean) {
    if (forget && file?.previewUrl) {
      URL.revokeObjectURL(file.previewUrl);
      urls.current = urls.current.filter((url) => url !== file.previewUrl);
    }
    setFile(null);
    if (fileInput.current) fileInput.current.value = "";
  }

  function reset() {
    for (const url of urls.current) URL.revokeObjectURL(url);
    urls.current = [];
    advancedRef.current = 0; setAdvanced(0); setWaiting(false);
    setSession(null); setLanes([]); setMissing(null); setDraft(""); setError(null); setFile(null);
    if (fileInput.current) fileInput.current.value = "";
    // También la situación de partida: el pedido escrito en el menú es parte de la prueba.
    setKind("nueva"); setBranchId(""); setCoverage("sin_contestar"); setOrder("");
  }

  function pickFile(list: FileList | null) {
    const picked = list?.[0];
    if (!picked) return;
    if (file?.previewUrl) { URL.revokeObjectURL(file.previewUrl); urls.current = urls.current.filter((url) => url !== file.previewUrl); }
    const isImage = picked.type.startsWith("image/");
    const previewUrl = isImage ? URL.createObjectURL(picked) : null;
    if (previewUrl) urls.current.push(previewUrl);
    setFile({ name: picked.name, kind: isImage ? "image" : "file", previewUrl });
  }

  async function submit() {
    if (!session || busy || missing) return;
    const text = draft.trim() === "" ? null : draft;
    if (text === null && file === null) return;
    const mine: Entry = { type: "cliente", text, file, at: now() };
    const before = lanes;
    const next = before.map((lane) => ({ ...lane, entries: [...lane.entries, mine] }));
    setLanes(next); setDraft(""); clearFile(false);
    const ok = await send(session, next);
    // Si no salió, el mensaje vuelve a la caja para poder mandarlo de nuevo.
    if (!ok) { setLanes(before); setDraft(text ?? ""); setFile(mine.file); }
  }

  /** Adelanta el reloj 15 minutos y le pide al agente que decida, sin mensaje nuevo: es lo que pasa cuando el cliente espera. */
  async function advanceClock() {
    if (!session || busy || missing) return;
    const before = lanes;
    const previous = advancedRef.current;
    advancedRef.current = previous + CLOCK_STEP_MS; setAdvanced(advancedRef.current);
    const mark: Entry = { type: "reloj", minutes: advancedRef.current / 60_000 };
    const next = before.map((lane) => ({ ...lane, entries: [...lane.entries, mark] }));
    setLanes(next);
    const ok = await send(session, next, true);
    if (!ok) { advancedRef.current = previous; setAdvanced(previous); setLanes(before); }
  }

  const disabled = blockedBy !== null || (budget !== null && !budget.canRun);
  // Para decidir sin mensaje nuevo tiene que haber una conversación.
  const canAdvance = session !== null && (session.scenario.kind !== "nueva" || chatCount > 0) && now() - session.startedAt + CLOCK_STEP_MS <= MAX_SESSION_MS;
  const select = "mt-1 w-full rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm text-gray-900";

  return (
    <div className="mt-5">
      <p className="text-xs text-gray-600">
        {budget === null ? "No se pudo leer el gasto de hoy." : <>Gastado hoy en pruebas: <span className="font-semibold tabular-nums">{usd(budget.spentMicroUsd)}</span> de {usd(budget.capMicroUsd)}. El tope es por día y para todas las personas que usan esta página.</>}
      </p>
      {budget !== null && !budget.canRun && <p className="mt-1 text-sm text-amber-800">Se llegó al tope de gasto de hoy. Mañana se puede seguir: recargá la página para actualizar el gasto.</p>}
      {blockedBy && <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">{blockedBy}</p>}

      {session === null ? (
        <section className="mt-4 rounded-lg border border-gray-200 bg-white p-4">
          <h2 className="text-sm font-semibold text-gray-800">Situación de partida</h2>
          <fieldset className="mt-3">
            <legend className="text-xs text-gray-600">Cómo contesta las consultas informativas</legend>
            <div className="mt-1 flex flex-wrap gap-4">
              {TRY_MODES.map((m) => (
                <label key={m} className="flex items-center gap-1.5 text-sm text-gray-900">
                  <input type="radio" name="modo" value={m} checked={mode === m} onChange={() => setMode(m)} />{TRY_MODE_LABELS[m]}
                </label>
              ))}
            </div>
            <p className="mt-1 text-xs text-gray-500">
              Actual: las respuestas armadas de siempre. Redactado: el modelo redacta con los datos de la planilla y el código comprueba cada dato; si algo no coincide, pasa a una persona. Los dos: el mismo mensaje con cada modo, lado a lado; gasta lo de los dos.
            </p>
          </fieldset>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="text-xs text-gray-600">Cómo llega la conversación
              <select className={select} value={kind} onChange={(e) => { const next = e.target.value as TryKind; setKind(next); if (next === "envio") setBranchId(""); }}>
                {TRY_KINDS.map((k) => <option key={k} value={k}>{TRY_KIND_LABELS[k]}</option>)}
              </select>
            </label>
            {kind !== "envio" && (
              <label className="text-xs text-gray-600">{kind === "retiro" ? "Sucursal donde retira" : "Sucursal ya elegida en el menú (opcional)"}
                <select className={select} value={branchId} onChange={(e) => setBranchId(e.target.value)}>
                  <option value="">{kind === "retiro" ? "Elegí una sucursal" : "Ninguna"}</option>
                  {options.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </label>
            )}
            {kind !== "nueva" && (
              <label className="text-xs text-gray-600">Qué contestó sobre la cobertura
                <select className={select} value={coverage} onChange={(e) => setCoverage(e.target.value)}>
                  <option value="sin_contestar">El menú no se lo preguntó</option>
                  <option value="particular">Particular</option>
                  {options.insurers.map((i) => <option key={i.id} value={i.id}>Tiene {i.name}</option>)}
                </select>
              </label>
            )}
          </div>
          {kind !== "nueva" && (
            <label className="mt-3 block text-xs text-gray-600">Qué escribió como pedido en el menú
              <textarea className={`${select} h-20`} maxLength={MAX_MESSAGE_CHARS} value={order} onChange={(e) => setOrder(e.target.value)} placeholder="Por ejemplo: dos ibuprofeno 600 y una crema hidratante" />
            </label>
          )}
          {kind !== "nueva" && (
            <label className="mt-3 flex items-start gap-2 text-xs text-gray-700">
              <input type="checkbox" className="mt-0.5" checked={waiting} onChange={(e) => setWaiting(e.target.checked)} />
              <span><span className="font-medium">Esperando operador:</span> el menú cerró hace más de 15 minutos y nadie tomó el pedido.</span>
            </label>
          )}
          <label className="mt-3 block text-xs text-gray-600">Geolocalización
            <select className={select} value={geolocation} onChange={(e) => setGeolocation(GEO_PROVIDERS.find((p) => p === e.target.value) ?? "")}>
              <option value="">Apagada</option>
              {GEO_PROVIDERS.map((p) => <option key={p} value={p}>{GEO_PROVIDER_LABELS[p]}</option>)}
            </select>
          </label>
          {geolocation !== "" && (
            <p className="mt-1 text-xs text-gray-500">
              Ubica la dirección o el barrio que escriba el cliente. Al servicio va solo ese lugar, sin otros datos.{" "}
              {geolocation === "google" ? "Hace falta la clave cargada en el servidor; sin ella, no cambia nada." : "La distancia es en línea recta, y la de los envíos no se calcula."}
              {GEO_CREDITS[geolocation] && <> {GEO_CREDITS[geolocation]}</>}
            </p>
          )}
          {kind === "nueva" && <p className="mt-3 text-xs text-gray-500">Sin sucursal, el agente pregunta una vez de qué sucursal se trata cuando la consulta depende de eso (horarios, por ejemplo), igual que en una conversación real.</p>}
          {kind !== "nueva" && <p className="mt-3 text-xs text-gray-500">Se arma el recorrido del menú hasta su cierre, con las frases que el agente reconoce. Los textos del menú son aproximados.</p>}
          <button type="button" disabled={disabled || scenario === null || busy} onClick={start} className="mt-4 rounded-md bg-[#1E2D5A] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50">
            Empezar la prueba
          </button>
          <p role="status" className="mt-2 text-xs text-gray-500">{busy ? "El agente está decidiendo…" : ""}</p>
          {error && <p role="alert" className="mt-1 text-sm text-red-700">{error}</p>}
        </section>
      ) : (
        <section className="mt-4 rounded-lg border border-gray-200 bg-white p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-gray-800">{TRY_KIND_LABELS[session.scenario.kind]} · modo: {TRY_MODE_LABELS[session.mode].toLowerCase()}{session.scenario.geolocation ? " · con geolocalización" : ""}{session.scenario.waiting ? " · esperando operador" : ""}</h2>
            <button type="button" onClick={reset} disabled={busy} className="rounded-md border border-red-300 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50">
              Borrar la prueba
            </button>
          </div>
          <p className="mt-1 text-xs text-gray-500">
            Lo que escribís no se guarda en el servidor: vive en esta pestaña y se pierde al borrar la prueba, al recargar o al cerrar la página.
          </p>

          <div className={lanes.length > 1 ? "mt-4 grid gap-4 lg:grid-cols-2" : "mt-4"}>
          {lanes.map((lane) => (
          <div key={lane.style} className={lanes.length > 1 ? "min-w-0 rounded-md border border-gray-200 p-3" : ""}>
          {lanes.length > 1 && <h3 className="mb-2 text-xs font-semibold text-gray-700">Modo {TRY_MODE_LABELS[lane.style].toLowerCase()}</h3>}
          <ol className="space-y-2">
            {presetMessages(session.scenario, options).map((m, i) => (
              <li key={`p${i}`} className={`max-w-[85%] rounded-lg px-3 py-1.5 text-sm ${m.from === "cliente" ? "ml-auto bg-green-50 text-gray-900" : "bg-gray-100 text-gray-700"}`}>
                <span className="block text-[10px] uppercase tracking-wide text-gray-400">{m.from === "cliente" ? "Cliente, en el menú" : "Menú del bot"}</span>
                {m.text}
              </li>
            ))}
            {lane.entries.map((e, i) => e.type === "reloj" ? (
              <li key={i} className="text-center text-xs text-gray-500">Pasaron 15 minutos sin que nadie escriba (reloj adelantado: {e.minutes} min).</li>
            ) : e.type === "turno" ? (
              <li key={i}>
                {e.turn.reply === null && <p className="text-xs italic text-gray-500">El agente no le escribe al cliente.</p>}
                <Detail turn={e.turn} />
              </li>
            ) : (
              <li key={i} className={`max-w-[85%] rounded-lg px-3 py-1.5 text-sm ${e.type === "cliente" ? "ml-auto bg-green-100 text-gray-900" : "bg-blue-50 text-gray-900"}`}>
                <span className="block text-[10px] uppercase tracking-wide text-gray-400">{e.type === "cliente" ? "Cliente (vos)" : "Agente"}</span>
                {e.text && <span className="whitespace-pre-wrap">{e.text}</span>}
                {e.type === "cliente" && e.file && (
                  <span className="mt-1 block text-xs text-gray-600">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    {e.file.previewUrl && <img src={e.file.previewUrl} alt="" className="mb-1 max-h-32 rounded" />}
                    Adjunto ({e.file.kind === "image" ? "imagen" : "archivo"}): {e.file.name}. No salió de esta computadora.
                  </span>
                )}
              </li>
            ))}
          </ol>
          </div>
          ))}
          </div>

          <p role="status" className="mt-3 text-xs text-gray-500">{busy ? "El agente está decidiendo…" : ""}</p>
          {error && <p role="alert" className="mt-1 text-sm text-red-700">{error}</p>}

          {missing && (
            <p className="mt-2 flex flex-wrap items-center gap-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              El modo {TRY_MODE_LABELS[missing.style].toLowerCase()} no contestó este mensaje. El otro sí, y queda.
              <button type="button" disabled={busy || disabled} onClick={() => void send(session, lanes, missing.tick, missing.style)} className="rounded-md border border-amber-300 bg-white px-2.5 py-1 text-sm font-medium disabled:opacity-50">
                Reintentar ese modo
              </button>
            </p>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-3 rounded-md border border-gray-200 bg-gray-50 px-3 py-2">
            <button type="button" disabled={busy || disabled || missing !== null || !canAdvance} onClick={() => void advanceClock()} className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50">
              Adelantar el reloj 15 minutos
            </button>
            <span className="text-xs text-gray-600">
              Simula que el cliente espera sin que nadie escriba: el agente decide de nuevo con esa hora.{advanced > 0 ? ` Reloj adelantado: ${advanced / 60_000} min.` : ""}
            </span>
          </div>

          {chatCount >= MAX_CHAT_MESSAGES ? (
            <p className="mt-4 text-sm text-amber-800">Esta prueba llegó al máximo de mensajes. Borrala y empezá otra.</p>
          ) : (
            <div className="mt-4 border-t border-gray-100 pt-3">
              <textarea
                aria-label="Mensaje del cliente" className={`${select} h-20`} maxLength={MAX_MESSAGE_CHARS} value={draft} disabled={busy || disabled || missing !== null}
                onChange={(e) => setDraft(e.target.value)} placeholder="Escribí como si fueras el cliente. También podés pegar un link de receta."
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submit(); } }}
              />
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <button type="button" disabled={busy || disabled || missing !== null || (draft.trim() === "" && file === null)} onClick={() => void submit()} className="rounded-md bg-[#1E2D5A] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50">
                  Enviar
                </button>
                <input ref={fileInput} type="file" accept="image/*,application/pdf" className="hidden" onChange={(e) => pickFile(e.target.files)} />
                <button type="button" disabled={busy || disabled} onClick={() => fileInput.current?.click()} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50">
                  Adjuntar un archivo
                </button>
                <span className="text-xs font-medium text-amber-800">Usá recetas de ejemplo, no de clientes.</span>
              </div>
              {file && (
                <p className="mt-2 text-xs text-gray-600">
                  Va con el mensaje: {file.name} ({file.kind === "image" ? "imagen" : "archivo"}).{" "}
                  <button type="button" onClick={() => clearFile(true)} className="underline">Quitar</button>
                </p>
              )}
              <p className="mt-2 text-xs text-gray-500">
                El archivo no se sube ni se manda al modelo: el agente hoy solo sabe que llegó un adjunto y de qué tipo, y eso es lo que se prueba. Un link se reconoce como receta solo si es de una de las plataformas de receta electrónica configuradas. La lectura de recetas es una etapa posterior.
              </p>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
