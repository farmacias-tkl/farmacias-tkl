-- Gate · Agente IA: prueba de fuga con conversaciones reales · 2026-12-07
--
-- PENDIENTE DE APLICAR. No correr sin el OK de Dirección. Antes, crear una branch
-- de respaldo en Neon.
--
-- Generado sin conexión a ninguna base con:
--   npx prisma migrate diff \
--     --from-schema-datamodel <schema.prisma de 2253c7f> \
--     --to-schema-datamodel prisma/schema.prisma --script
--
-- Solo aditivo. Crea DOS tablas nuevas, con sus índices y una clave foránea entre
-- ellas. No toca ninguna tabla ni fila existente: no agrega columnas, no borra, no
-- renombra, no cambia tipos y no crea claves foráneas hacia tablas existentes.
--
--   AgentLeakTestRun: una fila por corrida de la prueba de fuga. Quién la armó y
--     cuándo, con qué filtro se hizo (la huella del código del filtro y del
--     control, y la huella de la lista de obras sociales), la versión del
--     conocimiento, el tamaño de la muestra y el estado (REVIEW, CLOSED,
--     DISCARDED).
--
--   AgentLeakTestConversation: una fila por conversación de la muestra. El texto YA
--     FILTRADO de cada mensaje (`messages`), cantidades, lo que frenó el control
--     final, y la revisión: "limpia" o "quedó un dato", con la posición del mensaje
--     y el tipo, y la confirmación de la segunda persona. `conversationId` apunta a
--     la conversación original SIN clave foránea.
--
-- `messages` es una segunda copia de texto de clientes, sin los datos que el filtro
-- reconoció, dentro de la misma base que tiene el original. El código la vacía a
-- los 30 días de cerrada la revisión, y enseguida si la corrida se descarta. No
-- hay ninguna columna de texto libre: el dato que se escapó no se escribe.
--
-- Tres reglas quedan en la base y no dependen del código:
--   · el único sobre `openSlot` ("OPEN" mientras la corrida está en revisión, NULL
--     después) impide que haya dos corridas abiertas a la vez;
--   · el único sobre `number` impide dos corridas con el mismo número;
--   · el único sobre `conversationId` impide que una conversación entre en más de
--     una corrida.
--
-- Las dos tablas nacen vacías. Nada las llena solo: una corrida la arma una
-- persona de Supervisión, Administración o Dirección desde la plataforma.
--
-- No toca usuarios, ventas, coseguros, saldos, conversaciones, mensajes, adjuntos,
-- WebhookEvent ni AgentKnowledgeVersion. El código que usa estas tablas solo LEE
-- Conversation, ConversationMessage y Customer.
--
-- Orden: aplicar ANTES de desplegar el commit de la prueba de fuga. Sin el gate
-- fallan la pantalla /call-center/agente/prueba-de-fuga y sus rutas (error 500).
-- La bandeja del Call Center también consulta `AgentLeakTestRun` cada vez que
-- alguien entra (el borrado del texto vencido): sin el gate esa consulta falla, la
-- bandeja la ignora y sigue andando, y queda una línea de aviso en el registro por
-- cada entrada. La tarea diaria del borrado (/api/sync/leak-test-purge) también la
-- consulta: sin el gate responde 500 y la tarea queda en rojo. El resto de la
-- plataforma no lee estas tablas. El código anterior no las conoce y sigue
-- funcionando con el gate aplicado.
--
-- Comprobación después de aplicar (solo lectura; las dos tienen que dar 0):
--   SELECT count(*) FROM "AgentLeakTestRun";
--   SELECT count(*) FROM "AgentLeakTestConversation";
--
-- Vuelta atrás (ya sin el código que las usa desplegado). BORRA todas las
-- corridas, su texto filtrado y sus revisiones:
--   BEGIN;
--   DROP TABLE "AgentLeakTestConversation";
--   DROP TABLE "AgentLeakTestRun";
--   COMMIT;

BEGIN;

-- CreateTable
CREATE TABLE "AgentLeakTestRun" (
    "id" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "openSlot" TEXT,
    "status" TEXT NOT NULL,
    "filterFingerprint" TEXT NOT NULL,
    "insurersFingerprint" TEXT NOT NULL,
    "knowledgeVersion" INTEGER NOT NULL,
    "sampleRequested" INTEGER NOT NULL,
    "sampleSize" INTEGER NOT NULL,
    "windowFrom" TIMESTAMP(3) NOT NULL,
    "windowTo" TIMESTAMP(3) NOT NULL,
    "startedByUserId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedByUserId" TEXT,
    "closedAt" TIMESTAMP(3),
    "textPurgedAt" TIMESTAMP(3),

    CONSTRAINT "AgentLeakTestRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AgentLeakTestConversation" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "conversationId" TEXT NOT NULL,
    "stratum" TEXT NOT NULL,
    "messages" JSONB NOT NULL,
    "messageCount" INTEGER NOT NULL,
    "stoppedCount" INTEGER NOT NULL,
    "counts" JSONB NOT NULL,
    "review" TEXT,
    "flags" JSONB,
    "reviewedByUserId" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "confirmation" TEXT,
    "confirmedFlags" JSONB,
    "confirmedByUserId" TEXT,
    "confirmedAt" TIMESTAMP(3),

    CONSTRAINT "AgentLeakTestConversation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentLeakTestRun_number_key" ON "AgentLeakTestRun"("number");

-- CreateIndex
CREATE UNIQUE INDEX "AgentLeakTestRun_openSlot_key" ON "AgentLeakTestRun"("openSlot");

-- CreateIndex
CREATE UNIQUE INDEX "AgentLeakTestConversation_conversationId_key" ON "AgentLeakTestConversation"("conversationId");

-- CreateIndex
CREATE UNIQUE INDEX "AgentLeakTestConversation_runId_position_key" ON "AgentLeakTestConversation"("runId", "position");

-- AddForeignKey
ALTER TABLE "AgentLeakTestConversation" ADD CONSTRAINT "AgentLeakTestConversation_runId_fkey" FOREIGN KEY ("runId") REFERENCES "AgentLeakTestRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
