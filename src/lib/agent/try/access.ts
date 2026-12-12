/**
 * Quién puede usar el chat de prueba del agente.
 *
 * La autorización NO se apoya en el rol que trae la sesión: en cada pedido se vuelve a leer al
 * usuario de la base. Una sesión abierta antes de una baja o de un cambio de rol no alcanza.
 */
import type { PrismaClient } from "@prisma/client";
import { canTryAgent } from "../../permissions";

export type TryAccess = { status: 200; userId: string } | { status: 401 } | { status: 403 };

export async function tryAccess(prisma: PrismaClient, sessionUserId: string | null | undefined): Promise<TryAccess> {
  if (!sessionUserId) return { status: 401 };
  const user = await prisma.user.findUnique({ where: { id: sessionUserId }, select: { id: true, active: true, role: true } });
  if (!user || !user.active) return { status: 401 };
  if (!canTryAgent(user)) return { status: 403 };
  return { status: 200, userId: user.id };
}
