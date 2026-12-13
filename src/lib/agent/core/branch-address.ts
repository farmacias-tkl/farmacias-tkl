/**
 * La dirección de una sucursal (revisión del 13/12, B1).
 *
 * La respuesta la arma el código con la dirección cargada en el conocimiento: el modelo no la
 * redacta ni la recibe. Solo contesta eso; un listado de sucursales u otra pregunta sobre el
 * local sigue pasando a una persona.
 *
 * PURO.
 */
const L = "\\p{L}";
const ASKS_ADDRESS = new RegExp(
  `(?<![${L}])(?:direcci[oó]n|ubicaci[oó]n|ubicad[oa]s?|d[oó]nde (?:queda|quedan|est[aá]|est[aá]n|es|se encuentra|se encuentran|los encuentro|las encuentro)`
  + `|en qu[eé] calle|c[oó]mo (?:llego|llegar|hago para llegar))(?![${L}])`, "iu");

/** ¿Ese texto pide la dirección? */
export const asksAddress = (text: string): boolean => ASKS_ADDRESS.test(text);

/** "TKL Centro queda en Calle Inventada 100, Ciudad Inventada." La localidad va si la dirección no la trae ya. */
export function branchAddressText(name: string, address: string, locality: string | null): string {
  const place = address.trim().replace(/[.\s]+$/, "");
  const town = locality !== null && locality.trim() !== "" && !place.toLowerCase().includes(locality.trim().toLowerCase()) ? `, ${locality.trim()}` : "";
  return `TKL ${name.trim().replace(/^tkl\s+/i, "")} queda en ${place}${town}.`;
}
