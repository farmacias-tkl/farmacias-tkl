"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

export interface PanelMessage {
  i: number;
  author: string;
  /** El texto partido en tramos; los que son una marca del filtro van resaltados. */
  parts: { text: string; mark: boolean }[];
  /** Qué le vio el control final. Vacío: no lo frena. */
  stopped: string[];
}

type Mode = "review" | "confirm" | "view";
/** Un tipo de dato de la lista cerrada, con su nombre. La lista la manda el servidor. */
export interface KindOption { value: string; label: string }

// El texto filtrado de una conversación y los controles de la revisión. No hay ningún campo de
// texto: una marca es un mensaje y un tipo de la lista. Quien confirma manda también las marcas
// que tiene en pantalla: si quien revisó las cambió mientras tanto, el servidor no confirma nada.
export default function ReviewPanel({ itemId, mode, messages, kinds, flags, confirmedFlags, canUndoReview, canUndoConfirm, waitingForOther, nextHref }: {
  itemId: string; mode: Mode; messages: PanelMessage[]; kinds: KindOption[]; flags: { i: number; kind: string }[]; confirmedFlags: number[];
  canUndoReview: boolean; canUndoConfirm: boolean; waitingForOther: boolean; nextHref: string;
}) {
  const router = useRouter();
  const [marked, setMarked] = useState<Record<number, string>>({});
  const [agreed, setAgreed] = useState<Record<number, boolean>>(() => Object.fromEntries(flags.map((f) => [f.i, true])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Si quien revisó cambia sus marcas mientras la segunda persona mira, el servidor rechaza el
  // pedido y la página se actualiza. Lo que se había tildado o destildado era sobre las marcas
  // de antes: no vale para las nuevas, así que se vuelve a empezar.
  const marks = flags.map((f) => `${f.i}:${f.kind}`).join(",");
  useEffect(() => {
    setAgreed(Object.fromEntries(marks === "" ? [] : marks.split(",").map((m) => [Number(m.split(":")[0]), true])));
  }, [marks]);
  const flagOf = new Map(flags.map((f) => [f.i, f.kind]));
  const markedCount = Object.keys(marked).length;
  const labelOf = (kind: string) => kinds.find((k) => k.value === kind)?.label ?? "dato";

  async function send(body: Record<string, unknown>, then: "next" | "stay") {
    setBusy(true); setError(null);
    try {
      const res = await fetch(`/api/call-center/agent/leak-test/items/${itemId}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      const answer = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.status === 200) {
        if (then === "next") router.push(nextHref);
        router.refresh();
        return;
      }
      setError(answer.error ?? "No se pudo guardar.");
      router.refresh();
    } catch { setError("No se pudo conectar. Probá de nuevo."); }
    setBusy(false);
  }

  const setKind = (i: number, value: string) => setMarked((current) => {
    const next = { ...current };
    if (kinds.some((k) => k.value === value)) next[i] = value; else delete next[i];
    return next;
  });

  const button = "rounded-md px-3 py-1.5 text-sm font-medium disabled:opacity-50";
  return (
    <>
      <ol className="mt-4 space-y-2">
        {messages.map((m) => {
          const flagged = flagOf.get(m.i);
          const wasConfirmed = confirmedFlags.includes(m.i);
          return (
            <li key={m.i} className={`rounded-lg border bg-white px-3 py-2 ${flagged || marked[m.i] ? "border-red-300" : "border-gray-200"}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-gray-500">{m.author}</span>
                {m.stopped.length > 0 && (
                  <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] text-amber-900">
                    El control lo frena ({m.stopped.join(", ")}): no llega al modelo
                  </span>
                )}
              </div>
              <p className="mt-1 whitespace-pre-wrap break-words text-sm text-gray-900">
                {m.parts.map((p, k) => (p.mark ? <mark key={k} className="rounded bg-blue-100 px-0.5 text-blue-900">{p.text}</mark> : <span key={k}>{p.text}</span>))}
              </p>
              {mode === "review" && (
                <label className="mt-2 flex items-center gap-2 text-xs text-gray-600">
                  Quedó un dato acá:
                  <select value={marked[m.i] ?? ""} disabled={busy} onChange={(e) => setKind(m.i, e.target.value)} className="rounded border border-gray-300 px-1.5 py-0.5 text-xs">
                    <option value="">No</option>
                    {kinds.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
                  </select>
                </label>
              )}
              {flagged && mode === "confirm" && (
                <label className="mt-2 flex items-center gap-2 text-xs text-red-800">
                  <input type="checkbox" checked={agreed[m.i] ?? false} disabled={busy} onChange={(e) => setAgreed((current) => ({ ...current, [m.i]: e.target.checked }))} />
                  Marcado: quedó un dato ({labelOf(flagged)}). Tildado si estás de acuerdo.
                </label>
              )}
              {flagged && mode === "view" && (
                <p className="mt-2 text-xs text-red-800">
                  Marcado: quedó un dato ({labelOf(flagged)}).{wasConfirmed && " Confirmado por la segunda persona."}
                </p>
              )}
            </li>
          );
        })}
      </ol>

      <section className="mt-5 rounded-lg border border-gray-200 bg-white p-4">
        {mode === "review" && (
          <>
            <div className="flex flex-wrap gap-3">
              <button type="button" disabled={busy || markedCount > 0} onClick={() => send({ action: "review", verdict: "CLEAN" }, "next")} className={`${button} bg-green-700 text-white`}>
                Limpia
              </button>
              <button
                type="button" disabled={busy || markedCount === 0}
                onClick={() => send({ action: "review", verdict: "LEAK", flags: Object.entries(marked).map(([i, kind]) => ({ i: Number(i), kind })) }, "next")}
                className={`${button} bg-red-700 text-white`}
              >
                Quedó un dato{markedCount > 0 && ` (${markedCount})`}
              </button>
            </div>
            <p className="mt-2 text-xs text-gray-500">
              Si quedó un dato, elegí el tipo en el mensaje donde está y después tocá &quot;Quedó un dato&quot;. No hay que escribir el dato en ningún lado.
            </p>
          </>
        )}
        {mode === "confirm" && (
          <>
            <button
              type="button" disabled={busy}
              onClick={() => send({ action: "confirm", seen: flags.map((f) => ({ i: f.i, kind: f.kind })), confirmed: flags.filter((f) => agreed[f.i]).map((f) => f.i) }, "next")}
              className={`${button} bg-[#1E2D5A] text-white`}
            >
              Guardar mi confirmación
            </button>
            <p className="mt-2 text-xs text-gray-500">
              Otra persona marcó que quedó un dato. Dejá tildadas las marcas con las que estás de acuerdo. Si no tildás ninguna, la conversación queda como que no tenía un dato.
            </p>
          </>
        )}
        {mode === "view" && (
          <div className="flex flex-wrap items-center gap-3">
            {canUndoReview && <button type="button" disabled={busy} onClick={() => send({ action: "undo" }, "stay")} className={`${button} border border-gray-300 text-gray-700`}>Deshacer mi revisión</button>}
            {canUndoConfirm && <button type="button" disabled={busy} onClick={() => send({ action: "undoConfirm" }, "stay")} className={`${button} border border-gray-300 text-gray-700`}>Deshacer mi confirmación</button>}
            <button type="button" onClick={() => router.push(nextHref)} className={`${button} border border-[#1E2D5A] text-[#1E2D5A]`}>Seguir</button>
          </div>
        )}
        {waitingForOther && <p className="mt-2 text-xs text-gray-500">Lo que marcaste lo tiene que confirmar otra persona.</p>}
        {error && <p className="mt-2 text-sm text-red-700">{error}</p>}
      </section>
    </>
  );
}
