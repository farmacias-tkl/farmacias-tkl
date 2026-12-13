/**
 * Prueba de fuga: el borrado del texto filtrado.
 *
 * El texto filtrado de una corrida se vacía a los 30 días de cerrada la revisión. Quedan las
 * cantidades, las marcas y el resultado.
 *
 * Lo corre una tarea programada, una vez por día (scheduled-purge.ts y
 * .github/workflows/leak-test-purge.yml). Además, por si esa tarea falla o se atrasa, corre
 * cada vez que alguien entra a la bandeja del Call Center, al entrar a la prueba de fuga y al
 * armar una corrida. Y aunque el borrado se atrase, el texto vencido no se muestra: la lectura
 * corta a los 30 días por su cuenta (service.ts).
 *
 * Va en un archivo aparte para que la bandeja lo pueda llamar sin traer el resto de la prueba.
 */
import { errorCode, UNKNOWN_ERROR_CODE } from "../error-code";
import type { PrismaClient } from "@prisma/client";
import { leakTestWritesAllowed } from "./access";

/** Cuántos días después de cerrada la revisión se vacía el texto filtrado. */
export const TEXT_RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;

/** Una corrida cerrada en esta fecha o antes ya venció. */
export const retentionCutoff = (now: Date) => new Date(now.getTime() - TEXT_RETENTION_DAYS * DAY_MS);
/** Cuándo vence el texto de una corrida cerrada en esa fecha. */
export const textExpiresAt = (closedAt: Date) => new Date(closedAt.getTime() + TEXT_RETENTION_DAYS * DAY_MS);

/** Las corridas vencidas que todavía tienen texto: cerradas hace 30 días o más y sin vaciar. */
export const expiredWithText = (now: Date) => ({ textPurgedAt: null, status: "CLOSED", closedAt: { lte: retentionCutoff(now) } });
/**
 * Y las que siguen abiertas 30 días después de capturadas (revisión del 13/12): una corrida en
 * revisión que nadie cierra no guarda el texto para siempre. El plazo cuenta desde la captura.
 */
export const expiredOpenWithText = (now: Date) => ({ textPurgedAt: null, status: "REVIEW", startedAt: { lte: retentionCutoff(now) } });
/** Cuándo vence el texto de una corrida que sigue abierta, capturada en esa fecha. */
export const openTextExpiresAt = (startedAt: Date) => new Date(startedAt.getTime() + TEXT_RETENTION_DAYS * DAY_MS);

/**
 * Vacía el texto filtrado de las corridas cerradas hace 30 días o más, y el de las que siguen
 * abiertas 30 días después de capturadas. Devuelve cuántas
 * corridas vació. Se puede llamar las veces que sea.
 */
export async function purgeExpiredLeakTestText(prisma: PrismaClient, now: Date): Promise<number> {
  let purged = 0;
  for (const where of [expiredWithText(now), expiredOpenWithText(now)]) purged += await purgeMatching(prisma, where, now);
  return purged;
}

async function purgeMatching(prisma: PrismaClient, expiredWhere: ReturnType<typeof expiredWithText> | ReturnType<typeof expiredOpenWithText>, now: Date): Promise<number> {
  const expired = await prisma.agentLeakTestRun.findMany({ where: expiredWhere, select: { id: true } });
  let purged = 0;
  for (const run of expired) {
    // Primero se toma la corrida y recién después se vacía. Si otro borrado ya la tomó (la
    // tarea diaria y alguien entrando a la bandeja pueden elegir la misma), este espera, ve
    // que ya está y no vuelve a escribir sus conversaciones.
    purged += await prisma.$transaction(async (tx) => {
      const taken = await tx.agentLeakTestRun.updateMany({ where: { ...expiredWhere, id: run.id }, data: { textPurgedAt: now } });
      if (taken.count !== 1) return 0;
      await tx.agentLeakTestConversation.updateMany({ where: { runId: run.id }, data: { messages: [] } });
      return 1;
    });
  }
  return purged;
}

/**
 * El tipo de un error, para el registro. Va solo si es de la lista cerrada (error-code.ts): el
 * nombre de un error se puede cambiar, y un texto no va al registro.
 */
export function errorKind(e: unknown): string {
  const code = errorCode(e);
  return code === UNKNOWN_ERROR_CODE ? "error" : code;
}

/**
 * El borrado, para llamar al entrar a una pantalla. Solo desde donde se puede escribir (una
 * versión de prueba no toca nada), y si falla no deja caer la pantalla: queda un aviso sin
 * contenido, y el texto vencido igual no se muestra.
 */
export async function purgeOnVisit(prisma: PrismaClient, now: Date, env: { VERCEL_ENV?: string; DATABASE_URL?: string }): Promise<void> {
  if (!leakTestWritesAllowed(env)) return;
  try { await purgeExpiredLeakTestText(prisma, now); }
  catch (e) {
    const kind = errorKind(e);
    console.error("[call-center/agent/leak-test/purge]", kind);
  }
}
