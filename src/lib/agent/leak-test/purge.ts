/**
 * Prueba de fuga: el borrado del texto filtrado.
 *
 * El texto filtrado de una corrida se vacía a los 30 días de cerrada la revisión. Quedan las
 * cantidades, las marcas y el resultado.
 *
 * En este proyecto no hay un programador de tareas del que colgar el borrado, así que corre
 * cada vez que alguien entra a la bandeja del Call Center (cualquier persona con acceso: es
 * la pantalla que se abre todos los días), al entrar a la prueba de fuga y al armar una
 * corrida. Hasta que eso pasa, el texto vencido sigue guardado, pero no se muestra: la lectura
 * corta a los 30 días por su cuenta (service.ts). Si nadie entra a la bandeja, el borrado se
 * atrasa: un borrado al día exacto, pase lo que pase, necesita una tarea programada.
 *
 * Va en un archivo aparte para que la bandeja lo pueda llamar sin traer el resto de la prueba.
 */
import type { PrismaClient } from "@prisma/client";
import { leakTestWritesAllowed } from "./access";

/** Cuántos días después de cerrada la revisión se vacía el texto filtrado. */
export const TEXT_RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;

/** Una corrida cerrada en esta fecha o antes ya venció. */
export const retentionCutoff = (now: Date) => new Date(now.getTime() - TEXT_RETENTION_DAYS * DAY_MS);
/** Cuándo vence el texto de una corrida cerrada en esa fecha. */
export const textExpiresAt = (closedAt: Date) => new Date(closedAt.getTime() + TEXT_RETENTION_DAYS * DAY_MS);

/**
 * Vacía el texto filtrado de las corridas cerradas hace 30 días o más. Devuelve cuántas
 * corridas vació. Se puede llamar las veces que sea.
 */
export async function purgeExpiredLeakTestText(prisma: PrismaClient, now: Date): Promise<number> {
  const expired = await prisma.agentLeakTestRun.findMany({
    where: { textPurgedAt: null, status: "CLOSED", closedAt: { lte: retentionCutoff(now) } },
    select: { id: true },
  });
  let purged = 0;
  for (const run of expired) {
    const [, marked] = await prisma.$transaction([
      prisma.agentLeakTestConversation.updateMany({ where: { runId: run.id }, data: { messages: [] } }),
      prisma.agentLeakTestRun.updateMany({ where: { id: run.id, textPurgedAt: null }, data: { textPurgedAt: now } }),
    ]);
    purged += marked.count;
  }
  return purged;
}

/**
 * El borrado, para llamar al entrar a una pantalla. Solo desde donde se puede escribir (una
 * versión de prueba no toca nada), y si falla no deja caer la pantalla: queda un aviso sin
 * contenido, y el texto vencido igual no se muestra.
 */
export async function purgeOnVisit(prisma: PrismaClient, now: Date, env: { VERCEL_ENV?: string; DATABASE_URL?: string }): Promise<void> {
  if (!leakTestWritesAllowed(env)) return;
  try { await purgeExpiredLeakTestText(prisma, now); }
  catch (e) { console.error("[call-center/agent/leak-test/purge]", e instanceof Error ? e.name : "error"); }
}
