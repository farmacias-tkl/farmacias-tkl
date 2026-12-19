# Agente IA — conexión con la operación (entrega 1: estado, eventos y cola)

Estado: código y pruebas locales, con la revisión de Codex de las entregas 1 y 2 incorporada. **Nada aplicado en producción**: el gate no está
aplicado, la variable de modo no existe y el agente no corre sobre conversaciones reales.

## Qué hay

| Pieza | Archivo | Qué hace |
|---|---|---|
| Tablas | `prisma/schema.prisma`, `prisma/gates/2026-12-19-agente-ia-conexion.sql` | `AgentConversationState` (cola y estado por conversación), `AgentTurn` (una decisión por mensaje), `AgentAction` (lo publicado; vacía en sombra), `AgentRuntimeConfig` (la configuración, con versiones) |
| Foto desde la base | `src/lib/agent/runtime/snapshot.ts` | Arma lo que ve el motor a partir de la conversación guardada |
| Cola | `src/lib/agent/runtime/store.ts` | Anotar trabajo, tomar una conversación con un permiso que vence, cerrar el turno, registrar fallos |
| Turno | `src/lib/agent/runtime/worker.ts` | Decide, vuelve a mirar la conversación, registra. No publica |
| Disparo | `src/lib/agent/runtime/trigger.ts` y el receptor de Emozion | Dejan trabajo anotado, solo con el modo prendido: un mensaje público del cliente, un evento que destrabó mensajes pendientes y una conversación que se abre |
| Estado de entrega | `emozion-mappers.ts`, `processor.ts` | `message_updated` se reconoce y queda procesado. Todavía no escribe nada: el agente no publica |

## Modo: dos frenos

| Freno | Dónde | Qué hace |
|---|---|---|
| Interruptor del servidor | Variable `AGENT_RUNTIME_MODE` en Vercel | Es el tope. Sin ella, con un valor distinto de `sombra`, o fuera del despliegue de producción, apagado: el receptor no toca las tablas nuevas. Es un solo criterio (`runtimeMode`), el mismo para el receptor, el trabajador y la pantalla |
| Configuración | Tabla `AgentRuntimeConfig`, pantalla Agente IA → Operación | Modo (apagado, sombra, sugerencias, respuestas), temas, motor, mapas, tope de gasto, plazos. Cada cambio es una versión nueva, queda en auditoría y vale al instante. Solo Dirección la cambia |

Vale el modo más bajo de los dos. **Sin configuración, o si la última versión no tiene exactamente la
forma esperada, apagado**: no se completa con valores por defecto ni se usa una versión anterior. Los
modos que publican todavía no existen: pedirlos se comporta como sombra.

Al guardar, el usuario se vuelve a leer **dentro** de la transacción que guarda, con su fila bloqueada:
si le sacaron el rol o lo dieron de baja mientras llegaba el pedido, no se guarda nada. Dos guardados a
la vez quedan en fila, y el registro de auditoría lleva como modo anterior el de la versión
inmediatamente anterior.

Una versión vale para los mensajes que entran **después** de guardarla: prender el agente, o cambiarle
la configuración, no lo hace decidir lo que ya estaba en la conversación.

La cuenta de Emozion no se configura: es la única que acepta la ingesta (`EMOZION_ACCOUNT_ID`). Una
configuración que nombre otra cuenta, o el mismo inbox en dos canales, no se guarda.

## La prueba de fuga es condición

Prendido, antes de cada decisión —y otra vez antes de decidir de nuevo— se comprueba que la prueba de
fuga esté aprobada y vigente para el filtro **de esa decisión**: el código del filtro, el control final
y la lista de obras sociales del conocimiento con que se armó ese turno (no la que esté vigente en el
momento de preguntar). Es la misma regla que frena la evaluación (`eval/assemble.ts`,
`loadLeakClearance`), incluida la de una fuga marcada después de empezar la prueba.

- Sin la prueba aprobada, o si dejó de valer (cambió el filtro o la lista de obras sociales): la
  conversación no sale al modelo, tampoco en sombra. El mensaje queda registrado como descartado con
  el motivo `LEAK_GATE`.
- Si no se puede comprobar (la base no respondió): tampoco sale. Motivo `LEAK_GATE_ERROR`.
- Además del control del trabajador, **antes de cada llamada** al modelo y de cada consulta al mapa se
  vuelve a mirar que el agente siga prendido y que la prueba siga valiendo (`runtime/guard.ts`,
  `runtime/production.ts`). Si en el medio de una decisión Dirección apaga el agente o se marca una
  fuga, la llamada siguiente no sale y esa decisión queda descartada con el motivo (`SWITCHED_OFF`,
  `LEAK_GATE`, `LEAK_GATE_ERROR`).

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

Resguardo (`runtime/engine-geo.ts`): a un motor que todavía no lee los interruptores (esta rama sin el
frente A) no se le arma el mapa salvo que los tres usos estén prendidos. Con una combinación parcial se
queda sin mapa, así un uso apagado no consulta Georef por otro recorrido. La misma prueba lo cubre.

## Tope de gasto (`runtime/budget.ts`)

Antes de cada decisión —también de un reintento y de decidir de nuevo— se suma lo gastado hoy (día de
Argentina) y se reserva lo máximo que puede costar una decisión (USD 0,47 en el motor actual, con el
pedido más grande posible; una decisión real cuesta centavos). Si no entra, no se llama al modelo y el
mensaje queda registrado como descartado por tope. Cuentan por su máximo, no por cero: una llamada que
falló sin informar su consumo, una respuesta que llegó sin los contadores de consumo, y una llamada que
salió y no se pudo anotar en el registro de consumo (queda contada en la decisión,
`AgentTurn.unrecordedCalls`, y después de ella no sale ninguna más en ese turno). Cada decisión admite
una sola llamada de cada tarea (en el motor redactado, además, un reintento de redacción, que está
incluido en la reserva).

Un mensaje se intenta como mucho 3 veces, y el intento se cuenta **antes** de la primera llamada al
modelo: si el proceso se cae después de una llamada paga, la cuenta ya está hecha. Un reenvío del mismo
evento no reinicia la cuenta; un mensaje nuevo del cliente tiene la suya. Agotados los intentos, el
mensaje queda registrado y no se vuelve a tomar.

Límite conocido: la reserva no queda guardada. Si K conversaciones pasan la cuenta en el mismo instante,
el gasto puede superar el tope, como mucho, en (K − 1) × el costo máximo de una decisión (USD 0,47 en
el motor actual; USD 0,66 en el redactado). Como la cuenta ya deja de autorizar USD 0,47 antes del tope,
con decisiones de costo normal (centavos) hace falta que coincidan decenas para pasarlo. El tope del
workspace en la consola del proveedor es la red de seguridad.

La forma más simple de cerrar ese límite es contar como reservadas las conversaciones que se están
decidiendo en ese momento (el tope pasa a limitar también cuántas se deciden a la vez). No está hecho:
no hace falta para la sombra, y conviene antes de publicar respuestas.

Si la base no responde en absoluto, tampoco se puede anotar el gasto: ahí el límite son los tres
intentos por mensaje y el tope del workspace.

Las llamadas hechas en sombra quedan marcadas `sombra` en el registro de consumo, separadas de las de
Probar y de Evaluación.

## Cómo se ejecuta

1. Llega un mensaje del cliente → la ingesta lo guarda como siempre → se anota trabajo para esa
   conversación → se le contesta a Emozion → **después** de contestar, la misma función decide
   (`after-response.ts`). La ingesta no espera al modelo. El tiempo que tiene el agente se cuenta desde
   que entró el pedido, no desde que terminó la ingesta.
2. Cada 5 minutos, una tarea de GitHub Actions (`agent-runtime-sweep.yml`, secreto propio
   `AGENT_RUNTIME_SWEEP_SECRET`) pide el barrido: vacía el texto vencido —también con el agente
   apagado—, busca mensajes del cliente que hayan quedado sin anotar y decide lo que quedó pendiente.
   Una conversación que otro proceso está decidiendo no se toca y un mensaje ya decidido no se
   decide de nuevo, así que el barrido no duplica decisiones ni gasto. Sin el secreto cargado, la tarea
   termina sin hacer nada.

También dejan trabajo anotado: el evento que destrabó mensajes que habían quedado pendientes (un mensaje
que llegó antes que el alta de su conversación) y la conversación que se abre. Esto último porque el
mensaje que reabre puede decidirse cuando la conversación todavía figura resuelta: queda como silencio,
y cuando llega el cambio de estado se decide de nuevo, en la misma fila.

La anotación es una sola escritura y la ingesta la espera antes de contestar (si no, la decisión
posterior podría correr sin la fila). Si esa escritura falla, la ingesta no falla: el barrido encuentra
el mensaje. Límite conocido: si se pierde el **primer** aviso de una conversación que el agente no
conocía, no hay dónde buscarlo (la conversación guardada no trae el inbox) y entra con el mensaje
siguiente.

Una conversación que un operador tomó desde la bandeja de la plataforma cuenta como de una persona,
aunque Emozion no lo sepa: el agente queda en silencio.

A verificar en el primer despliegue: que la decisión posterior a la respuesta corra completa en Vercel.
Si no lo hiciera, el barrido la toma igual, con hasta 5 minutos de demora (aceptable en sombra, no para
responder).

## Texto generado y conservación

`AgentTurn.text`, `note` y `decision` guardan lo que el agente habría mandado. No guardan mensajes del
cliente, pero una respuesta puede repetir algo de la consulta. Por eso:

- se guardan `retentionDays` días (7) y el barrido los vacía; la fila queda con sus códigos para contar;
- si la configuración vigente no se puede leer, vale el plazo más corto (1 día) para vaciar y para
  mostrar: no saber el plazo nunca hace que un texto dure más de lo que eligió Dirección;
- la nota interna se guarda sin el enlace del recorrido en el mapa, que lleva la dirección del cliente
  (`runtime/stored-note.ts`);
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
3. La base rechaza una acción en modo `sombra`, una respuesta al cliente fuera del modo
   `respuestas`, y una acción que no cuelgue de una decisión de su misma conversación y su mismo modo
   (restricciones del gate).

## Garantías probadas en local (`runtime/runtime.smoke.ts`)

- Un mensaje se decide una vez; el mismo evento repetido no decide de nuevo.
- Dos procesos no deciden la misma conversación a la vez.
- Si llega otro mensaje mientras decide, decide de nuevo con todo y la decisión anterior queda como reemplazada.
- Si una persona toma la conversación mientras decide, la decisión se descarta.
- Después de una reapertura, lo guardado del tramo anterior no se usa.
- Un proceso caído suelta la conversación cuando vence su permiso (2 minutos); quien lo perdió no escribe.
  Un permiso vencido que nadie más tomó sigue siendo de quien lo tenía: su decisión, ya pagada, se guarda.
- Un fallo técnico queda con un código de una lista cerrada (nunca el texto ni el nombre del error) y el
  mensaje se intenta hasta 3 veces; un mensaje nuevo tiene su propia cuenta.
- Las conversaciones no comparten estado.
- El mensaje que reabre una conversación se decide con la conversación abierta, aunque se haya visto
  antes cuando figuraba resuelta.
- Un mensaje cuyo aviso se perdió lo encuentra el barrido, y lo decide una sola vez.
- Lo que entró antes de la configuración vigente no se decide.
- Las comprobaciones del encabezado del gate dan lo que dicen, antes y después de aplicarlo, y la
  vuelta atrás deja la base como estaba.

## `message_updated`

- Se toma solo el id del mensaje y su estado (`sent`, `delivered`, `read`, `failed`). Nunca el texto.
- No modifica `Conversation` ni `ConversationMessage`, así que no cambia ninguna métrica.
- Un evento sin estado de entrega (una edición) queda ignorado.
- Todavía no escribe en ninguna tabla del agente, esté el gate aplicado o no: el agente no publica
  nada, así que no hay ningún mensaje suyo que actualizar. La actualización (`store.ts`,
  `applyDelivery`) se conecta con la entrega que publique.
- Para que llegue hay que suscribirlo en el webhook de Emozion (acción de Dirección).

## Aplicar el gate (lo hace Dirección, con respaldo)

1. Respaldo de la base (una branch en Neon).
2. Correr la comprobación «antes de aplicar» del encabezado del archivo.
3. Ejecutar `prisma/gates/2026-12-19-agente-ia-conexion.sql` completo (es una transacción; solo crea
   tablas, índices y restricciones nuevas). Espera como mucho 5 segundos por un bloqueo: si no lo
   consigue se corta entero, sin dejar nada a medias, y se vuelve a correr. Lo único que toca una tabla
   existente es la referencia a `Conversation`, que va última.
4. Correr las comprobaciones «después de aplicar» del encabezado.
5. Dejar el registro en AuditLog.
6. Vuelta atrás: la sentencia del encabezado (borra solo las cuatro tablas nuevas).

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

Condiciones para publicar que salen de la revisión de Codex y no hacen falta en sombra:

- Antes de publicar, mirar la conversación en vivo en Emozion (etiquetas y asignado). Hoy un
  `message_created` sobre una conversación que ya existe no actualiza las etiquetas ni el asignado que
  trae adentro: una pausa (`ia_pausa`) puesta justo antes puede no estar todavía en la base cuando se
  decide. En sombra solo afecta a lo que queda registrado.
- Contar como reservadas en el tope de gasto las decisiones en curso.
- Conectar `message_updated` con las acciones publicadas.
