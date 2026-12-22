/**
 * El primer aviso perdido (19/12).
 *
 * Un mensaje público del cliente deja trabajo anotado para el agente DESPUÉS de que la ingesta lo
 * procesó. Si esa anotación falla, o el proceso se corta justo ahí, una conversación que el agente
 * ya conocía la encuentra el barrido mirando sus mensajes. Una que no conocía, no: el inbox viene
 * solo en el evento, y el evento procesado se guarda sin su contenido.
 *
 * Por eso el evento de un mensaje del cliente lleva una MARCA hasta que el aviso quedó anotado: el
 * inbox, y si el propio evento traía la pausa del operador o una persona asignada (la ingesta no
 * toma eso de un mensaje, y la base puede no tenerlo todavía). Nada más: ni el texto, ni el
 * contacto, ni las etiquetas. La marca vive dentro del contenido del evento (`WebhookEvent.payload`)
 * y es lo único que queda de él cuando la ingesta lo da por procesado.
 *
 * - Solo existe con el agente prendido por la variable del servidor: apagado, el evento se guarda y
 *   se vacía exactamente como antes.
 * - El receptor la saca apenas anotó el trabajo. Si no llegó, la encuentra el barrido (cada 5
 *   minutos): anota el trabajo y la saca.
 * - Una marca se saca solo cuando su aviso quedó anotado, y cada aviso saca solo las marcas que
 *   leyó: la de un mensaje que terminó de procesarse en el medio queda para el suyo.
 * - Un aviso que lee varias marcas anota, de cada una que traía la pausa o una persona, lo suyo y
 *   para su mensaje: la de un mensaje anterior no se pierde porque detrás haya entrado otro sin ella.
 * - Una marca más vieja que el plazo de la configuración ya no se anota (ese mensaje no se decide),
 *   y se saca igual. Con el agente apagado por la configuración se sacan todas.
 * - Mientras la marca de un mensaje que traía la pausa o una persona sigue en su evento, nadie
 *   decide esa conversación (store.ts, heldBack y pendingHold): si es la del mensaje que se
 *   decidiría o la del último que entró, ese mensaje no se decide; si es la de otro, se espera a que
 *   su aviso quede anotado.
 * - Con la variable del servidor apagada el barrido no mira los eventos.
 *
 * No toca ninguna tabla de la bandeja ni de las métricas: lee y vacía una columna del evento, y
 * escribe en la cola del agente.
 */
import { AGENT_MARKER_KEY, MARKER_SCAN_HOURS, type RuntimeDb } from "./store";
import { noteAgentWork, type AgentWork, type HeldInEvent, type RuntimeMode } from "./trigger";

export { AGENT_MARKER_KEY, MARKER_SCAN_HOURS };

/**
 * `inbox`: el inbox de Emozion, como llegó en el evento (`null`: el evento no lo traía).
 * `paused`: el evento traía la etiqueta de pausa del operador. `human`: traía una persona asignada.
 */
export type AgentMarker = { inbox: string | null; paused: boolean; human: boolean };

/** Un identificador técnico corto: nunca texto libre. */
const TECHNICAL_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** La marca que deja un evento, o `null` si no deja ninguna: solo un mensaje público del cliente, y solo con el agente prendido por la variable del servidor. */
export function agentMarkerOf(e: { mode: "apagado" | "sombra"; eventType: string; customerMessage: boolean; inboxId: string | null; paused: boolean; human: boolean }): AgentMarker | null {
  if (e.mode !== "sombra" || e.eventType !== "message_created" || !e.customerMessage) return null;
  return { inbox: e.inboxId !== null && TECHNICAL_ID.test(e.inboxId) ? e.inboxId : null, paused: e.paused === true, human: e.human === true };
}

/** La marca que hay en ese contenido, si tiene exactamente su forma. */
export function readAgentMarker(payload: unknown): AgentMarker | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const raw = (payload as Record<string, unknown>)[AGENT_MARKER_KEY];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const { inbox, paused, human, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return null;
  if (!(inbox === null || (typeof inbox === "string" && TECHNICAL_ID.test(inbox)))) return null;
  if (typeof paused !== "boolean" || typeof human !== "boolean") return null;
  return { inbox, paused, human };
}

/** El contenido del evento con su marca. Sin marca, el mismo contenido. */
export function withAgentMarker<T>(payload: T, marker: AgentMarker | null): T {
  if (marker === null || typeof payload !== "object" || payload === null) return payload;
  return { ...payload, [AGENT_MARKER_KEY]: marker };
}

/** Lo que queda del contenido de un evento cuando la ingesta lo da por procesado: solo la marca, o nada. */
export function keptAgentMarker(payload: unknown): { [AGENT_MARKER_KEY]: AgentMarker } | null {
  const marker = readAgentMarker(payload);
  return marker === null ? null : { [AGENT_MARKER_KEY]: marker };
}

const NOW = "timezone('utc', now())";
/** Cuántos lotes mira una pasada del barrido cuando en los anteriores quedaron marcas sin poder anotar. */
const RECOVERY_PAGES = 5;
/** Cuántas marcas de una conversación lee un aviso. Las que queden las encuentra el barrido. */
const MARKS_PER_NOTE = 50;
/** Un evento procesado que todavía tiene su marca. Lo demás de un evento procesado es JSON `null`. */
const MARKED = `status = 'PROCESSED' AND jsonb_typeof(payload) = 'object'`;
interface MarkedEvent { id: string; conversation: string | null; message: string | null; payload: unknown; fresh?: boolean }

/** Lo que frena al mensaje de ese evento, según su marca. */
const heldOf = (marker: AgentMarker, message: string | null): HeldInEvent | null =>
  marker.paused ? { externalMessageId: message, why: "PAUSED" } : marker.human ? { externalMessageId: message, why: "HUMAN_ASSIGNED" } : null;

/** Saca la marca de esos eventos, ya procesados. Devuelve cuántas sacó. */
async function clearMarkers(db: RuntimeDb, ids: readonly string[]): Promise<number> {
  return ids.length === 0 ? 0 : db.$executeRawUnsafe(`UPDATE "WebhookEvent" SET payload = 'null'::jsonb WHERE id = ANY($1::text[]) AND ${MARKED}`, [...ids]);
}

/**
 * El aviso desde el receptor: anota el trabajo que dejó un evento ya procesado y saca las marcas
 * que ese aviso cubre. Si el evento no trae el inbox (el que destrabó un mensaje que había quedado
 * pendiente), usa el de la marca de ese mensaje. Cada marca leída que traía la pausa o una persona
 * se anota por separado, con lo suyo y para su mensaje, de la más vieja a la más nueva; lo que traía
 * el propio evento se anota al final. Si anotar falla, tira y las marcas quedan: las encuentra el
 * barrido. Apagado por la variable del servidor no toca la base.
 *
 * Saca solo las marcas que leyó antes de anotar, y solo si el aviso quedó anotado: un aviso que no
 * anota nada (la reapertura de una conversación que el agente no conocía) no las toca, y la marca
 * de un mensaje que terminó de procesarse en el medio queda para su propio aviso.
 */
export async function noteEventWork(db: RuntimeDb, input: { mode: RuntimeMode; work: AgentWork; externalConversationId: string; inboxId: string | null; held: HeldInEvent | null }): Promise<boolean> {
  if (input.mode !== "sombra" || input.work === null) return false;
  let { inboxId } = input;
  let read: string[] = [];
  // Lo que frena, de cada marca leída: de la más vieja a la más nueva.
  const holds: HeldInEvent[] = [];
  if (input.work === "message") {
    const rows = await db.$queryRawUnsafe<MarkedEvent[]>(
      `SELECT id, "externalMessageId" AS message, payload FROM "WebhookEvent" WHERE "externalConversationId" = $1 AND ${MARKED} ORDER BY "receivedAt" DESC, id DESC LIMIT ${MARKS_PER_NOTE}`, input.externalConversationId);
    read = rows.map((r) => r.id);
    const marked = rows.map((r) => ({ message: r.message, marker: readAgentMarker(r.payload) })).filter((r): r is { message: string | null; marker: AgentMarker } => r.marker !== null);
    inboxId = inboxId ?? marked.find((r) => r.marker.inbox !== null)?.marker.inbox ?? null;
    for (const mark of [...marked].reverse()) {
      const hold = heldOf(mark.marker, mark.message);
      // La del propio evento se anota al final, con lo que el receptor leyó de él.
      if (hold !== null && !(input.held !== null && hold.externalMessageId === input.held.externalMessageId)) holds.push(hold);
    }
  }
  const base = { mode: input.mode, work: input.work, externalConversationId: input.externalConversationId, inboxId };
  let noted = false;
  for (const held of holds) noted = (await noteAgentWork(db, { ...base, held })) || noted;
  // El aviso del propio evento: con lo que traía, o uno común si las marcas ya dejaron anotado lo suyo.
  if (input.held !== null || holds.length === 0) noted = (await noteAgentWork(db, { ...base, held: input.held })) || noted;
  // El trabajo ya quedó anotado: si sacar la marca falla, el barrido anota de nuevo (no decide dos veces) y la saca.
  if (noted) { try { await clearMarkers(db, read); } catch { /* la saca el barrido */ } }
  return noted;
}

/**
 * En el barrido: los mensajes del cliente cuyo aviso se perdió (la marca sigue en su evento). Anota
 * el trabajo de los que entraron dentro del plazo de la configuración y saca la marca; a los más
 * viejos, y a todos si el agente está apagado por la configuración (`maxAgeMinutes: null`), solo les
 * saca la marca: ya no se deciden. Si anotar uno falla, o no queda anotado, su marca queda para la
 * pasada siguiente (hasta que venza el plazo).
 * Un evento procesado no guarda otra cosa que la marca: si alguno tuviera un contenido que no es una
 * marca válida, se vacía igual (es la regla de siempre para un evento procesado) y no se anota nada.
 * Mira solo los eventos procesados de las últimas MARKER_SCAN_HOURS horas, por el índice de
 * estado y fecha. `noted`: cuántos avisos recuperó.
 * Una marca que no se pudo anotar no ocupa lugar en el lote: se sigue con las que vienen detrás, en
 * la misma pasada, hasta resolver `limit` marcas o haber mirado RECOVERY_PAGES lotes. Así un lote
 * entero de marcas que no se pueden anotar no deja vencer a las siguientes.
 */
export async function recoverLostNotes(db: RuntimeDb, input: { maxAgeMinutes: number | null; limit: number; timeLeft?: () => boolean }): Promise<{ noted: number; cleared: number; stuck: number; more: boolean }> {
  let noted = 0, cleared = 0, resolved = 0;
  // Las que no se pudieron anotar en esta pasada: no se vuelven a traer, y quedan para la siguiente.
  const stuck: string[] = [];
  const outOfTime = () => input.timeLeft !== undefined && !input.timeLeft();
  for (let page = 0; page < RECOVERY_PAGES && resolved < input.limit && !outOfTime(); page++) {
    const rows = await db.$queryRawUnsafe<MarkedEvent[]>(
      `SELECT id, "externalConversationId" AS conversation, "externalMessageId" AS message, payload, ("receivedAt" > ${NOW} - ($1::int * interval '1 minute')) AS fresh
       FROM "WebhookEvent" WHERE ${MARKED} AND "eventType" = 'message_created' AND "receivedAt" > ${NOW} - interval '${MARKER_SCAN_HOURS} hours' AND NOT (id = ANY($3::text[]))
       ORDER BY "receivedAt", id LIMIT $2::int`,
      input.maxAgeMinutes ?? 0, input.limit - resolved, stuck);
    const done: string[] = [];
    for (const row of rows) {
      // Sin tiempo: lo que falta queda para la pasada siguiente (more).
      if (input.timeLeft !== undefined && !input.timeLeft()) break;
      const marker = readAgentMarker(row.payload);
      if (input.maxAgeMinutes !== null && row.fresh === true && marker !== null && row.conversation !== null) {
        try {
          // Sin anotar no se saca: la marca es lo único que queda de ese aviso.
          if (!(await noteAgentWork(db, { mode: "sombra", work: "message", externalConversationId: row.conversation, inboxId: marker.inbox, held: heldOf(marker, row.message) }))) { stuck.push(row.id); continue; }
          noted++;
        } catch { stuck.push(row.id); continue; }
      }
      done.push(row.id);
    }
    cleared += await clearMarkers(db, done);
    resolved += done.length;
    // No quedaba más que esto, o todo lo que vino se resolvió: lo que siga entra en la pasada siguiente.
    if (rows.length < input.limit - (resolved - done.length) || done.length === rows.length || (input.timeLeft !== undefined && !input.timeLeft())) break;
  }
  // Sin tiempo no se lanza otra consulta: queda para la pasada siguiente, como si hubiera más.
  if (outOfTime()) return { noted, cleared, stuck: stuck.length, more: true };
  // ¿Queda alguna detrás del lote? Las que se dejaron en esta pasada ya cuentan aparte (stuck).
  const rest = await db.$queryRawUnsafe<Array<{ more: boolean }>>(
    `SELECT EXISTS (SELECT 1 FROM "WebhookEvent" WHERE ${MARKED} AND "eventType" = 'message_created' AND "receivedAt" > ${NOW} - interval '${MARKER_SCAN_HOURS} hours' AND NOT (id = ANY($1::text[]))) AS more`, stuck);
  return { noted, cleared, stuck: stuck.length, more: rest[0]?.more === true };
}
