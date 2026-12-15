/**
 * El servicio de mapas de Google (15/12): Geocoding para una dirección, una esquina o un barrio;
 * Places (búsqueda por texto) solo para un punto de referencia que Geocoding no ubica; Routes
 * para la distancia en auto de un envío.
 *
 * A Google va solo el texto del lugar (place-text.ts) o dos pares de coordenadas. No va ningún
 * otro dato del cliente. Acá no se registra nada: ni el texto, ni la respuesta, ni un error con
 * el texto adentro. Una falla, una respuesta rara o una demora dan "sin resultado", y el agente
 * sigue como si la geolocalización estuviera apagada.
 *
 * La clave llega por parámetro: la lee quien arma el cliente, de una variable de entorno del
 * servidor. Sin clave no se llama a nadie.
 */
import { AREA_BOUNDS, MAX_ROUTE_KM, haversineKm, type GeoClient, type GeoLookup, type GeoPoint } from "../core/geo";
import type { PlaceText } from "../core/geo-place";

/** Lo que se espera una respuesta, como mucho. */
export const GEO_TIMEOUT_MS = 2500;
/** Dos resultados a más de esto entre sí son dos lugares distintos: no se elige. */
const SAME_PLACE_KM = 1;
/** El nombre de la variable de entorno con la clave. Solo del servidor. */
export const GOOGLE_MAPS_KEY_ENV = "GOOGLE_MAPS_API_KEY";

/** El servicio de mapas, si la clave está cargada en el servidor. `null`: no hay, y la geolocalización no hace nada. */
export function buildGoogleGeoClient(env: Readonly<Record<string, string | undefined>> = process.env): GeoClient | null {
  const apiKey = (env[GOOGLE_MAPS_KEY_ENV] ?? "").trim();
  return apiKey === "" ? null : googleGeoClient({ apiKey });
}

export interface GoogleGeoOptions { apiKey: string; fetch?: typeof fetch; timeoutMs?: number }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCoordinate = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const inside = (p: GeoPoint) => p.lat >= AREA_BOUNDS.south && p.lat <= AREA_BOUNDS.north && p.lng >= AREA_BOUNDS.west && p.lng <= AREA_BOUNDS.east;
const AREA_TYPES = ["locality", "administrative_area_level_2", "administrative_area_level_1"];
/** Con estos tipos, el resultado es una dirección o una esquina. */
const PRECISE_TYPES = ["street_address", "premise", "subpremise", "intersection"];
/** Con solo estos, Google no ubicó nada más fino que la ciudad o la provincia. */
const TOO_WIDE = ["country", "administrative_area_level_1"];

interface Found { point: GeoPoint; types: string[]; areas: string[]; partial: boolean; /** Google dice que el punto es aproximado. */ rough: boolean }

export function googleGeoClient(options: GoogleGeoOptions): GeoClient {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? GEO_TIMEOUT_MS;
  const key = options.apiKey;

  /** La respuesta como objeto, o `null` si no llegó o no es lo esperado. Nunca tira. */
  async function request(url: string, init?: { method: string; headers: Record<string, string>; body: string }): Promise<Record<string, unknown> | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      // `no-store`: ni el pedido (que lleva el lugar) ni la respuesta quedan en la memoria de pedidos del servidor.
      const response = await doFetch(url, { ...(init ?? {}), cache: "no-store", signal: controller.signal });
      if (!response.ok) return null;
      const body: unknown = await response.json();
      return isObject(body) ? body : null;
    } catch { return null; } finally { clearTimeout(timer); }
  }

  const areasOf = (components: unknown, name: "long_name" | "longText"): string[] => {
    if (!Array.isArray(components)) return [];
    const out: string[] = [];
    for (const type of AREA_TYPES) {
      const c = components.find((x) => isObject(x) && Array.isArray(x.types) && x.types.includes(type) && typeof x[name] === "string");
      if (isObject(c)) out.push(c[name] as string);
    }
    return out;
  };

  /** Elige entre lo que volvió: todo dentro del área, y un solo lugar. */
  const choose = (found: Found[], precise: (f: Found) => boolean): GeoLookup => {
    if (found.length === 0) return { ok: false, reason: "not_found" };
    const here = found.filter((f) => inside(f.point));
    if (here.length === 0) return { ok: false, reason: "outside" };
    if (found.some((f) => haversineKm(f.point, here[0].point) > SAME_PLACE_KM)) return { ok: false, reason: "ambiguous" };
    return { ok: true, point: here[0].point, precise: precise(here[0]), areas: here[0].areas };
  };

  async function geocode(place: PlaceText): Promise<{ status: "ok"; found: Found[] } | { status: "none" | "error" }> {
    const query = new URLSearchParams({
      address: place.text, components: "country:AR", bounds: `${AREA_BOUNDS.south},${AREA_BOUNDS.west}|${AREA_BOUNDS.north},${AREA_BOUNDS.east}`, language: "es", region: "ar", key,
    });
    const body = await request(`https://maps.googleapis.com/maps/api/geocode/json?${query.toString()}`);
    if (body === null) return { status: "error" };
    if (body.status === "ZERO_RESULTS") return { status: "none" };
    if (body.status !== "OK" || !Array.isArray(body.results)) return { status: "error" };
    const found: Found[] = [];
    for (const r of body.results) {
      if (!isObject(r) || !isObject(r.geometry) || !isObject(r.geometry.location)) continue;
      const { lat, lng } = r.geometry.location;
      if (!isCoordinate(lat) || !isCoordinate(lng)) continue;
      found.push({ point: { lat, lng }, types: Array.isArray(r.types) ? r.types.filter((t): t is string => typeof t === "string") : [], areas: areasOf(r.address_components, "long_name"), partial: r.partial_match === true, rough: r.geometry.location_type === "APPROXIMATE" });
    }
    return { status: "ok", found };
  }

  async function searchPlace(place: PlaceText): Promise<GeoLookup> {
    const body = await request("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": "places.id,places.location,places.addressComponents" },
      body: JSON.stringify({
        textQuery: place.text, languageCode: "es", regionCode: "AR", pageSize: 3,
        locationRestriction: { rectangle: { low: { latitude: AREA_BOUNDS.south, longitude: AREA_BOUNDS.west }, high: { latitude: AREA_BOUNDS.north, longitude: AREA_BOUNDS.east } } },
      }),
    });
    if (body === null) return { ok: false, reason: "error" };
    const found: Found[] = [];
    for (const p of Array.isArray(body.places) ? body.places : []) {
      if (!isObject(p) || !isObject(p.location)) continue;
      const { latitude, longitude } = p.location;
      if (!isCoordinate(latitude) || !isCoordinate(longitude)) continue;
      found.push({ point: { lat: latitude, lng: longitude }, types: [], areas: areasOf(p.addressComponents, "longText"), partial: false, rough: true });
    }
    return choose(found, () => false);
  }

  return {
    async locate(place) {
      if (key === "") return { ok: false, reason: "error" };
      const coded = await geocode(place);
      if (coded.status === "error") return { ok: false, reason: "error" };
      const isPrecise = (f: Found) => f.types.some((t) => PRECISE_TYPES.includes(t));
      const all = coded.status === "ok" ? coded.found : [];
      if (place.kind === "address") {
        if (coded.status === "none") return { ok: false, reason: "not_found" };
        // Una dirección que Google resolvió a medias (se quedó con la calle o con la ciudad) no está ubicada.
        // Tampoco la que Google marca como aproximada, salvo una esquina, que no tiene puerta.
        return choose(all.filter((f) => !f.partial && isPrecise(f) && (!f.rough || f.types.includes("intersection"))), () => true);
      }
      // Un barrio o una referencia: vale lo que no sea solo la ciudad o la provincia. Si no hay, se busca como lugar.
      const usable = all.filter((f) => f.types.length > 0 && !f.types.some((t) => TOO_WIDE.includes(t)) && !(f.types.includes("locality") && f.partial));
      return usable.length > 0 ? choose(usable, isPrecise) : searchPlace(place);
    },
    async drivingKm(from, to) {
      if (key === "") return null;
      const point = (p: GeoPoint) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
      const body = await request("https://routes.googleapis.com/directions/v2:computeRoutes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": "routes.distanceMeters" },
        body: JSON.stringify({ origin: point(from), destination: point(to), travelMode: "DRIVE", routingPreference: "TRAFFIC_UNAWARE" }),
      });
      const route = body !== null && Array.isArray(body.routes) ? body.routes[0] : null;
      return isObject(route) && typeof route.distanceMeters === "number" && Number.isFinite(route.distanceMeters) && route.distanceMeters >= 0 && route.distanceMeters <= MAX_ROUTE_KM * 1000 ? route.distanceMeters / 1000 : null;
    },
  };
}
