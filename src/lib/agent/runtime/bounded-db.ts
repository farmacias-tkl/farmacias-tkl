/**
 * La base con un plazo (22/12, arreglo 4.1): para preparar y cerrar el barrido.
 *
 * Antes, el plazo se aplicaba esperando la consulta ya lanzada: vencido, se dejaba de esperar pero la consulta
 * seguía en la base y terminaba sola, después de que el barrido había vuelto, gastando el margen de la primera
 * decisión. Acá el plazo es de la base:
 *  - Antes de cada sentencia se mira cuánto queda. Si no alcanza el mínimo, no se lanza: tira OutOfTime.
 *  - Cada sentencia corre en una transacción con `SET LOCAL statement_timeout` igual a lo que queda en ese
 *    momento: PostgreSQL la cancela al vencer, también si espera un bloqueo. Se recalcula sentencia por
 *    sentencia, así que varias seguidas tampoco pasan del plazo.
 *  - La espera de una conexión libre se limita con `maxWait`, y la transacción entera con `timeout`.
 *  - Una transacción pedida por quien usa esta base (anotar y sacar una marca juntas) tiene las mismas reglas
 *    en cada sentencia: vencido el plazo, se cancela y se deshace entera. No queda nada escrito después.
 *
 * No se usa para decidir: el trabajador tiene su propio plazo.
 */
import type { RuntimeDb, RuntimeRoot } from "./store";

export class OutOfTime extends Error { constructor() { super("OUT_OF_TIME"); this.name = "OutOfTime"; } }

/** Lo mínimo que tiene que quedar para lanzar una sentencia. Menos que esto no alcanza ni para el viaje. */
export const MIN_STATEMENT_MS = 200;

/** ¿El error es el plazo: el nuestro, o la cancelación de PostgreSQL por `statement_timeout` (57014)? */
export function isOutOfTime(e: unknown): boolean {
  if (e instanceof OutOfTime) return true;
  const text = e instanceof Error ? `${(e as { code?: unknown }).code ?? ""} ${e.message}` : String(e);
  return /57014|statement timeout|canceling statement|Transaction API error|expired transaction|Unable to start a transaction in the given time/i.test(text);
}

type Clock = { deadline: number; now: () => number };
const left = (c: Clock): number => Math.floor(c.deadline - c.now());

/** Lo que queda, o tira OutOfTime sin lanzar nada. */
function budget(c: Clock): number {
  const ms = left(c);
  if (ms < MIN_STATEMENT_MS) throw new OutOfTime();
  return ms;
}

/** Dentro de una transacción ya abierta: cada sentencia con lo que queda en ese momento. */
function boundedTx(tx: RuntimeDb, c: Clock): RuntimeDb {
  const run = async <T>(go: () => Promise<T>): Promise<T> => {
    await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${budget(c)}`);
    return go();
  };
  return {
    $queryRawUnsafe: <T>(query: string, ...values: unknown[]) => run(() => tx.$queryRawUnsafe<T>(query, ...values)),
    $executeRawUnsafe: (query: string, ...values: unknown[]) => run(() => tx.$executeRawUnsafe(query, ...values)),
  };
}

/** La base con el plazo `deadline` (milisegundos de reloj). */
export function boundedDb(root: RuntimeRoot, deadline: number, now: () => number = Date.now): RuntimeRoot {
  const c: Clock = { deadline, now };
  // async: sin tiempo, la promesa sale rechazada (nunca una excepción síncrona que un `.catch()` no vería).
  const inTx = async <T>(fn: (tx: RuntimeDb) => Promise<T>): Promise<T> => {
    const ms = budget(c);
    return root.$transaction((tx) => fn(boundedTx(tx, c)), { maxWait: ms, timeout: ms });
  };
  return {
    $queryRawUnsafe: <T>(query: string, ...values: unknown[]) => inTx((tx) => tx.$queryRawUnsafe<T>(query, ...values)),
    $executeRawUnsafe: (query: string, ...values: unknown[]) => inTx((tx) => tx.$executeRawUnsafe(query, ...values)),
    $transaction: <T>(fn: (tx: RuntimeDb) => Promise<T>) => inTx(fn),
  };
}
