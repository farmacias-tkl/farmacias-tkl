/**
 * Prueba de fuga: el borrado diario del texto filtrado, pedido por una tarea programada.
 *
 * Es el núcleo de POST /api/sync/leak-test-purge (la ruta es un envoltorio fino). La llama una
 * vez por día una tarea de GitHub Actions (.github/workflows/leak-test-purge.yml), sin sesión:
 * se autoriza con un secreto propio, AGENT_LEAK_TEST_PURGE_SECRET.
 *
 * Orden:
 *  1. Secreto sin cargar, de menos de 32 caracteres o con espacios, saltos de línea o letras
 *     que no viajan enteras en un encabezado → 503, sin tocar la base.
 *  2. Authorization: Bearer <secreto>, comparado en tiempo constante → si no coincide, 401 sin cuerpo.
 *  3. Si desde este despliegue no se puede escribir → 409, sin tocar la base. Es el criterio
 *     del resto de la prueba de fuga (access.ts): en Vercel, solo producción (una versión de
 *     prueba usa la misma base y desde ahí no se borra nada); fuera de Vercel, solo contra
 *     una base local.
 *  4. Vacía el texto de las corridas cerradas hace 30 días o más y comprueba que no quede
 *     ninguna vencida con texto → 200 con las cantidades. "ok" quiere decir eso: no queda
 *     texto vencido, lo haya borrado este pedido, uno anterior o alguien entrando a la bandeja.
 *     Entre las cantidades va cuántas corridas llevan abiertas más de 7 días: con una, la
 *     tarea queda en rojo aunque el borrado esté hecho.
 *  5. Si algo falla, o queda una vencida con texto → 500 sin detalle. Al registro va solo el
 *     tipo de error. Un 500 no dice que no se borró nada: dice que no se pudo confirmar.
 *
 * La respuesta lleva solo el estado y cantidades. Nunca un identificador, un texto ni un
 * mensaje de error. El secreto y el encabezado no se escriben en ningún lado.
 */
import type { PrismaClient } from "@prisma/client";
import { isUsableSecret, verifyBearer } from "../../sync/bearer-auth";
import { leakTestWritesAllowed } from "./access";
import { errorKind, expiredOpenWithText, expiredWithText, purgeExpiredLeakTestText } from "./purge";

/** La variable con el secreto de esta tarea. No se comparte con ninguna otra. */
export const PURGE_SECRET_ENV = "AGENT_LEAK_TEST_PURGE_SECRET";

/**
 * Una corrida en revisión guarda sus conversaciones hasta que se cierre o se descarte. Si lleva
 * abierta más de estos días, la tarea diaria queda en rojo para que alguien la cierre.
 */
export const STALE_OPEN_RUN_DAYS = 7;

/** Letras, números y signos comunes, sin espacios: lo que da un generador y viaja entero en un encabezado. */
const ONE_HEADER_VALUE = /^[\x21-\x7E]+$/;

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
  if (!isUsableSecret(secret) || !ONE_HEADER_VALUE.test(secret)) return { status: 503, body: { status: "unavailable" } };
  if (!verifyBearer(req.authorization, secret)) return { status: 401, body: null };
  if (!leakTestWritesAllowed({ VERCEL_ENV: deps.env.VERCEL_ENV, DATABASE_URL: deps.env.DATABASE_URL })) return { status: 409, body: { status: "not_production" } };

  try {
    const prisma = await deps.getPrisma();
    const now = deps.now ? deps.now() : new Date();
    const purgedRuns = await purgeExpiredLeakTestText(prisma, now);
    // Lo que importa no es cuántas vació este pedido sino que no quede ninguna vencida con texto.
    const stillExpired = await prisma.agentLeakTestRun.count({ where: expiredWithText(now) }) + await prisma.agentLeakTestRun.count({ where: expiredOpenWithText(now) });
    if (stillExpired > 0) {
      console.error("[sync/leak-test-purge]", "incomplete");
      return { status: 500, body: { status: "error" } };
    }
    // Lo que sigue guardado: corridas cerradas que todavía no cumplieron los 30 días, y corridas
    // en revisión (su texto se guarda hasta que se cierren o se descarten, y como mucho 30 días desde la captura).
    const staleBefore = new Date(now.getTime() - STALE_OPEN_RUN_DAYS * 24 * 60 * 60 * 1000);
    const [closedRunsWithText, openRuns, staleOpenRuns] = await Promise.all([
      prisma.agentLeakTestRun.count({ where: { status: "CLOSED", textPurgedAt: null } }),
      prisma.agentLeakTestRun.count({ where: { status: "REVIEW" } }),
      prisma.agentLeakTestRun.count({ where: { status: "REVIEW", startedAt: { lt: staleBefore } } }),
    ]);
    return { status: 200, body: { status: "ok", purgedRuns, closedRunsWithText, openRuns, staleOpenRuns } };
  } catch (e) {
    const kind = errorKind(e);
    console.error("[sync/leak-test-purge]", kind);
    return { status: 500, body: { status: "error" } };
  }
}
