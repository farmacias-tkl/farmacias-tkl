# Rotación del secreto del webhook de Emozion

El webhook de Emozion se autoriza con un secreto que viaja en la dirección. Todo lo que registra la
dirección (los registros de Vercel, entre otros) lo contiene. Este procedimiento lo cambia **sin perder
eventos**: durante la rotación valen el viejo y el nuevo.

**Lo que la rotación no resuelve:** mientras el secreto viaje en la dirección, el nuevo también queda en
los registros de Vercel. Rotar anula el que ya se vio. La solución de fondo es una firma o un encabezado,
si Emozion los admite; en ese caso conviene hacerla en lugar de repetir rotaciones.

## Por qué no se puede cambiar de golpe

Emozion se basa en Chatwoot, que no reintenta un aviso rechazado: cada evento que llegue con una dirección
que no vale se pierde. Por eso primero se acepta el nuevo y recién después se cambia la dirección.

## Reglas

- El secreto no se escribe en un chat, un documento, un registro ni una captura. Tampoco la dirección entera.
- Se **edita** el webhook que ya existe en Emozion. No se crea otro: dos a la vez duplicarían los eventos.
- Cada paso marcado con **(A)** necesita la autorización de Dirección en el momento.
- Conviene hacerlo en horario hábil, con tráfico, para comprobar cada paso en minutos.

## Pasos

| # | Quién | Qué | Cómo se comprueba | Vuelta atrás |
|---|---|---|---|---|
| 1 **(A)** | Quien asiste | Desplegar el receptor que acepta dos secretos, sin cargar todavía el nuevo | Los eventos siguen entrando y procesándose; en los registros, `"key":"vigente"` | Volver al despliegue anterior |
| 2 | Dirección | **Antes de cambiar nada**, guardar en su gestor de contraseñas el secreto **viejo** y el **nuevo**. El viejo se copia del tramo final de la dirección del webhook en Emozion: en Vercel `EMOZION_WEBHOOK_SECRET` es sensible y su valor no se puede leer. El nuevo se genera en su computadora (abajo) y queda solo en el portapapeles hasta guardarlo | Comprobar, sin mostrarlos, que los dos son distintos y que el nuevo tiene la forma que acepta el receptor (abajo) | — |
| 3 **(A)** | Dirección | Cargar en Vercel, producción, `EMOZION_WEBHOOK_SECRET_NEXT`, marcada como sensible, y volver a desplegar el mismo commit (Redeploy) | La variable figura; los eventos siguen entrando con `"key":"vigente"`. **Anotar el identificador del despliegue nuevo** (`dpl_…`): acepta los dos secretos y es el punto de vuelta atrás | Borrar la variable y volver al despliegue del paso 1 |
| 4 | Dirección | Probar tres direcciones sin mandar ningún evento (abajo): una inventada, la vieja y la nueva | La inventada contesta **404**; la vieja y la nueva, **405**. Si la inventada contesta 405, está atendiendo el receptor anterior, que no distingue: la prueba no vale y no hay que seguir. Si la nueva contesta 404, no quedó bien cargada | — |
| 5 **(A)** | Dirección | Editar la dirección del webhook en Emozion: cambia solo el tramo final. No se tocan la clave secreta (de firma), las suscripciones ni otros webhooks | En uno o dos minutos los eventos llegan con `"key":"nuevo"`, al ritmo de antes, sin 404 y sin pendientes | **Volver a poner la dirección vieja en Emozion.** Sigue valiendo: no se pierde nada |
| 6 | Quien asiste | Controles cada 15 minutos durante las dos horas completas posteriores al paso 5, con tráfico (abajo) | Ningún evento con `"key":"vigente"` en las dos horas, y los controles de cada corte sin novedades | La del paso 5 |
| 7 **(A)** | Dirección | Solo si el paso 6 terminó bien y con tráfico. Retirar el viejo: en Vercel, poner el valor nuevo (del gestor) en `EMOZION_WEBHOOK_SECRET`, borrar `EMOZION_WEBHOOK_SECRET_NEXT` y volver a desplegar. El valor viejo se borra del gestor siete días después de este paso, si en ese tiempo no hubo vuelta atrás; desde entonces no se vuelve al viejo (abajo) | La dirección vieja y una inventada contestan **404**, y la nueva **405**. Después del despliegue definitivo, los eventos reales siguen entrando y procesándose, con `"key":"vigente"` (ahora el vigente es el nuevo). Las direcciones propias de despliegues anteriores (las que Vercel da a cada uno) también pueden aceptar el viejo: confirmar que estén protegidas por la autenticación de Vercel. El despliegue del paso 3 se conserva, protegido y sin borrar, durante los siete días: es la vuelta atrás | Volver al despliegue del paso 3, que acepta los dos. **No** poner la dirección vieja en Emozion antes de eso: ya no vale |

**Cuidado con volver a un despliegue anterior.** Cada despliegue guarda las variables con las que se hizo.
Después del paso 5, volver a uno anterior al paso 3 deja afuera la dirección nueva y **se pierden eventos**.
Desde ese momento, el despliegue más viejo al que se puede volver es el del paso 3.

## Controles del paso 6 (cada 15 minutos, dos horas)

Vercel guarda una hora de registros: con un control cada 15 minutos ningún tramo queda sin mirar. En cada corte,
sobre los 15 minutos anteriores y sin mostrar valores:

- **Eventos recibidos** y **procesados** en la base, comparados con el mismo tramo de días anteriores.
- **Errores** y **pendientes** (recibidos sin procesar con más de dos minutos).
- **Mensajes guardados** en ese tramo.
- **Uso de cada secreto** en los registros: cantidad con `"key":"nuevo"` y con `"key":"vigente"`. Desde el paso 5,
  `vigente` tiene que ser cero.
- Ningún POST del webhook contestado con 404.

Si el paso 6 no termina bien, o no hubo tráfico suficiente, el paso 7 se posterga al siguiente día hábil a las
9:00, repitiendo antes los controles que faltaron. Mientras tanto valen los dos secretos y no se pierde nada.

## Si el secreto viejo sigue habilitado al desplegar otra versión

Las variables son del proyecto: un despliegue nuevo hecho antes del paso 7 lleva las dos (`EMOZION_WEBHOOK_SECRET`
y `EMOZION_WEBHOOK_SECRET_NEXT`). Antes de ese despliegue, confirmar que las dos siguen en Vercel. Después,
repetir el control de tres direcciones del paso 4 sobre él (inventada 404, vieja y nueva 405).

La vuelta atrás de ese despliegue es el del paso 3, que también acepta las dos. Cuando después se haga el paso 7,
su vuelta atrás pasa a ser ese despliegue nuevo, que también acepta las dos; se conservan los dos durante los siete días.

## Generar el secreto (PowerShell, no lo muestra)

```powershell
$b = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
Set-Clipboard (($b | ForEach-Object { $_.ToString('x2') }) -join '')
Remove-Variable b
```

## Comprobar que los dos secretos son distintos (PowerShell, no los muestra)

Pide los dos sin mostrarlos y escribe solo el resultado.

```powershell
$a = Read-Host 'Secreto viejo' -AsSecureString
$b = Read-Host 'Secreto nuevo' -AsSecureString
$va = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($a))
$vb = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($b))
if ($va -ceq $vb) { 'IGUALES: no seguir' } else { 'Distintos' }
if ($vb -cmatch '^[A-Za-z0-9_-]{32,}$') { 'El nuevo tiene la forma correcta' } else { 'El nuevo NO tiene la forma correcta: no seguir' }
Remove-Variable a, b, va, vb
```

## Probar una dirección sin mandar eventos

Pide la dirección sin mostrarla y escribe solo el número de la respuesta. 405: el secreto vale. 404: no vale.

```powershell
$s = Read-Host 'Direccion completa del webhook' -AsSecureString
$u = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))
try { (Invoke-WebRequest -Uri $u -Method Get -UseBasicParsing).StatusCode } catch { [int]$_.Exception.Response.StatusCode }
Remove-Variable u, s
```

## Cuándo detenerse

Avisar y volver atrás si, después del paso 5, pasa cualquiera de estas cosas: un 404 en una entrega de Emozion (un POST; los GET de control del paso 4 y del 7 contestan 404 a propósito), cinco
minutos en horario hábil sin eventos, eventos sin procesar, o mensajes que están en Emozion y no en la
plataforma. Qué hacer depende de hasta dónde se llegó:

- **Pasos 5 y 6 (valen los dos):** poner la dirección vieja en Emozion.
- **Después del paso 7 (vale solo el nuevo):** primero volver al despliegue del paso 3. Probar que la
  dirección vieja y la nueva contesten 405 y una inventada 404. Recién entonces, y solo si el problema es
  la dirección nueva, poner la vieja en Emozion. En el otro orden se pierden todos los eventos del medio.
  Antes de cualquier otro despliegue, dejar en Vercel las dos variables como en el paso 3:
  `EMOZION_WEBHOOK_SECRET` con el valor viejo (del gestor de contraseñas) y `EMOZION_WEBHOOK_SECRET_NEXT`
  con el nuevo. Si no, el despliegue siguiente acepta solo el nuevo y, con la dirección vieja en Emozion,
  se pierden eventos. Comprobarlo con el control de tres direcciones del paso 4 sobre ese despliegue.
  Esa vuelta atrás deja todo como en el paso 5 con la dirección vieja: el plazo de siete días se cancela y
  el valor viejo se conserva. Para retirarlo se repite desde el paso 5 (dirección nueva en Emozion, dos horas
  de verificación) y el plazo empieza de nuevo con el paso 7 siguiente.
- **Más de siete días después del último paso 7, sin vuelta atrás:** ya no se vuelve al viejo. Emozion sigue con la dirección
  nueva, que es la vigente; si algo falla, se corrige sobre ella o se hace una rotación nueva desde el paso 1.
