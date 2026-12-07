/**
 * Quién puede ver y cargar el conocimiento del agente, y dónde se puede guardar.
 *
 * La autorización NO se apoya en el rol que trae la sesión: en cada pedido se vuelve a leer
 * al usuario de la base. Una sesión abierta antes de una baja o de un cambio de rol no alcanza.
 */
import type { PrismaClient } from "@prisma/client";
import { canManageAgentKnowledge } from "../../permissions";

export type KnowledgeAccess = { status: 200; userId: string } | { status: 401 } | { status: 403 };

export async function knowledgeAccess(prisma: PrismaClient, sessionUserId: string | null | undefined): Promise<KnowledgeAccess> {
  if (!sessionUserId) return { status: 401 };
  const user = await prisma.user.findUnique({ where: { id: sessionUserId }, select: { id: true, active: true, role: true } });
  if (!user || !user.active) return { status: 401 };
  if (!canManageAgentKnowledge(user)) return { status: 403 };
  return { status: 200, userId: user.id };
}

/**
 * ¿Este despliegue puede guardar versiones del conocimiento?
 *
 * Los despliegues de prueba de Vercel usan la misma base que producción: desde uno de ellos no
 * se guarda. En Vercel, solo producción. Fuera de Vercel, solo contra una base local.
 */
export function knowledgeWritesAllowed(env: { VERCEL_ENV?: string; DATABASE_URL?: string }): boolean {
  if (env.VERCEL_ENV !== undefined && env.VERCEL_ENV !== "") return env.VERCEL_ENV === "production";
  try {
    return ["localhost", "127.0.0.1"].includes(new URL(env.DATABASE_URL ?? "").hostname);
  } catch {
    return false;
  }
}
