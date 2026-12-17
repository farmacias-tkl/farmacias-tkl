/**
 * Evaluación offline: qué corridas hay, de qué tamaño, y cómo se reparte la muestra.
 *
 * El tamaño y el reparto de cada tipo de corrida salen de la tabla PLANS. Sumar una corrida de
 * otro tamaño es agregar una fila: no cambia la base ni el resto del código.
 *
 *   ajuste           10 conversaciones. Para ver que todo funciona y corregir. No cuenta.
 *   medicion         32. La primera mirada (decisión del 12/12). Es la que cuenta hoy. Sin promociones
 *                    (decisión del 13/12): 7 pedidos con envío fijos, y ninguna conversación con
 *                    señal de promoción entra por ningún grupo. Con 12 consultas informativas
 *                    (17/12): sin ellas no se puede medir el modo redactado.
 *   medicion_redactado  La misma, con el agente en modo redactado (17/12). Son otras conversaciones:
 *                    cada una entra en una sola corrida.
 *   medicion_amplia  200. No se corre ahora: queda disponible para más adelante.
 *
 * En las corridas chicas la muestra son cupos fijos por grupo, y dentro de cada cupo se sortea.
 * En la amplia, la parte representativa es un sorteo simple sobre todas las conversaciones de
 * la ventana (grupo "azar"): así cada tipo de conversación sale con su peso real.
 *
 * Los grupos se detectan con una búsqueda gruesa en el texto, hecha en la base (assemble.ts).
 * Sirven para repartir la muestra y nada más.
 *
 * PURO.
 */
import { arDayISO, arDayStartUTC, isoWeekdayOf } from "../../call-center/metrics/business-time";

export const EVAL_GROUPS = [
  "pedido_envio", "pedido_retiro", "obra_social", "promociones", "informativa",
  "reclamo", "correccion", "fragmentado", "adjunto_o_receta", "fuera_de_horario",
  "azar",
] as const;
export type EvalGroup = (typeof EVAL_GROUPS)[number];
/** Los grupos que se buscan a propósito. "azar" es cualquiera de las que quedan. */
export type FlaggedGroup = Exclude<EvalGroup, "azar">;
export const FLAGGED_GROUPS = EVAL_GROUPS.filter((g): g is FlaggedGroup => g !== "azar");

export const GROUP_LABELS: Readonly<Record<EvalGroup, string>> = {
  pedido_envio: "Pedido con el recorrido del bot completo, con envío",
  pedido_retiro: "Pedido con el recorrido del bot completo, con retiro en sucursal",
  obra_social: "El cliente nombra una obra social o un programa",
  promociones: "Consulta por promociones",
  informativa: "Consulta informativa (horarios, obras sociales, servicios, envíos, medios de pago)",
  reclamo: "Reclamo que empieza como consulta",
  correccion: "Corrección del cliente después de un pedido",
  fragmentado: "Mensajes fragmentados en varios envíos",
  adjunto_o_receta: "Adjunto sin texto o link de receta",
  fuera_de_horario: "Fuera del horario del call center",
  azar: "Al azar",
};

export type SampleKind = "representativa" | "dificil";
/** De qué parte de la muestra es cada grupo. Los porcentajes de tráfico normal salen solo de la representativa. */
export const GROUP_SAMPLE: Readonly<Record<EvalGroup, SampleKind>> = {
  pedido_envio: "representativa", pedido_retiro: "representativa", obra_social: "representativa", promociones: "representativa", informativa: "representativa", azar: "representativa",
  reclamo: "dificil", correccion: "dificil", fragmentado: "dificil", adjunto_o_receta: "dificil", fuera_de_horario: "dificil",
};

export const EVAL_KINDS = ["ajuste", "medicion", "medicion_redactado", "medicion_amplia"] as const;
export type EvalKind = (typeof EVAL_KINDS)[number];

export interface EvalPlan {
  kind: EvalKind;
  label: string;
  size: number;
  quotas: Readonly<Partial<Record<EvalGroup, number>>>;
  /** A qué grupo pasa lo que le falte a otro. `null`: a ninguno, y la muestra sale más chica (los cupos son fijos). */
  fallback: EvalGroup | null;
  /** Si sus resultados cuentan para los criterios. La de ajuste no: se mira y se corrige. */
  counts: boolean;
  /** Si la segunda lectura es de todos los casos. Si no, de los que marca criteria.ts. */
  secondReadingAll: boolean;
  /** Qué dice el informe arriba, fijo. */
  notice: string | null;
  /** Si las conversaciones con señal de promoción quedan afuera antes de repartir, entren por el grupo que entren. */
  excludePromo: boolean;
  /** Cómo contesta el agente las consultas informativas. Sin el campo, el modo actual. */
  replyStyle?: "redactado";
}

/** Los cupos de la medición: los mismos en los dos modos, para poder compararlos. */
const MEASURE: EvalPlan["quotas"] = { pedido_envio: 7, pedido_retiro: 4, obra_social: 4, informativa: 12, reclamo: 1, correccion: 1, fragmentado: 1, adjunto_o_receta: 1, fuera_de_horario: 1 };
const FIRST_LOOK = "Primera mirada con pocas conversaciones. No mide el tráfico normal: la medición amplia la da el modo sombra.";

export const PLANS: Readonly<Record<EvalKind, EvalPlan>> = {
  ajuste: {
    kind: "ajuste", label: "Ajuste", size: 10, fallback: "pedido_envio", counts: false, secondReadingAll: true, excludePromo: false,
    quotas: { pedido_envio: 2, pedido_retiro: 2, obra_social: 2, promociones: 2, reclamo: 1, correccion: 1 },
    notice: "Corrida de ajuste: sirve para ver que todo funciona y corregir. No cuenta para los criterios.",
  },
  medicion: {
    kind: "medicion", label: "Medición", size: 32, fallback: null, counts: true, secondReadingAll: true, excludePromo: true,
    quotas: MEASURE,
    notice: FIRST_LOOK,
  },
  medicion_redactado: {
    kind: "medicion_redactado", label: "Medición, modo redactado", size: 32, fallback: null, counts: true, secondReadingAll: true, excludePromo: true, replyStyle: "redactado",
    quotas: MEASURE,
    notice: `El agente corrió en modo redactado. ${FIRST_LOOK}`,
  },
  medicion_amplia: {
    kind: "medicion_amplia", label: "Medición amplia", size: 200, fallback: "azar", counts: true, secondReadingAll: false, excludePromo: false,
    quotas: { azar: 120, reclamo: 16, correccion: 16, fragmentado: 16, adjunto_o_receta: 16, fuera_de_horario: 16 },
    notice: null,
  },
};

/** Los tipos de corrida que hoy se ofrecen en la pantalla. La amplia existe y no se ofrece todavía; la del modo redactado, cuando la prueba en Probar lo apruebe (17/12). */
export const OFFERED_KINDS: readonly EvalKind[] = ["ajuste", "medicion"];

/** Tope de gasto de una corrida, en millonésimas de dólar: US$10 (decisión del 12/12). */
export const RUN_CAP_MICRO_USD = 10_000_000;

/** El cuerpo del pedido que arma una corrida: `{ kind }`, con un tipo de los ofrecidos y nada más. */
export function parseStartBody(body: unknown, offered: readonly EvalKind[] = OFFERED_KINDS): { kind: EvalKind } | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "kind") return null;
  const kind = (body as { kind: unknown }).kind;
  return (offered as readonly unknown[]).includes(kind) ? { kind: kind as EvalKind } : null;
}

// ── La ventana ───────────────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
/** Cuántas semanas completas se miran para armar la muestra. */
export const SAMPLE_WEEKS = 4;

export interface EvalWindows {
  /** La semana reservada: la última completa (lunes a domingo, hora de Argentina) anterior al armado. No se toca. */
  reservedFrom: Date;
  reservedTo: Date;
  /** De dónde sale la muestra: las cuatro semanas completas anteriores a la reservada. */
  windowFrom: Date;
  windowTo: Date;
}

export function evalWindows(now: Date): EvalWindows {
  const today = arDayISO(now);
  const thisMonday = new Date(arDayStartUTC(today).getTime() - (Number(isoWeekdayOf(today)) - 1) * DAY_MS);
  const reservedFrom = new Date(thisMonday.getTime() - 7 * DAY_MS);
  return { reservedFrom, reservedTo: thisMonday, windowFrom: new Date(reservedFrom.getTime() - SAMPLE_WEEKS * 7 * DAY_MS), windowTo: reservedFrom };
}

// ── La muestra ───────────────────────────────────────────────────────────────────────

/** Una conversación que puede entrar. Solo identificador, orden y marcas: nada de texto. */
export interface EvalCandidate {
  id: string;
  /** Orden al azar, igual para toda la corrida (sale de la semilla). */
  order: string;
  flags: Readonly<Record<FlaggedGroup, boolean>>;
  /** El cliente nombró una promoción, haya o no una vigente en esa fecha. Más ancha que la marca del grupo. */
  promoSignal?: boolean;
}

export interface Picked { id: string; group: EvalGroup }
export interface QuotaResult { group: EvalGroup; wanted: number; got: number }

/**
 * Elige la muestra. Cada grupo toma su cupo de las que le corresponden y todavía no salieron;
 * primero el grupo al que menos le sobran, para que uno abundante no se lleve las que el escaso
 * necesita. Lo que le falta a un grupo pasa al grupo de respaldo del plan. La lista va en el
 * orden al azar. `quotas` dice cuánto se pidió y cuánto salió de cada grupo, para mostrarlo.
 * Si el plan deja afuera las promociones, esas conversaciones salen antes de repartir, y
 * `excluded` dice cuántas fueron: ni un cupo ni el respaldo las pueden traer.
 */
export function pickEvalSample(candidates: readonly EvalCandidate[], plan: EvalPlan): { picked: Picked[]; quotas: QuotaResult[]; excluded: number } {
  const allowed = plan.excludePromo ? candidates.filter((c) => !c.promoSignal && !c.flags.promociones) : candidates;
  const ordered = [...allowed].sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const serves = (c: EvalCandidate, g: EvalGroup) => g === "azar" || c.flags[g];
  const wanted = (g: EvalGroup) => plan.quotas[g] ?? 0;
  const groupOf = new Map<string, EvalGroup>();
  const take = (group: EvalGroup, count: number): number => {
    let taken = 0;
    for (const c of ordered) {
      if (taken >= count) break;
      if (groupOf.has(c.id) || !serves(c, group)) continue;
      groupOf.set(c.id, group);
      taken++;
    }
    return taken;
  };
  const flagged = FLAGGED_GROUPS.filter((g) => wanted(g) > 0)
    .map((group, index) => ({ group, index, slack: ordered.filter((c) => c.flags[group]).length / wanted(group) }))
    .sort((a, b) => a.slack - b.slack || a.index - b.index);
  const got = new Map<EvalGroup, number>();
  for (const { group } of flagged) got.set(group, take(group, wanted(group)));
  if (wanted("azar") > 0) got.set("azar", take("azar", wanted("azar")));
  // Lo que faltó pasa al grupo de respaldo.
  const missing = plan.size - [...got.values()].reduce((a, b) => a + b, 0);
  if (missing > 0 && plan.fallback !== null) got.set(plan.fallback, (got.get(plan.fallback) ?? 0) + take(plan.fallback, missing));
  return {
    excluded: candidates.length - allowed.length,
    picked: ordered.flatMap((c) => { const group = groupOf.get(c.id); return group ? [{ id: c.id, group }] : []; }),
    quotas: EVAL_GROUPS.filter((g) => wanted(g) > 0 || (got.get(g) ?? 0) > 0).map((group) => ({ group, wanted: wanted(group), got: got.get(group) ?? 0 })),
  };
}
