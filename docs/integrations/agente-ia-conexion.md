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
la configuración, no lo hace decidir lo que ya estaba en la conversación. Se mide con la hora en que el
mensaje entró a la plataforma, no con la que le puso Emozion. Si Dirección guarda otra versión mientras
una decisión está en curso, esa decisión no vale (`STALE`): no se guarda su texto ni se decide de nuevo.
Y si la versión nueva apaga un uso del mapa, la decisión en curso no consulta más el mapa desde ese
momento.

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

## La pausa del operador y una persona asignada

- Una conversación con la etiqueta `ia_pausa`, o que tiene una persona (asignada en Emozion, o tomada
  desde la bandeja de la plataforma, aunque en Emozion siga figurando un bot), no sale al modelo ni al
  mapa. Se lee de la base **antes de cada salida**, no solo al empezar (`store.ts`, `heldBack`): si el
  operador la pausa o la toma mientras se decide, la llamada siguiente no sale y la decisión queda
  descartada con el motivo (`PAUSED`, `HUMAN_ASSIGNED`). Con una persona asignada tampoco sale nada
  para leer un pedido. Si no se puede leer, no sale (`GONE`).
- La ingesta no toma las etiquetas ni el asignado que vienen dentro de un mensaje de una conversación
  que ya existe: los guarda con el alta, el cambio de estado o la actualización de la conversación,
  que son otros eventos y pueden llegar después. Verificado en el código de la ingesta
  (`call-center/processor.ts`): lo que viene embebido en un mensaje se usa solo para crear una
  conversación que faltaba. O sea que la base **no** garantiza tener la pausa cuando se anota el
  trabajo de ese mensaje. Lo que traía el evento vale **para el mensaje de ese evento** (se lo
  identifica por su id en Emozion), y se cubre de cuatro maneras, las cuatro probadas:
  1. **La corrida inmediata** recibe lo que traía el evento (la pausa, de la lista cruda entera; si
     tenía una persona asignada; y de qué mensaje es: `call-center/agent-seen.ts`, `SeenInEvent`). Si
     ese mensaje es el que se decidiría (o el último que entró, aunque venga vacío), no se decide:
     queda registrado como descartado con el motivo (`PAUSED`, `HUMAN_ASSIGNED`), sin texto, antes de
     llegar al motor. Pesa más que todo lo demás: que la conversación figure resuelta, que el mensaje
     ya se haya decidido, o que la respuesta no necesite al modelo (un saludo). A un mensaje posterior
     que entró sin la pausa no se le aplica la del anterior.
  2. **El barrido**, que no recibe lo que traía el evento. Si la corrida inmediata no llegó a decidir,
     el barrido retomaría el trabajo sin saber de la pausa. Por eso el aviso de ese mensaje, en la
     misma sentencia que lo anota, lo deja **como ya visto** (`store.ts`, `markHeldByExternalId`):
     quien lo tome después no tiene nada que decidir, y no sale ninguna llamada. Vale si ese mensaje
     es el que se decidiría ahora o el último que entró: una pausa que vino con un mensaje anterior no
     deja visto el que entró después con algo adentro. Y si ese mensaje ya se había decidido cuando
     la conversación figuraba resuelta (un reenvío que ahora trae la pausa), el mismo aviso anula esa
     decisión con el motivo: la apertura no lo decide de nuevo aunque la corrida inmediata no llegue.
  3. **Otro proceso que ya estaba decidiendo** esa conversación con lo de antes: el mismo aviso le
     saca el permiso. Antes de cada salida al modelo o al mapa se comprueba que el permiso siga
     siendo de quien decide (`heldBack` con su permiso): si no lo es, no sale nada más y no se guarda
     nada. Una conversación que otro proceso tiene tomada, el barrido no la toca.
  4. **Mientras el aviso todavía no quedó anotado** (falló, o el mensaje se recibió y todavía no se
     procesó): la marca de ese evento (ver "El aviso que se pierde") ya frena. Se miran **todas**
     las marcas de esa conversación que traían la pausa o una persona, no las últimas: muchas
     marcas neutras detrás no tapan la del mensaje que se decide (`store.ts`, `pendingHold` y
     `heldBack`). Si la marca es la del mensaje que se decidiría o la del último que entró, ese
     mensaje no se decide. Si es la de otro mensaje, falta que su aviso quede anotado para saber a
     cuál le toca: la base está atrasada (punto 5).
  5. **La base atrasada respecto de lo ya recibido.** Mientras haya un evento de esa conversación
     recibido y todavía sin procesar (está entrando, o falló y puede reintentarse), a la base puede
     faltarle una pausa, una persona asignada, un cierre o un mensaje. Con la base atrasada **no se
     decide ni sale nada**: ni al modelo, ni al mapa, ni se guarda una decisión. No es un motivo
     para descartar el mensaje: no queda ningún registro de decisión, el trabajo sigue anotado y
     pasa al final de la cola. Después de un mensaje se espera un instante (hasta 1,2 segundos) a
     que la ingesta termine, que es lo normal; el barrido no espera, vuelve en la pasada siguiente.
     Un aviso de entrega (`message_updated`) no cuenta: no trae nada que cambie una decisión.
     Tampoco cuenta un evento que la ingesta sí procesó (tiene su hora de procesado, que solo se
     escribe al aplicar su efecto) y quedó figurando con error: hasta el 20/12 una segunda
     ejecución podía marcar así un evento ya procesado. Uno que falló sin haberse procesado nunca
     sigue contando. El barrido informa cuántas conversaciones dejó para después por esto
     (`behind`).
     **Lo que se leyó antes de una espera no vale después de ella.** Si hubo que esperar y la base
     se puso al día, la conversación se lee de nuevo (la ingesta pudo aplicar una pausa, una
     persona u otro mensaje), y la autorización de cada salida al modelo (el agente prendido y la
     prueba de fuga aprobada) se comprueba de nuevo antes de cada lectura del estado: entre la
     comprobación y la salida no queda ninguna espera (`store.ts`, `settledAfter`; `worker.ts`,
     `upToDate`).
  6. **Se pregunta con cada foto, no solo al empezar:** antes de decidir, antes de decidir de nuevo
     (si entró otro mensaje en el medio, lo que traía su evento vale para él) y antes de guardar una
     decisión tal cual. Una respuesta que no necesita al modelo pasa por los mismos tres controles.
     Antes de guardar, además, la conversación tiene que seguir como en la lectura con que se
     revalidó (estado, asignado, etiquetas y cantidad de mensajes; `store.ts`, `sameAsLoaded`): un
     cambio que la ingesta recibió y procesó entero mientras se armaba la respuesta no deja ningún
     evento pendiente, pero la foto ya no vale, y se revalida con una nueva. Después de tres
     relecturas que quedaron viejas, la decisión queda para la corrida siguiente.
     Límite conocido: entre esa última comprobación y el guardado no hay un candado sobre la
     conversación. Un cambio que entre en ese instante queda para el control de la publicación,
     que vuelve a leer todo antes de enviar (B3); en sombra no se publica nada.
- **Un asignado del que no se sabe el tipo frena igual que una persona**, también si aparece en la
  base en el medio de una decisión: no se supone que es un bot.
- **Un mensaje saliente sin remitente identificable no es de una persona.** La ingesta lo guarda
  como de un operador porque no sabe de quién es. Al armar la foto, un mensaje así (sin el
  remitente de Emozion y sin el usuario de la plataforma que lo envió desde la bandeja) queda
  como de autor desconocido: no cuenta como una respuesta humana (no da por contestada una
  consulta clínica) y el agente calla y lo deja para una persona (`snapshot.ts`; compuerta 5 del
  motor). Límite: si el remitente trae un id pero un tipo que no se reconoce, sigue contando como
  de un operador; distinguirlo necesita guardar el tipo.
- **Una persona en el evento se entiende igual que en la ingesta** (`hasPersonAssignee`): un asignado
  que no es un bot, aunque el evento no diga de qué tipo es. No se supone que no hay nadie.
- **El mapa:** antes de cada consulta se mira lo mismo que antes de una llamada al modelo, y que los
  usos del mapa sigan como cuando empezó la decisión. Los usos, el agente prendido, la pausa y el
  permiso salen de **una sola lectura**, la última antes de salir (`heldBack`), que trae todas las
  versiones de la configuración guardadas desde que empezó la decisión. Si Dirección apaga un uso
  durante una decisión, esa decisión no consulta más el mapa aunque lo vuelva a prender.
- Lo que no se ve desde acá: una pausa que todavía no llegó a la plataforma por ningún evento, una
  salida que ya partió, y la que entra entre la última lectura y la salida (un instante: no hay otra
  lectura en el medio). Para publicar, la consulta en vivo a Emozion es condición.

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

Una decisión que se posterga porque la base estaba atrasada **no gasta un intento**: se devuelve el
que se había contado. Postergar no es fallar, y un mensaje postergado varias veces no termina
descartado sin haberse decidido. Una postergación no se repite sola: mientras la base siga atrasada,
la corrida siguiente frena antes de llamar al modelo; para postergarse otra vez después de llamarlo
tiene que entrar otro evento en el medio de esa decisión. Lo que se gastó queda anotado y cuenta
contra el tope del día.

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

### El límite externo en la consola del proveedor (lo carga Dirección)

Es la red de seguridad de todo lo anterior, y tiene un alcance que hay que conocer antes de activar:

- **Es mensual, por mes calendario.** No hay límite diario ni por clave. Se puede poner a toda la
  organización o a un workspace; una clave pertenece a un workspace.
- **La plataforma usa una sola clave** (`ANTHROPIC_API_KEY`) para la operación del agente, para Probar
  y para las evaluaciones. Las tres comparten el límite: si se alcanza, se cortan **las tres**, no solo
  el agente. Con el agente en sombra el efecto visible es que deja de registrar decisiones (quedan como
  fallo técnico, hasta 3 intentos por mensaje) y que Probar y las evaluaciones dan error.
- **Qué pasa al alcanzarlo:** el proveedor rechaza cada pedido con un error 400 (`invalid_request_error`,
  con un mensaje que dice que se alcanzó el límite fijado) hasta que Dirección lo suba o lo quite, o
  hasta el cambio de mes. No es el error 429 de un límite de velocidad: no sirve esperar ni reintentar.
- **Referencia acordada:** diciembre, lo gastado hasta el momento de cargarlo (se lee en la pantalla
  de consumo de la consola) más USD 25; enero, USD 75 más lo que Dirección reserve para Probar y
  evaluaciones. El tope interno sigue en USD 2 por día para la sombra con el motor actual.
- **A confirmar por Dirección en la consola al cargarlo**, porque la documentación del proveedor no lo
  dice: (a) en qué workspace está la clave de la plataforma — si es el workspace por defecto, la
  documentación advierte que un límite puesto ahí puede no contar o no frenar todo el uso, y en ese
  caso el límite que vale es el de la organización, que alcanza también a cualquier otro uso de esa
  organización (la consola, otras claves); (b) que el uso puede pasarse algo del límite antes de que
  corte (la documentación no dice cuánto tarda en aplicarse). Lo más acotado es una clave en un
  workspace propio de la plataforma con su límite, y el de la organización por encima.
- Para separar el corte del agente del de Probar y evaluaciones harían falta dos claves en dos
  workspaces (cambio de variables en Vercel y de código: no está hecho ni pedido).

Fuente: documentación del proveedor, «Rate limits → Spend limits» y «Workspaces», leída el 19/12/2026.

## Cómo se ejecuta

1. Llega un mensaje del cliente → la ingesta lo guarda como siempre → se anota trabajo para esa
   conversación → se le contesta a Emozion → **después** de contestar, la misma función decide
   (`after-response.ts`). La ingesta no espera al modelo. El tiempo que tiene el agente se cuenta desde
   que entró el pedido, no desde que terminó la ingesta.
2. **El barrido** lo disparan los propios eventos de Emozion, como máximo uno cada 5 minutos entre todos
   los procesos (`sweep-turn.ts`): cualquier evento, después de contestado y después de la decisión de su
   mensaje, pregunta si toca. El turno se toma en la base en una sola sentencia, sobre una única fila de
   `SyncLog` (`agent-runtime-sweep`), donde quedan cuándo empezó el último, cuánto tardó y sus
   cantidades. Un error del barrido no llega a la ingesta. Sin eventos no hay barrido: lo pendiente se
   retoma con el primero que entre. Una tarea de GitHub Actions (`agent-runtime-sweep.yml`, secreto
   propio `AGENT_RUNTIME_SWEEP_SECRET`) lo pide además por su cuenta, cada 5 minutos en teoría: GitHub
   atrasa horas las tareas programadas de este repositorio (medido el 21/12), así que no se depende de
   ella. Vale el mismo límite: si ya hubo uno hace
   menos de 5 minutos, contesta `busy` y no hace nada. Cada barrido vacía el texto vencido —también con el agente
   apagado—, recupera los avisos que se perdieron (ver abajo), busca mensajes del cliente que hayan
   quedado sin anotar y decide lo que quedó pendiente.
   Una conversación que otro proceso está decidiendo no se toca y un mensaje ya decidido no se
   decide de nuevo, así que el barrido no duplica decisiones ni gasto. Sin el secreto cargado, la tarea
   termina sin hacer nada.

   **Aviso de fallas (22/12).** Una falla de la recuperación de avisos, la vea un evento o la tarea, deja un
   aviso pendiente en su propia fila de `SyncLog` (`agent-runtime-alert`, `sweep-alert.ts`): un identificador
   opaco y un número de falla. Cada respuesta de la tarea, también `busy`, lo trae (`alert`). Con un aviso,
   la corrida falla para que GitHub avise, y un segundo paso (`if: failure()`) lo confirma en
   `POST /api/sync/agent-runtime-sweep/ack`, con el mismo secreto: retira el aviso solo si coinciden el
   identificador y el número, y la corrida queda en falla igual. Una falla nueva antes de la confirmación sube
   el número: la confirmación vieja no la retira, y repetir una confirmación no hace nada. Sin confirmación
   efectiva (se perdió la respuesta, falló el pedido, se cortó la tarea) el aviso vuelve en la corrida
   siguiente. El registro público no imprime el aviso. Como GitHub atrasa las tareas programadas, el aviso
   llega con esa demora; y que GitHub registre la falla no garantiza que el correo llegue.

También dejan trabajo anotado: el evento que destrabó mensajes que habían quedado pendientes (un mensaje
que llegó antes que el alta de su conversación) y la conversación que se abre. Esto último porque el
mensaje que reabre puede decidirse cuando la conversación todavía figura resuelta: queda como silencio,
y cuando llega el cambio de estado se decide de nuevo, en la misma fila.

La anotación es una sola escritura y la ingesta la espera antes de contestar (si no, la decisión
posterior podría correr sin la fila). Si esa escritura falla, la ingesta no falla: el barrido encuentra
el mensaje.

### El aviso que se pierde (`runtime/lost-notes.ts`)

El aviso se anota después de que la ingesta procesó el mensaje. Si falla, o el proceso se corta justo
ahí, una conversación que el agente ya conocía la encuentra el barrido mirando sus mensajes. Una que no
conocía, no: el inbox viene solo en el evento, y el evento procesado se guarda sin su contenido.

Por eso, con el agente prendido por la variable del servidor, el evento de un mensaje público del
cliente lleva una **marca** hasta que su aviso quedó anotado:

- **Qué guarda:** el identificador del inbox (solo si es un identificador técnico corto) y dos
  sí/no: si el evento traía la pausa del operador y si traía una persona asignada. Nada más: ni el
  texto, ni el contacto, ni las etiquetas, ni el nombre de nadie.
- **Dónde:** dentro del contenido del evento (`WebhookEvent.payload`), que ya existía. No hay tablas
  ni columnas nuevas y el SQL del gate no cambia. Al dar el evento por procesado, la ingesta vacía el
  contenido como siempre y deja solo la marca.
- **Cuándo se saca:** apenas el receptor anotó el trabajo. Cada aviso saca solo las marcas que leyó
  antes de anotar, y solo si quedó anotado: un aviso que no anota nada (la reapertura de una
  conversación que el agente no conocía) no las toca, y la marca de un mensaje que terminó de
  procesarse en el medio queda para su propio aviso. Si no llegó, el barrido siguiente la encuentra,
  anota el trabajo y la saca; si el aviso no queda anotado, o falla, la marca queda para la pasada
  siguiente. Una marca más vieja que el plazo de la configuración (`maxAgeMinutes`) se saca sin
  anotar: ese mensaje ya no se decide. Con el agente apagado por la configuración se sacan todas sin
  anotar.
- **Mientras está, frena:** si la marca dice que el evento traía la pausa o una persona, nadie decide
  esa conversación hasta que el aviso quede anotado (ver "La pausa del operador").
- **Un aviso que lee varias marcas anota lo de cada una:** cada marca con la pausa o una persona se
  anota por separado, para su mensaje, de la más vieja a la más nueva. La pausa de un mensaje cuyo
  aviso se había perdido no se borra porque detrás haya entrado otro mensaje sin ella.
- **Anular una decisión tomada con la conversación resuelta** espera a quien la esté guardando: el
  aviso escribe primero la fila de estado (que quien guarda tiene tomada) y anula después, ya con
  esa decisión a la vista.
- **Apagado por la variable del servidor no existe:** el evento se guarda y se vacía exactamente como
  antes (lo prueba `processor.smoke.ts`), y el barrido no mira los eventos: ni una consulta más que
  antes. Con la captura de diagnóstico prendida tampoco se marca. Si la variable se apaga con una
  marca todavía pendiente (un aviso que había fallado justo antes), esa marca queda en su evento
  hasta que la variable vuelva a prenderse; no tiene datos del cliente.
- **No duplica:** una marca recuperada dos veces, o un evento reenviado, anota trabajo de nuevo pero
  el mensaje ya decidido no se decide otra vez ni gasta.
- **Con pausa o persona en el evento perdido:** el aviso recuperado deja ese mensaje como ya visto
  (igual que arriba): no sale ninguna llamada.
- **El evento que destraba un mensaje pendiente y no trae el inbox** usa el de la marca de ese mensaje.
- **No toca la bandeja ni las métricas:** no escribe en `Conversation`, `ConversationMessage` ni en el
  historial; las métricas leen los eventos por cantidad y fecha, nunca por su contenido.
- **Costo en la base:** por cada mensaje del cliente en sombra, dos sentencias chicas más (leer y
  vaciar las marcas de esa conversación, por el índice de conversación). Por cada decisión, una
  lectura de las marcas y de los eventos sin procesar de esa conversación (por el índice de
  conversación) y otra de cuándo se recibió el mensaje; antes de cada salida y antes de guardar, lo
  mismo en la fila de siempre. Por cada barrido con la variable del
  servidor prendida, una lectura de los eventos de mensajes procesados de las últimas 48 horas, por
  el índice de estado y fecha: el máximo de 200 limita las marcas que trae, no las filas que recorre.
- **Límite conocido:** si el barrido estuviera más de 48 horas sin correr, una marca de antes queda en
  su evento hasta el próximo mensaje de esa conversación. No tiene datos del cliente.
- **Límite conocido, a propósito del lado seguro:** un evento que falla y no llega a procesarse deja
  a su conversación sin decidir mientras siga dentro del plazo de reintento de la ingesta (48 horas):
  no se sabe qué traía. El agente no decide esa conversación y la atiende una persona, como hoy. Si
  esto pasara seguido, se ve en el `behind` de cada barrido.
- **Sin corregir todavía (segunda comprobación de Codex, 19/12):**
  - *El gasto de una llamada que no se pudo anotar*, cuando además se perdió el permiso y el mensaje
    tenía una decisión de un día anterior: se suma a esa fila y el tope de hoy no la cuenta. Lo
    resuelve la reserva guardada del gasto (B3), que es requisito para publicar.
  - *Más de 1.000 marcas frescas que no se pueden anotar* (cinco lotes de 200) todavía pueden tapar
    en una pasada a las que vienen detrás. Hasta ahí, una marca que no se pudo anotar no ocupa
    lugar en el lote y se sigue con las siguientes.
  - *El receptor con la variable apagada* no tiene una prueba de punta a punta desde el pedido HTTP.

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
- Un mensaje cuyo aviso se perdió lo encuentra el barrido, y lo decide una sola vez. También el
  primero de una conversación que el agente no conocía, con su inbox; recuperado dos veces no decide
  ni gasta de nuevo; si anotar falla, queda para la pasada siguiente; en una conversación que se
  resolvió y se reabrió se decide con la conversación abierta; apagado o vencido, la marca se saca
  sin anotar.
- Un mensaje que trae la pausa (o una persona asignada) cuando la base todavía no la tiene, con el
  trabajo anotado y la corrida inmediata interrumpida antes de decidir: el barrido lo recupera y **no
  sale ninguna llamada al modelo ni al mapa** (probado también con el mapa prendido y un mensaje que,
  sin la pausa, lo consulta). Lo mismo si la pausa vino con un mensaje vacío y el mensaje con
  contenido anterior estaba sin decidir, y si vino con un mensaje con texto y detrás entró uno vacío.
  La fila de la conversación, cada uno de sus mensajes y su historial quedan idénticos (se compara el
  contenido de cada fila, no la cantidad).
- La corrida inmediata de un mensaje con pausa o persona lo deja descartado con el motivo y sin
  texto, aunque la conversación figure resuelta o la respuesta no necesite al modelo; y cuando la
  conversación se abre, ese mensaje no se decide. Un mensaje decidido cuando figuraba resuelta que
  llega de nuevo con la pausa tampoco se decide con la apertura, aunque su corrida inmediata no llegue.
- Si otro proceso estaba decidiendo esa conversación cuando llega el mensaje con la pausa, su salida
  siguiente no sale y no guarda nada; tampoco si ese mensaje está recibido y todavía sin procesar.
  Una conversación tomada por otro proceso, el barrido no la toca.
- Una pausa que vino con un mensaje anterior no deja como visto el mensaje que entró después, ni se
  le aplica a ese mensaje en la corrida tardía del anterior.
- Un aviso que no anotó nada no saca ninguna marca, y cada aviso saca solo las que leyó. Mientras la
  marca de un mensaje con pausa sigue pendiente, nadie decide esa conversación.
- Segunda comprobación de Codex (19/12): con un evento de la conversación recibido y sin procesar
  nadie decide, no se guarda nada y el trabajo sigue anotado (al empezar y en el medio de una
  decisión), y se decide cuando la base se pone al día; un aviso de entrega no atrasa; una marca
  neutra más nueva, o muchas, no tapan la pausa; la segunda vuelta de una decisión tampoco decide
  un mensaje que entró con una persona en su evento; el aviso de un mensaje no borra la pausa de
  otro anterior; la anulación de una decisión tomada con la conversación resuelta espera a quien
  la está guardando; un asignado sin tipo frena en el medio de una decisión; y un evento ignorado
  no da la hora de entrada de un mensaje.
- Lo que entró antes de la configuración vigente no se decide: se mira cuándo se recibió el evento
  del mensaje por primera vez, no cuándo quedó guardado (un evento que quedó pendiente y se guardó
  después de prender el agente no se decide).
- Una decisión se guarda solo si la configuración con que se tomó sigue siendo la última guardada: se
  comprueba en la misma transacción que la guarda. Si Dirección guardó otra, o apagó el agente,
  queda descartada con el motivo y sin su texto ni su contenido.
- Una llamada al modelo que no se pudo anotar en el consumo queda contada contra el tope del día
  aunque a ese proceso le saquen el permiso antes de guardar su turno.
- Con la variable del servidor apagada, el barrido no mira los eventos.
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

El archivo revisado es `prisma/gates/2026-12-19-agente-ia-conexion.sql` tal como está en el
repositorio (fin de línea LF, 9.875 bytes), con SHA-256
`0ebaacbef382c914f7bb1d038d9670ba0f0f862d4370133a250d465d0a3278c8`. Si el archivo que se va a pegar
no da esa huella, no es el revisado (`git show <commit>:prisma/gates/2026-12-19-agente-ia-conexion.sql | sha256sum`).

1. Respaldo de la base (una branch en Neon).
2. Con `AGENT_RUNTIME_MODE` sin cargar en Vercel: así las cuatro tablas quedan vacías hasta que
   Dirección guarde la primera configuración. (Con la variable ya en `sombra` y este código
   desplegado, un mensaje que entre justo después puede dejar una fila en la cola,
   `AgentConversationState`, aunque no haya configuración; no se decide ni se publica nada.)
3. Comprobar que el esquema es el esperado: `SELECT current_schema();` tiene que dar `public`.
4. Correr la comprobación «antes de aplicar» del encabezado del archivo (en el editor de Neon, sin
   los dos guiones del principio).
5. Ejecutar el archivo completo, de una vez (es una transacción; solo crea tablas, índices y
   restricciones nuevas). Lo único que toca una tabla existente es la referencia a `Conversation`,
   que va última: necesita un bloqueo breve sobre esa tabla, y mientras lo espera o lo tiene, una
   escritura de la ingesta sobre `Conversation` puede quedar esperando detrás. El gate espera como
   mucho 5 segundos **por cada bloqueo**: si no lo consigue se corta entero, sin dejar nada a
   medias, y se vuelve a correr (si el editor quedó con la transacción fallida, antes `ROLLBACK;`).
6. Correr las comprobaciones «después de aplicar» del encabezado y la comprobación exacta de abajo.
7. Dejar el registro en AuditLog.

El código puede desplegarse antes o después del gate: apagado no usa las tablas.

### Comprobación exacta después de aplicar

Los conteos del encabezado dicen cuántas restricciones hay, no cuáles. Esta consulta (solo lectura)
lista las claves, las referencias, las restricciones `CHECK` y los índices de las cuatro tablas con su
definición. Tiene que devolver exactamente las 25 líneas de abajo, en cualquier orden. La prueba local
(`runtime.smoke.ts`) corre esta misma consulta sobre una base con el gate aplicado y la compara con
esta lista.

```sql
SELECT 'R ' || conrelid::regclass::text || ' ' || conname || ' ' || convalidated::text || ' ' || pg_get_constraintdef(oid) AS linea
FROM pg_constraint
WHERE contype IN ('c', 'f', 'p') AND conrelid IN ('"AgentConversationState"'::regclass, '"AgentTurn"'::regclass, '"AgentAction"'::regclass, '"AgentRuntimeConfig"'::regclass)
UNION ALL
SELECT 'I ' || indrelid::regclass::text || ' ' || pg_get_indexdef(indexrelid)
FROM pg_index
WHERE indrelid IN ('"AgentConversationState"'::regclass, '"AgentTurn"'::regclass, '"AgentAction"'::regclass, '"AgentRuntimeConfig"'::regclass)
ORDER BY 1;
```

```text
I "AgentAction" CREATE INDEX "AgentAction_conversationId_status_idx" ON public."AgentAction" USING btree ("conversationId", status)
I "AgentAction" CREATE INDEX "AgentAction_providerMessageId_idx" ON public."AgentAction" USING btree ("providerMessageId")
I "AgentAction" CREATE UNIQUE INDEX "AgentAction_dedupeKey_key" ON public."AgentAction" USING btree ("dedupeKey")
I "AgentAction" CREATE UNIQUE INDEX "AgentAction_pkey" ON public."AgentAction" USING btree (id)
I "AgentConversationState" CREATE INDEX "AgentConversationState_leaseUntil_idx" ON public."AgentConversationState" USING btree ("leaseUntil")
I "AgentConversationState" CREATE UNIQUE INDEX "AgentConversationState_pkey" ON public."AgentConversationState" USING btree ("conversationId")
I "AgentRuntimeConfig" CREATE UNIQUE INDEX "AgentRuntimeConfig_pkey" ON public."AgentRuntimeConfig" USING btree (number)
I "AgentTurn" CREATE INDEX "AgentTurn_createdAt_idx" ON public."AgentTurn" USING btree ("createdAt")
I "AgentTurn" CREATE INDEX "AgentTurn_mode_createdAt_idx" ON public."AgentTurn" USING btree (mode, "createdAt")
I "AgentTurn" CREATE UNIQUE INDEX "AgentTurn_conversationId_triggerMessageId_key" ON public."AgentTurn" USING btree ("conversationId", "triggerMessageId")
I "AgentTurn" CREATE UNIQUE INDEX "AgentTurn_id_conversationId_mode_key" ON public."AgentTurn" USING btree (id, "conversationId", mode)
I "AgentTurn" CREATE UNIQUE INDEX "AgentTurn_pkey" ON public."AgentTurn" USING btree (id)
R "AgentAction" AgentAction_kind_check true CHECK (((kind = ANY (ARRAY['nota'::text, 'etiqueta'::text])) OR ((kind = 'respuesta'::text) AND (mode = 'respuestas'::text))))
R "AgentAction" AgentAction_mode_check true CHECK ((mode = ANY (ARRAY['sugerencias'::text, 'respuestas'::text])))
R "AgentAction" AgentAction_pkey true PRIMARY KEY (id)
R "AgentAction" AgentAction_status_check true CHECK ((status = ANY (ARRAY['prepared'::text, 'sent'::text, 'delivered'::text, 'read'::text, 'failed'::text, 'uncertain'::text])))
R "AgentAction" AgentAction_turnId_conversationId_mode_fkey true FOREIGN KEY ("turnId", "conversationId", mode) REFERENCES "AgentTurn"(id, "conversationId", mode) ON DELETE CASCADE
R "AgentConversationState" AgentConversationState_conversationId_fkey true FOREIGN KEY ("conversationId") REFERENCES "Conversation"(id) ON UPDATE CASCADE ON DELETE CASCADE
R "AgentConversationState" AgentConversationState_pkey true PRIMARY KEY ("conversationId")
R "AgentConversationState" AgentConversationState_seq_check true CHECK ((("doneSeq" >= 0) AND ("doneSeq" <= "dirtySeq")))
R "AgentRuntimeConfig" AgentRuntimeConfig_pkey true PRIMARY KEY (number)
R "AgentTurn" AgentTurn_conversationId_fkey true FOREIGN KEY ("conversationId") REFERENCES "AgentConversationState"("conversationId") ON UPDATE CASCADE ON DELETE CASCADE
R "AgentTurn" AgentTurn_mode_check true CHECK ((mode = ANY (ARRAY['sombra'::text, 'sugerencias'::text, 'respuestas'::text])))
R "AgentTurn" AgentTurn_pkey true PRIMARY KEY (id)
R "AgentTurn" AgentTurn_status_check true CHECK ((status = ANY (ARRAY['DECIDIDO'::text, 'REEMPLAZADO'::text, 'DESCARTADO'::text, 'FALLO'::text])))
```

### Vuelta atrás

Borra las cuatro tablas nuevas y lo registrado en ellas (la cola, las decisiones y las versiones de la
configuración); nada más. Con el agente apagado, la ingesta sigue igual y el barrido tolera que no
estén. Conviene correrla con el mismo límite de espera que el gate, porque al quitar la referencia
también necesita un bloqueo sobre `Conversation`:

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
DROP TABLE "AgentAction", "AgentTurn", "AgentConversationState", "AgentRuntimeConfig";
COMMIT;
```

### Lo que queda guardado, con precisión

Ninguna tabla copia el texto de un mensaje del cliente como un campo. Lo que el agente habría
contestado, su nota y la decisión sí pueden reproducir partes de lo que el cliente escribió (un
producto, una calle en una respuesta sobre el envío). Vencido el plazo, la pantalla deja de mostrarlo
en el momento; el borrado físico lo hace el barrido siguiente (con el agente apagado por la variable del servidor,
solo el de la tarea de GitHub). Si el barrido no
corre, el texto sigue guardado, sin mostrarse, hasta que corra.

## Variables y secretos nuevos (los carga Dirección; nunca en el repo)

| Nombre | Dónde | Para qué |
|---|---|---|
| `AGENT_RUNTIME_MODE` | Vercel, producción | `sombra` para permitir la sombra. Sin ella, apagado |
| `AGENT_RUNTIME_SWEEP_SECRET` | Vercel (producción) y secretos del repositorio en GitHub | El barrido periódico |

## Pendiente (entrega 3, con autorización propia)

Publicar: notas internas y respuestas, el adaptador de Emozion, las etiquetas `ia_*`, la conciliación
de envíos inciertos y la identificación del bot del agente en las métricas del tablero (hoy sus
mensajes llegarían como del menú; en sombra no hay ninguno).

Condiciones para publicar que salen de la revisión de Codex. En sombra son omisiones conocidas de la
muestra o límites aceptados con una protección externa; no se publica nada:

- **Consulta en vivo a Emozion antes de publicar** (etiquetas, asignado, último mensaje). Un
  `message_created` sobre una conversación que ya existe no actualiza en la base las etiquetas ni el
  asignado que trae adentro. La pausa y la persona asignada que vengan en ese evento ya frenan, por
  la corrida inmediata y por el barrido (ver arriba); una pausa que todavía no llegó por ningún
  evento, no.
- **Tope de gasto estricto.** Hoy la cuenta se hace antes de llamar y no hay una reserva guardada:
  varias conversaciones decidiéndose a la vez pueden pasar el tope, y una llamada que el proveedor
  aceptó y cuyo registro se perdió por una caída no queda contada. Hace falta una reserva guardada
  antes de cada salida, con su día (tabla o columnas nuevas: otro gate). Mientras tanto, el tope de
  gasto del workspace en la consola del proveedor es la protección. Una llamada sin anotar que se
  reintenta al día siguiente se cuenta en el día del reintento.
- **Reapertura.** Si se pierde el aviso de la reapertura, o falla la decisión con la conversación ya
  abierta, el mensaje que reabrió puede quedar sin decidir hasta el mensaje siguiente.
- **El barrido y lo que no se puede decidir.** Un último mensaje vacío sin adjunto, o una conversación
  de más de 1.000 mensajes, vuelven a la cola en cada pasada hasta que vence el plazo (no gasta: no
  llama al modelo).
- **Mensaje destrabado sin inbox.** Resuelto con el agente prendido cuando entró el mensaje (usa el
  inbox de su marca). Un mensaje que quedó pendiente con el agente apagado no tiene marca: si el
  evento que lo destraba no trae el inbox y la conversación no tenía estado, queda fuera de alcance.
- **Con una persona asignada**, decidir si el agente sigue leyendo el pedido para la nota (hoy no sale
  nada al modelo).
- Conectar `message_updated` con las acciones publicadas.
