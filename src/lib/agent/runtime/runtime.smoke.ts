/**
 * SMOKE del agente conectado a la operación, contra una base Postgres LOCAL EFÍMERA. NO toca Neon,
 * ni Emozion, ni el modelo real: el modelo es el de reglas y los datos son inventados.
 *
 * 1. Crea la base con el schema anterior (BASE_COMMIT) y aplica el gate tal cual.
 * 2. `prisma migrate diff` de la base al schema.prisma del repo: sin diferencias.
 * 3. Un turno: queda la decisión, el estado y la cola al día. Ninguna acción.
 * 4. Evento repetido, turno siguiente con lo guardado, dos a la vez, mensaje que llega mientras
 *    decide, una persona que la toma, reapertura, caída y permiso vencido, fallo técnico,
 *    aislamiento entre conversaciones.
 * 5. La base rechaza una acción en modo sombra.
 * 6. La vuelta atrás del encabezado del gate deja la base como antes.
 * Teardown garantizado (DROP al final).
 *
 *   npx tsx src/lib/agent/runtime/runtime.smoke.ts
 *   (lee DATABASE_URL de .env; con SMOKE_ENV_FILE se le indica otro archivo)
 */
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { DEFAULT_PRESCRIPTION_DOMAINS } from "../core/gate-patterns";
import type { ExtractInput } from "../core/model";
import { readSafeText } from "../core/pii-filter";
import { rulesModel } from "../model/rules";
import { scriptedModel } from "../model/scripted";
import { KNOWLEDGE } from "../sim/cases";
import { DEFAULT_TOPICS } from "../sim/runner";
import { applyDelivery, claim, markDirty, pendingConversations, release, MAX_FAILURES, type RuntimeRoot } from "./store";
import { STORED_STATE_VERSION } from "./turn";
import { runConversation, type TurnContext, type WorkerDeps } from "./worker";

const TEST_DB = `tkl_agente_smoke_${Date.now().toString(36)}_${process.pid}`;
const BASE_COMMIT = "d05140d";   // último commit sin las tablas del agente conectado
const GATE = "prisma/gates/2026-12-19-agente-ia-conexion.sql";

function abort(m: string): never { console.error("ABORT:", m); process.exit(1); }
const envFile = process.env.SMOKE_ENV_FILE ?? ".env";
if (!fs.existsSync(envFile)) abort(`No encontré ${envFile} (se puede indicar con SMOKE_ENV_FILE)`);
const m = fs.readFileSync(envFile, "utf8").match(/^DATABASE_URL\s*=\s*"?([^"\n]+?)"?\s*$/m);
if (!m) abort("No encontré DATABASE_URL en el archivo de entorno");
const baseUrl = m[1].trim();
if (!["localhost", "127.0.0.1"].includes(new URL(baseUrl).hostname)) abort("SAFETY ABORT: la base no es local. NUNCA Neon.");
const adminUrl = new URL(baseUrl); adminUrl.pathname = "/postgres";
const testUrl = new URL(baseUrl); testUrl.pathname = `/${TEST_DB}`;
const ADMIN_URL = adminUrl.toString();
const TEST_URL = testUrl.toString();
const env = { ...process.env, DATABASE_URL: TEST_URL };

let pass = 0;
const fails: string[] = [];
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fails.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message.slice(0, 600) : String(e)}`); }
}
async function adminExec(sql: string) {
  const a = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
  try { await a.$executeRawUnsafe(sql); } finally { await a.$disconnect(); }
}
const run = (cmd: string) => execSync(cmd, { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
function statements(sql: string): string[] {
  return sql.split(/\r?\n/).filter((l) => !l.trim().startsWith("--")).join("\n").split(";").map((s) => s.trim()).filter(Boolean);
}
function rollbackStatements(): string[] {
  const lines = fs.readFileSync(GATE, "utf8").split(/\r?\n/);
  const from = lines.findIndex((l) => l.startsWith("-- Vuelta atrás"));
  const body = lines.slice(from + 1, lines.findIndex((l, i) => i > from && l.trim() === "")).map((l) => l.replace(/^--\s?/, "")).join("\n");
  return body.split("COMMIT;")[0].split(";").map((s) => s.trim()).filter((s) => s && s !== "BEGIN");
}

const T0 = new Date("2026-12-15T15:00:00.000Z");   // martes, 12:00 de Argentina
const at = (minute: number) => new Date(T0.getTime() + minute * 60_000);
const iso = (d: Date) => d.toISOString().replace("T", " ").replace("Z", "");
const SCOPE = { provider: "emozion", accountId: "22", inboxId: "53", channel: "whatsapp" };

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agente-smoke-"));
  await adminExec(`CREATE DATABASE "${TEST_DB}"`);
  const db = new PrismaClient({ datasources: { db: { url: TEST_URL } } });
  const root = db as unknown as RuntimeRoot;
  const q = <T = Record<string, unknown>>(sql: string, ...p: unknown[]) => db.$queryRawUnsafe<T[]>(sql, ...p);
  const n = async (sql: string, ...p: unknown[]) => Number((await q<{ n: bigint }>(sql, ...p))[0].n);
  const x = (sql: string, ...p: unknown[]) => db.$executeRawUnsafe(sql, ...p);
  try {
    const oldSchema = path.join(tmp, "schema.prisma");
    fs.writeFileSync(oldSchema, execSync(`git show ${BASE_COMMIT}:prisma/schema.prisma`, { encoding: "utf8" }));
    run(`npx prisma db push --skip-generate --schema "${oldSchema}"`);
    const tables = async () => (await q<{ t: string }>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema='public' ORDER BY 1`)).map((r) => r.t);
    const tablesBefore = await tables();

    // Los datos, inventados.
    let msg = 0;
    const conversation = async (id: string) => {
      await x(`INSERT INTO "Customer" (id, phone, "displayName", "createdAt", "updatedAt") VALUES ($1, $2, 'Fulano Detal', now(), now())`, `cu-${id}`, `+000000${id}`);
      await x(`INSERT INTO "Conversation" (id, "customerId", status, "externalConversationId", "createdAt", "updatedAt") VALUES ($1, $2, 'SIN_ASIGNAR', $3, $4::timestamp, now())`, id, `cu-${id}`, `ext-${id}`, iso(at(0)));
    };
    const say = async (id: string, author: "CUSTOMER" | "BOT" | "OPERATOR", minute: number, body: string, notify = author === "CUSTOMER") => {
      const mid = `m-${id}-${++msg}`;
      await x(`INSERT INTO "ConversationMessage" (id, "conversationId", author, body, "sentAt", "createdAt") VALUES ($1, $2, $3::"ConversationMessageAuthor", $4, $5::timestamp, $5::timestamp)`, mid, id, author, body, iso(at(minute)));
      if (notify) await markDirty(db, id, "53");
      return mid;
    };
    const HOURS = "Hola, ¿a qué hora cierran hoy?";
    /** Una conversación abierta en la que el cliente ya eligió la sucursal en el menú. */
    const open = async (id: string) => { await conversation(id); await say(id, "CUSTOMER", 0, "Inventada A", false); };
    const state = async (id: string) => (await q<{ dirtySeq: number; doneSeq: number; leaseToken: string | null; failures: number; stored: { v: number } | null; lastTriggerMessageId: string | null; segmentStartAt: Date | null }>(
      `SELECT "dirtySeq", "doneSeq", "leaseToken", "failures", "stored", "lastTriggerMessageId", "segmentStartAt" FROM "AgentConversationState" WHERE "conversationId" = $1`, id))[0];
    const turns = (id: string) => q<{ id: string; status: string; mode: string; action: string | null; reason: string | null; triggerMessageId: string; text: string | null; note: string | null; checkAction: string | null; checkReason: string | null; failure: string | null; agentVersion: string | null; knowledgeVersion: number | null }>(
      `SELECT id, status, mode, action, reason, "triggerMessageId", text, note, "checkAction", "checkReason", failure, "agentVersion", "knowledgeVersion" FROM "AgentTurn" WHERE "conversationId" = $1 ORDER BY "createdAt", id`, id);

    const knowledge = KNOWLEDGE.con_call_center();
    let clock = at(60);
    const context = async (): Promise<TurnContext> => ({
      deps: { model: rulesModel(), knowledge: knowledge.source, branchNames: knowledge.branchNames },
      settings: {
        accountId: "22", channels: { "53": "whatsapp" }, agentSenderId: "133", masterSwitch: true, branchNames: knowledge.branchNames,
        config: { mode: "reply", enabledTopics: [...DEFAULT_TOPICS], scopes: [SCOPE], prescriptionDomains: DEFAULT_PRESCRIPTION_DOMAINS },
      },
      knowledgeVersion: 7,
    });
    const reads = (input: ExtractInput) => ({ items: input.messages.flatMap((msg) => (readSafeText(msg.text).toLowerCase().includes("jarabe inventado")
      ? [{ message: msg.n, span: "jarabe inventado", product: "jarabe inventado", presentation: null, concentration: null, quantity: null, kind: "item" as const }] : [])) });
    const other = { value: { topic: null, intent: "otro", clear: false } };
    /** Con un modelo que lee el producto del pedido. `blind`: uno que no lee nada, para ver que la ficha viene de lo guardado. */
    const ordering = (blind = false) => async (): Promise<TurnContext> => ({ ...(await context()), deps: { ...(await context()).deps, model: scriptedModel({ extract: blind ? () => ({ items: [] }) : reads, classify: other }) } });
    const worker = (over: Partial<WorkerDeps> = {}): WorkerDeps => ({ db: root, mode: "sombra", context, now: () => clock, agentVersion: "prueba", ...over });

    // 1 y 2. El gate
    const stmts = statements(fs.readFileSync(GATE, "utf8"));
    await check(`el gate solo crea (${stmts.length} sentencias)`, async () => {
      assert.equal(stmts[0], "BEGIN"); assert.equal(stmts.at(-1), "COMMIT");
      for (const s of stmts.slice(1, -1)) assert.match(s, /^(CREATE TABLE "Agent|CREATE (UNIQUE )?INDEX "Agent|ALTER TABLE "Agent\w+" ADD CONSTRAINT)/, s.slice(0, 80));
      const scanned = stmts.join("\n").replace(/ON (DELETE|UPDATE) (RESTRICT|CASCADE)/g, "");
      assert.equal(/\b(DROP|DELETE|UPDATE|TRUNCATE|RENAME|INSERT)\b|ALTER TABLE "(?!Agent)/i.test(scanned), false);
    });
    try { await db.$transaction(async (tx) => { for (const s of stmts.slice(1, -1)) await tx.$executeRawUnsafe(s); }, { timeout: 60_000 }); }
    catch (e) { abort(`no se pudo aplicar el gate en la base local: ${e instanceof Error ? e.message.slice(0, 300) : e}`); }
    await check("migrate diff (base con el gate → schema.prisma): sin diferencias", async () => {
      const out = run(`npx prisma migrate diff --from-url "${TEST_URL}" --to-schema-datamodel prisma/schema.prisma --script`);
      assert.deepEqual(statements(out), [], out.slice(0, 500));
    });

    // 3. Un turno
    await open("a");
    const first = await say("a", "CUSTOMER", 1, HOURS);
    await check("un mensaje del cliente: queda la decisión, el estado y la cola al día, sin ninguna acción", async () => {
      assert.deepEqual(await runConversation("a", worker()), { ran: true, turns: 1, skipped: 0, failed: false, lostLease: false });
      const t = await turns("a");
      assert.equal(t.length, 1);
      if (process.env.SMOKE_DEBUG) console.log(JSON.stringify(await q(`SELECT action, reason, "checkAction", "checkReason", redecided, decision->>'branchId' AS b FROM "AgentTurn"`)));
      assert.equal(t[0].status, "DECIDIDO"); assert.equal(t[0].mode, "sombra"); assert.equal(t[0].triggerMessageId, first);
      assert.equal(t[0].action, "reply"); assert.ok((t[0].text ?? "").length > 0);
      assert.equal(t[0].checkAction, "keep"); assert.equal(t[0].agentVersion, "prueba"); assert.equal(t[0].knowledgeVersion, 7);
      const s = await state("a");
      assert.equal(s.doneSeq, s.dirtySeq); assert.equal(s.leaseToken, null); assert.equal(s.stored?.v, STORED_STATE_VERSION); assert.equal(s.lastTriggerMessageId, first);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentAction"`), 0);
    });
    await check("la decisión registrada no guarda el teléfono ni el nombre del cliente", async () => {
      const raw = JSON.stringify(await q(`SELECT * FROM "AgentTurn"`)) + JSON.stringify(await q(`SELECT * FROM "AgentConversationState"`));
      assert.equal(/Fulano Detal|\+000000/.test(raw), false);
    });
    await check("sin trabajo pendiente no hace nada", async () => {
      assert.deepEqual(await runConversation("a", worker()), { ran: false, reason: "idle_or_busy" });
    });
    await check("el mismo evento otra vez no decide de nuevo", async () => {
      await markDirty(db, "a", "53");
      assert.deepEqual(await runConversation("a", worker()), { ran: true, turns: 0, skipped: 1, failed: false, lostLease: false });
      assert.equal((await turns("a")).length, 1);
      const s = await state("a"); assert.equal(s.doneSeq, s.dirtySeq);
    });
    await check("un mensaje del menú o de un operador no deja trabajo", async () => {
      await say("a", "BOT", 2, "Mensaje del menú");
      assert.deepEqual(await pendingConversations(db, 10), []);
    });

    // 4. El turno siguiente usa lo guardado
    await conversation("b");
    await say("b", "CUSTOMER", 1, "Quiero un jarabe inventado");
    await check("el turno siguiente entra con la ficha que quedó guardada", async () => {
      await runConversation("b", worker({ context: ordering() }));
      const form = async () => (await q<{ stored: { form: { items: unknown[]; mode: { value: string | null } } } }>(`SELECT stored FROM "AgentConversationState" WHERE "conversationId" = 'b'`))[0].stored.form;
      assert.equal((await form()).items.length, 1); assert.equal((await form()).mode.value, null);
      await say("b", "CUSTOMER", 3, "lo retiro");
      clock = at(61);
      // Este modelo no lee ningún producto: si el ítem sigue, es porque vino de lo guardado.
      await runConversation("b", worker({ context: ordering(true) }));
      assert.equal((await turns("b")).length, 2);
      assert.equal((await form()).items.length, 1); assert.equal((await form()).mode.value, "pickup");
    });

    // Dos a la vez
    await open("c");
    await say("c", "CUSTOMER", 1, HOURS);
    await check("dos procesos a la vez sobre la misma conversación: decide uno solo", async () => {
      const both = await Promise.all([runConversation("c", worker()), runConversation("c", worker())]);
      assert.equal(both.filter((r) => r.ran).length, 1);
      assert.equal((await turns("c")).length, 1);
    });
    await check("dos mensajes seguidos avisados a la vez: una sola decisión con los dos", async () => {
      const [, last] = [await say("c", "CUSTOMER", 5, "y la Inventada B", false), await say("c", "CUSTOMER", 6, "¿abre los sábados?", false)];
      await Promise.all([markDirty(db, "c", "53"), markDirty(db, "c", "53")]);
      const both = await Promise.all([runConversation("c", worker()), runConversation("c", worker())]);
      assert.equal(both.filter((r) => r.ran).length, 1);
      const t = await turns("c");
      assert.equal(t.length, 2); assert.equal(t[1].triggerMessageId, last);
      const s = await state("c"); assert.equal(s.doneSeq, s.dirtySeq);
    });

    // Llega otro mensaje mientras decide
    await open("d");
    await say("d", "CUSTOMER", 1, HOURS);
    await check("llega otro mensaje mientras decide: se decide de nuevo con todo y no queda nada pendiente", async () => {
      let done = false, newest = "";
      const r = await runConversation("d", worker({ afterDecide: async () => { if (done) return; done = true; newest = await say("d", "CUSTOMER", 2, "¿y la Inventada B?"); } }));
      assert.equal(r.ran, true);
      const t = await turns("d");
      const s = await state("d");
      assert.equal(s.doneSeq, s.dirtySeq); assert.equal(s.lastTriggerMessageId, newest);
      assert.equal(t.at(-1)?.triggerMessageId, newest);
      assert.equal(t.filter((row) => row.status === "DECIDIDO").length, 1);
      assert.deepEqual(await pendingConversations(db, 10), []);
    });

    // Una persona la toma mientras decide
    await open("e");
    await say("e", "CUSTOMER", 1, HOURS);
    await check("una persona toma la conversación mientras decide: la decisión se descarta y no deja nota", async () => {
      await runConversation("e", worker({ afterDecide: async () => { await x(`UPDATE "Conversation" SET status = 'ASIGNADA', "externalAssigneeId" = '165', "externalAssigneeType" = 'USER' WHERE id = 'e'`); } }));
      const t = await turns("e");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkAction, "discard"); assert.equal(t[0].checkReason, "HUMAN_ASSIGNED"); assert.equal(t[0].note, null);
    });
    await check("con una persona asignada, el mensaje siguiente queda registrado como silencio", async () => {
      await say("e", "CUSTOMER", 4, "¿hola?");
      await runConversation("e", worker());
      const t = await turns("e");
      assert.equal(t.length, 2); assert.equal(t[1].action, "silent"); assert.equal(t[1].reason, "HUMAN_ASSIGNED"); assert.equal(t[1].text, null);
    });

    // Reapertura
    await check("después de una reapertura lo guardado no se usa: la conversación empieza de nuevo", async () => {
      const before = await state("b");
      await x(`UPDATE "Conversation" SET status = 'RESUELTA' WHERE id = 'b'`);
      await x(`INSERT INTO "ConversationStateHistory" (id, "conversationId", "fromStatus", "toStatus", "changedAt") VALUES ('h-b-1', 'b', 'SIN_ASIGNAR', 'RESUELTA', $1::timestamp)`, iso(at(30)));
      await x(`INSERT INTO "ConversationStateHistory" (id, "conversationId", "fromStatus", "toStatus", "changedAt") VALUES ('h-b-2', 'b', 'RESUELTA', 'SIN_ASIGNAR', $1::timestamp)`, iso(at(200)));
      await x(`UPDATE "Conversation" SET status = 'SIN_ASIGNAR' WHERE id = 'b'`);
      // El mensaje que reabre llega un instante antes que el cambio de estado.
      await say("b", "CUSTOMER", 198, "Inventada A", false);
      const reopening = await say("b", "CUSTOMER", 199, HOURS);
      clock = at(260);
      await runConversation("b", worker());
      const s = await state("b");
      assert.notEqual(s.segmentStartAt?.getTime(), before.segmentStartAt?.getTime());
      assert.equal(s.segmentStartAt?.getTime(), at(198).getTime());
      const stored = (await q<{ stored: { form: { items: unknown[] } } }>(`SELECT stored FROM "AgentConversationState" WHERE "conversationId" = 'b'`))[0].stored;
      assert.equal(stored.form.items.length, 0);
      const t = await turns("b");
      assert.equal(t.at(-1)?.triggerMessageId, reopening); assert.equal(t.at(-1)?.action, "reply");
    });

    // Caída y permiso vencido
    await open("f");
    await say("f", "CUSTOMER", 1, HOURS);
    clock = at(60);
    await check("un proceso que se cayó con el permiso tomado: nadie más decide hasta que vence, y después se retoma", async () => {
      assert.ok(await claim(db, "f", "proceso-caido", 120_000));
      assert.deepEqual(await runConversation("f", worker()), { ran: false, reason: "idle_or_busy" });
      assert.deepEqual(await pendingConversations(db, 10), []);
      await x(`UPDATE "AgentConversationState" SET "leaseUntil" = timezone('utc', now()) - interval '1 second' WHERE "conversationId" = 'f'`);
      assert.deepEqual(await pendingConversations(db, 10), ["f"]);
      assert.deepEqual(await runConversation("f", worker()), { ran: true, turns: 1, skipped: 0, failed: false, lostLease: false });
      assert.equal((await turns("f")).length, 1);
    });
    await open("g");
    await say("g", "CUSTOMER", 1, HOURS);
    await check("quien perdió el permiso mientras decidía no escribe nada", async () => {
      const slow = await runConversation("g", worker({ afterDecide: async () => {
        // Su permiso vence y otro proceso decide la conversación entera.
        await x(`UPDATE "AgentConversationState" SET "leaseUntil" = timezone('utc', now()) - interval '1 second' WHERE "conversationId" = 'g'`);
        assert.deepEqual(await runConversation("g", worker({ agentVersion: "el-otro" })), { ran: true, turns: 1, skipped: 0, failed: false, lostLease: false });
      } }));
      assert.deepEqual(slow, { ran: true, turns: 0, skipped: 0, failed: false, lostLease: true });
      const t = await turns("g");
      assert.equal(t.length, 1); assert.equal(t[0].agentVersion, "el-otro");
      const s = await state("g"); assert.equal(s.leaseToken, null); assert.equal(s.doneSeq, s.dirtySeq);
    });

    // Fallo técnico
    await open("h");
    await say("h", "CUSTOMER", 1, HOURS);
    await check("un fallo técnico queda registrado con un código, sin el mensaje del error, y la conversación sigue pendiente", async () => {
      class ConocimientoCaido extends Error { constructor() { super("texto con un dato +000000h"); this.name = "ConocimientoCaido"; } }
      let calls = 0;
      const broken = worker({ context: async () => { if (++calls > 1) throw new ConocimientoCaido(); return context(); } });
      assert.deepEqual(await runConversation("h", broken), { ran: true, turns: 0, skipped: 0, failed: true, lostLease: false });
      const t = await turns("h");
      assert.equal(t.length, 1); assert.equal(t[0].status, "FALLO"); assert.equal(t[0].failure, "ConocimientoCaido"); assert.equal(t[0].text, null);
      assert.equal(/\+000000/.test(JSON.stringify(t)), false);
      const s = await state("h"); assert.equal(s.failures, 1); assert.ok(s.dirtySeq > s.doneSeq); assert.equal(s.leaseToken, null);
      assert.deepEqual(await pendingConversations(db, 10), ["h"]);
    });
    await check(`a las ${MAX_FAILURES} fallas seguidas deja de reintentarse, y un mensaje nuevo la vuelve a poner en la cola`, async () => {
      const broken = worker({ context: async () => { throw new Error("x"); } });
      for (let i = 1; i < MAX_FAILURES; i++) await runConversation("h", broken);
      assert.equal((await state("h")).failures, MAX_FAILURES);
      assert.deepEqual(await runConversation("h", worker()), { ran: false, reason: "idle_or_busy" });
      assert.deepEqual(await pendingConversations(db, 10), []);
      await say("h", "CUSTOMER", 5, "¿y los sábados?");
      assert.deepEqual(await runConversation("h", worker()), { ran: true, turns: 1, skipped: 0, failed: false, lostLease: false });
      const t = await turns("h");
      assert.equal(t.at(-1)?.status, "DECIDIDO"); assert.equal((await state("h")).failures, 0);
    });
    await check("el intento siguiente a un fallo reemplaza su fila: un mensaje, una decisión", async () => {
      await open("i");
      const only = await say("i", "CUSTOMER", 1, HOURS);
      let calls = 0;
      await runConversation("i", worker({ context: async () => { if (++calls > 1) throw new Error("x"); return context(); } }));
      await runConversation("i", worker());
      const t = await turns("i");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DECIDIDO"); assert.equal(t[0].triggerMessageId, only); assert.equal(t[0].failure, null);
    });

    // Aislamiento
    await check("dos conversaciones a la vez: cada una con su estado y sus decisiones", async () => {
      await conversation("j"); await open("k");
      await say("j", "CUSTOMER", 1, "Quiero un jarabe inventado");
      await say("k", "CUSTOMER", 1, HOURS);
      const [j, k] = await Promise.all([runConversation("j", worker({ context: ordering() })), runConversation("k", worker())]);
      assert.equal(j.ran && k.ran, true);
      const stored = async (id: string) => (await q<{ stored: { form: { items: unknown[] } } }>(`SELECT stored FROM "AgentConversationState" WHERE "conversationId" = $1`, id))[0].stored.form.items.length;
      assert.equal(await stored("j"), 1); assert.equal(await stored("k"), 0);
      assert.equal((await turns("j")).length, 1); assert.equal((await turns("k")).length, 1);
      assert.notEqual((await turns("j"))[0].reason, (await turns("k"))[0].reason);
    });
    await check("una conversación de un inbox sin autorizar queda registrada como silencio, sin llamar al modelo", async () => {
      await open("l");
      await x(`INSERT INTO "ConversationMessage" (id, "conversationId", author, body, "sentAt", "createdAt") VALUES ('m-l-1', 'l', 'CUSTOMER', $2, $1::timestamp, $1::timestamp)`, iso(at(1)), HOURS);
      await markDirty(db, "l", "139");
      await runConversation("l", worker());
      const t = await turns("l");
      assert.equal(t[0].action, "silent"); assert.equal(t[0].reason, "OUT_OF_SCOPE"); assert.equal(t[0].text, null);
    });

    // 5. La separación de la sombra
    await check("ninguna de las corridas dejó una acción para publicar", async () => {
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentAction"`), 0);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentTurn" WHERE mode <> 'sombra'`), 0);
    });
    const turnId = (await turns("a"))[0].id;
    const action = (id: string, kind: string, mode: string, status = "prepared") =>
      x(`INSERT INTO "AgentAction" (id, "turnId", "conversationId", kind, mode, "dedupeKey", status) VALUES ($1, $2, 'a', $3, $4, $1, $5)`, id, turnId, kind, mode, status);
    await check("la base rechaza una acción en modo sombra, y una respuesta al cliente fuera del modo de respuestas", async () => {
      await assert.rejects(action("x1", "nota", "sombra"), /AgentAction_mode_check/);
      await assert.rejects(action("x2", "respuesta", "sombra"), /AgentAction_(mode|kind)_check/);
      await assert.rejects(action("x3", "respuesta", "sugerencias"), /AgentAction_kind_check/);
      await assert.rejects(action("x4", "nota", "sugerencias", "inventado"), /AgentAction_status_check/);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentAction"`), 0);
    });
    await check("la misma acción no se registra dos veces", async () => {
      await action("ok1", "nota", "sugerencias");
      await assert.rejects(x(`INSERT INTO "AgentAction" (id, "turnId", "conversationId", kind, mode, "dedupeKey", status) VALUES ('ok1-bis', $1, 'a', 'nota', 'sugerencias', 'ok1', 'prepared')`, turnId), /dedupeKey|Unique|23505/i);
    });
    await check("un envío del agente sin confirmar frena el turno siguiente", async () => {
      await action("ok2", "respuesta", "respuestas", "uncertain");
      await say("a", "CUSTOMER", 9, "¿y los domingos?");
      await runConversation("a", worker());
      const t = await turns("a");
      assert.equal(t.at(-1)?.action, "silent"); assert.equal(t.at(-1)?.reason, "UNCONFIRMED_SEND");
    });
    await check("el estado de entrega de un mensaje del agente avanza y no vuelve atrás", async () => {
      await x(`UPDATE "AgentAction" SET "providerMessageId" = '9001', status = 'sent' WHERE id = 'ok2'`);
      const status = async () => (await q<{ status: string }>(`SELECT status FROM "AgentAction" WHERE id = 'ok2'`))[0].status;
      assert.equal(await applyDelivery(db, "9001", "delivered"), 1); assert.equal(await status(), "delivered");
      assert.equal(await applyDelivery(db, "9001", "read"), 1); assert.equal(await status(), "read");
      assert.equal(await applyDelivery(db, "9001", "delivered"), 0); assert.equal(await status(), "read");
      // De un mensaje que no publicó el agente no hay nada que actualizar.
      assert.equal(await applyDelivery(db, "no-es-del-agente", "delivered"), 0);
    });
    await check("soltar un permiso ajeno no hace nada", async () => {
      await say("k", "CUSTOMER", 3, "¿y mañana?");
      assert.ok(await claim(db, "k", "dueño", 120_000));
      await release(db, "k", "otro");
      assert.equal((await state("k")).leaseToken, "dueño");
      await release(db, "k", "dueño");
    });
    await check("al borrar una conversación se va su estado y sus decisiones", async () => {
      await x(`DELETE FROM "Conversation" WHERE id = 'k'`);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentConversationState" WHERE "conversationId" = 'k'`), 0);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentTurn" WHERE "conversationId" = 'k'`), 0);
    });

    // 6. Vuelta atrás
    await check("la vuelta atrás del gate deja la base como antes", async () => {
      const conversations = await n(`SELECT count(*) AS n FROM "Conversation"`), messages = await n(`SELECT count(*) AS n FROM "ConversationMessage"`);
      const back = rollbackStatements();
      assert.equal(back.length, 1, back.join(" | "));
      await db.$transaction(async (tx) => { for (const s of back) await tx.$executeRawUnsafe(s); });
      assert.deepEqual(await tables(), tablesBefore);
      assert.equal(await n(`SELECT count(*) AS n FROM "Conversation"`), conversations);
      assert.equal(await n(`SELECT count(*) AS n FROM "ConversationMessage"`), messages);
    });
  } finally {
    await db.$disconnect();
    try { await adminExec(`DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE)`); console.log("teardown OK — base efímera eliminada."); }
    catch { console.error("ATENCIÓN: no se pudo eliminar la base efímera", TEST_DB); }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\nruntime smoke: ${pass} ok, ${fails.length} fail`);
  if (fails.length > 0) process.exit(1);
}

main().catch(async (e) => {
  console.error(e instanceof Error ? e.message.slice(0, 600) : e);
  try { await adminExec(`DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE)`); } catch { /* best effort */ }
  process.exit(1);
});
