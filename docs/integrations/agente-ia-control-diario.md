# Control diario de tráfico anormal durante la sombra

Las consultas están en `agente-ia-control-diario.sql`. Son de solo lectura y devuelven solo
cantidades. Se corren una vez por día sobre el día anterior, en hora de Argentina, y a demanda si
algo llama la atención. El resultado se informa a Dirección en cantidades.

Las referencias son de las dos semanas previas al 23/12:
- **Días hábiles:** 8.000 a 14.000 eventos, 3.600 a 6.000 mensajes y 190 a 340 conversaciones. En las
  horas pico llegan 900 a 1.200 eventos por hora.
- **Fines de semana:** 900 a 4.600 eventos.
- **Por conversación y por día:** la mediana es 36 eventos, el 99 % queda en 118 o menos y el máximo
  fue 186. En una hora, el máximo fue 103.
- **Calidad:** 0 mensajes duplicados. Entre 2 y 21 eventos por día sin procesar, casi todos del
  PAYLOAD_MISSING conocido, ya aplicado.

## Umbrales

| Control | Revisar | Alerta |
|---|---|---|
| C1 Volumen por franja | Razón mayor que 2 contra el máximo comparable, con 300 eventos o más en esa hora | Razón mayor que 3 con 300 eventos o más; o una hora hábil (9 a 19) sin eventos |
| C2 Volumen del día | Más del 150 % del máximo comparable, o menos del 50 % en día hábil | Más del 200 % |
| C3 Por conversación | Alguna con más de 120 eventos en el día | Alguna con más de 200 en el día, o más de 110 en una hora |
| C4 Calidad | PAYLOAD_MISSING por encima de 0,3 %; otros errores por encima de 10; algún ignorado | Algún mensaje duplicado; algún recibido sin procesar después de 10 minutos; algún mensaje sin conversación |
| C5 Horas que no cuadran | — | Algún mensaje con hora en el futuro, o llegado más de 15 minutos tarde |
| C6 Modelo | Gasto del día por encima de US$2,40 (80 % del tope); alguna conversación con más de 12 llamadas o más de US$0,30; llamadas sin costo registrado | Tope de US$3 alcanzado antes de las 18 h; alguna llamada de otro origen |
| C7 Lo prohibido | — | Cualquier valor distinto de 0 |
| C8 Firma | Ver abajo | Ver abajo |

## Criterios para apagar la sombra

Se apaga la sombra y se avisa a Dirección, sin esperar el control del día siguiente, si pasa algo de
esto:

1. **C7 distinto de 0.** Hubo una acción del agente, o un turno fuera de la sombra.
2. **Mensajes duplicados o mensajes con hora en el futuro (C4, C5).** Es la huella típica de un evento
   inventado.
3. **Una alerta de volumen (C1, C2 o C3) que no se explica por la operación.** Por ejemplo, un pico
   concentrado en pocas conversaciones fuera del horario hábil.
4. **El tope de gasto alcanzado antes de las 18 h dos días seguidos**, o llamadas de otro origen (C6).
5. **Después de la rotación, eventos aceptados con el secreto viejo.** Solo entre el paso 7 y el
   final; antes, los dos valen. También pedidos rechazados (404) a la dirección del webhook que no
   sean los de control. Los dos son señales de que alguien usa la dirección vieja.
6. **Una vez confirmado que Emozion firma, un evento sin firma o con otro formato (C8).**

Para apagar la sombra, se borra la variable `AGENT_RUNTIME_MODE` en Vercel y se vuelve a desplegar
el mismo commit, o se pone la configuración en apagado desde la pantalla. Lo primero corta todo; lo
segundo, las decisiones.

## C8: presencia de la firma

Tres cosas distintas, que no hay que mezclar:

1. **Presencia de los encabezados:** si el evento trae `X-Chatwoot-Signature` y `X-Chatwoot-Timestamp`.
2. **Formato esperado:** si traen la forma de Chatwoot (`sha256=` y 64 hexadecimales; una hora Unix en
   segundos). Lo registra el grupo A como `"presente"`, `"otro formato"` o `"ausente"`, en los campos
   `"signature"` y `"signatureTime"` de la línea `[emozion-webhook]`. Nunca el valor.
3. **Autenticidad:** que la firma corresponda a la clave de Emozion y al cuerpo recibido. **Hoy no se
   comprueba.** Es un paso posterior, antes de habilitar publicaciones, con la clave que carga Dirección.

Que algo diga "presente" no prueba que el evento sea auténtico: solo que trae algo con la forma correcta.

### Medición después del despliegue del grupo A

Los registros de Vercel duran una hora, y la presencia no se guarda en la base: una consulta al final
del día solo ve la última hora. Por eso la medición se hace con **controles horarios**, cada uno sobre
la hora anterior, contando cuántas líneas dicen cada valor:

- **Sábado 26**, desde el despliegue: un control por hora mientras haya tráfico.
- **Lunes 28**, de 9 a 13: un control por hora (cuatro horas de tráfico alto).
- **Criterio:** al menos seis horas controladas en dos días distintos, con 300 eventos o más en total.
  Si todas las líneas dicen "presente" en los dos campos, Emozion firma. Si todas dicen "ausente", no
  firma, aunque el formulario muestre la clave. Una mezcla es un hallazgo en sí y se informa.

Alcanza con muestras porque firmar o no es una configuración de Emozion: no cambia de una hora a otra.
Las 24 horas completas no son un requisito para la sombra (la sombra no publica); sí lo será la
verificación de autenticidad antes de publicar.

**Si se quiere el conteo de las 24 horas completas** (no hace falta para el 28/12): un contador por día
en la tabla de sincronizaciones, con tres números (presente, otro formato, ausente) y sin ningún valor.
No cambia la estructura de la base, pero agrega una escritura por evento (unas 11.000 por día) en el
camino del webhook, protegida para que una falla no afecte la ingesta. Estimado: una hora y media con
pruebas. Queda propuesto para enero.

- **Si firma:** desde ahí, cualquier "ausente" u "otro formato" es una alerta (criterio 6), y se prepara
  el plan de verificación de autenticidad con la clave de Emozion antes de habilitar publicaciones.
- **Si no firma:** C8 no da ninguna señal y la verificación de la firma queda descartada.

## Riesgo de un evento falso en una conversación existente

Con el secreto de la dirección, alguien puede mandar un "mensaje del cliente" inventado a una
conversación que ya existe. Se guarda como cualquier otro: aparece en la bandeja y entra en el
contexto que lee el agente.

- **En la sombra:** contamina un borrador interno. No sale nada al cliente. Lo ve una persona que
  revisa la sombra, que tiene que saber que un borrador puede responder a un mensaje que el cliente
  no mandó.
- **Antes de publicar:**
  - cada mensaje que dispara una respuesta se verifica contra la API de Emozion: tiene que existir
    con el mismo identificador y en la misma conversación;
  - si Emozion firma, se exige la firma.
- **Lo que detectan estos controles:** C4 y C5 encuentran duplicados y horas que no cuadran. Un
  evento falso bien armado, con el secreto vigente y sin firma, no se distingue de uno real. Ese es
  el riesgo que queda.

## Mejoras pendientes para enero

- **Contador diario de recuperaciones por origen:** cuántas conversaciones recuperó el barrido pedido por
  un evento y cuántas el de la tarea programada, cuánto tardó cada recuperación, cuántos avisos se
  descartaron por viejos y el historial de fallas con su tiempo hasta la confirmación. Hoy el turno del
  barrido se pisa cada vez y no guarda esa historia. Propuesta: una fila por día y por origen en la tabla
  de sincronizaciones, sin cambiar la estructura de la base.
- **Conteo de 24 horas de la presencia de la firma** (ver C8).
- **Eventos «Mensaje actualizado» y «Estado de entrega»:** evaluar si conviene suscribirlos.
