/**
 * La zona de envío del cliente, para saber qué sucursal le despacha (Dirección, 17/12).
 *
 * Una obra social con envío se contesta mirando la sucursal de salida de la zona (hoja "Zonas de
 * envío"), no una lista fija. La zona sale de lo que el cliente escribió: la localidad de su
 * dirección, o el lugar al que pide el envío ("con envío a Munro"). Si no se sabe, y la respuesta
 * depende de la zona, se le pregunta una vez.
 *
 * Acá no se llama al servicio de mapas: alcanza con los nombres de la planilla y los públicos del
 * área (geo-areas.ts). PURO.
 */
import { areaKey, isPublicPlace, searchArea } from "./geo-areas";
import { zoneOf, type DeliveryZone } from "./geo";
import { placeText } from "./geo-place";

export const ASK_DELIVERY_ZONE_START = "¿A qué barrio o localidad sería el envío?";
export const askDeliveryZoneText = (insurer: string): string => `${ASK_DELIVERY_ZONE_START} Así te confirmo si trabajamos con ${insurer} en esa zona.`;

/** Habla de un envío. */
export const SAYS_DELIVERY = /env[ií]|delivery|reparto|domicilio|mand(?:an|en|ar)|llev(?:an|en|ar)/i;

export interface ZonePlaces {
  zones: readonly DeliveryZone[];
  /** Las sucursales, con su localidad y sus barrios cercanos: un barrio cercano es de la zona de esa localidad. */
  branches: ReadonlyArray<{ locality: string | null; neighborhoods?: readonly string[] }>;
}

/** La zona de un lugar: por el nombre de la zona, por sus localidades, o por el partido o la ciudad a la que pertenece. */
function zoneOfPlace(name: string, p: ZonePlaces): DeliveryZone | null {
  const key = areaKey(name);
  if (key === "") return null;
  const byName = p.zones.filter((zone) => areaKey(zone.name) === key);
  if (byName.length === 1) return byName[0];
  const areas = [name];
  if (isPublicPlace(name)) {
    const area = searchArea(name);
    if (area.province === "02") areas.push("CABA");
    if (area.partido !== null) areas.push(area.partido);
  }
  for (const b of p.branches) if (b.locality !== null && (b.neighborhoods ?? []).some((n) => areaKey(n) === key)) areas.push(b.locality);
  return zoneOf(areas, p.zones);
}

/** Después de una de estas, lo que sigue es a dónde va: "a Munro", "soy de Palermo", "la zona de…". */
const LEADS = new Set(["a", "al", "en", "para", "hasta", "zona", "barrio", "de"]);
/** "De" solo cuenta si antes dice de quién o de qué: "soy de", "zona de". "Mutual de Avellaneda" no es un lugar. */
const BEFORE_DE = new Set(["soy", "somos", "zona", "barrio", "lado", "altura"]);
const MAX_WORDS = 5;

/**
 * La zona de envío que nombra ese texto. `bare`: contesta la pregunta por la zona, y un lugar
 * suelto alcanza. `null`: no nombra ninguna, nombra más de una, o no es de ninguna zona.
 */
export function zoneNamedIn(text: string, p: ZonePlaces, bare: boolean): DeliveryZone | null {
  if (p.zones.length === 0) return null;
  const known = [...p.zones.flatMap((zone) => [zone.name, ...zone.localities]), ...p.branches.flatMap((b) => [...(b.locality === null ? [] : [b.locality]), ...(b.neighborhoods ?? [])])];
  // Una dirección con su localidad, o un lugar solo, leídos como en el resto del agente.
  const place = bare ? placeText(text, known) : null;
  const said = place === null ? undefined : place.kind === "address" ? place.locality : place.text;
  if (said !== undefined) { const zone = zoneOfPlace(said, p); if (zone !== null) return zone; }
  if (place?.kind === "address") return null;
  const words = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const found = new Set<DeliveryZone>();
  for (let i = 0; i < words.length; i++) {
    const lead = i > 0 && LEADS.has(words[i - 1]) && (words[i - 1] !== "de" || (i > 1 && BEFORE_DE.has(words[i - 2])));
    if (!bare && !lead) continue;
    // El nombre más largo que empieza ahí. Seguido de un número es una calle con su altura.
    for (let n = Math.min(MAX_WORDS, words.length - i); n >= 1; n--) {
      const next = words[i + n];
      const zone = /^\d/.test(words[i]) || (next !== undefined && /^\d+$/.test(next)) ? null : zoneOfPlace(words.slice(i, i + n).join(" "), p);
      if (zone !== null) { found.add(zone); i += n - 1; break; }
    }
  }
  return found.size === 1 ? [...found][0] : null;
}
