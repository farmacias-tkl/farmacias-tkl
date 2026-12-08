/**
 * Prueba de fuga: el borrado diario del texto filtrado, pedido por una tarea programada.
 *
 * Es el núcleo de POST /api/sync/leak-test-purge (la ruta es un envoltorio fino). La llama una
 * vez por día una tarea de GitHub Actions (.github/workflows/leak-test-purge.yml), sin sesión:
 * se autoriza con un secreto propio, AGENT_LEAK_TEST_PURGE_SECRET.
 *
 * Orden:
 *  1. Secreto sin cargar o de menos de 32 caracteres → 503, sin tocar la base.
 *  2. Authorization: Bearer <secreto>, comparado en tiempo constante → si no coincide, 401 sin cuerpo.
 *  3. Si no es producción → 409, sin tocar la base. Una versión de prueba de Vercel usa la
 *     misma base: desde ahí no se borra nada, igual que el resto de la prueba de fuga.
 *  4. Vacía el texto de las corridas cerradas hace 30 días o más → 200 con las cantidades.
 *  5. Si algo falla → 500 sin detalle. Al registro va solo el tipo de error.
 *
 * La respuesta lleva solo el estado y cantidades. Nunca un identificador, un texto ni un
 * mensaje de error. El secreto y el encabezado no se escriben en ningún lado.
 */
import type { PrismaClient } from "@prisma/client";
import { isUsableSecret, verifyBearer } from "../../sync/bearer-auth";
import { leakTestWritesAllowed } from "./access";
import { purgeExpiredLeakTestText } from "./purge";

/** La variable con el secreto de esta tarea. No se comparte con ninguna otra. */
export const PURGE_SECRET_ENV = "AGENT_LEAK_TEST_PURGE_SECRET";

export interface ScheduledPurgeResponse {
  status: number;
  /** null = sin cuerpo. */
  body: Record<string, string | number> | null;
}

export interface ScheduledPurgeDeps {
  env: Record<string, string | undefined>;
  /** Se pide recién cuando el pedido está autorizado: los caminos 503, 401 y 409 no cargan la base. */
  getPrisma: () => Promise<PrismaClient>;
  now?: () => Date;
}

export async function handleScheduledPurge(req: { authorization: string | null }, deps: ScheduledPurgeDeps): Promise<ScheduledPurgeResponse> {
  const secret = deps.env[PURGE_SECRET_ENV];
  if (!isUsableSecret(secret)) return { status: 503, body: { status: "unavailable" } };
  if (!verifyBearer(req.authorization, secret)) return { status: 401, body: null };
  if (!leakTestWritesAllowed({ VERCEL_ENV: deps.env.VERCEL_ENV, DATABASE_URL: deps.env.DATABASE_URL })) return { status: 409, body: { status: "not_production" } };

  try {
    const prisma = await deps.getPrisma();
    const purgedRuns = await purgeExpiredLeakTestText(prisma, deps.now ? deps.now() : new Date());
    // Lo que sigue guardado después del borrado: corridas cerradas que todavía no cumplieron los
    // 30 días, y corridas en revisión (su texto se guarda hasta que se cierren o se descarten).
    const [closedRunsWithText, openRuns] = await Promise.all([
      prisma.agentLeakTestRun.count({ where: { status: "CLOSED", textPurgedAt: null } }),
      prisma.agentLeakTestRun.count({ where: { status: "REVIEW" } }),
    ]);
    return { status: 200, body: { status: "ok", purgedRuns, closedRunsWithText, openRuns } };
  } catch (e) {
    console.error("[sync/leak-test-purge]", e instanceof Error ? e.name : "error");
    return { status: 500, body: { status: "error" } };
  }
}
