"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { KnowledgePreview } from "@/lib/agent/knowledge/import-service";

interface VersionRow { number: number; contentHash: string; createdAt: string; createdBy: string; restoredFromNumber: number | null }
type OkPreview = Extract<KnowledgePreview, { ok: true }>;

const BASE = "/api/call-center/agent/knowledge";
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

// Carga del conocimiento en dos pasos: vista previa (no guarda nada) y confirmación (manda el
// mismo archivo otra vez, con la huella que devolvió la vista previa).
export default function KnowledgeImporter({ currentNumber, canWrite, versions }: { currentNumber: number | null; canWrite: boolean; versions: VersionRow[] }) {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<KnowledgePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [restoring, setRestoring] = useState<number | null>(null);

  async function call(path: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${BASE}${path}`, init);
    return { status: res.status, body: await res.json().catch(() => ({})) };
  }

  async function runPreview() {
    if (!file) return;
    setBusy(true); setMessage(null); setPreview(null);
    try {
      const r = await call("/preview", { method: "POST", headers: { "Content-Type": XLSX_TYPE }, body: file });
      if (r.status === 200) setPreview(r.body.data as KnowledgePreview);
      else setMessage({ kind: "error", text: String(r.body.error ?? "No se pudo leer la planilla.") });
    } catch { setMessage({ kind: "error", text: "No se pudo conectar. Probá de nuevo." }); }
    setBusy(false);
  }

  async function runConfirm(p: OkPreview) {
    if (!file) return;
    setBusy(true); setMessage(null);
    try {
      const r = await call(`/confirm?hash=${p.hash}&base=${p.baseNumber ?? ""}&day=${p.day}`, { method: "POST", headers: { "Content-Type": XLSX_TYPE }, body: file });
      if (r.status === 200 || r.status === 201) {
        setMessage({ kind: "ok", text: `Quedó guardada la versión ${(r.body.data as { number: number }).number}.` });
        setPreview(null); setFile(null);
        router.refresh();
      } else setMessage({ kind: "error", text: String(r.body.error ?? "No se pudo guardar.") });
    } catch { setMessage({ kind: "error", text: "No se pudo conectar. Probá de nuevo." }); }
    setBusy(false);
  }

  async function runRestore(v: VersionRow) {
    if (currentNumber === null) return;
    setBusy(true); setMessage(null);
    try {
      const r = await call("/restore", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fromNumber: v.number, baseNumber: currentNumber, expectedHash: v.contentHash }),
      });
      if (r.status === 200 || r.status === 201) {
        setMessage({ kind: "ok", text: `Se volvió a la versión ${v.number}. Quedó guardada como versión ${(r.body.data as { number: number }).number}.` });
        router.refresh();
      } else setMessage({ kind: "error", text: String(r.body.error ?? "No se pudo volver a esa versión.") });
    } catch { setMessage({ kind: "error", text: "No se pudo conectar. Probá de nuevo." }); }
    setRestoring(null); setBusy(false);
  }

  const button = "rounded-md px-3 py-1.5 text-sm font-medium disabled:opacity-50";
  return (
    <>
      <section className="mt-6 rounded-lg border border-gray-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-gray-800">Cargar una planilla</h2>
        <p className="mt-1 text-xs text-gray-500">
          <a href={`${BASE}/template`} className="font-medium text-[#1E2D5A] hover:underline">Bajar la planilla modelo</a>
          {" "}· La vista previa no guarda nada. Nada se usa hasta que confirmes.
        </p>
        <p className="mt-1 text-xs text-gray-500">
          La planilla modelo trae la propuesta de obras sociales por sucursal, armada con las ventas de los últimos 90 días.
          Si ya tenés una planilla en uso, agregale las filas nuevas de la modelo sin borrar las obras sociales que ya escribiste: una fila que deja de estar se da de baja.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <input
            type="file" accept=".xlsx" className="text-sm"
            onChange={(e) => { setFile(e.target.files?.[0] ?? null); setPreview(null); setMessage(null); }}
          />
          <button type="button" disabled={!file || busy} onClick={runPreview} className={`${button} bg-[#1E2D5A] text-white`}>
            {busy && !preview ? "Leyendo…" : "Ver vista previa"}
          </button>
        </div>
        {!canWrite && <p className="mt-3 text-xs text-amber-700">Desde este entorno se puede ver la vista previa, pero no guardar.</p>}
        {message && (
          <p className={`mt-3 rounded-md border px-3 py-2 text-sm ${message.kind === "ok" ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-red-200 bg-red-50 text-red-800"}`}>{message.text}</p>
        )}

        {preview && !preview.ok && (
          <div className="mt-4">
            <p className="text-sm font-medium text-red-800">
              La planilla tiene {preview.totalErrors} {preview.totalErrors === 1 ? "error" : "errores"}. No se puede confirmar.
              {preview.totalErrors > preview.errors.length ? ` Se muestran los primeros ${preview.errors.length}.` : ""}
            </p>
            <ul className="mt-2 list-disc space-y-0.5 pl-5 text-sm text-red-800">{preview.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
          </div>
        )}

        {preview && preview.ok && (
          <div className="mt-4 space-y-4">
            {preview.warnings.length > 0 && (
              <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2">
                <p className="text-xs font-semibold text-amber-900">Avisos</p>
                <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm text-amber-900">{preview.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
              </div>
            )}
            <div>
              <p className="text-xs font-semibold text-gray-700">
                Cambios respecto de {preview.baseNumber === null ? "nada (es la primera versión)" : `la versión ${preview.baseNumber}`}
              </p>
              <div className="mt-1 overflow-x-auto rounded-lg border border-gray-200">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-gray-200 text-xs text-gray-500">
                    <tr>{["Hoja", "Entradas", "Nuevas", "Cambian", "Se quitan"].map((h) => <th key={h} className="px-3 py-2 font-medium">{h}</th>)}</tr>
                  </thead>
                  <tbody>
                    {preview.changes.map((c) => (
                      <tr key={c.section} className="border-b border-gray-100 last:border-0 tabular-nums">
                        <td className="px-3 py-1.5">{c.sheet}</td><td className="px-3 py-1.5">{c.total}</td>
                        <td className="px-3 py-1.5">{c.added}</td><td className="px-3 py-1.5">{c.changed}</td><td className="px-3 py-1.5">{c.removed}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {preview.changes.filter((c) => c.detail.length > 0).map((c) => (
                <details key={c.section} className="mt-2 rounded-md border border-gray-200 px-3 py-2">
                  <summary className="cursor-pointer text-sm text-gray-700">
                    {c.sheet}: ver el antes y el después ({c.detail.length})
                  </summary>
                  <ul className="mt-2 space-y-2 text-xs">
                    {c.detail.map((d) => (
                      <li key={d.key} className="rounded border border-gray-100 p-2">
                        <span className="font-medium text-gray-600">{d.before === null ? "Nueva" : d.after === null ? "Se quita" : "Cambia"}</span>
                        {d.before !== null && <p className="mt-1 text-gray-500">Antes: {describe(d.before)}</p>}
                        {d.after !== null && <p className="mt-1 text-gray-800">Después: {describe(d.after)}</p>}
                      </li>
                    ))}
                  </ul>
                </details>
              ))}
            </div>
            <div>
              <p className="text-xs font-semibold text-gray-700">Cobertura por sucursal</p>
              <ul className="mt-1 space-y-0.5 text-sm text-gray-700">
                {preview.coverage.map((c) => (
                  <li key={c.branchId}>
                    {c.name}: dirección {c.direccion ? "sí" : "falta"} · horarios {c.horarios === "completo" ? "sí" : c.horarios === "incompleto" ? "faltan días" : "faltan"} ·
                    {" "}obras sociales {c.obrasSociales ? "sí" : "faltan"} · promociones {c.promociones === "si" ? "tiene" : c.promociones === "no" ? "no tiene" : "sin definir"} · servicios {c.servicios ? "sí" : "ninguno"}
                  </li>
                ))}
              </ul>
            </div>
            <div>
              <p className="text-xs font-semibold text-gray-700">Promociones vigentes hoy, como las diría el agente</p>
              {preview.promotions.length === 0 ? <p className="mt-1 text-sm text-gray-500">Ninguna.</p> : (
                <ul className="mt-1 space-y-1 text-sm text-gray-700">{preview.promotions.map((p) => <li key={p.id}><span className="text-xs text-gray-400">{p.id}</span> {p.text}</li>)}</ul>
              )}
            </div>
            {preview.noChanges ? (
              <p className="text-sm text-gray-600">La planilla es igual a la versión vigente. No hay nada para confirmar.</p>
            ) : (
              <button type="button" disabled={busy || !canWrite} onClick={() => runConfirm(preview)} className={`${button} bg-emerald-700 text-white`}>
                {busy ? "Guardando…" : `Confirmar y guardar la versión ${(preview.baseNumber ?? 0) + 1}`}
              </button>
            )}
          </div>
        )}
      </section>

      <section className="mt-10">
        <h2 className="text-sm font-semibold text-gray-800">Versiones guardadas</h2>
        {versions.length === 0 ? <p className="mt-2 text-sm text-gray-500">Todavía no hay ninguna.</p> : (
          <div className="mt-2 overflow-x-auto rounded-lg border border-gray-200 bg-white">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-gray-200 text-xs text-gray-500">
                <tr>{["Versión", "Guardada", "Por", "Origen", ""].map((h, i) => <th key={i} className="px-3 py-2 font-medium">{h}</th>)}</tr>
              </thead>
              <tbody>
                {versions.map((v) => (
                  <tr key={v.number} className="border-b border-gray-100 last:border-0">
                    <td className="px-3 py-2 tabular-nums">{v.number}{v.number === currentNumber ? " · vigente" : ""}</td>
                    <td className="px-3 py-2 tabular-nums text-gray-500">{v.createdAt}</td>
                    <td className="px-3 py-2">{v.createdBy}</td>
                    <td className="px-3 py-2 text-gray-600">{v.restoredFromNumber === null ? "Planilla" : `Vuelta a la versión ${v.restoredFromNumber}`}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-xs">
                      {v.number !== currentNumber && canWrite && (restoring === v.number ? (
                        <>
                          <button type="button" disabled={busy} onClick={() => runRestore(v)} className="font-medium text-red-700 hover:underline">Sí, volver a esta</button>
                          {" · "}<button type="button" onClick={() => setRestoring(null)} className="text-gray-500 hover:underline">Cancelar</button>
                        </>
                      ) : (
                        <button type="button" disabled={busy} onClick={() => setRestoring(v.number)} className="font-medium text-[#1E2D5A] hover:underline">Volver a esta versión</button>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

/** Una entrada como texto corto: "campo: valor · campo: valor". */
function describe(value: unknown): string {
  if (value === null || typeof value !== "object") return String(value);
  return Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== null && !(Array.isArray(v) && v.length === 0))
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.map((x) => (typeof x === "object" && x !== null ? Object.values(x).join("–") : String(x))).join(", ")
      : typeof v === "boolean" ? (v ? "sí" : "no")
      // Un dato con partes (el horario de atención de un contacto): cada parte con su nombre.
      : typeof v === "object" ? Object.entries(v as Record<string, unknown>).map(([part, x]) => `${part} ${String(x)}`).join(", ")
      : String(v)}`)
    .join(" · ");
}
