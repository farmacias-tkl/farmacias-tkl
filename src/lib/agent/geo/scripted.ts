/**
 * Un servicio de mapas guionado, para las pruebas y el simulador: no sale ninguna llamada.
 * Anota exactamente qué se le pidió, que es lo que habría salido a Google.
 */
import type { GeoClient, GeoLookup, GeoPoint } from "../core/geo";

export interface GeoScript {
  /** Qué devuelve cada lugar, por el texto exacto que se manda. Lo que no está, no se encuentra. */
  places?: Readonly<Record<string, GeoLookup>>;
  /** La distancia en auto hasta cada destino, por "latitud,longitud". Lo que no está, no se pudo calcular. */
  km?: Readonly<Record<string, number | null>>;
}

export type GeoCall = { kind: "locate"; text: string; as: "address" | "area" } | { kind: "route"; from: GeoPoint; to: GeoPoint };

export function scriptedGeoClient(script: GeoScript): { client: GeoClient; calls: GeoCall[] } {
  const calls: GeoCall[] = [];
  const client: GeoClient = {
    async locate(place) {
      calls.push({ kind: "locate", text: place.text, as: place.kind });
      return script.places?.[place.text] ?? { ok: false, reason: "not_found" };
    },
    async drivingKm(from, to) {
      calls.push({ kind: "route", from, to });
      return script.km?.[`${to.lat},${to.lng}`] ?? null;
    },
  };
  return { client, calls };
}
