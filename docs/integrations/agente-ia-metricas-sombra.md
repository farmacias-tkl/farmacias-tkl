# Métricas de la sombra del agente IA

Consultas en `agente-ia-metricas-sombra.sql`. Son de solo lectura y devuelven únicamente cantidades,
porcentajes, duraciones y costos: nunca textos, teléfonos, nombres ni identificadores. No amplían lo que se
guarda.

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
| Turnos agrupados (mensajes a menos de 60 s) | M1, M2 | Reconstruido, aproximado: la sombra junta los mensajes que llegan mientras decide; la cantidad real de sus turnos es M4 |
| Excluidos antes del modelo: menú, operador, resuelta | M2 | Reconstruido con el historial de estados |
| Excluidos antes del modelo: reglas de texto (reclamo, urgencia, receta, adjunto, envío y las de `decide.ts`) | M5 | Directo: la decisión guarda la compuerta y el motivo |
| Llegaron al modelo | M4, M5 | Directo, dentro de la retención: la decisión guarda sus llamadas |
| Se generó una respuesta | M4 | Directo |
| Habría resuelto sin una persona | M4 | Directo: respondió y no pidió una persona. **Si la respuesta era correcta lo dice la revisión humana** |
| Descartados por presupuesto, prueba de fuga, vencimiento o intentos | M4, M5 | Directo: motivo del descarte |
| Errores técnicos | M4, M5 | Directo |
| Mensajes tapados por el filtro de privacidad | M6 | Directo, dentro de la retención |
| Reintentos y reglas de redacción | M7 | Directo, dentro de la retención |
| Costo por día, franja, tarea, modelo, conversación y respuesta | M8 | Directo |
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
casos «reportado-*»), con la configuración en que se vieron y con la de la sombra. Lo que hoy no da lo esperado
queda marcado como pendiente:

- **Redactado con un tema apagado:** prepara una sugerencia en lugar de pasar el caso a una persona. En la
  sombra no se publica nada, pero ese turno no cuenta como derivado (M4: «a una persona» sin la marca).
- **Una consulta de otro tema después de un envío pendiente:** pasa entera a la persona y no se contesta. M5
  la muestra como derivación por la consulta de envío anterior.
- **Un mensaje nuestro que solo menciona la dirección:** el pedido siguiente se lee como respuesta a un pedido
  de datos y el producto se vuelve a preguntar.
- **Con pedidos y pagos fuera de los temas:** el pedido pasa a una persona sin nota con el producto.

Los casos de envíos con el mapa encendido (barrio y después calle, barrio de CABA con el beneficio) dan lo
esperado en el banco; la sombra no los ve porque corre sin mapa y sin el tema envíos.
