/**
 * Los nombres públicos del área que se atiende (17/12): los barrios de la ciudad, los partidos del
 * Gran Buenos Aires y algunas localidades. PURO.
 *
 * Sirven para dos cosas: reconocer la localidad que el cliente escribió al lado de la dirección,
 * aunque la planilla no la nombre, y filtrar la búsqueda en Georef, que sin provincia ni partido
 * devuelve calles de todo el país. Es una lista cerrada: un nombre de persona no está.
 */
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const CITY = new Set(["caba", "c a b a", "ciudad autonoma de buenos aires", "ciudad de buenos aires", "capital federal", "capital", "cap fed", "cap federal", "capital fed"]);
/** Cómo se abrevia la primera palabra de un nombre ("V. Urquiza", "Pque Chacabuco") o una del medio ("Villa Gral Mitre"). Sola no se toca. */
const ABBREVIATED: Readonly<Record<string, string>> = { v: "villa", va: "villa", pque: "parque", pq: "parque", pto: "puerto", gral: "general", grl: "general", sta: "santa", sto: "santo" };
/** La ciudad, se la llame como se la llame. "Buenos Aires" solo no alcanza: también es la provincia. */
export const areaKey = (area: string): string => {
  const words = fold(area).split(" ");
  const key = (words.length > 1 ? words.map((w) => ABBREVIATED[w] ?? w) : words).join(" ");
  return CITY.has(key) ? "caba" : key;
};

/** Sin "Retiro": en este chat es más veces la forma de entrega que el barrio. */
const BARRIOS = ("Agronomía|Almagro|Balvanera|Barracas|Belgrano|Boedo|Caballito|Chacarita|Coghlan|Colegiales|Constitución|Flores|Floresta|La Boca|La Paternal|Paternal|Liniers|Mataderos|Monte Castro|Montserrat|Monserrat|"
  + "Nueva Pompeya|Pompeya|Núñez|Palermo|Parque Avellaneda|Parque Chacabuco|Parque Chas|Parque Patricios|Puerto Madero|Recoleta|Saavedra|San Cristóbal|San Nicolás|San Telmo|Vélez Sarsfield|Versalles|"
  + "Villa Crespo|Villa del Parque|Villa Devoto|Villa General Mitre|Villa Lugano|Villa Luro|Villa Ortúzar|Villa Pueyrredón|Villa Real|Villa Riachuelo|Villa Santa Rita|Villa Soldati|Villa Urquiza").split("|");
const PARTIDOS = ("Almirante Brown|Avellaneda|Berazategui|Escobar|Esteban Echeverría|Ezeiza|Florencio Varela|General San Martín|Hurlingham|Ituzaingó|José C. Paz|La Matanza|Lanús|Lomas de Zamora|Malvinas Argentinas|"
  + "Merlo|Moreno|Morón|Pilar|Quilmes|San Fernando|San Isidro|San Miguel|Tigre|Tres de Febrero|Vicente López").split("|");
const LOCALITIES: Readonly<Record<string, string>> = {
  ...Object.fromEntries("Munro|Carapachay|Florida|Florida Oeste|La Lucila|Olivos|Villa Adelina|Villa Martelli".split("|").map((name) => [name, "Vicente López"])),
  ...Object.fromEntries("Bella Vista|Campo de Mayo|Muñiz".split("|").map((name) => [name, "San Miguel"])),
};

/** Dónde buscar un lugar con ese nombre. `whole`: es la ciudad o un partido entero, no un punto. */
export interface SearchArea { province: "02" | "06"; partido: string | null; locality: string | null; whole: boolean }

const AREAS = new Map<string, SearchArea>([
  ["caba", { province: "02", partido: null, locality: null, whole: true }],
  ...BARRIOS.map((name): [string, SearchArea] => [fold(name), { province: "02", partido: null, locality: name, whole: false }]),
  ...Object.entries(LOCALITIES).map(([name, partido]): [string, SearchArea] => [fold(name), { province: "06", partido, locality: name, whole: false }]),
  ...PARTIDOS.map((name): [string, SearchArea] => [fold(name), { province: "06", partido: name, locality: null, whole: true }]),
  ["san martin", { province: "06", partido: "General San Martín", locality: null, whole: true }],
]);

/**
 * Barrios y zonas de la ciudad que valen solo como localidad de una dirección ("…, Once") o como respuesta a "¿en qué barrio queda?".
 * Sueltos no: "retiro" es más veces la forma de entrega, "once" un número. Los que no son barrios oficiales son nombres de todos los días.
 */
const CITY_ONLY_WITH_ADDRESS = new Set("Retiro|Once|Barrio Norte|Congreso|Microcentro|Tribunales|Las Cañitas".split("|").map(fold));
export const isCityLocality = (name: string): boolean => CITY_ONLY_WITH_ADDRESS.has(areaKey(name));
const IN_CITY: SearchArea = { province: "02", partido: null, locality: null, whole: false };

/** ¿Es uno de los nombres públicos de la lista? */
export const isPublicPlace = (name: string): boolean => AREAS.has(areaKey(name));
/** El área de ese nombre. Si no está en la lista, se lo busca como una localidad de la provincia. */
export const searchArea = (name: string): SearchArea => AREAS.get(areaKey(name)) ?? (isCityLocality(name) ? { ...IN_CITY, locality: name.trim() } : { province: "06", partido: null, locality: name.trim(), whole: false });
/** Ese nombre como está en la lista pública ("nuñez" → "Núñez"). `null`: no está. */
export const publicPlaceName = (name: string): string | null => { const area = AREAS.get(areaKey(name)); return area === undefined ? null : area.locality ?? area.partido ?? "CABA"; };
export const samePlaceName = (a: string, b: string): boolean => areaKey(a) === areaKey(b);
/** Un mismo barrio con dos nombres en la lista. */
const SAME_BARRIO: Readonly<Record<string, string>> = { paternal: "la paternal", monserrat: "montserrat", pompeya: "nueva pompeya" };
/**
 * El barrio oficial de la ciudad que dice ese nombre, para comparar dos nombres entre sí. `null`: no es un barrio de la lista (la ciudad
 * entera, una comuna, un nombre de todos los días como "Once", una localidad de la provincia): con eso no se puede decir que sea otro barrio.
 */
export const cityBarrio = (name: string): string | null => {
  const area = AREAS.get(areaKey(name));
  if (area === undefined || area.province !== "02" || area.locality === null) return null;
  const key = fold(area.locality);
  return SAME_BARRIO[key] ?? key;
};
