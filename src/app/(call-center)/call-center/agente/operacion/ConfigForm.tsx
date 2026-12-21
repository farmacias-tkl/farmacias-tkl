"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { RuntimeConfig } from "@/lib/agent/runtime/config";

const MODES: Array<{ value: RuntimeConfig["mode"]; label: string; detail: string }> = [
  { value: "apagado", label: "Apagado", detail: "No decide nada ni llama al modelo. Frena también lo pendiente." },
  { value: "sombra", label: "Sombra", detail: "Decide y registra para evaluar. No le escribe al cliente ni deja nada en Emozion." },
  { value: "sugerencias", label: "Sugerencias internas", detail: "Todavía no disponible: se comporta como sombra." },
  { value: "respuestas", label: "Respuestas al cliente", detail: "Todavía no disponible: se comporta como sombra." },
];
const GEO_MODES = [["sombra", "Sombra"], ["sugerencias", "Sugerencias"], ["respuestas", "Respuestas"]] as const;
const GEO_USES = [["nearness", "Sucursales cercanas"], ["zone", "Zona de envío"], ["fare", "Costo del envío"]] as const;

// El formulario de la configuración. Solo lo recibe Dirección; el servidor vuelve a comprobarlo.
export default function ConfigForm({ initial, topics, account }: { initial: RuntimeConfig; topics: Array<{ key: string; label: string }>; account: string }) {
  const router = useRouter();
  const [config, setConfig] = useState<RuntimeConfig>(initial);
  const [capUsd, setCapUsd] = useState(String(initial.dailyCapMicroUsd / 1_000_000));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const scope = config.scopes[0] ?? { accountId: account, inboxId: "", channel: "whatsapp" as const };
  const set = (patch: Partial<RuntimeConfig>) => { setConfig((c) => ({ ...c, ...patch })); setMessage(null); };
  // La cuenta no se elige: es la única que recibe la plataforma.
  const setScope = (patch: Partial<typeof scope>) => {
    const next = { ...scope, ...patch, accountId: account };
    set({ scopes: next.inboxId === "" ? [] : [next] });
  };

  async function save() {
    const cap = Math.round(Number(capUsd.replace(",", ".")) * 1_000_000);
    if (!Number.isFinite(cap) || cap < 0) { setMessage({ ok: false, text: "El tope de gasto no es un número." }); return; }
    if (config.mode !== "apagado" && !window.confirm(`Vas a dejar el agente en modo «${MODES.find((m) => m.value === config.mode)?.label}». ¿Confirmás?`)) return;
    setBusy(true); setMessage(null);
    try {
      const res = await fetch("/api/call-center/agent/runtime-config", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...config, dailyCapMicroUsd: cap }) });
      const body = (await res.json().catch(() => ({}))) as { data?: { number?: number }; error?: string };
      if (res.status === 200 && body.data?.number) { setMessage({ ok: true, text: `Guardado como versión ${body.data.number}.` }); router.refresh(); }
      else setMessage({ ok: false, text: body.error ?? "No se pudo guardar." });
    } catch { setMessage({ ok: false, text: "No se pudo conectar. Probá de nuevo." }); }
    setBusy(false);
  }

  const input = "mt-1 w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm";
  return (
    <fieldset disabled={busy} className="mt-3 space-y-5 text-sm text-gray-800">
      <div>
        <p className="text-xs font-medium text-gray-500">Modo</p>
        <div className="mt-1 space-y-1.5">
          {MODES.map((m) => (
            <label key={m.value} className="flex items-start gap-2">
              <input type="radio" name="mode" className="mt-1" checked={config.mode === m.value} onChange={() => set({ mode: m.value })} />
              <span><span className="font-medium">{m.label}</span><span className="block text-xs text-gray-500">{m.detail}</span></span>
            </label>
          ))}
        </div>
      </div>

      <div>
        <p className="text-xs font-medium text-gray-500">Temas en los que puede contestar (en el resto, pasa a una persona)</p>
        <div className="mt-1 grid grid-cols-1 gap-1 sm:grid-cols-2">
          {topics.map((t) => (
            <label key={t.key} className="flex items-center gap-2">
              <input type="checkbox" checked={config.topics.includes(t.key)} onChange={(e) => set({ topics: e.target.checked ? [...config.topics, t.key] : config.topics.filter((k) => k !== t.key) })} />
              {t.label}
            </label>
          ))}
        </div>
      </div>

      <div>
        <p className="text-xs font-medium text-gray-500">Motor</p>
        <div className="mt-1 flex gap-4">
          <label className="flex items-center gap-2"><input type="radio" name="style" checked={config.replyStyle === "actual"} onChange={() => set({ replyStyle: "actual" })} />Actual</label>
          <label className="flex items-center gap-2"><input type="radio" name="style" checked={config.replyStyle === "redactado"} onChange={() => set({ replyStyle: "redactado" })} />Redactado</label>
        </div>
      </div>

      <div>
        <p className="text-xs font-medium text-gray-500">Geolocalización (Georef), por modo y por uso</p>
        <div className="mt-1 overflow-x-auto">
          <table className="text-left text-sm">
            <thead className="text-xs text-gray-500"><tr><th className="py-1 pr-4 font-medium">Modo</th>{GEO_USES.map(([k, l]) => <th key={k} className="py-1 pr-4 font-medium">{l}</th>)}</tr></thead>
            <tbody>
              {GEO_MODES.map(([mode, label]) => (
                <tr key={mode} className="border-t border-gray-100">
                  <td className="py-1.5 pr-4">{label}</td>
                  {GEO_USES.map(([use, useLabel]) => (
                    <td key={use} className="py-1.5 pr-4">
                      <input type="checkbox" aria-label={`${useLabel} en ${label}`} checked={config.geo[mode][use]}
                        onChange={(e) => set({ geo: { ...config.geo, [mode]: { ...config.geo[mode], [use]: e.target.checked } } })} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <label className="block">Tope de gasto por día (USD)<input className={input} inputMode="decimal" value={capUsd} onChange={(e) => { setCapUsd(e.target.value); setMessage(null); }} /></label>
        <label className="block">No decidir mensajes de más de (minutos)<input className={input} type="number" min={1} max={120} value={config.maxAgeMinutes} onChange={(e) => set({ maxAgeMinutes: Number(e.target.value) })} /></label>
        <label className="block">Guardar el texto de las decisiones (días)<input className={input} type="number" min={1} max={30} value={config.retentionDays} onChange={(e) => set({ retentionDays: Number(e.target.value) })} /></label>
      </div>

      <div>
        <p className="text-xs font-medium text-gray-500">Dónde actúa (Emozion)</p>
        <div className="mt-1 grid grid-cols-1 gap-3 sm:grid-cols-4">
          <label className="block">Cuenta<input className={input} value={account} readOnly disabled /></label>
          <label className="block">Inbox<input className={input} inputMode="numeric" value={scope.inboxId} onChange={(e) => setScope({ inboxId: e.target.value.trim() })} /></label>
          <label className="block">Canal
            <select className={input} value={scope.channel} onChange={(e) => setScope({ channel: e.target.value as typeof scope.channel })}>
              <option value="whatsapp">WhatsApp</option><option value="telegram">Telegram (pruebas)</option>
            </select>
          </label>
          <label className="block">Id del bot del agente<input className={input} inputMode="numeric" value={config.agentSenderId ?? ""} onChange={(e) => set({ agentSenderId: e.target.value.trim() === "" ? null : e.target.value.trim() })} /></label>
        </div>
      </div>

      <div className="flex items-center gap-3">
        <button type="button" onClick={save} className="rounded-md bg-[#1E2D5A] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50">{busy ? "Guardando…" : "Guardar como versión nueva"}</button>
        {message && <p className={`text-xs ${message.ok ? "text-emerald-700" : "text-red-700"}`} role="status">{message.text}</p>}
      </div>
    </fieldset>
  );
}
