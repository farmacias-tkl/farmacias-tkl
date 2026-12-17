/**
 * Los servicios de mapas que se pueden elegir (17/12), con su nombre y su fuente. Va aparte de los
 * clientes porque también lo usa la pantalla. PURO.
 */
import type { GeoProvider } from "../core/types";

/** En el orden en que se ofrecen: Georef primero. Sin elegir ninguno, la geolocalización está apagada. */
export const GEO_PROVIDERS: readonly GeoProvider[] = ["georef", "google"];
export const GEO_PROVIDER_LABELS: Readonly<Record<GeoProvider, string>> = { georef: "Georef (recomendado)", google: "Google Maps" };
/** La fuente, como pide la licencia de los datos. Va donde se elige el servicio, no en los mensajes al cliente. */
export const GEO_CREDITS: Readonly<Record<GeoProvider, string | null>> = {
  georef: "Datos de direcciones: Georef Argentina, datos.gob.ar. Licencia CC BY 4.0.", google: null,
};
