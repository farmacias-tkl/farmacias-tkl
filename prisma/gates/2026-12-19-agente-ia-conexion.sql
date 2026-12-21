-- Gate · Agente IA: estado de conversación, decisiones, acciones y configuración · 2026-12-19
--
-- PENDIENTE DE APLICAR. Lo aplica Dirección, con una branch de respaldo en Neon
-- creada antes, las comprobaciones de abajo antes y después, y el registro en
-- AuditLog. No correr sin ese OK.
--
-- Las tablas, sus índices y las claves foráneas se generaron sin conexión a
-- ninguna base con:
--   npx prisma migrate diff \
--     --from-schema-datamodel <schema.prisma de d05140d> \
--     --to-schema-datamodel prisma/schema.prisma --script
-- A mano: el orden (la referencia a "Conversation" va última), el tiempo máximo
-- de espera de un bloqueo y lo que sigue a "FUERA DE PRISMA" (Prisma no modela
-- las restricciones CHECK).
--
-- Solo aditivo. Crea 4 tablas, sus índices, 3 claves foráneas (una hacia
-- "Conversation", dos entre tablas nuevas) y 6 restricciones CHECK. No modifica,
-- no lee ni borra ninguna fila de una tabla existente; "Conversation" solo recibe
-- la referencia. El código desplegado no conoce estas tablas y sigue funcionando
-- igual con el gate aplicado o sin aplicar.
--
-- La referencia a "Conversation" necesita un bloqueo breve sobre esa tabla, que
-- la ingesta usa todo el tiempo. Por eso va última, y por eso el gate espera
-- como mucho 5 segundos por un bloqueo: si no lo consigue, se corta entero, no
-- queda nada a medias, la ingesta no quedó esperando, y se vuelve a correr.
--
-- Ninguna guarda el texto de un mensaje del cliente, su teléfono ni su nombre.
-- "AgentTurn" guarda, por el plazo de conservación (lo elige Dirección; 7 días
-- en la configuración inicial), lo que el agente habría contestado, su nota
-- interna y la decisión: pueden nombrar lo que el cliente consultó (un producto,
-- una obra social, una sucursal, un barrio o una calle en una respuesta sobre el
-- envío). La nota se guarda sin el enlace del recorrido. Vencido el plazo, ese
-- texto se vacía y queda la fila con sus códigos. En modo sombra,
-- "AgentConversationState"."stored" queda vacío.
--
--   AgentConversationState  una fila por conversación: la cola de trabajo de esa
--                           conversación (pendiente, hecho, permiso, intentos por
--                           mensaje) y, fuera de la sombra, lo que el agente
--                           recuerda entre turnos.
--   AgentTurn               cada decisión del agente. En modo sombra es lo único
--                           que queda. Lleva cuántas llamadas al modelo no se
--                           pudieron anotar en el registro de consumo.
--   AgentAction             lo que el agente publica en el canal. La base rechaza
--                           una fila en modo sombra, una respuesta al cliente
--                           fuera del modo de respuestas, y una acción que no
--                           cuelgue de una decisión de su misma conversación y
--                           su mismo modo. En sombra queda vacía.
--   AgentRuntimeConfig      la configuración del agente, con versiones. Vacía, el
--                           agente está apagado. El gate no carga ninguna fila.
--
-- Comprobación antes de aplicar (solo lectura):
--   SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname IN ('AgentConversationState', 'AgentTurn', 'AgentAction', 'AgentRuntimeConfig');  -- 0
--
-- Comprobación después de aplicar (solo lectura):
--   SELECT count(*) FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND relname IN ('AgentConversationState', 'AgentTurn', 'AgentAction', 'AgentRuntimeConfig');  -- 4
--   SELECT count(*) FROM "AgentConversationState";   -- 0
--   SELECT count(*) FROM "AgentTurn";                -- 0
--   SELECT count(*) FROM "AgentAction";              -- 0
--   SELECT count(*) FROM "AgentRuntimeConfig";       -- 0
--   SELECT count(*) FROM pg_constraint WHERE contype = 'c' AND conrelid IN ('"AgentConversationState"'::regclass, '"AgentTurn"'::regclass, '"AgentAction"'::regclass, '"AgentRuntimeConfig"'::regclass);  -- 6
--   SELECT count(*) FROM pg_constraint WHERE contype = 'f' AND conrelid IN ('"AgentConversationState"'::regclass, '"AgentTurn"'::regclass, '"AgentAction"'::regclass, '"AgentRuntimeConfig"'::regclass);  -- 3
--   SELECT count(*) FROM pg_constraint WHERE contype = 'f' AND conrelid = '"AgentConversationState"'::regclass AND confrelid = '"Conversation"'::regclass;  -- 1
--
-- Vuelta atrás (borra las tablas nuevas y lo registrado en ellas; nada más):
--   BEGIN;
--   DROP TABLE "AgentAction", "AgentTurn", "AgentConversationState", "AgentRuntimeConfig";
--   COMMIT;

BEGIN;

-- Si otra operación tiene tomada una tabla, cortar en vez de esperar.
SET LOCAL lock_timeout = '5s';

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
CREATE UNIQUE INDEX "AgentTurn_id_conversationId_mode_key" ON "AgentTurn"("id", "conversationId", "mode");

-- CreateIndex
CREATE UNIQUE INDEX "AgentAction_dedupeKey_key" ON "AgentAction"("dedupeKey");

-- CreateIndex
CREATE INDEX "AgentAction_conversationId_status_idx" ON "AgentAction"("conversationId", "status");

-- CreateIndex
CREATE INDEX "AgentAction_providerMessageId_idx" ON "AgentAction"("providerMessageId");

-- AddForeignKey
ALTER TABLE "AgentTurn" ADD CONSTRAINT "AgentTurn_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "AgentConversationState"("conversationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AgentAction" ADD CONSTRAINT "AgentAction_turnId_conversationId_mode_fkey" FOREIGN KEY ("turnId", "conversationId", "mode") REFERENCES "AgentTurn"("id", "conversationId", "mode") ON DELETE CASCADE ON UPDATE NO ACTION;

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

-- ── LO ÚNICO QUE TOCA UNA TABLA EXISTENTE, AL FINAL ──────────────────────────

-- AddForeignKey
ALTER TABLE "AgentConversationState" ADD CONSTRAINT "AgentConversationState_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
