-- Gate · Agente IA: registro de consumo del modelo · 2026-12-12
--
-- PENDIENTE DE APLICAR. No correr sin el OK de Dirección/Supervisión. Antes, crear
-- una branch de respaldo en Neon.
--
-- Generado sin conexión a ninguna base con:
--   npx prisma migrate diff \
--     --from-schema-datamodel <schema.prisma de a5a2ec7> \
--     --to-schema-datamodel prisma/schema.prisma --script
--
-- Solo aditivo. Crea UNA tabla nueva con dos índices. No toca ninguna tabla ni fila
-- existente: no agrega columnas, no borra, no renombra, no cambia tipos y no crea
-- claves foráneas.
--
--   AgentModelCall: una fila por llamada a un modelo de lenguaje. Modelo, tokens de
--     entrada y de salida (y de caché), la conversación por la que se llamó, la
--     función (classify, draft, verify, extract, other), el resultado (ok, error) y
--     por qué falló (refusal, invalid_output, error), la duración, el costo estimado
--     en millonésimas de dólar y la fecha de los precios con que se estimó.
--     `conversationId` apunta a la conversación SIN clave foránea.
--
-- NO GUARDA TEXTO: ni de clientes, ni del modelo, ni el mensaje de un error. Todas
-- las columnas son números, un identificador o un valor de una lista cerrada.
-- Es el respaldo para facturar el consumo (plan, "Cuenta del modelo y costo").
--
-- La tabla nace vacía y hoy nada la llena: todavía no hay llamadas reales a ningún
-- modelo. La va a llenar el agente cuando se conecte el modelo, una fila por llamada.
--
-- No toca usuarios, ventas, coseguros, saldos, conversaciones, mensajes, adjuntos,
-- WebhookEvent, AgentKnowledgeVersion ni las tablas de la prueba de fuga.
--
-- Orden: aplicar ANTES o DESPUÉS de desplegar el commit del registro de consumo, da
-- igual. Sin el gate, la pantalla /call-center/agente/consumo avisa que falta
-- aplicarlo y no muestra datos; el resto de la plataforma no lee esta tabla. El
-- código anterior no la conoce y sigue funcionando con el gate aplicado.
--
-- Comprobación después de aplicar (solo lectura; tiene que dar 0):
--   SELECT count(*) FROM "AgentModelCall";
--
-- Vuelta atrás (ya sin el código que la usa desplegado). BORRA el registro de
-- consumo, que es el respaldo para facturar:
--   BEGIN;
--   DROP TABLE "AgentModelCall";
--   COMMIT;

BEGIN;

-- CreateTable
CREATE TABLE "AgentModelCall" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "conversationId" TEXT,
    "task" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "failure" TEXT,
    "inputTokens" INTEGER NOT NULL,
    "outputTokens" INTEGER NOT NULL,
    "cacheReadTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheWriteTokens" INTEGER NOT NULL DEFAULT 0,
    "ms" INTEGER NOT NULL,
    "costMicroUsd" INTEGER,
    "pricesAsOf" TEXT,

    CONSTRAINT "AgentModelCall_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentModelCall_createdAt_idx" ON "AgentModelCall"("createdAt");

-- CreateIndex
CREATE INDEX "AgentModelCall_conversationId_idx" ON "AgentModelCall"("conversationId");


COMMIT;
