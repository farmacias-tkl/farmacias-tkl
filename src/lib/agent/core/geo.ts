/**
 * Geolocalización (15/12): lo que hace el código con un punto ya ubicado. PURO.
 *
 * Ubicar el lugar es de otro (un servicio de mapas, detrás de `GeoClient`); acá están la
 * distancia en línea recta, la sucursal más cercana, la zona de envío y la tarifa. Las
 * coordenadas del cliente viven lo que dura la decisión: no se guardan ni se registran.
 */
import { areaKey } from "./geo-areas";
import type { PlaceText } from "./geo-place";

export interface GeoPoint { lat: number; lng: number }

/** El área que se atiende: Buenos Aires y alrededores. Lo que cae afuera no se usa, y una sucursal no puede estar afuera. */
export const AREA_BOUNDS = { south: -35.3, west: -59.4, north: -34, east: -57.7 } as const;

export type GeoLookup =
  /** `precise`: es una dirección o una esquina, no un barrio. `areas`: la localidad, el partido o comuna y la provincia que devolvió el servicio. */
  | { ok: true; point: GeoPoint; precise: boolean; areas: string[] }
  /** `ambiguous`: hay más de un lugar con ese nombre. `outside`: cae fuera del área que se atiende. `error`: el servicio no contestó. */
  | { ok: false; reason: "not_found" | "outside" | "error" }
  /** `options`: los lugares distintos que hay con esa dirección, cuando se pudieron separar. Quien sabe las zonas de envío puede elegir (geo-locate.ts). */
  | { ok: false; reason: "ambiguous"; options?: GeoOption[] };
export interface GeoOption { point: GeoPoint; areas: string[] }

/** El servicio de mapas. Recibe solo el lugar, sin ningún otro dato del cliente. */
export interface GeoClient {
  /** `around`: las localidades y barrios de la planilla, para saber dónde buscar una dirección sin localidad. No salen: son de la farmacia. */
  locate(place: PlaceText, around?: readonly string[]): Promise<GeoLookup>;
  /** La distancia en auto, en kilómetros. `null`: no se pudo calcular, o el servicio no la da. */
  drivingKm(from: GeoPoint, to: GeoPoint): Promise<number | null>;
}

const EARTH_KM = 6371;
const rad = (deg: number) => (deg * Math.PI) / 180;
export function haversineKm(a: GeoPoint, b: GeoPoint): number {
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}
const round1 = (n: number) => Math.round(n * 10) / 10;

/** Otra sucursal a menos de esto de la más cercana se nombra también: en línea recta no se sabe cuál conviene. */
export const NEAR_TIE_KM = 0.5;

/** La más cercana de esas sucursales, y la que le sigue si está casi igual de cerca. Las que no tienen coordenadas no cuentan. */
export function nearestBranches(point: GeoPoint, branches: ReadonlyArray<{ id: string; point: GeoPoint | null }>): Array<{ id: string; km: number }> {
  const measured = branches.flatMap((b) => (b.point === null ? [] : [{ id: b.id, exact: haversineKm(point, b.point) }])).sort((x, y) => x.exact - y.exact || x.id.localeCompare(y.id));
  if (measured.length === 0) return [];
  return measured.filter((m, i) => i === 0 || (i === 1 && m.exact - measured[0].exact <= NEAR_TIE_KM)).map((m) => ({ id: m.id, km: round1(m.exact) }));
}

export interface DeliveryZone {
  name: string;
  /** De qué sucursal salen los envíos de la zona. */
  originBranchId: string;
  /** Las localidades o partidos que incluye. */
  localities: readonly string[];
  /** Hasta `limitKm`, `upTo`; más, `beyond`. `null`: la zona no tiene tarifas cargadas. */
  fare: { limitKm: number; upTo: number; beyond: number } | null;
}

const TOO_WIDE = new Set(["", "buenos aires", "provincia de buenos aires", "argentina"]);
/** Con qué se compara una localidad o un partido. Vacío: no sirve para decidir una zona ("Buenos Aires" es también la provincia). */
export const localityKey = (area: string): string => { const key = areaKey(area); return TOO_WIDE.has(key) ? "" : key; };
/** Más que esto, en auto y dentro del área que se atiende, no es una distancia: es un error. */
export const MAX_ROUTE_KM = 500;

/** ¿Ese lugar cae en alguna zona de envío? También si cae en más de una. */
export const inSomeZone = (areas: readonly string[], zones: readonly DeliveryZone[]): boolean => {
  const keys = new Set(areas.map(localityKey).filter((key) => key !== ""));
  return zones.some((zone) => zone.localities.some((locality) => keys.has(localityKey(locality))));
};
/** La zona de envío de un lugar, por la localidad o el partido. `null`: fuera de todas, o en más de una. */
export function zoneOf(areas: readonly string[], zones: readonly DeliveryZone[]): DeliveryZone | null {
  const keys = new Set(areas.map(localityKey).filter((key) => key !== ""));
  const found = zones.filter((zone) => zone.localities.some((locality) => keys.has(localityKey(locality))));
  return found.length === 1 ? found[0] : null;
}

export interface DeliveryQuote {
  km: number;
  /** El importe de la hoja. `null`: la zona no tiene tarifas, o la distancia cae en el margen de duda. */
  fare: number | null;
  band: "upTo" | "beyond" | null;
  /** La distancia está tan cerca del límite que la tarifa la define una persona. */
  doubt: boolean;
}

export const DEFAULT_DOUBT_KM = 0.5;

export function deliveryQuote(drivingKm: number, zone: DeliveryZone, doubtKm: number = DEFAULT_DOUBT_KM): DeliveryQuote {
  // El redondeo es para mostrar. La duda y la tarifa se deciden con la distancia como vino.
  const km = round1(drivingKm);
  if (zone.fare === null) return { km, fare: null, band: null, doubt: false };
  if (Math.abs(drivingKm - zone.fare.limitKm) <= doubtKm + 1e-9) return { km, fare: null, band: null, doubt: true };
  return drivingKm <= zone.fare.limitKm ? { km, fare: zone.fare.upTo, band: "upTo", doubt: false } : { km, fare: zone.fare.beyond, band: "beyond", doubt: false };
}

/** El recorrido en el mapa, para la nota interna. Una dirección común de Google Maps: no usa la clave. */
export function mapLink(origin: GeoPoint, destination: string): string {
  return `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(`${origin.lat},${origin.lng}`)}&destination=${encodeURIComponent(destination)}&travelmode=driving`;
}
