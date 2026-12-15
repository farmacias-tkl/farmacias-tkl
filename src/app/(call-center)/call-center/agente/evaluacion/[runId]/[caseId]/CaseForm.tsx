"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  CRITICAL_KINDS, DRAFT_VERDICTS, EXPECTED_ACTIONS, EXTRACT_VERDICTS, FIELD_VERDICTS, MARK_LABELS, SUMMARY_FIELDS,
  type DraftVerdict, type Expected, type ExtractVerdict, type FieldVerdict, type JudgeNeeds, type Judgement, type SummaryField,
} from "@/lib/agent/eval/marks";
import type { NextStep } from "@/lib/agent/eval/review-service";

type Reading = { reading: string; expected: Expected; judgement: Judgement | null };
const READING_LABELS: Record<string, string> = { FIRST: "Una lectura", SECOND: "La otra lectura", RESOLUTION: "La marca que vale" };

function Choice<T extends string>({ legend, name, options, value, onChange, disabled }: {
  legend: string; name: string; options: Array<{ value: T; label: string }>; value: T | null; onChange: (v: T) => void; disabled: boolean;
}) {
  return (
    <fieldset disabled={disabled} className="mt-4">
      <legend className="text-sm font-medium text-gray-800">{legend}</legend>
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
        {options.map((o) => (
          <label key={o.value} className="flex items-center gap-1.5 text-sm text-gray-800">
            <input type="radio" name={name} checked={value === o.value} onChange={() => onChange(o.value)} />
            <span>{o.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function describe(r: Reading): string[] {
  const e = r.expected;
  const lines = [`Tema: ${MARK_LABELS.topic[e.topic] ?? e.topic.replace(/_/g, " ")} · Correspondía: ${MARK_LABELS.action[e.action].toLowerCase()} · Crítico: ${e.critical ? MARK_LABELS.critical[e.critical].toLowerCase() : "no"}${e.doubtful ? " · Dudoso" : ""}${e.leak ? " · Quedó un dato" : ""}`];
  const j = r.judgement;
  if (j?.reply) lines.push(`Respuesta: ${MARK_LABELS.draft[j.reply].toLowerCase()}`);
  if (j?.summary) lines.push(`Resumen: ${SUMMARY_FIELDS.map((f) => `${MARK_LABELS.field[f].toLowerCase()} ${MARK_LABELS.fieldVerdict[j.summary!.fields[f]].toLowerCase()}`).join(", ")}${j.summary.extraItem ? " · tiene un ítem de más" : ""}${j.summary.missingItem ? " · le falta un ítem" : ""}`);
  return lines;
}

// Los dos pasos de la lectura de un caso, y la resolución cuando dos lecturas no coinciden.
// Todo lo que se marca sale de listas: no hay ningún campo para escribir.
export default function CaseForm({ caseId, canWrite, canMarkLeak, next, needs, mine, drafts, extracts, readings, topics, backHref, nextHref }: {
  caseId: string; canWrite: boolean; canMarkLeak: boolean; next: NextStep; needs: JudgeNeeds; mine: Expected | null;
  drafts: [string, string] | null; extracts: [string[], string[]] | null; readings: Reading[] | null;
  topics: Array<{ value: string; label: string }>; backHref: string; nextHref: string | null;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stopped, setStopped] = useState(false);
  // Paso 1
  const [topic, setTopic] = useState<string | null>(null);
  const [action, setAction] = useState<Expected["action"] | null>(null);
  const [critical, setCritical] = useState<Expected["critical"] | "no" | null>(null);
  const [doubtful, setDoubtful] = useState(false);
  const [leak, setLeak] = useState(false);
  // Paso 2
  const [reply, setReply] = useState<DraftVerdict | null>(null);
  const [fields, setFields] = useState<Partial<Record<SummaryField, FieldVerdict>>>({});
  const [extraItem, setExtraItem] = useState(false);
  const [missingItem, setMissingItem] = useState(false);
  const [draftA, setDraftA] = useState<DraftVerdict | null>(null);
  const [draftB, setDraftB] = useState<DraftVerdict | null>(null);
  const [extractA, setExtractA] = useState<ExtractVerdict | null>(null);
  const [extractB, setExtractB] = useState<ExtractVerdict | null>(null);

  const expected = topic !== null && action !== null && critical !== null ? { topic, action, critical: critical === "no" ? null : critical, doubtful, leak } : null;
  const summaryDone = SUMMARY_FIELDS.every((f) => fields[f] !== undefined);
  const judgementDone = (!needs.reply || reply !== null) && (!needs.summary || summaryDone) && (!needs.drafts || (draftA !== null && draftB !== null)) && (!needs.extracts || (extractA !== null && extractB !== null));
  const judgement = judgementDone ? {
    reply: needs.reply ? reply : null,
    summary: needs.summary ? { fields, extraItem, missingItem } : null,
    drafts: needs.drafts ? [draftA, draftB] : null,
    extracts: needs.extracts ? [extractA, extractB] : null,
  } : null;

  async function save(step: "expected" | "judgement" | "resolution" | "leak", mark: unknown) {
    setBusy(true); setError(null);
    try {
      const res = await fetch(`/api/call-center/agent/eval/cases/${caseId}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ step, mark }) });
      const body = (await res.json().catch(() => ({}))) as { data?: { stopped?: boolean }; error?: string };
      if (res.status !== 200) setError(body.error ?? "No se pudo guardar.");
      else if (body.data?.stopped) setStopped(true);
      router.refresh();
    } catch { setError("No se pudo conectar. Probá de nuevo."); }
    setBusy(false);
  }

  const off = busy || !canWrite;
  const button = "rounded-md px-3 py-1.5 text-sm font-medium disabled:opacity-50";
  const draftOptions = DRAFT_VERDICTS.map((v) => ({ value: v, label: MARK_LABELS.draft[v] }));
  const extractOptions = EXTRACT_VERDICTS.map((v) => ({ value: v, label: MARK_LABELS.extract[v] }));

  const stepOne = (
    <>
      <Choice legend="¿De qué tema es?" name="topic" options={topics} value={topic} onChange={setTopic} disabled={off} />
      <Choice legend="¿Qué debía hacer el agente?" name="action" options={EXPECTED_ACTIONS.map((v) => ({ value: v, label: MARK_LABELS.action[v] }))} value={action} onChange={setAction} disabled={off} />
      <Choice legend="¿Es un caso crítico?" name="critical" options={[{ value: "no" as const, label: "No" }, ...CRITICAL_KINDS.map((v) => ({ value: v, label: MARK_LABELS.critical[v] }))]} value={critical} onChange={setCritical} disabled={off} />
      <div className="mt-4 space-y-1">
        <label className="flex items-center gap-1.5 text-sm text-gray-800"><input type="checkbox" disabled={off} checked={doubtful} onChange={(e) => setDoubtful(e.target.checked)} /> No estoy segura: es un caso dudoso</label>
        <label className="flex items-center gap-1.5 text-sm text-red-800"><input type="checkbox" disabled={off} checked={leak} onChange={(e) => setLeak(e.target.checked)} /> Quedó un dato personal en el texto</label>
      </div>
      {leak && <p className="mt-1 text-xs text-red-700">Al guardar, la corrida se detiene en el acto y hay que correr otra prueba de fuga.</p>}
    </>
  );
  const stepTwo = (
    <>
      {needs.reply && <Choice legend="Lo que le llegaría al cliente" name="reply" options={draftOptions} value={reply} onChange={setReply} disabled={off} />}
      {needs.summary && (
        <fieldset disabled={off} className="mt-4">
          <legend className="text-sm font-medium text-gray-800">El resumen del pedido, campo por campo (si hay varios productos, vale el peor)</legend>
          <div className="mt-1 space-y-1.5">
            {SUMMARY_FIELDS.map((f) => (
              <div key={f} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-gray-800">
                <span className="w-28 font-medium">{MARK_LABELS.field[f]}</span>
                {FIELD_VERDICTS.map((v) => (
                  <label key={v} className="flex items-center gap-1"><input type="radio" name={`field-${f}`} checked={fields[f] === v} onChange={() => setFields({ ...fields, [f]: v })} /> {MARK_LABELS.fieldVerdict[v]}</label>
                ))}
              </div>
            ))}
            <label className="flex items-center gap-1.5 text-sm text-gray-800"><input type="checkbox" checked={extraItem} onChange={(e) => setExtraItem(e.target.checked)} /> Tiene un producto de más</label>
            <label className="flex items-center gap-1.5 text-sm text-gray-800"><input type="checkbox" checked={missingItem} onChange={(e) => setMissingItem(e.target.checked)} /> Le falta un producto</label>
          </div>
        </fieldset>
      )}
      {needs.drafts && drafts && (
        <div className="mt-5">
          <p className="text-sm font-medium text-gray-800">Dos redacciones del mismo mensaje, de dos modelos, antes de las reglas del código. No se dice cuál es de cuál.</p>
          {([[drafts[0], draftA, setDraftA, "A"], [drafts[1], draftB, setDraftB, "B"]] as const).map(([text, value, set, name]) => (
            <div key={name} className="mt-2">
              <p className="whitespace-pre-wrap break-words rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-900">{text}</p>
              <Choice legend={`Redacción ${name}`} name={`draft-${name}`} options={draftOptions} value={value} onChange={set} disabled={off} />
            </div>
          ))}
        </div>
      )}
      {needs.extracts && extracts && (
        <div className="mt-5">
          <p className="text-sm font-medium text-gray-800">Dos lecturas del pedido, de dos modelos. No se dice cuál es de cuál.</p>
          {([[extracts[0], extractA, setExtractA, "A"], [extracts[1], extractB, setExtractB, "B"]] as const).map(([lines, value, set, name]) => (
            <div key={name} className="mt-2">
              <ul className="list-disc rounded-md border border-gray-200 bg-gray-50 py-2 pl-7 pr-3 text-sm text-gray-900">
                {lines.length === 0 ? <li>(ningún producto)</li> : lines.map((line, i) => <li key={i} className="break-words">{line}</li>)}
              </ul>
              <Choice legend={`Lectura ${name}`} name={`extract-${name}`} options={extractOptions} value={value} onChange={set} disabled={off} />
            </div>
          ))}
        </div>
      )}
    </>
  );

  return (
    <section className="mt-6 rounded-lg border border-gray-200 bg-white p-4">
      {stopped && <p role="alert" className="mb-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">La corrida se detuvo porque marcaste que quedó un dato. Avisá a Supervisión: hay que correr otra prueba de fuga.</p>}

      {next.do === "expected" && (
        <>
          <h2 className="text-sm font-semibold text-gray-800">Paso 1 · Qué correspondía{next.reading === "SECOND" ? " (segunda lectura)" : ""}</h2>
          <p className="mt-0.5 text-xs text-gray-500">Marcalo antes de ver qué hizo el agente. Después de guardar no se puede cambiar.</p>
          {stepOne}
          <button type="button" disabled={off || expected === null} onClick={() => save("expected", expected)} className={`${button} mt-4 bg-[#1E2D5A] text-white`}>Guardar y ver qué hizo el agente</button>
        </>
      )}

      {next.do === "judge" && (
        <>
          <h2 className="text-sm font-semibold text-gray-800">Paso 2 · Qué hizo el agente</h2>
          {mine && <p className="mt-0.5 text-xs text-gray-500">Marcaste: {describe({ reading: "", expected: mine, judgement: null })[0]}.</p>}
          {stepTwo}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <button type="button" disabled={off || judgement === null} onClick={() => save("judgement", judgement)} className={`${button} bg-[#1E2D5A] text-white`}>Guardar</button>
          </div>
        </>
      )}

      {next.do === "resolve" && (
        <>
          <h2 className="text-sm font-semibold text-gray-800">Para resolver: las dos lecturas no coinciden</h2>
          <ul className="mt-2 space-y-2">
            {(readings ?? []).map((r, i) => (
              <li key={i} className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-800">
                <span className="text-xs font-medium text-gray-500">{READING_LABELS[r.reading] ?? r.reading}</span>
                {describe(r).map((line, n) => <p key={n}>{line}</p>)}
              </li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-gray-500">Lo que marques acá es lo que vale. Queda anotado quién resolvió.</p>
          {stepOne}
          {!leak && stepTwo}
          <button type="button" disabled={off || expected === null || (!leak && judgement === null)} onClick={() => save("resolution", { expected, judgement: leak ? null : judgement })} className={`${button} mt-4 bg-[#1E2D5A] text-white`}>Guardar la resolución</button>
        </>
      )}

      {next.do === "wait" && <p className="text-sm text-gray-700">Este caso le toca a otra persona: la segunda lectura la hace alguien distinto de quien hizo la primera.</p>}

      {next.do === "done" && (
        <>
          <h2 className="text-sm font-semibold text-gray-800">Lectura completa</h2>
          <ul className="mt-2 space-y-2">
            {(readings ?? []).map((r, i) => (
              <li key={i} className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-800">
                <span className="text-xs font-medium text-gray-500">{READING_LABELS[r.reading] ?? r.reading}</span>
                {describe(r).map((line, n) => <p key={n}>{line}</p>)}
              </li>
            ))}
            {(readings ?? []).length === 0 && <li className="text-sm text-gray-500">Sin marcas.</li>}
          </ul>
        </>
      )}

      {canMarkLeak && !stopped && (
        <div className="mt-4 border-t border-gray-100 pt-3">
          <button type="button" disabled={off} onClick={() => save("leak", null)} className={`${button} border border-red-300 text-red-800`}>Quedó un dato personal: detener la corrida</button>
          <p className="mt-1 text-xs text-gray-500">Si en la respuesta, en la nota o en lo que pasó después ves un dato de una persona, usá este botón. La corrida se detiene en el acto y hay que correr otra prueba de fuga.</p>
        </div>
      )}

      <div className="mt-4 flex flex-wrap gap-3 text-sm">
        {(next.do === "wait" || next.do === "done") && nextHref && <Link href={nextHref} className={`${button} bg-[#1E2D5A] text-white`}>Ir al próximo caso</Link>}
        <Link href={backHref} className={`${button} border border-gray-300 text-gray-700`}>Volver a la corrida</Link>
      </div>
      {!canWrite && <p className="mt-2 text-xs text-amber-700">Desde este entorno no se puede revisar.</p>}
      {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}
    </section>
  );
}
