"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

// Arma una corrida. La respuesta trae solo el identificador de la corrida y cuántas
// conversaciones entraron.
export default function StartRunButton({ blockedBy }: { blockedBy: string | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start() {
    setBusy(true); setError(null);
    try {
      const res = await fetch("/api/call-center/agent/leak-test/runs", { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as { data?: { runId?: string }; error?: string };
      if (res.status === 201 && body.data?.runId) { router.push(`/call-center/agente/prueba-de-fuga/${body.data.runId}`); return; }
      setError(body.error ?? "No se pudo armar la corrida.");
      router.refresh();
    } catch { setError("No se pudo conectar. Probá de nuevo."); }
    setBusy(false);
  }

  return (
    <div className="mt-3">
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
