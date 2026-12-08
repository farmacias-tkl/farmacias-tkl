/**
 * Quién puede armar y revisar la prueba de fuga, y desde dónde.
 *
 * La autorización NO se apoya en el rol que trae la sesión: en cada pedido se vuelve a leer al
 * usuario de la base. Una sesión abierta antes de una baja o de un cambio de rol no alcanza.
 */
import type { PrismaClient } from "@prisma/client";
import { canDoLeakTestFirstReview, canReviewAgentLeakTest } from "../../permissions";
import { knowledgeWritesAllowed } from "../knowledge/access";

/** `firstReview`: puede hacer la primera revisión de una conversación (Supervisión). */
export type LeakTestAccess = { status: 200; userId: string; firstReview: boolean } | { status: 401 } | { status: 403 };

export async function leakTestAccess(prisma: PrismaClient, sessionUserId: string | null | undefined): Promise<LeakTestAccess> {
  if (!sessionUserId) return { status: 401 };
  const user = await prisma.user.findUnique({ where: { id: sessionUserId }, select: { id: true, active: true, role: true } });
  if (!user || !user.active) return { status: 401 };
  if (!canReviewAgentLeakTest(user)) return { status: 403 };
  return { status: 200, userId: user.id, firstReview: canDoLeakTestFirstReview(user) };
}

/**
 * ¿Desde este despliegue se puede armar y revisar?
 *
 * Las versiones de prueba de Vercel usan la misma base que producción y pueden traer otro
 * código de filtro: desde ahí no se arma ni se revisa nada. Mismo criterio que el conocimiento:
 * en Vercel, solo producción; fuera de Vercel, solo contra una base local.
 */
export function leakTestWritesAllowed(env: { VERCEL_ENV?: string; DATABASE_URL?: string }): boolean {
  return knowledgeWritesAllowed(env);
}
