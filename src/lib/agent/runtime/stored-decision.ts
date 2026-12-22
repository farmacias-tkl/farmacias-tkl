/**
 * La decisión como se guarda en el registro de producción (22/12): sin los textos que el modelo escribió
 * y no pasaron una regla. Esos son para Probar (`verification.rejections[].sentence`); acá queda solo la
 * regla. No modifica la decisión que recibe: Probar sigue viéndola entera.
 */
export function storedDecision(decision: unknown): unknown {
  if (decision === null || typeof decision !== "object") return decision;
  const verification = (decision as { verification?: unknown }).verification;
  if (verification === null || typeof verification !== "object" || !("rejections" in verification)) return decision;
  const rejections = (verification as { rejections?: unknown }).rejections;
  const rules = Array.isArray(rejections)
    ? rejections.map((r) => ({ rule: r !== null && typeof r === "object" && typeof (r as { rule?: unknown }).rule === "string" ? (r as { rule: string }).rule : null }))
    : null;
  return { ...decision, verification: { ...verification, rejections: rules } };
}
