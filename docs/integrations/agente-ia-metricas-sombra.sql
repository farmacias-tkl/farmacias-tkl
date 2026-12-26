-- Métricas de la sombra del agente IA: consultas de SOLO LECTURA, con resultados agregados.
--
-- Ninguna consulta devuelve textos, teléfonos, nombres ni identificadores de conversaciones o mensajes:
-- solo conteos, porcentajes, duraciones, costos y el identificador del modelo (M8). Se corren una por una
-- (Neon, SELECT). El período se cambia en el bloque `p` de cada consulta, en hora de Argentina (UTC-3); la
-- base guarda UTC. La prueba con datos inventados de resultado conocido es
-- src/lib/agent/runtime/metricas-sombra.smoke.ts: si se cambia una consulta, se corre esa prueba.
--
-- Qué sale de dónde (ver agente-ia-metricas-sombra.md):
--   M1 a M3  Call Center completo, reconstruido desde los mensajes y el historial de estados.
--   M4 a M9  Lo que hizo el agente: "AgentTurn" y "AgentModelCall".
--   M6 y M7 leen el detalle de cada decisión ("AgentTurn".decision), que se vacía al vencer la retención
--   (7 días con la configuración de diciembre): hay que correrlas cada día.
--
-- Franjas: mañana 08–13 h, tarde 14–19 h, noche 20–07 h.
--
-- Conceptos que no se mezclan (M4):
--   respuesta generada   la decisión trae un texto para el cliente: una respuesta o una derivación con texto.
--   aclaración           una respuesta que le pregunta algo al cliente (plantillas *ASK* y ORDER_CLARIFICATION).
--   derivación           la decisión pasa la conversación a una persona, con texto o sin texto.
--   resolución potencial una respuesta que no es aclaración y no pide una persona: habría resuelto sin intervención.
--   resolución correcta  solo la confirma la revisión humana de una muestra. Ninguna consulta la calcula.

-- M1. Volumen total del Call Center: mensajes de clientes, conversaciones distintas y turnos agrupados.
--     Un turno empieza con el mensaje del cliente que no sigue a otro del mismo cliente o que llega 60 segundos
--     o más después. Un mensaje del bot o del operador en el medio corta el turno. El mensaje anterior se busca
--     también antes del período, para que el primer mensaje del período no cuente como turno nuevo si no lo es.
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta),
m AS (
  SELECT "conversationId" AS c, author, "sentAt" AS s,
    lag(author) OVER w AS prev_author, lag("sentAt") OVER w AS prev
  FROM "ConversationMessage", p WHERE NOT "isPrivate" AND "sentAt" >= p.desde - interval '1 day' AND "sentAt" < p.hasta
  WINDOW w AS (PARTITION BY "conversationId" ORDER BY "sentAt", id)
),
cm AS (SELECT m.* FROM m, p WHERE m.author = 'CUSTOMER' AND m.s >= p.desde)
SELECT (s - interval '3 hours')::date AS dia,
  CASE WHEN extract(hour FROM s - interval '3 hours') BETWEEN 8 AND 13 THEN 'manana' WHEN extract(hour FROM s - interval '3 hours') BETWEEN 14 AND 19 THEN 'tarde' ELSE 'noche' END AS franja,
  count(*) AS mensajes, count(DISTINCT c) AS conversaciones,
  count(*) FILTER (WHERE prev IS NULL OR prev_author <> 'CUSTOMER' OR s - prev >= interval '60 seconds') AS turnos
FROM cm GROUP BY 1, 2 ORDER BY 1, 2;

-- M2. Dónde estaba cada turno del cliente cuando llegó: resuelta (compuerta 4), operador (7), menú activo (11)
--     o habilitado para el agente. El estado es el último cambio del historial hasta el mensaje, sin margen.
--     Menú activo, igual que la compuerta 11: la conversación está pendiente, o el bot escribió después del
--     turno del cliente y antes del turno siguiente. Las compuertas que leen el texto (9, 10, 12, 13, 14) y el
--     mensaje de cierre del menú no se reconstruyen acá: un cierre del menú cuenta como menú activo.
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta),
m AS (
  SELECT "conversationId" AS c, author, "sentAt" AS s,
    lag(author) OVER w AS prev_author, lag("sentAt") OVER w AS prev
  FROM "ConversationMessage", p WHERE NOT "isPrivate" AND "sentAt" >= p.desde - interval '1 day' AND "sentAt" < p.hasta
  WINDOW w AS (PARTITION BY "conversationId" ORDER BY "sentAt", id)
),
inicio AS (
  SELECT c, s, lead(s) OVER (PARTITION BY c ORDER BY s) AS siguiente
  FROM m WHERE author = 'CUSTOMER' AND (prev IS NULL OR prev_author <> 'CUSTOMER' OR s - prev >= interval '60 seconds')
),
t AS (SELECT inicio.* FROM inicio, p WHERE inicio.s >= p.desde),
st AS (
  SELECT t.c, t.s, coalesce(h."toStatus"::text, '?') AS estado, coalesce(h."externalAssigneeType", '-') AS asignado,
    EXISTS (
      SELECT 1 FROM "ConversationMessage" o WHERE o."conversationId" = t.c AND o.author = 'OPERATOR' AND NOT o."isPrivate" AND o."sentAt" < t.s
        AND o."sentAt" > coalesce((SELECT max(r."changedAt") FROM "ConversationStateHistory" r WHERE r."conversationId" = t.c AND r."toStatus" = 'RESUELTA' AND r."changedAt" < t.s), '-infinity')
    ) AS opero,
    EXISTS (
      SELECT 1 FROM "ConversationMessage" b WHERE b."conversationId" = t.c AND b.author = 'BOT' AND NOT b."isPrivate"
        AND b."sentAt" > t.s AND b."sentAt" < coalesce(t.siguiente, 'infinity')
    ) AS bot_despues
  FROM t LEFT JOIN LATERAL (
    SELECT "toStatus", "externalAssigneeType" FROM "ConversationStateHistory" h WHERE h."conversationId" = t.c AND h."changedAt" <= t.s ORDER BY "changedAt" DESC LIMIT 1
  ) h ON true
)
SELECT CASE WHEN estado = 'RESUELTA' THEN '4 resuelta' WHEN asignado = 'USER' OR estado = 'ASIGNADA' OR opero THEN '7 operador'
            WHEN estado = 'PENDIENTE' OR bot_despues THEN '11 menu activo' WHEN estado = '?' THEN 'sin historial' ELSE 'habilitado para el agente' END AS donde,
  CASE WHEN extract(hour FROM s - interval '3 hours') BETWEEN 8 AND 13 THEN 'manana' WHEN extract(hour FROM s - interval '3 hours') BETWEEN 14 AND 19 THEN 'tarde' ELSE 'noche' END AS franja,
  count(*) AS turnos, count(DISTINCT c) AS conversaciones, round(100.0 * count(*) / sum(count(*)) OVER (), 1) AS pct_del_total
FROM st GROUP BY 1, 2 ORDER BY 1, 2;

-- M3. Menú de Emozion: para estimar qué podría atender el agente si reemplazara funciones del menú.
--     Cuenta los mensajes del bot y del cliente hasta que interviene un operador (o hasta el final, si no
--     interviene), y cuánto tarda el primer operador desde el primer mensaje del cliente. Si el operador
--     escribió antes que el cliente, esa conversación no entra en la mediana: no hay espera que medir.
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta),
msg AS (SELECT "conversationId" AS c, author, "sentAt" AS s FROM "ConversationMessage", p WHERE NOT "isPrivate" AND "sentAt" >= p.desde AND "sentAt" < p.hasta),
o AS (SELECT c, min(s) FILTER (WHERE author = 'OPERATOR') AS operador, min(s) FILTER (WHERE author = 'CUSTOMER') AS primero FROM msg GROUP BY 1),
c AS (
  SELECT o.c, o.operador, o.primero,
    count(*) FILTER (WHERE msg.author = 'BOT' AND msg.s < coalesce(o.operador, 'infinity')) AS del_menu,
    count(*) FILTER (WHERE msg.author = 'CUSTOMER' AND msg.s < coalesce(o.operador, 'infinity')) AS del_cliente
  FROM o JOIN msg ON msg.c = o.c GROUP BY 1, 2, 3
)
SELECT count(*) AS conversaciones, count(*) FILTER (WHERE del_menu > 0) AS con_menu,
  round(avg(del_menu) FILTER (WHERE del_menu > 0), 1) AS mensajes_del_menu_prom, round(avg(del_cliente) FILTER (WHERE del_menu > 0), 1) AS mensajes_del_cliente_prom,
  count(*) FILTER (WHERE operador IS NOT NULL) AS llegaron_a_operador,
  round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM operador - primero) / 60) FILTER (WHERE operador > primero))::numeric, 1) AS minutos_hasta_operador_mediana
FROM c;

-- M4. Embudo del agente. Solo cuentan las decisiones vigentes: un turno REEMPLAZADO (llegó otro mensaje
--     mientras se decidía) no llegó a valer. "Llegó al modelo": la decisión registra una llamada, o terminó por
--     una falla del modelo ("con error"). Los conceptos están definidos al principio del archivo.
--     "A una persona" es la marca needsHuman de la decisión final, cualquiera sea la acción.
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta),
t AS (
  SELECT ("createdAt" - interval '3 hours')::date AS dia, status, action, "needsHuman" AS persona, text IS NOT NULL AS con_texto,
    decision IS NOT NULL AS con_detalle,
    reason IN ('MODEL_ERROR', 'MODEL_REFUSAL', 'MODEL_INVALID_OUTPUT') AS error_modelo,
    jsonb_array_length(CASE WHEN jsonb_typeof(decision -> 'modelUsage') = 'array' THEN decision -> 'modelUsage' ELSE '[]'::jsonb END) > 0 AS con_llamadas,
    coalesce(template ~ '(^|_)ASK(_|$)' OR template = 'ORDER_CLARIFICATION', false) AS aclaracion
  FROM "AgentTurn", p WHERE mode = 'sombra' AND "createdAt" >= p.desde AND "createdAt" < p.hasta
)
SELECT dia,
  count(*) AS turnos,
  count(*) FILTER (WHERE status = 'REEMPLAZADO') AS reemplazados,
  count(*) FILTER (WHERE status <> 'REEMPLAZADO') AS vigentes,
  count(*) FILTER (WHERE status = 'DECIDIDO') AS decididos,
  count(*) FILTER (WHERE status <> 'REEMPLAZADO' AND (con_llamadas OR error_modelo)) AS llegaron_al_modelo,
  count(*) FILTER (WHERE status <> 'REEMPLAZADO' AND error_modelo) AS llegaron_con_error,
  count(*) FILTER (WHERE status <> 'REEMPLAZADO' AND con_detalle AND NOT con_llamadas AND NOT error_modelo) AS sin_modelo,
  count(*) FILTER (WHERE status = 'DECIDIDO' AND action IN ('reply', 'derive') AND con_texto) AS respuesta_generada,
  count(*) FILTER (WHERE status = 'DECIDIDO' AND action = 'reply' AND con_texto AND aclaracion) AS aclaracion,
  count(*) FILTER (WHERE status = 'DECIDIDO' AND action = 'derive') AS derivacion,
  count(*) FILTER (WHERE status = 'DECIDIDO' AND action = 'derive' AND con_texto) AS derivacion_con_texto,
  count(*) FILTER (WHERE status = 'DECIDIDO' AND action = 'reply' AND con_texto AND NOT aclaracion AND NOT persona) AS resolucion_potencial,
  count(*) FILTER (WHERE status = 'DECIDIDO' AND persona) AS a_una_persona,
  count(*) FILTER (WHERE status = 'DECIDIDO' AND action = 'suggest') AS sugerencia,
  count(*) FILTER (WHERE status = 'DECIDIDO' AND action = 'silent') AS callado,
  count(*) FILTER (WHERE status = 'DESCARTADO') AS descartados,
  count(*) FILTER (WHERE status = 'FALLO') AS con_fallo
FROM t GROUP BY 1 ORDER BY 1;

-- M5. Por qué no siguió: compuerta y motivo de cada decisión, y motivo de cada descarte (presupuesto, prueba de
--     fuga, vencido, intentos, apagado, una persona o la pausa) o fallo técnico. En un descarte el motivo es
--     primero el de la revalidación ("checkReason"): el de la decisión es el que dejó de valer.
--     Separa reglas antes del modelo de lo que decidió con el modelo (con una llamada o con una falla del modelo).
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta)
SELECT status, coalesce(action, '-') AS accion, coalesce(gate::text, '-') AS compuerta,
  CASE WHEN status = 'DESCARTADO' THEN coalesce("checkReason", reason, failure, '-') ELSE coalesce(reason, failure, "checkReason", '-') END AS motivo,
  CASE WHEN decision IS NULL THEN 'sin detalle'
       WHEN jsonb_array_length(CASE WHEN jsonb_typeof(decision -> 'modelUsage') = 'array' THEN decision -> 'modelUsage' ELSE '[]'::jsonb END) > 0
         OR reason IN ('MODEL_ERROR', 'MODEL_REFUSAL', 'MODEL_INVALID_OUTPUT') THEN 'con modelo'
       ELSE 'antes del modelo' END AS etapa,
  count(*) AS turnos
FROM "AgentTurn", p WHERE mode = 'sombra' AND "createdAt" >= p.desde AND "createdAt" < p.hasta
GROUP BY 1, 2, 3, 4, 5 ORDER BY turnos DESC, 1, 2, 3, 4, 5;

-- M6. Filtro de privacidad (dentro de la retención): turnos con mensajes tapados, por tipo, y cuántos de esos
--     terminaron sin respuesta. El tipo es la clave de la cuenta de reemplazos que guarda la decisión.
--     Una derivación con texto no es "sin respuesta": el cliente habría recibido ese texto.
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta),
r AS (
  SELECT t.id, t.action IN ('reply', 'derive') AND t.text IS NOT NULL AS respondio, kv.key AS tipo, kv.value AS n
  FROM "AgentTurn" t, p, jsonb_each(CASE WHEN jsonb_typeof(t.decision -> 'replaced') = 'object' THEN t.decision -> 'replaced' ELSE '{}'::jsonb END) kv
  WHERE t.mode = 'sombra' AND t."createdAt" >= p.desde AND t."createdAt" < p.hasta AND jsonb_typeof(kv.value) = 'number' AND kv.value::text <> '0'
)
SELECT tipo, count(DISTINCT id) AS turnos, sum(n::text::int) AS reemplazos, count(DISTINCT id) FILTER (WHERE NOT coalesce(respondio, false)) AS sin_respuesta
FROM r GROUP BY 1 ORDER BY turnos DESC, 1;

-- M7. Redacción (dentro de la retención). La causa del reintento es la regla del primer texto rechazado
--     (decision.verification.rejections[0].rule: la decisión guardada lleva las reglas, nunca las frases).
--     La regla final es la que no pasó al terminar (sin ella, el último texto pasó). Segunda lectura: verify.
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta),
t AS (
  SELECT id, decision -> 'verification' AS v FROM "AgentTurn", p
  WHERE mode = 'sombra' AND decision IS NOT NULL AND "createdAt" >= p.desde AND "createdAt" < p.hasta
)
SELECT coalesce(CASE WHEN jsonb_typeof(v -> 'rejections') = 'array' THEN v -> 'rejections' -> 0 ->> 'rule' END, '-') AS causa_del_reintento,
  coalesce(v ->> 'failedRule', '-') AS regla_final, coalesce(v ->> 'secondReading', '-') AS segunda_lectura,
  count(*) FILTER (WHERE v ->> 'retried' = 'true') AS con_reintento, count(*) AS turnos
FROM t GROUP BY 1, 2, 3 ORDER BY turnos DESC, 1, 2, 3;

-- M8. Consumo: por día y franja, por tarea y modelo, y costo por conversación y por respuesta generada.
--     Es el gasto de las llamadas con precio registrado. Las llamadas sin precio se cuentan aparte: no tienen
--     costo en esta cuenta (el tope del día las cuenta por su máximo). Se divide antes de redondear.
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta)
SELECT ("createdAt" - interval '3 hours')::date AS dia,
  CASE WHEN extract(hour FROM "createdAt" - interval '3 hours') BETWEEN 8 AND 13 THEN 'manana' WHEN extract(hour FROM "createdAt" - interval '3 hours') BETWEEN 14 AND 19 THEN 'tarde' ELSE 'noche' END AS franja,
  task AS tarea, model AS modelo, count(*) AS llamadas, count(*) FILTER (WHERE "costMicroUsd" IS NULL) AS sin_precio,
  round(coalesce(sum("costMicroUsd"), 0) / 1e6, 4) AS usd_con_precio, count(DISTINCT "conversationId") AS conversaciones,
  round(avg(ms)) AS ms_prom
FROM "AgentModelCall", p WHERE source = 'sombra' AND "createdAt" >= p.desde AND "createdAt" < p.hasta
GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4;

WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta),
gasto AS (
  SELECT coalesce(sum("costMicroUsd"), 0) AS micro, count(*) FILTER (WHERE "costMicroUsd" IS NOT NULL) AS con_precio,
    count(*) FILTER (WHERE "costMicroUsd" IS NULL) AS sin_precio,
    count(DISTINCT "conversationId") FILTER (WHERE "costMicroUsd" IS NOT NULL) AS conversaciones
  FROM "AgentModelCall", p WHERE source = 'sombra' AND "createdAt" >= p.desde AND "createdAt" < p.hasta
),
resp AS (
  SELECT count(*) AS respuestas FROM "AgentTurn", p
  WHERE mode = 'sombra' AND status = 'DECIDIDO' AND action IN ('reply', 'derive') AND text IS NOT NULL AND "createdAt" >= p.desde AND "createdAt" < p.hasta
)
SELECT round(gasto.micro / 1e6, 4) AS usd_con_precio, gasto.con_precio AS llamadas_con_precio, gasto.sin_precio AS llamadas_sin_precio,
  gasto.conversaciones AS conversaciones_con_precio, resp.respuestas AS respuestas_generadas,
  round(gasto.micro / 1e6 / nullif(gasto.conversaciones, 0), 5) AS usd_por_conversacion,
  round(gasto.micro / 1e6 / nullif(resp.respuestas, 0), 5) AS usd_por_respuesta
FROM gasto, resp;

-- M9. Tiempo de procesamiento por turno (ms, sin la espera en la cola) y día de mayor actividad.
WITH p AS (SELECT timestamp '2026-12-26 00:00' + interval '3 hours' AS desde, timestamp '2026-12-29 00:00' + interval '3 hours' AS hasta)
SELECT ("createdAt" - interval '3 hours')::date AS dia, count(*) AS turnos,
  percentile_disc(0.5) WITHIN GROUP (ORDER BY ms) AS ms_mediana, percentile_disc(0.95) WITHIN GROUP (ORDER BY ms) AS ms_p95, max(ms) AS ms_max
FROM "AgentTurn", p WHERE mode = 'sombra' AND "createdAt" >= p.desde AND "createdAt" < p.hasta GROUP BY 1 ORDER BY 1;
