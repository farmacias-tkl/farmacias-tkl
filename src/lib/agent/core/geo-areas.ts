/**
 * Los nombres públicos del área que se atiende (17/12): los barrios de la ciudad, los partidos del
 * Gran Buenos Aires y algunas localidades. PURO.
 *
 * Sirven para dos cosas: reconocer la localidad que el cliente escribió al lado de la dirección,
 * aunque la planilla no la nombre, y filtrar la búsqueda en Georef, que sin provincia ni partido
 * devuelve calles de todo el país. Es una lista cerrada: un nombre de persona no está.
 */
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const CITY = new Set(["caba", "c a b a", "ciudad autonoma de buenos aires", "ciudad de buenos aires", "capital federal", "capital"]);
/** La ciudad, se la llame como se la llame. "Buenos Aires" solo no alcanza: también es la provincia. */
export const areaKey = (area: string): string => { const key = fold(area); return CITY.has(key) ? "caba" : key; };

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

/** ¿Es uno de los nombres públicos de la lista? */
export const isPublicPlace = (name: string): boolean => AREAS.has(areaKey(name));
/** El área de ese nombre. Si no está en la lista, se lo busca como una localidad de la provincia. */
export const searchArea = (name: string): SearchArea => AREAS.get(areaKey(name)) ?? { province: "06", partido: null, locality: name.trim(), whole: false };
export const samePlaceName = (a: string, b: string): boolean => areaKey(a) === areaKey(b);
