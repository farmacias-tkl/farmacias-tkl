# Agente IA — conexión con la operación (entrega 1: estado, eventos y cola)

Estado al 20/12: código y pruebas locales. **Nada aplicado en producción**: el gate no está
aplicado, la variable de modo no existe y el agente no corre sobre conversaciones reales.

## Qué hay

| Pieza | Archivo | Qué hace |
|---|---|---|
| Tablas | `prisma/schema.prisma`, `prisma/gates/2026-12-19-agente-ia-conexion.sql` | `AgentConversationState` (cola y estado por conversación), `AgentTurn` (una decisión por mensaje), `AgentAction` (lo publicado; vacía en sombra), `AgentRuntimeConfig` (la configuración, con versiones) |
| Foto desde la base | `src/lib/agent/runtime/snapshot.ts` | Arma lo que ve el motor a partir de la conversación guardada |
| Cola | `src/lib/agent/runtime/store.ts` | Anotar trabajo, tomar una conversación con un permiso que vence, cerrar el turno, registrar fallos |
| Turno | `src/lib/agent/runtime/worker.ts` | Decide, vuelve a mirar la conversación, registra. No publica |
| Disparo | `src/lib/agent/runtime/trigger.ts` y el receptor de Emozion | Un mensaje público del cliente deja trabajo anotado, solo con el modo prendido |
| Estado de entrega | `emozion-mappers.ts`, `processor.ts` | `message_updated` actualiza el estado de un mensaje publicado por el agente |

## Modo: dos frenos

| Freno | Dónde | Qué hace |
|---|---|---|
| Interruptor del servidor | Variable `AGENT_RUNTIME_MODE` en Vercel | Es el tope. Sin ella, o con un valor distinto de `sombra`, apagado: el receptor no toca las tablas nuevas. Además solo corre en el despliegue de producción |
| Configuración | Tabla `AgentRuntimeConfig`, pantalla Agente IA → Operación | Modo (apagado, sombra, sugerencias, respuestas), temas, motor, mapas, tope de gasto, plazos. Cada cambio es una versión nueva, queda en auditoría y vale al instante. Solo Dirección la cambia |

Vale el modo más bajo de los dos. **Sin configuración, o si la última versión no tiene exactamente la
forma esperada, apagado**: no se completa con valores por defecto ni se usa una versión anterior. Los
modos que publican todavía no existen: pedirlos se comporta como sombra.

## La prueba de fuga es condición

Prendido, antes de cada decisión —y otra vez antes de decidir de nuevo— se comprueba que la prueba de
fuga esté aprobada y vigente para el filtro de ahora: el código del filtro, el control final y la lista
de obras sociales del conocimiento vigente. Es la misma regla que frena la evaluación
(`eval/assemble.ts`, `loadLeakClearance`), incluida la de una fuga marcada después de empezar la prueba.

- Sin la prueba aprobada, o si dejó de valer (cambió el filtro o la lista de obras sociales): la
  conversación no sale al modelo, tampoco en sombra. El mensaje queda registrado como descartado con
  el motivo `LEAK_GATE`.
- Si no se puede comprobar (la base no respondió): tampoco sale. Motivo `LEAK_GATE_ERROR`.
- Además del control del trabajador, el modelo de esa decisión no deja salir ninguna llamada mientras
  la comprobación no haya dado bien (`runtime/guard.ts`).

La pantalla Operación muestra el estado de la prueba. Consecuencia a tener presente: cargar una versión
del conocimiento que cambie la lista de obras sociales deja al agente sin mandar nada al modelo hasta
que haya una prueba de fuga nueva aprobada.

Apagar corta también el trabajo en curso: lo que se estaba decidiendo se descarta, y lo pendiente no se
toma. Si se vuelve a prender, los mensajes viejos (más de `maxAgeMinutes`, 30 por defecto) quedan como
vencidos sin llamar al modelo.

## Configuración (`runtime/config.ts`)

| Campo | Qué es | Inicial |
|---|---|---|
| `mode` | apagado, sombra, sugerencias, respuestas | apagado |
| `topics` | Temas en los que puede contestar; el resto pasa a una persona | ninguno |
| `replyStyle` | Motor: actual o redactado | actual |
| `scopes` | Cuenta, inbox y canal de Emozion donde actúa. Lo demás queda fuera | ninguno |
| `agentSenderId` | Id del bot del agente, para distinguir sus mensajes de los del menú | sin cargar |
| `geo` | Tres interruptores (sucursales cercanas, zona de envío, costo del envío) **por cada modo** | todo apagado |
| `dailyCapMicroUsd` | Tope de gasto del día en el modelo | USD 2 |
| `maxAgeMinutes` | Un mensaje más viejo no se decide | 30 |
| `retentionDays` | Días que se guarda el texto que generó el agente | 7 |

El servicio de mapas para conversaciones reales es Georef, y se arma solo si algún uso está prendido
en el modo vigente. Si Georef falla, el motor sigue contestando lo que se resuelve con la planilla y
pasa a una persona solo lo que necesita el mapa. Los tres interruptores viajan al motor como
`geoUses`; que cada uso los respete es del motor (frente A). `runtime/geo-switches.test.ts` recorre las
ocho combinaciones de punta a punta, desde esta configuración hasta las consultas al mapa: con un uso
apagado, su recorrido no consulta el mapa aunque los otros estén prendidos.

## Tope de gasto (`runtime/budget.ts`)

Antes de cada decisión —también de un reintento y de decidir de nuevo— se suma lo gastado hoy (día de
Argentina) y se reserva lo máximo que puede costar una decisión (USD 0,47 en el motor actual, con el
pedido más grande posible; una decisión real cuesta centavos). Si no entra, no se llama al modelo y el
mensaje queda registrado como descartado por tope. Una llamada que falló sin informar su consumo cuenta
por su máximo. Cada decisión admite una sola llamada de cada tarea, y un mensaje se reintenta como mucho
3 veces.

Límite conocido: la reserva no queda guardada. Si K conversaciones pasan la cuenta en el mismo instante,
el gasto puede superar el tope, como mucho, en (K − 1) × el costo máximo de una decisión (USD 0,47 en
el motor actual; USD 0,66 en el redactado). Como la cuenta ya deja de autorizar USD 0,47 antes del tope,
con decisiones de costo normal (centavos) hace falta que coincidan decenas para pasarlo. El tope del
workspace en la consola del proveedor es la red de seguridad.

Las llamadas hechas en sombra quedan marcadas `sombra` en el registro de consumo, separadas de las de
Probar y de Evaluación.

## Cómo se ejecuta

1. Llega un mensaje del cliente → la ingesta lo guarda como siempre → se anota trabajo para esa
   conversación → se le contesta a Emozion → **después** de contestar, la misma función decide
   (`after-response.ts`). La ingesta no espera al modelo.
2. Cada 5 minutos, una tarea de GitHub Actions (`agent-runtime-sweep.yml`, secreto propio
   `AGENT_RUNTIME_SWEEP_SECRET`) pide el barrido: vacía el texto vencido —también con el agente
   apagado— y decide lo que quedó pendiente. Una conversación que otro proceso está decidiendo no se toca y un mensaje ya decidido no se
   decide de nuevo, así que el barrido no duplica decisiones ni gasto. Sin el secreto cargado, la tarea
   termina sin hacer nada.

A verificar en el primer despliegue: que la decisión posterior a la respuesta corra completa en Vercel.
Si no lo hiciera, el barrido la toma igual, con hasta 5 minutos de demora (aceptable en sombra, no para
responder).

## Texto generado y conservación

`AgentTurn.text`, `note` y `decision` guardan lo que el agente habría mandado. No guardan mensajes del
cliente, pero una respuesta puede repetir algo de la consulta. Por eso:

- se guardan `retentionDays` días (7) y el barrido los vacía; la fila queda con sus códigos para contar;
- **apagar el agente no frena la limpieza**: con la variable del servidor apagada o la configuración en
  apagado, el barrido sigue vaciando lo vencido. Para eso lee solo la configuración (el plazo) y
  escribe solo sobre las decisiones vencidas: no lee conversaciones, no toma trabajo y no arma el
  modelo. Fuera de producción, o antes del cambio de base (sin las tablas), no hace nada y no falla;
- la pantalla no muestra un texto vencido aunque todavía no se haya vaciado;
- lo ven Supervisión, Administrador y Dirección (Agente IA → Operación).

## En sombra, cada turno empieza de cero

Lo que el agente "preguntó" en sombra nunca le llegó al cliente, así que lo que quedó de un turno no
entra al siguiente: la ficha se arma cada vez leyendo la conversación real. El estado guardado entre
turnos se usa recién cuando el agente publique respuestas.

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
4. Vuelta atrás: la sentencia del encabezado (borra solo las cuatro tablas nuevas).

El código puede desplegarse antes o después del gate: apagado no usa las tablas.

## Variables y secretos nuevos (los carga Dirección; nunca en el repo)

| Nombre | Dónde | Para qué |
|---|---|---|
| `AGENT_RUNTIME_MODE` | Vercel, producción | `sombra` para permitir la sombra. Sin ella, apagado |
| `AGENT_RUNTIME_SWEEP_SECRET` | Vercel (producción) y secretos del repositorio en GitHub | El barrido periódico |

## Pendiente (entrega 3, con autorización propia)

Publicar: notas internas y respuestas, el adaptador de Emozion, las etiquetas `ia_*`, la conciliación
de envíos inciertos y la identificación del bot del agente en las métricas del tablero (hoy sus
mensajes llegarían como del menú; en sombra no hay ninguno).
