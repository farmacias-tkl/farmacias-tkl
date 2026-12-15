"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

// Arma una corrida. La respuesta trae solo el identificador y cuántas conversaciones entraron.
export default function StartEvalButton({ blockedBy, options }: { blockedBy: string | null; options: Array<{ kind: string; label: string; detail: string }> }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState(options[0].kind);

  async function start() {
    setBusy(true); setError(null);
    try {
      const res = await fetch("/api/call-center/agent/eval/runs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind }) });
      const body = (await res.json().catch(() => ({}))) as { data?: { runId?: string }; error?: string };
      if (res.status === 201 && body.data?.runId) { router.push(`/call-center/agente/evaluacion/${body.data.runId}`); return; }
      setError(body.error ?? "No se pudo armar la corrida.");
      router.refresh();
    } catch { setError("No se pudo conectar. Probá de nuevo."); }
    setBusy(false);
  }

  return (
    <div className="mt-3">
      <fieldset disabled={busy || blockedBy !== null} className="mb-3 space-y-1.5 text-sm text-gray-800">
        <legend className="mb-1 text-xs font-medium text-gray-500">Tipo de corrida</legend>
        {options.map((o) => (
          <label key={o.kind} className="flex items-start gap-2">
            <input type="radio" name="kind" className="mt-1" checked={kind === o.kind} onChange={() => setKind(o.kind)} />
            <span><span className="font-medium">{o.label}</span><span className="block text-xs text-gray-500">{o.detail}</span></span>
          </label>
        ))}
      </fieldset>
      <button type="button" disabled={busy || blockedBy !== null} onClick={start} className="rounded-md bg-[#1E2D5A] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50">
        {busy ? "Armando la corrida…" : "Armar una corrida nueva"}
      </button>
      {busy && <p className="mt-2 text-xs text-gray-500">Puede tardar hasta un minuto. No cierres la página.</p>}
      {blockedBy && <p className="mt-2 text-xs text-amber-700">{blockedBy}</p>}
      {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}
    </div>
  );
}
