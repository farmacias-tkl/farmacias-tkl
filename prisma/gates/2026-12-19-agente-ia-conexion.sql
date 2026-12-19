-- Gate · Agente IA: estado de conversación, decisiones, acciones y configuración · 2026-12-19
--
-- PENDIENTE DE APLICAR. No correr sin el OK de Dirección/Supervisión. Antes, crear
-- una branch de respaldo en Neon.
--
-- Las tablas y sus índices se generaron sin conexión a ninguna base con:
--   npx prisma migrate diff \
--     --from-schema-datamodel <schema.prisma de d05140d> \
--     --to-schema-datamodel prisma/schema.prisma --script
-- Lo que sigue a "FUERA DE PRISMA" está escrito a mano: Prisma no modela las
-- restricciones CHECK.
--
-- Solo aditivo. Crea 4 tablas, sus índices, 3 claves foráneas (una hacia
-- "Conversation", dos entre tablas nuevas) y 6 restricciones. No modifica, no lee
-- ni borra ninguna tabla existente; "Conversation" solo recibe la referencia. El
-- código desplegado no conoce estas tablas y sigue funcionando igual con el gate
-- aplicado o sin aplicar.
--
-- NINGUNA guarda el texto de un mensaje del cliente, su teléfono, su nombre ni
-- su dirección.
--
--   AgentConversationState  una fila por conversación: lo que el agente recuerda
--                           entre turnos y la cola de trabajo de esa conversación.
--   AgentTurn               cada decisión del agente. En modo sombra es lo único
--                           que queda.
--   AgentAction             lo que el agente publica en el canal. La base rechaza
--                           una fila en modo sombra, y una respuesta al cliente
--                           fuera del modo de respuestas.
--   AgentRuntimeConfig      la configuración del agente, con versiones. Vacía, el
--                           agente está apagado. El gate no carga ninguna fila.
--
-- Comprobación después de aplicar (solo lectura):
--   SELECT count(*) FROM "AgentConversationState";   -- 0
--   SELECT count(*) FROM "AgentTurn";                -- 0
--   SELECT count(*) FROM "AgentAction";              -- 0
--   SELECT count(*) FROM "AgentRuntimeConfig";       -- 0
--   SELECT count(*) FROM pg_constraint WHERE conname LIKE 'Agent%_check';  -- 6
--
-- Vuelta atrás (borra las tablas nuevas y lo registrado en ellas; nada más):
--   BEGIN;
--   DROP TABLE "AgentAction", "AgentTurn", "AgentConversationState", "AgentRuntimeConfig";
--   COMMIT;

BEGIN;

-- CreateTable
CREATE TABLE "AgentConversationState" (
    "conversationId" TEXT NOT NULL,
    "inboxId" TEXT,
    "segmentStartAt" TIMESTAMP(3),
    "stored" JSONB,
    "lastTriggerMessageId" TEXT,
    "dirtySeq" INTEGER NOT NULL DEFAULT 0,
    "doneSeq" INTEGER NOT NULL DEFAULT 0,
    "leaseToken" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "failures" INTEGER NOT NULL DEFAULT 0,
    "attemptMessageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentConversationState_pkey" PRIMARY KEY ("conversationId")
);

-- CreateTable
CREATE TABLE "AgentTurn" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "triggerMessageId" TEXT NOT NULL,
    "segmentStartAt" TIMESTAMP(3),
    "mode" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "action" TEXT,
    "reason" TEXT,
    "gate" INTEGER,
    "topic" TEXT,
    "template" TEXT,
    "needsHuman" BOOLEAN NOT NULL DEFAULT false,
    "priority" BOOLEAN NOT NULL DEFAULT false,
    "text" TEXT,
    "note" TEXT,
    "decision" JSONB,
    "checkAction" TEXT,
    "checkReason" TEXT,
    "redecided" TEXT,
    "agentVersion" TEXT,
    "knowledgeVersion" INTEGER,
    "config" JSONB,
    "failure" TEXT,
    "unrecordedCalls" INTEGER NOT NULL DEFAULT 0,
    "ms" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "AgentTurn_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentAction" (
    "id" TEXT NOT NULL,
    "turnId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "providerMessageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentAction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentRuntimeConfig" (
    "number" SERIAL NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT,
    "document" JSONB NOT NULL,

    CONSTRAINT "AgentRuntimeConfig_pkey" PRIMARY KEY ("number")
);

-- CreateIndex
CREATE INDEX "AgentConversationState_leaseUntil_idx" ON "AgentConversationState"("leaseUntil");

-- CreateIndex
CREATE INDEX "AgentTurn_createdAt_idx" ON "AgentTurn"("createdAt");

-- CreateIndex
CREATE INDEX "AgentTurn_mode_createdAt_idx" ON "AgentTurn"("mode", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AgentTurn_conversationId_triggerMessageId_key" ON "AgentTurn"("conversationId", "triggerMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "AgentAction_dedupeKey_key" ON "AgentAction"("dedupeKey");

-- CreateIndex
CREATE INDEX "AgentAction_conversationId_status_idx" ON "AgentAction"("conversationId", "status");

-- CreateIndex
CREATE INDEX "AgentAction_providerMessageId_idx" ON "AgentAction"("providerMessageId");

-- AddForeignKey
ALTER TABLE "AgentConversationState" ADD CONSTRAINT "AgentConversationState_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentTurn" ADD CONSTRAINT "AgentTurn_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "AgentConversationState"("conversationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentAction" ADD CONSTRAINT "AgentAction_turnId_fkey" FOREIGN KEY ("turnId") REFERENCES "AgentTurn"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ── FUERA DE PRISMA ──────────────────────────────────────────────────────────

-- La cola: lo hecho nunca supera a lo pendiente.
ALTER TABLE "AgentConversationState" ADD CONSTRAINT "AgentConversationState_seq_check" CHECK ("doneSeq" >= 0 AND "doneSeq" <= "dirtySeq");

ALTER TABLE "AgentTurn" ADD CONSTRAINT "AgentTurn_mode_check" CHECK ("mode" IN ('sombra', 'sugerencias', 'respuestas'));
ALTER TABLE "AgentTurn" ADD CONSTRAINT "AgentTurn_status_check" CHECK ("status" IN ('DECIDIDO', 'REEMPLAZADO', 'DESCARTADO', 'FALLO'));

-- En modo sombra no se publica nada: una acción no puede existir con ese modo.
ALTER TABLE "AgentAction" ADD CONSTRAINT "AgentAction_mode_check" CHECK ("mode" IN ('sugerencias', 'respuestas'));
-- Una respuesta al cliente solo existe en el modo de respuestas.
ALTER TABLE "AgentAction" ADD CONSTRAINT "AgentAction_kind_check" CHECK ("kind" IN ('nota', 'etiqueta') OR ("kind" = 'respuesta' AND "mode" = 'respuestas'));
ALTER TABLE "AgentAction" ADD CONSTRAINT "AgentAction_status_check" CHECK ("status" IN ('prepared', 'sent', 'delivered', 'read', 'failed', 'uncertain'));

COMMIT;
