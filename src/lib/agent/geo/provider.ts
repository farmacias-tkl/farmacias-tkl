/**
 * El cliente del servicio de mapas elegido en la configuración (17/12). Los dos hacen lo mismo
 * detrás de `GeoClient`. Sin elegir ninguno no se arma nada y no sale nada.
 */
import type { GeoClient } from "../core/geo";
import type { GeoProvider } from "../core/types";
import { georefClient } from "./georef";
import { buildGoogleGeoClient } from "./google";

/** `null`: no se puede usar en este servidor (Google sin la clave). */
export const buildGeoClient = (provider: GeoProvider, env: Readonly<Record<string, string | undefined>> = process.env): GeoClient | null =>
  (provider === "georef" ? georefClient() : buildGoogleGeoClient(env));
