/**
 * Cómo termina una respuesta del modo redactado cuando algo queda para una persona (Dirección, 17/12).
 * Lo escribe siempre el código. Una sola vez dice cuándo: en horario, "en breve"; fuera de horario,
 * cuándo se retoma. Nunca las dos cosas juntas. Si no se sabe si el chat atiende, no se dice cuándo. PURO.
 */
import { isOpenAt, resumesText } from "./call-center-hours";
import type { KnowledgeSource, QueryKind } from "./model";
import { planAddressText, planStreetText, SHIPPING_ASK_ADDRESS_START } from "./shipping";
import { SHIPPING_ASK_STREET } from "./shipping-fare";

export type AnswerWhen = { kind: "open" } | { kind: "closed"; resumes: string } | { kind: "unknown" };

/** Cuándo contesta una persona, mirado desde ese momento. */
export function answerWhen(knowledge: KnowledgeSource, now: Date): AnswerWhen {
  const callCenter = knowledge.callCenter?.(now) ?? null;
  const today = callCenter?.days.find((day) => day.offset === 0) ?? null;
  if (callCenter === null || today === null || today.ranges === null) return { kind: "unknown" };
  if (isOpenAt(today.ranges, callCenter.time)) return { kind: "open" };
  const resumes = resumesText(callCenter.days, callCenter.time);
  return resumes === null ? { kind: "unknown" } : { kind: "closed", resumes };
}

const LABELS: Readonly<Record<Exclude<QueryKind, "costo_envio">, string>> = {
  horarios: "el horario", sucursales: "lo de las sucursales", obras_sociales: "lo de la obra social", envios: "lo del envío", retiro: "lo del retiro", servicios: "lo del servicio",
  tienda_online: "lo de la tienda online", medios_de_pago: "lo de los medios de pago", promociones: "lo de las promociones", atencion_por_chat: "el horario del chat",
  precio: "el precio", stock: "la disponibilidad", condicion_venta: "si hace falta receta", plazo_envio: "cuándo puede llegar el envío", otra: "lo demás",
};

/** `plan`: el plan anticonceptivos con que consulta, si es ese: dentro de CABA el envío es sin cargo (17/12). */
/** `byCode`: el costo del envío lo calcula el código (19/12): se le pide la calle y la altura, y no se promete a nadie por el costo. */
export function closingText(pending: readonly QueryKind[], when: AnswerWhen, plan: string | null = null, byCode = false): string {
  const end = when.kind === "open" ? " en breve." : when.kind === "closed" ? ` apenas retomemos, ${when.resumes}.` : ".";
  const labels = [...new Set(pending.flatMap((kind) => (kind === "costo_envio" ? [] : [LABELS[kind]])))];
  const cost = pending.includes("costo_envio");
  const list = labels.length <= 1 ? labels.join("") : `${labels.slice(0, -1).join(", ")} y ${labels[labels.length - 1]}`;
  const others = labels.length === 0 ? "" : `${list.charAt(0).toUpperCase()}${list.slice(1)} ${labels.length > 1 ? "te los" : labels[0] === LABELS.stock ? "te la" : "te lo"} confirma un compañero`;
  if (!cost) return others === "" ? "" : `${others}${end}`;
  // Con el plan (revisión de Codex) se conserva el beneficio en CABA, y para afuera se pide lo mismo: el costo lo dice el agente.
  if (byCode) { const ask = plan === null ? SHIPPING_ASK_STREET : planStreetText(plan); return others === "" ? ask : `${others}${end} ${ask}`; }
  const ask = plan === null ? SHIPPING_ASK_ADDRESS_START : planAddressText(plan);
  return others === "" ? `${ask} y un compañero te confirma el costo${end}` : `${others}. ${ask} y te confirma también el costo del envío${end}`;
}
