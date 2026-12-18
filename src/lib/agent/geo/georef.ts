/**
 * El servicio de direcciones de Georef Argentina (17/12): una calle y altura, una esquina, o el
 * centro de un barrio o una localidad. Es público, sin clave. No calcula distancias en auto.
 *
 * A Georef va solo el lugar ya separado del mensaje (geo-place.ts): la calle por un lado, y la
 * provincia, el partido o la localidad como filtro. Ningún otro dato del cliente. Acá no se
 * registra nada. Una falla, una demora o el límite de consultas dan "error", y el agente sigue
 * como si la geolocalización estuviera apagada.
 *
 * Georef busca por parecido y devuelve de más: otras calles, y calles sin coordenadas. Un
 * resultado vale solo si tiene coordenadas, la altura pedida y el nombre de la calle. Si quedan
 * dos lugares distintos no se elige: es ambiguo, y se pregunta.
 */
import { AREA_BOUNDS, haversineKm, type GeoClient, type GeoLookup, type GeoPoint } from "../core/geo";
import { samePlaceName, searchArea, type SearchArea } from "../core/geo-areas";
import { streetOf, type PlaceText } from "../core/geo-place";

const BASE = "https://apis.datos.gob.ar/georef/api/v2.1";
/** Lo que se espera una respuesta, como mucho. */
export const GEOREF_TIMEOUT_MS = 2500;
/** Dos resultados a más de esto entre sí son dos lugares distintos. */
const SAME_PLACE_KM = 1;
/** Cuántos resultados se piden. Si hay más, la respuesta vino cortada y puede faltar uno igual. */
const MAX_RESULTS = 500;
/** En cuántas zonas se busca una dirección sin localidad. Con más, se pregunta: el límite es de 40 consultas por minuto. */
const MAX_AREAS = 5;
/** Con más lugares distintos que estos no se ofrece elegir. */
const MAX_OPTIONS = 6;
/** Dos filas con el mismo punto (la misma altura en el límite entre dos comunas). */
const SAME_POINT_KM = 0.05;

export interface GeorefOptions { fetch?: typeof fetch; timeoutMs?: number }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nameOf = (v: unknown): string | null => (isObject(v) && typeof v.nombre === "string" && v.nombre.trim() !== "" ? v.nombre : null);
const inside = (p: GeoPoint) => p.lat >= AREA_BOUNDS.south && p.lat <= AREA_BOUNDS.north && p.lng >= AREA_BOUNDS.west && p.lng <= AREA_BOUNDS.east;
const pointOf = (v: unknown): GeoPoint | null =>
  (isObject(v) && typeof v.lat === "number" && Number.isFinite(v.lat) && typeof v.lon === "number" && Number.isFinite(v.lon) ? { lat: v.lat, lng: v.lon } : null);

/** Lo que acompaña al nombre de una calle: no hace falta que coincida. */
const TITLES = new Set(("av avda avenida calle pje pasaje bv blvd boulevard diag diagonal ruta al altura nro n de del y gral grl general dr doctor dra pres pte presidente sdor senador cnel coronel ing ingeniero tte teniente "
  + "alte almirante cap capitan sgto sargento int intendente gdor gob gobernador cmte comandante brig brigadier mons monsenor prof profesor").split(" "));
const SHORT: Readonly<Record<string, string>> = { sta: "santa", sto: "santo", sn: "san" };
const tokensOf = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== "").map((w) => SHORT[w] ?? w);
const nameTokens = (text: string) => { const all = tokensOf(text), own = all.filter((w) => !TITLES.has(w)); return own.length > 0 ? own : all; };
/** Una letra de más, de menos o cambiada, en una palabra larga que empieza igual. */
function isTypo(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 6 || a[0] !== b[0] || Math.abs(a.length - b.length) > 1 || /\d/.test(a + b)) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i) || a.slice(i) === b.slice(i + 1);
}
/** ¿Ese nombre de calle es el que se pidió? Tiene que tener todas sus palabras. */
function matchStreet(asked: string, street: string | null): "same" | "typo" | null {
  if (street === null) return null;
  const have = tokensOf(street), wanted = nameTokens(asked);
  if (wanted.every((w) => have.includes(w))) return "same";
  return wanted.every((w) => have.some((h) => isTypo(w, h))) ? "typo" : null;
}
const worst = (a: "same" | "typo" | null, b: "same" | "typo" | null) => (a === null || b === null ? null : a === "typo" || b === "typo" ? "typo" : "same");

/** Un hospital, una plaza, una estación: Georef no los conoce. "Villa X", "Parque X" y "Barrio X" pueden ser un barrio. */
const LANDMARK = /^(?:hospital|clinica|sanatorio|plaza|plazoleta|estacion|shopping|terminal|universidad|facultad|club|cancha|estadio|puente|rotonda|cementerio|municipalidad|iglesia|parroquia|escuela|colegio|mercado|supermercado|centro|aeropuerto|obelisco|peaje)\b/;

interface Found { point: GeoPoint; match: "same" | "typo"; locality: string | null; areas: string[] }

export function georefClient(options: GeorefOptions = {}): GeoClient {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? GEOREF_TIMEOUT_MS;

  /** Las filas de la respuesta, o `null` si no llegó o no es lo esperado. Nunca tira. */
  async function request(kind: "direcciones" | "localidades", params: Record<string, string>): Promise<{ rows: Record<string, unknown>[]; cut: boolean } | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const query = new URLSearchParams({ ...params, max: String(MAX_RESULTS) });
      // `no-store`: ni el pedido (que lleva el lugar) ni la respuesta quedan en la memoria de pedidos del servidor.
      const response = await doFetch(`${BASE}/${kind}?${query.toString()}`, { cache: "no-store", signal: controller.signal });
      if (!response.ok) return null;
      const body: unknown = await response.json();
      const list = isObject(body) ? body[kind] : null;
      if (!isObject(body) || !Array.isArray(list)) return null;
      // "total" cuenta las calles candidatas, no las filas: una avenida de la ciudad figura una vez por comuna, y vuelven solo las que
      // admiten esa altura (18/12). La respuesta vino cortada cuando trae todas las filas que se pidieron.
      return { rows: list.filter(isObject), cut: list.length >= MAX_RESULTS };
    } catch { return null; } finally { clearTimeout(timer); }
  }

  const filterOf = (area: SearchArea): Record<string, string> => ({
    provincia: area.province, ...(area.partido !== null ? { departamento: area.partido } : area.province === "06" && area.locality !== null ? { localidad: area.locality } : {}),
  });
  const areasOf = (row: Record<string, unknown>, own: string | null) => [own ?? nameOf(row.localidad), nameOf(row.departamento), nameOf(row.provincia)].filter((n): n is string => n !== null);
  /** Georef también busca el partido y la localidad por parecido: tiene que ser el que se pidió. */
  const isIn = (row: Record<string, unknown>, area: SearchArea) => {
    if (!isObject(row.provincia) || row.provincia.id !== area.province) return false;
    if (area.partido !== null) return samePlaceName(nameOf(row.departamento) ?? "", area.partido);
    return area.province === "02" || area.locality === null || samePlaceName(nameOf(row.localidad) ?? nameOf(row.nombre !== undefined ? row : null) ?? "", area.locality);
  };

  /** Elige entre lo que volvió: dentro del área que se atiende, y un solo lugar. */
  const choose = (found: Found[], precise: boolean, cut: boolean): GeoLookup => {
    // Vino cortada: el que falta puede ser el bueno.
    if (cut) return { ok: false, reason: "ambiguous" };
    if (found.length === 0) return { ok: false, reason: "not_found" };
    const here = found.filter((f) => inside(f.point));
    if (here.length === 0) return { ok: false, reason: "outside" };
    // Los lugares distintos: lo que está a menos de 1 km de otro ya visto es el mismo, y suma sus barrios (el límite entre dos comunas).
    const places: Array<{ point: GeoPoint; areas: string[] }> = [];
    for (const f of here) {
      const same = places.find((p) => haversineKm(p.point, f.point) <= SAME_PLACE_KM);
      if (same === undefined) places.push({ point: f.point, areas: [...f.areas] });
      // Solo si es el mismo punto: a unas cuadras puede ser otro barrio, y la zona se decide con el del punto que se usa.
      else if (haversineKm(same.point, f.point) <= SAME_POINT_KM) for (const area of f.areas) if (!same.areas.includes(area)) same.areas.push(area);
    }
    if (places.length > 1) return { ok: false, reason: "ambiguous", ...(precise && places.length <= MAX_OPTIONS ? { options: places } : {}) };
    return { ok: true, point: places[0].point, precise, areas: places[0].areas };
  };

  async function locateAddress(place: PlaceText, around: readonly string[]): Promise<GeoLookup> {
    // Dijo algo que puede ser la localidad y no se reconoce: buscarla en otro lado daría un punto equivocado.
    if (place.unsure) return { ok: false, reason: "ambiguous" };
    const areas = new Map<string, SearchArea>();
    for (const area of (place.locality !== undefined ? [place.locality] : around).map(searchArea)) areas.set(JSON.stringify(filterOf(area)), areas.get(JSON.stringify(filterOf(area))) ?? area);
    if (areas.size === 0 || areas.size > MAX_AREAS) return { ok: false, reason: "ambiguous" };
    const street = streetOf(place);
    const answers = await Promise.all([...areas.values()].map(async (area) => ({ area, got: await request("direcciones", { direccion: street, ...filterOf(area) }) })));
    if (answers.some((a) => a.got === null)) return { ok: false, reason: "error" };

    // "Calle 12 y 60" es una esquina: lo que sigue a la "y" con una o dos cifras es otra calle, no una altura.
    const number = /\sy\s+(?:calle\s+)?\d{1,2}$/i.test(street) ? null : /\s(\d{1,5})$/.exec(street)?.[1] ?? null;
    const sides = number === null ? street.split(/\s+y\s+/i) : [street.slice(0, street.length - number.length)];
    const all: Found[] = [];
    for (const { area, got } of answers) for (const row of got?.rows ?? []) {
      const point = pointOf(row.ubicacion);
      const main = nameOf(row.calle), cross = nameOf(row.calle_cruce_1);
      const height = isObject(row.altura) ? row.altura.valor : null;
      if (number !== null && String(height ?? "") !== number) continue;
      const match = sides.length === 2
        ? worst(matchStreet(sides[0], main), matchStreet(sides[1], cross)) ?? worst(matchStreet(sides[0], cross), matchStreet(sides[1], main))
        : matchStreet(sides[0], main);
      if (match === null || point === null || !isIn(row, area)) continue;
      all.push({ point, match, locality: nameOf(row.localidad), areas: areasOf(row, null) });
    }
    // Con una calle que se llama igual, la parecida no cuenta.
    const exact = all.filter((f) => f.match === "same");
    const found = exact.length > 0 ? exact : all;
    // Dijo el barrio o la localidad, no el partido entero: entre calles iguales vale la de ahí.
    const said = place.locality === undefined ? null : searchArea(place.locality).locality;
    const there = said === null ? [] : found.filter((f) => f.locality !== null && samePlaceName(f.locality, said));
    // Es de otra localidad del mismo partido: no es la dirección que dijo. En la ciudad, Georef no da el barrio.
    const asked = place.locality === undefined ? null : searchArea(place.locality);
    const exactTown = asked !== null && asked.locality !== null && !asked.whole && asked.province !== "02";
    return choose(there.length > 0 ? there : exactTown ? found.filter((f) => f.locality === null) : found, true, answers.some((a) => a.got?.cut === true));
  }

  async function locateArea(text: string): Promise<GeoLookup> {
    const name = text.replace(/^barrio\s+(?:de\s+)?/i, "");
    if (LANDMARK.test(name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase())) return { ok: false, reason: "not_found" };
    const area = searchArea(name);
    // La ciudad o un partido entero: no es un punto. Si además hay una localidad que se llama igual, es esa.
    if (area.whole && area.partido === null) return { ok: false, reason: "ambiguous" };
    const got = await request("localidades", { nombre: area.locality ?? name, provincia: area.province, ...(area.partido === null ? {} : { departamento: area.partido }) });
    if (got === null) return { ok: false, reason: "error" };
    const found = got.rows.flatMap((row): Found[] => {
      const own = nameOf(row), point = pointOf(row.centroide);
      return own !== null && point !== null && samePlaceName(own, name) && isIn(row, area) ? [{ point, match: "same", locality: own, areas: areasOf(row, own) }] : [];
    });
    return found.length === 0 && area.whole ? { ok: false, reason: "ambiguous" } : choose(found, false, got.cut);
  }

  return {
    locate: (place, around = []) => (place.kind === "address" ? locateAddress(place, around) : locateArea(place.text)),
    drivingKm: async () => null,
  };
}
