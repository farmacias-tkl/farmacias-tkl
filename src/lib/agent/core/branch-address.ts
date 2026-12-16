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
  const { place, town } = addressParts(address, locality);
  return `TKL ${name.trim().replace(/^tkl\s+/i, "")} queda en ${place}${town === null ? "" : `, ${town}`}.`;
}
/** "Calle Inventada 100 (Ciudad Inventada)", para cuando el nombre de la sucursal ya está dicho al lado. */
export function addressWithTown(address: string, locality: string | null): string {
  const { place, town } = addressParts(address, locality);
  return `${place}${town === null ? "" : ` (${town})`}`;
}
function addressParts(address: string, locality: string | null): { place: string; town: string | null } {
  const place = address.trim().replace(/[.\s]+$/, "");
  const town = locality?.trim() ?? "";
  return { place, town: town !== "" && !place.toLowerCase().includes(town.toLowerCase()) ? town : null };
}

/** "Todas las sucursales", "¿dónde quedan los locales?": pide más de una dirección. */
const SEVERAL = new RegExp(`(?<![${L}])(?:todas|todos|sucursales|locales|farmacias|cu[aá]les)(?![${L}])`, "iu");
export const asksSeveralBranches = (text: string): boolean => SEVERAL.test(text);

/**
 * La dirección sin las palabras que anuncian una altura ("calle 12", "piso 3"), para pasarla
 * por el control final: la altura de la calle es lo único que se le perdona. Otro dato cargado
 * por error en esa celda ("…, token 4821") lo sigue frenando.
 */
export const withoutStreetWord = (text: string): string => text.replace(new RegExp(`(?<![${L}])(?:calle|piso|depto|dpto|departamento)(?![${L}])`, "giu"), "vía");

const plain = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{Nd}]+/gu, " ").trim();
/** ¿El texto nombra esa sucursal? Con o sin "TKL" adelante, sin mirar mayúsculas ni acentos. */
export function mentionsBranch(text: string, branchName: string): boolean {
  const name = plain(branchName).replace(/^tkl /, "");
  return name !== "" && ` ${plain(text)} `.includes(` ${name} `);
}
