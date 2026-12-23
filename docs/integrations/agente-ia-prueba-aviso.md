# Prueba controlada del aviso de fallas del barrido

Comprueba el circuito entero: falla → corrida de GitHub en falla → correo recibido → confirmación →
aviso retirado. Se hace **una vez**, después de desplegar el grupo A, con el agente todavía apagado
y antes de activar la sombra.

**Cada escritura en producción y la ejecución de la prueba necesitan la autorización de Dirección en
el momento.** Esto es un instructivo, no una autorización.

## Condiciones previas

| # | Qué se comprueba | Cómo |
|---|---|---|
| 1 | El grupo A está desplegado y verificado | El despliegue de producción es el del commit autorizado; controles de ingesta limpios |
| 2 | El agente sigue apagado | En Vercel no existe `AGENT_RUNTIME_MODE`; las tablas del agente sin turnos nuevos |
| 3 | El secreto de la tarea está cargado en los dos lados | `AGENT_RUNTIME_SWEEP_SECRET` en Vercel (producción, sensible) y en los secretos del repositorio, con el mismo valor. Se carga **después** de verificar el despliegue (punto 1), para que una corrida entre el push y la publicación no dé una falsa alarma. Cargarlo es un cambio de variables: autorización aparte |
| 4 | La cuenta que recibe los correos está lista | La cuenta de GitHub que hizo el último cambio en la línea de horario del workflow (hoy `faseuno-ia`): Settings → Notifications → System → Actions, correo activado y "solo fallas"; Settings → Emails, dirección confirmada |
| 5 | No hay un aviso real pendiente | Consulta A (abajo) devuelve 0 filas pendientes |
| 6 | Una corrida manual sin aviso termina bien | Actions → "Agente IA — barrido de lo pendiente" → Run workflow. Debe terminar en verde con "Agente: off" |

Si cualquiera falla, no se sigue.

## El aviso de prueba

Se reconoce por su identificador fijo, **`0000000000000a1e`**. Una falla real nunca lo genera: los
reales salen al azar.

**No pisa uno real.** La escritura de prueba solo entra si no hay un aviso pendiente. Si en el medio
aparece una falla real, el sistema conserva el identificador y sube el número: el aviso de prueba pasa
a `0000000000000a1e.2` o más. Eso **no se pierde**: esa corrida también falla y manda su correo. Pero
la prueba deja de ser solo prueba: se trata como una falla real (paso 6).

### Consulta A: estado del aviso (solo lectura)

```sql
SELECT status, message AS identificador, "rowsProcessed" AS numero, "triggeredBy", "createdAt"
FROM "SyncLog" WHERE id = 'agent-runtime-alert';
```

### Escritura B: dejar el aviso de prueba (necesita autorización)

Solo entra si no hay fila, o si la que hay ya está confirmada. Devuelve 1 fila si entró y 0 si había
uno pendiente; con 0 se detiene la prueba.

```sql
INSERT INTO "SyncLog" AS s (id, source, status, message, "rowsProcessed", "syncDate", "triggeredBy", "createdAt")
VALUES ('agent-runtime-alert', 'EMOZION', 'PARTIAL', '0000000000000a1e', 1,
        timezone('utc', now())::date, 'MANUAL', timezone('utc', now()))
ON CONFLICT (id) DO UPDATE SET status = 'PARTIAL', message = EXCLUDED.message, "rowsProcessed" = 1,
  "syncDate" = EXCLUDED."syncDate", "triggeredBy" = 'MANUAL', "createdAt" = EXCLUDED."createdAt"
WHERE s.status <> 'PARTIAL'
RETURNING s.id;
```

No toca ninguna conversación, mensaje, evento ni dato de clientes.

## Dos confirmaciones distintas

- **Confirmación técnica (paso 5).** La tarea de GitHub recibió el aviso y lo confirmó a la plataforma,
  y la fila queda en `SUCCESS`. Prueba que la tarea vio la falla. **No prueba que alguien se enteró.**
- **Recepción del correo (paso 7).** Dirección ve el correo de GitHub en su bandeja, con la hora. Es la
  única prueba de que el aviso llega a una persona.

La prueba se aprueba solo con las dos. Que GitHub registre la corrida en falla, o que el aviso quede
retirado, no alcanza.

## Pasos

| # | Qué | Resultado esperado |
|---|---|---|
| 1 | Consulta A | Sin fila, o `SUCCESS` |
| 2 **(A)** | Escritura B | 1 fila |
| 3 | Consulta A | `PARTIAL`, `0000000000000a1e`, número 1, `MANUAL` |
| 4 **(A)** | Disparar la tarea a mano (Run workflow) | Paso "Pedir el barrido": en rojo, con el error de la falla pendiente; **no** muestra el identificador. Paso "Confirmar la recepción del aviso": se ejecuta y termina bien. La corrida queda **en falla** |
| 5 | Consulta A | `SUCCESS`, con el mismo identificador y número 1 |
| 6 | Revisar el número de la consulta 3 contra el de la 5 | Si el número es 2 o más, hubo una falla real durante la prueba: se informa a Dirección y se revisa como tal. Antes de seguir se miran los registros del barrido |
| 7 | Dirección confirma que **recibió el correo** de GitHub por esa corrida, con la hora | Sin correo, la prueba no está aprobada aunque GitHub muestre la falla: se revisa la configuración de notificaciones (condición 4) y se repite desde el paso 1 |
| 8 **(A)** | Disparar la tarea a mano otra vez | En verde, "Agente: off", sin aviso |
| 9 | Registrar el resultado (abajo) | — |

## Qué se registra

En `AuditLog`, con el usuario de Dirección que autorizó: `action = 'AGENT_ALERT_TEST'`,
`entity = 'SyncLog'`, `entityId = 'agent-runtime-alert'`, y en `detail` solo cantidades y horas:
el número de cada corrida, el estado antes y después, la hora del correo recibido y el resultado.
Nada de secretos, direcciones, ni datos de clientes.

## Vuelta atrás

- **El aviso de prueba quedó pendiente** (la confirmación no llegó): la corrida programada siguiente
  vuelve a fallar y a confirmarlo. Si hace falta retirarlo a mano, solo si sigue siendo el de prueba
  con el número 1:

  ```sql
  UPDATE "SyncLog" SET status = 'SUCCESS', "createdAt" = timezone('utc', now())
  WHERE id = 'agent-runtime-alert' AND status = 'PARTIAL' AND message = '0000000000000a1e' AND "rowsProcessed" = 1;
  ```

  Con un número mayor no se retira a mano: hay una falla real detrás.
- **Una corrida en falla que no se esperaba** después del paso 8: se trata como una falla real.

## Lo que esta prueba no cubre

- Que GitHub corra la tarea a horario. Con la demora que se vio (horas entre corridas), el correo de una
  falla real puede llegar con esa demora.
- Una falla real del barrido en producción: la prueba simula solo el aviso, no la falla.
