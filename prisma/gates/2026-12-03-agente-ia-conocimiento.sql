-- Gate · Agente IA: documento de conocimiento con versiones · 2026-12-03
--
-- PENDIENTE DE APLICAR. No correr sin el OK de Dirección. Antes, crear una branch de
-- respaldo en Neon.
--
-- Generado sin conexión a ninguna base con:
--   npx prisma migrate diff \
--     --from-schema-datamodel <schema.prisma de 58f82c6> \
--     --to-schema-datamodel prisma/schema.prisma --script
--
-- Solo aditivo. Crea UNA tabla nueva con su índice único. No toca ninguna tabla ni
-- fila existente: no agrega columnas, no borra, no renombra, no cambia tipos y no
-- crea claves foráneas.
--
--   AgentKnowledgeVersion: id, number (único), schemaVersion, data, contentHash,
--                          baseNumber, restoredFromNumber, createdByUserId, createdAt
--
-- Qué guarda: una fila por versión del documento de conocimiento del agente (las
-- hojas de la planilla: direcciones, horarios, feriados, obras sociales, envíos,
-- retiro, servicios, tienda online, medios de pago y promociones). Nunca se edita
-- ni se borra una fila: guardar o volver atrás crea la versión siguiente. La
-- vigente es la de `number` más alto.
--
-- El índice único sobre `number` es lo que impide que dos confirmaciones a la vez
-- creen la misma versión.
--
-- La tabla nace vacía. No lleva datos de clientes.
--
-- No toca usuarios, ventas, coseguros, saldos, conversaciones, mensajes, adjuntos
-- ni WebhookEvent.
--
-- Orden: aplicar ANTES de desplegar el commit 3 de la etapa 0 (importador de la
-- planilla), que es el primero con una ruta que lee y escribe esta tabla. El
-- código de los commits 1 y 2 no la lee en ninguna ruta: desplegado sin el gate,
-- no falla nada. El código anterior no la conoce y sigue funcionando con el gate
-- aplicado.
--
-- Comprobación después de aplicar (solo lectura; tiene que dar 0):
--   SELECT count(*) FROM "AgentKnowledgeVersion";
--
-- Vuelta atrás (ya sin el código que la usa desplegado). BORRA todas las versiones
-- del conocimiento que se hayan cargado:
--   BEGIN;
--   DROP TABLE "AgentKnowledgeVersion";
--   COMMIT;

BEGIN;

-- CreateTable
CREATE TABLE "AgentKnowledgeVersion" (
    "id" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "schemaVersion" INTEGER NOT NULL,
    "data" JSONB NOT NULL,
    "contentHash" TEXT NOT NULL,
    "baseNumber" INTEGER,
    "restoredFromNumber" INTEGER,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentKnowledgeVersion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentKnowledgeVersion_number_key" ON "AgentKnowledgeVersion"("number");

COMMIT;
