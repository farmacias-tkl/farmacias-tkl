/**
 * Huella del código del que depende el resultado de la prueba de fuga: el filtro de datos
 * personales, el control final, lo que usan, y cómo se arma y se evalúa cada conversación.
 *
 * Cada corrida guarda la huella con la que se hizo. Si el código cambia, la huella cambia y la
 * corrida deja de valer para la regla de paso (review.ts).
 *
 * El valor es el sha256 de esos archivos, y no se calcula en producción: está escrito acá y
 * una prueba (fingerprint.test.ts) lo compara con el código. Si cambiás el filtro o el control
 * sin actualizarlo, la prueba falla y dice el valor nuevo. También cambia con un comentario:
 * es a propósito, no se intenta adivinar qué cambio importa.
 */
export const FINGERPRINT_ROOTS = ["src/lib/agent/leak-test/evaluate.ts", "src/lib/agent/leak-test/photo.ts"] as const;

export const FILTER_FINGERPRINT = "81da5f295af8fbe08d7718fdac855bb289498619d1df7cd9cb6750b0d8a01888";
