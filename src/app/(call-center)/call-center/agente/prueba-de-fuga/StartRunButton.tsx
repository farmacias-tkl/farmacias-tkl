"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

// Arma una corrida. La respuesta trae solo el identificador de la corrida y cuántas
// conversaciones entraron.
export default function StartRunButton({ blockedBy }: { blockedBy: string | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sampleSize, setSampleSize] = useState<20 | 200>(200);

  async function start() {
    setBusy(true); setError(null);
    try {
      const res = await fetch("/api/call-center/agent/leak-test/runs", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sampleSize }),
      });
      const body = (await res.json().catch(() => ({}))) as { data?: { runId?: string }; error?: string };
      if (res.status === 201 && body.data?.runId) { router.push(`/call-center/agente/prueba-de-fuga/${body.data.runId}`); return; }
      setError(body.error ?? "No se pudo armar la corrida.");
      router.refresh();
    } catch { setError("No se pudo conectar. Probá de nuevo."); }
    setBusy(false);
  }

  return (
    <div className="mt-3">
      <fieldset disabled={busy || blockedBy !== null} className="mb-3 space-y-1.5 text-sm text-gray-800">
        <legend className="mb-1 text-xs font-medium text-gray-500">Tamaño de la corrida</legend>
        <label className="flex items-start gap-2">
          <input type="radio" name="sampleSize" className="mt-1" checked={sampleSize === 200} onChange={() => setSampleSize(200)} />
          <span>200 conversaciones, muestra general: se buscan cinco grupos (pedido de datos, obra social, receta, mensaje largo y al azar).</span>
        </label>
        <label className="flex items-start gap-2">
          <input type="radio" name="sampleSize" className="mt-1" checked={sampleSize === 20} onChange={() => setSampleSize(20)} />
          <span>Hasta 20 conversaciones, todas del grupo «Pedido de datos». Si hay menos de 20, toma las que haya; para la regla de paso hacen falta las 20.</span>
        </label>
      </fieldset>
      <button
        type="button" disabled={busy || blockedBy !== null} onClick={start}
        className="rounded-md bg-[#1E2D5A] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
      >
        {busy ? "Armando la corrida…" : "Armar una corrida nueva"}
      </button>
      {busy && <p className="mt-2 text-xs text-gray-500">Puede tardar hasta un minuto. No cierres la página.</p>}
      {blockedBy && <p className="mt-2 text-xs text-amber-700">{blockedBy}</p>}
      {error && <p className="mt-2 text-sm text-red-700">{error}</p>}
    </div>
  );
}
