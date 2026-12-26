# Métricas de la sombra del agente IA

Consultas en `agente-ia-metricas-sombra.sql`. Son de solo lectura y devuelven cantidades, porcentajes,
duraciones, costos y, en M8, el identificador del modelo: nunca textos, teléfonos, nombres ni identificadores de
conversaciones o mensajes. No amplían lo que se guarda.

La prueba `src/lib/agent/runtime/metricas-sombra.smoke.ts` corre las consultas tal como están en el archivo sobre
una base local efímera con datos inventados de resultado conocido, y compara cada cifra. Si se cambia una
consulta, se corre esa prueba.

## Cinco conceptos que no se mezclan

- **Respuesta generada:** la decisión trae un texto para el cliente: una respuesta o una derivación con texto.
- **Aclaración solicitada:** una respuesta que le pregunta algo al cliente (las plantillas con `ASK` y
  `ORDER_CLARIFICATION`). Es respuesta generada, pero no resolución.
- **Derivación:** la decisión pasa la conversación a una persona, con texto o sin texto.
- **Resolución potencial sin intervención humana:** una respuesta que no es aclaración y no pide una persona.
- **Resolución correcta confirmada:** solo la confirma la revisión humana de una muestra. Ninguna consulta la
  calcula.

Solo cuentan las decisiones vigentes: un turno reemplazado porque llegó otro mensaje mientras se decidía no
llegó a valer. «A una persona» es la marca `needsHuman` de la decisión final, cualquiera sea la acción.

## Dos coberturas que no se mezclan

- **Sobre el Call Center completo:** la base son todos los turnos de clientes (M1). Dice qué parte del
  trabajo total pasa por el agente.
- **Sobre lo habilitado para el agente:** la base son los turnos que pasan las compuertas de estado (M2,
  «habilitado para el agente»). Dice qué tan bien trabaja el agente con lo que recibe.

## El embudo

| Escalón | Consulta | De dónde sale |
|---|---|---|
| Mensajes de clientes | M1 | Directo: mensajes guardados |
| Conversaciones distintas | M1 | Directo |
| Turnos agrupados (mensajes seguidos del cliente a menos de 60 s, sin un mensaje del bot o del operador en el medio) | M1, M2 | Reconstruido, aproximado: la sombra junta los mensajes que llegan mientras decide; la cantidad real de sus turnos es M4 |
| Excluidos antes del modelo: menú, operador, resuelta | M2 | Reconstruido con el historial de estados hasta el mensaje, sin margen. Menú como la compuerta 11: pendiente, o el bot escribió después del turno. Un mensaje de cierre del menú cuenta como menú activo (la compuerta lo distingue leyendo el texto) |
| Excluidos antes del modelo: reglas de texto (reclamo, urgencia, receta, adjunto, envío y las de `decide.ts`) | M5 | Directo: la decisión guarda la compuerta y el motivo |
| Llegaron al modelo | M4, M5 | Directo, dentro de la retención: la decisión guarda sus llamadas. Una falla del modelo cuenta como «llegó con error» |
| Respuesta generada, aclaración, derivación (con texto) | M4 | Directo |
| Resolución potencial sin una persona | M4 | Directo: respondió, no es aclaración y no pidió una persona. **Si la respuesta era correcta lo dice la revisión humana** |
| Descartados por presupuesto, prueba de fuga, vencimiento, intentos, una persona o la pausa | M4, M5 | Directo: en un descarte, primero el motivo de la revalidación |
| Errores técnicos | M4, M5 | Directo |
| Mensajes tapados por el filtro de privacidad | M6 | Directo, dentro de la retención |
| Reintentos y reglas de redacción | M7 | Directo, dentro de la retención: la causa es la regla del primer texto rechazado (la decisión guarda las reglas, no las frases) |
| Costo por día, franja, tarea, modelo, conversación y respuesta generada | M8 | Directo: gasto de las llamadas con precio registrado; las llamadas sin precio se cuentan aparte. Se divide antes de redondear |
| Tiempo de procesamiento | M9 | Directo |
| Potencial del menú de Emozion | M2, M3 | Reconstruido |

**Retención:** el detalle de cada decisión se vacía a los días que fija la configuración (7 en diciembre).
M4 a M7 hay que correrlas cada día; M1 a M3, M8 y M9 se pueden correr después.

## Lo que necesita instrumentación o revisión

- **Correcto, incompleto o incorrecto; derivación necesaria o innecesaria; preguntas repetidas; pérdida de
  contexto; consultas múltiples; datos de la planilla sin usar:** revisión humana de una muestra, con una
  guía fija, comparando lo que habría hecho el agente con lo que hizo el operador. Cada error se asigna a
  una causa: interpretación de la IA, regla, filtro de privacidad o falta de conocimiento.
- **Falsos positivos del filtro:** M6 cuenta los reemplazos. Para saber si un reemplazo tapó un dato que
  no era personal hay que revisar el caso a mano.
- **Recuperación de avisos por día:** el turno del barrido es una sola fila que se sobrescribe. Hoy se ve
  el último, no la serie. Para la serie habría que guardar un registro por turno: requiere autorización.
- **Turnos excluidos por reglas de texto en conversaciones que el agente nunca miró:** solo se miden
  procesando el texto, lo que requiere autorización aparte.
- **Continuidad real, conversión y abandono:** en la sombra el cliente nunca ve la respuesta del agente.
  Requieren simulaciones de conversaciones completas o una prueba con clientes.

## Limitaciones conocidas que la sombra va a mostrar

Los seis casos reportados el 22/12 están en el banco de conversaciones (`src/lib/agent/sim/conversation-cases.ts`,
casos «reportado-*»), con la configuración en que se vieron y con la de la sombra. Las variantes de la sombra corren
como en producción: sin mapa, sin los temas envíos y pedidos, y sin arrastre (lo que decide no entra al historial y el
estado no pasa al turno siguiente). Lo que hoy no da lo esperado queda marcado como pendiente:

- **Una consulta de otro tema después de un envío pendiente:** sin respuesta en el medio, la obra social se lee junto
  con el envío y pasa entera a la persona (M5: `INSURER_NO_DATA`).
- **Un mensaje nuestro que solo menciona la dirección:** el pedido siguiente se lee como respuesta a un pedido de datos
  y el producto se vuelve a preguntar.
- **Con pedidos y pagos fuera de los temas:** el pedido pasa a una persona sin nota con el producto.
- **El aviso en una derivación de un tema apagado:** la regla del aviso pide el permiso del tema, así que una
  derivación de envíos que pasa por el modelo no deja texto. La que sale por la regla del costo de envío (antes del
  modelo, sin tema) sí lo deja. En M4 eso separa «derivación» de «derivación con texto» según el camino, no según
  el caso. Queda pendiente la decisión de Dirección; en la sombra no se publica ninguno de los dos.
- **Solo en Actual:** con el tema envíos apagado, la respuesta de la obra social con el plan agrega que el envío en
  CABA es sin cargo y no marca el envío para una persona. Redactado pasa a una persona. La sombra corre en Redactado.

Los casos de envíos con el mapa encendido (barrio y después calle, barrio de CABA con el beneficio) dan lo
esperado en el banco. En la sombra, sin mapa y sin el tema envíos, pasan a una persona sin cotizar, sin confirmar el
envío sin cargo y sin consultar el mapa.
