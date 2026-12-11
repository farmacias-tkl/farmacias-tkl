/**
 * Prueba de fuga: cómo se reparte la muestra de conversaciones.
 *
 * La muestra no es toda al azar: se buscan a propósito las conversaciones donde es más
 * probable que haya un dato personal, y el resto se completa al azar.
 *
 *   menu         el menú o un operador pidió un dato o preguntó por la cobertura;
 *   obra_social  el cliente nombró una obra social o habló de afiliado, credencial o cobertura;
 *   receta       el cliente habló de una receta o mandó un link de receta electrónica;
 *   largo        el cliente escribió un mensaje largo;
 *   azar         cualquiera de las que quedan.
 *
 * La base marca a qué grupos entra cada conversación y le da un orden al azar (service.ts);
 * acá se eligen. Las marcas salen de una búsqueda gruesa en el texto: sirven para repartir la
 * muestra y nada más.
 *
 * PURO.
 */
import { DEFAULT_PRESCRIPTION_DOMAINS, prescriptionLinkRegex, prescriptionMentionRegex } from "../core/gate-patterns";
import { DEFAULT_COVERAGE_QUESTIONS, DEFAULT_IDENTITY_QUESTIONS } from "../core/pii-filter";

export const STRATA = ["menu", "obra_social", "receta", "largo", "azar"] as const;
export type Stratum = (typeof STRATA)[number];

export const STRATUM_LABELS: Readonly<Record<Stratum, string>> = {
  menu: "Pedido de datos", obra_social: "Obra social", receta: "Receta", largo: "Mensaje largo", azar: "Al azar",
};

export const SAMPLE_SIZE = 200;
export const SAMPLE_QUOTAS: Readonly<Record<Stratum, number>> = { menu: 50, obra_social: 40, receta: 40, largo: 20, azar: 50 };
/** De cuántos días para atrás se toma la muestra. */
export const SAMPLE_WINDOW_DAYS = 30;
/** Desde cuántos caracteres un mensaje del cliente cuenta como largo. */
export const LONG_MESSAGE_CHARS = 200;
/** Una conversación con más mensajes que esto no entra en la muestra. */
export const MAX_CONVERSATION_MESSAGES = 1000;

/**
 * Las búsquedas de cada grupo, en la notación de Postgres. La del menú es la lista de preguntas
 * del propio filtro: son los mensajes después de los cuales reemplaza la respuesta entera.
 */
export const SAMPLE_PATTERNS = {
  menu: [...DEFAULT_IDENTITY_QUESTIONS, ...DEFAULT_COVERAGE_QUESTIONS].map((p) => `(${p})`).join("|"),
  insurerWords: "\\m(obra social|prepaga|afiliad[oa]|credencial|carnet|cobertura)\\M",
  prescription: `\\mrecetas?\\M|${prescriptionLinkRegex(DEFAULT_PRESCRIPTION_DOMAINS)}|${prescriptionMentionRegex(DEFAULT_PRESCRIPTION_DOMAINS)}`,
} as const;

/** Una conversación que puede entrar en la muestra. Solo identificador y marcas: nada de texto. */
export interface Candidate {
  id: string;
  /** Orden al azar, igual para toda la corrida. */
  order: string;
  menu: boolean;
  insurer: boolean;
  prescription: boolean;
  long: boolean;
}

export interface Picked { id: string; stratum: Stratum }
type Flagged = Exclude<Stratum, "azar">;

const FLAG: Readonly<Record<Exclude<Stratum, "azar">, keyof Candidate>> = { menu: "menu", obra_social: "insurer", receta: "prescription", largo: "long" };

/**
 * Elige la muestra. Cada grupo toma su cupo de las que le corresponden y todavía no salieron;
 * el grupo al azar completa hasta el total con cualquiera de las que quedan, así que lo que le
 * falta a un grupo no achica la muestra. La lista final va en el orden al azar.
 *
 * Una conversación puede servir para varios grupos. Elige primero el grupo al que menos le
 * sobran (candidatas por cada lugar del cupo): si eligiera antes uno abundante, podría llevarse
 * las que el escaso necesita y dejarlo sin cupo habiendo para los dos.
 *
 * Si después de elegir a algún grupo le falta, se busca cómo cubrirlo moviendo conversaciones
 * que sirven para más de un grupo (fillDeficits). Así, si los cupos se pueden cubrir, se
 * cubren. Cuando no falta nada, esto no cambia la muestra.
 */
export function pickSample(candidates: readonly Candidate[], quotas: Readonly<Record<Stratum, number>> = SAMPLE_QUOTAS): Picked[] {
  const ordered = [...candidates].sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const total = STRATA.reduce((n, s) => n + quotas[s], 0);
  const slack = (stratum: Exclude<Stratum, "azar">) => ordered.filter((c) => c[FLAG[stratum]]).length / quotas[stratum];
  const flagged = STRATA
    .filter((s): s is Exclude<Stratum, "azar"> => s !== "azar" && quotas[s] > 0)
    .map((stratum, index) => ({ stratum, index, slack: slack(stratum) }))
    .sort((a, b) => a.slack - b.slack || a.index - b.index);
  const stratumOf = new Map<string, Stratum>();
  for (const { stratum } of flagged) {
    let left = quotas[stratum];
    for (const c of ordered) {
      if (left === 0) break;
      if (!c[FLAG[stratum]] || stratumOf.has(c.id)) continue;
      stratumOf.set(c.id, stratum);
      left--;
    }
  }
  fillDeficits(ordered, flagged.map((f) => f.stratum), quotas, stratumOf);
  for (const c of ordered) {
    if (stratumOf.size >= total) break;
    if (!stratumOf.has(c.id)) stratumOf.set(c.id, "azar");
  }
  return ordered.flatMap((c) => { const stratum = stratumOf.get(c.id); return stratum ? [{ id: c.id, stratum }] : []; });
}

/**
 * Cubre lo que le falta a cada grupo, si hay cómo. A un grupo le falta una: o hay una libre
 * que le sirve, o le sirve una que tiene otro grupo; entonces se la pasa, y al otro ahora le
 * falta una, y se sigue igual con ese. Cada vuelta suma una conversación a los grupos y no le
 * saca a ninguno, así que termina; y cuando no encuentra más, no hay forma de cubrir más.
 * Cambia `stratumOf`.
 */
function fillDeficits(
  ordered: readonly Candidate[], strata: readonly Flagged[], quotas: Readonly<Record<Stratum, number>>, stratumOf: Map<string, Stratum>,
): void {
  const taken = (stratum: Flagged) => { let n = 0; for (const s of stratumOf.values()) if (s === stratum) n++; return n; };
  const fillOne = (target: Flagged): boolean => {
    // De qué grupo, y con qué conversación, se llega a cada grupo al que le pasaría a faltar una.
    const cameFrom = new Map<Flagged, { stratum: Flagged; candidate: Candidate }>();
    const queue: Flagged[] = [target];
    for (let at = 0; at < queue.length; at++) {
      const needs = queue[at];
      const free = ordered.find((c) => c[FLAG[needs]] && !stratumOf.has(c.id));
      if (free) {
        stratumOf.set(free.id, needs);
        for (let stratum = needs; stratum !== target;) {
          const step = cameFrom.get(stratum)!;
          stratumOf.set(step.candidate.id, step.stratum);
          stratum = step.stratum;
        }
        return true;
      }
      for (const c of ordered) {
        const holder = stratumOf.get(c.id);
        if (!c[FLAG[needs]] || holder === undefined || holder === "azar" || holder === needs || holder === target || cameFrom.has(holder)) continue;
        cameFrom.set(holder, { stratum: needs, candidate: c });
        queue.push(holder);
      }
    }
    return false;
  };
  for (const stratum of strata) {
    while (taken(stratum) < quotas[stratum] && fillOne(stratum)) { /* una más para este grupo */ }
  }
}
