/**
 * La geolocalización, como la usa el agente (15/12). Es el único camino por el que algo que
 * escribió el cliente sale al servicio de mapas: siempre pasa por `placeText`, que deja solo el
 * lugar. Lo que vuelve (las coordenadas del cliente) se usa en el momento y no se guarda: de acá
 * salen solo una sucursal, una zona, una distancia y un tipo de resultado.
 *
 * Apagada, o sin servicio de mapas, no se llama a nadie y el agente sigue como siempre.
 */
import { DEFAULT_DOUBT_KM, MAX_ROUTE_KM, deliveryQuote, localityKey, nearestBranches, zoneOf, type DeliveryZone, type GeoClient, type GeoLookup, type GeoPoint } from "./geo";
import { placeText } from "./geo-place";
import type { KnowledgeSource } from "./model";

/** Las localidades y los barrios de la planilla: los de las sucursales y los de las zonas de envío. */
export function knownPlaces(knowledge: KnowledgeSource | null): string[] {
  if (knowledge === null) return [];
  const out = new Set<string>();
  for (const id of knowledge.publicBranchIds) {
    const locality = knowledge.branchLocality?.(id) ?? null;
    if (locality !== null) out.add(locality);
    for (const barrio of knowledge.branchNeighborhoods?.(id) ?? []) out.add(barrio);
  }
  for (const zone of knowledge.deliveryZones?.() ?? []) for (const locality of zone.localities) out.add(locality);
  return [...out];
}

/** El servicio de mapas, si el interruptor está prendido y hay uno. */
export function geoFor(config: { geolocation?: boolean }, client: GeoClient | null | undefined): GeoClient | null {
  return config.geolocation === true && client ? client : null;
}

/** Ubica el lugar que nombra el mensaje. `null`: el mensaje no nombra un lugar (o no del tipo pedido) y no salió nada. */
export async function locateMessage(geo: GeoClient, message: string, only?: "address", known: readonly string[] = []): Promise<GeoLookup | null> {
  const place = placeText(message, known);
  if (place === null || (only !== undefined && place.kind !== only)) return null;
  try { return await geo.locate(place); } catch { return { ok: false, reason: "error" }; }
}

/** Las sucursales más cercanas al lugar del mensaje, entre esas. Vacía: no se pudo ubicar, o ninguna tiene coordenadas. */
export async function nearestToMessage(geo: GeoClient, message: string, branches: ReadonlyArray<{ id: string; point: GeoPoint | null }>, known: readonly string[] = []): Promise<string[]> {
  if (!branches.some((b) => b.point !== null)) return [];
  const found = await locateMessage(geo, message, undefined, known);
  return found !== null && found.ok ? nearestBranches(found.point, branches).map((b) => b.id) : [];
}

export type DeliveryResult = "ok" | "sin_tarifa" | "duda" | "sin_distancia" | "fuera_de_zona" | "no_ubicada";
export const DELIVERY_RESULTS: readonly DeliveryResult[] = ["ok", "sin_tarifa", "duda", "sin_distancia", "fuera_de_zona", "no_ubicada"];

/** Lo que queda del envío en la ficha: ni la dirección ni las coordenadas. */
export interface DeliveryInfo {
  result: DeliveryResult;
  zone: string | null;
  originBranchId: string | null;
  /** En auto, desde la sucursal de salida, con un decimal. */
  km: number | null;
  /** El importe de la planilla. `null`: sin tarifa, en el margen de duda o sin distancia. */
  fare: number | null;
}

export interface DeliveryKnowledge { zones: readonly DeliveryZone[]; doubtKm?: number; branchPoint(branchId: string): GeoPoint | null; known?: readonly string[] }

/** Si lo que quedó del envío cierra: cada tipo de resultado lleva sus datos y ninguno más. */
export function isCoherentDelivery(d: DeliveryInfo): boolean {
  const placed = d.zone !== null && d.originBranchId !== null;
  const km = d.km !== null && Number.isFinite(d.km) && d.km >= 0 && d.km <= MAX_ROUTE_KM;
  if (d.result === "ok") return placed && km && d.fare !== null && Number.isFinite(d.fare) && d.fare >= 0 && d.fare < 100_000_000;
  if (d.result === "duda" || d.result === "sin_tarifa") return placed && km && d.fare === null;
  if (d.result === "sin_distancia") return placed && d.km === null && d.fare === null;
  return d.zone === null && d.originBranchId === null && d.km === null && d.fare === null;
}

/**
 * La zona, la distancia y la tarifa del envío a la dirección del mensaje. `null`: no hay zonas
 * cargadas, y no se llama a nadie. Nunca decide por el operador: fuera de zona, sin ubicar o en
 * el margen de duda, lo dice y nada más.
 */
export async function deliveryFor(geo: GeoClient, message: string, knowledge: DeliveryKnowledge): Promise<DeliveryInfo | null> {
  if (knowledge.zones.length === 0) return null;
  const none = (result: DeliveryResult): DeliveryInfo => ({ result, zone: null, originBranchId: null, km: null, fare: null });
  const found = await locateMessage(geo, message, "address", knowledge.known ?? []);
  if (found === null) return none("no_ubicada");
  if (!found.ok) return none(found.reason === "outside" ? "fuera_de_zona" : "no_ubicada");
  // Sin la localidad ni el partido no se sabe la zona: no es lo mismo que estar afuera.
  if (!found.precise || !found.areas.some((area) => localityKey(area) !== "")) return none("no_ubicada");
  const zone = zoneOf(found.areas, knowledge.zones);
  if (zone === null) return none("fuera_de_zona");
  const origin = knowledge.branchPoint(zone.originBranchId);
  let km: number | null = null;
  if (origin !== null) { try { km = await geo.drivingKm(origin, found.point); } catch { km = null; } }
  if (km === null || !Number.isFinite(km) || km < 0 || km > MAX_ROUTE_KM) return { result: "sin_distancia", zone: zone.name, originBranchId: zone.originBranchId, km: null, fare: null };
  const quote = deliveryQuote(km, zone, knowledge.doubtKm ?? DEFAULT_DOUBT_KM);
  return { result: quote.doubt ? "duda" : quote.fare === null ? "sin_tarifa" : "ok", zone: zone.name, originBranchId: zone.originBranchId, km: quote.km, fare: quote.fare };
}
