"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

// Cerrar la revisión o descartar la corrida. Descartar pide confirmación en la misma pantalla.
// Una corrida que venció abierta (su texto ya no está) se puede cerrar como inconclusa.
export default function RunActions({ runId, readyToClose, canDiscard, canWrite, expired, nextHref, nextLabel }: {
  runId: string; readyToClose: boolean; canDiscard: boolean; canWrite: boolean; expired: boolean; nextHref: string | null; nextLabel: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(action: "close" | "discard" | "inconclusive") {
    setBusy(true); setError(null);
    try {
      const res = await fetch(`/api/call-center/agent/leak-test/runs/${runId}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.status !== 200) setError(body.error ?? "No se pudo hacer.");
      setAsking(false);
      router.refresh();
    } catch { setError("No se pudo conectar. Probá de nuevo."); }
    setBusy(false);
  }

  const button = "rounded-md px-3 py-1.5 text-sm font-medium disabled:opacity-50";
  return (
    <section className="mt-6 rounded-lg border border-gray-200 bg-white p-4">
      <div className="flex flex-wrap items-center gap-3">
        {nextHref && <Link href={nextHref} className={`${button} bg-[#1E2D5A] text-white`}>{nextLabel}</Link>}
        <button type="button" disabled={busy || !canWrite || !readyToClose} onClick={() => send("close")} className={`${button} border border-[#1E2D5A] text-[#1E2D5A]`}>
          Cerrar la revisión
        </button>
        {!asking && (
          <button type="button" disabled={busy || !canWrite || !canDiscard} onClick={() => setAsking(true)} className={`${button} border border-red-300 text-red-700`}>
            Descartar la corrida
          </button>
        )}
      </div>
      {expired && !readyToClose && (
        <div className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2">
          <p className="text-sm text-amber-900">Esta corrida venció sin terminar la revisión: pasaron 30 días desde que se armó y su texto ya no se puede leer. Se puede cerrar como inconclusa. No vale como prueba, y si quedó algo marcado sin confirmar hace falta una corrida nueva.</p>
          <button type="button" disabled={busy || !canWrite} onClick={() => send("inconclusive")} className={`${button} mt-2 border border-amber-400 text-amber-900`}>Cerrar como inconclusa</button>
        </div>
      )}
      {!readyToClose && <p className="mt-2 text-xs text-gray-500">Para cerrar tienen que estar todas revisadas y todo lo marcado confirmado por otra persona.</p>}
      {readyToClose && <p className="mt-2 text-xs text-gray-500">Al cerrar ya no se puede cambiar ninguna revisión. El texto filtrado se borra a los 30 días.</p>}
      {!canDiscard && <p className="mt-2 text-xs text-gray-500">Para descartar no puede quedar nada marcado sin confirmar: lo confirma la segunda persona, o quien lo marcó deshace su revisión.</p>}
      {asking && (
        <div className="mt-3 rounded-md border border-red-200 bg-red-50 px-3 py-2">
          <p className="text-sm text-red-900">Si la descartás, su texto filtrado se borra ahora y sus conversaciones no vuelven a entrar en otra corrida. Un dato ya confirmado sigue contando en contra mientras el filtro sea el mismo. No se puede deshacer.</p>
          <div className="mt-2 flex gap-2">
            <button type="button" disabled={busy} onClick={() => send("discard")} className={`${button} bg-red-700 text-white`}>Sí, descartar</button>
            <button type="button" disabled={busy} onClick={() => setAsking(false)} className={`${button} border border-gray-300 text-gray-700`}>No</button>
          </div>
        </div>
      )}
      {!canWrite && <p className="mt-2 text-xs text-amber-700">Desde este entorno no se puede revisar, cerrar ni descartar.</p>}
      {error && <p className="mt-2 text-sm text-red-700">{error}</p>}
    </section>
  );
}
