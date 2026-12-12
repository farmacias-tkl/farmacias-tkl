-- Gate · Agente IA: marca de origen en el registro de consumo (página Probar) · 2026-12-12
--
-- PENDIENTE DE APLICAR. No correr sin el OK de Dirección/Supervisión. Antes, crear
-- una branch de respaldo en Neon.
--
-- Generado sin conexión a ninguna base con:
--   npx prisma migrate diff \
--     --from-schema-datamodel <schema.prisma de dcb84d6> \
--     --to-schema-datamodel prisma/schema.prisma --script
--
-- Solo aditivo. Agrega UNA columna que admite vacío y UN índice a la tabla
-- AgentModelCall. No crea tablas, no borra, no renombra, no cambia tipos, no crea
-- claves foráneas y no modifica ninguna fila: las que existan quedan con la columna
-- vacía, que quiere decir "llamada del agente por una conversación".
--
--   AgentModelCall.source: de dónde salió la llamada al modelo. NULL: el agente.
--     "probar": la página Agente IA → Probar. "evaluacion": una corrida de
--     evaluación offline (todavía no existe). Es un valor de una lista cerrada.
--
-- Para qué: separar en el consumo lo que gastan las pruebas, y aplicar el tope de
-- gasto diario de la página Probar (US$2 por día), que se calcula sumando las
-- llamadas marcadas "probar" del día.
--
-- NO GUARDA TEXTO. La página Probar no guarda en la base nada de lo que se escribe
-- en ella: no hay tabla nueva.
--
-- Orden: aplicar ANTES de usar la página Probar. Sin el gate, la página avisa que
-- falta aplicarlo y no llama al modelo. El resto de la plataforma no lee esta
-- columna: la pantalla de consumo sigue mostrando sus totales con o sin el gate.
-- El código anterior no conoce la columna y sigue funcionando con el gate aplicado.
--
-- Comprobación después de aplicar (solo lectura; tiene que dar 0):
--   SELECT count(*) FROM "AgentModelCall" WHERE "source" IS NOT NULL;
--
-- Vuelta atrás (ya sin el código que la usa desplegado). Pierde la marca de qué
-- llamadas fueron de prueba; no borra ninguna llamada:
--   BEGIN;
--   DROP INDEX "AgentModelCall_source_createdAt_idx";
--   ALTER TABLE "AgentModelCall" DROP COLUMN "source";
--   COMMIT;

BEGIN;

-- AlterTable
ALTER TABLE "AgentModelCall" ADD COLUMN     "source" TEXT;

-- CreateIndex
CREATE INDEX "AgentModelCall_source_createdAt_idx" ON "AgentModelCall"("source", "createdAt");

COMMIT;
