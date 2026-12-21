/**
 * El secreto que viaja en la dirección del webhook de Emozion, y su rotación (21/12). PURO.
 *
 * Normalmente vale uno solo, EMOZION_WEBHOOK_SECRET. Para cambiarlo sin perder eventos se carga
 * además el nuevo en EMOZION_WEBHOOK_SECRET_NEXT: mientras está, valen los dos. Emozion no reintenta un
 * aviso rechazado, así que no puede haber un instante en el que la dirección que usa no sea válida.
 * El procedimiento está en docs/integrations/emozion-rotacion-secreto.md.
 *
 * - Se comparan los resúmenes de los dos, en tiempo constante: no se filtra ni el largo.
 * - El nuevo tiene que tener 32 caracteres o más, de los que viajan enteros en una dirección. Si no,
 *   no vale: una variable vacía o mal pegada no abre la puerta. Al vigente no se le exige, porque es el
 *   que ya está en uso.
 * - Sirve para saber cuál se está usando: el registro dice "vigente" o "nuevo", nunca el valor.
 */
import { createHash, timingSafeEqual } from "node:crypto";

export const WEBHOOK_SECRET_ENV = "EMOZION_WEBHOOK_SECRET";
export const WEBHOOK_SECRET_NEXT_ENV = "EMOZION_WEBHOOK_SECRET_NEXT";

export type WebhookKey = "vigente" | "nuevo";

const USABLE_NEXT = /^[A-Za-z0-9_-]{32,}$/;
const digest = (v: string) => createHash("sha256").update(v, "utf8").digest();

/** Cuál de los secretos trae ese pedido. `null`: ninguno. `"sin-configurar"`: este servidor no tiene el vigente. */
export function webhookKeyOf(given: string, env: Readonly<Record<string, string | undefined>>): WebhookKey | "sin-configurar" | null {
  const current = env[WEBHOOK_SECRET_ENV], next = env[WEBHOOK_SECRET_NEXT_ENV];
  if (!current) return "sin-configurar";
  const got = digest(given);
  // Se hacen siempre las dos comparaciones: cuánto tarda no dice cuál era.
  const isCurrent = timingSafeEqual(got, digest(current));
  const isNext = timingSafeEqual(got, digest(next ?? "")) && next !== undefined && USABLE_NEXT.test(next);
  return isCurrent ? "vigente" : isNext ? "nuevo" : null;
}
