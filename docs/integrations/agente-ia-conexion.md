# Agente IA — conexión con la operación (entrega 1: estado, eventos y cola)

Estado al 19/12: código y pruebas locales. **Nada aplicado en producción**: el gate no está
aplicado, la variable de modo no existe y el agente no corre sobre conversaciones reales.

## Qué hay

| Pieza | Archivo | Qué hace |
|---|---|---|
| Tablas | `prisma/schema.prisma`, `prisma/gates/2026-12-19-agente-ia-conexion.sql` | `AgentConversationState` (cola y estado por conversación), `AgentTurn` (una decisión por mensaje), `AgentAction` (lo publicado; vacía en sombra) |
| Foto desde la base | `src/lib/agent/runtime/snapshot.ts` | Arma lo que ve el motor a partir de la conversación guardada |
| Cola | `src/lib/agent/runtime/store.ts` | Anotar trabajo, tomar una conversación con un permiso que vence, cerrar el turno, registrar fallos |
| Turno | `src/lib/agent/runtime/worker.ts` | Decide, vuelve a mirar la conversación, registra. No publica |
| Disparo | `src/lib/agent/runtime/trigger.ts` y el receptor de Emozion | Un mensaje público del cliente deja trabajo anotado, solo con el modo prendido |
| Estado de entrega | `emozion-mappers.ts`, `processor.ts` | `message_updated` actualiza el estado de un mensaje publicado por el agente |

## Modo

`AGENT_RUNTIME_MODE` (variable de entorno). Sin la variable, o con cualquier valor distinto de
`sombra`, el agente está **apagado** y el receptor no toca las tablas nuevas. Los modos que publican
todavía no existen: pedirlos es quedar apagado.

## Separación de la sombra

1. El código que corre en sombra no importa ningún adaptador del canal ni hace pedidos a servicios
   (lo verifica `runtime/trigger.test.ts`).
2. En sombra no se crea ninguna fila en `AgentAction`.
3. La base rechaza una acción en modo `sombra` y una respuesta al cliente fuera del modo
   `respuestas` (restricciones del gate).

## Garantías probadas en local (`runtime/runtime.smoke.ts`)

- Un mensaje se decide una vez; el mismo evento repetido no decide de nuevo.
- Dos procesos no deciden la misma conversación a la vez.
- Si llega otro mensaje mientras decide, decide de nuevo con todo y la decisión anterior queda como reemplazada.
- Si una persona toma la conversación mientras decide, la decisión se descarta.
- Después de una reapertura, lo guardado del tramo anterior no se usa.
- Un proceso caído suelta la conversación cuando vence su permiso (2 minutos); quien lo perdió no escribe.
- Un fallo técnico queda con un código (nunca el texto del error) y se reintenta hasta 3 veces; un mensaje nuevo reinicia la cuenta.
- Las conversaciones no comparten estado.

## `message_updated`

- Se toma solo el id del mensaje y su estado (`sent`, `delivered`, `read`, `failed`). Nunca el texto.
- No modifica `Conversation` ni `ConversationMessage`, así que no cambia ninguna métrica.
- Un evento sin estado de entrega (una edición) queda ignorado.
- Con el gate sin aplicar queda procesado sin error.
- Para que llegue hay que suscribirlo en el webhook de Emozion (acción de Dirección).

## Aplicar el gate (lo hace Dirección, con respaldo)

1. Respaldo de la base.
2. Ejecutar `prisma/gates/2026-12-19-agente-ia-conexion.sql` completo (es una transacción; solo crea tablas, índices y restricciones nuevas).
3. Correr las verificaciones del encabezado del archivo.
4. Vuelta atrás: la sentencia del encabezado (borra solo las tres tablas nuevas).

El código puede desplegarse antes o después del gate: apagado no usa las tablas.

## Pendiente (entrega 2)

Dependencias de producción (modelo, conocimiento, tope de consumo), configuración con interruptor
general, modos, temas e interruptores de geolocalización, barrido periódico de lo pendiente,
identificación del agente en las métricas, y el criterio de retención de `AgentTurn.text` y
`AgentTurn.note` (texto generado por el agente).
