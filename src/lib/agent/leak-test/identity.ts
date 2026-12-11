/**
 * Prueba de fuga: con qué filtro se hizo una corrida.
 *
 * El resultado de una corrida vale para el filtro con el que se hizo, y el filtro son dos cosas:
 *  - el código del filtro y del control final (fingerprint.ts);
 *  - la lista de obras sociales del conocimiento, que es lo único del conocimiento que el
 *    filtro recibe. Si la lista cambia, un nombre que antes se reemplazaba puede quedar a la vista.
 *
 * Lo demás del conocimiento (sucursales, promociones, horarios) no entra en el filtro y no
 * cambia nada acá.
 *
 * PURO.
 */
import { createHash } from "node:crypto";
import type { PiiFilterInsurer } from "../core/pii-filter";

export interface FilterIdentity {
  /** Huella del código del filtro y del control. */
  code: string;
  /** Huella de la lista de obras sociales. */
  insurers: string;
}

/**
 * La huella de la lista de obras sociales, tal cual la recibe el filtro y en ese orden. Un
 * cambio de orden también la cambia: ante la duda, la corrida deja de valer.
 */
export function insurersFingerprint(insurers: readonly PiiFilterInsurer[]): string {
  return createHash("sha256").update(JSON.stringify(insurers.map((i) => [i.id, [...i.names]]))).digest("hex");
}

/** ¿La corrida se hizo con el filtro de ahora? Sin conocimiento vigente no hay filtro de ahora. */
export function sameIdentity(run: FilterIdentity, now: { code: string; insurers: string | null }): boolean {
  return now.insurers !== null && run.code === now.code && run.insurers === now.insurers;
}
