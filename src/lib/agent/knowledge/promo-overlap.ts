/**
 * Promociones superpuestas (revisión del 13/12, M7): dos promociones del mismo producto, con
 * un canal en común y fechas que se pisan. No es un error de carga (puede ser a propósito),
 * pero el agente podría informar cualquiera de las dos: la importación lo avisa en la vista
 * previa para que una persona lo mire.
 *
 * PURO.
 */
export interface PromoForOverlap {
  id: string;
  ean: string | null;
  producto: string;
  canal: "tiendas" | "online" | "ambos";
  /** Días "AAAA-MM-DD", los dos incluidos. */
  desde: string;
  hasta: string;
}

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
/** Con código de barras en las dos, manda el código; si no, el nombre del producto. */
const sameProduct = (a: PromoForOverlap, b: PromoForOverlap) => (a.ean !== null && b.ean !== null ? a.ean === b.ean : fold(a.producto) === fold(b.producto));
const sharesChannel = (a: PromoForOverlap, b: PromoForOverlap) => a.canal === "ambos" || b.canal === "ambos" || a.canal === b.canal;
const datesOverlap = (a: PromoForOverlap, b: PromoForOverlap) => a.desde <= b.hasta && b.desde <= a.hasta;

/** Los pares de promociones que se superponen, por identificador, en el orden de la planilla. */
export function overlappingPromotions(promos: readonly PromoForOverlap[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < promos.length; i++) {
    for (let j = i + 1; j < promos.length; j++) {
      if (sameProduct(promos[i], promos[j]) && sharesChannel(promos[i], promos[j]) && datesOverlap(promos[i], promos[j])) pairs.push([promos[i].id, promos[j].id]);
    }
  }
  return pairs;
}
