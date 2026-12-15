/**
 * La geolocalización, como la usa el agente (15/12). Es el único camino por el que algo que
 * escribió el cliente sale al servicio de mapas: siempre pasa por `placeText`, que deja solo el
 * lugar. Lo que vuelve (las coordenadas del cliente) se usa en el momento y no se guarda: de acá
 * salen solo una sucursal, una zona, una distancia y un tipo de resultado.
 *
 * Apagada, o sin servicio de mapas, no se llama a nadie y el agente sigue como siempre.
 */
import { DEFAULT_DOUBT_KM, deliveryQuote, nearestBranches, zoneOf, type DeliveryZone, type GeoClient, type GeoLookup, type GeoPoint } from "./geo";
import { placeText } from "./geo-place";

/** El servicio de mapas, si el interruptor está prendido y hay uno. */
export function geoFor(config: { geolocation?: boolean }, client: GeoClient | null | undefined): GeoClient | null {
  return config.geolocation === true && client ? client : null;
}

/** Ubica el lugar que nombra el mensaje. `null`: el mensaje no nombra un lugar (o no del tipo pedido) y no salió nada. */
export async function locateMessage(geo: GeoClient, message: string, only?: "address"): Promise<GeoLookup | null> {
  const place = placeText(message);
  if (place === null || (only !== undefined && place.kind !== only)) return null;
  try { return await geo.locate(place); } catch { return { ok: false, reason: "error" }; }
}

/** Las sucursales más cercanas al lugar del mensaje, entre esas. Vacía: no se pudo ubicar, o ninguna tiene coordenadas. */
export async function nearestToMessage(geo: GeoClient, message: string, branches: ReadonlyArray<{ id: string; point: GeoPoint | null }>): Promise<string[]> {
  if (!branches.some((b) => b.point !== null)) return [];
  const found = await locateMessage(geo, message);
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

export interface DeliveryKnowledge { zones: readonly DeliveryZone[]; doubtKm?: number; branchPoint(branchId: string): GeoPoint | null }

/**
 * La zona, la distancia y la tarifa del envío a la dirección del mensaje. `null`: no hay zonas
 * cargadas, y no se llama a nadie. Nunca decide por el operador: fuera de zona, sin ubicar o en
 * el margen de duda, lo dice y nada más.
 */
export async function deliveryFor(geo: GeoClient, message: string, knowledge: DeliveryKnowledge): Promise<DeliveryInfo | null> {
  if (knowledge.zones.length === 0) return null;
  const none = (result: DeliveryResult): DeliveryInfo => ({ result, zone: null, originBranchId: null, km: null, fare: null });
  const found = await locateMessage(geo, message, "address");
  if (found === null) return none("no_ubicada");
  if (!found.ok) return none(found.reason === "outside" ? "fuera_de_zona" : "no_ubicada");
  if (!found.precise) return none("no_ubicada");
  const zone = zoneOf(found.areas, knowledge.zones);
  if (zone === null) return none("fuera_de_zona");
  const origin = knowledge.branchPoint(zone.originBranchId);
  let km: number | null = null;
  if (origin !== null) { try { km = await geo.drivingKm(origin, found.point); } catch { km = null; } }
  if (km === null || !Number.isFinite(km) || km < 0) return { result: "sin_distancia", zone: zone.name, originBranchId: zone.originBranchId, km: null, fare: null };
  const quote = deliveryQuote(km, zone, knowledge.doubtKm ?? DEFAULT_DOUBT_KM);
  return { result: quote.doubt ? "duda" : quote.fare === null ? "sin_tarifa" : "ok", zone: zone.name, originBranchId: zone.originBranchId, km: quote.km, fare: quote.fare };
}
