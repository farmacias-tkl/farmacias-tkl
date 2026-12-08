/**
 * Huella del código del que depende el resultado de la prueba de fuga: el filtro de datos
 * personales, el control final, lo que usan, y cómo se arma y se evalúa cada conversación.
 *
 * Cada corrida guarda la huella con la que se hizo. Si el código cambia, la huella cambia y la
 * corrida deja de valer para la regla de paso (review.ts).
 *
 * El valor es el sha256 de esos archivos, y no se calcula en producción: está escrito en
 * fingerprint.json. Dos cosas lo comparan con el código: el build (next.config.js) y una
 * prueba (fingerprint.test.ts), las dos con scripts/filter-fingerprint.js. Si cambiás el
 * filtro o el control sin actualizarlo, el build no sale y dice el valor nuevo. También cambia
 * con un comentario: es a propósito, no se intenta adivinar qué cambio importa.
 *
 * Qué cubre: el código del filtro y del control, y cómo la prueba arma y evalúa cada
 * conversación. Qué no cubre: los paquetes (si el filtro pasa a usar uno, el build corta), la
 * versión de Node, y el camino por el que el agente le va a mandar texto a un modelo, que en
 * la etapa 0 no existe. En la etapa 1 ese camino tiene que usar estas mismas funciones con la
 * misma configuración y entrar en `roots`; si no, lo que se probó no es lo que recibe el modelo.
 */
import stored from "./fingerprint.json";

/** Los archivos de los que parte la huella. Entra todo lo que importan para usar. */
export const FINGERPRINT_ROOTS: readonly string[] = stored.roots;

export const FILTER_FINGERPRINT: string = stored.fingerprint;
