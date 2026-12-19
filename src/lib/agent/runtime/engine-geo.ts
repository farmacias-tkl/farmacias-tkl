/**
 * ¿El motor de este despliegue lee los tres interruptores del servicio de mapas (cercanía, zona
 * de envío, costo de envío)?
 *
 * Los lee el motor del frente A (core/geo-locate.ts, `geoOn`). Un motor anterior usa el mapa para
 * todo lo que sabe hacer con él, sin mirar cuál uso está prendido. A ese motor la operación no le
 * arma el mapa salvo que los tres usos estén prendidos (config.ts, geoUsesOf): con una
 * combinación parcial se queda sin mapa, y así un uso apagado no puede terminar consultando el
 * servicio por otro recorrido.
 */
import * as geoLocate from "../core/geo-locate";

export const ENGINE_READS_GEO_SWITCHES = typeof (geoLocate as Record<string, unknown>).geoOn === "function";
