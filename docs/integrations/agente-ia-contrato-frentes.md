# Agente IA · Contrato entre los dos frentes

19/12/2026. El agente se desarrolla en dos frentes a la vez. Este documento dice qué es de cada
uno y qué comparten, para que ninguno toque los archivos del otro.

## Los frentes

| | Frente A · Inteligencia y memoria | Frente B · Conexión con la operación |
|---|---|---|
| Qué hace | Cómo decide el agente y qué recuerda de la conversación | Recibir los eventos, guardar el estado, correr el agente y, más adelante, publicar |
| Carpetas | `src/lib/agent/core/`, `sim/`, `eval/`, `model/`, `try/`, `knowledge/`, `geo/` | `src/lib/agent/channel/`, `src/lib/agent/runtime/` (menos `turn.ts`), `src/lib/call-center/`, `prisma/gates/`, las rutas y pantallas de configuración |
| Rama | `feat/agente-ia-memoria` | `feat/agente-ia-conexion` |

Las dos ramas salen de `feat/agente-ia-contrato`.

## Lo que comparten

Un solo archivo: `src/lib/agent/runtime/turn.ts`. Cambiarlo es avisarle al otro frente.

### 1. Una sola entrada

```ts
runTurn(snapshot, deps, stored) → { decision, order, stored }
```

- `snapshot`: la foto de la conversación (`core/types.ts`). La arma el frente B desde la base.
- `deps`: el modelo, el conocimiento vigente, los nombres de las sucursales y el servicio de mapas.
- `stored`: lo guardado del turno anterior, o `null`.

### 2. El estado es opaco para quien lo guarda

`StoredState` tiene tres campos: la versión (`v`), la ficha del pedido (`form`) y el contexto de la
conversación (`context`). El frente B lo guarda como un JSON, por conversación y tramo, y lo
devuelve tal cual. No lee adentro.

- El frente A es dueño del contenido. Lo que agregue va en `context`.
- Si la forma cambia, sube `STORED_STATE_VERSION`. Un estado de otra versión se descarta
  (`readStoredState` devuelve `null`) y el turno se decide leyendo la conversación entera.
- El estado no lleva datos personales: la ficha guarda del domicilio, el documento y el afiliado
  solo si se recibieron, nunca el valor. Lo que se agregue al contexto cumple la misma regla.

### 3. La foto y la decisión no cambian sin avisar

De la foto, el frente B completa todos los campos de `ConversationSnapshot`. De la decisión usa
estos, y el frente A no les cambia el significado:

| Campo | Para qué lo usa la conexión |
|---|---|
| `conversationKey` | Comprobar que la decisión es de esa conversación |
| `action` | `reply`, `suggest`, `derive` o `silent` |
| `text` | El texto para el cliente, o la sugerencia |
| `needsHuman`, `priority` | Marcar la conversación para una persona |
| `reason`, `gate`, `topic`, `template` | El registro de la decisión y los interruptores por tema |
| `modelUsage` | El consumo |
| `order.note`, `order.notice` | La nota interna para el operador |

Antes de ejecutar una decisión, la conexión llama a `revalidate` (`core/revalidate.ts`) con una
foto nueva. Esa función es del frente A.

### 4. La configuración

El frente B la guarda y la pone en la foto (`snapshot.config` y `snapshot.masterSwitch`). El
frente A la lee de ahí y de ningún otro lado.

Los tres interruptores de mapas (cercanía, zona de envío y costo) van a entrar en
`AgentConfig` como un campo opcional nuevo. Hasta que el frente A lo lea, el frente B traduce:
con alguno prendido, `geolocation` lleva el proveedor; con todos apagados, no va.

## Qué no hace cada uno

- El frente A no importa nada de `runtime/` (salvo `turn.ts`), de `channel/` ni de la base.
- El frente B no importa de `core/` más que los tipos, `revalidate` y lo que hace falta para armar
  la foto. No decide nada por su cuenta: si el motor no contesta, no hay respuesta.
