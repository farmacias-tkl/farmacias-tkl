/**
 * Texto de una oferta, armado por el código con los campos de la hoja de promociones.
 *
 * El modelo elige qué promoción ofrecer, por identificador. Nunca escribe la oferta: este es
 * el único lugar donde se redacta, y siempre termina con la aclaración del precio final.
 *
 * Formato definido por Dirección y Supervisión (11/12):
 *   "Este mes {producto} está {oferta} en nuestras sucursales. El precio final te lo confirmamos al armar el pedido."
 * "Este mes" va solo si la promoción cubre entero el mes calendario del día en que se ofrece;
 * si no, en su lugar va "Hasta el dd/mm". Las condiciones de la planilla, si hay, van después.
 * Si la oferta es solo un porcentaje ("30%"), dice "{producto} tiene 30% de descuento" (12/12).
 * Con dos o más ofertas juntas, la aclaración del precio va una sola vez, al final (12/12).
 *
 * PARA LA ETAPA DE PRECIOS (catálogo de SIAF): la aclaración del precio final se reemplaza por
 * el precio de lista. Todavía no se implementa.
 *
 * PURO.
 */
import { arDayISO, type KnowledgeContent } from "./schema";

type Promotion = KnowledgeContent["promociones"][number];

const CANAL: Record<Promotion["canal"], string> = {
  tiendas: "en nuestras sucursales",
  online: "en nuestra tienda online",
  ambos: "en nuestras sucursales y en la tienda online",
};

export const PRICE_DISCLAIMER = "El precio final te lo confirmamos al armar el pedido.";

/** "Este mes" si la promoción vale del primer al último día del mes de `at` (hora de Argentina); si no, hasta cuándo vale. */
function period(p: Promotion, at: Date): string {
  const month = arDayISO(at).slice(0, 7);
  const lastDay = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  if (p.desde <= `${month}-01` && p.hasta >= `${month}-${String(lastDay).padStart(2, "0")}`) return "Este mes";
  return `Hasta el ${p.hasta.slice(8, 10)}/${p.hasta.slice(5, 7)}`;
}

const bare = (s: string) => s.replace(/[\s.]+$/, "");
/** Solo un porcentaje: "tiene 30% de descuento". Cualquier otra cosa (2x1, 3x2): "está 2x1". */
function offer(oferta: string): string {
  const text = bare(oferta.trim());
  const percent = /^(\d{1,3}(?:[.,]\d{1,3})?)\s*%$/.exec(text);
  return percent ? `tiene ${percent[1]}% de descuento` : `está ${text}`;
}
const sentence = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`);

/** La misma oferta en dos partes, para nombrarla dentro de otra frase del código: cuándo vale ("Este mes") y qué es ("está 2x1"). */
export function promotionParts(p: Promotion, at: Date): { period: string; offer: string } {
  return { period: period(p, at), offer: offer(p.oferta) };
}

/** `at`: el momento en que se ofrece. Decide si va "Este mes" o "Hasta el dd/mm". */
export function promotionOfferText(p: Promotion, at: Date): string {
  return [
    // Un punto al final de la celda cortaría la frase por la mitad.
    sentence(`${period(p, at)} ${bare(p.producto)} ${offer(p.oferta)} ${CANAL[p.canal]}`),
    p.condiciones ? sentence(p.condiciones) : null,
    PRICE_DISCLAIMER,
  ].filter(Boolean).join(" ");
}

/**
 * Varios textos aprobados en una misma respuesta: cada uno en su párrafo, y la aclaración del
 * precio una sola vez, al final. Un texto que no la trae queda como está.
 */
export function joinOfferTexts(texts: readonly string[]): string {
  if (texts.length < 2) return texts.join("");
  const closing = ` ${PRICE_DISCLAIMER}`;
  const bodies = texts.map((text) => (text.endsWith(closing) ? text.slice(0, -closing.length) : text));
  return [...bodies, ...(bodies.some((body, i) => body !== texts[i]) ? [PRICE_DISCLAIMER] : [])].join("\n\n");
}
