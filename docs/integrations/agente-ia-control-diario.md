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

La firma no se guarda en la base: va solo a la línea `[emozion-webhook]` de los registros de Vercel,
que se conservan una hora. En cada línea figuran `"signature"` y `"signatureTime"`, cada uno con el
valor `"presente"`, `"otro formato"` o `"ausente"`.

Se cuentan las líneas de la última hora en horario hábil, con su valor, y nada más.

- **Las primeras 24 horas después del despliegue del grupo A** sirven para saber si Emozion firma.
  Si todas dicen "presente", firma. Si todas dicen "ausente", no firma, aunque el formulario
  muestre la clave.
- **Si firma:** desde ahí, cualquier "ausente" u "otro formato" es una alerta (criterio 6).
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
