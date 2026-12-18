/**
 * El plan anticonceptivos de una obra social (Dirección, 17/12): se atiende solo en algunas
 * sucursales y con su propia regla de envío, así que en la planilla es una obra social aparte.
 *
 * Cómo se reconoce: su id es el de la obra social común más "-anticonceptivos" ("os-alfa" y
 * "os-alfa-anticonceptivos"). El código no nombra a ninguna: sin esa fila en la planilla, no
 * cambia nada. Dónde se atiende sale de "Obras sociales por sucursal".
 *
 * Cuándo se usa: el cliente tiene la común y pide o pregunta por un anticonceptivo. Lo dicen las
 * palabras, o el modelo si reconoce la marca (`contraceptive` al clasificar, al entender y al leer
 * el pedido). CUANDO EXISTA EL CATÁLOGO, la detección pasa a la clase terapéutica o el principio
 * activo del producto, en lugar de lo que reconozca el modelo.
 *
 * PURO.
 */
import type { KnowledgeInsurer } from "./model";

const SUFFIX = "-anticonceptivos";
export const isContraceptivePlan = (insurerId: string): boolean => insurerId.endsWith(SUFFIX) && insurerId.length > SUFFIX.length;

/** Las mismas obras sociales, con el plan en lugar de la común si la planilla lo tiene. Uno suspendido también: no se contesta por la común. */
export function withContraceptivePlan(ids: readonly string[], insurers: readonly Pick<KnowledgeInsurer, "id" | "kind">[]): string[] {
  const plan = (id: string) => insurers.find((i) => i.id === `${id}${SUFFIX}` && i.kind === "obra_social")?.id ?? id;
  return [...new Set(ids.map(plan))];
}
/** Al revés: el pedido ya no lleva ningún anticonceptivo. */
export const withoutContraceptivePlan = (ids: readonly string[]): string[] => [...new Set(ids.map((id) => (isContraceptivePlan(id) ? id.slice(0, -SUFFIX.length) : id)))];

/**
 * Una variante de otra obra social ("os-alfa-delta" de "os-alfa"): es otra fila, con sus propias
 * sucursales. Si el cliente escribió las dos ("Alfa - Delta", "Alfa, plan Delta"), vale la variante
 * y la común no cuenta (17/12). El plan anticonceptivos no entra acá: tiene su regla, arriba.
 */
export const withoutVariantBase = (ids: readonly string[]): string[] =>
  ids.filter((id) => !ids.some((other) => other.startsWith(`${id}-`) && !isContraceptivePlan(other)));

const CONTRACEPTIVE = /(?<!\p{L})(?:ant[ií]?n?i?con[csz]ep[tc]?[ií]\p{L}*|anovulator\p{L}*)(?!\p{L})/iu;
/** La de emergencia no es del plan mensual: la ve una persona, con la obra social común. */
const EMERGENCY = /d[ií]a\s+(?:despu[eé]s|siguiente)|de\s+emergencia/iu;
/** "No tomo anticonceptivos", "no es un anticonceptivo": lo nombra para decir que no es eso. */
const DENIED = /(?<!\p{L})(?:no|ni|nunca)\s+(?:(?:me|te|les?)\s+)?(?:(?:est(?:oy|[aá]|aba)\s+)?(?:tomando|usando)|tom[oaé]|us[oaé]|quiero|necesito|busco|pido|llevo|compro|es|son|para)\s+(?:\p{L}+\s+){0,2}ant[ií]con[csz]ep\p{L}*/giu;
/** ¿Nombra un anticonceptivo, con esa palabra? */
export const namesContraceptive = (text: string): boolean => { const said = text.replace(DENIED, " "); return CONTRACEPTIVE.test(said) && !EMERGENCY.test(said); };

/** Lo que tiene de propio el envío de este plan. */
export const PLAN_SHIPPING = "envío dentro de CABA es sin cargo";
export const planShippingText = (plan: string): string => `Con ${plan}, el ${PLAN_SHIPPING}.`;
/** La línea de la nota: al operador no le queda nada para confirmar si el envío es dentro de CABA. */
export const PLAN_SHIPPING_NOTE = "Envío: con el plan anticonceptivos, dentro de CABA es sin cargo y no hace falta confirmarle el costo. Fuera de CABA, como cualquier envío.";
/** Dónde se atiende, y las dos formas de recibirlo. Nombra las que sí; de las otras no dice nada. `where`: "en CABA: …, y en Provincia: …". */
const planPlaces = (plan: string, where: string): string => `Con ${plan} atendemos ${where}. Podés retirar ahí o te lo enviamos: dentro de CABA es sin cargo.`;
/** En una consulta. */
export const planConsultText = (plan: string, where: string): string => `${planPlaces(plan, where)} ¿Qué te queda mejor?`;
/** En un pedido: termina en una pregunta que se reconoce. */
export const PLAN_PICKUP_END = "¿En cuál lo retirás, o preferís el envío?";
export const planPickupText = (plan: string, where: string): string => `${planPlaces(plan, where)} ${PLAN_PICKUP_END}`;
