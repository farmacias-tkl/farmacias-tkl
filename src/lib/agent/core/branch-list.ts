/**
 * Cómo se le lista al cliente un grupo de sucursales (Dirección, 16/12): por zona, en orden
 * alfabético y sin "TKL" delante de cada una.
 *
 *   "En CABA: Ámbar y Tilo. En Provincia: Rosal (Pueblo Inventado), Villa Ficticia y Laurel (Villa Ficticia)."
 *
 * La zona sale de la localidad de la hoja Direcciones: la ciudad, o provincia. Fuera de la
 * ciudad va la localidad al lado, salvo que la sucursal ya se llame así. Si a alguna le falta la
 * localidad, o todas son de la misma zona, agrupar no dice nada: la lista va corrida.
 *
 * PURO.
 */
import { localityKey } from "./geo";

export interface ListedBranch { id: string; name: string; locality: string | null }

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
const short = (name: string) => name.trim().replace(/^tkl\s+/i, "");
/** "TKL Centro", venga el nombre con o sin "TKL" adelante. */
const tkl = (name: string) => `TKL ${short(name)}`;
export const joinNames = (items: readonly string[], last = "y") => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} ${last} ${items[items.length - 1]}`);

const inCity = (b: ListedBranch) => localityKey(b.locality ?? "") === "caba";
const hasLocality = (b: ListedBranch) => b.locality !== null && b.locality.trim() !== "";
const byName = (a: ListedBranch, b: ListedBranch) => short(a.name).localeCompare(short(b.name), "es");
const namedAsTown = (b: ListedBranch) => fold(short(b.name)) === fold(b.locality ?? "");
const byTown = (a: ListedBranch, b: ListedBranch) => (a.locality ?? "").localeCompare(b.locality ?? "", "es") || Number(namedAsTown(b)) - Number(namedAsTown(a)) || byName(a, b);

/** ¿La cadena tiene sucursales en las dos zonas, y de todas se sabe en cuál? Solo entonces se agrupa. */
export const hasTwoZones = (all: readonly ListedBranch[]): boolean => all.every(hasLocality) && all.some(inCity) && !all.every(inCity);

/** Los nombres de cada zona, ya escritos. Una zona sin sucursales no figura. */
function zones(branches: readonly ListedBranch[], last = "y"): Array<{ zone: string; names: string }> {
  const city = branches.filter(inCity).sort(byName);
  // Por localidad; adentro de una, primero la que se llama como ella.
  const province = branches.filter((b) => !inCity(b)).sort(byTown);
  const out: Array<{ zone: string; names: string }> = [];
  if (city.length > 0) out.push({ zone: "CABA", names: joinNames(city.map((b) => short(b.name)), last) });
  if (province.length > 0) out.push({ zone: "Provincia", names: joinNames(province.map((b) => (namedAsTown(b) ? short(b.name) : `${short(b.name)} (${(b.locality as string).trim()})`)), last) });
  return out;
}

/**
 * Las otras sucursales de la zona de esa (16/12): CABA o Provincia. `null` si de esa no se sabe la
 * localidad. Una sin localidad no figura. El nombre ya va escrito, en Provincia con la localidad.
 */
export function othersInZone(id: string, all: readonly ListedBranch[]): { zone: string; others: Array<{ id: string; name: string }> } | null {
  const own = all.find((b) => b.id === id);
  if (own === undefined || !hasLocality(own)) return null;
  const city = inCity(own);
  return {
    zone: city ? "CABA" : "Provincia",
    others: all.filter((b) => b.id !== id && hasLocality(b) && inCity(b) === city).sort(byName)
      .map((b) => ({ id: b.id, name: city || namedAsTown(b) ? tkl(b.name) : `${tkl(b.name)} (${(b.locality as string).trim()})` })),
  };
}

/**
 * Las que abren un día, con su horario (17/12), para seguir a "El viernes 25 de diciembre, feriado,".
 * Con las dos zonas, agrupadas; las del mismo horario van juntas.
 */
export function openByZone(open: ReadonlyArray<ListedBranch & { said: string }>, all: readonly ListedBranch[]): string {
  const two = hasTwoZones(all);
  const withTown = (b: ListedBranch, name: string) => (!two || inCity(b) || namedAsTown(b) ? name : `${name} (${(b.locality as string).trim()})`);
  if (open.length === 1) return `abre ${withTown(open[0], tkl(open[0].name))}, ${open[0].said}.`;
  const hoursOf = (group: ReadonlyArray<ListedBranch & { said: string }>, name: (b: ListedBranch) => string) => {
    const groups = new Map<string, string[]>();
    for (const b of group) groups.set(b.said, [...(groups.get(b.said) ?? []), name(b)]);
    return [...groups].map(([said, names]) => `${joinNames(names)}, ${said}`).join("; ");
  };
  if (!two) return `${open.length === all.length ? "abren todas: " : "abren "}${hoursOf([...open].sort(byName), (b) => tkl(b.name))}.`;
  const zonesOpen = [{ zone: "CABA", own: open.filter(inCity).sort(byName) }, { zone: "Provincia", own: open.filter((b) => !inCity(b)).sort(byTown) }].filter((z) => z.own.length > 0);
  return `${open.length === all.length ? "abren todas" : "abren estas sucursales"}. ${zonesOpen.map((z) => `En ${z.zone}: ${hoursOf(z.own, (b) => withTown(b, short(b.name)))}.`).join(" ")}`;
}

/** La lista como oraciones, después de una pregunta. */
export function branchesAsSentences(branches: readonly ListedBranch[]): string {
  if (!hasTwoZones(branches)) return `Tenemos ${joinNames(branches.map((b) => tkl(b.name)))}.`;
  return zones(branches).map((z) => `En ${z.zone}: ${z.names}.`).join(" ");
}

/** La lista en medio de una oración: "en CABA: …, y en Provincia: …". `all`: todas las de la cadena, para saber si se agrupa. */
export function branchesInText(branches: readonly ListedBranch[], all: readonly ListedBranch[], last: "y" | "o" = "y"): string {
  if (branches.length <= 1 || !hasTwoZones(all)) return `en ${joinNames(branches.map((b) => tkl(b.name)), last)}`;
  return zones(branches, last).map((z) => `en ${z.zone}: ${z.names}`).join(`, ${last} `);
}
