/**
 * Versiones del documento de conocimiento del agente.
 *
 * Guardar NUNCA edita ni borra: crea la versión siguiente. La vigente es la de número más
 * alto. Volver a una versión anterior también crea una versión nueva, con el contenido de
 * la vieja.
 *
 * Cada confirmación es una operación con identidad propia: la base (la versión contra la que
 * se hizo la vista previa), la huella del contenido y el origen (una importación, o una
 * vuelta a la versión N). Siempre intenta crear exactamente `base + 1`.
 *
 * La autorización la aplica quien llama. Acá no se lee la sesión. Ningún mensaje de error ni
 * registro de auditoría lleva contenido del documento.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  KNOWLEDGE_SCHEMA_VERSION, SECTION_NAMES, buildDocument, contentHash, contentOf, diffContent,
  parseKnowledgeContent, parseKnowledgeDocument,
  type KnowledgeContent, type KnowledgeDocument, type SectionName,
} from "./schema";

export const KNOWLEDGE_AUDIT_ACTION = "AGENT_KNOWLEDGE_VERSION_CONFIRMED";
export const KNOWLEDGE_AUDIT_ENTITY = "AgentKnowledgeVersion";

/** El documento guardado no valida. No se usa: el agente no responde con un conocimiento roto. */
export class KnowledgeInvalidError extends Error {
  constructor(number: number, problems: number) {
    super(`El conocimiento guardado en la versión ${number} no es válido (${problems} problemas)`);
    this.name = "KnowledgeInvalidError";
  }
}

export interface KnowledgeVersion {
  number: number;
  contentHash: string;
  createdAt: Date;
  document: KnowledgeDocument;
}

export interface KnowledgeVersionInfo {
  number: number;
  contentHash: string;
  baseNumber: number | null;
  restoredFromNumber: number | null;
  createdByUserId: string;
  createdAt: Date;
}

export type ConfirmResult =
  /** `created: false` = esta misma operación ya se había hecho; se devuelve aquel resultado. */
  | { ok: true; number: number; created: boolean }
  | { ok: false; code: "invalid"; errors: string[] }
  /** El contenido no es el de la vista previa. */
  | { ok: false; code: "hash_mismatch" }
  /** Alguien guardó otra versión: hay que revisar la vista previa de nuevo. */
  | { ok: false; code: "conflict"; currentNumber: number | null }
  | { ok: false; code: "no_changes" }
  | { ok: false; code: "not_found" };

type Row = { number: number; schemaVersion: number; contentHash: string; createdAt: Date; data: Prisma.JsonValue };
const ROW = { number: true, schemaVersion: true, contentHash: true, createdAt: true, data: true } as const;

/**
 * Lee una fila y comprueba que sea coherente: el formato que declara, el documento, las
 * versiones de carga y la huella guardada contra la que da su contenido. Una fila tocada a
 * mano que no cierre no se usa.
 */
function toVersion(row: Row): KnowledgeVersion {
  if (row.schemaVersion !== KNOWLEDGE_SCHEMA_VERSION) throw new KnowledgeInvalidError(row.number, 1);
  const parsed = parseKnowledgeDocument(row.data, row.number);
  if (!parsed.ok) throw new KnowledgeInvalidError(row.number, parsed.errors.length);
  if (contentHash(contentOf(parsed.document)) !== row.contentHash) throw new KnowledgeInvalidError(row.number, 1);
  return { number: row.number, contentHash: row.contentHash, createdAt: row.createdAt, document: parsed.document };
}

/** La versión vigente: la de número más alto. `null` si todavía no hay ninguna. */
export async function loadCurrentKnowledge(prisma: PrismaClient): Promise<KnowledgeVersion | null> {
  const row = await prisma.agentKnowledgeVersion.findFirst({ orderBy: { number: "desc" }, select: ROW });
  return row ? toVersion(row) : null;
}

export async function loadKnowledgeVersion(prisma: PrismaClient, number: number): Promise<KnowledgeVersion | null> {
  const row = await prisma.agentKnowledgeVersion.findUnique({ where: { number }, select: ROW });
  return row ? toVersion(row) : null;
}

/** Historial, de la más nueva a la más vieja. Sin el contenido. */
export async function listKnowledgeVersions(prisma: PrismaClient): Promise<KnowledgeVersionInfo[]> {
  return prisma.agentKnowledgeVersion.findMany({
    orderBy: { number: "desc" },
    select: { number: true, contentHash: true, baseNumber: true, restoredFromNumber: true, createdByUserId: true, createdAt: true },
  });
}

interface Operation {
  actorUserId: string;
  baseNumber: number | null;
  content: KnowledgeContent;
  hash: string;
  restoredFromNumber: number | null;
}

/**
 * ¿La fila `base + 1` es el resultado de esta misma operación? Misma base, misma huella y
 * mismo origen. Antes de responder que sí se valida esa fila: no se informa como hecha una
 * versión que después no se puede leer.
 */
async function sameOperationAlreadyDone(prisma: PrismaClient, op: Operation, target: number): Promise<boolean> {
  const existing = await prisma.agentKnowledgeVersion.findUnique({
    where: { number: target },
    select: { ...ROW, baseNumber: true, restoredFromNumber: true },
  });
  const same = existing !== null
    && existing.contentHash === op.hash
    && existing.baseNumber === op.baseNumber
    && existing.restoredFromNumber === op.restoredFromNumber;
  if (same) toVersion(existing);
  return same;
}

/** La versión de origen de una vuelta atrás cambió desde que se leyó. */
class RestoreSourceChanged extends Error {}

function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
}

/**
 * Orden de las decisiones, el mismo para importar y para volver atrás:
 *  1. ¿Ya existe `base + 1` con la misma base, la misma huella y el mismo origen? Esta
 *     operación ya se hizo: se devuelve aquel resultado. Vale aunque después haya versiones
 *     más nuevas.
 *  2. ¿La base sigue siendo la vigente? Si no, conflicto.
 *  3. ¿Es una importación con el mismo contenido que el vigente, o una vuelta a la propia
 *     vigente? Sin cambios: no se crea nada.
 *  4. Se crea `base + 1`, con su registro de auditoría en la misma transacción.
 * Si dos confirmaciones llegan a la vez al punto 4, `number` único deja pasar a una sola. La
 * que pierde vuelve al punto 1: si la que ganó era la misma operación, devuelve su resultado.
 */
async function runOperation(prisma: PrismaClient, op: Operation): Promise<ConfirmResult> {
  const target = (op.baseNumber ?? 0) + 1;

  // La vigente se lee ANTES de mirar si la operación ya se hizo. Al revés, otra confirmación
  // idéntica podría terminar entre las dos lecturas, y esta vería una base vieja sin haber
  // visto la fila que la explica: daría un conflicto falso. En este orden, todo lo que vio la
  // primera lectura también lo ve la segunda.
  const current = await prisma.agentKnowledgeVersion.findFirst({ orderBy: { number: "desc" }, select: ROW });
  if (await sameOperationAlreadyDone(prisma, op, target)) return { ok: true, number: target, created: false };

  const currentNumber = current?.number ?? null;
  if (currentNumber !== op.baseNumber) return { ok: false, code: "conflict", currentNumber };
  // La vigente se valida antes de apoyar cualquier respuesta en ella.
  const base = current ? toVersion(current).document : null;
  // "Sin cambios" vale para una importación, y para volver a la versión que ya es la vigente.
  // Volver a una versión anterior siempre queda registrado, aunque el contenido sea el mismo.
  const sameContent = current !== null && current.contentHash === op.hash;
  if (sameContent && (op.restoredFromNumber === null || op.restoredFromNumber === current.number)) return { ok: false, code: "no_changes" };

  const document = buildDocument(op.content, base, target);
  const diff = diffContent(base, op.content);
  const count = (pick: (s: SectionName) => number) => Object.fromEntries(SECTION_NAMES.map((s) => [s, pick(s)]));

  try {
    await prisma.$transaction(async (tx) => {
      if (op.restoredFromNumber !== null) {
        // La fila de origen se bloquea y se vuelve a mirar acá adentro: si una corrección del
        // historial la cambió después de leerla, no se restaura la copia anterior.
        const source = await tx.$queryRaw<Array<{ contentHash: string }>>(Prisma.sql`
          SELECT "contentHash" FROM "AgentKnowledgeVersion" WHERE "number" = ${op.restoredFromNumber} FOR SHARE
        `);
        if (source.length !== 1 || source[0].contentHash !== op.hash) throw new RestoreSourceChanged();
      }
      const row = await tx.agentKnowledgeVersion.create({
        data: {
          number: target,
          schemaVersion: KNOWLEDGE_SCHEMA_VERSION,
          data: document as unknown as Prisma.InputJsonValue,
          contentHash: op.hash,
          baseNumber: op.baseNumber,
          restoredFromNumber: op.restoredFromNumber,
          createdByUserId: op.actorUserId,
        },
        select: { id: true },
      });
      // Solo números: cantidades por sección. El contenido y las claves no se copian.
      await tx.auditLog.create({
        data: {
          userId: op.actorUserId,
          action: KNOWLEDGE_AUDIT_ACTION,
          entity: KNOWLEDGE_AUDIT_ENTITY,
          entityId: row.id,
          detail: {
            number: target,
            baseNumber: op.baseNumber,
            origin: op.restoredFromNumber === null ? "import" : "restore",
            restoredFromNumber: op.restoredFromNumber,
            entries: count((s) => op.content[s].length),
            diff: Object.fromEntries(SECTION_NAMES.map((s) => [s, {
              added: diff[s].added.length, changed: diff[s].changed.length, removed: diff[s].removed.length,
            }])),
          },
        },
      });
    });
  } catch (e) {
    if (e instanceof RestoreSourceChanged) return { ok: false, code: "hash_mismatch" };
    if (!isUniqueViolation(e)) throw e;
    // Otra confirmación creó ese número primero. Se relee la fila que ganó. Si ese número no
    // existe, la colisión fue otra cosa y no es una carrera: el error sigue su camino.
    const taken = await prisma.agentKnowledgeVersion.findUnique({ where: { number: target }, select: { number: true } });
    if (!taken) throw e;
    if (await sameOperationAlreadyDone(prisma, op, target)) return { ok: true, number: target, created: false };
    const winner = await prisma.agentKnowledgeVersion.findFirst({ orderBy: { number: "desc" }, select: { number: true } });
    return { ok: false, code: "conflict", currentNumber: winner?.number ?? null };
  }

  return { ok: true, number: target, created: true };
}

/**
 * Confirma una importación. `expectedHash` es la huella que devolvió la vista previa: si el
 * contenido que llega no es ese, no se guarda.
 */
export async function confirmKnowledgeVersion(
  prisma: PrismaClient,
  input: { actorUserId: string; baseNumber: number | null; expectedHash: string; content: unknown },
): Promise<ConfirmResult> {
  const parsed = parseKnowledgeContent(input.content);
  if (!parsed.ok) return { ok: false, code: "invalid", errors: parsed.errors };
  const hash = contentHash(parsed.content);
  if (hash !== input.expectedHash) return { ok: false, code: "hash_mismatch" };
  return runOperation(prisma, {
    actorUserId: input.actorUserId, baseNumber: input.baseNumber, content: parsed.content, hash, restoredFromNumber: null,
  });
}

/**
 * Vuelve a una versión anterior: crea una versión nueva con aquel contenido. `expectedHash`
 * es la huella de esa versión tal como se mostró al pedir la vuelta atrás: si la fila cambió
 * desde entonces, no se restaura.
 *
 * Queda registrado aunque el contenido sea el mismo que el vigente. Solo volver a la versión
 * que ya es la vigente responde "sin cambios".
 */
export async function restoreKnowledgeVersion(
  prisma: PrismaClient,
  input: { actorUserId: string; baseNumber: number; fromNumber: number; expectedHash: string },
): Promise<ConfirmResult> {
  const from = await loadKnowledgeVersion(prisma, input.fromNumber);
  if (!from) return { ok: false, code: "not_found" };
  if (from.contentHash !== input.expectedHash) return { ok: false, code: "hash_mismatch" };
  const content = contentOf(from.document);
  // Lo que se vuelve a poner en uso pasa las reglas de hoy, aunque cuando se guardó no existieran.
  const valid = parseKnowledgeContent(content);
  if (!valid.ok) return { ok: false, code: "invalid", errors: valid.errors };
  return runOperation(prisma, {
    actorUserId: input.actorUserId, baseNumber: input.baseNumber, content, hash: from.contentHash, restoredFromNumber: input.fromNumber,
  });
}
