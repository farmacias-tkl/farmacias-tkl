-- Métricas de la sombra del agente IA: consultas de SOLO LECTURA, con resultados agregados.
--
-- Ninguna consulta devuelve textos, teléfonos, nombres ni identificadores de conversaciones o mensajes:
-- solo conteos, porcentajes, duraciones y costos. Se corren una por una (Neon, SELECT).
-- El período se cambia en el bloque `p` de cada consulta, en hora de Argentina (UTC-3); la base guarda UTC.
--
-- Qué sale de dónde (ver agente-ia-metricas-sombra.md):
--   M1 a M3  Call Center completo, reconstruido desde los mensajes y el historial de estados.
--   M4 a M9  Lo que hizo el agente: "AgentTurn" y "AgentModelCall".
--   M6 y M7 leen el detalle de cada decisión ("AgentTurn".decision), que se vacía al vencer la retención
--   (7 días con la configuración de diciembre): hay que correrlas cada día.
--
-- Franjas: mañana 08–13 h, tarde 14–19 h, noche 20–07 h.

-- M1. Volumen total del Call Center: mensajes de clientes, conversaciones distintas y turnos agrupados
--     (mensajes seguidos del mismo cliente, a menos de 60 segundos, cuentan como un turno).
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta),
m AS (
  SELECT "conversationId" AS c, "sentAt" AS s, lag("sentAt") OVER (PARTITION BY "conversationId" ORDER BY "sentAt", id) AS prev
  FROM "ConversationMessage", p WHERE author = 'CUSTOMER' AND NOT "isPrivate" AND "sentAt" >= p.desde AND "sentAt" < p.hasta
)
SELECT (s - interval '3 hours')::date AS dia,
  CASE WHEN extract(hour FROM s - interval '3 hours') BETWEEN 8 AND 13 THEN 'manana' WHEN extract(hour FROM s - interval '3 hours') BETWEEN 14 AND 19 THEN 'tarde' ELSE 'noche' END AS franja,
  count(*) AS mensajes, count(DISTINCT c) AS conversaciones, count(*) FILTER (WHERE prev IS NULL OR s - prev > interval '60 seconds') AS turnos
FROM m GROUP BY 1, 2 ORDER BY 1, 2;

-- M2. Dónde estaba cada turno del cliente cuando llegó: menú activo, operador, resuelta, o habilitado para el agente.
--     Reconstruido con el historial de estados (el último cambio hasta 10 s después del mensaje). Es la misma
--     regla de las compuertas 4, 7 y 11; las que leen el texto (9, 10, 12, 13, 14) no se reconstruyen acá.
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta),
m AS (
  SELECT "conversationId" AS c, "sentAt" AS s, lag("sentAt") OVER (PARTITION BY "conversationId" ORDER BY "sentAt", id) AS prev
  FROM "ConversationMessage", p WHERE author = 'CUSTOMER' AND NOT "isPrivate" AND "sentAt" >= p.desde AND "sentAt" < p.hasta
),
t AS (SELECT * FROM m WHERE prev IS NULL OR s - prev > interval '60 seconds'),
st AS (
  SELECT t.c, t.s, coalesce(h."toStatus"::text, '?') AS estado, coalesce(h."externalAssigneeType", '-') AS asignado,
    EXISTS (
      SELECT 1 FROM "ConversationMessage" o WHERE o."conversationId" = t.c AND o.author = 'OPERATOR' AND NOT o."isPrivate" AND o."sentAt" < t.s
        AND o."sentAt" > coalesce((SELECT max(r."changedAt") FROM "ConversationStateHistory" r WHERE r."conversationId" = t.c AND r."toStatus" = 'RESUELTA' AND r."changedAt" < t.s), '-infinity')
    ) AS opero
  FROM t LEFT JOIN LATERAL (
    SELECT "toStatus", "externalAssigneeType" FROM "ConversationStateHistory" h WHERE h."conversationId" = t.c AND h."changedAt" <= t.s + interval '10 seconds' ORDER BY "changedAt" DESC LIMIT 1
  ) h ON true
)
SELECT CASE WHEN estado = 'RESUELTA' THEN '4 resuelta' WHEN asignado = 'USER' OR estado = 'ASIGNADA' OR opero THEN '7 operador'
            WHEN estado = 'PENDIENTE' OR asignado = 'AGENT_BOT' THEN '11 menu activo' WHEN estado = '?' THEN 'sin historial' ELSE 'habilitado para el agente' END AS donde,
  CASE WHEN extract(hour FROM s - interval '3 hours') BETWEEN 8 AND 13 THEN 'manana' WHEN extract(hour FROM s - interval '3 hours') BETWEEN 14 AND 19 THEN 'tarde' ELSE 'noche' END AS franja,
  count(*) AS turnos, count(DISTINCT c) AS conversaciones, round(100.0 * count(*) / sum(count(*)) OVER (), 1) AS pct_del_total
FROM st GROUP BY 1, 2 ORDER BY 1, 2;

-- M3. Menú de Emozion: para estimar qué podría atender el agente si reemplazara funciones del menú.
--     Cuántos mensajes del bot y del cliente hay mientras el menú tiene la palabra, y cuánto tarda hasta el primer operador.
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta),
c AS (
  SELECT "conversationId" AS c,
    count(*) FILTER (WHERE author = 'BOT') AS del_menu,
    count(*) FILTER (WHERE author = 'CUSTOMER') AS del_cliente,
    min("sentAt") FILTER (WHERE author = 'CUSTOMER') AS primero,
    min("sentAt") FILTER (WHERE author = 'OPERATOR' AND NOT "isPrivate") AS operador
  FROM "ConversationMessage", p WHERE NOT "isPrivate" AND "sentAt" >= p.desde AND "sentAt" < p.hasta GROUP BY 1
)
SELECT count(*) AS conversaciones, count(*) FILTER (WHERE del_menu > 0) AS con_menu,
  round(avg(del_menu) FILTER (WHERE del_menu > 0), 1) AS mensajes_del_menu_prom, round(avg(del_cliente) FILTER (WHERE del_menu > 0), 1) AS mensajes_del_cliente_prom,
  count(*) FILTER (WHERE operador IS NOT NULL) AS llegaron_a_operador,
  round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM operador - primero) / 60) FILTER (WHERE operador IS NOT NULL))::numeric, 1) AS minutos_hasta_operador_mediana
FROM c;

-- M4. Embudo del agente: turnos que la sombra decidió, cuántos llegaron al modelo, cuántos generaron respuesta,
--     y cuántos habría resuelto sin una persona. "Llegó al modelo": la decisión registra al menos una llamada.
--     "Habría resuelto": respondió y no pidió una persona. Si fue correcto lo dice la revisión humana, no esta consulta.
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta)
SELECT ("createdAt" - interval '3 hours')::date AS dia,
  count(*) AS turnos,
  count(*) FILTER (WHERE status = 'DECIDIDO') AS decididos,
  count(*) FILTER (WHERE jsonb_array_length(coalesce(decision -> 'modelUsage', '[]'::jsonb)) > 0) AS llegaron_al_modelo,
  count(*) FILTER (WHERE decision IS NOT NULL AND jsonb_array_length(coalesce(decision -> 'modelUsage', '[]'::jsonb)) = 0) AS sin_modelo,
  count(*) FILTER (WHERE status = 'DECIDIDO' AND action = 'reply') AS con_respuesta,
  count(*) FILTER (WHERE status = 'DECIDIDO' AND action = 'reply' AND NOT "needsHuman") AS habria_resuelto,
  count(*) FILTER (WHERE status = 'DECIDIDO' AND action IN ('derive', 'suggest')) AS a_una_persona,
  count(*) FILTER (WHERE status = 'DECIDIDO' AND action = 'silent') AS callado,
  count(*) FILTER (WHERE status = 'DESCARTADO') AS descartados,
  count(*) FILTER (WHERE status = 'FALLO') AS con_fallo
FROM "AgentTurn", p WHERE mode = 'sombra' AND "createdAt" >= p.desde AND "createdAt" < p.hasta GROUP BY 1 ORDER BY 1;

-- M5. Por qué no siguió: compuerta y motivo de cada decisión, y motivo de cada descarte (presupuesto, prueba de fuga,
--     vencido, intentos, apagado) o fallo técnico. Separa reglas antes del modelo de lo que decidió con el modelo.
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta)
SELECT status, coalesce(action, '-') AS accion, coalesce(gate::text, '-') AS compuerta, coalesce(reason, "checkReason", failure, '-') AS motivo,
  CASE WHEN decision IS NULL THEN 'sin detalle' WHEN jsonb_array_length(coalesce(decision -> 'modelUsage', '[]'::jsonb)) > 0 THEN 'con modelo' ELSE 'antes del modelo' END AS etapa,
  count(*) AS turnos
FROM "AgentTurn", p WHERE mode = 'sombra' AND "createdAt" >= p.desde AND "createdAt" < p.hasta
GROUP BY 1, 2, 3, 4, 5 ORDER BY turnos DESC;

-- M6. Filtro de privacidad (dentro de la retención): turnos con mensajes tapados, por tipo, y cuántos de esos
--     terminaron sin respuesta. El tipo es la clave de la cuenta de reemplazos que guarda la decisión.
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta),
r AS (
  SELECT t.id, t.action, kv.key AS tipo, kv.value AS n
  FROM "AgentTurn" t, p, jsonb_each(CASE WHEN jsonb_typeof(t.decision -> 'replaced') = 'object' THEN t.decision -> 'replaced' ELSE '{}'::jsonb END) kv
  WHERE t.mode = 'sombra' AND t."createdAt" >= p.desde AND t."createdAt" < p.hasta AND jsonb_typeof(kv.value) = 'number' AND kv.value::text <> '0'
)
SELECT tipo, count(DISTINCT id) AS turnos, sum(n::text::int) AS reemplazos, count(DISTINCT id) FILTER (WHERE action <> 'reply') AS sin_respuesta
FROM r GROUP BY 1 ORDER BY turnos DESC;

-- M7. Redacción (dentro de la retención): reintentos, reglas que no pasaron y segunda lectura.
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta)
SELECT coalesce(decision -> 'verification' ->> 'failedRule', '-') AS regla, coalesce(decision -> 'verification' ->> 'secondReading', '-') AS segunda_lectura,
  count(*) FILTER (WHERE (decision -> 'verification' ->> 'retried')::boolean) AS con_reintento, count(*) AS turnos
FROM "AgentTurn", p WHERE mode = 'sombra' AND decision IS NOT NULL AND "createdAt" >= p.desde AND "createdAt" < p.hasta
GROUP BY 1, 2 ORDER BY turnos DESC;

-- M8. Consumo: por día y franja, por tarea y modelo, y costo por conversación y por turno con respuesta.
--     Las llamadas sin costo registrado se cuentan aparte (el tope las cuenta por su máximo).
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta)
SELECT ("createdAt" - interval '3 hours')::date AS dia,
  CASE WHEN extract(hour FROM "createdAt" - interval '3 hours') BETWEEN 8 AND 13 THEN 'manana' WHEN extract(hour FROM "createdAt" - interval '3 hours') BETWEEN 14 AND 19 THEN 'tarde' ELSE 'noche' END AS franja,
  task AS tarea, model AS modelo, count(*) AS llamadas, count(*) FILTER (WHERE "costMicroUsd" IS NULL) AS sin_costo,
  round(sum("costMicroUsd") / 1e6, 4) AS usd, count(DISTINCT "conversationId") AS conversaciones,
  round(avg(ms)) AS ms_prom
FROM "AgentModelCall", p WHERE source = 'sombra' AND "createdAt" >= p.desde AND "createdAt" < p.hasta
GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4;

WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta),
gasto AS (SELECT round(sum("costMicroUsd") / 1e6, 4) AS usd, count(DISTINCT "conversationId") AS conversaciones FROM "AgentModelCall", p WHERE source = 'sombra' AND "createdAt" >= p.desde AND "createdAt" < p.hasta),
resp AS (SELECT count(*) AS respuestas FROM "AgentTurn", p WHERE mode = 'sombra' AND status = 'DECIDIDO' AND action = 'reply' AND "createdAt" >= p.desde AND "createdAt" < p.hasta)
SELECT gasto.usd, gasto.conversaciones, resp.respuestas,
  round(gasto.usd / nullif(gasto.conversaciones, 0), 5) AS usd_por_conversacion, round(gasto.usd / nullif(resp.respuestas, 0), 5) AS usd_por_respuesta
FROM gasto, resp;

-- M9. Tiempo de procesamiento por turno (ms, sin la espera en la cola) y día de mayor actividad.
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta)
SELECT ("createdAt" - interval '3 hours')::date AS dia, count(*) AS turnos,
  percentile_disc(0.5) WITHIN GROUP (ORDER BY ms) AS ms_mediana, percentile_disc(0.95) WITHIN GROUP (ORDER BY ms) AS ms_p95, max(ms) AS ms_max
FROM "AgentTurn", p WHERE mode = 'sombra' AND "createdAt" >= p.desde AND "createdAt" < p.hasta GROUP BY 1 ORDER BY 1;
