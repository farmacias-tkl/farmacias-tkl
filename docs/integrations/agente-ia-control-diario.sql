-- Control diario de tráfico anormal durante la sombra (23/12).
--
-- SOLO LECTURA y SOLO CANTIDADES: ninguna consulta devuelve un texto, un teléfono, un nombre ni un
-- identificador de conversación o de mensaje. Se corren una vez por día sobre el día anterior (hora de
-- Argentina), y a demanda si algo llama la atención. Los umbrales y qué hacer están en
-- agente-ia-control-diario.md.
--
-- "receivedAt", "sentAt" y "createdAt" se guardan en UTC sin zona.

-- C1. Volumen por franja horaria del día anterior, contra el mismo día y franja de las dos semanas previas.
WITH h AS (
  SELECT date_trunc('hour', "receivedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Argentina/Buenos_Aires') AS hora,
         count(*) AS eventos,
         count(*) FILTER (WHERE "eventType" = 'message_created') AS mensajes
  FROM "WebhookEvent" WHERE "receivedAt" > now() - interval '16 days' GROUP BY 1),
ayer AS (SELECT date_trunc('day', now() AT TIME ZONE 'America/Argentina/Buenos_Aires') - interval '1 day' AS d)
SELECT extract(hour FROM t.hora)::int AS franja, t.eventos, t.mensajes,
       (SELECT max(p.eventos) FROM h p WHERE p.hora IN (t.hora - interval '7 days', t.hora - interval '14 days')) AS max_comparable,
       round(t.eventos::numeric / NULLIF((SELECT max(p.eventos) FROM h p WHERE p.hora IN (t.hora - interval '7 days', t.hora - interval '14 days')), 0), 2) AS razon
FROM h t, ayer WHERE t.hora >= ayer.d AND t.hora < ayer.d + interval '1 day' ORDER BY 1;

-- C2. Total del día anterior contra los mismos días de las dos semanas previas.
WITH d AS (
  SELECT date_trunc('day', "receivedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Argentina/Buenos_Aires') AS dia,
         count(*) AS eventos, count(*) FILTER (WHERE "eventType" = 'message_created') AS mensajes,
         count(DISTINCT "externalConversationId") AS conversaciones
  FROM "WebhookEvent" WHERE "receivedAt" > now() - interval '16 days' GROUP BY 1),
ayer AS (SELECT date_trunc('day', now() AT TIME ZONE 'America/Argentina/Buenos_Aires') - interval '1 day' AS d)
SELECT a.eventos, a.mensajes, a.conversaciones,
       (SELECT max(p.eventos) FROM d p WHERE p.dia IN (a.dia - interval '7 days', a.dia - interval '14 days')) AS max_eventos_comparable,
       (SELECT max(p.conversaciones) FROM d p WHERE p.dia IN (a.dia - interval '7 days', a.dia - interval '14 days')) AS max_conversaciones_comparable
FROM d a, ayer WHERE a.dia = ayer.d;

-- C3. Conversaciones con cantidades inusuales de eventos el día anterior (solo cuántas).
WITH ayer AS (SELECT (date_trunc('day', now() AT TIME ZONE 'America/Argentina/Buenos_Aires') - interval '1 day') AT TIME ZONE 'America/Argentina/Buenos_Aires' AT TIME ZONE 'UTC' AS desde),
c AS (
  SELECT "externalConversationId", count(*) AS eventos,
         max(por_hora) AS max_hora
  FROM (SELECT "externalConversationId", count(*) OVER (PARTITION BY "externalConversationId", date_trunc('hour', "receivedAt")) AS por_hora
        FROM "WebhookEvent", ayer WHERE "receivedAt" >= ayer.desde AND "receivedAt" < ayer.desde + interval '1 day') x
  GROUP BY 1)
SELECT count(*) FILTER (WHERE eventos > 120) AS mas_de_120_en_el_dia,
       count(*) FILTER (WHERE eventos > 200) AS mas_de_200_en_el_dia,
       count(*) FILTER (WHERE max_hora > 110) AS mas_de_110_en_una_hora,
       max(eventos) AS maximo_dia, max(max_hora) AS maximo_hora
FROM c;

-- C4. Errores, pendientes, duplicados e inconsistencias del día anterior.
WITH ayer AS (SELECT (date_trunc('day', now() AT TIME ZONE 'America/Argentina/Buenos_Aires') - interval '1 day') AT TIME ZONE 'America/Argentina/Buenos_Aires' AT TIME ZONE 'UTC' AS desde),
e AS (SELECT w.* FROM "WebhookEvent" w, ayer WHERE w."receivedAt" >= ayer.desde AND w."receivedAt" < ayer.desde + interval '1 day')
SELECT count(*) AS eventos,
       count(*) FILTER (WHERE status = 'ERROR' AND error ILIKE '%PAYLOAD_MISSING%') AS payload_missing,
       count(*) FILTER (WHERE status = 'ERROR' AND error NOT ILIKE '%PAYLOAD_MISSING%') AS otros_errores,
       count(*) FILTER (WHERE status = 'RECEIVED' AND "receivedAt" < now() - interval '10 minutes') AS recibidos_sin_procesar,
       count(*) FILTER (WHERE status = 'IGNORED') AS ignorados,
       (SELECT count(*) FROM (SELECT "externalMessageId" FROM e WHERE "eventType" = 'message_created' AND "externalMessageId" IS NOT NULL
                              GROUP BY 1 HAVING count(*) > 1) d) AS mensajes_duplicados,
       count(*) FILTER (WHERE "eventType" = 'message_created' AND "externalConversationId" IS NULL) AS mensajes_sin_conversacion
FROM e;

-- C5. Mensajes del cliente guardados el día anterior con una hora de envío que no cuadra con la de llegada:
-- en el futuro, o más de 15 minutos antes de que llegara su evento. Un evento inventado suele traer horas raras.
WITH ayer AS (SELECT (date_trunc('day', now() AT TIME ZONE 'America/Argentina/Buenos_Aires') - interval '1 day') AT TIME ZONE 'America/Argentina/Buenos_Aires' AT TIME ZONE 'UTC' AS desde)
SELECT count(*) AS mensajes_del_cliente,
       count(*) FILTER (WHERE m."sentAt" > m."createdAt" + interval '2 minutes') AS hora_en_el_futuro,
       count(*) FILTER (WHERE m."sentAt" < m."createdAt" - interval '15 minutes') AS llegaron_mas_de_15_min_tarde
FROM "ConversationMessage" m, ayer
WHERE m.author = 'CUSTOMER' AND m."createdAt" >= ayer.desde AND m."createdAt" < ayer.desde + interval '1 day';

-- C6. Consumo del modelo de la sombra el día anterior, por hora, y por conversación (solo cuántas pasan el umbral).
WITH ayer AS (SELECT (date_trunc('day', now() AT TIME ZONE 'America/Argentina/Buenos_Aires') - interval '1 day') AT TIME ZONE 'America/Argentina/Buenos_Aires' AT TIME ZONE 'UTC' AS desde),
k AS (SELECT c.* FROM "AgentModelCall" c, ayer WHERE c.source = 'sombra' AND c."createdAt" >= ayer.desde AND c."createdAt" < ayer.desde + interval '1 day'),
por_conv AS (SELECT "conversationId", count(*) AS llamadas, sum("costMicroUsd") AS micro FROM k GROUP BY 1)
SELECT (SELECT count(*) FROM k) AS llamadas,
       (SELECT round(coalesce(sum("costMicroUsd"), 0) / 1e6, 4) FROM k) AS usd,
       (SELECT count(*) FROM k WHERE "costMicroUsd" IS NULL) AS sin_costo_registrado,
       (SELECT count(*) FROM k WHERE result <> 'ok') AS llamadas_con_falla,
       (SELECT max(n) FROM (SELECT count(*) AS n FROM k GROUP BY date_trunc('hour', "createdAt")) x) AS max_llamadas_en_una_hora,
       (SELECT count(*) FROM por_conv WHERE llamadas > 12) AS conversaciones_con_mas_de_12_llamadas,
       (SELECT round(coalesce(max(micro), 0) / 1e6, 4) FROM por_conv) AS usd_maximo_de_una_conversacion,
       (SELECT count(*) FROM "AgentModelCall", ayer WHERE "createdAt" >= ayer.desde AND "createdAt" < ayer.desde + interval '1 day'
          AND (source IS NULL OR source NOT IN ('sombra', 'probar', 'evaluacion'))) AS llamadas_de_otro_origen;

-- C7. Lo que el agente no debe hacer nunca en la sombra: tiene que dar 0 en todas las columnas.
WITH ayer AS (SELECT (date_trunc('day', now() AT TIME ZONE 'America/Argentina/Buenos_Aires') - interval '1 day') AT TIME ZONE 'America/Argentina/Buenos_Aires' AT TIME ZONE 'UTC' AS desde)
SELECT (SELECT count(*) FROM "AgentAction" a, ayer WHERE a."createdAt" >= ayer.desde) AS acciones,
       (SELECT count(*) FROM "AgentTurn" t, ayer WHERE t."createdAt" >= ayer.desde AND t.mode <> 'sombra') AS turnos_fuera_de_sombra;

-- C8. Presencia de la firma de Chatwoot: no está en la base (se registra solo en los registros de Vercel, que se
-- guardan una hora). Se cuenta con la búsqueda de registros del webhook de la última hora: cuántas líneas
-- "[emozion-webhook]" dicen "signature":"presente", "otro formato" y "ausente". Ver agente-ia-control-diario.md.

-- R1. Control de la rotación del secreto del webhook: cada 15 minutos, sobre los 15 minutos anteriores, contra el
-- mismo tramo de una y dos semanas antes. El uso de cada secreto ("key":"vigente" o "nuevo") no está en la base:
-- se cuenta en los registros de Vercel del mismo tramo (emozion-rotacion-secreto.md, controles del paso 6).
WITH t AS (SELECT timezone('utc', now()) AS hasta),
v AS (SELECT k AS semanas_antes, t.hasta - k * interval '7 days' AS hasta FROM t, generate_series(0, 2) k)
SELECT v.semanas_antes,
       (SELECT count(*) FROM "WebhookEvent" w WHERE w."receivedAt" > v.hasta - interval '15 minutes' AND w."receivedAt" <= v.hasta) AS recibidos,
       (SELECT count(*) FROM "WebhookEvent" w WHERE w."receivedAt" > v.hasta - interval '15 minutes' AND w."receivedAt" <= v.hasta AND w.status = 'PROCESSED') AS procesados,
       (SELECT count(*) FROM "WebhookEvent" w WHERE w."receivedAt" > v.hasta - interval '15 minutes' AND w."receivedAt" <= v.hasta AND w.status = 'ERROR') AS errores,
       (SELECT count(*) FROM "WebhookEvent" w WHERE w."receivedAt" > v.hasta - interval '15 minutes' AND w."receivedAt" <= v.hasta AND w.status = 'RECEIVED' AND w."receivedAt" < (SELECT hasta FROM t) - interval '2 minutes') AS pendientes,
       (SELECT count(*) FROM "ConversationMessage" m WHERE m."createdAt" > v.hasta - interval '15 minutes' AND m."createdAt" <= v.hasta) AS mensajes_guardados
FROM v ORDER BY v.semanas_antes;
