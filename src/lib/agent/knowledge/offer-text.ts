/**
 * Texto de una oferta, armado por el código con los campos de la hoja de promociones.
 *
 * El modelo elige qué promoción ofrecer, por identificador. Nunca escribe la oferta: este es
 * el único lugar donde se redacta, y siempre termina con la aclaración del precio final.
 *
 * PURO.
 */
import type { KnowledgeContent } from "./schema";

type Promotion = KnowledgeContent["promociones"][number];

const CANAL: Record<Promotion["canal"], string> = {
  tiendas: "En sucursales",
  online: "Exclusivo en la tienda online",
  ambos: "En sucursales y en la tienda online",
};

export const PRICE_DISCLAIMER = "El precio final lo confirma el operador.";

const sentence = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`);

export function promotionOfferText(p: Promotion): string {
  return [
    sentence(`${p.producto}: ${p.oferta}`),
    sentence(CANAL[p.canal]),
    p.condiciones ? sentence(p.condiciones) : null,
    PRICE_DISCLAIMER,
  ].filter(Boolean).join(" ");
}
