/**
 * Las listas cerradas de la clasificación (Dirección, 16/12): por qué servicio y por qué sucursal
 * o zona pregunta el cliente lo dice el modelo, eligiendo una opción que arma el código con la
 * planilla. Lo que no es una opción se ignora: el modelo no escribe ningún nombre.
 *
 * Acá también se resuelve qué sucursal vale: la que nombra el mensaje, la que nombró antes en la
 * conversación, o ninguna. El código no elige por su cuenta si el modelo y el texto se
 * contradicen: en ese caso se le pregunta al cliente.
 *
 * PURO.
 */
import { matchBranch, type KnownBranch } from "./branch-question";
import { APPLICATION_KINDS, readPlace, serviceKindOf, type ServiceKind, type ServiceRow } from "./service-flow";

/** Pregunta si aplican, sin decir qué: son las inyecciones y las vacunas juntas. */
export const GENERAL_APPLICATIONS = "aplicaciones_en_general";
/** Cuántas opciones se mandan, como mucho, de cada lista. */
export const MAX_OPTIONS = 150;

export interface ServiceOption {
  id: string;
  /** Como está en la hoja Servicios. */
  name: string;
  /** Los servicios que contesta el código. Vacío: es otro, y la respuesta la redacta el modelo con las filas de la hoja. */
  kinds: readonly ServiceKind[];
}
export interface PlaceOption { id: string; kind: "sucursal" | "localidad" | "barrio"; name: string; branchIds: readonly string[] }

const keyOf = (name: string) => name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
const short = (name: string) => name.trim().replace(/^tkl\s+/i, "");
const unique = <T extends { id: string }>(options: readonly T[]): T[] => options.filter((o, i) => options.findIndex((x) => x.id === o.id) === i).slice(0, MAX_OPTIONS);

export function serviceOptions(rows: readonly ServiceRow[]): ServiceOption[] {
  const named = unique(rows.filter((r) => keyOf(r.service) !== "").map((r) => { const kind = serviceKindOf(r.service); return { id: keyOf(r.service), name: r.service, kinds: kind === null ? [] : [kind] }; }));
  const applies = named.some((o) => o.kinds.some((k) => APPLICATION_KINDS.includes(k)));
  return applies ? [...named, { id: GENERAL_APPLICATIONS, name: "Aplicaciones en general, sin decir cuál", kinds: APPLICATION_KINDS }] : named;
}

export function placeOptions(branches: readonly KnownBranch[]): PlaceOption[] {
  const own = branches.map((b) => ({ id: `sucursal_${keyOf(short(b.name))}`, kind: "sucursal" as const, name: short(b.name), branchIds: [b.id] }));
  const zones = new Map<string, PlaceOption & { branchIds: string[] }>();
  for (const b of branches) {
    const named: Array<["localidad" | "barrio", string]> = [...(b.locality === null ? [] : [["localidad", b.locality] as ["localidad", string]]), ...(b.neighborhoods ?? []).map((n): ["barrio", string] => ["barrio", n])];
    for (const [kind, name] of named) {
      const key = keyOf(name);
      if (key === "") continue;
      const zone = zones.get(key);
      if (zone === undefined) zones.set(key, { id: `zona_${key}`, kind, name: name.trim(), branchIds: [b.id] });
      else { if (!zone.branchIds.includes(b.id)) zone.branchIds.push(b.id); if (kind === "localidad") zone.kind = kind; }
    }
  }
  return unique<PlaceOption>([...own, ...zones.values()]);
}

/** `current`: la nombra lo que está sin contestar. Si no, la nombró antes en la conversación. */
export type NamedPlace =
  | { kind: "none" }
  /** El modelo entendió una sucursal y el texto nombra otra. */
  | { kind: "conflict" }
  /** `each`: nombró dos o más por su nombre. Ninguna vale sola, aunque una sea la de la conversación. */
  | { kind: "branches"; ids: string[]; by: "name" | "zone"; current: boolean; each?: boolean };

export interface NamedPlaceInput {
  /** La opción que eligió el modelo. `null`: dijo que no nombra ninguna. `undefined`: no se sabe (falló la clasificación). */
  choice: PlaceOption | null | undefined;
  /** Lo que está sin contestar, como lo escribió el cliente: se lee acá y no sale de acá. */
  text: string;
  /** El filtro tapó una dirección: el modelo no vio el barrio que el cliente haya escrito ahí. */
  masked: boolean;
  /** Lo que el cliente escribió antes en este tramo, de lo último a lo primero. */
  earlier: readonly string[];
  branches: readonly KnownBranch[];
}

/**
 * "Rosal 450": es una calle con su altura, no la sucursal que se llama igual. "¿Rosal abre el 25?"
 * (17/12) o "¿Rosal hasta las 20?" dicen un día o una hora: ahí el nombre es el de la sucursal.
 */
const withoutStreets = (text: string) => text.replace(/(?:\p{L}+\.?\s+){1,3}(?<!(?<!\p{L})(?:el|d[ií]as?|las|a|al|hasta|desde|y)\s+)(?:n[°º]?\s*)?\d{2,5}(?![\d/:])/giu, " ");

const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** "No la de Rosal": la nombra para descartarla. Sale del texto, para leer lo que queda. */
export const withoutDiscarded = (text: string, branches: readonly KnownBranch[]): string => {
  const names = branches.map((b) => plain(short(b.name)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).sort((a, b) => b.length - a.length);
  if (names.length === 0) return text;
  return plain(text).replace(new RegExp(`(?<![a-z])(?:no|ni|menos|salvo|excepto)\\s+(?:(?:es|en|por|la|las|el|de|del|sucursal|tkl)\\s+)*(?:${names.join("|")})(?![a-z])`, "g"), " ");
};

const namesBranch = (text: string, branch: KnownBranch | undefined) => branch !== undefined && matchBranch(text, [branch], true).kind === "one";

export function readNamedPlace({ choice, text, masked, earlier, branches }: NamedPlaceInput): NamedPlace {
  const whole = withoutStreets(text);
  const said = withoutDiscarded(whole, branches);
  const before = (): NamedPlace => {
    for (const message of earlier) {
      const place = readPlace(withoutDiscarded(withoutStreets(message), branches), branches, false);
      // Una zona con varias sucursales no es una sucursal elegida.
      if (place.kind === "branches") return place.ids.length === 1 ? { ...place, current: false } : { kind: "none" };
      // La nombró para descartarla ("esa no"): tampoco vale una anterior.
      if (matchBranch(message, branches).kind !== "none") return { kind: "none" };
    }
    return { kind: "none" };
  };
  const fromText = (): NamedPlace => { const place = readPlace(said, branches, false); return place.kind === "branches" ? { ...place, current: true } : before(); };
  if (choice === undefined) return fromText();
  const byName = matchBranch(said, branches, true);
  // Descartó una y no nombró otra: no se contesta por esa.
  if (choice === null && byName.kind === "none" && matchBranch(whole, branches, true).kind !== "none") return { kind: "conflict" };
  // Dos sucursales por su nombre: no se contesta por una sola, entienda lo que entienda el modelo.
  const literal = matchBranch(said, branches);
  // "Laurel de Villa Ficticia": lo segundo es dónde queda la primera, no otra sucursal.
  const only = literal.kind === "one" ? branches.find((b) => b.id === literal.id) : undefined;
  const apart = byName.kind === "several" && (literal.kind === "several" || (only !== undefined && byName.ids.some((id) => id !== only.id && plain(short(branches.find((b) => b.id === id)?.name ?? "")) !== plain(only.locality ?? ""))));
  if (byName.kind === "several" && apart) return { kind: "branches", ids: byName.ids, by: "zone", current: true, each: true };
  // El modelo dijo que no nombra ninguna, y el texto tiene el nombre de una: no se contesta por otra.
  if (choice === null) return masked ? fromText() : byName.kind === "one" ? { kind: "conflict" } : before();
  // Una sucursal que se llama como una localidad con varias no alcanza para elegirla: son varias.
  const own = choice.kind === "sucursal" ? matchBranch(choice.name, branches) : null;
  const ids = own !== null && own.kind === "several" ? own.ids : [...choice.branchIds];
  const by = choice.kind === "sucursal" && ids.length === 1 ? "name" : "zone";
  if (literal.kind === "none") {
    // Entendió la que el cliente nombró para descartarla.
    const all = matchBranch(whole, branches, true);
    if (all.kind !== "none" && ids.some((id) => (all.kind === "one" ? [all.id] : all.ids).includes(id))) return { kind: "conflict" };
    // El modelo siguió con la que el cliente nombró antes.
    const last = before();
    return last.kind === "branches" && ids.includes(last.ids[0]) ? last : { kind: "branches", ids, by, current: true };
  }
  const literalIds = literal.kind === "one" ? [literal.id] : literal.ids;
  const both = ids.filter((id) => literalIds.includes(id));
  if (both.length === 0) return { kind: "conflict" };
  return { kind: "branches", ids: both, by: both.length > 1 ? "zone" : namesBranch(said, branches.find((b) => b.id === both[0])) ? "name" : by, current: true };
}
