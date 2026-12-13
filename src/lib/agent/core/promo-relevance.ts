/**
 * Qué promociones se le mandan al modelo (revisión del 13/12, M7). Si el cliente nombra un
 * producto, van solo las promociones de ese producto (o de uno equivalente cargado): con muchas
 * promociones vigentes, mandarlas todas puede pasar el tamaño de una llamada. Si no nombra
 * ninguno, o lo que nombra no tiene promoción, van todas, como antes: elegir sigue siendo del
 * modelo, y el texto lo sigue armando el código.
 *
 * PURO.
 */
export interface PromoEntry {
  fields: Readonly<Record<string, string | null>>;
  /** Otros nombres que identifican la entrada (los productos equivalentes). No van al modelo. */
  related?: readonly string[];
}

/** Las palabras de un nombre que sirven para reconocerlo: de cuatro letras o más, sin acentos, sin la "s" del plural. */
function words(text: string): Set<string> {
  const folded = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  return new Set((folded.match(/[a-zñ]{4,}/g) ?? []).map((w) => w.replace(/(?<=[^aeiou])es$|s$/, "")));
}

export function relevantPromotions<T extends PromoEntry>(entries: readonly T[], customerText: string): T[] {
  // El nombre completo le gana a una palabra compartida: "Crema Alba" no trae la promoción de "Crema Nube".
  const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-zñ0-9]+/g, " ").trim();
  const text = ` ${fold(customerText)} `;
  const exact = entries.filter((e) => [e.fields.producto ?? "", ...(e.related ?? [])].some((name) => fold(name) !== "" && text.includes(` ${fold(name)} `)));
  if (exact.length > 0) return exact;
  const said = words(customerText);
  if (said.size === 0) return [...entries];
  const named = entries.filter((e) => [e.fields.producto ?? "", ...(e.related ?? [])].some((name) => [...words(name)].some((w) => said.has(w))));
  return named.length > 0 ? named : [...entries];
}
