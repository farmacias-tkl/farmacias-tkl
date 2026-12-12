-- Gate · Agente IA: evaluación offline · 2026-12-12
--
-- PENDIENTE DE APLICAR. No correr sin el OK de Dirección/Supervisión. Antes, crear
-- una branch de respaldo en Neon.
--
-- Va DESPUÉS del gate 2026-12-12-agente-ia-probar.sql (la columna "source").
--
-- Generado sin conexión a ninguna base con:
--   npx prisma migrate diff \
--     --from-schema-datamodel <schema.prisma de daff81d> \
--     --to-schema-datamodel prisma/schema.prisma --script
--
-- Solo aditivo. Crea TRES tablas nuevas y agrega UNA columna que admite vacío y UN
-- índice a AgentModelCall. No borra, no renombra, no cambia tipos y no modifica
-- ninguna fila. Las únicas claves foráneas son entre las tablas nuevas.
--
--   AgentEvalRun   una corrida de evaluación: tipo, estado, huellas del filtro, del
--                  conocimiento y de las instrucciones del modelo, muestra, ventana,
--                  semana reservada, semilla, tope de gasto y lo gastado.
--   AgentEvalCase  una conversación de la corrida: grupo, hora del corte, estado,
--                  el texto YA FILTRADO (se vacía a los 30 días de cerrada la
--                  corrida), lo que escribió el modelo (también se vacía) y la
--                  decisión en códigos.
--   AgentEvalMark  lo que marcó una persona: valores de listas cerradas, sin texto
--                  libre. Una por caso y lectura (primera, segunda, resolución).
--   AgentModelCall.evalRunId  qué corrida hizo la llamada. NULL: no es de una
--                  evaluación.
--
-- Las conversaciones se referencian por su identificador, SIN clave foránea: estas
-- tablas no tocan Conversation, ConversationMessage ni Customer.
--
-- Orden: aplicar ANTES de usar la pantalla de evaluación. Sin el gate, la pantalla
-- avisa que falta aplicarlo. El resto de la plataforma no lee nada de esto.
--
-- Comprobación después de aplicar (solo lectura; tienen que dar 0):
--   SELECT count(*) FROM "AgentEvalRun";
--   SELECT count(*) FROM "AgentModelCall" WHERE "evalRunId" IS NOT NULL;
--
-- Vuelta atrás (ya sin el código que las usa desplegado). Borra las corridas de
-- evaluación y sus marcas; no borra ninguna llamada del registro de consumo:
--   BEGIN;
--   DROP TABLE "AgentEvalMark";
--   DROP TABLE "AgentEvalCase";
--   DROP TABLE "AgentEvalRun";
--   DROP INDEX "AgentModelCall_evalRunId_idx";
--   ALTER TABLE "AgentModelCall" DROP COLUMN "evalRunId";
--   COMMIT;

BEGIN;

-- AlterTable
ALTER TABLE "AgentModelCall" ADD COLUMN     "evalRunId" TEXT;

-- CreateTable
CREATE TABLE "AgentEvalRun" (
    "id" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "openSlot" TEXT,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "filterFingerprint" TEXT NOT NULL,
    "insurersFingerprint" TEXT NOT NULL,
    "knowledgeVersion" INTEGER NOT NULL,
    "modelFingerprint" TEXT NOT NULL,
    "sampleRequested" INTEGER NOT NULL,
    "sampleSize" INTEGER NOT NULL,
    "quotas" JSONB NOT NULL,
    "windowFrom" TIMESTAMP(3) NOT NULL,
    "windowTo" TIMESTAMP(3) NOT NULL,
    "reservedFrom" TIMESTAMP(3) NOT NULL,
    "reservedTo" TIMESTAMP(3) NOT NULL,
    "seed" TEXT NOT NULL,
    "capMicroUsd" INTEGER NOT NULL,
    "spentMicroUsd" INTEGER NOT NULL DEFAULT 0,
    "reservedMicroUsd" INTEGER NOT NULL DEFAULT 0,
    "batchUntil" TIMESTAMP(3),
    "startedByUserId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedByUserId" TEXT,
    "closedAt" TIMESTAMP(3),
    "stopReason" TEXT,
    "textPurgedAt" TIMESTAMP(3),

    CONSTRAINT "AgentEvalRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentEvalCase" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "conversationId" TEXT NOT NULL,
    "group" TEXT NOT NULL,
    "cutAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "takenAt" TIMESTAMP(3),
    "text" JSONB,
    "frame" JSONB NOT NULL,
    "output" JSONB,
    "decision" JSONB,

    CONSTRAINT "AgentEvalCase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentEvalMark" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "reading" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expected" JSONB NOT NULL,
    "judgement" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "judgedAt" TIMESTAMP(3),

    CONSTRAINT "AgentEvalMark_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentEvalRun_number_key" ON "AgentEvalRun"("number");

-- CreateIndex
CREATE UNIQUE INDEX "AgentEvalRun_openSlot_key" ON "AgentEvalRun"("openSlot");

-- CreateIndex
CREATE UNIQUE INDEX "AgentEvalCase_conversationId_key" ON "AgentEvalCase"("conversationId");

-- CreateIndex
CREATE INDEX "AgentEvalCase_runId_status_idx" ON "AgentEvalCase"("runId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "AgentEvalCase_runId_position_key" ON "AgentEvalCase"("runId", "position");

-- CreateIndex
CREATE INDEX "AgentEvalMark_userId_idx" ON "AgentEvalMark"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "AgentEvalMark_caseId_reading_key" ON "AgentEvalMark"("caseId", "reading");

-- CreateIndex
CREATE INDEX "AgentModelCall_evalRunId_idx" ON "AgentModelCall"("evalRunId");

-- AddForeignKey
ALTER TABLE "AgentEvalCase" ADD CONSTRAINT "AgentEvalCase_runId_fkey" FOREIGN KEY ("runId") REFERENCES "AgentEvalRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentEvalMark" ADD CONSTRAINT "AgentEvalMark_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "AgentEvalCase"("id") ON DELETE CASCADE ON UPDATE CASCADE;


COMMIT;
