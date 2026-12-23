/**
 * POST /api/call-center/emozion/webhook/[secret]  — Receptor del webhook de Emozion.
 * Sprint 4B, commit 3/4: RECEPTOR SEGURO + persiste WebhookEvent. NO procesa dominio
 * (eso es el commit 4/4: un processor que toma los WebhookEvent y llama a ingest.ts).
 *
 * Seguridad (no hay firma/HMAC en Emozion — confirmado): el secreto va en la URL.
 *  - secret incorrecto → 404 genérico (no confirmar que la ruta existe).
 *  - secret correcto → SIEMPRE persistir + 200, para no disparar reintentos de Emozion
 *    por eventos que simplemente no procesamos (account ajeno / evento fuera de whitelist).
 *  - 5xx solo si no se pudo ni persistir el WebhookEvent (ahí el retry de Emozion es la red).
 *
 * PII: el payload persistido es el MÍNIMO NORMALIZADO que producen los mappers puros del
 * commit 2 (sin custom_attributes/DNI/data_url). El body crudo del request NUNCA se guarda,
 * ni como fallback "para debug". Los logs nunca incluyen payload, body ni el secret.
 */
import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  readEnvelope,
  normalizeConversation,
  normalizeMessage,
  normalizeStatusEvent,
  normalizeUpdateEvent,
  normalizeMessageUpdate,
  inboxExternalId,
  conversationExternalId,

  SUPPORTED_EVENTS,
} from "@/lib/call-center/emozion-mappers";
import { processWebhookEvent, retryPendingEvents } from "@/lib/call-center/processor";
import { buildAttachmentCapture } from "@/lib/call-center/attachment-debug";
import {
  resolveCaptureMode,
  transientSourceUrlsForWebhook,
  maybeProbeSourceUrls,
} from "@/lib/call-center/attachment-source";
// r2-config (no r2): el webhook NO debe cargar @aws-sdk/client-s3 (B6.3-C2c).
import { getR2Config } from "@/lib/integrations/r2-config";
import { safeErrorCode } from "@/lib/call-center/safe-error";
import { receivedLogLine, signatureSeen } from "@/lib/call-center/webhook-log";
import { webhookKeyOf } from "@/lib/call-center/webhook-secret";
import { EMOZION_ACCOUNT_ID, agentWorkOf, runtimeMode } from "@/lib/agent/runtime/trigger";
import { seenInEventOf } from "@/lib/call-center/agent-seen";
import { agentMarkerOf, noteEventWork, withAgentMarker } from "@/lib/agent/runtime/lost-notes";
import { failureCode } from "@/lib/agent/runtime/failure-code";
import { afterResponse } from "@/lib/after-response";

/** ¿Config R2 completa? (para el gate de captura "on", E3). Nunca expone valores. */
function r2ConfigValid(): boolean {
  try { getR2Config(); return true; } catch { return false; }
}

export const runtime = "nodejs";
// La ingesta tarda menos de un segundo. El margen es para el agente, que decide después de contestar
// (afterResponse) y solo con su modo prendido: cada llamada al modelo tarda 12 segundos como mucho.
export const maxDuration = 60;

// La misma cuenta con la que el agente arma la identidad de cada conversación.
const ACCOUNT_ID = Number(EMOZION_ACCOUNT_ID);

// ───────────────────────────────────────────────────────────────────────────────────
// DIAGNÓSTICO: EMOZION_DEBUG_CAPTURE (APAGADO por defecto). Cuando === "true", en vez del
// payload mínimo normalizado, WebhookEvent.payload guarda una vista ESTRUCTURAL del body
// real (nombres de claves, tipos, ids técnicos y la RUTA donde viven account_id /
// conversation id). Sirve para mapear un fork de Chatwoot cuyos campos están en otra ruta.
// NUNCA copia contenido ni PII (content/body/phone/name/email/identifier/custom_attributes/
// data_url/URLs): de esos solo nombre de clave + tipo. Es seguro dejarlo en el código
// (gateado); activar solo durante una prueba controlada y apagar después.
// ───────────────────────────────────────────────────────────────────────────────────
const PII_KEYS = new Set([
  "content", "body", "phone_number", "phone", "name", "email", "identifier",
  "custom_attributes", "additional_attributes", "data_url", "thumb_url",
  "source_url", "avatar_url", "thumbnail", "title", "description",
  // origen transitorio de copia (B6.1) — defensa en profundidad (no son keys del payload
  // Emozion, pero se listan por si algún objeto interno se mezclara en el capture):
  "sourceFetchUrl", "source_fetch_url", "sourcefetchurl",
]);

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}
function keysOf(o: unknown): string[] {
  return o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o as object) : [];
}
/** id técnico capturable: number, o string corto sin espacios (uuid/id). NO texto libre. */
function isIdLike(v: unknown): boolean {
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v === "string") return v.length > 0 && v.length <= 64 && !/\s/.test(v);
  return false;
}
/** Busca claves cuyo NOMBRE matchea nameRe; captura VALOR solo si es id técnico y no-PII. */
function findByKeyName(root: unknown, nameRe: RegExp): Array<{ path: string; type: string; value?: unknown }> {
  const hits: Array<{ path: string; type: string; value?: unknown }> = [];
  const walk = (node: unknown, path: string, depth: number) => {
    if (depth > 6 || node === null || typeof node !== "object" || hits.length >= 40) return;
    if (Array.isArray(node)) { node.slice(0, 5).forEach((v, i) => walk(v, `${path}[${i}]`, depth + 1)); return; }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const p = path ? `${path}.${k}` : k;
      if (nameRe.test(k)) {
        const piiKey = PII_KEYS.has(k.toLowerCase());
        hits.push({ path: p, type: typeOf(v), ...(!piiKey && isIdLike(v) ? { value: v } : {}) });
      }
      if (v && typeof v === "object") walk(v, p, depth + 1);
    }
  };
  walk(root, "", 0);
  return hits;
}
/** Reporta las RUTAS donde aparece un valor técnico exacto (p.ej. el account_id 22). */
function findValuePaths(root: unknown, target: number): string[] {
  const hits: string[] = [];
  const walk = (node: unknown, path: string, depth: number) => {
    if (depth > 6 || node === null || typeof node !== "object" || hits.length >= 20) return;
    if (Array.isArray(node)) { node.slice(0, 5).forEach((v, i) => walk(v, `${path}[${i}]`, depth + 1)); return; }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const p = path ? `${path}.${k}` : k;
      if (v === target || (typeof v === "string" && v === String(target))) hits.push(p);
      else if (v && typeof v === "object") walk(v, p, depth + 1);
    }
  };
  walk(root, "", 0);
  return hits;
}

/** Vista estructural sanitizada del body (sin contenido/PII) para diagnosticar el mapeo. */
function buildDebugCapture(raw: any, env: ReturnType<typeof readEnvelope>): unknown {
  const msg: any = env.message;
  const conv: any = env.conversation;
  const sender: any = msg?.sender ?? null;
  const meta: any = conv?.meta ?? null;
  return {
    _debug: "EMOZION_DEBUG_CAPTURE — estructura sanitizada, SIN contenido ni PII",
    eventTypeDetected: env.event,
    topLevelKeys: keysOf(raw),
    messageKeys: keysOf(msg),
    conversationKeys: keysOf(conv),
    senderKeys: keysOf(sender),
    metaKeys: keysOf(meta),
    presence: {
      tieneContact: !!(conv?.meta?.sender ?? raw?.contact),
      tieneConversation: !!conv,
      tieneSender: !!sender,
      tieneAttachments: Array.isArray(msg?.attachments) && msg.attachments.length > 0,
      tieneAccount: !!(raw?.account ?? raw?.account_id),
    },
    // ids técnicos del mensaje (NO PII): valores tal cual para diagnosticar el mapeo.
    messageIds: msg ? {
      id: msg.id ?? null,
      source_id: msg.source_id ?? null,
      message_type: msg.message_type ?? null,
      content_type: msg.content_type ?? null,
      created_at: msg.created_at ?? null, // timestamp técnico (diagnostica el sentAt=1970)
      sender_id: sender?.id ?? null,
      sender_type: sender?.type ?? null,
      sender_role: sender?.role ?? null,
    } : null,
    // Búsquedas dirigidas que resuelven el bug: dónde viven account_id y el id de conversación.
    search: {
      accountId22At: findValuePaths(raw, ACCOUNT_ID),
      conversationLikeFields: findByKeyName(raw, /conversation|chat|ticket|thread/i),
      accountLikeFields: findByKeyName(raw, /account|workspace|inbox/i),
    },
    // B2.0 — estructura PII-safe de attachments (SOLO message_created; nunca valores).
    // buildAttachmentCapture es accesorio y NUNCA lanza (try/catch interno); su falla no
    // afecta el WebhookEvent de dominio (esto corre fuera de la tx, en el receptor).
    ...(env.event === "message_created" ? { attachments: buildAttachmentCapture(msg?.attachments) } : {}),
  };
}

export async function POST(req: NextRequest, { params }: { params: { secret: string } }) {
  // Cuándo entró este pedido: el tiempo que le queda al agente para decidir se cuenta desde acá, no desde que terminó la ingesta.
  const enteredAt = new Date();
  const key = webhookKeyOf(params.secret, process.env);
  if (key === "sin-configurar") return NextResponse.json({ error: "Server misconfigured" }, { status: 500 });
  // 404 genérico: la única defensa es que el secret sea secreto; no revelar la ruta.
  if (key === null) return new NextResponse("Not Found", { status: 404 });

  // Secret válido → a partir de acá SIEMPRE persistimos y respondemos 200 (salvo fallo de persistencia).
  // Solo para el registro: si el evento trae la firma de Chatwoot (webhook-log.ts). No se verifica ni cambia nada.
  const signed = signatureSeen(req.headers);
  const raw = await req.json().catch(() => null);
  const env = raw && typeof raw === "object" ? readEnvelope(raw) : { event: null, accountId: null, conversation: null, message: null };

  const eventType = env.event ?? "unknown";
  const accountId = env.accountId;
  // Fork real: el id de conversación es numérico (no uuid) → String(id) vía el helper del mapper.
  const externalConversationId = conversationExternalId(env.conversation);

  let status: "RECEIVED" | "IGNORED" | "ERROR" = "RECEIVED";
  let error: string | null = null;
  let payload: unknown = null;
  // Para el agente: si el evento es un mensaje público del cliente, o deja la conversación abierta. Solo se usa si quedó procesado.
  let customerMessage = false;
  let openStatus = false;
  let externalMessageId: string | null = env.message?.source_id ?? null; // lectura plana; el fallback "emozion-message:<id>" es propiedad del mapper

  if (!raw || typeof raw !== "object") {
    status = "IGNORED";
    error = "payload no parseable";
  } else if (accountId !== ACCOUNT_ID) {
    status = "IGNORED";
    error = `account_id ${String(accountId)} != ${ACCOUNT_ID}`;
  } else if (!(SUPPORTED_EVENTS as readonly string[]).includes(eventType)) {
    status = "IGNORED";
    error = `evento fuera de whitelist: ${eventType}`;
  } else if (eventType === "conversation_created") {
    const r = normalizeConversation(env.conversation);
    if (r.outcome === "processed") payload = { event: eventType, conversation: r.data };
    else { status = "ERROR"; error = `conversación incompleta: ${r.warnings.join("; ")}`; }
  } else if (eventType === "message_created") {
    const r = normalizeMessage(env.message);
    if (r.outcome === "processed") {
      // Incluimos la conversación normalizada SI viene embebida (Chatwoot la trae en
      // message_created): permite al processor crear la conversación mínima si el mensaje
      // llega fuera de orden. Si no viene → conversation: null → el processor hará needsRetry.
      const rc = normalizeConversation(env.conversation);
      payload = {
        event: eventType,
        externalConversationId,
        message: r.data,
        conversation: rc.outcome === "processed" ? rc.data : null,
      };
      externalMessageId = r.data!.externalMessageId; // mapper = fuente única del fallback de id
      customerMessage = r.data!.author === "CUSTOMER" && !r.data!.isPrivate;
    } else if (r.outcome === "ignored") {
      status = "IGNORED";
      error = "activity (message_type 2) — no se procesa";
    } else {
      status = "ERROR";
      error = `mensaje incompleto: ${r.warnings.join("; ")}`;
    }
  } else if (eventType === "conversation_status_changed") {
    const r = normalizeStatusEvent(env.conversation);
    if (r.outcome === "processed") { payload = { event: eventType, statusEvent: r.data }; openStatus = r.data!.status !== "RESUELTA"; }
    else { status = "ERROR"; error = `status change incompleto: ${r.warnings.join("; ")}`; }
  } else if (eventType === "conversation_updated") {
    // Solo tipo de cierre, asignado y nombres de etiquetas. Nunca closure_comment ni otro texto.
    const r = normalizeUpdateEvent(env.conversation);
    if (r.outcome === "processed") {
      payload = { event: eventType, updateEvent: r.data };
    } else { status = "ERROR"; error = `conversation_updated incompleto: ${r.warnings.join("; ")}`; }
  } else if (eventType === "message_updated") {
    // Solo el id del mensaje y su estado de entrega. Nunca el texto.
    const r = normalizeMessageUpdate(env.message);
    if (r.outcome === "processed") payload = { event: eventType, messageUpdate: r.data };
    else if (r.outcome === "ignored") { status = "IGNORED"; error = "message_updated sin estado de entrega — no se procesa"; }
    else { status = "ERROR"; error = `message_updated incompleto: ${r.warnings.join("; ")}`; }
  }

  // DIAGNÓSTICO (gateado, apagado por defecto): si EMOZION_DEBUG_CAPTURE==="true", guardamos
  // la vista ESTRUCTURAL sanitizada (sin contenido/PII) en vez del payload normalizado. El
  // resto del flujo no cambia (se persiste y, si RECEIVED, se intenta procesar como siempre).
  const debugCaptureOn = process.env.EMOZION_DEBUG_CAPTURE === "true" && !!raw && typeof raw === "object";
  if (debugCaptureOn) {
    payload = buildDebugCapture(raw, env);
  }

  // El agente (apagado por defecto). Lo que este evento trae y la ingesta no toma de un mensaje: la pausa del
  // operador (de la lista cruda, entera: la ingesta la recorta a un máximo y la pausa podría quedar afuera) y si
  // tiene una persona asignada. La base puede no tenerlo todavía.
  // Vale para el mensaje de este evento, no para otro. La persona se entiende como en la ingesta (agent-seen.ts).
  const seenInEvent = seenInEventOf(env.conversation, externalMessageId);
  // Con el agente prendido por la variable del servidor, un mensaje público del cliente lleva en su evento una marca
  // (el inbox y esas dos cosas; nada más) hasta que su aviso quedó anotado: si el aviso se pierde, lo encuentra el
  // barrido (lost-notes.ts). Apagado, o con la captura de diagnóstico, el evento se guarda como siempre.
  const marker = status === "RECEIVED" && !debugCaptureOn
    ? agentMarkerOf({ mode: runtimeMode(process.env), eventType, customerMessage, inboxId: inboxExternalId(env.conversation, env.message), paused: seenInEvent.labels.length > 0, human: seenInEvent.human })
    : null;

  // FALLBACK SEGURO: si no hubo payload mínimo normalizado, NO se guarda el body crudo.
  // Solo metadata + status IGNORED/ERROR. Las Dates del normalizado se serializan a ISO.
  const payloadJson = payload ? JSON.parse(JSON.stringify(withAgentMarker(payload, marker))) : undefined;

  // B6.3-C2 — ORIGEN TRANSITORIO de adjuntos: SOLO con captura "on" EFECTIVA (copia lista),
  // status RECEIVED, message_created, debug apagado y con adjuntos. Va en su PROPIA columna en el
  // MISMO create; NUNCA dentro de payload. Jamás se loguea.
  const capture = resolveCaptureMode(process.env, r2ConfigValid);
  const transientSourceUrls = transientSourceUrlsForWebhook({
    mode: capture.mode,
    allowedHosts: capture.allowedHosts,
    status,
    eventType,
    debugCaptureOn,
    rawAttachments: env.message?.attachments,
  });

  let eventId: string;
  try {
    const ev = await prisma.webhookEvent.create({
      data: {
        source: "EMOZION",
        eventType,
        accountId: accountId ?? 0, // 0 = desconocido (payload no parseable)
        externalConversationId,
        externalMessageId,
        payload: payloadJson,
        ...(transientSourceUrls ? { transientSourceUrls: transientSourceUrls as unknown as Prisma.InputJsonValue } : {}),
        status,
        attempts: 0,
        error,
      },
      select: { id: true },
    });
    eventId = ev.id;
    // Solo códigos y números internos (webhook-log.ts): ni el motivo, ni el identificador del mensaje, ni lo recibido.
    console.log("[emozion-webhook]", receivedLogLine({ eventId: ev.id, eventType, externalMessageId, status, key, signed }, SUPPORTED_EVENTS));
  } catch (e) {
    // No se pudo ni persistir → 5xx para que Emozion reintente (única red de seguridad).
    // B6.3-C2b: código seguro, NUNCA e.message (Prisma incluye los args: payload con PII y
    // transientSourceUrls).
    console.error("[emozion-webhook] persist failed:", safeErrorCode(e, "route.create"));
    return NextResponse.json({ ok: false }, { status: 500 });
  }

  // B6.3-C2 — PROBE (solo modo "probe", tope por instancia + vencimiento): loguea la FORMA
  // enmascarada de data_url. No persiste nada; nunca lanza.
  if (eventType === "message_created") {
    maybeProbeSourceUrls(eventId, env.message?.attachments);
  }

  // Procesamiento síncrono: solo para eventos RECEIVED (IGNORED/ERROR no tienen dominio que
  // procesar). Aunque el processor falle, respondemos 200 — el evento ya está persistido y
  // queda como ERROR para reproceso. El processor maneja su propia atomicidad y errores.
  // La decisión del agente que deja este evento, si deja alguna: el barrido espera a que termine.
  let deciding: Promise<void> = Promise.resolve();
  if (status === "RECEIVED") {
    try {
      const result = await processWebhookEvent(eventId);
      console.log("[emozion-webhook] processed", JSON.stringify({ eventId, eventType, status: result.status, outcome: result.outcome }));
      // Eventos de esta conversación que habían quedado pendientes (llegaron antes que el alta,
      // o chocaron con otro simultáneo): se reintentan ahora. Solo repara datos de la ingesta.
      let recovered = 0;
      if (result.status === "PROCESSED" && externalConversationId) {
        const retry = await retryPendingEvents(externalConversationId, eventId);
        recovered = retry.processed;
        if (retry.retried > 0) console.log("[emozion-webhook] retry", JSON.stringify({ eventId, retried: retry.retried, processed: retry.processed }));
      }
      // El agente (apagado por defecto): con el modo prendido, deja trabajo anotado para esa
      // conversación un mensaje público del cliente, un evento que destrabó otros que habían quedado
      // pendientes (alguno puede ser un mensaje del cliente) y una conversación que se abre (el
      // mensaje que la reabre puede haberse decidido cuando todavía figuraba resuelta). Acá no se
      // decide ni se publica nada, y un error no afecta a la ingesta. Lo que esta anotación pierda
      // (el proceso se corta justo acá) lo encuentra el barrido periódico.
      const work = result.status === "PROCESSED" ? agentWorkOf({ eventType, customerMessage, openStatus, recovered }) : null;
      if (work !== null && externalConversationId) {
        try {
          // Si el propio mensaje del cliente traía la pausa o una persona, el aviso lo deja como ya visto: el barrido,
          // que no recibe lo que traía el evento, no lo decide si la corrida inmediata no llega.
          const held = customerMessage && (seenInEvent.labels.length > 0 || seenInEvent.human)
            ? { externalMessageId, why: seenInEvent.labels.length > 0 ? "PAUSED" as const : "HUMAN_ASSIGNED" as const } : null;
          // Anota el trabajo y saca la marca del evento. Si falla, la marca queda y lo encuentra el barrido.
          const noted = await noteEventWork(prisma, { mode: runtimeMode(process.env), work, externalConversationId, inboxId: inboxExternalId(env.conversation, env.message), held });
          // Se decide después de contestarle a Emozion: la respuesta de este pedido no espera al modelo.
          // Si esta corrida no llega, lo toma el barrido periódico.
          if (noted) {
            const conversation = externalConversationId;
            deciding = import("@/lib/call-center/agent-runtime").then((m) => m.decideAfterMessage(prisma, conversation, enteredAt, seenInEvent));
            afterResponse(deciding);
          }
        } catch (e) {
          // El código sale de la lista cerrada del agente: el nombre de un error lo arma quien lo tira.
          const code = failureCode(e);
          console.error("[emozion-webhook] agent note failed:", JSON.stringify({ eventId, code }));
        }
      }
    } catch (e) {
      console.error("[emozion-webhook] processor threw:", JSON.stringify({ eventId, code: safeErrorCode(e, "route.process") }));
    }
  }

  // Con el agente prendido, los eventos sostienen el barrido de lo pendiente (como máximo uno cada cinco minutos entre
  // todos: sweep-turn.ts). Corre después de contestarle a Emozion y de la decisión de este mensaje, y nunca tira: ni
  // demora la ingesta ni la hace fallar. Apagado no se arma nada.
  if (runtimeMode(process.env) !== "apagado") {
    afterResponse(deciding.catch(() => {}).then(() => import("@/lib/call-center/agent-runtime")).then((m) => m.sweepAfterEvent(prisma, enteredAt)));
  }

  return NextResponse.json({ ok: true, status }, { status: 200 });
}

/**
 * No recibe nada. Contesta 405 si el secreto de la dirección vale y 404 si no, igual que distingue el
 * POST: sirve para comprobar una dirección, durante una rotación, sin guardar ningún evento.
 */
export async function GET(_req: NextRequest, { params }: { params: { secret: string } }) {
  const key = webhookKeyOf(params.secret, process.env);
  if (key === null || key === "sin-configurar") return new NextResponse("Not Found", { status: 404 });
  return NextResponse.json({ error: "Method not allowed" }, { status: 405 });
}
