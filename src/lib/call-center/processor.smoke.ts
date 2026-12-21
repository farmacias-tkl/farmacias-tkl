/**
 * SMOKE del processor del webhook Emozion. Ejecuta upserts/transacciones REALES contra una
 * DB Postgres LOCAL EFÍMERA. NO toca Emozion/token/Neon. Teardown garantizado (DROP al final).
 *
 *   npx tsx src/lib/call-center/processor.smoke.ts
 *
 * Los fixtures son payloads webhook con la FORMA REAL del fork (message_type STRING,
 * created_at ISO, id de conversación NUMÉRICO, account en account.id / messages[0].account_id)
 * y se transforman con los MAPPERS REALES (buildFromRaw espeja el handler) antes de persistir
 * el WebhookEvent → valida mapper→processor de punta a punta. Redirige el singleton
 * @/lib/prisma a la DB efímera seteando DATABASE_URL antes del import dinámico del processor.
 */
import fs from "node:fs";
import { execSync } from "node:child_process";
import { PrismaClient, Prisma } from "@prisma/client";
import assert from "node:assert/strict";
import {
  readEnvelope,
  normalizeConversation,
  normalizeMessage,
  normalizeStatusEvent, normalizeUpdateEvent, normalizeMessageUpdate,
  conversationExternalId,
} from "./emozion-mappers";
import {
  resolveCaptureMode,
  transientSourceUrlsForWebhook,
  maybeProbeSourceUrls,
  __resetAttachmentSourceStateForTests,
  type CaptureMode,
} from "./attachment-source";

const TEST_DB = "tkl_cc4b_smoke";
const ISO = "2026-06-17T19:15:45.621-03:00";
const ISO2 = "2026-06-17T19:20:00.000-03:00";
const CONV = 39099; // id numérico de la conversación principal

function abort(m: string): never { console.error("ABORT:", m); process.exit(1); }

const m = fs.readFileSync(process.env.SMOKE_ENV_FILE ?? ".env", "utf8").match(/^DATABASE_URL\s*=\s*"?([^"\n]+?)"?\s*$/m);
if (!m) abort("No encontré DATABASE_URL en .env");
const baseUrl = m[1].trim();
if (!["localhost", "127.0.0.1"].includes(new URL(baseUrl).hostname)) abort(`SAFETY ABORT: ${new URL(baseUrl).hostname} no es local. NUNCA Neon.`);
const adminUrl = new URL(baseUrl); adminUrl.pathname = "/postgres";
const testUrl = new URL(baseUrl); testUrl.pathname = `/${TEST_DB}`;
const ADMIN_URL = adminUrl.toString();
const TEST_URL = testUrl.toString();

let pass = 0;
const fails: string[] = [];
function check(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve().then(fn)
    .then(() => { pass++; console.log(`  ✓ ${name}`); })
    .catch((e) => { fails.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); });
}
const last4 = (s: string) => "***" + (s.replace(/\D/g, "").slice(-4) || "");
async function adminExec(sql: string) {
  const a = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
  try { await a.$executeRawUnsafe(sql); } finally { await a.$disconnect(); }
}

// ── Fixtures RAW (forma real del fork) ────────────────────────────────────────────
const rawConvCreated = (id: number, phone: string, name: string, status: string, labels: string[], assigneeId: number | null = null, event = "conversation_created") => ({
  event, id, status, labels,
  meta: { sender: { phone_number: phone, name }, assignee: assigneeId != null ? { id: assigneeId } : null },
  first_reply_created_at: ISO2, created_at: ISO, resolved_at: status === "resolved" ? ISO2 : null,
  messages: [{ account_id: 22, conversation_id: id }],
});
const rawMsg = (opts: { convId: number | null; msgId: number; sourceId: string | null; mt: string; content: string; isPrivate?: boolean; senderId: number | null; senderType: string | null; embedConv?: boolean; phone?: string; attachments?: any[] }) => ({
  event: "message_created", id: opts.msgId, source_id: opts.sourceId, message_type: opts.mt, private: !!opts.isPrivate,
  content: opts.content, created_at: ISO, sender: { id: opts.senderId, type: opts.senderType }, account: { id: 22 },
  ...(opts.attachments ? { attachments: opts.attachments } : {}),
  conversation: opts.embedConv === false || opts.convId == null ? null
    : { id: opts.convId, status: "open", meta: { sender: { phone_number: opts.phone ?? "+5491100000001", name: "Cliente" } }, messages: [{ account_id: 22, conversation_id: opts.convId }] },
});
// Adjunto RAW con forma real del fork (B2.0): id:number, file_type, file_size; data_url/thumb_url
// presentes pero NO deben persistirse (el mapper los descarta).
const rawAtt = (id: number, fileType = "image", fileSize = 1024, sentinel = "") => ({
  id, file_type: fileType, file_size: fileSize,
  data_url: `https://emozion.example/rails/active_storage/SENTINEL_DATAURL_${sentinel || id}.jpg`,
  thumb_url: `https://emozion.example/rails/active_storage/SENTINEL_THUMB_${sentinel || id}.jpg`,
});

// B6.3-C2: opciones de captura que espejan el handler (modo efectivo + allowlist + debug).
type CaptureOpts = { capture?: { mode: CaptureMode; allowedHosts: string[] }; debugOn?: boolean };

// Espeja la construcción de payload del handler usando los MAPPERS REALES (y, desde B6.3-C2,
// el MISMO gate de transientSourceUrls que usa el route).
function buildFromRaw(raw: any, opts: CaptureOpts = {}): { eventType: string; externalConversationId: string | null; externalMessageId: string | null; payload: any; status: "RECEIVED" | "IGNORED" | "ERROR"; transientSourceUrls: unknown } {
  const env = readEnvelope(raw);
  const eventType = env.event ?? "unknown";
  const externalConversationId = conversationExternalId(env.conversation);
  let externalMessageId: string | null = env.message?.source_id ?? null;
  let payload: any = null;
  let status: "RECEIVED" | "IGNORED" | "ERROR" = "RECEIVED";
  if (eventType === "conversation_created") {
    const r = normalizeConversation(env.conversation);
    if (r.outcome === "processed") payload = { event: eventType, conversation: r.data };
    else status = "ERROR";
  } else if (eventType === "message_created") {
    const r = normalizeMessage(env.message);
    if (r.outcome === "processed") {
      const rc = normalizeConversation(env.conversation);
      payload = { event: eventType, externalConversationId, message: r.data, conversation: rc.outcome === "processed" ? rc.data : null };
      externalMessageId = r.data!.externalMessageId;
    } else if (r.outcome === "ignored") status = "IGNORED";
    else status = "ERROR";
  } else if (eventType === "conversation_status_changed") {
    const r = normalizeStatusEvent(env.conversation);
    if (r.outcome === "processed") payload = { event: eventType, statusEvent: r.data };
    else status = "ERROR";
  } else if (eventType === "conversation_updated") {
    const r = normalizeUpdateEvent(env.conversation);
    if (r.outcome === "processed") payload = { event: eventType, updateEvent: r.data };
    else status = "ERROR";
  } else if (eventType === "message_updated") {
    const r = normalizeMessageUpdate(env.message);
    if (r.outcome === "processed") payload = { event: eventType, messageUpdate: r.data };
    else if (r.outcome === "ignored") status = "IGNORED";
    else status = "ERROR";
  }
  // Debug capture (espeja el route): el payload pasa a ser la vista estructural, no el normalizado.
  if (opts.debugOn) payload = { _debug: "EMOZION_DEBUG_CAPTURE (simulado)" };
  const capture = opts.capture ?? { mode: "off" as CaptureMode, allowedHosts: [] };
  const transientSourceUrls = transientSourceUrlsForWebhook({
    mode: capture.mode, allowedHosts: capture.allowedHosts, status, eventType,
    debugCaptureOn: !!opts.debugOn, rawAttachments: env.message?.attachments,
  });
  return { eventType, externalConversationId, externalMessageId, payload: payload ? JSON.parse(JSON.stringify(payload)) : null, status, transientSourceUrls };
}

async function main() {
  console.log("== setup DB efímera ==");
  await adminExec(`DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE)`);
  await adminExec(`CREATE DATABASE "${TEST_DB}"`);
  execSync("npx prisma db push --skip-generate", { stdio: "inherit", env: { ...process.env, DATABASE_URL: TEST_URL } });

  process.env.DATABASE_URL = TEST_URL;
  const { prisma } = await import("../prisma");
  const { processWebhookEvent, getUniqueViolationTarget, isDomainIdempotencyUniqueViolation } = await import("./processor");

  // Crea el WebhookEvent a partir de un RAW real (vía mappers) tal como lo haría el handler.
  async function fromRaw(raw: any, opts: CaptureOpts = {}) {
    const b = buildFromRaw(raw, opts);
    const ev = await prisma.webhookEvent.create({
      data: {
        source: "EMOZION", eventType: b.eventType, accountId: 22, externalConversationId: b.externalConversationId, externalMessageId: b.externalMessageId, payload: b.payload ?? undefined,
        ...(b.transientSourceUrls ? { transientSourceUrls: b.transientSourceUrls as Prisma.InputJsonValue } : {}),
        status: b.status, attempts: 0,
      },
      select: { id: true },
    });
    return { id: ev.id, builtStatus: b.status };
  }
  // B6.3-C2: ¿transientSourceUrls es SQL NULL? (no JSON null). Va por SQL a propósito.
  async function transientIsSqlNull(id: string): Promise<boolean> {
    const rows = await prisma.$queryRaw<{ isnull: boolean }[]>`SELECT ("transientSourceUrls" IS NULL) AS isnull FROM "WebhookEvent" WHERE id = ${id}`;
    assert.equal(rows.length, 1);
    return rows[0].isnull;
  }
  // Crea un WebhookEvent con payload normalizado DIRECTO (para forzar fallos de dominio).
  async function fromNormalized(eventType: string, payload: unknown, extConv: string | null) {
    const ev = await prisma.webhookEvent.create({
      data: { source: "EMOZION", eventType, accountId: 22, externalConversationId: extConv, payload: payload as any, status: "RECEIVED", attempts: 0 },
      select: { id: true },
    });
    return ev.id;
  }

  try {
    console.log("\n== casos (forma real) ==");

    // 1. conversation_created → Customer + Conversation + StateHistory de nacimiento
    await check("1. conversation_created (raw real) crea Customer+Conversation+StateHistory", async () => {
      const { id } = await fromRaw(rawConvCreated(CONV, "+5491100000001", "Cliente Ficticio A", "open", ["cronico_mensual"]));
      const r = await processWebhookEvent(id);
      assert.equal(r.status, "PROCESSED");
      const conv = await prisma.conversation.findUnique({ where: { externalConversationId: String(CONV) }, include: { customer: true, stateHistory: true } });
      assert.ok(conv, "conversación creada");
      assert.equal(conv!.externalConversationId, "39099"); // id numérico → string
      assert.equal(conv!.status, "SIN_ASIGNAR"); // open sin assignee
      assert.equal(conv!.customer.phone, "+5491100000001");
      assert.deepEqual(conv!.externalLabels, ["cronico_mensual"]);
      assert.equal(conv!.stateHistory.length, 1);
      assert.ok(conv!.firstResponseAt, "firstResponseAt parseado del ISO");
      const we = await prisma.webhookEvent.findUnique({ where: { id } });
      assert.equal(we!.payload, null, "payload nuleado tras PROCESSED");
      assert.equal(we!.status, "PROCESSED");
      assert.ok(we!.processedAt, "processedAt registrado en WebhookEvent");
      assert.equal(await prisma.syncLog.count({ where: { source: "EMOZION", status: "SUCCESS" } }), 0, "éxito NO crea SyncLog");
    });

    // 2. message_created incoming (CUSTOMER) + outgoing privado (OPERATOR, isPrivate); sentAt ISO
    await check("2. message_created (incoming CUSTOMER + outgoing privado OPERATOR)", async () => {
      const inc = await fromRaw(rawMsg({ convId: CONV, msgId: 25003330, sourceId: "wamid-1", mt: "incoming", content: "hola, consulta", senderId: 555, senderType: null }));
      assert.equal((await processWebhookEvent(inc.id)).status, "PROCESSED");
      const priv = await fromRaw(rawMsg({ convId: CONV, msgId: 25003331, sourceId: null, mt: "outgoing", content: "nota interna", isPrivate: true, senderId: 42, senderType: "user" }));
      assert.equal((await processWebhookEvent(priv.id)).status, "PROCESSED");
      const mInc = await prisma.conversationMessage.findUnique({ where: { externalMessageId: "wamid-1" } });
      assert.ok(mInc); assert.equal(mInc!.author, "CUSTOMER");
      assert.ok(mInc!.sentAt.getTime() === new Date(ISO).getTime(), "sentAt parseado del ISO (no 1970)");
      const mPriv = await prisma.conversationMessage.findUnique({ where: { externalMessageId: "emozion-message:25003331" } });
      assert.ok(mPriv); assert.equal(mPriv!.author, "OPERATOR"); assert.equal(mPriv!.isPrivate, true);
    });

    // 2b. La marca del agente (lost-notes.ts): es lo único que queda del contenido al procesar; el dominio queda igual.
    await check("2b. un mensaje del cliente con la marca del agente: al procesarlo queda solo la marca, y el mensaje se guarda igual que sin ella", async () => {
      const { withAgentMarker } = await import("../agent/runtime/lost-notes");
      const MARKER = { inbox: "53", paused: true, human: false };
      const b = buildFromRaw(rawMsg({ convId: CONV, msgId: 25003340, sourceId: "wamid-marca", mt: "incoming", content: "texto inventado con marca", senderId: 555, senderType: null }));
      const marked = await prisma.webhookEvent.create({
        data: { source: "EMOZION", eventType: b.eventType, accountId: 22, externalConversationId: b.externalConversationId, externalMessageId: b.externalMessageId, payload: withAgentMarker(b.payload, MARKER), status: "RECEIVED", attempts: 0 },
        select: { id: true },
      });
      const before = await prisma.conversation.findUnique({ where: { externalConversationId: String(CONV) } });
      assert.equal((await processWebhookEvent(marked.id)).status, "PROCESSED");
      const we = await prisma.webhookEvent.findUnique({ where: { id: marked.id } });
      assert.deepEqual(we!.payload, { agentPending: MARKER });
      assert.equal(/texto inventado|phone|Cliente/.test(JSON.stringify(we!.payload)), false);
      const m = await prisma.conversationMessage.findUnique({ where: { externalMessageId: "wamid-marca" } });
      assert.ok(m); assert.equal(m!.author, "CUSTOMER"); assert.equal(m!.body, "texto inventado con marca");
      // La conversación queda como la deja cualquier mensaje del cliente: la marca no agrega etiquetas ni cambia el estado ni el asignado.
      const after = await prisma.conversation.findUnique({ where: { externalConversationId: String(CONV) } });
      assert.deepEqual(after!.externalLabels, before!.externalLabels); assert.equal(after!.status, before!.status); assert.equal(after!.externalAssigneeId, before!.externalAssigneeId);
      // Un mensaje que queda pendiente (llegó antes que su conversación) conserva todo su contenido, con la marca adentro.
      const early = buildFromRaw(rawMsg({ convId: 39555, msgId: 25003341, sourceId: "wamid-marca-2", mt: "incoming", content: "texto pendiente", senderId: 555, senderType: null, embedConv: false }));
      const pendingEv = await prisma.webhookEvent.create({
        data: { source: "EMOZION", eventType: early.eventType, accountId: 22, externalConversationId: "39555", externalMessageId: early.externalMessageId, payload: withAgentMarker(early.payload, MARKER), status: "RECEIVED", attempts: 0 },
        select: { id: true },
      });
      assert.equal((await processWebhookEvent(pendingEv.id)).status, "ERROR");
      const kept = (await prisma.webhookEvent.findUnique({ where: { id: pendingEv.id } }))!.payload as Record<string, unknown>;
      assert.deepEqual(kept.agentPending, MARKER); assert.ok(kept.message, "conserva el contenido para el reintento");
    });

    // 3. idempotencia (repetido secuencial + concurrente)
    await check("3. message_created idempotente (repetido + concurrente)", async () => {
      const dup = await fromRaw(rawMsg({ convId: CONV, msgId: 25003330, sourceId: "wamid-1", mt: "incoming", content: "hola, consulta", senderId: 555, senderType: null }));
      await processWebhookEvent(dup.id);
      assert.equal(await prisma.conversationMessage.count({ where: { externalMessageId: "wamid-1" } }), 1, "repetido no duplica");
      const c1 = await fromRaw(rawMsg({ convId: CONV, msgId: 9001, sourceId: "wamid-conc", mt: "incoming", content: "x", senderId: 555, senderType: null }));
      const c2 = await fromRaw(rawMsg({ convId: CONV, msgId: 9001, sourceId: "wamid-conc", mt: "incoming", content: "x", senderId: 555, senderType: null }));
      const [r1, r2] = await Promise.all([processWebhookEvent(c1.id), processWebhookEvent(c2.id)]);
      assert.equal(await prisma.conversationMessage.count({ where: { externalMessageId: "wamid-conc" } }), 1, "concurrente no duplica (P2002 manejado)");
      assert.ok(r1.status === "PROCESSED" && r2.status === "PROCESSED");
    });

    // 4. DEFENSA CONSERVADORA: message_created SIN conversación embebida → needsRetry, sin dominio parcial
    await check("4. message huérfano (sin conversation) → ERROR needsRetry, sin dominio parcial", async () => {
      const { id } = await fromRaw(rawMsg({ convId: null, msgId: 70001, sourceId: "wamid-orphan", mt: "incoming", content: "huerfano", senderId: 555, senderType: null, embedConv: false }));
      const r = await processWebhookEvent(id);
      assert.equal(r.status, "ERROR");
      assert.equal(r.outcome, "needsRetry");
      const we = await prisma.webhookEvent.findUnique({ where: { id } });
      assert.ok(we!.payload !== null, "payload conservado");
      assert.equal(await prisma.conversationMessage.count({ where: { externalMessageId: "wamid-orphan" } }), 0, "no se creó mensaje");
    });

    // 4b. AUTO-HEAL: message_created con conversación embebida de una conv que NO existe aún →
    //     crea la conversación mínima + el mensaje (fuera de orden self-healing).
    await check("4b. message_created con conv embebida inexistente → crea mínima + mensaje", async () => {
      const NEW = 50000;
      const { id } = await fromRaw(rawMsg({ convId: NEW, msgId: 70002, sourceId: "wamid-heal", mt: "incoming", content: "hola", senderId: 556, senderType: null, phone: "+5491100008888" }));
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      assert.equal(await prisma.conversation.count({ where: { externalConversationId: String(NEW) } }), 1, "conversación mínima creada");
      assert.ok(await prisma.conversationMessage.findUnique({ where: { externalMessageId: "wamid-heal" } }), "mensaje creado");
    });

    // 5. conversation_status_changed (raw real) → actualiza status + StateHistory
    await check("5. conversation_status_changed (raw real) → RESUELTA + StateHistory", async () => {
      const { id } = await fromRaw(rawConvCreated(CONV, "+5491100000001", "Cliente Ficticio A", "resolved", [], null, "conversation_status_changed"));
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      const conv = await prisma.conversation.findUnique({ where: { externalConversationId: String(CONV) }, include: { stateHistory: true } });
      assert.equal(conv!.status, "RESUELTA"); assert.ok(conv!.closedAt);
      assert.ok(conv!.stateHistory.some((h) => h.toStatus === "RESUELTA"));
    });

    // 5b. Tipo de cierre y asignado de Emozion (datos inventados).
    const CLOSE = 39500;
    const rawStatus = (status: string, assigneeId: number | null, closure: Record<string, unknown> = {}) => ({
      ...rawConvCreated(CLOSE, "+5491100000004", "Cliente Ficticio Cierre", status, [], assigneeId, "conversation_status_changed"),
      ...closure,
    });
    await check("5b. conversation_created con asignado → externalAssigneeId en la conversación y en la fila de nacimiento", async () => {
      const { id } = await fromRaw(rawConvCreated(CLOSE, "+5491100000004", "Cliente Ficticio Cierre", "open", [], 77));
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      const conv = await prisma.conversation.findUnique({ where: { externalConversationId: String(CLOSE) }, include: { stateHistory: true } });
      assert.equal(conv!.externalAssigneeId, "77");
      assert.equal(conv!.closureTypeId, null);
      assert.equal(conv!.stateHistory[0].externalAssigneeId, "77");
    });
    await check("5c. resolved con tipo de cierre → código y nombre en conversación e historial; el comentario NO se guarda", async () => {
      const { id } = await fromRaw(rawStatus("resolved", 77, {
        closure_type_id: 3, closure_type_name: "Tipo inventado", closure_comment: "SENTINEL_CLOSURE_COMMENT",
      }));
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      const conv = await prisma.conversation.findUnique({ where: { externalConversationId: String(CLOSE) }, include: { stateHistory: { orderBy: { changedAt: "asc" } } } });
      assert.equal(conv!.status, "RESUELTA");
      assert.equal(conv!.closureTypeId, "3");
      assert.equal(conv!.closureTypeName, "Tipo inventado");
      const last = conv!.stateHistory[conv!.stateHistory.length - 1];
      assert.equal(last.toStatus, "RESUELTA");
      assert.equal(last.closureTypeId, "3");
      assert.equal(last.closureTypeName, "Tipo inventado");
      assert.equal(last.externalAssigneeId, "77");
      const dump = JSON.stringify([conv, await prisma.webhookEvent.findMany({ where: { externalConversationId: String(CLOSE) } })]);
      assert.ok(!dump.includes("SENTINEL_CLOSURE_COMMENT"), "closure_comment no llega a ninguna tabla");
    });
    await check("5d. reapertura → el cierre vuelve a null en la conversación, se conserva en el historial; el asignado sigue al evento", async () => {
      const { id } = await fromRaw(rawStatus("open", null));
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      const conv = await prisma.conversation.findUnique({ where: { externalConversationId: String(CLOSE) }, include: { stateHistory: { orderBy: { changedAt: "asc" } } } });
      assert.equal(conv!.status, "SIN_ASIGNAR");
      assert.equal(conv!.closureTypeId, null);
      assert.equal(conv!.closureTypeName, null);
      assert.equal(conv!.externalAssigneeId, null);
      assert.ok(conv!.stateHistory.some((h) => h.toStatus === "RESUELTA" && h.closureTypeId === "3"), "el cierre anterior queda en el historial");
      const last = conv!.stateHistory[conv!.stateHistory.length - 1];
      assert.equal(last.closureTypeId, null);
      assert.equal(last.externalAssigneeId, null);
    });
    await check("5e. resolved SIN tipo de cierre → no arrastra el cierre anterior", async () => {
      await processWebhookEvent((await fromRaw(rawStatus("resolved", 78, { closure_type_id: 5, closure_type_name: "Otro tipo inventado" }))).id);
      await processWebhookEvent((await fromRaw(rawStatus("open", 78))).id);
      const { id } = await fromRaw(rawStatus("resolved", 78));
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      const conv = await prisma.conversation.findUnique({ where: { externalConversationId: String(CLOSE) } });
      assert.equal(conv!.status, "RESUELTA");
      assert.equal(conv!.closureTypeId, null);
      assert.equal(conv!.closureTypeName, null);
      assert.equal(conv!.externalAssigneeId, "78");
    });
    await check("5f. statusEvent guardado con el formato anterior (sin los campos nuevos) → se procesa, todo en null", async () => {
      const id = await fromNormalized("conversation_status_changed",
        { event: "conversation_status_changed", statusEvent: { externalConversationId: String(CLOSE), status: "SIN_ASIGNAR", closedAt: null } },
        String(CLOSE));
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      const conv = await prisma.conversation.findUnique({ where: { externalConversationId: String(CLOSE) } });
      assert.equal(conv!.status, "SIN_ASIGNAR");
      assert.equal(conv!.externalAssigneeId, null);
      assert.equal(conv!.closureTypeId, null);
    });

    // 5g. conversation_updated: solo tipo de cierre y asignado (datos inventados).
    const UPD = 39600;
    const rawUpd = (event: string, status: string, assigneeId: number | null, extra: Record<string, unknown> = {}) => ({
      ...rawConvCreated(UPD, "+5491100000005", "Cliente Ficticio Updated", status, [], assigneeId, event), ...extra,
    });
    const run = async (raw: any, opts: CaptureOpts = {}) => {
      const { id } = await fromRaw(raw, opts);
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      return id;
    };
    const convUpd = () => prisma.conversation.findUnique({ where: { externalConversationId: String(UPD) }, include: { stateHistory: { orderBy: [{ changedAt: "asc" }, { id: "asc" }] }, messages: true } });
    const CIERRE = { closure_type_id: 9, closure_type_name: "Tipo inventado U", closure_comment: "SENTINEL_UPDATED_COMMENT" };

    await check("5g. tipo de cierre DESPUÉS del cambio de estado: se guarda en la conversación y completa la fila RESUELTA, sin filas nuevas", async () => {
      await run(rawUpd("conversation_created", "open", 77));
      await run(rawUpd("conversation_status_changed", "resolved", 77));
      const antes = await convUpd();
      assert.deepEqual([antes!.status, antes!.closureTypeId], ["RESUELTA", null]);
      await run(rawUpd("conversation_updated", "resolved", 77, CIERRE));
      const c = await convUpd();
      assert.deepEqual([c!.status, c!.closureTypeId, c!.closureTypeName], ["RESUELTA", "9", "Tipo inventado U"]);
      assert.equal(c!.stateHistory.length, antes!.stateHistory.length, "no agrega filas al historial");
      const last = c!.stateHistory[c!.stateHistory.length - 1];
      assert.deepEqual([last.toStatus, last.closureTypeId, last.closureTypeName], ["RESUELTA", "9", "Tipo inventado U"]);
      assert.equal(c!.messages.length, 0, "no crea mensajes");
    });
    await check("5h. conversation_updated repetidos: idempotente, sin filas duplicadas", async () => {
      const filas = (await convUpd())!.stateHistory.length;
      await run(rawUpd("conversation_updated", "resolved", 77, CIERRE));
      await run(rawUpd("conversation_updated", "resolved", 77, CIERRE));
      // Un evento sin tipo de cierre no borra el que hay.
      await run(rawUpd("conversation_updated", "resolved", 77));
      const c = await convUpd();
      assert.deepEqual([c!.stateHistory.length, c!.closureTypeId, c!.status], [filas, "9", "RESUELTA"]);
    });
    await check("5i. un cambio de estado posterior sin tipo de cierre no lo pisa con null", async () => {
      await run(rawUpd("conversation_status_changed", "resolved", 77));
      const c = await convUpd();
      assert.deepEqual([c!.status, c!.closureTypeId, c!.closureTypeName], ["RESUELTA", "9", "Tipo inventado U"]);
      assert.equal(c!.stateHistory[c!.stateHistory.length - 1].closureTypeId, "9");
    });
    await check("5j. reapertura: el tipo de cierre de la conversación se limpia y queda en el historial de esa resolución", async () => {
      await run(rawUpd("conversation_status_changed", "open", 77));
      const c = await convUpd();
      assert.deepEqual([c!.status, c!.closureTypeId, c!.closureTypeName], ["ASIGNADA", null, null]);
      assert.ok(c!.stateHistory.some((h) => h.toStatus === "RESUELTA" && h.closureTypeId === "9"));
      // Con la conversación abierta y un evento que no dice resuelta, el tipo de cierre no se guarda.
      await run(rawUpd("conversation_updated", "open", 77, CIERRE));
      assert.equal((await convUpd())!.closureTypeId, null);
    });
    await check("5k. tipo de cierre ANTES del cambio de estado: el evento dice resuelta, y el cambio de estado sin cierre lo conserva", async () => {
      const filas = (await convUpd())!.stateHistory.length;
      await run(rawUpd("conversation_updated", "resolved", 77, { closure_type_id: 4, closure_type_name: "Tipo inventado V", updated_at: new Date(Date.now() + 1000).toISOString() }));
      const previo = await convUpd();
      assert.deepEqual([previo!.status, previo!.closureTypeId, previo!.stateHistory.length], ["ASIGNADA", "4", filas], "no cambia el estado ni agrega filas");
      await run(rawUpd("conversation_status_changed", "resolved", 77));
      const c = await convUpd();
      assert.deepEqual([c!.status, c!.closureTypeId, c!.closureTypeName], ["RESUELTA", "4", "Tipo inventado V"]);
      const last = c!.stateHistory[c!.stateHistory.length - 1];
      assert.deepEqual([last.toStatus, last.closureTypeId], ["RESUELTA", "4"]);
      assert.equal(c!.stateHistory.filter((h) => h.toStatus === "RESUELTA" && h.closureTypeId === "9").length >= 1, true, "la resolución anterior conserva su tipo");
    });
    await check("5k2. evento atrasado: un conversation_updated anterior a la última reapertura no vuelve a pegar el cierre viejo", async () => {
      // Reapertura ahora; después llega un evento de la resolución anterior, con hora de hace una hora.
      await run(rawUpd("conversation_status_changed", "open", 77));
      const vieja = new Date(Date.now() - 3_600_000).toISOString();
      await run(rawUpd("conversation_updated", "resolved", 77, { ...CIERRE, updated_at: vieja }));
      let c = await convUpd();
      assert.deepEqual([c!.status, c!.closureTypeId, c!.closureTypeName], ["ASIGNADA", null, null]);
      // Tampoco con resolved_at viejo y sin updated_at.
      await run({ ...rawUpd("conversation_updated", "resolved", 77, CIERRE), resolved_at: vieja });
      assert.equal((await convUpd())!.closureTypeId, null);
      // La resolución nueva sin tipo de cierre no hereda nada.
      await run(rawUpd("conversation_status_changed", "resolved", 77));
      c = await convUpd();
      assert.deepEqual([c!.status, c!.closureTypeId], ["RESUELTA", null]);
      // Y un evento con hora posterior a la reapertura sí se guarda.
      await run(rawUpd("conversation_updated", "resolved", 77, { closure_type_id: 4, closure_type_name: "Tipo inventado V", updated_at: new Date(Date.now() + 1000).toISOString() }));
      c = await convUpd();
      assert.deepEqual([c!.closureTypeId, c!.stateHistory[c!.stateHistory.length - 1].closureTypeId], ["4", "4"]);
    });
    await check("5l. asignado: el evento lo actualiza sin cambiar el estado; sin la clave meta.assignee no se toca", async () => {
      await run(rawUpd("conversation_updated", "resolved", 80));
      let c = await convUpd();
      assert.deepEqual([c!.externalAssigneeId, c!.status], ["80", "RESUELTA"]);
      const { meta: _meta, ...sinMeta } = rawUpd("conversation_updated", "resolved", null);
      await run(sinMeta);
      c = await convUpd();
      assert.equal(c!.externalAssigneeId, "80");
    });
    await check("5m. conversación inexistente: no crea nada y NO queda como procesado (pendiente, con su contenido); el comentario de cierre no llega a ninguna tabla", async () => {
      const raw = { ...rawConvCreated(39699, "+5491100000006", "Cliente Ficticio Sin Conversación", "resolved", [], 1, "conversation_updated"), ...CIERRE };
      const { id } = await fromRaw(raw);
      const r = await processWebhookEvent(id);
      assert.deepEqual([r.status, r.outcome], ["ERROR", "needsRetry"]);
      const ev = await prisma.webhookEvent.findUnique({ where: { id } });
      assert.ok(ev!.error!.includes("UPDATE_OUT_OF_ORDER") && ev!.payload !== null, "queda pendiente y conserva el contenido para el reintento");
      assert.equal(await prisma.conversation.count({ where: { externalConversationId: "39699" } }), 0);
      const dump = JSON.stringify([await convUpd(), await prisma.webhookEvent.findMany({ where: { externalConversationId: { in: [String(UPD), "39699"] } } })]);
      assert.ok(!dump.includes("SENTINEL_UPDATED_COMMENT"), "closure_comment no llega a ninguna tabla");
    });
    // 5o. Etiquetas de cierre (datos inventados). Cuáles son de cierre sale de la configuración.
    const LAB = 39700;
    const rawLab = (event: string, status: string, labels?: string[], extra: Record<string, unknown> = {}) => {
      const { labels: _l, ...base } = rawConvCreated(LAB, "+5491100000007", "Cliente Ficticio Etiquetas", status, [], 77, event);
      return { ...base, ...(labels ? { labels } : {}), ...extra };
    };
    const convLab = () => prisma.conversation.findUnique({ where: { externalConversationId: String(LAB) }, include: { stateHistory: { orderBy: [{ changedAt: "asc" }, { id: "asc" }] }, messages: true } });
    const { resetClosureLabelsCache } = await import("./closure-labels");

    await check("5o. sin etiquetas de cierre en la configuración: las etiquetas se guardan y no hay resultado de cierre", async () => {
      await run(rawLab("conversation_created", "open", ["a_mi_domicilio"]));
      await run(rawLab("conversation_status_changed", "resolved", ["a_mi_domicilio"]));
      await run(rawLab("conversation_updated", "resolved", ["a_mi_domicilio", "solo_consulta"]));
      const c = await convLab();
      assert.deepEqual([c!.externalLabels, c!.closureTypeName, c!.status], [["a_mi_domicilio", "solo_consulta"], null, "RESUELTA"]);
      await run(rawLab("conversation_status_changed", "open", ["a_mi_domicilio"]));
    });

    // Desde acá la configuración define dos etiquetas de cierre.
    const EMPTY_WEEK = { "1": [], "2": [], "3": [], "4": [], "5": [], "6": [], "7": [] };
    await prisma.callCenterMetricsConfig.create({
      data: {
        validFrom: new Date("2020-01-01T00:00:00.000Z"),
        data: {
          schemaVersion: 1, publicHours: EMPTY_WEEK, operatorHours: EMPTY_WEEK, firstResponseGoalMinutes: 15, accounts: [], callCenterVendors: [],
          closureLabels: [{ label: "solo_consulta", outcome: "CONSULTA" }, { label: "venta_concretada", outcome: "VENTA" }],
        },
      },
    });
    resetClosureLabelsCache();

    await check("5p. etiqueta de cierre DESPUÉS del cambio de estado: resultado en la conversación y en la fila RESUELTA; las demás etiquetas no son de cierre", async () => {
      await run(rawLab("conversation_status_changed", "resolved", ["a_mi_domicilio", "tkl_san_miguel", "dr_app"]));
      const antes = await convLab();
      assert.deepEqual([antes!.status, antes!.closureTypeName], ["RESUELTA", null], "modalidad, sucursal y origen de receta no son de cierre");
      await run(rawLab("conversation_updated", "resolved", ["a_mi_domicilio", "tkl_san_miguel", "dr_app", "solo_consulta"], { updated_at: new Date(Date.now() + 1000).toISOString() }));
      const c = await convLab();
      assert.deepEqual([c!.closureTypeName, c!.closureTypeId, c!.externalLabels], ["solo_consulta", null, ["a_mi_domicilio", "tkl_san_miguel", "dr_app", "solo_consulta"]]);
      assert.equal(c!.stateHistory.length, antes!.stateHistory.length, "no agrega filas");
      const last = c!.stateHistory[c!.stateHistory.length - 1];
      assert.deepEqual([last.toStatus, last.closureTypeName], ["RESUELTA", "solo_consulta"]);
      // Repetido: idempotente.
      await run(rawLab("conversation_updated", "resolved", ["a_mi_domicilio", "tkl_san_miguel", "dr_app", "solo_consulta"], { updated_at: new Date(Date.now() + 2000).toISOString() }));
      assert.equal((await convLab())!.stateHistory.length, antes!.stateHistory.length);
      assert.equal(c!.messages.length, 0, "no crea mensajes");
    });
    await check("5q. reapertura: el resultado se limpia en la conversación y queda en el historial; las etiquetas siguen al evento", async () => {
      await run(rawLab("conversation_status_changed", "open", ["a_mi_domicilio"]));
      const c = await convLab();
      assert.deepEqual([c!.status, c!.closureTypeName, c!.externalLabels], ["ASIGNADA", null, ["a_mi_domicilio"]]);
      assert.ok(c!.stateHistory.some((h) => h.toStatus === "RESUELTA" && h.closureTypeName === "solo_consulta"));
      // Abierta y con un evento que no dice resuelta: una etiqueta de cierre no fija resultado.
      await run(rawLab("conversation_updated", "open", ["a_mi_domicilio", "solo_consulta"], { updated_at: new Date(Date.now() + 1000).toISOString() }));
      assert.equal((await convLab())!.closureTypeName, null);
    });
    await check("5r. etiqueta de cierre ANTES del cambio de estado: el cambio de estado la conserva y la guarda en su fila", async () => {
      await run(rawLab("conversation_updated", "resolved", ["a_mi_domicilio", "venta_concretada"], { updated_at: new Date(Date.now() + 2000).toISOString() }));
      assert.deepEqual([(await convLab())!.status, (await convLab())!.closureTypeName], ["ASIGNADA", "venta_concretada"]);
      await run(rawLab("conversation_status_changed", "resolved"));
      const c = await convLab();
      assert.deepEqual([c!.status, c!.closureTypeName], ["RESUELTA", "venta_concretada"]);
      assert.equal(c!.stateHistory[c!.stateHistory.length - 1].closureTypeName, "venta_concretada");
      assert.deepEqual(c!.externalLabels, ["a_mi_domicilio", "venta_concretada"], "un evento sin la clave labels no borra las etiquetas");
    });
    await check("5s. el cambio de estado que ya trae la etiqueta de cierre la toma directamente; un evento sin etiquetas de cierre no borra el resultado", async () => {
      await run(rawLab("conversation_status_changed", "open", []));
      await run(rawLab("conversation_status_changed", "resolved", ["retiro_en_sucursal", "solo_consulta"]));
      let c = await convLab();
      assert.deepEqual([c!.closureTypeName, c!.stateHistory[c!.stateHistory.length - 1].closureTypeName], ["solo_consulta", "solo_consulta"]);
      await run(rawLab("conversation_updated", "resolved", ["retiro_en_sucursal"], { updated_at: new Date(Date.now() + 3000).toISOString() }));
      c = await convLab();
      assert.deepEqual([c!.closureTypeName, c!.externalLabels], ["solo_consulta", ["retiro_en_sucursal"]]);
    });

    await check("5t. etiqueta de cierre por diferencia: vale la que el evento agrega a las guardadas, no una que quedó de una resolución anterior", async () => {
      // Reapertura: Emozion deja la etiqueta de cierre vieja entre las etiquetas.
      await run(rawLab("conversation_status_changed", "open", ["retiro_en_sucursal", "solo_consulta"]));
      assert.equal((await convLab())!.closureTypeName, null);
      // Se resuelve con otro resultado: la nueva no es la última de la lista.
      await run(rawLab("conversation_status_changed", "resolved", ["venta_concretada", "retiro_en_sucursal", "solo_consulta"]));
      let c = await convLab();
      assert.deepEqual([c!.closureTypeName, c!.stateHistory[c!.stateHistory.length - 1].closureTypeName], ["venta_concretada", "venta_concretada"]);
      // El evento repetido no agrega nada y hay dos de cierre: no cambia el resultado.
      await run(rawLab("conversation_updated", "resolved", ["venta_concretada", "retiro_en_sucursal", "solo_consulta"], { updated_at: new Date(Date.now() + 4000).toISOString() }));
      assert.equal((await convLab())!.closureTypeName, "venta_concretada");
      // Reabre y resuelve sin agregar ninguna, con dos de cierre: no se puede saber cuál vale, queda sin resultado.
      await run(rawLab("conversation_status_changed", "open", ["venta_concretada", "retiro_en_sucursal", "solo_consulta"]));
      await run(rawLab("conversation_status_changed", "resolved", ["venta_concretada", "retiro_en_sucursal", "solo_consulta"]));
      c = await convLab();
      assert.deepEqual([c!.status, c!.closureTypeName], ["RESUELTA", null]);
    });

    // 5u. Etiquetas vistas (datos inventados): la lista actual sigue al evento; las vistas solo suman.
    const SEEN = 39800;
    const rawSeen = (event: string, status: string, labels?: string[], extra: Record<string, unknown> = {}) => {
      const { labels: _l, ...base } = rawConvCreated(SEEN, "+5491100000008", "Cliente Ficticio Vistas", status, [], 77, event);
      return { ...base, ...(labels ? { labels } : {}), ...extra };
    };
    const convSeen = () => prisma.conversation.findUnique({ where: { externalConversationId: String(SEEN) }, include: { stateHistory: { orderBy: [{ changedAt: "asc" }, { id: "asc" }] } } });
    const later = (ms: number) => ({ updated_at: new Date(Date.now() + ms).toISOString() });

    await check("5u. etiquetas vistas: lo que Emozion quita al resolver queda en la conversación y en la fila RESUELTA", async () => {
      await run(rawSeen("conversation_created", "open", ["sucursal_ficticia_a"]));
      await run(rawSeen("conversation_updated", "open", ["sucursal_ficticia_a", "retiro_en_sucursal"], later(1000)));
      await run(rawSeen("conversation_status_changed", "resolved", ["sucursal_ficticia_a", "retiro_en_sucursal"]));
      // La automatización quita sucursal y modalidad y queda la de cierre.
      await run(rawSeen("conversation_updated", "resolved", ["solo_consulta"], later(2000)));
      const c = await convSeen();
      assert.deepEqual(c!.externalLabels, ["solo_consulta"], "la lista actual sigue al evento");
      assert.deepEqual(c!.externalLabelsSeen, ["sucursal_ficticia_a", "retiro_en_sucursal", "solo_consulta"]);
      const last = c!.stateHistory[c!.stateHistory.length - 1];
      assert.deepEqual([last.toStatus, last.externalLabelsSeen], ["RESUELTA", ["sucursal_ficticia_a", "retiro_en_sucursal", "solo_consulta"]]);
      assert.deepEqual(c!.stateHistory[0].externalLabelsSeen, [], "solo las filas RESUELTA las llevan");
      // Repetido: idempotente, sin filas nuevas.
      await run(rawSeen("conversation_updated", "resolved", ["solo_consulta"], later(3000)));
      assert.equal((await convSeen())!.stateHistory.length, c!.stateHistory.length);
    });
    await check("5v. reapertura: las vistas empiezan de nuevo; la fila del cierre anterior no cambia", async () => {
      await run(rawSeen("conversation_status_changed", "open", ["solo_consulta"]));
      let c = await convSeen();
      assert.deepEqual(c!.externalLabelsSeen, ["solo_consulta"]);
      const cierre1 = c!.stateHistory.filter((h) => h.toStatus === "RESUELTA")[0];
      assert.deepEqual(cierre1.externalLabelsSeen, ["sucursal_ficticia_a", "retiro_en_sucursal", "solo_consulta"]);
      // Un evento atrasado, anterior a la reapertura, no suma la sucursal del pedido viejo.
      await run(rawSeen("conversation_updated", "open", ["solo_consulta", "sucursal_ficticia_a"], { updated_at: ISO2 }));
      c = await convSeen();
      assert.deepEqual([c!.externalLabels, c!.externalLabelsSeen], [["solo_consulta"], ["solo_consulta"]], "ni la lista actual ni las vistas toman las del evento atrasado");
      // Pedido nuevo en otra sucursal.
      await run(rawSeen("conversation_updated", "open", ["solo_consulta", "sucursal_ficticia_b", "envio_a_domicilio"], later(4000)));
      assert.deepEqual((await convSeen())!.externalLabelsSeen, ["solo_consulta", "sucursal_ficticia_b", "envio_a_domicilio"]);
    });
    await check("5w. la quita llega ANTES del cambio de estado, y el cambio de estado sin etiquetas: la fila RESUELTA igual las lleva", async () => {
      await run(rawSeen("conversation_updated", "resolved", ["solo_consulta", "venta_concretada"], later(5000)));
      await run(rawSeen("conversation_status_changed", "resolved"));
      const c = await convSeen();
      const esperadas = ["solo_consulta", "sucursal_ficticia_b", "envio_a_domicilio", "venta_concretada"];
      assert.deepEqual([c!.status, c!.externalLabels, c!.externalLabelsSeen], ["RESUELTA", ["solo_consulta", "venta_concretada"], esperadas]);
      assert.deepEqual(c!.stateHistory[c!.stateHistory.length - 1].externalLabelsSeen, esperadas);
    });

    // 5x. Tipo de asignado (datos inventados): bots y usuarios tienen numeraciones separadas.
    const TYP = 39850;
    const rawTyp = (event: string, status: string, assignee: { id: number; type?: string } | null, extra: Record<string, unknown> = {}) => {
      const base = rawConvCreated(TYP, "+5491100000010", "Cliente Ficticio Tipo", status, [], null, event);
      return { ...base, meta: { ...base.meta, assignee: assignee ? { id: assignee.id } : null, ...(assignee?.type ? { assignee_type: assignee.type } : {}) }, ...extra };
    };
    const convTyp = () => prisma.conversation.findUnique({ where: { externalConversationId: String(TYP) }, include: { stateHistory: { orderBy: [{ changedAt: "asc" }, { id: "asc" }] } } });
    await check("5x. tipo de asignado: se guarda con el id en la conversación y en cada fila; sin dato queda null", async () => {
      await run(rawTyp("conversation_created", "open", { id: 37, type: "AgentBot" }));
      let c = await convTyp();
      assert.deepEqual([c!.externalAssigneeId, c!.externalAssigneeType, c!.stateHistory[0].externalAssigneeType], ["37", "AGENT_BOT", "AGENT_BOT"]);
      // Mismo asignado y el evento no dice el tipo: se conserva.
      await run(rawTyp("conversation_updated", "open", { id: 37 }));
      assert.equal((await convTyp())!.externalAssigneeType, "AGENT_BOT");
      // Pasa a una persona con el MISMO número: el tipo es lo único que los distingue.
      await run(rawTyp("conversation_updated", "open", { id: 37, type: "User" }));
      assert.deepEqual([(await convTyp())!.externalAssigneeId, (await convTyp())!.externalAssigneeType], ["37", "USER"]);
      // Cambia el asignado y el evento no dice el tipo: queda sin dato, no arrastra el anterior.
      await run(rawTyp("conversation_updated", "open", { id: 80 }));
      assert.deepEqual([(await convTyp())!.externalAssigneeId, (await convTyp())!.externalAssigneeType], ["80", null]);
      // El cambio de estado lo guarda en su fila.
      await run(rawTyp("conversation_status_changed", "resolved", { id: 80, type: "User" }));
      c = await convTyp();
      const last = c!.stateHistory[c!.stateHistory.length - 1];
      assert.deepEqual([c!.externalAssigneeType, last.toStatus, last.externalAssigneeId, last.externalAssigneeType], ["USER", "RESUELTA", "80", "USER"]);
      // Sin asignado no hay tipo.
      await run(rawTyp("conversation_status_changed", "open", null));
      c = await convTyp();
      assert.deepEqual([c!.externalAssigneeId, c!.externalAssigneeType], [null, null]);
    });

    // 5y. Orden de los eventos que fijan el asignado (datos inventados).
    const ORD = 39860;
    const T = (s: number) => ({ updated_at: new Date(Date.UTC(2026, 5, 20, 12, 0, s)).toISOString() });
    const rawOrd = (event: string, status: string, assignee: { id: number; type?: string } | null, extra: Record<string, unknown> = {}) => {
      const base = rawConvCreated(ORD, "+5491100000012", "Cliente Ficticio Orden", status, [], null, event);
      return { ...base, meta: { ...base.meta, assignee: assignee ? { id: assignee.id } : null, ...(assignee?.type ? { assignee_type: assignee.type } : {}) }, ...extra };
    };
    const convOrd = () => prisma.conversation.findUnique({ where: { externalConversationId: String(ORD) }, include: { stateHistory: { orderBy: [{ changedAt: "asc" }, { id: "asc" }] } } });
    await check("5y. el cambio de estado que llega DESPUÉS de la desasignación, pero es anterior, no vuelve a pegar el asignado", async () => {
      await run(rawOrd("conversation_created", "pending", { id: 37, type: "AgentBot" }, T(0)));
      // Emozion: sale de pendiente con el bot (segundo 10) y enseguida lo desasigna (segundo 11).
      // Llegan al revés.
      await run(rawOrd("conversation_updated", "open", null, T(11)));
      assert.equal((await convOrd())!.externalAssigneeId, null);
      await run(rawOrd("conversation_status_changed", "open", { id: 37, type: "AgentBot" }, T(10)));
      let c = await convOrd();
      assert.deepEqual([c!.status, c!.externalAssigneeId, c!.externalAssigneeType], ["SIN_ASIGNAR", null, null], "el asignado guardado es el del evento más nuevo");
      const row = c!.stateHistory[c!.stateHistory.length - 1];
      assert.deepEqual([row.toStatus, row.externalAssigneeId, row.externalAssigneeType], ["SIN_ASIGNAR", "37", "AGENT_BOT"], "la fila lleva el asignado de su propio evento");
      // Un conversation_updated atrasado tampoco lo pisa.
      await run(rawOrd("conversation_updated", "open", { id: 37, type: "AgentBot" }, T(9)));
      assert.equal((await convOrd())!.externalAssigneeId, null);
      // Uno más nuevo sí: toma el caso una persona.
      await run(rawOrd("conversation_updated", "open", { id: 80, type: "User" }, T(30)));
      c = await convOrd();
      assert.deepEqual([c!.externalAssigneeId, c!.externalAssigneeType, c!.externalAssigneeAt?.toISOString()], ["80", "USER", T(30).updated_at]);
      // La misma hora no es "anterior": se aplica (no se puede ordenar).
      await run(rawOrd("conversation_updated", "open", null, T(30)));
      assert.equal((await convOrd())!.externalAssigneeId, null);
      // Sin hora en el evento se aplica, como antes de tener este dato, y no mueve la hora guardada.
      await run(rawOrd("conversation_updated", "open", { id: 81, type: "User" }));
      c = await convOrd();
      assert.deepEqual([c!.externalAssigneeId, c!.externalAssigneeAt?.toISOString()], ["81", T(30).updated_at]);
    });

    // 5y2. Estado según el asignado, en una conversación abierta (datos inventados).
    const OPN = 39865;
    const O = (sec: number) => ({ updated_at: new Date(Date.UTC(2026, 5, 22, 12, 0, sec)).toISOString() });
    const rawOpn = (id: number, event: string, status: string, assignee: { id: number; type?: string } | null, extra: Record<string, unknown> = {}) => {
      const base = rawConvCreated(id, "+5491100000013", "Cliente Ficticio Estado", status, [], null, event);
      return { ...base, meta: { ...base.meta, assignee: assignee ? { id: assignee.id } : null, ...(assignee?.type ? { assignee_type: assignee.type } : {}) }, ...extra };
    };
    const convOpn = (id = OPN) => prisma.conversation.findUnique({ where: { externalConversationId: String(id) }, include: { stateHistory: { orderBy: [{ changedAt: "asc" }, { id: "asc" }] } } });
    const BOT = { id: 37, type: "AgentBot" };
    await check("5y2a. sale de pendiente con el bot (SIN_ASIGNAR) y la toma una persona: ASIGNADA, con una fila a la hora del evento", async () => {
      await run(rawOpn(OPN, "conversation_created", "pending", BOT, O(0)));
      await run(rawOpn(OPN, "conversation_status_changed", "open", BOT, O(10)));
      let c = await convOpn();
      assert.deepEqual([c!.status, c!.externalAssigneeType], ["SIN_ASIGNAR", "AGENT_BOT"]);
      const filas = c!.stateHistory.length;
      // El evento tiene una hora anterior a la fila previa (que lleva la hora de procesamiento):
      // la fila nueva queda igual al final del historial.
      await run(rawOpn(OPN, "conversation_updated", "open", { id: 80, type: "User" }, O(30)));
      c = await convOpn();
      assert.deepEqual([c!.status, c!.externalAssigneeId, c!.externalAssigneeType, c!.stateHistory.length], ["ASIGNADA", "80", "USER", filas + 1]);
      const row = c!.stateHistory[c!.stateHistory.length - 1];
      assert.deepEqual([row.fromStatus, row.toStatus, row.externalAssigneeId, row.externalAssigneeType, row.changedByUserId], ["SIN_ASIGNAR", "ASIGNADA", "80", "USER", null]);
      assert.deepEqual(c!.stateHistory.map((h) => h.toStatus), ["PENDIENTE", "SIN_ASIGNAR", "ASIGNADA"], "el orden del historial se conserva");
    });
    await check("5y2b. reasignación entre personas y evento repetido: sin fila nueva", async () => {
      const filas = (await convOpn())!.stateHistory.length;
      await run(rawOpn(OPN, "conversation_updated", "open", { id: 81, type: "User" }, O(40)));
      await run(rawOpn(OPN, "conversation_updated", "open", { id: 81, type: "User" }, O(40)));
      const c = await convOpn();
      assert.deepEqual([c!.status, c!.externalAssigneeId, c!.stateHistory.length], ["ASIGNADA", "81", filas]);
    });
    await check("5y2c. evento atrasado: no cambia el estado ni agrega fila", async () => {
      const filas = (await convOpn())!.stateHistory.length;
      await run(rawOpn(OPN, "conversation_updated", "open", null, O(35)));
      await run(rawOpn(OPN, "conversation_updated", "open", BOT, O(20)));
      const c = await convOpn();
      assert.deepEqual([c!.status, c!.externalAssigneeId, c!.stateHistory.length], ["ASIGNADA", "81", filas]);
    });
    await check("5y2d. desasignación: SIN_ASIGNAR con su fila; vuelve al bot: sigue SIN_ASIGNAR sin fila; otra persona: ASIGNADA", async () => {
      const filas = (await convOpn())!.stateHistory.length;
      await run(rawOpn(OPN, "conversation_updated", "open", null, O(50)));
      let c = await convOpn();
      let row = c!.stateHistory[c!.stateHistory.length - 1];
      assert.deepEqual([c!.status, c!.externalAssigneeId, c!.stateHistory.length], ["SIN_ASIGNAR", null, filas + 1]);
      assert.deepEqual([row.fromStatus, row.toStatus, row.externalAssigneeId, row.externalAssigneeType], ["ASIGNADA", "SIN_ASIGNAR", null, null]);
      await run(rawOpn(OPN, "conversation_updated", "open", BOT, O(55)));
      c = await convOpn();
      assert.deepEqual([c!.status, c!.externalAssigneeType, c!.stateHistory.length], ["SIN_ASIGNAR", "AGENT_BOT", filas + 1]);
      // Mismo bot y el evento no dice el tipo: sigue siendo el bot.
      await run(rawOpn(OPN, "conversation_updated", "open", { id: 37 }, O(56)));
      assert.deepEqual([(await convOpn())!.status, (await convOpn())!.stateHistory.length], ["SIN_ASIGNAR", filas + 1]);
      await run(rawOpn(OPN, "conversation_updated", "open", { id: 80, type: "User" }, O(60)));
      c = await convOpn();
      row = c!.stateHistory[c!.stateHistory.length - 1];
      assert.deepEqual([c!.status, c!.stateHistory.length, row.toStatus], ["ASIGNADA", filas + 2, "ASIGNADA"]);
      // De una persona al bot: SIN_ASIGNAR.
      await run(rawOpn(OPN, "conversation_updated", "open", BOT, O(65)));
      c = await convOpn();
      row = c!.stateHistory[c!.stateHistory.length - 1];
      assert.deepEqual([c!.status, c!.stateHistory.length, row.toStatus, row.externalAssigneeType], ["SIN_ASIGNAR", filas + 3, "SIN_ASIGNAR", "AGENT_BOT"]);
    });
    await check("5y2e. conversación RESUELTA o PENDIENTE: el cambio de asignado se guarda pero no cambia el estado", async () => {
      await run(rawOpn(OPN, "conversation_status_changed", "resolved", { id: 80, type: "User" }, O(70)));
      const filas = (await convOpn())!.stateHistory.length;
      await run(rawOpn(OPN, "conversation_updated", "resolved", { id: 81, type: "User" }, O(80)));
      await run(rawOpn(OPN, "conversation_updated", "resolved", null, O(81)));
      let c = await convOpn();
      assert.deepEqual([c!.status, c!.externalAssigneeId, c!.stateHistory.length], ["RESUELTA", null, filas]);
      const P = OPN + 1;
      await run(rawOpn(P, "conversation_created", "pending", BOT, O(0)));
      await run(rawOpn(P, "conversation_updated", "pending", { id: 80, type: "User" }, O(5)));
      c = await convOpn(P);
      assert.deepEqual([c!.status, c!.externalAssigneeId, c!.stateHistory.length], ["PENDIENTE", "80", 1]);
    });
    await check("5y2f. la toma una persona y DESPUÉS llega el cambio de estado anterior (sale de pendiente con el bot): queda ASIGNADA", async () => {
      const P = OPN + 1; // PENDIENTE, con la persona 80 asignada en el segundo 5.
      await run(rawOpn(P, "conversation_status_changed", "open", BOT, O(3)));
      const c = await convOpn(P);
      const row = c!.stateHistory[c!.stateHistory.length - 1];
      assert.deepEqual([c!.status, c!.externalAssigneeId, c!.externalAssigneeType], ["ASIGNADA", "80", "USER"]);
      assert.deepEqual([row.fromStatus, row.toStatus, row.externalAssigneeId, row.externalAssigneeType], ["PENDIENTE", "ASIGNADA", "80", "USER"], "la fila lleva el asignado que explica el estado");
    });

    await check("5y2g. asignado SIN tipo que es una cuenta de sistema de la configuración: SIN_ASIGNAR; sin tipo y sin estar en la configuración: persona", async () => {
      // La configuración vigente marca la cuenta 9037 (inventada) como de sistema.
      const cfg = await prisma.callCenterMetricsConfig.findFirst({ orderBy: { validFrom: "desc" } });
      const SYS = { externalId: "9037", alias: "Cuenta de sistema inventada", active: true, borrowed: false, historical: false, system: true };
      await prisma.callCenterMetricsConfig.update({ where: { id: cfg!.id }, data: { data: { ...(cfg!.data as object), accounts: [SYS] } } });
      resetClosureLabelsCache();
      const S = OPN + 2;
      await run(rawOpn(S, "conversation_created", "pending", null, O(0)));
      // Sale de pendiente con la cuenta de sistema como asignado y el evento no dice el tipo.
      await run(rawOpn(S, "conversation_status_changed", "open", { id: 9037 }, O(10)));
      let c = await convOpn(S);
      assert.deepEqual([c!.status, c!.externalAssigneeId, c!.externalAssigneeType], ["SIN_ASIGNAR", "9037", null]);
      // La toma una cuenta sin tipo que no es de sistema: persona.
      await run(rawOpn(S, "conversation_updated", "open", { id: 80 }, O(20)));
      c = await convOpn(S);
      const filas = c!.stateHistory.length;
      assert.deepEqual([c!.status, c!.externalAssigneeId, c!.stateHistory[filas - 1].toStatus], ["ASIGNADA", "80", "ASIGNADA"]);
      // Vuelve a la cuenta de sistema, sin tipo: SIN_ASIGNAR, con su fila.
      await run(rawOpn(S, "conversation_updated", "open", { id: 9037 }, O(30)));
      c = await convOpn(S);
      let row = c!.stateHistory[c!.stateHistory.length - 1];
      assert.deepEqual([c!.status, c!.stateHistory.length, row.toStatus, row.externalAssigneeId, row.externalAssigneeType], ["SIN_ASIGNAR", filas + 1, "SIN_ASIGNAR", "9037", null]);
      // El mismo número con tipo USER es una persona: el evento manda.
      await run(rawOpn(S, "conversation_updated", "open", { id: 9037, type: "User" }, O(40)));
      c = await convOpn(S);
      row = c!.stateHistory[c!.stateHistory.length - 1];
      assert.deepEqual([c!.status, c!.stateHistory.length, row.externalAssigneeType], ["ASIGNADA", filas + 2, "USER"]);
      // Sin la marca de sistema en la configuración, la misma cuenta sin tipo cuenta como persona.
      await prisma.callCenterMetricsConfig.update({ where: { id: cfg!.id }, data: { data: cfg!.data as object } });
      resetClosureLabelsCache();
      const N = OPN + 3;
      await run(rawOpn(N, "conversation_created", "pending", null, O(0)));
      await run(rawOpn(N, "conversation_status_changed", "open", { id: 9037 }, O(10)));
      assert.equal((await convOpn(N))!.status, "ASIGNADA");
    });

    // 5z. Confiabilidad: un evento solo queda PROCESSED si su efecto quedó aplicado.
    const { retryPendingEvents } = await import("./processor");
    const U = (sec: number) => ({ updated_at: new Date(Date.UTC(2026, 5, 21, 12, 0, sec)).toISOString() });
    await check("5z1. dos primeros mensajes DISTINTOS del mismo chat, a la vez: quedan los dos, una sola vez, y una sola conversación", async () => {
      const A = 39871;
      const a = await fromRaw(rawMsg({ convId: A, msgId: 987101, sourceId: "wamid.FICTICIO-A1", mt: "incoming", content: "primer mensaje inventado", senderId: 501, senderType: "contact", phone: "+5491100000021" }));
      const b = await fromRaw(rawMsg({ convId: A, msgId: 987102, sourceId: "wamid.FICTICIO-A2", mt: "incoming", content: "segundo mensaje inventado", senderId: 501, senderType: "contact", phone: "+5491100000021" }));
      const [ra, rb] = await Promise.all([processWebhookEvent(a.id), processWebhookEvent(b.id)]);
      assert.deepEqual([ra.status, rb.status], ["PROCESSED", "PROCESSED"]);
      const conv = await prisma.conversation.findMany({ where: { externalConversationId: String(A) }, include: { messages: true } });
      assert.equal(conv.length, 1);
      assert.deepEqual(conv[0].messages.map((m) => m.externalMessageId).sort(), ["wamid.FICTICIO-A1", "wamid.FICTICIO-A2"]);
    });
    await check("5z2. reenvío idéntico: el mensaje queda una sola vez y el segundo evento se da por procesado porque el efecto existe", async () => {
      const A = 39871;
      const again = await fromRaw(rawMsg({ convId: A, msgId: 987101, sourceId: "wamid.FICTICIO-A1", mt: "incoming", content: "primer mensaje inventado", senderId: 501, senderType: "contact", phone: "+5491100000021" }));
      assert.equal((await processWebhookEvent(again.id)).status, "PROCESSED");
      assert.equal(await prisma.conversationMessage.count({ where: { externalMessageId: "wamid.FICTICIO-A1" } }), 1);
    });
    await check("5z3. cambio de asignado ANTERIOR al alta: queda pendiente y se aplica cuando la conversación existe, respetando el orden", async () => {
      const B = 39872;
      const rawB = (event: string, status: string, assignee: { id: number; type?: string } | null, extra: Record<string, unknown> = {}) => {
        const base = rawConvCreated(B, "+5491100000022", "Cliente Ficticio Alta", status, [], null, event);
        return { ...base, meta: { ...base.meta, assignee: assignee ? { id: assignee.id } : null, ...(assignee?.type ? { assignee_type: assignee.type } : {}) }, ...extra };
      };
      // Emozion: alta (segundo 0, con el bot), después toma el caso una persona (segundo 5). Llegan al revés.
      const upd = await fromRaw(rawB("conversation_updated", "open", { id: 80, type: "User" }, { ...U(5), labels: ["sucursal_ficticia_c"] }));
      assert.equal((await processWebhookEvent(upd.id)).status, "ERROR");
      assert.equal(await prisma.conversation.count({ where: { externalConversationId: String(B) } }), 0);
      const alta = await fromRaw(rawB("conversation_created", "open", { id: 37, type: "AgentBot" }, U(0)));
      assert.equal((await processWebhookEvent(alta.id)).status, "PROCESSED");
      // Lo que hace el webhook después de procesar bien un evento de la conversación.
      assert.deepEqual(await retryPendingEvents(String(B), alta.id), { retried: 1, processed: 1 });
      const c = await prisma.conversation.findUnique({ where: { externalConversationId: String(B) } });
      assert.deepEqual([c!.externalAssigneeId, c!.externalAssigneeType, c!.externalLabels, c!.externalLabelsSeen], ["80", "USER", ["sucursal_ficticia_c"], ["sucursal_ficticia_c"]]);
      assert.equal((await prisma.webhookEvent.findUnique({ where: { id: upd.id } }))!.status, "PROCESSED");
      // Nada más pendiente: un segundo barrido no hace nada.
      assert.deepEqual(await retryPendingEvents(String(B)), { retried: 0, processed: 0 });
    });
    await check("5z3b. un evento ya procesado no vuelve a ERROR: ni por una ejecución posterior ni por dos reintentos a la vez (lo que pasaba en producción con PAYLOAD_MISSING)", async () => {
      // El recorrido de producción: un cambio llega antes que el alta y queda pendiente; después dos eventos de esa conversación
      // se procesan casi juntos y los dos reintentan el pendiente. El primero lo aplica y le vacía el contenido; el segundo ya
      // tenía su id, lo lee vacío y lo marcaba como ERROR.
      for (const [G, how] of [[39876, "posterior"], [39877, "simultaneo"], [39878, "reintentos"]] as const) {
        const rawG = (event: string, assignee: { id: number; type?: string } | null, extra: Record<string, unknown> = {}) => {
          const base = rawConvCreated(G, `+54911000000${String(G).slice(-2)}`, "Cliente Ficticio Carrera", "open", [], null, event);
          return { ...base, meta: { ...base.meta, assignee: assignee ? { id: assignee.id } : null, ...(assignee?.type ? { assignee_type: assignee.type } : {}) }, ...extra };
        };
        const upd = await fromRaw(rawG("conversation_updated", { id: 80, type: "User" }, { ...U(5), labels: ["sucursal_ficticia_c"] }));
        assert.equal((await processWebhookEvent(upd.id)).status, "ERROR");
        const alta = await fromRaw(rawG("conversation_created", { id: 37, type: "AgentBot" }, U(0)));
        assert.equal((await processWebhookEvent(alta.id)).status, "PROCESSED");
        const errorsBefore = await prisma.syncLog.count();
        if (how === "posterior") {
          // Uno después del otro: el segundo ya había leído la lista de pendientes.
          assert.equal((await processWebhookEvent(upd.id)).status, "PROCESSED");
          assert.equal((await processWebhookEvent(upd.id)).status, "PROCESSED", "la segunda ejecución no lo degrada");
        } else if (how === "simultaneo") {
          const both = await Promise.all([processWebhookEvent(upd.id), processWebhookEvent(upd.id), processWebhookEvent(upd.id)]);
          assert.deepEqual(both.map((r) => r.status), ["PROCESSED", "PROCESSED", "PROCESSED"]);
        } else {
          const both = await Promise.all([retryPendingEvents(String(G), alta.id), retryPendingEvents(String(G), alta.id)]);
          assert.ok(both.every((r) => r.processed === r.retried), JSON.stringify(both));
          await processWebhookEvent(upd.id);
        }
        const after = await prisma.webhookEvent.findUnique({ where: { id: upd.id }, select: { status: true, attempts: true, error: true, processedAt: true, payload: true } });
        assert.deepEqual([after!.status, after!.attempts, after!.error, after!.processedAt !== null, after!.payload], ["PROCESSED", 1, null, true, null], how);
        // Y no deja un registro de error de sincronización por algo que no falló.
        assert.equal(await prisma.syncLog.count(), errorsBefore, how);
        const c = await prisma.conversation.findUnique({ where: { externalConversationId: String(G) } });
        assert.deepEqual([c!.externalAssigneeId, c!.externalLabels], ["80", ["sucursal_ficticia_c"]], how);
      }
    });
    await check("5z3c. lo que sigue siendo un error de verdad: un evento sin contenido que nunca se procesó queda en ERROR, y un reintento legítimo sigue contando sus intentos", async () => {
      const lost = await prisma.webhookEvent.create({ data: { source: "EMOZION", eventType: "conversation_updated", accountId: 22, externalConversationId: "39879", status: "RECEIVED", attempts: 0 }, select: { id: true } });
      assert.equal((await processWebhookEvent(lost.id)).status, "ERROR");
      const row = await prisma.webhookEvent.findUnique({ where: { id: lost.id }, select: { status: true, attempts: true, error: true, processedAt: true } });
      assert.deepEqual([row!.status, row!.attempts, row!.processedAt, row!.error?.includes("PAYLOAD_MISSING")], ["ERROR", 1, null, true]);
      // Un cambio que sigue llegando antes que su alta: cada intento cuenta, y conserva el contenido para el siguiente.
      const base = rawConvCreated(39880, "+5491100000080", "Cliente Ficticio Pendiente", "open", [], null, "conversation_updated");
      const early = await fromRaw({ ...base, ...U(5) });
      for (const attempt of [1, 2]) {
        assert.equal((await processWebhookEvent(early.id)).status, "ERROR");
        const e = await prisma.webhookEvent.findUnique({ where: { id: early.id }, select: { attempts: true, payload: true, error: true } });
        assert.deepEqual([e!.attempts, e!.payload !== null, e!.error?.includes("UPDATE_OUT_OF_ORDER")], [attempt, true, true]);
      }
    });
    await check("5z4. cierre ATRASADO después de una reapertura: no vuelve a cerrar la conversación; el cierre queda en el historial con su hora", async () => {
      const D = 39873;
      const rawD = (event: string, status: string, labels: string[], extra: Record<string, unknown> = {}) =>
        ({ ...rawConvCreated(D, "+5491100000023", "Cliente Ficticio Atrasado", status, labels, null, event), ...extra });
      await run(rawD("conversation_created", "open", [], U(0)));
      // Emozion: se resuelve con venta (segundo 20) y el cliente la reabre (segundo 30). Llega primero la reapertura.
      await run(rawD("conversation_status_changed", "open", ["venta_concretada"], U(30)));
      await run(rawD("conversation_status_changed", "resolved", ["sucursal_ficticia_d", "venta_concretada"], U(20)));
      const c = await prisma.conversation.findUnique({ where: { externalConversationId: String(D) }, include: { stateHistory: { orderBy: [{ changedAt: "asc" }, { id: "asc" }] } } });
      assert.deepEqual([c!.status, c!.closureTypeName, c!.externalLabels], ["SIN_ASIGNAR", null, ["venta_concretada"]], "sigue abierta, sin cierre vigente y con las etiquetas del evento más nuevo");
      const late = c!.stateHistory.find((h) => h.toStatus === "RESUELTA");
      assert.ok(late, "el cierre no se pierde");
      assert.deepEqual([late!.changedAt.toISOString(), late!.closureTypeName, late!.externalLabelsSeen], [U(20).updated_at, "venta_concretada", ["sucursal_ficticia_d", "venta_concretada"]]);
      // Repetido: no agrega otra fila.
      await run(rawD("conversation_status_changed", "resolved", ["sucursal_ficticia_d", "venta_concretada"], U(20)));
      assert.equal(await prisma.conversationStateHistory.count({ where: { conversationId: c!.id, toStatus: "RESUELTA" } }), 1);
      // Un cambio de estado más nuevo sí se aplica.
      await run(rawD("conversation_status_changed", "resolved", ["venta_concretada"], U(40)));
      assert.equal((await prisma.conversation.findUnique({ where: { externalConversationId: String(D) } }))!.status, "RESUELTA");
    });
    await check("5z5. el reintento no toca errores que no son de orden ni los que agotaron los intentos", async () => {
      const E = "39874";
      const mk = (error: string, attempts: number) => prisma.webhookEvent.create({ data: { source: "EMOZION", eventType: "conversation_updated", accountId: 22, externalConversationId: E, payload: { event: "conversation_updated", updateEvent: { externalConversationId: E } }, status: "ERROR", attempts, error } });
      await mk("processor.tx|ProcessError|CONVERSATION_PAYLOAD_INVALID|", 1);
      await mk("texto de error de otro formato", 1);
      await mk("processor.tx|ProcessError|UPDATE_OUT_OF_ORDER|", 5);
      assert.deepEqual(await retryPendingEvents(E), { retried: 0, processed: 0 });
    });

    // 6. fallo de dominio → WebhookEvent ERROR + SyncLog ERROR persisten (rollback del dominio)
    await check("6. fallo de dominio → ERROR persiste; dominio rolled back", async () => {
      // status inválido (no producible por el mapper) → fuerza error de Prisma DENTRO de la tx.
      const bad = { event: "conversation_created", conversation: { externalConversationId: "88001", status: "NOPE_INVALID", source: "EMOZION", customerPhoneSnapshot: "+5491100000099", firstResponseAt: null, closedAt: null, externalCreatedAt: null, externalLabels: [], contact: { phone: "+5491100000099", displayName: "X" } } };
      const id = await fromNormalized("conversation_created", bad, "88001");
      const r = await processWebhookEvent(id);
      assert.equal(r.status, "ERROR");
      const we = await prisma.webhookEvent.findUnique({ where: { id } });
      assert.equal(we!.status, "ERROR"); assert.ok((we!.attempts ?? 0) >= 1);
      assert.ok(await prisma.syncLog.findFirst({ where: { source: "EMOZION", status: "ERROR" } }), "SyncLog ERROR persiste");
      assert.equal(await prisma.conversation.count({ where: { externalConversationId: "88001" } }), 0, "dominio rolled back");
      assert.equal(await prisma.customer.count({ where: { phone: "+5491100000099" } }), 0, "customer rolled back");
    });

    // 7. P2002 discrimina constraint (UNIT determinístico): phone NO idempotente; ext* SÍ
    await check("7. P2002 discrimina constraint (phone→ERROR; externalIds→idempotente)", () => {
      const mk = (target: unknown) => new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "5.22.0", meta: { target } } as any);
      assert.equal(isDomainIdempotencyUniqueViolation(mk(["externalMessageId"])), true);
      assert.equal(isDomainIdempotencyUniqueViolation(mk(["externalConversationId"])), true);
      assert.equal(isDomainIdempotencyUniqueViolation(mk("ConversationMessage_externalMessageId_key")), true);
      // B2.2: sourceExternalId (attachment) → idempotente; phone sigue ERROR (sin colisión de substrings)
      assert.equal(isDomainIdempotencyUniqueViolation(mk(["sourceExternalId"])), true);
      assert.equal(isDomainIdempotencyUniqueViolation(mk("ConversationAttachment_sourceExternalId_key")), true);
      assert.equal(isDomainIdempotencyUniqueViolation(mk(["phone"])), false);
      assert.equal(isDomainIdempotencyUniqueViolation(mk("Customer_phone_key")), false);
      const noMeta = new Prisma.PrismaClientKnownRequestError("x", { code: "P2002", clientVersion: "5.22.0" } as any);
      assert.equal(isDomainIdempotencyUniqueViolation(noMeta), false);
      assert.deepEqual(getUniqueViolationTarget(noMeta), []);
      assert.equal(getUniqueViolationTarget(new Prisma.PrismaClientKnownRequestError("x", { code: "P2025", clientVersion: "5.22.0" } as any)), null);
    });

    // 8. phone P2002 vía processor (concurrencia) → invariante: PROCESSED⇒conv existe; 1 Customer
    await check("8. phone compartido concurrente → invariante de seguridad (sin marca de éxito sin dominio)", async () => {
      const phone = "+5491100007777";
      const N = 6;
      const ids: string[] = [];
      for (let i = 0; i < N; i++) ids.push((await fromRaw(rawConvCreated(60000 + i, phone, "Recurrente", "open", []))).id);
      await Promise.all(ids.map((id) => processWebhookEvent(id)));
      assert.equal(await prisma.customer.count({ where: { phone } }), 1, "un solo Customer para el phone compartido");
      let processedCount = 0, errorCount = 0;
      for (let i = 0; i < N; i++) {
        const we = await prisma.webhookEvent.findUnique({ where: { id: ids[i] } });
        const convExists = (await prisma.conversation.count({ where: { externalConversationId: String(60000 + i) } })) > 0;
        if (we!.status === "PROCESSED") { processedCount++; assert.ok(convExists, `PROCESSED ⇒ conv existe (${60000 + i})`); }
        else { errorCount++; assert.equal(we!.status, "ERROR"); assert.ok(!convExists, `ERROR ⇒ sin conv parcial (${60000 + i})`); }
      }
      assert.equal(await prisma.conversation.count({ where: { customerPhoneSnapshot: phone } }), processedCount, "conv creadas == PROCESSED");
      console.log(`   (concurrencia: ${processedCount} PROCESSED, ${errorCount} ERROR)`);
    });

    // 9. CONSISTENCIA: conversation_created con ids discrepantes → handler-mapping ERROR, sin dominio
    await check("9. ids de conversación discrepantes → ERROR de mapeo, sin dominio", async () => {
      const raw = rawConvCreated(39099, "+5491100000004", "Cliente", "open", []);
      (raw as any).messages = [{ account_id: 22, conversation_id: 88888 }]; // ≠ id top-level
      const { id, builtStatus } = await fromRaw(raw);
      assert.equal(builtStatus, "ERROR", "buildFromRaw marca ERROR (no se mapea con id ambiguo)");
      const we = await prisma.webhookEvent.findUnique({ where: { id } });
      assert.equal(we!.status, "ERROR");
      assert.equal(await prisma.conversation.count({ where: { externalConversationId: "88888" } }), 0, "no se creó conversación con id ambiguo");
    });

    // ── B2.2: ATTACHMENTS ────────────────────────────────────────────────────────
    console.log("\n== B2.2: attachments ==");

    // a) mensaje nuevo con 1 attachment → message + 1 ConversationAttachment
    await check("a. mensaje nuevo + 1 attachment → crea message + 1 attachment", async () => {
      const { id } = await fromRaw(rawMsg({ convId: CONV, msgId: 26001, sourceId: "wamid-att1", mt: "incoming", content: "foto", senderId: 555, senderType: null, attachments: [rawAtt(31001)] }));
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      const m = await prisma.conversationMessage.findUnique({ where: { externalMessageId: "wamid-att1" }, include: { attachments: true } });
      assert.ok(m, "mensaje creado");
      assert.equal(m!.attachments.length, 1);
      assert.equal(m!.attachments[0].sourceExternalId, "emozion-attachment:31001");
      assert.equal(m!.attachments[0].conversationId, m!.conversationId, "conversationId del attachment = el del mensaje");
    });

    // b) mensaje nuevo con 2 attachments → crea ambos
    await check("b. mensaje nuevo + 2 attachments → crea ambos", async () => {
      const { id } = await fromRaw(rawMsg({ convId: CONV, msgId: 26002, sourceId: "wamid-att2", mt: "incoming", content: "dos fotos", senderId: 555, senderType: null, attachments: [rawAtt(31002, "image", 2048), rawAtt(31003, "file", 4096)] }));
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      const atts = await prisma.conversationAttachment.findMany({ where: { sourceExternalId: { in: ["emozion-attachment:31002", "emozion-attachment:31003"] } } });
      assert.equal(atts.length, 2);
    });

    // c) retry del mismo webhook (mismos attachments) → NO duplica
    await check("c. retry del mismo webhook → NO duplica attachments", async () => {
      const retry = await fromRaw(rawMsg({ convId: CONV, msgId: 26001, sourceId: "wamid-att1", mt: "incoming", content: "foto", senderId: 555, senderType: null, attachments: [rawAtt(31001)] }));
      assert.equal((await processWebhookEvent(retry.id)).status, "PROCESSED");
      assert.equal(await prisma.conversationAttachment.count({ where: { sourceExternalId: "emozion-attachment:31001" } }), 1, "no duplica");
      assert.equal(await prisma.conversationMessage.count({ where: { externalMessageId: "wamid-att1" } }), 1, "mensaje tampoco duplica");
    });

    // d/e) defaults: documentType=UNKNOWN, status=RECEIVED, source=EMOZION; mimeType/originalFileName=null
    await check("d/e. defaults UNKNOWN/RECEIVED/EMOZION; mimeType/originalFileName null; sizeBytes mapeado", async () => {
      const a = await prisma.conversationAttachment.findUnique({ where: { sourceExternalId: "emozion-attachment:31002" } });
      assert.ok(a);
      assert.equal(a!.documentType, "UNKNOWN");
      assert.equal(a!.status, "RECEIVED");
      assert.equal(a!.source, "EMOZION");
      assert.equal(a!.mimeType, null);
      assert.equal(a!.originalFileName, null);
      assert.equal(a!.mediaType, "image");
      assert.equal(a!.sizeBytes, 2048);
      assert.equal(a!.retentionUntil, null);
    });

    // f) RED DURA: data_url/thumb_url NO se persisten (leer el row y serializar; sentinelas ausentes)
    await check("f. red dura: data_url/thumb_url NO aparecen en el row persistido", async () => {
      const { id } = await fromRaw(rawMsg({ convId: CONV, msgId: 26004, sourceId: "wamid-att-pii", mt: "incoming", content: "receta", senderId: 555, senderType: null, attachments: [rawAtt(31004, "image", 5000, "PIITEST")] }));
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      const a = await prisma.conversationAttachment.findUnique({ where: { sourceExternalId: "emozion-attachment:31004" } });
      const json = JSON.stringify(a);
      assert.ok(!json.includes("SENTINEL_DATAURL"), "no persiste data_url");
      assert.ok(!json.includes("SENTINEL_THUMB"), "no persiste thumb_url");
      assert.ok(!/active_storage|https?:/i.test(json), "no persiste ninguna URL");
    });

    // g) falla un attachment DENTRO de la tx → rollback completo (sin mensaje, sin adjuntos)
    await check("g. attachment inválido (sizeBytes overflow Int4) → rollback total", async () => {
      const badMsg = {
        event: "message_created", externalConversationId: String(CONV), conversation: null,
        message: {
          externalMessageId: "wamid-badatt", externalSenderId: "555", author: "CUSTOMER", body: "x",
          mediaType: "image", isPrivate: false, sentAt: ISO, isActivity: false,
          attachments: [{ sourceExternalId: "emozion-attachment:badsize", mediaType: "image", sizeBytes: 9999999999, mimeType: null, originalFileName: null }],
        },
      };
      const id = await fromNormalized("message_created", badMsg, String(CONV));
      const r = await processWebhookEvent(id);
      assert.equal(r.status, "ERROR");
      assert.equal(await prisma.conversationMessage.count({ where: { externalMessageId: "wamid-badatt" } }), 0, "mensaje rolled back");
      assert.equal(await prisma.conversationAttachment.count({ where: { sourceExternalId: "emozion-attachment:badsize" } }), 0, "attachment rolled back");
    });

    // h) reenvío del mismo attachment NO duplica (find-create-if-absent).
    //
    // ALCANCE / LÍMITE EXPLÍCITO: este smoke NO cubre el end-to-end del P2002 sobre
    // sourceExternalId bajo CARRERA REAL. Con una sola conexión las dos tx se serializan: la
    // segunda corre su findUnique DESPUÉS del commit de la primera → encuentra el row → continue
    // (rama find-skip), sin llegar nunca al create→P2002. Forzar el choque exige una carrera
    // genuina (dos tx que no ven el write uncommitted de la otra), no reproducible de forma
    // determinística acá. Lo que SÍ está cubierto determinísticamente es la CLASIFICACIÓN del
    // P2002 (caso 7: isDomainIdempotencyUniqueViolation incluye sourceExternalId → idempotente;
    // phone → ERROR). Acá solo verificamos el invariante observable: reenvío no duplica + PROCESSED.
    await check("h. reenvío del mismo attachment no duplica (find-skip; P2002 e2e NO cubierto, ver caso 7)", async () => {
      const base = await fromRaw(rawMsg({ convId: CONV, msgId: 26005, sourceId: "wamid-h", mt: "incoming", content: "msg", senderId: 555, senderType: null, attachments: [rawAtt(31005)] }));
      assert.equal((await processWebhookEvent(base.id)).status, "PROCESSED");
      // reenvío idéntico (mismo mensaje, mismo attachment) → find-skip, no duplica.
      const again = await fromRaw(rawMsg({ convId: CONV, msgId: 26005, sourceId: "wamid-h", mt: "incoming", content: "msg", senderId: 555, senderType: null, attachments: [rawAtt(31005)] }));
      assert.equal((await processWebhookEvent(again.id)).status, "PROCESSED");
      assert.equal(await prisma.conversationAttachment.count({ where: { sourceExternalId: "emozion-attachment:31005" } }), 1, "reenvío no duplica");
    });

    // j) CASO DE BORDE (distingue B de A): mensaje PREEXISTENTE + attachment NUEVO en el reenvío →
    //    el nuevo SE CREA (find-create-if-absent lo detecta ausente), no se pierde.
    await check("j. mensaje preexistente + attachment NUEVO en reenvío → se crea (Opción B)", async () => {
      const e1 = await fromRaw(rawMsg({ convId: CONV, msgId: 26006, sourceId: "wamid-j", mt: "incoming", content: "1 adj", senderId: 555, senderType: null, attachments: [rawAtt(31006)] }));
      assert.equal((await processWebhookEvent(e1.id)).status, "PROCESSED");
      // reenvío del MISMO mensaje con un adjunto adicional (j1 ya estaba + j2 nuevo)
      const e2 = await fromRaw(rawMsg({ convId: CONV, msgId: 26006, sourceId: "wamid-j", mt: "incoming", content: "1 adj", senderId: 555, senderType: null, attachments: [rawAtt(31006), rawAtt(31007)] }));
      assert.equal((await processWebhookEvent(e2.id)).status, "PROCESSED");
      assert.equal(await prisma.conversationMessage.count({ where: { externalMessageId: "wamid-j" } }), 1, "mensaje no duplica");
      assert.equal(await prisma.conversationAttachment.count({ where: { sourceExternalId: "emozion-attachment:31006" } }), 1, "adjunto preexistente no duplica");
      assert.equal(await prisma.conversationAttachment.count({ where: { sourceExternalId: "emozion-attachment:31007" } }), 1, "adjunto NUEVO se creó (no se perdió)");
    });

    // ── B6.3-C2: CAPTURA DE ORIGEN (transientSourceUrls) ─────────────────────────────
    console.log("\n== B6.3-C2: captura de origen ==");
    const ALLOWED = "emozion.example"; // host de los fixtures rawAtt (placeholder sintético)
    const ON_ENV = { ATTACHMENT_SOURCE_CAPTURE: "on", ATTACHMENT_COPY_JOB_ENABLED: "true", ATTACHMENT_SOURCE_ALLOWED_HOSTS: ALLOWED };
    const ON = resolveCaptureMode(ON_ENV, () => true);           // "on" EFECTIVO (mismo resolver que el route)
    const REJECTING = resolveCaptureMode({ ...ON_ENV, ATTACHMENT_SOURCE_ALLOWED_HOSTS: "other.example" }, () => true);
    const PROBE_ENV = { ATTACHMENT_SOURCE_CAPTURE: "probe", ATTACHMENT_SOURCE_PROBE_UNTIL: "2999-01-01T00:00:00Z" };
    const PROBE = resolveCaptureMode(PROBE_ENV, () => false);
    assert.equal(ON.mode, "on"); assert.equal(REJECTING.mode, "on"); assert.equal(PROBE.mode, "probe");
    const attRow = (sid: string) => prisma.conversationAttachment.findUnique({ where: { sourceExternalId: sid } });

    // (a) captura off → transientSourceUrls SQL NULL; adjunto NO_ORIGIN SOURCE_NOT_CAPTURED
    await check("B6.3-a. off → transientSourceUrls SQL NULL; adjunto NO_ORIGIN SOURCE_NOT_CAPTURED", async () => {
      const { id } = await fromRaw(rawMsg({ convId: CONV, msgId: 27001, sourceId: "wamid-b63a", mt: "incoming", content: "a", senderId: 555, senderType: null, attachments: [rawAtt(32001, "image", 1000, "B63A")] }));
      assert.equal(await transientIsSqlNull(id), true, "off no escribe transientSourceUrls");
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      assert.equal(await transientIsSqlNull(id), true);
      const a = await attRow("emozion-attachment:32001");
      assert.equal(a!.storageStatus, "NO_ORIGIN");
      assert.equal(a!.storageLastError, "SOURCE_NOT_CAPTURED");
      assert.equal(a!.sourceFetchUrl, null);
      assert.ok(!JSON.stringify(a).includes("SENTINEL"), "ninguna URL persistida");
    });

    // (b) "on" efectivo → URL SOLO en sourceFetchUrl; payload sin sentinelas; transientSourceUrls SQL NULL tras PROCESSED
    await check("B6.3-b. on efectivo → URL solo en sourceFetchUrl; payload limpio; transientSourceUrls IS NULL tras PROCESSED", async () => {
      const raw = rawMsg({ convId: CONV, msgId: 27002, sourceId: "wamid-b63b", mt: "incoming", content: "b", senderId: 555, senderType: null, attachments: [rawAtt(32002, "image", 1000, "B63B")] });
      const expectedUrl = raw.attachments![0].data_url;
      const { id } = await fromRaw(raw, { capture: ON });
      const before = await prisma.webhookEvent.findUnique({ where: { id }, select: { payload: true } });
      assert.ok(!JSON.stringify(before!.payload).includes("SENTINEL"), "payload NUNCA lleva la URL");
      assert.equal(await transientIsSqlNull(id), false, "transientSourceUrls escrito en el mismo create");
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      assert.equal(await transientIsSqlNull(id), true, "anulado (SQL NULL) en el update a PROCESSED");
      const we = await prisma.webhookEvent.findUnique({ where: { id }, select: { receivedAt: true, payload: true } });
      assert.equal(we!.payload, null);
      const a = await attRow("emozion-attachment:32002");
      assert.equal(a!.storageStatus, "PENDING");
      assert.equal(a!.sourceFetchUrl, expectedUrl);
      assert.equal(a!.sourceFetchCapturedAt!.getTime(), we!.receivedAt.getTime(), "capturedAt = receivedAt del evento");
      assert.equal(a!.storageLastError, null);
      const { sourceFetchUrl: _u, ...rest } = a!;
      assert.ok(!JSON.stringify(rest).includes("SENTINEL"), "la URL vive SOLO en sourceFetchUrl");
      const m = await prisma.conversationMessage.findUnique({ where: { externalMessageId: "wamid-b63b" } });
      assert.ok(!JSON.stringify(m).includes("SENTINEL"), "el mensaje no lleva la URL");
    });

    // (c) host rechazado → NO_ORIGIN SOURCE_URL_REJECTED; (c2) sin data_url → SOURCE_URL_MISSING
    await check("B6.3-c. host fuera de allowlist → NO_ORIGIN SOURCE_URL_REJECTED; sin data_url → SOURCE_URL_MISSING", async () => {
      const { id } = await fromRaw(rawMsg({ convId: CONV, msgId: 27003, sourceId: "wamid-b63c", mt: "incoming", content: "c", senderId: 555, senderType: null,
        attachments: [rawAtt(32003, "image", 1000, "B63C"), { id: 32013, file_type: "file", file_size: 10 }] }), { capture: REJECTING });
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      assert.equal(await transientIsSqlNull(id), true);
      const rej = await attRow("emozion-attachment:32003");
      assert.equal(rej!.storageStatus, "NO_ORIGIN"); assert.equal(rej!.storageLastError, "SOURCE_URL_REJECTED"); assert.equal(rej!.sourceFetchUrl, null);
      const miss = await attRow("emozion-attachment:32013");
      assert.equal(miss!.storageStatus, "NO_ORIGIN"); assert.equal(miss!.storageLastError, "SOURCE_URL_MISSING"); assert.equal(miss!.sourceFetchUrl, null);
    });

    // (d) evento en ERROR conserva transientSourceUrls (lo limpia el TTL de C3); sin dominio parcial
    await check("B6.3-d. evento ERROR (huérfano) conserva transientSourceUrls; sin adjunto creado", async () => {
      const { id } = await fromRaw(rawMsg({ convId: null, msgId: 27004, sourceId: "wamid-b63d", mt: "incoming", content: "d", senderId: 555, senderType: null, embedConv: false, attachments: [rawAtt(32004, "image", 1000, "B63D")] }), { capture: ON });
      const r = await processWebhookEvent(id);
      assert.equal(r.status, "ERROR");
      assert.equal(await transientIsSqlNull(id), false, "ERROR NO toca transientSourceUrls");
      assert.equal(await prisma.conversationAttachment.count({ where: { sourceExternalId: "emozion-attachment:32004" } }), 0);
    });

    // (e) probe → nada persistido (ni payload, ni transientSourceUrls, ni el adjunto); log enmascarado
    await check("B6.3-e. probe → nada persistido; log solo con forma enmascarada", async () => {
      __resetAttachmentSourceStateForTests();
      const raw = rawMsg({ convId: CONV, msgId: 27005, sourceId: "wamid-b63e", mt: "incoming", content: "e", senderId: 555, senderType: null, attachments: [rawAtt(32005, "image", 1000, "B63E")] });
      const { id } = await fromRaw(raw, { capture: PROBE });
      const logs: string[] = [];
      const ol = console.log;
      console.log = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
      let probed: boolean;
      try { probed = maybeProbeSourceUrls(id, raw.attachments, PROBE_ENV); } finally { console.log = ol; }
      assert.equal(probed, true, "el probe logueó");
      assert.equal(logs.length, 1);
      assert.ok(!/SENTINEL|https?:\/\//.test(logs[0]), "el log del probe no contiene la URL");
      assert.equal(await transientIsSqlNull(id), true, "probe no escribe transientSourceUrls");
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      const a = await attRow("emozion-attachment:32005");
      assert.equal(a!.storageStatus, "NO_ORIGIN"); assert.equal(a!.storageLastError, "SOURCE_NOT_CAPTURED"); assert.equal(a!.sourceFetchUrl, null);
      assert.ok(!JSON.stringify(a).includes("SENTINEL"));
    });

    // (f) "on" + EMOZION_DEBUG_CAPTURE → NO escribe transientSourceUrls
    await check("B6.3-f. on + EMOZION_DEBUG_CAPTURE → no escribe transientSourceUrls", async () => {
      const { id } = await fromRaw(rawMsg({ convId: CONV, msgId: 27006, sourceId: "wamid-b63f", mt: "incoming", content: "f", senderId: 555, senderType: null, attachments: [rawAtt(32006, "image", 1000, "B63F")] }), { capture: ON, debugOn: true });
      assert.equal(await transientIsSqlNull(id), true);
      await processWebhookEvent(id); // con payload de debug el processor falla (ERROR): documentado
      assert.equal(await transientIsSqlNull(id), true);
      assert.equal(await prisma.conversationAttachment.count({ where: { sourceExternalId: "emozion-attachment:32006" } }), 0);
    });

    // (g) adjunto YA existente → sin cambios (sin backfill), aunque el reenvío traiga URL con "on"
    await check("B6.3-g. adjunto preexistente + reenvío con 'on' → sin backfill; transientSourceUrls anulado", async () => {
      const first = await fromRaw(rawMsg({ convId: CONV, msgId: 27007, sourceId: "wamid-b63g", mt: "incoming", content: "g", senderId: 555, senderType: null, attachments: [rawAtt(32007, "image", 1000, "B63G")] }));
      assert.equal((await processWebhookEvent(first.id)).status, "PROCESSED");
      const before = await attRow("emozion-attachment:32007");
      const again = await fromRaw(rawMsg({ convId: CONV, msgId: 27007, sourceId: "wamid-b63g", mt: "incoming", content: "g", senderId: 555, senderType: null, attachments: [rawAtt(32007, "image", 1000, "B63G")] }), { capture: ON });
      assert.equal(await transientIsSqlNull(again.id), false);
      assert.equal((await processWebhookEvent(again.id)).status, "PROCESSED");
      assert.equal(await transientIsSqlNull(again.id), true);
      const after = await attRow("emozion-attachment:32007");
      assert.deepEqual(after, before, "fila del adjunto idéntica (sin backfill)");
      assert.equal(after!.storageStatus, "NO_ORIGIN"); assert.equal(after!.sourceFetchUrl, null);
    });

    // B6.3-C2b: fallo REAL de Prisma en el create del adjunto (sizeBytes > INT4) con captura "on"
    // y URL sentinel + texto de cliente sentinel → los sumideros NO contienen ninguno.
    await check("B6.3-C2b. fallo real del create (overflow INT) → error/SyncLog/logs sin URL ni texto de cliente", async () => {
      const PII = "SENTINEL_CLIENTE_TXT necesito mi receta";
      const raw = rawMsg({ convId: CONV, msgId: 27008, sourceId: "wamid-b63err", mt: "incoming", content: PII, senderId: 555, senderType: null,
        attachments: [rawAtt(32008, "image", 9999999999, "B63ERR")] });
      const { id } = await fromRaw(raw, { capture: ON });
      const syncBefore = await prisma.syncLog.count();
      // Captura TODO lo que se escriba a stdout/stderr durante el procesamiento.
      let captured = "";
      const ow = process.stdout.write.bind(process.stdout), ew = process.stderr.write.bind(process.stderr);
      (process.stdout as any).write = (c: any, ...a: any[]) => { captured += String(c); return true; };
      (process.stderr as any).write = (c: any, ...a: any[]) => { captured += String(c); return true; };
      let r;
      try { r = await processWebhookEvent(id); } finally { (process.stdout as any).write = ow; (process.stderr as any).write = ew; }
      assert.equal(r.status, "ERROR");
      assert.ok(!/SENTINEL|necesito|receta|https?:\/\//.test(r.error ?? ""), "ProcessResult.error sin datos");
      const we = await prisma.webhookEvent.findUnique({ where: { id }, select: { status: true, error: true } });
      assert.equal(we!.status, "ERROR");
      assert.ok(we!.error!.startsWith("ingest.attachment|Prisma"), `código seguro con stage etiquetado (fue: ${we!.error})`);
      assert.ok(!/SENTINEL|necesito|receta|https?:\/\/|emozion\.example/.test(we!.error!), "WebhookEvent.error sin URL ni texto de cliente");
      const logs = await prisma.syncLog.findMany({ orderBy: { createdAt: "desc" }, take: (await prisma.syncLog.count()) - syncBefore });
      assert.equal(logs.length, 1, "un SyncLog de fallo");
      assert.ok(!/SENTINEL|necesito|receta|https?:\/\/|emozion\.example/.test(JSON.stringify(logs)), "SyncLog sin URL ni texto de cliente");
      assert.equal((captured.match(/SENTINEL/g) ?? []).length, 0, "0 apariciones del sentinel en stdout/stderr");
      assert.equal(await transientIsSqlNull(id), false, "ERROR conserva transientSourceUrls (lo limpia M3)");
      assert.equal(await prisma.conversationAttachment.count({ where: { sourceExternalId: "emozion-attachment:32008" } }), 0, "rollback");
    });

    // Invariante: ningún PROCESSED con transientSourceUrls no nulo
    await check("B6.3-inv. cero WebhookEvent PROCESSED con transientSourceUrls IS NOT NULL", async () => {
      const rows = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM "WebhookEvent" WHERE status = 'PROCESSED' AND "transientSourceUrls" IS NOT NULL`;
      assert.equal(Number(rows[0].n), 0);
    });

    // message_updated (19/12): solo el estado de entrega de un mensaje que publicó el agente.
    console.log("\n== message_updated ==");
    const counts = async () => {
      const rows = await prisma.$queryRaw<{ c: bigint; m: bigint; h: bigint; u: Date | null }[]>`SELECT (SELECT count(*) FROM "Conversation")::bigint AS c, (SELECT count(*) FROM "ConversationMessage")::bigint AS m, (SELECT count(*) FROM "ConversationStateHistory")::bigint AS h, (SELECT max("updatedAt") FROM "Conversation") AS u`;
      return [Number(rows[0].c), Number(rows[0].m), Number(rows[0].h), rows[0].u?.getTime() ?? 0];
    };
    const rawUpdated = (id: number, status: string | undefined) => ({ event: "message_updated", account: { id: 22 }, id, message_type: "outgoing", content: "texto que no se guarda", ...(status ? { status } : {}), conversation: { id: CONV, inbox_id: 53 } });
    await check("message_updated de un mensaje que no es del agente: procesado, sin tocar conversaciones ni mensajes, y sin guardar el texto", async () => {
      const before = await counts();
      const { id } = await fromRaw(rawUpdated(880001, "delivered"));
      assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
      assert.deepEqual(await counts(), before);
      const ev = await prisma.webhookEvent.findUnique({ where: { id }, select: { payload: true } });
      assert.equal(JSON.stringify(ev?.payload ?? "").includes("texto"), false);
    });
    await check("message_updated sin estado de entrega (una edición) queda ignorado", async () => {
      assert.equal((await fromRaw(rawUpdated(880002, undefined))).builtStatus, "IGNORED");
    });
    await check("message_updated de un mensaje que hubiera publicado el agente: la ingesta lo reconoce y no escribe en las tablas del agente (todavía no publica nada)", async () => {
      const conv = await prisma.conversation.findUnique({ where: { externalConversationId: String(CONV) }, select: { id: true } });
      await prisma.$executeRawUnsafe(`INSERT INTO "AgentConversationState" ("conversationId", "updatedAt") VALUES ($1, now())`, conv!.id);
      await prisma.$executeRawUnsafe(`INSERT INTO "AgentTurn" (id, "conversationId", "triggerMessageId", mode, status) VALUES ('t-smoke', $1, 'm-smoke', 'respuestas', 'DECIDIDO')`, conv!.id);
      await prisma.$executeRawUnsafe(`INSERT INTO "AgentAction" (id, "turnId", "conversationId", kind, mode, "dedupeKey", status, "providerMessageId", "updatedAt") VALUES ('a-smoke', 't-smoke', $1, 'respuesta', 'respuestas', 'd-smoke', 'sent', '880003', now())`, conv!.id);
      const status = async () => (await prisma.$queryRaw<{ status: string }[]>`SELECT status FROM "AgentAction" WHERE id = 'a-smoke'`)[0].status;
      const before = await counts();
      for (const [sent, expected] of [["read", "sent"], ["delivered", "sent"]] as const) {
        const { id } = await fromRaw(rawUpdated(880003, sent));
        assert.equal((await processWebhookEvent(id)).status, "PROCESSED");
        assert.equal(await status(), expected);
      }
      assert.deepEqual(await counts(), before);
    });
    // ── Por HTTP, el receptor real, con el agente apagado (las variables del agente ausentes, como en el despliegue apagado) ──
    await check("receptor por HTTP con las variables del agente ausentes: la ingesta de siempre funciona entera, el evento no lleva la marca del agente y las tablas del agente quedan sin filas", async () => {
      const saved = { ...process.env };
      process.env.VERCEL_ENV = "production";
      process.env.EMOZION_WEBHOOK_SECRET = "secreto-de-prueba-inventado";
      delete process.env.AGENT_RUNTIME_MODE; delete process.env.AGENT_RUNTIME_SWEEP_SECRET; delete process.env.EMOZION_DEBUG_CAPTURE;
      try {
        const { POST } = await import("../../app/api/call-center/emozion/webhook/[secret]/route");
        const { NextRequest } = await import("next/server");
        const post = (secret: string, body: unknown) => POST(new NextRequest(`https://plataforma.invalid/api/call-center/emozion/webhook/${secret}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), { params: { secret } });
        const agentTables = (await prisma.$queryRawUnsafe<Array<{ tablename: string }>>(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'Agent%' ORDER BY tablename`)).map((t) => t.tablename);
        assert.ok(agentTables.includes("AgentConversationState") && agentTables.includes("AgentTurn"), "las tablas del agente están");
        const rowsOf = async () => Object.fromEntries(await Promise.all(agentTables.map(async (t) => [t, Number((await prisma.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "${t}"`))[0].n)] as const)));
        const before = await rowsOf();
        const eventsBefore = await prisma.webhookEvent.count();
        // Con otro secreto no entra nada.
        assert.equal((await post("otro-secreto", rawMsg({ convId: 39301, msgId: 930000, sourceId: "wamid-http-no", mt: "incoming", content: "no entra", senderId: 555, senderType: null }))).status, 404);
        assert.equal(await prisma.webhookEvent.count(), eventsBefore);
        // Un mensaje público del cliente en una conversación nueva, un cambio de estado y una respuesta del operador.
        const secret = "secreto-de-prueba-inventado";
        const incoming = await post(secret, rawMsg({ convId: 39301, msgId: 930001, sourceId: "wamid-http-1", mt: "incoming", content: "¿a qué hora abren? (http)", senderId: 555, senderType: null, phone: "+5491100009301" }));
        assert.equal(incoming.status, 200);
        const reply = await post(secret, rawMsg({ convId: 39301, msgId: 930002, sourceId: "wamid-http-2", mt: "outgoing", content: "Abrimos a las 8 (http)", senderId: 165, senderType: "user", phone: "+5491100009301" }));
        assert.equal(reply.status, 200);
        const events = await prisma.webhookEvent.findMany({ where: { externalConversationId: "39301" }, select: { status: true, payload: true, eventType: true, error: true } });
        assert.equal(events.length, 2);
        assert.deepEqual(events.map((e) => e.status), ["PROCESSED", "PROCESSED"]);
        // Procesado, el evento no guarda nada: ni el contenido ni una marca del agente.
        for (const e of events) assert.ok(e.payload === null || JSON.stringify(e.payload) === "null", "el evento procesado no guarda contenido ni marca");
        const conv = await prisma.conversation.findFirst({ where: { externalConversationId: "39301" }, select: { id: true, status: true } });
        assert.ok(conv, "la conversación quedó creada");
        const stored = await prisma.conversationMessage.findMany({ where: { conversationId: conv.id }, orderBy: { externalMessageId: "asc" }, select: { author: true, body: true, externalSenderId: true } });
        assert.deepEqual(stored.map((m) => [m.author, m.body]), [["CUSTOMER", "¿a qué hora abren? (http)"], ["OPERATOR", "Abrimos a las 8 (http)"]]);
        assert.equal(stored[1].externalSenderId, "165");
        // El agente no hizo nada: ninguna fila nueva en ninguna de sus tablas (las que hay son de las comprobaciones de más arriba),
        // y nada anotado para esa conversación.
        assert.deepEqual(await rowsOf(), before);
        assert.equal(Number((await prisma.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "AgentConversationState" WHERE "conversationId" = $1`, conv.id))[0].n), 0);
        assert.equal(Number((await prisma.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "AgentTurn" WHERE "conversationId" = $1`, conv.id))[0].n), 0);
      } finally {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
      }
    });
    await check("receptor por HTTP durante una rotación: entran los eventos con cualquiera de los dos secretos, sin perder ni repetir ninguno; retirado el viejo, no entra más; ningún registro escribe un secreto", async () => {
      const saved = { ...process.env };
      const OLD = "secreto-viejo-inventado", NEW = "secreto-nuevo-inventado-0123456789-abcdef";
      const logged: string[] = [];
      const original = { log: console.log, error: console.error };
      const quiet = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
      delete process.env.AGENT_RUNTIME_MODE; delete process.env.EMOZION_DEBUG_CAPTURE;
      try {
        const { POST, GET } = await import("../../app/api/call-center/emozion/webhook/[secret]/route");
        const { NextRequest } = await import("next/server");
        const at = (secret: string, method: string, body?: string) => [new NextRequest(`https://plataforma.invalid/api/call-center/emozion/webhook/${secret}`, { method, ...(body === undefined ? {} : { body, headers: { "content-type": "application/json" } }) }), { params: { secret } }] as const;
        const send = async (secret: string, n: number) => (await POST(...at(secret, "POST", JSON.stringify(rawMsg({ convId: 39650, msgId: 965000 + n, sourceId: `wamid-rot-${n}`, mt: "incoming", content: "hola (rotación)", senderId: 555, senderType: null, phone: "+5491100009650" }))))).status;
        const probe = async (secret: string) => (await GET(...at(secret, "GET"))).status;
        const saw = () => prisma.webhookEvent.count({ where: { externalConversationId: "39650", status: "PROCESSED" } });
        console.log = quiet; console.error = quiet;
        // Antes: solo el viejo.
        process.env.EMOZION_WEBHOOK_SECRET = OLD; delete process.env.EMOZION_WEBHOOK_SECRET_NEXT;
        assert.deepEqual([await send(OLD, 1), await send(NEW, 90), await probe(OLD), await probe(NEW)], [200, 404, 405, 404]);
        // Durante: los dos, mezclados, como cuando Emozion ya cambió la dirección pero quedaban avisos en camino.
        process.env.EMOZION_WEBHOOK_SECRET_NEXT = NEW;
        assert.deepEqual([await send(OLD, 2), await send(NEW, 3), await send(OLD, 4), await send(NEW, 5), await send("otro", 91)], [200, 200, 200, 200, 404]);
        assert.deepEqual([await probe(OLD), await probe(NEW)], [405, 405]);
        // El mismo aviso por las dos direcciones no duplica el mensaje.
        assert.equal(await send(NEW, 2), 200);
        // Después: el nuevo queda como el único.
        process.env.EMOZION_WEBHOOK_SECRET = NEW; delete process.env.EMOZION_WEBHOOK_SECRET_NEXT;
        assert.deepEqual([await send(NEW, 6), await send(OLD, 92), await probe(NEW), await probe(OLD)], [200, 404, 405, 404]);
        console.log = original.log; console.error = original.error;
        assert.equal(await saw(), 7);
        const conv = await prisma.conversation.findFirstOrThrow({ where: { externalConversationId: "39650" }, select: { id: true } });
        assert.equal(await prisma.conversationMessage.count({ where: { conversationId: conv.id } }), 6);
        // Mirar una dirección no guardó nada, y los registros dicen cuál se usó sin el valor.
        const all = logged.join("\n");
        assert.equal(all.includes(OLD) || all.includes(NEW), false);
        assert.equal((all.match(/"key":"nuevo"/g) ?? []).length, 3); assert.equal((all.match(/"key":"vigente"/g) ?? []).length, 4);
      } finally {
        console.log = original.log; console.error = original.error;
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
      }
    });
    await check("receptor por HTTP con el agente prendido: contesta sin esperar el barrido, el barrido corre después, uno solo para varios eventos, y si falla la ingesta no se entera", async () => {
      const saved = { ...process.env };
      const CONTEXT = Symbol.for("@vercel/request-context");
      const globals = globalThis as unknown as Record<symbol, unknown>;
      const later: Promise<unknown>[] = [];
      globals[CONTEXT] = { get: () => ({ waitUntil: (w: Promise<unknown>) => { later.push(w); } }) };
      Object.assign(process.env, { VERCEL_ENV: "production", EMOZION_WEBHOOK_SECRET: "secreto-de-prueba-inventado", AGENT_RUNTIME_MODE: "sombra" });
      delete process.env.ANTHROPIC_API_KEY; delete process.env.EMOZION_DEBUG_CAPTURE;
      const row = () => prisma.syncLog.findUnique({ where: { id: "agent-runtime-sweep" } });
      try {
        const { POST } = await import("../../app/api/call-center/emozion/webhook/[secret]/route");
        const { NextRequest } = await import("next/server");
        const secret = "secreto-de-prueba-inventado";
        const post = (n: number) => POST(new NextRequest(`https://plataforma.invalid/api/call-center/emozion/webhook/${secret}`, { method: "POST", body: JSON.stringify(rawMsg({ convId: 39400 + n, msgId: 940000 + n, sourceId: `wamid-barrido-${n}`, mt: "incoming", content: "hola (barrido)", senderId: 555, senderType: null, phone: `+549110000940${n}` })), headers: { "content-type": "application/json" } }), { params: { secret } });
        assert.equal(await row(), null);
        // Una traba en la fila del barrido: si la respuesta lo esperara, este pedido no terminaría.
        const responses = await prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`LOCK TABLE "SyncLog" IN ACCESS EXCLUSIVE MODE`);
          return Promise.race([Promise.all([1, 2, 3].map(post)), new Promise<null>((done) => setTimeout(() => done(null), 8000))]);
        }, { timeout: 15000 });
        assert.ok(responses !== null, "contestó sin esperar el barrido");
        assert.deepEqual(responses.map((r) => r.status), [200, 200, 200]);
        assert.equal(await prisma.webhookEvent.count({ where: { externalConversationId: { in: ["39401", "39402", "39403"] }, status: "PROCESSED" } }), 3);
        assert.ok(later.length >= 3, "el trabajo quedó para después de contestar");
        await Promise.all(later);
        const swept = await row();
        assert.ok(swept, "un evento barrió"); assert.equal(swept.status, "SUCCESS");
        assert.equal(await prisma.syncLog.count({ where: { id: "agent-runtime-sweep" } }), 1);
        // Sin configuración guardada el agente está apagado: no hay ninguna decisión ni llamada al modelo.
        assert.equal(await prisma.agentModelCall.count({ where: { source: "sombra" } }), 0);
      } finally {
        delete globals[CONTEXT];
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
        await prisma.syncLog.deleteMany({ where: { id: "agent-runtime-sweep" } });
      }
    });
    await check("barrido por HTTP sin su secreto: contesta «no disponible» sin llegar a la base (la base a la que apunta ni siquiera existe)", async () => {
      // En otro proceso, apuntando a un puerto cerrado: si el barrido tocara la base, fallaría con otro estado.
      const script = `import("./src/app/api/sync/agent-runtime-sweep/route").then(async (m) => { const ns = await import("next/server"); const NextRequest = ns.NextRequest ?? ns.default.NextRequest; const POST = m.POST ?? m.default.POST; const r = await POST(new NextRequest("https://plataforma.invalid/api/sync/agent-runtime-sweep", { method: "POST", headers: { authorization: "Bearer cualquiera" } })); console.log("ESTADO=" + r.status + " " + JSON.stringify(await r.json().catch(() => null))); });`;
      const childEnv: Record<string, string | undefined> = { ...process.env, VERCEL_ENV: "production", DATABASE_URL: "postgresql://nadie@127.0.0.1:9/no_existe?connect_timeout=2" };
      delete childEnv.AGENT_RUNTIME_MODE; delete childEnv.AGENT_RUNTIME_SWEEP_SECRET;
      const out = execSync(`npx tsx -e ${JSON.stringify(script)}`, { env: childEnv as NodeJS.ProcessEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      assert.match(out, /ESTADO=503 \{"status":"unavailable"\}/);
      // El control: con el secreto cargado y el pedido bien firmado, el barrido sí va a la base (y ahí falla, porque no existe).
      const withSecret = execSync(`npx tsx -e ${JSON.stringify(script.replace("Bearer cualquiera", "Bearer secreto-inventado-de-barrido-0123456789"))}`, { env: { ...childEnv, AGENT_RUNTIME_SWEEP_SECRET: "secreto-inventado-de-barrido-0123456789" } as unknown as NodeJS.ProcessEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      assert.match(withSecret, /ESTADO=500/);
    });
    await check("message_updated con el gate sin aplicar (sin las tablas del agente): procesado, sin error y sin tocar nada", async () => {
      await prisma.$executeRawUnsafe(`DROP TABLE "AgentAction", "AgentTurn", "AgentConversationState"`);
      const before = await counts();
      const errorsBefore = await prisma.syncLog.count();
      const { id } = await fromRaw(rawUpdated(880004, "delivered"));
      const r = await processWebhookEvent(id);
      assert.equal(r.status, "PROCESSED");
      assert.deepEqual(await counts(), before);
      assert.equal(await prisma.syncLog.count(), errorsBefore);
      // La ingesta de siempre sigue igual sin esas tablas.
      const inc = await fromRaw(rawMsg({ convId: CONV, msgId: 880005, sourceId: "wamid-sin-tablas", mt: "incoming", content: "hola de nuevo", senderId: 555, senderType: null }));
      assert.equal((await processWebhookEvent(inc.id)).status, "PROCESSED");
    });

    // Verificación agregada + salida sanitizada
    console.log("\n== verificación agregada (sanitizada) ==");
    const customers = await prisma.customer.findMany({ select: { phone: true, displayName: true } });
    console.log("customers:", customers.map((c) => ({ phone: last4(c.phone), name: c.displayName ? "present" : "null" })));
    const msgs = await prisma.conversationMessage.findMany({ select: { author: true, body: true, isPrivate: true } });
    console.log("messages:", msgs.map((x) => ({ author: x.author, bodyLen: x.body?.length ?? 0, isPrivate: x.isPrivate })));
    const syncSucc = await prisma.syncLog.count({ where: { status: "SUCCESS" } });
    const syncErrC = await prisma.syncLog.count({ where: { status: { in: ["ERROR", "PARTIAL"] } } });
    console.log(`SyncLog SUCCESS=${syncSucc} ERROR/PARTIAL=${syncErrC}`);
    await check("SyncLog solo para fallo (éxito no escribe)", () => { assert.equal(syncSucc, 0); assert.ok(syncErrC >= 1); });
  } finally {
    await (await import("../prisma")).prisma.$disconnect().catch(() => {});
    console.log("\n== teardown ==");
    try { await adminExec(`DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE)`); console.log("teardown OK — DB efímera eliminada."); }
    catch (e) { console.error(`TEARDOWN FAILED: borrar manualmente "${TEST_DB}". ${e instanceof Error ? e.message : String(e)}`); }
  }

  console.log(`\nprocessor.smoke: ${pass} ok, ${fails.length} fail`);
  if (fails.length) process.exit(1);
}

main().catch(async (e) => {
  console.error("ERROR:", e instanceof Error ? e.message : String(e));
  try { await adminExec(`DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE)`); } catch (te) { console.error(`TEARDOWN FAILED: borrar "${TEST_DB}". ${te instanceof Error ? te.message : String(te)}`); }
  process.exit(1);
});
