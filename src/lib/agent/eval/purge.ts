/**
 * Evaluación offline: el borrado del texto.
 *
 * El texto filtrado de las conversaciones y lo que escribió el modelo se vacían a los 30 días
 * de cerrada o detenida la corrida, y enseguida al descartarla. Quedan la decisión en códigos,
 * las marcas y el informe.
 *
 * Corre con la tarea diaria de la prueba de fuga (leak-test/scheduled-purge.ts) y cada vez que
 * alguien entra a la pantalla de evaluación. Y aunque el borrado se atrase, el texto vencido no
 * se muestra: la lectura corta a los 30 días por su cuenta (textVisible).
 */
import { Prisma, type PrismaClient } from "@prisma/client";

export const TEXT_RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;
export const retentionCutoff = (now: Date) => new Date(now.getTime() - TEXT_RETENTION_DAYS * DAY_MS);
export const textExpiresAt = (closedAt: Date) => new Date(closedAt.getTime() + TEXT_RETENTION_DAYS * DAY_MS);

/** ¿Se puede mostrar el texto de esa corrida? */
export const textVisible = (run: { textPurgedAt: Date | null; closedAt: Date | null; status: string }, now: Date): boolean =>
  run.textPurgedAt === null && run.status !== "DISCARDED" && (run.closedAt === null || textExpiresAt(run.closedAt).getTime() > now.getTime());

/** Las corridas vencidas que todavía tienen texto. */
export const expiredWithText = (now: Date) => ({ textPurgedAt: null, status: { in: ["CLOSED", "STOPPED", "DISCARDED"] }, closedAt: { lte: retentionCutoff(now) } });

/** Vacía el texto de los casos de una corrida. Dentro de la transacción de quien llama. */
export async function purgeRunTextTx(tx: Prisma.TransactionClient, runId: string): Promise<void> {
  await tx.agentEvalCase.updateMany({ where: { runId }, data: { text: Prisma.DbNull, output: Prisma.DbNull } });
}

/** Vacía el texto de las corridas vencidas. Devuelve cuántas vació. Se puede llamar las veces que sea. */
export async function purgeExpiredEvalText(prisma: PrismaClient, now: Date): Promise<number> {
  const expired = await prisma.agentEvalRun.findMany({ where: expiredWithText(now), select: { id: true } });
  let purged = 0;
  for (const run of expired) {
    purged += await prisma.$transaction(async (tx) => {
      const taken = await tx.agentEvalRun.updateMany({ where: { ...expiredWithText(now), id: run.id }, data: { textPurgedAt: now } });
      if (taken.count !== 1) return 0;
      await purgeRunTextTx(tx, run.id);
      return 1;
    });
  }
  return purged;
}

/** Las tablas de la evaluación todavía no existen: falta aplicar el cambio de base. */
export const isGateMissing = (e: unknown) => typeof e === "object" && e !== null && ["P2021", "P2022"].includes(String((e as { code?: unknown }).code));
const errorKind = (e: unknown) => (e instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(e.name) ? e.name : "error");

/**
 * El borrado, para la tarea diaria y para cuando alguien entra a la pantalla. `false`: no se
 * pudo confirmar que no quede texto vencido. Sin las tablas no hay nada que borrar. Al registro
 * va solo el tipo de error.
 */
export async function purgeEvalTextSafely(prisma: PrismaClient, now: Date): Promise<boolean> {
  try {
    await purgeExpiredEvalText(prisma, now);
    return (await prisma.agentEvalRun.count({ where: expiredWithText(now) })) === 0;
  } catch (e) {
    if (isGateMissing(e)) return true;
    console.error("[call-center/agent/eval/purge]", errorKind(e));
    return false;
  }
}
