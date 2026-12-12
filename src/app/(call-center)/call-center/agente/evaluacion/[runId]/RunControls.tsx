"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";

interface Progress { pending: number; done: number; failed: number; spentMicroUsd: number; capMicroUsd: number }
const usd = (microUsd: number) => `US$${(microUsd / 1_000_000).toFixed(2)}`;

// Correr la corrida por tandas, cerrarla o descartarla. Cada pedido de "Correr" hace una tanda
// y devuelve cuánto falta; la pantalla pide la siguiente hasta terminar o hasta que se la frene.
export default function RunControls({ runId, status, canWrite, readyToClose, initial }: {
  runId: string; status: string; canWrite: boolean; readyToClose: boolean; initial: Progress;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<null | "batch" | "close" | "discard">(null);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState(initial);
  const stop = useRef(false);

  async function post(action: "batch" | "close" | "discard") {
    const res = await fetch(`/api/call-center/agent/eval/runs/${runId}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) });
    const body = (await res.json().catch(() => ({}))) as { data?: { status?: string; progress?: Progress }; error?: string };
    return { status: res.status, body };
  }

  async function run() {
    setBusy("batch"); setError(null); stop.current = false;
    try {
      // Como mucho 60 tandas seguidas: si algo no avanza, la pantalla no queda pidiendo para siempre.
      for (let i = 0; i < 60 && !stop.current; i++) {
        const { status: code, body } = await post("batch");
        if (code !== 200 || !body.data?.progress) { setError(body.error ?? "No se pudo correr la tanda."); break; }
        setProgress(body.data.progress);
        if (body.data.status !== "READY") break;
      }
    } catch { setError("Se cortó la conexión. Lo que ya corrió quedó guardado: apretá Correr para seguir."); }
    setBusy(null);
    router.refresh();
  }

  async function send(action: "close" | "discard") {
    setBusy(action); setError(null);
    try {
      const { status: code, body } = await post(action);
      if (code !== 200) setError(body.error ?? "No se pudo hacer.");
      setAsking(false);
      router.refresh();
    } catch { setError("No se pudo conectar. Probá de nuevo."); }
    setBusy(null);
  }

  const open = status === "READY" || status === "REVIEW";
  const total = progress.pending + progress.done + progress.failed;
  const button = "rounded-md px-3 py-1.5 text-sm font-medium disabled:opacity-50";
  return (
    <section className="mt-6 rounded-lg border border-gray-200 bg-white p-4">
      <p className="text-sm text-gray-800" aria-live="polite">
        Corrieron {progress.done + progress.failed} de {total} casos{progress.failed > 0 ? ` (${progress.failed} sin resultado)` : ""}. Gasto estimado: {usd(progress.spentMicroUsd)} de {usd(progress.capMicroUsd)}.
      </p>
      {open && (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          {status === "READY" && busy !== "batch" && (
            <button type="button" disabled={busy !== null || !canWrite} onClick={run} className={`${button} bg-[#1E2D5A] text-white`}>
              {progress.done + progress.failed > 0 ? "Seguir corriendo" : "Correr"}
            </button>
          )}
          {busy === "batch" && (
            <button type="button" onClick={() => { stop.current = true; }} className={`${button} border border-gray-300 text-gray-700`}>Frenar después de esta tanda</button>
          )}
          {status === "REVIEW" && (
            <button type="button" disabled={busy !== null || !canWrite || !readyToClose} onClick={() => send("close")} className={`${button} border border-[#1E2D5A] text-[#1E2D5A]`}>Cerrar la corrida</button>
          )}
          {!asking && busy !== "batch" && (
            <button type="button" disabled={busy !== null || !canWrite} onClick={() => setAsking(true)} className={`${button} border border-red-300 text-red-700`}>Descartar la corrida</button>
          )}
        </div>
      )}
      {busy === "batch" && <p className="mt-2 text-xs text-gray-500">Corriendo. Cada tanda puede tardar unos minutos. Si cerrás la página, lo que ya corrió queda guardado.</p>}
      {status === "REVIEW" && !readyToClose && <p className="mt-2 text-xs text-gray-500">Para cerrar, cada caso tiene que estar leído por dos personas distintas y no puede quedar ninguno para resolver.</p>}
      {status === "REVIEW" && readyToClose && <p className="mt-2 text-xs text-gray-500">Al cerrar ya no se puede cambiar ninguna marca. El texto se borra a los 30 días.</p>}
      {asking && (
        <div className="mt-3 rounded-md border border-red-200 bg-red-50 px-3 py-2">
          <p className="text-sm text-red-900">Si la descartás, su texto se borra ahora y sus conversaciones no vuelven a entrar en otra corrida. Lo gastado no se recupera.</p>
          <div className="mt-2 flex gap-2">
            <button type="button" disabled={busy !== null} onClick={() => send("discard")} className={`${button} bg-red-700 text-white`}>Sí, descartar</button>
            <button type="button" disabled={busy !== null} onClick={() => setAsking(false)} className={`${button} border border-gray-300 text-gray-700`}>No</button>
          </div>
        </div>
      )}
      {!canWrite && <p className="mt-2 text-xs text-amber-700">Desde este entorno no se puede correr, revisar, cerrar ni descartar.</p>}
      {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}
    </section>
  );
}
