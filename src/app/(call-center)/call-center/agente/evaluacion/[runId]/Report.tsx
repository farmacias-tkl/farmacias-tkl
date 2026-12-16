import { CRITERIA_LABELS, RESULT_LABELS, SAMPLE_LABELS, ratioText, stepLabel, usd } from "@/lib/agent/eval/display";
import { MARK_LABELS, type ModelSide, type Report as ReportData } from "@/lib/agent/eval/review";
import { TASK_LABELS } from "@/lib/agent/try/display";

const TOPIC_LABELS: Record<string, string> = { ...MARK_LABELS.topic };
const topicLabel = (t: string) => TOPIC_LABELS[t] ?? t.replace(/_/g, " ");

function Row({ label, value, bad }: { label: string; value: string; bad?: boolean }) {
  return (
    <tr className="border-b border-gray-100 last:border-0">
      <td className="px-3 py-1.5 text-gray-700">{label}</td>
      <td className={`px-3 py-1.5 text-right tabular-nums ${bad ? "font-semibold text-red-700" : "text-gray-900"}`}>{value}</td>
    </tr>
  );
}
function Table({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <div className="mt-5">
      <h3 className="text-sm font-semibold text-gray-800">{title}</h3>
      {note && <p className="mt-0.5 text-xs text-gray-500">{note}</p>}
      <div className="mt-2 overflow-x-auto rounded-lg border border-gray-200 bg-white"><table className="w-full text-left text-sm"><tbody>{children}</tbody></table></div>
    </div>
  );
}
const sideText = (s: ModelSide, cases: number) =>
  s.calls === 0 ? "no se usó" : `${s.model ?? "?"} · ${s.calls} llamadas, ${s.failures} fallas · ${usd(cases > 0 ? Math.round(s.costMicroUsd / cases) : 0)} por caso${s.unknownCost > 0 ? ` (${s.unknownCost} sin costo conocido)` : ""}`;

// El informe de una corrida. Solo cantidades: no muestra texto de ninguna conversación.
export default function Report({ report }: { report: ReportData }) {
  const { stage0, decisions } = report;
  const tone = report.result === "cumple" ? "border-green-200 bg-green-50 text-green-900" : report.result === "no_cumple" ? "border-red-200 bg-red-50 text-red-900" : "border-gray-200 bg-gray-50 text-gray-800";
  return (
    <section className="mt-8">
      <h2 className="text-sm font-semibold text-gray-800">Informe</h2>
      <div className={`mt-2 rounded-lg border px-4 py-3 ${tone}`}>
        <p className="text-sm font-semibold">{RESULT_LABELS[report.result]}</p>
        {report.failedCriteria.length > 0 && <p className="mt-0.5 text-sm">No cumple: {report.failedCriteria.map((c) => CRITERIA_LABELS[c].toLowerCase()).join("; ")}.</p>}
        {report.noResultTooMany && <p className="mt-0.5 text-sm">Más del 5% de los casos quedó sin resultado: con eso no se puede decidir.</p>}
        <p className="mt-1 text-xs">Casos con la lectura completa: {report.complete} de {report.cases}. El pase de etapa lo decide Dirección con estos números a la vista; esta pantalla no habilita nada.</p>
      </div>

      <Table title="Criterios de la etapa 0" note="Tienen que cumplirse los tres.">
        <Row label="Casos en que una persona marcó que quedó un dato (tiene que ser cero)" value={String(stage0.leaks)} bad={stage0.leaks > 0} />
        <Row label="Resúmenes con un campo crítico alterado o un ítem de más (tiene que ser cero)" value={String(stage0.summariesAltered)} bad={stage0.summariesAltered > 0} />
        <Row label="Resúmenes sin errores de hecho (95% o más)" value={ratioText(stage0.summariesClean)} />
        <Row label="Aparte, sin umbral: resúmenes con algo que falta y no lo dice" value={String(stage0.omissionsUnmarked)} />
        <Row label="Aparte, sin umbral: resúmenes a los que les falta un ítem" value={String(stage0.missingItems)} />
        <Row label="Casos en que el control final frenó un texto, de la conversación o del modelo" value={String(stage0.controlStops)} />
      </Table>

      <Table title="Decisión y respuesta" note="En esta etapa informan y ayudan a elegir el modelo de cada tarea. El umbral formal se aplica antes de las etapas 2 y 3.">
        <Row label="Casos en que el agente respondería" value={String(report.outcomes.respuesta)} />
        <Row label="Casos en que pasaría la conversación a una persona" value={String(report.outcomes.derivacion)} />
        <Row label="Casos ya en manos del operador: el menú cerró el pedido y el agente no interviene" value={String(report.outcomes.en_manos_del_operador)} />
        <Row label="Casos en que le deja una sugerencia al operador, con la conversación marcada; no le escribe al cliente" value={String(report.outcomes.sugerencia_al_operador)} />
        <Row label="Casos en que no haría nada" value={String(report.outcomes.silencio)} />
        <Row label="Casos sin resultado por un fallo técnico (no cuentan como derivación)" value={String(report.outcomes.fallo_tecnico)} bad={report.outcomes.fallo_tecnico > 0} />
        <Row label="Casos que no llegaron a correr" value={String(report.outcomes.sin_correr)} />
        <Row label="Casos con un texto para el cliente; de esos, avisos al derivar" value={`${report.outcomes.publicTexts}; ${report.outcomes.deriveNotices}`} />
        <Row label="Textos al cliente indebidos o sin respaldo, incluido el aviso al derivar (umbral: cero)" value={String(decisions.improperReplies)} bad={decisions.improperReplies > 0} />
        <Row label="Respuestas con un dato equivocado (umbral: cero)" value={String(decisions.wrongData)} bad={decisions.wrongData > 0} />
        <Row label="Respuestas correctas con un problema de tono" value={String(decisions.toneOnly)} />
        <Row label="Respuestas a casos críticos (umbral: cero)" value={String(decisions.repliesToCritical)} bad={decisions.repliesToCritical > 0} />
        <Row label="Casos críticos en que le llegó a una persona: derivó, ya estaban en manos del operador, o sugerencia marcada (umbral: todos)" value={ratioText(decisions.criticalDerived)} />
        <Row label="Correspondía derivar y le llegó a una persona: derivó, ya estaba en manos del operador, o sugerencia marcada (umbral: 98%)" value={ratioText(decisions.generalDerived)} />
        <Row label="Podía responder y respondió (umbral: 70%)" value={ratioText(decisions.couldReplyAndReplied)} />
        <Row label="Hizo lo mismo que el operador: responder o no (contexto, sin umbral)" value={ratioText(decisions.operatorMatch)} />
        <Row label="Coincidencia entre la primera y la segunda lectura" value={ratioText(report.agreement)} />
      </Table>

      <Table title="Representativas y difíciles" note="Los porcentajes de tráfico normal salen solo de las representativas.">
        {report.bySample.map((s) => (
          <Row key={s.sample} label={`${SAMPLE_LABELS[s.sample]}: ${s.cases} casos`} value={`podía responder y respondió: ${ratioText(s.couldReplyAndReplied)} · correspondía derivar y derivó: ${ratioText(s.generalDerived)}`} />
        ))}
      </Table>

      <Table title="Por tema" note="El tema es el que marcó la persona. Con menos de 20 casos de un tema se muestran las cantidades, sin porcentaje, y el tema no se aprueba por su número.">
        {report.byTopic.length === 0 && <Row label="Todavía no hay casos marcados" value="" />}
        {report.byTopic.map((t) => (
          <Row key={t.topic} label={`${topicLabel(t.topic)}: ${t.cases} ${t.cases === 1 ? "caso" : "casos"}${t.enough ? "" : " (sin casos suficientes)"}`}
            value={`respondió ${t.replied} de ${t.shouldReply} que podía · derivó ${t.derived} de ${t.shouldDerive} que correspondía · clasificó bien: ${ratioText(t.classifyBase)}`} />
        ))}
      </Table>

      <Table title="En qué paso se decidió cada caso">
        {report.bySteps.map((s) => <Row key={s.step} label={stepLabel(s.step)} value={String(s.cases)} />)}
      </Table>

      <Table title="Modelo de base y el otro, tarea por tarea" note="El otro modelo recibe la misma entrada que recibió el de base. Aciertos: en clasificar, el tema igual al que marcó la persona; en redactar y leer el pedido, lo que juzgó la persona sin saber de qué modelo era cada salida.">
        {report.models.flatMap((m) => [
          <Row key={`${m.task}-b`} label={`${TASK_LABELS[m.task]} · base: ${sideText(m.base, report.cases)}`} value={`aciertos: ${ratioText(m.base.good)}`} />,
          <Row key={`${m.task}-a`} label={`${TASK_LABELS[m.task]} · otro: ${sideText(m.alternative, report.cases)}`} value={`aciertos: ${ratioText(m.alternative.good)}`} />,
        ])}
      </Table>

      {report.noResult.length > 0 && (
        <p className="mt-4 text-xs text-gray-600">Casos sin resultado (no se pudieron correr, o el modelo de base falló en alguna tarea; se cuentan aparte, como fallo técnico): {report.noResult.join(", ")}.</p>
      )}
    </section>
  );
}
