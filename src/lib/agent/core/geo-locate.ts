/**
 * La geolocalización, como la usa el agente (15/12). Es el único camino por el que algo que
 * escribió el cliente sale al servicio de mapas: siempre pasa por `placeText`, que deja solo el
 * lugar. Lo que vuelve (las coordenadas del cliente) se usa en el momento y no se guarda: de acá
 * salen solo una sucursal, una zona, una distancia y un tipo de resultado.
 *
 * Apagada, o sin servicio de mapas, no se llama a nadie y el agente sigue como siempre.
 */
import { DEFAULT_DOUBT_KM, MAX_ROUTE_KM, deliveryQuote, haversineKm, inSomeZone, localityKey, nearestBranches, zoneOf, type DeliveryZone, type GeoClient, type GeoLookup, type GeoPoint } from "./geo";
import { placeText, type PlaceAsk, type PlaceText } from "./geo-place";
import type { KnowledgeSource } from "./model";
import { straightQuote } from "./shipping-fare";
import type { GeoProvider } from "./types";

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

/** Para qué se usa el servicio de mapas: la sucursal más cercana, la zona de un pedido con envío, o el cálculo del costo. */
export type GeoUse = "nearness" | "zone" | "fare";
type GeoConfig = { geolocation?: GeoProvider; geoUses?: Readonly<Record<GeoUse, boolean>> };
/** ¿Ese uso del servicio de mapas está prendido? Sin `geoUses`, `geolocation` vale para los tres (19/12). */
export const geoOn = (config: GeoConfig, use: GeoUse): boolean => config.geolocation !== undefined && (config.geoUses === undefined || config.geoUses[use] === true);
/** El servicio de mapas para ese uso, si la configuración eligió uno, ese uso está prendido y se puede usar. */
export function geoFor(config: GeoConfig, client: GeoClient | null | undefined, use: GeoUse): GeoClient | null {
  return geoOn(config, use) && client ? client : null;
}

/** Ubica el lugar que nombra el mensaje. `null`: el mensaje no nombra un lugar (o no del tipo pedido) y no salió nada. */
export async function locateMessage(geo: GeoClient, message: string | PlaceText | null, only?: "address", known: readonly string[] = []): Promise<GeoLookup | null> {
  const place = typeof message === "string" ? placeText(message, known) : message;
  if (place === null || (only !== undefined && place.kind !== only)) return null;
  try { return await geo.locate(place, known); } catch { return { ok: false, reason: "error" }; }
}

export interface Nearest {
  /** Vacía: no se pudo ubicar el lugar, o ninguna sucursal tiene coordenadas. */
  ids: string[];
  /** Qué falta para ubicarlo: la localidad, si hay más de un lugar igual; la calle, si es una referencia que no se conoce. Con una falla del servicio, nada. */
  ask: PlaceAsk | null;
}
/** Las sucursales más cercanas al lugar del mensaje, entre esas. */
export async function nearestToMessage(geo: GeoClient, message: string | PlaceText | null, branches: ReadonlyArray<{ id: string; point: GeoPoint | null }>, known: readonly string[] = []): Promise<Nearest> {
  if (!branches.some((b) => b.point !== null)) return { ids: [], ask: null };
  const place = typeof message === "string" ? placeText(message, known) : message;
  const found = await locateMessage(geo, place, undefined, known);
  if (found?.ok) return { ids: nearestBranches(found.point, branches).map((b) => b.id), ask: null };
  return { ids: [], ask: found?.reason === "ambiguous" ? "locality" : found?.reason === "not_found" && place?.kind === "area" ? "street" : null };
}

export type DeliveryResult = "ok" | "sin_tarifa" | "duda" | "sin_distancia" | "fuera_de_zona" | "no_ubicada" | "ambigua" | "sin_servicio";
export const DELIVERY_RESULTS: readonly DeliveryResult[] = ["ok", "sin_tarifa", "duda", "sin_distancia", "fuera_de_zona", "no_ubicada", "ambigua", "sin_servicio"];

/** Lo que queda del envío en la ficha: ni la dirección ni las coordenadas. */
export interface DeliveryInfo {
  result: DeliveryResult;
  zone: string | null;
  originBranchId: string | null;
  /** En auto, desde la sucursal de salida, con un decimal. Con `line`, en línea recta. */
  km: number | null;
  /** El servicio de mapas no dio el recorrido en auto (18/12): la distancia es la línea recta, y la tarifa se decidió con lo que es seguro (shipping-fare.ts). */
  line?: true;
  /** El importe de la planilla. `null`: sin tarifa, en el margen de duda o sin distancia. */
  fare: number | null;
  /** Solo se identificó la zona (el cálculo del costo está apagado): no se pidió la distancia ni se decidió una tarifa. */
  zoneOnly?: true;
  /** Con qué se decidió la tarifa: la fila de la zona (el límite y los dos importes) y el margen de duda de ese momento. Lo calculado vale mientras sean los mismos. */
  sheet?: { fare: DeliveryZone["fare"]; doubtKm: number };
}

export interface DeliveryKnowledge {
  zones: readonly DeliveryZone[]; doubtKm?: number; branchPoint(branchId: string): GeoPoint | null; known?: readonly string[];
  /** `false`: solo la zona. No se pide la distancia ni se decide la tarifa (el cálculo del costo es otro uso del servicio de mapas, y está apagado). */
  quote?: boolean;
}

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
 * Lo que se calculó antes, con la planilla de ahora (revisión de Codex): un importe que quedó guardado no se dice si la fila cambió.
 * Con la misma fila y el mismo margen, queda como está. Si cambiaron (o no se sabe con cuáles se calculó), la tarifa se decide de
 * nuevo con la distancia guardada, que no depende de los importes. `null`: la zona ya no está o sale de otra sucursal, y esa
 * distancia no sirve: hay que calcular de nuevo. Sin zona (no se ubicó, quedó afuera) no hay importe que revisar.
 */
export function deliveryNow<T extends DeliveryInfo>(info: T, knowledge: { zones: readonly DeliveryZone[]; doubtKm?: number }): T | null {
  if (info.zone === null) return info;
  const zone = knowledge.zones.find((z) => z.name === info.zone);
  if (zone === undefined || zone.originBranchId !== info.originBranchId) return null;
  if (info.zoneOnly === true) return info;
  const doubtKm = knowledge.doubtKm ?? DEFAULT_DOUBT_KM, was = info.sheet;
  const sameRow = was !== undefined && was.doubtKm === doubtKm
    && (was.fare === null ? zone.fare === null : zone.fare !== null && was.fare.limitKm === zone.fare.limitKm && was.fare.upTo === zone.fare.upTo && was.fare.beyond === zone.fare.beyond);
  if (sameRow) return info;
  const sheet = { fare: zone.fare === null ? null : { ...zone.fare }, doubtKm };
  if (info.km === null) return { ...info, sheet };
  const quote = info.line === true ? straightQuote(info.km, zone) : deliveryQuote(info.km, zone, doubtKm);
  return { ...info, result: quote.doubt ? "duda" : quote.fare === null ? "sin_tarifa" : "ok", fare: quote.fare, sheet };
}

/**
 * La zona, la distancia y la tarifa del envío a la dirección del mensaje. `null`: no hay zonas
 * cargadas, y no se llama a nadie. Nunca decide por el operador: fuera de zona, sin ubicar o en
 * el margen de duda, lo dice y nada más.
 */
export async function deliveryFor(geo: GeoClient, message: string | PlaceText | null, knowledge: DeliveryKnowledge): Promise<DeliveryInfo | null> {
  if (knowledge.zones.length === 0) return null;
  const none = (result: DeliveryResult): DeliveryInfo => ({ result, zone: null, originBranchId: null, km: null, fare: null });
  let found = await locateMessage(geo, message, "address", knowledge.known ?? []);
  if (found === null) return none("no_ubicada");
  // Más de un lugar con esa dirección (18/12): si uno solo cae dentro de alguna zona de envío, es ese, sin preguntar.
  // Con más de uno adentro se pregunta; con ninguno, esté donde esté, queda fuera de zona.
  if (!found.ok && found.reason === "ambiguous" && found.options !== undefined && found.options.length > 0) {
    const served = found.options.filter((option) => inSomeZone(option.areas, knowledge.zones));
    if (served.length === 0) return none("fuera_de_zona");
    if (served.length === 1) found = { ok: true, point: served[0].point, precise: true, areas: served[0].areas };
  }
  if (!found.ok) return none(found.reason === "outside" ? "fuera_de_zona" : found.reason === "ambiguous" ? "ambigua" : found.reason === "error" ? "sin_servicio" : "no_ubicada");
  // Sin la localidad ni el partido no se sabe la zona: no es lo mismo que estar afuera.
  if (!found.precise || !found.areas.some((area) => localityKey(area) !== "")) return none("no_ubicada");
  const zone = zoneOf(found.areas, knowledge.zones);
  if (zone === null) return none("fuera_de_zona");
  if (knowledge.quote === false) return { result: "sin_distancia", zone: zone.name, originBranchId: zone.originBranchId, km: null, fare: null, zoneOnly: true };
  const origin = knowledge.branchPoint(zone.originBranchId);
  const sheet = { fare: zone.fare === null ? null : { ...zone.fare }, doubtKm: knowledge.doubtKm ?? DEFAULT_DOUBT_KM };
  let km: number | null = null;
  if (origin !== null) { try { km = await geo.drivingKm(origin, found.point); } catch { km = null; } }
  if (km === null || !Number.isFinite(km) || km < 0 || km > MAX_ROUTE_KM) {
    // Sin el recorrido en auto (18/12): la línea recta, y la tarifa solo cuando es segura.
    const straight = origin === null ? null : haversineKm(origin, found.point);
    if (straight === null || !Number.isFinite(straight) || straight > MAX_ROUTE_KM) return { result: "sin_distancia", zone: zone.name, originBranchId: zone.originBranchId, km: null, fare: null, sheet };
    const line = straightQuote(straight, zone);
    return { result: line.doubt ? "duda" : line.fare === null ? "sin_tarifa" : "ok", zone: zone.name, originBranchId: zone.originBranchId, km: line.km, fare: line.fare, line: true, sheet };
  }
  const quote = deliveryQuote(km, zone, sheet.doubtKm);
  return { result: quote.doubt ? "duda" : quote.fare === null ? "sin_tarifa" : "ok", zone: zone.name, originBranchId: zone.originBranchId, km: quote.km, fare: quote.fare, sheet };
}
