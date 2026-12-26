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
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { DEFAULT_PRESCRIPTION_DOMAINS } from "../core/gate-patterns";
import type { ExtractInput } from "../core/model";
import { readSafeText } from "../core/pii-filter";
import type { AgentModel } from "../core/model";
import { rulesModel } from "../model/rules";
import { scriptedModel } from "../model/scripted";
import { KNOWLEDGE } from "../sim/cases";
import { DEFAULT_TOPICS } from "../sim/runner";
import { applyDelivery, claim, enteredAt, finishTurn, markDirty, pendingConversations, release, MAX_FAILURES, type RuntimeDb, type RuntimeRoot } from "./store";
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
/** Las comprobaciones de solo lectura que el encabezado del gate manda correr, con el resultado que tienen que dar. */
function headerChecks(title: string): Array<{ sql: string; expected: number }> {
  const lines = fs.readFileSync(GATE, "utf8").split(/\r?\n/);
  const from = lines.findIndex((l) => l.startsWith(`-- ${title}`));
  if (from < 0) return [];
  const body = lines.slice(from + 1, lines.findIndex((l, i) => i > from && l.trim() === "--")).map((l) => l.replace(/^--\s?/, "")).join("\n");
  return [...body.matchAll(/(SELECT[\s\S]*?);\s*-- (\d+)/g)].map((m) => ({ sql: m[1].replace(/\s+/g, " "), expected: Number(m[2]) }));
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
    let modelCalls = 0;
    const counted = (model: AgentModel): AgentModel => ({
      classify: (i) => { modelCalls++; return model.classify(i); }, draft: (i) => { modelCalls++; return model.draft(i); },
      verify: (i) => { modelCalls++; return model.verify(i); }, extract: (i) => { modelCalls++; return model.extract(i); },
    });
    const context = async (): Promise<TurnContext> => ({
      mode: "sombra", configVersion: 3, maxAgeMs: 24 * 60 * 60_000, carryState: true, canSpend: async () => true, leakGate: async () => "ok", stopped: () => null,
      deps: { model: counted(rulesModel()), knowledge: knowledge.source, branchNames: knowledge.branchNames },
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
    const worker = (over: Partial<WorkerDeps> = {}): WorkerDeps => ({ db: root, context, now: () => clock, agentVersion: "prueba", ...over });
    /**
     * Guarda una versión de la configuración como si se hubiera guardado antes de los mensajes de
     * la prueba, que llevan un reloj fijo: una versión vale para los mensajes que entran después.
     */
    const saveCfg = async (target: typeof db, document: unknown, userId: string) => {
      const number = await saveConfig(target, document, userId);
      if (number !== null) await x(`UPDATE "AgentRuntimeConfig" SET "createdAt" = $1::timestamp WHERE number = $2`, iso(at(-1440)), number);
      return number;
    };
    /** Una base que deja de responder cuando se le dice: un proceso que muere sin llegar a registrar nada ni a soltar el permiso. */
    const dying = () => {
      let dead = false;
      const alive = <T>(run: () => T): T => { if (dead) throw new Error("proceso caído"); return run(); };
      const wrapped = {
        $queryRawUnsafe: (sql: string, ...p: unknown[]) => alive(() => db.$queryRawUnsafe(sql, ...p)),
        $executeRawUnsafe: (sql: string, ...p: unknown[]) => alive(() => db.$executeRawUnsafe(sql, ...p)),
        $transaction: (fn: Parameters<RuntimeRoot["$transaction"]>[0]) => alive(() => root.$transaction(fn)),
      } as unknown as RuntimeRoot;
      return { db: wrapped, die: () => { dead = true; } };
    };
    /** Una base en la que la lectura número `nth` de la conversación viene vacía (la conversación dejó de poder leerse). */
    const vanishing = (nth: number): RuntimeRoot => {
      let reads = 0;
      return viaTx((base) => ({
        $queryRawUnsafe: (sql: string, ...p: unknown[]) => (/FROM "Conversation" c\s+JOIN "Customer" cu/.test(sql) && ++reads === nth ? Promise.resolve([]) : base.$queryRawUnsafe(sql, ...p)),
        $executeRawUnsafe: (sql: string, ...p: unknown[]) => base.$executeRawUnsafe(sql, ...p)
      })) as unknown as RuntimeRoot;
    };

    /** Una base doble con sus ganchos también dentro de las transacciones: la base con plazo (bounded-db.ts) corre cada sentencia en una. */
    const viaTx = (make: (base: RuntimeDb) => object): RuntimeRoot => ({ ...(make(root) as RuntimeDb), $transaction: (fn, o) => root.$transaction((tx) => fn(make(tx) as RuntimeDb), o) });

    // 1 y 2. El gate
    const stmts = statements(fs.readFileSync(GATE, "utf8"));
    await check(`el gate solo crea (${stmts.length} sentencias)`, async () => {
      assert.equal(stmts[0], "BEGIN"); assert.equal(stmts.at(-1), "COMMIT");
      // Lo primero: si otra operación tiene tomada una tabla, el gate se corta enseguida en vez de dejar esperando a la ingesta.
      assert.match(stmts[1], /^SET LOCAL lock_timeout = '\d+s'$/);
      for (const s of stmts.slice(2, -1)) assert.match(s, /^(CREATE TABLE "Agent|CREATE (UNIQUE )?INDEX "Agent|ALTER TABLE "Agent\w+" ADD CONSTRAINT)/, s.slice(0, 80));
      const scanned = stmts.join("\n").replace(/ON (DELETE|UPDATE) (RESTRICT|CASCADE|NO ACTION)/g, "");
      assert.equal(/\b(DROP|DELETE|UPDATE|TRUNCATE|RENAME|INSERT)\b|ALTER TABLE "(?!Agent)/i.test(scanned), false);
      // La única sentencia que toca una tabla existente es la referencia a "Conversation", y va última: el bloqueo dura lo mínimo.
      const touching = stmts.filter((s) => /"Conversation"/.test(s));
      assert.equal(touching.length, 1); assert.equal(stmts.at(-2), touching[0]);
    });
    const beforeChecks = headerChecks("Comprobación antes de aplicar");
    const afterChecks = headerChecks("Comprobación después de aplicar");
    await check(`las comprobaciones del encabezado, antes de aplicar (${beforeChecks.length}), dan lo que dicen`, async () => {
      assert.ok(beforeChecks.length >= 1);
      for (const c of beforeChecks) assert.equal(await n(`SELECT (${c.sql})::bigint AS n`), c.expected, c.sql);
    });
    try { await db.$transaction(async (tx) => { for (const s of stmts.slice(1, -1)) await tx.$executeRawUnsafe(s); }, { timeout: 60_000 }); }
    catch (e) { abort(`no se pudo aplicar el gate en la base local: ${e instanceof Error ? e.message.slice(0, 300) : e}`); }
    await check(`las comprobaciones del encabezado, después de aplicar (${afterChecks.length}), dan lo que dicen`, async () => {
      assert.ok(afterChecks.length >= 6);
      for (const c of afterChecks) assert.equal(await n(`SELECT (${c.sql})::bigint AS n`), c.expected, c.sql);
      // Y antes de aplicar esas mismas no daban eso: sirven para saber si el gate quedó.
      assert.ok(afterChecks.some((c) => /pg_constraint/.test(c.sql) && c.expected > 0));
    });
    await check("la comprobación exacta del documento (claves, referencias, restricciones e índices con su definición) da las líneas que el documento dice", async () => {
      const doc = fs.readFileSync("docs/integrations/agente-ia-conexion.md", "utf8").replace(/\r\n/g, "\n");
      const section = doc.slice(doc.indexOf("### Comprobación exacta después de aplicar"));
      const sql = /```sql\n([\s\S]*?)```/.exec(section)?.[1].trim().replace(/;$/, "");
      const expected = /```text\n([\s\S]*?)```/.exec(section)?.[1].trim().split("\n");
      assert.ok(sql && expected);
      assert.equal(expected.length, 25);
      const got = (await q<{ linea: string }>(sql)).map((r) => r.linea);
      assert.deepEqual([...got].sort(), [...expected].sort());
      // Y distingue lo que los conteos del encabezado no: una restricción cambiada por otra que no frena nada.
      assert.ok(expected.some((l) => l.includes(`AgentAction_kind_check true CHECK`) && l.includes(`'respuesta'`)));
      assert.ok(expected.some((l) => l.includes(`FOREIGN KEY ("turnId", "conversationId", mode) REFERENCES "AgentTurn"(id, "conversationId", mode)`)));
      // El documento nombra la huella del archivo que se revisó: es la de este archivo.
      const sha = createHash("sha256").update(execSync(`git show HEAD:${GATE}`)).digest("hex");
      assert.ok(doc.includes(sha), `el documento no nombra la huella del gate (${sha})`);
    });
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
    await check("una persona la toma desde la bandeja de la plataforma, sin que Emozion lo sepa: el mensaje siguiente queda como silencio, sin llamar al modelo", async () => {
      await x(`INSERT INTO "User" (id, name, email, "passwordHash", role, "updatedAt") VALUES ('u-op', 'Operador Inventado', 'operador@inventado.test', 'x', 'OWNER', now())`);
      await open("wf");
      await x(`UPDATE "Conversation" SET status = 'ASIGNADA', "assignedToUserId" = 'u-op' WHERE id = 'wf'`);
      await say("wf", "CUSTOMER", 1, HOURS);
      const before = modelCalls;
      await runConversation("wf", worker());
      const t = await turns("wf");
      assert.equal(t.length, 1); assert.equal(t[0].action, "silent"); assert.equal(t[0].reason, "HUMAN_ASSIGNED"); assert.equal(modelCalls, before);
    });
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

    await check("el mensaje que reabre se decide cuando la conversación todavía figura resuelta: al abrirse se decide de nuevo, y queda una sola fila", async () => {
      const { markDirtyKnownByExternalId } = await import("./store");
      await open("wg");
      await x(`UPDATE "Conversation" SET status = 'RESUELTA' WHERE id = 'wg'`);
      await x(`INSERT INTO "ConversationStateHistory" (id, "conversationId", "fromStatus", "toStatus", "changedAt") VALUES ('h-wg-1', 'wg', 'SIN_ASIGNAR', 'RESUELTA', $1::timestamp)`, iso(at(30)));
      // Llega el mensaje del cliente, y el agente lo decide antes de que llegue el cambio de estado.
      const reopening = await say("wg", "CUSTOMER", 255, HOURS);
      clock = at(260);
      await runConversation("wg", worker());
      let t = await turns("wg");
      assert.equal(t.length, 1); assert.equal(t[0].action, "silent"); assert.equal(t[0].reason, "RESOLVED");
      // Llega el cambio de estado: la conversación se abre. Vuelve a la cola sin que haya un mensaje nuevo.
      await x(`INSERT INTO "ConversationStateHistory" (id, "conversationId", "fromStatus", "toStatus", "changedAt") VALUES ('h-wg-2', 'wg', 'RESUELTA', 'SIN_ASIGNAR', $1::timestamp)`, iso(at(256)));
      await x(`UPDATE "Conversation" SET status = 'SIN_ASIGNAR' WHERE id = 'wg'`);
      assert.equal(await markDirtyKnownByExternalId(db, "ext-wg"), true);
      const before = modelCalls;
      assert.deepEqual(await runConversation("wg", worker()), { ran: true, turns: 1, skipped: 0, failed: false, lostLease: false });
      assert.ok(modelCalls > before);
      t = await turns("wg");
      assert.equal(t.length, 1); assert.equal(t[0].triggerMessageId, reopening); assert.equal(t[0].action, "reply"); assert.notEqual(t[0].reason, "RESOLVED");
      // Otro aviso igual, ya decidida abierta: no se decide de nuevo.
      const after = modelCalls;
      assert.equal(await markDirtyKnownByExternalId(db, "ext-wg"), true);
      assert.deepEqual(await runConversation("wg", worker()), { ran: true, turns: 0, skipped: 1, failed: false, lostLease: false });
      assert.equal(modelCalls, after); assert.equal((await turns("wg")).length, 1);
      // Una conversación que el agente no conoce no entra a la cola por abrirse.
      await conversation("wh");
      assert.equal(await markDirtyKnownByExternalId(db, "ext-wh"), false);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentConversationState" WHERE "conversationId" = 'wh'`), 0);
      clock = at(60);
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
      const broken = worker({ context: async () => { if (++calls > 2) throw new ConocimientoCaido(); return context(); } });
      assert.deepEqual(await runConversation("h", broken), { ran: true, turns: 0, skipped: 0, failed: true, lostLease: false });
      const t = await turns("h");
      // El nombre de un error lo arma quien lo tira: no se guarda. Queda un código de la lista, o "desconocido".
      assert.equal(t.length, 1); assert.equal(t[0].status, "FALLO"); assert.equal(t[0].failure, "desconocido"); assert.equal(t[0].text, null);
      assert.equal(/\+000000|ConocimientoCaido/.test(JSON.stringify(t)), false);
      const s = await state("h"); assert.equal(s.failures, 1); assert.ok(s.dirtySeq > s.doneSeq); assert.equal(s.leaseToken, null);
      assert.deepEqual(await pendingConversations(db, 10), ["h"]);
    });
    await check(`a las ${MAX_FAILURES} fallas seguidas con el mismo mensaje el trabajo se cierra, y un mensaje nuevo la vuelve a poner en la cola`, async () => {
      let calls = 0;
      const broken = () => { calls = 0; return worker({ context: async () => { if (++calls > 2) throw new Error("x"); return context(); } }); };
      for (let i = 1; i < MAX_FAILURES; i++) await runConversation("h", broken());
      const closed = await state("h");
      assert.equal(closed.failures, MAX_FAILURES); assert.equal(closed.doneSeq, closed.dirtySeq);
      assert.deepEqual(await runConversation("h", worker()), { ran: false, reason: "idle_or_busy" });
      assert.deepEqual(await pendingConversations(db, 10), []);
      // El mismo evento reenviado no habilita otra tanda de intentos: no se llama al modelo y queda registrado por qué.
      const before = modelCalls;
      await markDirty(db, "h", "53");
      assert.deepEqual(await runConversation("h", worker()), { ran: true, turns: 0, skipped: 1, failed: false, lostLease: false });
      assert.equal(modelCalls, before);
      const again = await turns("h");
      assert.equal(again.length, 1); assert.equal(again[0].status, "DESCARTADO"); assert.equal(again[0].checkReason, "ATTEMPTS");
      assert.deepEqual(await pendingConversations(db, 10), []);
      await say("h", "CUSTOMER", 5, "¿y los sábados?");
      assert.deepEqual(await runConversation("h", worker()), { ran: true, turns: 1, skipped: 0, failed: false, lostLease: false });
      const t = await turns("h");
      assert.equal(t.at(-1)?.status, "DECIDIDO"); assert.equal((await state("h")).failures, 0);
    });
    await check("un mensaje nuevo que llega mientras falla el anterior tiene sus propios intentos", async () => {
      await open("wa");
      await say("wa", "CUSTOMER", 1, HOURS);
      let calls = 0;
      const broken = () => { calls = 0; return worker({ context: async () => { if (++calls > 2) throw new Error("x"); return context(); } }); };
      await runConversation("wa", broken()); await runConversation("wa", broken());
      assert.equal((await state("wa")).failures, 2);
      await say("wa", "CUSTOMER", 2, "¿y los sábados?");
      await runConversation("wa", broken());
      assert.equal((await state("wa")).failures, 1);
      await runConversation("wa", worker());
      assert.equal((await state("wa")).failures, 0);
    });
    await check(`un proceso que muere después de llamar al modelo, ${MAX_FAILURES} veces seguidas: no hay una llamada más por ese mensaje, y queda registrado`, async () => {
      await open("wb");
      const only = await say("wb", "CUSTOMER", 1, HOURS);
      for (let i = 1; i <= MAX_FAILURES; i++) {
        const d = dying();
        const before = modelCalls;
        await runConversation("wb", worker({ db: d.db, afterDecide: async () => d.die() }));
        assert.ok(modelCalls > before, `la corrida ${i} llamó al modelo`);
        assert.equal((await turns("wb")).length, 0);
        await x(`UPDATE "AgentConversationState" SET "leaseUntil" = timezone('utc', now()) - interval '1 second' WHERE "conversationId" = 'wb'`);
      }
      const before = modelCalls;
      assert.deepEqual(await runConversation("wb", worker()), { ran: true, turns: 0, skipped: 1, failed: false, lostLease: false });
      assert.equal(modelCalls, before);
      const t = await turns("wb");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "ATTEMPTS"); assert.equal(t[0].triggerMessageId, only);
      assert.deepEqual(await pendingConversations(db, 10), []);
    });
    await check("después de un fallo, la decisión que lo reemplaza queda reemplazada a su vez si llega otro mensaje en la misma corrida", async () => {
      await open("wc");
      const first = await say("wc", "CUSTOMER", 1, HOURS);
      let calls = 0;
      await runConversation("wc", worker({ context: async () => { if (++calls > 2) throw new Error("x"); return context(); } }));
      assert.equal((await turns("wc"))[0].status, "FALLO");
      // El mensaje nuevo llega cuando la decisión ya pasó su revisión, justo antes de guardarla: se guarda, y la corrida sigue con el otro.
      let second = "";
      const late = {
        $queryRawUnsafe: (sql: string, ...p: unknown[]) => db.$queryRawUnsafe(sql, ...p),
        $executeRawUnsafe: (sql: string, ...p: unknown[]) => db.$executeRawUnsafe(sql, ...p),
        $transaction: async (fn: Parameters<RuntimeRoot["$transaction"]>[0]) => { if (second === "") second = await say("wc", "CUSTOMER", 2, "¿y los sábados?"); return root.$transaction(fn); },
      } as unknown as RuntimeRoot;
      assert.deepEqual(await runConversation("wc", worker({ db: late })), { ran: true, turns: 2, skipped: 0, failed: false, lostLease: false });
      const t = await turns("wc");
      assert.deepEqual(t.map((r) => [r.triggerMessageId, r.status]), [[first, "REEMPLAZADO"], [second, "DECIDIDO"]]);
    });
    await check("el intento se cuenta contra el mensaje que la foto toma como disparador, no contra otro del cliente", async () => {
      await open("wi");
      const real = await say("wi", "CUSTOMER", 1, HOURS);
      // Un mensaje del cliente vacío y sin adjunto, posterior: la foto no lo toma como disparador.
      await say("wi", "CUSTOMER", 2, "", false);
      let calls = 0;
      await runConversation("wi", worker({ context: async () => { if (++calls > 2) throw new Error("x"); return context(); } }));
      const s = (await q<{ a: string | null; f: number }>(`SELECT "attemptMessageId" AS a, failures AS f FROM "AgentConversationState" WHERE "conversationId" = 'wi'`))[0];
      assert.equal(s.a, real); assert.equal(s.f, 1);
      const t = await turns("wi");
      assert.equal(t.length, 1); assert.equal(t[0].status, "FALLO"); assert.equal(t[0].triggerMessageId, real);
      await x(`UPDATE "AgentConversationState" SET "doneSeq" = "dirtySeq" WHERE "conversationId" = 'wi'`);
    });
    await check("llega otro mensaje mientras decide y el proceso muere después de decidir de nuevo: el intento ya quedó contado contra el mensaje nuevo", async () => {
      await open("wj");
      await say("wj", "CUSTOMER", 1, HOURS);
      const d = dying();
      let b = "", checks = 0;
      await runConversation("wj", worker({ db: d.db, afterDecide: async () => { if (++checks === 1) b = await say("wj", "CUSTOMER", 2, "¿y los sábados?"); else d.die(); } }));
      assert.equal(checks, 2);
      const s = (await q<{ a: string | null; f: number }>(`SELECT "attemptMessageId" AS a, failures AS f FROM "AgentConversationState" WHERE "conversationId" = 'wj'`))[0];
      assert.equal(s.a, b); assert.equal(s.f, 1);
      await x(`UPDATE "AgentConversationState" SET "doneSeq" = "dirtySeq", "leaseToken" = NULL, "leaseUntil" = NULL WHERE "conversationId" = 'wj'`);
    });
    await check("si al decidir de nuevo la conversación ya no se puede leer, no sale otra llamada con la foto vieja", async () => {
      await open("wd");
      await say("wd", "CUSTOMER", 1, HOURS);
      // La tercera lectura de la conversación (la de decidir de nuevo) viene vacía.
      const gone = vanishing(3);
      let first = -1;
      const outcome = await runConversation("wd", worker({ db: gone, afterDecide: async () => { if (first < 0) { first = modelCalls; await say("wd", "CUSTOMER", 2, "¿y los sábados?", false); } } }));
      assert.deepEqual(outcome, { ran: true, turns: 0, skipped: 1, failed: false, lostLease: false });
      assert.equal(modelCalls, first);
      const t = await turns("wd");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "GONE");
    });
    await check("un permiso vencido que nadie más tomó sigue siendo de quien decidía: su decisión se guarda y el mensaje no se decide ni se paga de nuevo", async () => {
      await open("we");
      await say("we", "CUSTOMER", 1, HOURS);
      const outcome = await runConversation("we", worker({ afterDecide: async () => { await x(`UPDATE "AgentConversationState" SET "leaseUntil" = timezone('utc', now()) - interval '1 second' WHERE "conversationId" = 'we'`); } }));
      assert.deepEqual(outcome, { ran: true, turns: 1, skipped: 0, failed: false, lostLease: false });
      const before = modelCalls;
      assert.deepEqual(await runConversation("we", worker()), { ran: false, reason: "idle_or_busy" });
      assert.equal(modelCalls, before); assert.equal((await turns("we")).length, 1);
    });
    await check("el intento siguiente a un fallo reemplaza su fila: un mensaje, una decisión", async () => {
      await open("i");
      const only = await say("i", "CUSTOMER", 1, HOURS);
      let calls = 0;
      await runConversation("i", worker({ context: async () => { if (++calls > 2) throw new Error("x"); return context(); } }));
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

    // ── Los frenos (20/12) ───────────────────────────────────────────────────────────
    const fresh = async (id: string, minute = 1) => { await open(id); return say(id, "CUSTOMER", minute, HOURS); };
    clock = at(60);
    await check("apagado: no se toma nada, no se llama al modelo y el trabajo sigue anotado", async () => {
      await fresh("n1");
      const before = modelCalls;
      assert.deepEqual(await runConversation("n1", worker({ context: async () => ({ off: true }) })), { ran: false, reason: "off" });
      assert.equal(modelCalls, before); assert.equal((await turns("n1")).length, 0);
      const s = await state("n1"); assert.ok(s.dirtySeq > s.doneSeq); assert.equal(s.leaseToken, null);
    });
    await check("se apaga mientras decide: lo decidido se descarta y no se decide nada más", async () => {
      await fresh("n2");
      let calls = 0;
      const r = await runConversation("n2", worker({ context: async () => (++calls > 2 ? { off: true } : context()) }));
      assert.equal(r.ran, true);
      const t = await turns("n2");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "SWITCHED_OFF"); assert.equal(t[0].note, null);
    });
    await check("un mensaje más viejo que el plazo no se decide: queda como vencido, sin llamar al modelo, y no vuelve a la cola", async () => {
      await fresh("n3");
      const before = modelCalls;
      await runConversation("n3", worker({ context: async () => ({ ...(await context()), maxAgeMs: 30 * 60_000 }) }));
      const t = await turns("n3");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "STALE"); assert.equal(t[0].action, null); assert.equal(t[0].text, null);
      assert.equal(modelCalls, before);
      const s = await state("n3"); assert.equal(s.doneSeq, s.dirtySeq);
      assert.equal((await pendingConversations(db, 50)).includes("n3"), false);
    });
    await check("sin margen en el tope de gasto no se llama al modelo, y el mensaje queda registrado", async () => {
      await fresh("n4");
      const before = modelCalls;
      await runConversation("n4", worker({ context: async () => ({ ...(await context()), canSpend: async () => false }) }));
      const t = await turns("n4");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "BUDGET");
      assert.equal(modelCalls, before);
    });
    await check("en sombra lo que quedó de un turno no entra al siguiente: el cliente nunca recibió lo que el agente decidió", async () => {
      await conversation("n5");
      await say("n5", "CUSTOMER", 1, "Quiero un jarabe inventado");
      const shadow = (blind: boolean) => async () => ({ ...(await ordering(blind)()), carryState: false });
      await runConversation("n5", worker({ context: shadow(false) }));
      assert.equal((await state("n5")).stored, null);
      await say("n5", "CUSTOMER", 3, "lo retiro");
      // Este modelo no lee ningún producto. Si el ítem apareciera, habría venido de lo guardado.
      await runConversation("n5", worker({ context: shadow(true) }));
      assert.equal((await turns("n5")).length, 2);
      assert.equal((await state("n5")).stored, null);
      const last = (await q<{ decision: { text?: string | null } | null; note: string | null }>(`SELECT decision, note FROM "AgentTurn" WHERE "conversationId" = 'n5' ORDER BY "createdAt" DESC, id LIMIT 1`))[0];
      assert.equal(/jarabe/i.test(JSON.stringify(last)), false);
    });
    await check("sin tiempo para una decisión más, el trabajo queda pendiente y no se decide a medias", async () => {
      await fresh("n6");
      const r = await runConversation("n6", worker({ deadline: at(59) }));
      assert.deepEqual(r, { ran: true, turns: 0, skipped: 0, failed: false, lostLease: false });
      assert.equal((await turns("n6")).length, 0);
      const s = await state("n6"); assert.ok(s.dirtySeq > s.doneSeq); assert.equal(s.leaseToken, null); assert.equal(s.failures, 0);
    });
    await check("cada decisión deja la versión de la configuración y los interruptores con que se tomó", async () => {
      const row = (await q<{ config: { version: number; mode: string; enabledTopics: string[]; geolocation: string | null } }>(`SELECT config FROM "AgentTurn" WHERE "conversationId" = 'a' AND status = 'DECIDIDO' ORDER BY "createdAt" LIMIT 1`))[0];
      assert.equal(row.config.version, 3); assert.equal(row.config.mode, "reply"); assert.equal(row.config.geolocation, null); assert.ok(row.config.enabledTopics.length > 0);
    });

    // ── La configuración, el tope y el texto, con todo armado como en producción ──────────
    const { DEFAULT_RUNTIME_CONFIG } = await import("./config");
    const { loadCurrentConfig, saveConfig, purgeTurnText, expiredTurnsWithText, recentTurns } = await import("./config-store");
    const { workerFor, sweep, runAfterMessage, currentMode } = await import("./production");
    const { loadRuntimeSpend, runtimeBudget } = await import("./budget");
    const { worstTurnMicroUsd } = await import("../try/budget");
    const { modelCallRecorder } = await import("../usage/record");
    const ON = { AGENT_RUNTIME_MODE: "sombra", VERCEL_ENV: "production", VERCEL_GIT_COMMIT_SHA: "abcdef1234567890" };
    const shadowConfig = (over: Record<string, unknown> = {}) => ({ ...DEFAULT_RUNTIME_CONFIG, mode: "sombra", topics: [...DEFAULT_TOPICS], scopes: [{ accountId: "22", inboxId: "53", channel: "whatsapp" }], maxAgeMinutes: 120, ...over });
    let geoBuilt = 0;
    const production = (over: Record<string, unknown> = {}) => ({
      db: root, env: ON, now: () => clock, enteredAt: clock,
      // El modelo de reglas, que registra cada llamada como lo hace el real.
      model: (conversationId: string, record: (call: never) => Promise<void>) => {
        const inner = rulesModel();
        const logged = <I, O>(task: string, call: (i: I) => Promise<O>) => async (i: I) => {
          const out = await call(i);
          await record({ conversationId, task, model: "claude-prueba", result: "ok", failure: null, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, ms: 1 } as never);
          return out;
        };
        return { classify: logged("classify", inner.classify.bind(inner)), draft: logged("draft", inner.draft.bind(inner)), verify: logged("verify", inner.verify.bind(inner)), extract: logged("extract", inner.extract.bind(inner)) } as AgentModel;
      },
      recorder: (source: "sombra" | null) => modelCallRecorder(db as never, source as never),
      knowledge: async () => knowledge,
      leakGate: async () => ({ ok: true }),
      geo: () => { geoBuilt++; return null; },
      ...over,
    }) as never;

    await check("sin ninguna configuración guardada el agente está apagado, aunque la variable diga sombra", async () => {
      assert.equal(await loadCurrentConfig(db), null);
      assert.equal((await currentMode(production())).mode, "apagado");
      await fresh("p1");
      assert.deepEqual(await runConversation("p1", workerFor("p1", production())), { ran: false, reason: "off" });
      assert.equal(await runAfterMessage("ext-p1", production()), null);
      assert.equal((await turns("p1")).length, 0);
    });
    await check("lo que no tiene la forma de una configuración no se guarda", async () => {
      assert.equal(await saveCfg(db, { ...shadowConfig(), mode: "encendido" }, "u-1"), null);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentRuntimeConfig"`), 0);
    });
    await check("con una configuración inválida como última versión, apagado: no se usa la anterior", async () => {
      assert.equal(await saveCfg(db, shadowConfig(), "u-1"), 1);
      assert.equal((await currentMode(production())).mode, "sombra");
      await x(`INSERT INTO "AgentRuntimeConfig" ("document") VALUES ('{"mode":"sombra"}'::jsonb)`);
      const current = await loadCurrentConfig(db);
      assert.equal(current?.number, 2); assert.equal(current?.config, null);
      assert.equal((await currentMode(production())).mode, "apagado");
    });
    await check("la variable del servidor manda: sin ella, o fuera de producción, apagado sin leer la configuración", async () => {
      assert.equal(await saveCfg(db, shadowConfig(), "u-1"), 3);
      const noDb = { $queryRawUnsafe: async () => { throw new Error("no debería leer"); }, $executeRawUnsafe: async () => { throw new Error("no debería escribir"); }, $transaction: async () => { throw new Error("no"); } };
      assert.equal((await currentMode({ db: noDb as never, env: { VERCEL_ENV: "production" } })).mode, "apagado");
      assert.equal((await currentMode({ db: noDb as never, env: { AGENT_RUNTIME_MODE: "sombra", VERCEL_ENV: "preview" } })).mode, "apagado");
      assert.deepEqual(await sweep(production({ db: noDb, env: {} }), { limit: 10 }), { mode: "apagado", pending: 0, ran: 0, turns: 0, failed: 0, purged: 0, recovered: 0, behind: 0 });
    });
    await check("en sombra, con todo armado: decide, registra las llamadas al modelo marcadas como sombra y no publica", async () => {
      const r = await runAfterMessage("ext-p1", production());
      assert.deepEqual(r, { ran: true, turns: 1, skipped: 0, failed: false, lostLease: false });
      const t = await turns("p1");
      assert.equal(t.length, 1); assert.equal(t[0].mode, "sombra"); assert.equal(t[0].action, "reply"); assert.equal(t[0].agentVersion, "abcdef123456");
      const calls = await q<{ source: string | null; conversationId: string | null }>(`SELECT source, "conversationId" FROM "AgentModelCall"`);
      assert.ok(calls.length > 0); assert.ok(calls.every((c) => c.source === "sombra" && c.conversationId === "p1"));
      assert.equal((await state("p1")).stored, null);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentAction" WHERE "conversationId" = 'p1'`), 0);
      assert.equal(geoBuilt, 0);
    });
    await check("el barrido toma lo pendiente una sola vez: una segunda pasada no decide ni gasta de nuevo", async () => {
      await x(`UPDATE "AgentConversationState" SET "doneSeq" = "dirtySeq" WHERE "dirtySeq" > "doneSeq"`);
      await fresh("p2", 50); await fresh("p3", 50);
      const callsBefore = await n(`SELECT count(*) AS n FROM "AgentModelCall"`);
      const first = await sweep(production(), { limit: 10 });
      assert.equal(first.mode, "sombra"); assert.equal(first.pending, 2); assert.equal(first.ran, 2); assert.equal(first.turns, 2);
      const callsAfter = await n(`SELECT count(*) AS n FROM "AgentModelCall"`);
      assert.ok(callsAfter > callsBefore);
      const second = await sweep(production(), { limit: 10 });
      assert.equal(second.pending, 0); assert.equal(second.turns, 0);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentModelCall"`), callsAfter);
      assert.equal((await turns("p2")).length, 1); assert.equal((await turns("p3")).length, 1);
    });
    await check("el barrido encuentra un mensaje del cliente que quedó sin anotar (el aviso se perdió) y lo decide una sola vez", async () => {
      // p2 ya está decidida. Entra un mensaje nuevo y nadie avisa.
      await x(`UPDATE "AgentConversationState" SET "updatedAt" = timezone('utc', now()) - interval '10 minutes' WHERE "conversationId" = 'p2'`);
      const lost = await say("p2", "CUSTOMER", 52, "¿y los sábados?", false);
      await x(`UPDATE "ConversationMessage" SET "createdAt" = timezone('utc', now()) - interval '1 minute' WHERE id = $1`, lost);
      const s0 = await state("p2"); assert.equal(s0.dirtySeq, s0.doneSeq);
      const first = await sweep(production(), { limit: 10 });
      assert.equal(first.pending, 1); assert.equal(first.turns, 1);
      const t = await turns("p2");
      assert.equal(t.at(-1)?.triggerMessageId, lost);
      const again = await sweep(production(), { limit: 10 });
      assert.equal(again.pending, 0); assert.equal(again.turns, 0);
      // Un mensaje viejo sin anotar (de antes del plazo) no se busca: no hay nada que decidir a esa altura.
      const old = await say("p3", "CUSTOMER", 53, "¿y los domingos?", false);
      await x(`UPDATE "ConversationMessage" SET "createdAt" = timezone('utc', now()) - interval '3 days' WHERE id = $1`, old);
      await x(`UPDATE "AgentConversationState" SET "updatedAt" = timezone('utc', now()) - interval '4 days' WHERE "conversationId" = 'p3'`);
      assert.equal((await sweep(production(), { limit: 10 })).pending, 0);
    });
    await check("un mensaje que entró antes de la configuración vigente no se decide: prender el agente no lo hace contestar lo que ya estaba", async () => {
      await open("wn");
      await say("wn", "CUSTOMER", 58, HOURS);
      const number = (await loadCurrentConfig(db))!.number;
      // La configuración se guardó un minuto después de ese mensaje.
      await x(`UPDATE "AgentRuntimeConfig" SET "createdAt" = $1::timestamp WHERE number = $2`, iso(at(59)), number);
      const sent = () => n(`SELECT count(*) AS n FROM "AgentModelCall" WHERE "conversationId" = 'wn'`);
      await runConversation("wn", workerFor("wn", production()));
      let t = await turns("wn");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "STALE"); assert.equal(await sent(), 0);
      // El mensaje siguiente, que entra con esa configuración ya vigente, sí.
      await say("wn", "CUSTOMER", 60, "¿Y mañana a qué hora abren?");
      await runConversation("wn", workerFor("wn", production()));
      t = await turns("wn");
      assert.equal(t.at(-1)?.status, "DECIDIDO"); assert.ok((await sent()) > 0);
      // Lo que cuenta es cuándo entró a la plataforma, no la hora que le puso Emozion: un mensaje enviado antes de
      // guardar la configuración y recibido después se decide.
      await open("wo");
      await x(`INSERT INTO "ConversationMessage" (id, "conversationId", author, body, "sentAt", "createdAt") VALUES ('m-wo-tarde', 'wo', 'CUSTOMER', $1, $2::timestamp, $3::timestamp)`, HOURS, iso(at(58)), iso(at(60)));
      await markDirty(db, "wo", "53");
      await runConversation("wo", workerFor("wo", production()));
      const late = await turns("wo");
      assert.equal(late.length, 1); assert.equal(late[0].status, "DECIDIDO"); assert.equal(late[0].triggerMessageId, "m-wo-tarde");
      await x(`UPDATE "AgentRuntimeConfig" SET "createdAt" = $1::timestamp WHERE number = $2`, iso(at(-1440)), number);
    });
    await check("el tope de gasto cuenta lo registrado hoy, y una llamada sin costo informado cuenta por su máximo", async () => {
      await x(`DELETE FROM "AgentModelCall"`);
      const row = `INSERT INTO "AgentModelCall" (id, "conversationId", task, model, result, "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", ms, "costMicroUsd", source, "createdAt")`;
      await x(`${row} VALUES ('c1', 'p1', 'classify', 'm', 'ok', 1, 1, 0, 0, 1, 700000, 'sombra', timezone('utc', now()))`);
      await x(`${row} VALUES ('c2', 'p1', 'classify', 'm', 'error', 0, 0, 0, 0, 1, NULL, NULL, timezone('utc', now()))`);
      await x(`${row} VALUES ('c3', NULL, 'classify', 'm', 'ok', 1, 1, 0, 0, 1, 900000, 'probar', timezone('utc', now()))`);
      await x(`${row} VALUES ('c4', 'p1', 'classify', 'm', 'ok', 1, 1, 0, 0, 1, 800000, 'sombra', timezone('utc', now()) - interval '2 days')`);
      assert.deepEqual(await loadRuntimeSpend(db, new Date()), { pricedMicroUsd: 700000, unpricedCalls: 1 });
    });
    await check("con el tope del día agotado, el agente armado como en producción no llama al modelo", async () => {
      assert.equal(await saveCfg(db, shadowConfig({ dailyCapMicroUsd: 1_000_000 }), "u-1"), 4);
      await fresh("p4", 55);
      const before = await n(`SELECT count(*) AS n FROM "AgentModelCall"`);
      // El reloj del gasto es el de verdad: las filas de arriba son de hoy.
      await runConversation("p4", workerFor("p4", production({ now: () => new Date(), enteredAt: new Date() })));
      const t = await turns("p4");
      // Con el reloj de verdad el mensaje también está vencido; cualquiera de los dos frenos corta antes del modelo.
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.ok(["BUDGET", "STALE"].includes(t[0].checkReason ?? ""));
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentModelCall"`), before);
      await x(`DELETE FROM "AgentModelCall"`);
    });
    await check("los mapas se arman solo si la configuración prende algún uso en ese modo", async () => {
      assert.equal(await saveCfg(db, shadowConfig({ geo: { ...DEFAULT_RUNTIME_CONFIG.geo, respuestas: { nearness: true, zone: true, fare: true } } }), "u-1"), 5);
      await fresh("p5", 58);
      await runConversation("p5", workerFor("p5", production()));
      assert.equal(geoBuilt, 0);
      assert.equal(await saveCfg(db, shadowConfig({ geo: { ...DEFAULT_RUNTIME_CONFIG.geo, sombra: { nearness: true, zone: false, fare: false } } }), "u-1"), 6);
      await fresh("p6", 58);
      await runConversation("p6", workerFor("p6", production()));
      const { ENGINE_READS_GEO_SWITCHES } = await import("./engine-geo");
      const row = (await q<{ config: { version: number; geolocation: string | null; geoUses: unknown } }>(`SELECT config FROM "AgentTurn" WHERE "conversationId" = 'p6'`))[0];
      assert.equal(row.config.version, 6);
      if (ENGINE_READS_GEO_SWITCHES) {
        assert.ok(geoBuilt > 0);
        assert.equal(row.config.geolocation, "georef"); assert.deepEqual(row.config.geoUses, { nearness: true, zone: false, fare: false });
      } else {
        // El motor de esta rama no lee los interruptores: con un solo uso prendido no se le arma el mapa, para que no lo use en los otros dos.
        assert.equal(geoBuilt, 0);
        assert.equal(row.config.geolocation ?? null, null);
        await x(`UPDATE "AgentRuntimeConfig" SET document = jsonb_set(document, '{geo,sombra}', '{"nearness": true, "zone": true, "fare": true}'::jsonb) WHERE number = 6`);
        // Con los tres prendidos sí: es lo único que ese motor puede cumplir. Se arma el contexto, sin decidir nada.
        const built = await workerFor("p6", production()).context();
        assert.ok(!("off" in built));
        assert.ok(geoBuilt > 0);
        const engine = (built as TurnContext).settings.config as { geolocation?: string; geoUses?: unknown };
        assert.equal(engine.geolocation, "georef"); assert.deepEqual(engine.geoUses, { nearness: true, zone: true, fare: true });
      }
    });
    await check("si el conocimiento no se puede leer, o no hay modelo en el servidor, queda como fallo con su código y no se decide a ciegas", async () => {
      await fresh("p7", 58);
      const out = await runConversation("p7", workerFor("p7", production({ knowledge: async () => null })));
      assert.equal(out.ran && out.failed, true);
      assert.equal((await turns("p7"))[0]?.failure, "KnowledgeUnavailable");
      assert.equal((await state("p7")).failures, 1);
      await runConversation("p7", workerFor("p7", production({ model: () => null })));
      const t = await turns("p7");
      assert.equal(t.length, 1); assert.equal(t[0].status, "FALLO"); assert.equal(t[0].failure, "ModelUnavailable");
    });
    await check("el texto de las decisiones se vacía al vencer el plazo, la fila queda con sus códigos, y lo vencido no se muestra aunque no se haya vaciado", async () => {
      const withText = await n(`SELECT count(*) AS n FROM "AgentTurn" WHERE "text" IS NOT NULL`);
      assert.ok(withText > 0);
      const total = await n(`SELECT count(*) AS n FROM "AgentTurn"`);
      await x(`UPDATE "AgentTurn" SET "createdAt" = timezone('utc', now()) - interval '8 days' WHERE "conversationId" = 'a'`);
      const now = new Date();
      const shown = await recentTurns(db, { limit: 500, retentionDays: 7, now });
      assert.ok(shown.filter((r) => r.conversationId === "a").every((r) => r.text === null && r.note === null));
      assert.ok(shown.some((r) => r.text !== null));
      assert.ok(await expiredTurnsWithText(db, 7, now) > 0);
      assert.ok(await purgeTurnText(db, 7, now) > 0);
      assert.equal(await expiredTurnsWithText(db, 7, now), 0);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentTurn"`), total);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentTurn" WHERE "conversationId" = 'a' AND ("text" IS NOT NULL OR note IS NOT NULL OR decision IS NOT NULL)`), 0);
      assert.ok(await n(`SELECT count(*) AS n FROM "AgentTurn" WHERE "conversationId" = 'a' AND reason IS NOT NULL`) > 0);
      assert.ok(await n(`SELECT count(*) AS n FROM "AgentTurn" WHERE "text" IS NOT NULL`) > 0);
    });
    await check("el barrido vacía el texto vencido también con el agente apagado por la configuración", async () => {
      assert.equal(await saveCfg(db, { ...shadowConfig(), mode: "apagado", retentionDays: 1 }, "u-1"), 7);
      await x(`UPDATE "AgentTurn" SET "createdAt" = timezone('utc', now()) - interval '2 days' WHERE "conversationId" = 'p1'`);
      const r = await sweep(production({ now: () => new Date(), enteredAt: new Date() }), { limit: 10 });
      assert.equal(r.mode, "apagado"); assert.ok(r.purged > 0); assert.equal(r.ran, 0);
    });

    await check("si la configuración vigente no se puede leer, el texto se vacía y se oculta con el plazo más corto: nunca se guarda más de lo que eligió Dirección", async () => {
      const { recentTurns } = await import("./config-store");
      const kept = (await q<{ document: string }>(`SELECT document::text AS document FROM "AgentRuntimeConfig" WHERE number = 7`))[0].document;
      await x(`UPDATE "AgentRuntimeConfig" SET document = '{"roto": true}'::jsonb WHERE number = 7`);
      assert.equal((await loadCurrentConfig(db))?.config, null);
      // Una decisión de hace dos días: con el plazo de un día que había elegido Dirección ya venció; con el de siete no.
      await x(`UPDATE "AgentTurn" SET "createdAt" = timezone('utc', now()) - interval '2 days' WHERE "conversationId" = 'p2'`);
      const withText = `SELECT count(*) AS n FROM "AgentTurn" WHERE "conversationId" = 'p2' AND ("text" IS NOT NULL OR decision IS NOT NULL)`;
      assert.ok(await n(withText) > 0);
      const { retentionDaysOf } = await import("./config");
      const shown = await recentTurns(db, { limit: 50, retentionDays: retentionDaysOf(await loadCurrentConfig(db)), now: new Date() });
      assert.equal(shown.some((t) => t.conversationId === "p2" && (t.text !== null || t.note !== null)), false);
      const r = await sweep(production({ now: () => new Date(), enteredAt: new Date() }), { limit: 10 });
      assert.equal(r.mode, "apagado"); assert.ok(r.purged > 0); assert.equal(r.ran, 0);
      assert.equal(await n(withText), 0);
      await x(`UPDATE "AgentRuntimeConfig" SET document = $1::jsonb WHERE number = 7`, kept);
    });

    // ── La prueba de fuga como condición (21/12) ─────────────────────────────────────────
    await check("sin una prueba de fuga aprobada y vigente no sale nada al modelo, tampoco en sombra, y queda registrado por qué", async () => {
      assert.equal(await saveCfg(db, shadowConfig(), "u-1"), 8);
      clock = at(60);
      await fresh("q1", 58);
      const before = await n(`SELECT count(*) AS n FROM "AgentModelCall"`);
      let built = 0;
      await runConversation("q1", workerFor("q1", production({ leakGate: async () => ({ ok: false }), model: () => { built++; return rulesModel(); } })));
      const t = await turns("q1");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "LEAK_GATE"); assert.equal(t[0].action, null); assert.equal(t[0].text, null);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentModelCall"`), before);
      const s = await state("q1"); assert.equal(s.doneSeq, s.dirtySeq);
      // El modelo que se llega a armar con la prueba sin aprobar no deja salir nada.
      const context = await workerFor("q1", production({ leakGate: async () => ({ ok: false }), model: () => { built++; return { classify: async () => { throw new Error("salió una llamada"); } } as never; } })).context();
      assert.ok(!("off" in context));
      // Sin haber consultado la prueba, y después de consultarla con resultado negativo: en los dos casos la llamada no sale.
      assert.deepEqual(await (context as TurnContext).deps.model.classify({} as never), { ok: false, failure: "error", usage: null });
      assert.equal(await (context as TurnContext).leakGate(), "LEAK_GATE");
      assert.deepEqual(await (context as TurnContext).deps.model.classify({} as never), { ok: false, failure: "error", usage: null });
    });
    await check("si la prueba de fuga no se puede verificar, se bloquea igual y queda otro motivo", async () => {
      await fresh("q2", 58);
      const before = await n(`SELECT count(*) AS n FROM "AgentModelCall"`);
      await runConversation("q2", workerFor("q2", production({ leakGate: async () => { throw new Error("la base no respondió"); } })));
      const t = await turns("q2");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "LEAK_GATE_ERROR");
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentModelCall"`), before);
    });
    await check("la prueba de fuga se mira otra vez antes de decidir de nuevo: si dejó de estar vigente en el medio, la segunda vuelta no sale", async () => {
      await fresh("q3", 58);
      let calls = 0, atCheck = -1, done = false;
      const base = (production() as unknown as { model(id: string, record: never): AgentModel }).model;
      const p = production({
        leakGate: async () => ({ ok: !done }),
        model: (id: string, record: never) => {
          const m = base(id, record);
          return { classify: (i) => { calls++; return m.classify(i); }, draft: (i) => { calls++; return m.draft(i); }, verify: (i) => { calls++; return m.verify(i); }, extract: (i) => { calls++; return m.extract(i); } } as AgentModel;
        },
      });
      // Llega otro mensaje mientras decide: la revisión pide decidir de nuevo, y para entonces la prueba ya no vale.
      await runConversation("q3", { ...workerFor("q3", p), afterDecide: async () => { if (done) return; done = true; atCheck = calls; await say("q3", "CUSTOMER", 59, "¿y la Inventada B?"); } });
      const t = await turns("q3");
      assert.ok(atCheck > 0); assert.equal(calls, atCheck);
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "LEAK_GATE"); assert.equal(t[0].text, null);
      await x(`UPDATE "AgentConversationState" SET "doneSeq" = "dirtySeq" WHERE "conversationId" = 'q3'`);
    });
    await check("la aprobación se pide para la lista de obras sociales que recibió ese turno, no para la que esté vigente al preguntar", async () => {
      const { insurersFingerprint } = await import("../leak-test/identity");
      await fresh("q5", 58);
      const seen: Array<string | null> = [];
      await runConversation("q5", workerFor("q5", production({ leakGate: async (used: string | null) => { seen.push(used); return { ok: true }; } })));
      assert.ok(seen.length > 0); assert.ok(knowledge.source !== null);
      assert.deepEqual([...new Set(seen)], [insurersFingerprint(knowledge.source.insurers)]);
      // Sin conocimiento no hay lista: se pregunta con `null`, que nunca está aprobada.
      await fresh("q5b", 58);
      const none: Array<string | null> = [];
      await runConversation("q5b", workerFor("q5b", production({ knowledge: async () => ({ source: null, branchNames: {} }), leakGate: async (used: string | null) => { none.push(used); return { ok: used !== null }; } })));
      assert.deepEqual([...new Set(none)], [null]);
      assert.equal((await turns("q5b"))[0].checkReason, "LEAK_GATE");
    });
    /** El modelo de producción de la prueba, contando lo que sale de verdad y avisando después de cada llamada. */
    const tapped = (after: (calls: number) => Promise<void>) => {
      const base = (production() as unknown as { model(id: string, record: never): AgentModel }).model;
      const out = { calls: 0 };
      const model = (id: string, record: never) => {
        const m = base(id, record);
        const tap = <I, O>(call: (i: I) => Promise<O>) => async (i: I) => { out.calls++; const r = await call(i); await after(out.calls); return r; };
        return { classify: tap(m.classify), draft: tap(m.draft), verify: tap(m.verify), extract: tap(m.extract) } as AgentModel;
      };
      return { out, model };
    };
    const PROMO = "¿Tienen alguna promoción con tarjeta?";
    await check("una fuga marcada entre una llamada al modelo y la siguiente: la siguiente no sale, y la decisión queda descartada con ese motivo", async () => {
      // La misma conversación sin interrupciones hace más de una llamada: si no, esta prueba no prueba nada.
      await open("q6a"); await say("q6a", "CUSTOMER", 58, PROMO);
      const whole = tapped(async () => {});
      await runConversation("q6a", workerFor("q6a", production({ model: whole.model })));
      assert.ok(whole.out.calls >= 2, `la decisión entera hace ${whole.out.calls} llamadas`);
      await open("q6"); await say("q6", "CUSTOMER", 58, PROMO);
      let marked = false;
      const cut = tapped(async () => { marked = true; });
      await runConversation("q6", workerFor("q6", production({ model: cut.model, leakGate: async () => ({ ok: !marked }) })));
      assert.equal(cut.out.calls, 1);
      const t = await turns("q6");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "LEAK_GATE"); assert.equal(t[0].text, null); assert.equal(t[0].note, null);
    });
    await check("Dirección apaga el agente entre una llamada al modelo y la siguiente: la siguiente no sale", async () => {
      await open("q7"); await say("q7", "CUSTOMER", 58, PROMO);
      const cut = tapped(async (calls) => { if (calls === 1) await saveCfg(db, { ...shadowConfig(), mode: "apagado" }, "u-1"); });
      await runConversation("q7", workerFor("q7", production({ model: cut.model })));
      assert.equal(cut.out.calls, 1);
      const t = await turns("q7");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "SWITCHED_OFF"); assert.equal(t[0].text, null);
      await saveCfg(db, shadowConfig(), "u-1");
    });
    await check("el operador pausa la conversación entre una llamada al modelo y la siguiente: la siguiente no sale, y la decisión queda descartada con ese motivo", async () => {
      // Con margen de sobra en el tope: lo que se prueba en estas tres no es el tope.
      await saveCfg(db, shadowConfig({ dailyCapMicroUsd: 50_000_000 }), "u-1");
      await open("q7p"); await say("q7p", "CUSTOMER", 58, PROMO);
      const cut = tapped(async (calls) => { if (calls === 1) await x(`UPDATE "Conversation" SET "externalLabels" = ARRAY['sucursal-inventada', 'ia_pausa'] WHERE id = 'q7p'`); });
      await runConversation("q7p", workerFor("q7p", production({ model: cut.model })));
      assert.equal(cut.out.calls, 1);
      const t = await turns("q7p");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "PAUSED"); assert.equal(t[0].text, null); assert.equal(t[0].note, null);
    });
    await check("con una persona asignada no sale nada al modelo, tampoco para leer un pedido, y queda registrado por qué", async () => {
      const ORDER = "Quiero un jarabe inventado para retirar";
      // Sin nadie asignado, ese mismo mensaje sí llama al modelo: si no, esta prueba no prueba nada.
      await open("q7g"); await say("q7g", "CUSTOMER", 58, ORDER);
      const free = tapped(async () => {});
      await runConversation("q7g", workerFor("q7g", production({ model: free.model })));
      assert.ok(free.out.calls > 0, `sin nadie asignado hace ${free.out.calls} llamadas`);
      await open("q7h");
      await x(`UPDATE "Conversation" SET status = 'ASIGNADA', "externalAssigneeId" = '165', "externalAssigneeType" = 'USER' WHERE id = 'q7h'`);
      await say("q7h", "CUSTOMER", 58, ORDER);
      const held = tapped(async () => {});
      await runConversation("q7h", workerFor("q7h", production({ model: held.model })));
      assert.equal(held.out.calls, 0);
      const t = await turns("q7h");
      assert.equal(t.length, 1); assert.equal(t[0].text, null); assert.equal(t[0].note, null);
      assert.ok((t[0].status === "DECIDIDO" && t[0].reason === "HUMAN_ASSIGNED") || (t[0].status === "DESCARTADO" && t[0].checkReason === "HUMAN_ASSIGNED"), `${t[0].status} ${t[0].reason} ${t[0].checkReason}`);
      const s = await state("q7h");
      assert.equal(s.dirtySeq, s.doneSeq);
    });
    await check("la pausa que viene en el propio mensaje, y todavía no está en la base: no sale nada al modelo y el mensaje queda visto como pausado", async () => {
      await open("q7e"); await say("q7e", "CUSTOMER", 58, PROMO);
      assert.deepEqual((await q<{ l: string[] }>(`SELECT "externalLabels" AS l FROM "Conversation" WHERE id = 'q7e'`))[0].l, []);
      const calls = tapped(async () => {});
      const r = await runAfterMessage("ext-q7e", production({ model: calls.model }), { labels: ["ia_pausa"] });
      assert.deepEqual(r, { ran: true, turns: 0, skipped: 1, failed: false, lostLease: false });
      assert.equal(calls.out.calls, 0);
      const t = await turns("q7e");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "PAUSED"); assert.equal(t[0].text, null);
      // El barrido no lo decide de nuevo sin la pausa: ese mensaje ya quedó visto.
      const s = await state("q7e");
      assert.equal(s.dirtySeq, s.doneSeq);
      // Sin la marca del evento, la misma conversación sí se decide: la prueba no pasa por otra cosa.
      await open("q7f"); await say("q7f", "CUSTOMER", 58, PROMO);
      const free = tapped(async () => {});
      await runAfterMessage("ext-q7f", production({ model: free.model }));
      assert.ok(free.out.calls > 0);
      await saveCfg(db, shadowConfig(), "u-1");
    });
    // ── Lo que solo sabía el evento, cuando la corrida inmediata no llega; y el primer aviso perdido (19/12) ──
    const { noteAgentWork } = await import("./trigger");
    const lost = await import("./lost-notes");
    const settle = () => x(`UPDATE "AgentConversationState" SET "doneSeq" = "dirtySeq" WHERE "dirtySeq" > "doneSeq"`);
    const extOf = async (mid: string) => { await x(`UPDATE "ConversationMessage" SET "externalMessageId" = $2 WHERE id = $1`, mid, `e-${mid}`); return `e-${mid}`; };
    /** La conversación como la ve la bandeja y las métricas: si cambia algo, cambia esta huella. */
    const rowOf = async (id: string) => (await q<{ r: string }>(
      `SELECT md5(row_to_json(c)::text
         || COALESCE((SELECT string_agg(row_to_json(m)::text, '|' ORDER BY m.id) FROM "ConversationMessage" m WHERE m."conversationId" = c.id), '')
         || COALESCE((SELECT string_agg(row_to_json(h)::text, '|' ORDER BY h.id) FROM "ConversationStateHistory" h WHERE h."conversationId" = c.id), '')) AS r
       FROM "Conversation" c WHERE id = $1`, id))[0].r;
    /** Un evento de mensaje ya procesado por la ingesta, con su marca (o sin ella). */
    const event = (id: string, conv: string, extMsg: string | null, marker: Record<string, unknown> | null, age = "1 minute", status = "PROCESSED", payload?: unknown) => x(
      `INSERT INTO "WebhookEvent" (id, source, "eventType", "accountId", "externalConversationId", "externalMessageId", payload, status, attempts, "receivedAt", "processedAt")
       VALUES ($1, 'EMOZION', 'message_created', 22, $2, $3, $4::jsonb, $6::"WebhookEventStatus", 0, timezone('utc', now()) - $5::interval, timezone('utc', now()))`,
      id, `ext-${conv}`, extMsg, JSON.stringify(payload ?? (marker === null ? null : { agentPending: marker })), age, status);
    const payloadOf = async (id: string) => (await q<{ p: string }>(`SELECT payload::text AS p FROM "WebhookEvent" WHERE id = $1`, id))[0].p;
    const MARK = { inbox: "53", paused: false, human: false };
    const ORDER_TO_PICK = "Quiero un jarabe inventado para retirar";
    const hold = (conv: string, externalMessageId: string, why: "PAUSED" | "HUMAN_ASSIGNED" = "PAUSED") => noteAgentWork(db, { mode: "sombra", work: "message", externalConversationId: `ext-${conv}`, inboxId: "53", held: { externalMessageId, why } });
    const labelsOf = async (id: string) => (await q<{ l: string[] }>(`SELECT "externalLabels" AS l FROM "Conversation" WHERE id = $1`, id))[0].l;

    await check("la pausa vino en el mensaje, el trabajo quedó anotado y la corrida inmediata no llegó a decidir: el barrido tampoco llama al modelo ni al mapa", async () => {
      await saveCfg(db, shadowConfig({ dailyCapMicroUsd: 50_000_000 }), "u-1");
      await settle();
      // Sin la pausa, el barrido sí decide ese mismo mensaje llamando al modelo: si no, esta prueba no prueba nada.
      await open("h0"); await say("h0", "CUSTOMER", 58, PROMO, false);
      assert.equal(await noteAgentWork(db, { mode: "sombra", work: "message", externalConversationId: "ext-h0", inboxId: "53" }), true);
      const free = tapped(async () => {});
      await sweep(production({ model: free.model }), { limit: 10 });
      assert.ok(free.out.calls > 0, `sin pausa hace ${free.out.calls} llamadas`);

      await open("h1"); const m = await say("h1", "CUSTOMER", 58, PROMO, false);
      const ext = await extOf(m);
      const before = await rowOf("h1");
      // La huella mira el contenido de cada fila: si un mensaje cambiara, cambiaría.
      await x(`UPDATE "ConversationMessage" SET body = body || ' ' WHERE id = $1`, m);
      assert.notEqual(await rowOf("h1"), before);
      await x(`UPDATE "ConversationMessage" SET body = $2 WHERE id = $1`, m, PROMO);
      assert.equal(await rowOf("h1"), before);
      assert.equal(await hold("h1", ext), true);
      // La base no tiene la etiqueta: lo único que la sabía era el evento.
      assert.deepEqual(await labelsOf("h1"), []);
      const s0 = await state("h1"); assert.ok(s0.dirtySeq > s0.doneSeq, "el trabajo quedó anotado");
      const calls = tapped(async () => {});
      let located = 0;
      const maps = () => ({ locate: async () => { located++; return { ok: false, reason: "error" }; }, drivingKm: async () => { located++; return null; } });
      await sweep(production({ model: calls.model, geo: maps }), { limit: 10 });
      assert.equal(calls.out.calls, 0); assert.equal(located, 0);
      let s = await state("h1"); assert.equal(s.dirtySeq, s.doneSeq);
      // Otra pasada, y otro aviso del mismo mensaje sin la marca (un reenvío): tampoco.
      await markDirty(db, "h1", "53");
      await sweep(production({ model: calls.model, geo: maps }), { limit: 10 });
      assert.equal(calls.out.calls, 0); assert.equal(located, 0);
      s = await state("h1"); assert.equal(s.dirtySeq, s.doneSeq);
      assert.equal((await turns("h1")).filter((t) => t.text !== null || t.note !== null).length, 0);
      // Lo que ven la bandeja y las métricas no cambió.
      assert.equal(await rowOf("h1"), before);
    });
    await check("lo mismo con una persona asignada que solo figuraba en el mensaje: el barrido no manda nada al modelo, tampoco para leer un pedido", async () => {
      await settle();
      await open("h2"); const m = await say("h2", "CUSTOMER", 58, ORDER_TO_PICK, false);
      assert.equal(await hold("h2", await extOf(m)), true);
      const calls = tapped(async () => {});
      await sweep(production({ model: calls.model }), { limit: 10 });
      assert.equal(calls.out.calls, 0);
      const s = await state("h2"); assert.equal(s.dirtySeq, s.doneSeq);
    });
    await check("la corrida inmediata, que sí tiene lo que traía el evento, deja registrado por qué no decidió: la pausa o la persona", async () => {
      await settle();
      await open("h8"); const m = await say("h8", "CUSTOMER", 58, PROMO, false);
      assert.equal(await hold("h8", await extOf(m)), true);
      const calls = tapped(async () => {});
      await runAfterMessage("ext-h8", production({ model: calls.model }), { labels: ["ia_pausa"] });
      assert.equal(calls.out.calls, 0);
      let t = await turns("h8");
      assert.equal(t.length, 1); assert.equal(t[0].triggerMessageId, m); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "PAUSED");
      await open("h9"); const o = await say("h9", "CUSTOMER", 58, ORDER_TO_PICK, false);
      assert.equal(await hold("h9", await extOf(o)), true);
      await runAfterMessage("ext-h9", production({ model: calls.model }), { human: true } as never);
      assert.equal(calls.out.calls, 0);
      t = await turns("h9");
      assert.equal(t.length, 1); assert.equal(t[0].triggerMessageId, o); assert.equal(t[0].text, null);
      assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "HUMAN_ASSIGNED");
      const s = await state("h9"); assert.equal(s.dirtySeq, s.doneSeq);
    });
    await check("otro proceso ya estaba decidiendo esa conversación cuando llega el mensaje con la pausa: su llamada siguiente no sale y no guarda nada", async () => {
      await settle();
      await open("h3"); await say("h3", "CUSTOMER", 57, PROMO);
      const cut = tapped(async (calls) => {
        if (calls !== 1) return;
        const m2 = await say("h3", "CUSTOMER", 58, "¿y con débito?", false);
        assert.equal(await hold("h3", await extOf(m2)), true);
      });
      const r = await runConversation("h3", workerFor("h3", production({ model: cut.model })));
      assert.equal(cut.out.calls, 1);
      assert.deepEqual(r, { ran: true, turns: 0, skipped: 0, failed: false, lostLease: true });
      assert.equal((await turns("h3")).length, 0);
      // Y lo que quedó pendiente, el barrido no lo decide.
      const more = tapped(async () => {});
      await sweep(production({ model: more.model }), { limit: 10 });
      assert.equal(more.out.calls, 0);
      const s = await state("h3"); assert.equal(s.dirtySeq, s.doneSeq);
      assert.equal((await turns("h3")).filter((t) => t.text !== null).length, 0);
    });
    await check("si otro proceso tiene tomada la conversación pausada, el barrido no la toca; cuando la suelta, tampoco sale nada", async () => {
      await settle();
      await open("h4"); const m = await say("h4", "CUSTOMER", 58, PROMO, false);
      assert.equal(await hold("h4", await extOf(m)), true);
      // La corrida inmediata tomó el permiso y quedó colgada.
      assert.ok(await claim(db, "h4", "tok-h4", 60_000));
      const calls = tapped(async () => {});
      await sweep(production({ model: calls.model }), { limit: 10 });
      assert.equal(calls.out.calls, 0);
      assert.equal((await state("h4")).leaseToken, "tok-h4");
      await release(db, "h4", "tok-h4");
      await sweep(production({ model: calls.model }), { limit: 10 });
      assert.equal(calls.out.calls, 0);
      const s = await state("h4"); assert.equal(s.dirtySeq, s.doneSeq);
    });
    await check("la pausa vino con un mensaje sin texto ni adjunto, y el anterior del cliente estaba sin decidir: el barrido tampoco lo decide", async () => {
      await settle();
      await open("h6"); await say("h6", "CUSTOMER", 57, PROMO, false); const empty = await say("h6", "CUSTOMER", 58, "", false);
      assert.equal(await hold("h6", await extOf(empty)), true);
      const calls = tapped(async () => {});
      await sweep(production({ model: calls.model }), { limit: 10 });
      assert.equal(calls.out.calls, 0);
      const s = await state("h6"); assert.equal(s.dirtySeq, s.doneSeq);
    });
    await check("una pausa que vino con un mensaje anterior no deja visto el mensaje que entró después", async () => {
      await settle();
      await open("h5"); const old = await say("h5", "CUSTOMER", 57, PROMO, false); const e = await extOf(old);
      const newer = await say("h5", "CUSTOMER", 58, "¿Tienen alguna promoción con débito?", false);
      assert.equal(await hold("h5", e), true);
      const calls = tapped(async () => {});
      await sweep(production({ model: calls.model }), { limit: 10 });
      assert.ok(calls.out.calls > 0);
      assert.equal((await turns("h5")).at(-1)?.triggerMessageId, newer);
    });
    await check("antes de cada salida se mira, además, que el permiso siga siendo de quien decide", async () => {
      const { heldBack } = await import("./store");
      await settle();
      await open("h7"); await say("h7", "CUSTOMER", 58, PROMO);
      assert.ok(await claim(db, "h7", "tok-h7", 60_000));
      const ask = async (d: typeof db, id: string, agent: string | null, token?: string) => (await heldBack(d as never, id, agent, token, 0)).held;
      assert.equal(await ask(db, "h7", null, "tok-h7"), null);
      assert.equal(await ask(db, "h7", null, "otro"), "GONE");
      assert.equal(await ask(db, "h7", null), null);
      await release(db, "h7", "tok-h7");
    });

    await check("el primer aviso de una conversación se perdió: el barrido lo encuentra por la marca del evento, lo decide una sola vez y saca la marca", async () => {
      await settle();
      await open("l1"); const m = await say("l1", "CUSTOMER", 58, HOURS, false);
      assert.equal(await state("l1"), undefined);
      const ext = await extOf(m);
      const before = await rowOf("l1");
      await event("ev-l1", "l1", ext, MARK);
      const first = await sweep(production(), { limit: 10 }) as unknown as { recovered: number; turns: number };
      assert.equal(first.recovered, 1); assert.equal(first.turns, 1);
      const s = await state("l1"); assert.equal(s.dirtySeq, s.doneSeq);
      assert.equal((await q<{ i: string }>(`SELECT "inboxId" AS i FROM "AgentConversationState" WHERE "conversationId" = 'l1'`))[0].i, "53");
      const t = await turns("l1");
      assert.equal(t.length, 1); assert.equal(t[0].triggerMessageId, m); assert.equal(t[0].status, "DECIDIDO"); assert.notEqual(t[0].reason, "OUT_OF_SCOPE");
      assert.equal(await payloadOf("ev-l1"), "null");
      const spent = await n(`SELECT count(*) AS n FROM "AgentModelCall"`);
      const again = await sweep(production(), { limit: 10 }) as unknown as { recovered: number; turns: number };
      assert.equal(again.recovered, 0); assert.equal(again.turns, 0);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentModelCall"`), spent);
      assert.equal(await rowOf("l1"), before);
    });
    await check("el mismo mensaje reenviado, con la marca en cada evento, no se decide dos veces ni gasta de nuevo", async () => {
      const ext = (await q<{ e: string }>(`SELECT "externalMessageId" AS e FROM "ConversationMessage" WHERE id = $1`, (await turns("l1"))[0].triggerMessageId))[0].e;
      await event("ev-l1b", "l1", ext, MARK); await event("ev-l1c", "l1", ext, MARK);
      const spent = await n(`SELECT count(*) AS n FROM "AgentModelCall"`);
      const r = await sweep(production(), { limit: 10 }) as unknown as { recovered: number; turns: number };
      assert.equal(r.recovered, 2); assert.equal(r.turns, 0);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentModelCall"`), spent);
      assert.equal((await turns("l1")).length, 1);
      assert.equal(await payloadOf("ev-l1b"), "null"); assert.equal(await payloadOf("ev-l1c"), "null");
    });
    await check("si anotar falla, la marca queda y la pasada siguiente lo recupera", async () => {
      await settle();
      await open("l3"); const m = await say("l3", "CUSTOMER", 58, HOURS, false);
      await event("ev-l3", "l3", await extOf(m), MARK);
      const failing = viaTx((base) => ({
        $queryRawUnsafe: (sql: string, ...p: unknown[]) => base.$queryRawUnsafe(sql, ...p),
        $executeRawUnsafe: (sql: string, ...p: unknown[]) => (/INSERT INTO "AgentConversationState"/.test(sql) ? Promise.reject(new Error("la base no respondió")) : base.$executeRawUnsafe(sql, ...p))
      })) as unknown as RuntimeRoot;
      const r1 = await sweep(production({ db: failing }), { limit: 10 }) as unknown as { recovered: number };
      assert.equal(r1.recovered, 0);
      assert.equal(await state("l3"), undefined);
      assert.notEqual(await payloadOf("ev-l3"), "null");
      const r2 = await sweep(production(), { limit: 10 }) as unknown as { recovered: number; turns: number };
      assert.equal(r2.recovered, 1); assert.equal(r2.turns, 1);
      assert.equal((await turns("l3")).length, 1);
      assert.equal(await payloadOf("ev-l3"), "null");
    });
    await check("el primer aviso se perdió en una conversación resuelta que después se reabrió: se decide con la conversación abierta", async () => {
      await settle();
      await open("l4");
      await x(`UPDATE "Conversation" SET status = 'RESUELTA' WHERE id = 'l4'`);
      await x(`INSERT INTO "ConversationStateHistory" (id, "conversationId", "fromStatus", "toStatus", "changedAt") VALUES ('h-l4-1', 'l4', 'SIN_ASIGNAR', 'RESUELTA', $1::timestamp)`, iso(at(30)));
      const m = await say("l4", "CUSTOMER", 58, HOURS, false);
      await event("ev-l4", "l4", await extOf(m), MARK);
      // El aviso de la reapertura no anota nada: el agente no conocía esa conversación.
      await x(`INSERT INTO "ConversationStateHistory" (id, "conversationId", "fromStatus", "toStatus", "changedAt") VALUES ('h-l4-2', 'l4', 'RESUELTA', 'SIN_ASIGNAR', $1::timestamp)`, iso(at(59)));
      await x(`UPDATE "Conversation" SET status = 'SIN_ASIGNAR' WHERE id = 'l4'`);
      assert.equal(await noteAgentWork(db, { mode: "sombra", work: "reopening", externalConversationId: "ext-l4", inboxId: null }), false);
      const r = await sweep(production(), { limit: 10 }) as unknown as { recovered: number; turns: number };
      assert.equal(r.recovered, 1); assert.equal(r.turns, 1);
      const t = await turns("l4");
      assert.equal(t.length, 1); assert.equal(t[0].triggerMessageId, m); assert.equal(t[0].status, "DECIDIDO"); assert.notEqual(t[0].reason, "RESOLVED"); assert.notEqual(t[0].reason, "OUT_OF_SCOPE");
    });
    await check("la marca pendiente con la pausa es de otro mensaje: el que se decide no se da por visto por eso, queda pendiente hasta que se anote", async () => {
      await settle();
      await open("otra1"); const old = await say("otra1", "CUSTOMER", 50, HOURS, false); await say("otra1", "CUSTOMER", 58, PROMO);
      await event("ev-otra1", "otra1", await extOf(old), { ...MARK, paused: true });
      const calls = tapped(async () => {});
      await runConversation("otra1", workerFor("otra1", production({ model: calls.model })));
      assert.equal(calls.out.calls, 0); assert.deepEqual((await turns("otra1")).map((t) => [t.status, t.checkReason]), []);
      const st = await state("otra1"); assert.ok(st.dirtySeq > st.doneSeq, "sigue pendiente");
      // Aparece en el medio, después de empezar a decidir: tampoco se descarta.
      await open("otra2"); const oldB = await say("otra2", "CUSTOMER", 50, HOURS, false); await say("otra2", "CUSTOMER", 58, PROMO);
      const mid = tapped(async (c) => { if (c === 1) await event("ev-otra2", "otra2", await extOf(oldB), { ...MARK, paused: true }); });
      await runConversation("otra2", workerFor("otra2", production({ model: mid.model })));
      assert.equal(mid.out.calls, 1); assert.deepEqual((await turns("otra2")).map((t) => [t.status, t.checkReason]), []);
      await x(`DELETE FROM "WebhookEvent" WHERE id IN ('ev-otra1', 'ev-otra2')`);
      await runConversation("otra1", workerFor("otra1", production()));
      assert.equal((await turns("otra1"))[0].status, "DECIDIDO");
    });
    await check("el primer aviso perdido traía la pausa: al recuperarlo tampoco sale nada al modelo", async () => {
      await settle();
      await open("l7"); const m = await say("l7", "CUSTOMER", 58, PROMO, false);
      await event("ev-l7", "l7", await extOf(m), { ...MARK, paused: true });
      const calls = tapped(async () => {});
      const r = await sweep(production({ model: calls.model }), { limit: 10 }) as unknown as { recovered: number };
      assert.equal(r.recovered, 1); assert.equal(calls.out.calls, 0);
      const s = await state("l7"); assert.equal(s.dirtySeq, s.doneSeq);
      assert.equal(await payloadOf("ev-l7"), "null");
    });
    for (const [why, marker] of [["la pausa", { ...MARK, paused: true }], ["una persona asignada", { ...MARK, human: true }]] as const) {
      await check(`la recuperación del barrido y el aviso inmediato a la vez sobre la misma marca con ${why}: se toma una sola vez, lo que frena se conserva y no sale nada al modelo`, async () => {
        for (let round = 0; round < 6; round++) {
          await settle();
          const conv = `rc${why === "la pausa" ? "p" : "h"}${round}`;
          await open(conv); const m = await say(conv, "CUSTOMER", 58, PROMO, false);
          await event(`ev-${conv}`, conv, await extOf(m), marker);
          // Las dos a la vez, en el orden que les toque: la del barrido y la del webhook que llegó por el mismo mensaje.
          const [recovered, noted] = await Promise.all([
            lost.recoverLostNotes(root, { maxAgeMinutes: 120, limit: 10 }),
            lost.noteEventWork(root, { mode: "sombra", work: "message", externalConversationId: `ext-${conv}`, inboxId: "53", held: null }),
          ]);
          assert.equal(await payloadOf(`ev-${conv}`), "null", "la marca se sacó");
          assert.ok(recovered.noted + (noted ? 1 : 0) >= 1, "alguna de las dos anotó el trabajo");
          assert.equal(recovered.stuck, 0);
          const calls = tapped(async () => {});
          await sweep(production({ model: calls.model }), { limit: 10 });
          assert.equal(calls.out.calls, 0, `ronda ${round}: con ${why} no sale nada al modelo`);
          const st = await state(conv); assert.equal(st.dirtySeq, st.doneSeq, `ronda ${round}: no queda trabajo`);
          const t = await turns(conv);
          for (const turn of t) { assert.notEqual(turn.status, "DECIDIDO", `ronda ${round}: no se decidió`); assert.equal(turn.note, null); assert.equal(turn.text, null); }
          assert.equal(await n(`SELECT count(*) AS n FROM "AgentAction" WHERE "conversationId" = '${conv}'`), 0);
          await x(`DELETE FROM "WebhookEvent" WHERE id = $1`, `ev-${conv}`);
        }
      });
    }
    await check("una marca vieja, o con el agente apagado, se saca sin anotar nada; lo que no es una marca no se toca", async () => {
      await settle();
      // Más vieja que el plazo de la configuración (dos horas): ya no se decide, y la marca no queda guardada.
      await open("l5"); const m = await say("l5", "CUSTOMER", 58, HOURS, false);
      await event("ev-l5", "l5", await extOf(m), MARK, "3 hours");
      // Un evento procesado sin marca, y uno pendiente que conserva su contenido para el reintento: no se tocan.
      await event("ev-l5-null", "l5", null, null);
      const kept = { event: "message_created", agentPending: MARK, message: { body: "texto inventado" } };
      await event("ev-l5-err", "l5", null, null, "1 minute", "ERROR", kept);
      const r = await sweep(production(), { limit: 10 }) as unknown as { recovered: number };
      assert.equal(r.recovered, 0);
      assert.equal(await state("l5"), undefined);
      assert.equal(await payloadOf("ev-l5"), "null");
      assert.equal(await payloadOf("ev-l5-null"), "null");
      assert.deepEqual(JSON.parse(await payloadOf("ev-l5-err")), kept);
      // Apagado por la configuración: no se anota nada y la marca se saca igual.
      await open("l6"); const o = await say("l6", "CUSTOMER", 58, HOURS, false);
      await event("ev-l6", "l6", await extOf(o), MARK);
      await saveCfg(db, { ...shadowConfig(), mode: "apagado" }, "u-1");
      const off = await sweep(production(), { limit: 10 }) as unknown as { mode: string; recovered: number };
      assert.equal(off.mode, "apagado"); assert.equal(off.recovered, 0);
      assert.equal(await state("l6"), undefined);
      assert.equal(await payloadOf("ev-l6"), "null");
      await saveCfg(db, shadowConfig({ dailyCapMicroUsd: 50_000_000 }), "u-1");
    });
    await check("el aviso desde el receptor: anota con el inbox del evento o, si el evento no lo trae, con el de la marca, y saca las marcas de esa conversación", async () => {
      await settle();
      // El evento que destrabó un mensaje pendiente no trae el inbox; el mensaje destrabado dejó su marca.
      await open("l8"); const m = await say("l8", "CUSTOMER", 58, HOURS, false);
      await event("ev-l8", "l8", await extOf(m), MARK);
      assert.equal(await lost.noteEventWork(db, { mode: "sombra", work: "message", externalConversationId: "ext-l8", inboxId: null, held: null }), true);
      assert.equal((await q<{ i: string }>(`SELECT "inboxId" AS i FROM "AgentConversationState" WHERE "conversationId" = 'l8'`))[0].i, "53");
      assert.equal(await payloadOf("ev-l8"), "null");
      await runAfterMessage("ext-l8", production());
      const t = await turns("l8");
      assert.equal(t.length, 1); assert.notEqual(t[0].reason, "OUT_OF_SCOPE");
      // Si anotar falla, tira (el receptor lo registra) y la marca queda para el barrido.
      await open("l9"); const o = await say("l9", "CUSTOMER", 58, HOURS, false);
      await event("ev-l9", "l9", await extOf(o), MARK);
      const failing = { $queryRawUnsafe: (sql: string, ...p: unknown[]) => db.$queryRawUnsafe(sql, ...p), $executeRawUnsafe: (sql: string, ...p: unknown[]) => (/"AgentConversationState"/.test(sql) ? Promise.reject(new Error("la base no respondió")) : db.$executeRawUnsafe(sql, ...p)) };
      await assert.rejects(lost.noteEventWork(failing as never, { mode: "sombra", work: "message", externalConversationId: "ext-l9", inboxId: "53", held: null }));
      assert.notEqual(await payloadOf("ev-l9"), "null");
      // Apagado por la variable del servidor: no toca la base.
      const untouched = { $queryRawUnsafe: async () => { throw new Error("no debería leer"); }, $executeRawUnsafe: async () => { throw new Error("no debería escribir"); } };
      assert.equal(await lost.noteEventWork(untouched as never, { mode: "apagado", work: "message", externalConversationId: "ext-l9", inboxId: "53", held: null }), false);
      await sweep(production(), { limit: 10 });
      await saveCfg(db, shadowConfig(), "u-1");
    });
    await check("el aviso desde el receptor no toca eventos históricos de la conversación que no son marcas: otro tipo de evento con contenido, o una marca vencida", async () => {
      await settle();
      // Como los 20 eventos de una captura de diagnóstico anterior (23/11): procesados, de otro tipo, con contenido que no es una marca.
      await open("l10"); const m = await say("l10", "CUSTOMER", 58, HOURS, false);
      await x(`INSERT INTO "WebhookEvent" (id, source, "eventType", "accountId", "externalConversationId", payload, status, attempts, "receivedAt", "processedAt")
               VALUES ('ev-l10-diag', 'EMOZION', 'conversation_updated', 22, 'ext-l10', '{"keyPaths":["inventado"]}'::jsonb, 'PROCESSED', 0, timezone('utc', now()) - interval '29 days', timezone('utc', now()) - interval '29 days')`);
      // Una marca más vieja que el plazo en que se mira: ya no frena ni se anota.
      await event("ev-l10-old", "l10", "ext-old-l10", { inbox: "53", paused: true, human: false }, "3 days");
      await event("ev-l10", "l10", await extOf(m), MARK);
      assert.equal(await lost.noteEventWork(db, { mode: "sombra", work: "message", externalConversationId: "ext-l10", inboxId: "53", held: null }), true);
      assert.equal(await payloadOf("ev-l10"), "null");
      assert.deepEqual(JSON.parse(await payloadOf("ev-l10-diag")), { keyPaths: ["inventado"] });
      assert.notEqual(await payloadOf("ev-l10-old"), "null");
      await x(`DELETE FROM "WebhookEvent" WHERE id IN ('ev-l10-diag', 'ev-l10-old')`);
      await sweep(production(), { limit: 10 });
      await saveCfg(db, shadowConfig(), "u-1");
    });
    // ── Comprobación dirigida de Codex sobre la pausa, la persona y los avisos (19/12) ──
    await check("con el mapa prendido: sin la pausa ese mensaje consulta el mapa; con la pausa que solo traía el evento no sale nada, ni al modelo ni al mapa, por el barrido ni por la corrida inmediata", async () => {
      const allOn = { nearness: true, zone: true, fare: true };
      await saveCfg(db, shadowConfig({ dailyCapMicroUsd: 50_000_000, geo: { ...DEFAULT_RUNTIME_CONFIG.geo, sombra: allOn } }), "u-1");
      await settle();
      const FARE = "¿Cuánto sale el envío a Calle Inventada 1234?";
      const shipping = KNOWLEDGE.envio_costo();
      let located = 0;
      const maps = () => ({ locate: async () => { located++; return { ok: false, reason: "error" }; }, drivingKm: async () => { located++; return null; } });
      const calls = tapped(async () => {});
      const mapped = () => production({ model: calls.model, geo: maps, knowledge: async () => shipping });
      // Sin la pausa, ese mensaje sale al mapa: si no, esta prueba no prueba nada.
      await conversation("hg0"); await say("hg0", "CUSTOMER", 58, FARE);
      await sweep(mapped(), { limit: 10 });
      assert.ok(located > 0, `sin pausa consulta el mapa ${located} veces`);
      located = 0; calls.out.calls = 0;
      // Por el barrido: el aviso dejó ese mensaje como visto.
      await conversation("hg1"); const m = await say("hg1", "CUSTOMER", 58, FARE, false);
      assert.equal(await hold("hg1", await extOf(m)), true);
      await sweep(mapped(), { limit: 10 });
      assert.equal(calls.out.calls, 0); assert.equal(located, 0);
      // Por la corrida inmediata, que recibe lo que traía el evento.
      await conversation("hg2"); const o = await say("hg2", "CUSTOMER", 58, FARE, false); const ext = await extOf(o);
      assert.equal(await hold("hg2", ext), true);
      await runAfterMessage("ext-hg2", mapped(), { labels: ["ia_pausa"], messageId: ext } as never);
      assert.equal(calls.out.calls, 0); assert.equal(located, 0);
      const t = await turns("hg2");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "PAUSED"); assert.equal(t[0].text, null);
      await saveCfg(db, shadowConfig(), "u-1");
    });
    await check("la pausa vino con un mensaje con texto y detrás entró uno vacío antes del aviso: el aviso igual deja visto el mensaje con texto, y el barrido no llama", async () => {
      await saveCfg(db, shadowConfig({ dailyCapMicroUsd: 50_000_000 }), "u-1");
      await settle();
      await open("c1"); const a = await say("c1", "CUSTOMER", 57, PROMO, false); await say("c1", "CUSTOMER", 58, "", false);
      assert.equal(await hold("c1", await extOf(a)), true);
      const calls = tapped(async () => {});
      await sweep(production({ model: calls.model }), { limit: 10 });
      assert.equal(calls.out.calls, 0);
      const s = await state("c1"); assert.equal(s.dirtySeq, s.doneSeq);
    });
    await check("la pausa de un mensaje anterior no se le aplica al mensaje siguiente, que entró sin ella: la corrida tardía del primero decide el segundo normalmente", async () => {
      await settle();
      await open("c2"); const a = await say("c2", "CUSTOMER", 57, PROMO, false); const b = await say("c2", "CUSTOMER", 58, HOURS, false);
      const extA = await extOf(a); await extOf(b);
      // El aviso del primero ya no deja visto nada: el último mensaje es otro.
      assert.equal(await hold("c2", extA), true);
      assert.notEqual((await state("c2")).lastTriggerMessageId, b);
      await runAfterMessage("ext-c2", production(), { labels: ["ia_pausa"], messageId: extA } as never);
      const t = await turns("c2");
      assert.equal(t.length, 1); assert.equal(t[0].triggerMessageId, b); assert.equal(t[0].status, "DECIDIDO");
      assert.notEqual(t[0].reason, "PAUSED"); assert.notEqual(t[0].checkReason, "PAUSED");
    });
    await check("una persona que solo figuraba en el mensaje pesa más que la conversación resuelta: queda registrada la persona, y cuando la conversación se abre el barrido no decide ese mensaje", async () => {
      await settle();
      await open("c3");
      await x(`UPDATE "Conversation" SET status = 'RESUELTA' WHERE id = 'c3'`);
      await x(`INSERT INTO "ConversationStateHistory" (id, "conversationId", "fromStatus", "toStatus", "changedAt") VALUES ('h-c3-1', 'c3', 'SIN_ASIGNAR', 'RESUELTA', $1::timestamp)`, iso(at(30)));
      const m = await say("c3", "CUSTOMER", 58, ORDER_TO_PICK, false); const ext = await extOf(m);
      assert.equal(await hold("c3", ext, "HUMAN_ASSIGNED"), true);
      const calls = tapped(async () => {});
      await runAfterMessage("ext-c3", production({ model: calls.model }), { human: true, messageId: ext } as never);
      let t = await turns("c3");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "HUMAN_ASSIGNED"); assert.equal(t[0].text, null);
      // Llega la apertura (la base sigue sin el asignado): el mensaje que reabrió no se decide de nuevo.
      await x(`INSERT INTO "ConversationStateHistory" (id, "conversationId", "fromStatus", "toStatus", "changedAt") VALUES ('h-c3-2', 'c3', 'RESUELTA', 'SIN_ASIGNAR', $1::timestamp)`, iso(at(59)));
      await x(`UPDATE "Conversation" SET status = 'SIN_ASIGNAR' WHERE id = 'c3'`);
      assert.equal(await noteAgentWork(db, { mode: "sombra", work: "reopening", externalConversationId: "ext-c3", inboxId: null }), true);
      await sweep(production({ model: calls.model }), { limit: 10 });
      assert.equal(calls.out.calls, 0);
      t = await turns("c3");
      assert.equal(t.length, 1); assert.equal(t[0].checkReason, "HUMAN_ASSIGNED");
    });
    await check("un mensaje decidido con la conversación resuelta que después llega de nuevo con la pausa: aunque la corrida de ese reenvío no llegue, la apertura no lo decide", async () => {
      await settle();
      await open("c3b");
      await x(`UPDATE "Conversation" SET status = 'RESUELTA' WHERE id = 'c3b'`);
      await x(`INSERT INTO "ConversationStateHistory" (id, "conversationId", "fromStatus", "toStatus", "changedAt") VALUES ('h-c3b-1', 'c3b', 'SIN_ASIGNAR', 'RESUELTA', $1::timestamp)`, iso(at(30)));
      const m = await say("c3b", "CUSTOMER", 58, PROMO); const ext = await extOf(m);
      await runAfterMessage("ext-c3b", production());
      let t = await turns("c3b");
      assert.equal(t.length, 1); assert.equal(t[0].reason, "RESOLVED");
      // El mismo mensaje llega de nuevo, ahora con la pausa. Solo queda su aviso: la corrida inmediata no llegó.
      assert.equal(await hold("c3b", ext), true);
      await x(`INSERT INTO "ConversationStateHistory" (id, "conversationId", "fromStatus", "toStatus", "changedAt") VALUES ('h-c3b-2', 'c3b', 'RESUELTA', 'SIN_ASIGNAR', $1::timestamp)`, iso(at(59)));
      await x(`UPDATE "Conversation" SET status = 'SIN_ASIGNAR' WHERE id = 'c3b'`);
      assert.equal(await noteAgentWork(db, { mode: "sombra", work: "reopening", externalConversationId: "ext-c3b", inboxId: null }), true);
      const calls = tapped(async () => {});
      await sweep(production({ model: calls.model }), { limit: 10 });
      assert.equal(calls.out.calls, 0);
      t = await turns("c3b");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "PAUSED"); assert.equal(t[0].reason, null); assert.equal(t[0].text, null);
    });
    await check("con una persona que solo figuraba en el mensaje tampoco se arma una respuesta que no necesita al modelo (un saludo)", async () => {
      await settle();
      await open("c4"); const m = await say("c4", "CUSTOMER", 58, "Hola", false); const ext = await extOf(m);
      // Sin la persona, ese saludo se contesta por regla: si no, esta prueba no prueba nada.
      await open("c4b"); await say("c4b", "CUSTOMER", 58, "Hola");
      await runAfterMessage("ext-c4b", production());
      assert.ok((await turns("c4b"))[0].text, "el saludo libre tiene texto");
      assert.equal(await hold("c4", ext, "HUMAN_ASSIGNED"), true);
      await runAfterMessage("ext-c4", production(), { human: true, messageId: ext } as never);
      const t = await turns("c4");
      assert.equal(t.length, 1); assert.equal(t[0].text, null); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "HUMAN_ASSIGNED");
    });
    await check("un aviso que no anotó nada no saca la marca: la reapertura de una conversación que el agente no conocía deja la marca del primer mensaje para el barrido", async () => {
      await settle();
      await open("c5"); const m = await say("c5", "CUSTOMER", 58, HOURS, false);
      await event("ev-c5", "c5", await extOf(m), MARK);
      assert.equal(await lost.noteEventWork(db, { mode: "sombra", work: "reopening", externalConversationId: "ext-c5", inboxId: null, held: null }), false);
      assert.notEqual(await payloadOf("ev-c5"), "null");
      const r = await sweep(production(), { limit: 10 }) as unknown as { recovered: number };
      assert.equal(r.recovered, 1);
      const t = await turns("c5");
      assert.equal(t.length, 1); assert.equal(t[0].triggerMessageId, m);
      assert.equal(await payloadOf("ev-c5"), "null");
    });
    await check("un aviso saca solo las marcas que leyó: la de un mensaje que terminó de procesarse en el medio queda", async () => {
      await settle();
      await open("c6"); const a = await say("c6", "CUSTOMER", 57, HOURS, false); const b = await say("c6", "CUSTOMER", 58, PROMO, false);
      await event("ev-c6a", "c6", await extOf(a), MARK);
      const extB = await extOf(b);
      let landed = false;
      const racing = viaTx((base) => ({
        $queryRawUnsafe: async (sql: string, ...p: unknown[]) => {
          const rows = await base.$queryRawUnsafe(sql, ...p);
          // Justo después de que el aviso tomó las marcas, termina de procesarse el mensaje siguiente, que traía la pausa.
          if (!landed && /FROM "WebhookEvent"/.test(sql)) { landed = true; await event("ev-c6b", "c6", extB, { ...MARK, paused: true }, "0 minutes"); }
          return rows;
        },
        $executeRawUnsafe: (sql: string, ...p: unknown[]) => base.$executeRawUnsafe(sql, ...p),
      }));
      assert.equal(await lost.noteEventWork(racing as never, { mode: "sombra", work: "message", externalConversationId: "ext-c6", inboxId: "53", held: null }), true);
      assert.ok(landed);
      assert.equal(await payloadOf("ev-c6a"), "null");
      assert.notEqual(await payloadOf("ev-c6b"), "null");
      // Y esa marca, con su pausa, frena: el barrido la recupera y no llama al modelo.
      const calls = tapped(async () => {});
      await sweep(production({ model: calls.model }), { limit: 10 });
      assert.equal(calls.out.calls, 0);
      assert.equal(await payloadOf("ev-c6b"), "null");
    });
    await check("en el barrido, una marca dentro del plazo cuyo aviso no quedó anotado no se saca", async () => {
      await settle();
      // La conversación de ese evento no está: el aviso no anota nada (devuelve que no), y la marca queda hasta que venza.
      await event("ev-c7", "c7-no-existe", "e-c7", MARK);
      const r = await sweep(production(), { limit: 10 }) as unknown as { recovered: number };
      assert.equal(r.recovered, 0);
      assert.notEqual(await payloadOf("ev-c7"), "null");
      await x(`DELETE FROM "WebhookEvent" WHERE id = 'ev-c7'`);
    });
    await check("un lote lleno de marcas que no se pueden anotar no tapa a las que vienen detrás: la siguiente se recupera en la misma pasada", async () => {
      await settle();
      const { recoverLostNotes: recover } = await import("./lost-notes");
      // Tres marcas más viejas de conversaciones que no están (no se pueden anotar) y, detrás, la de un mensaje que sí.
      for (const i of [1, 2, 3]) await event(`ev-lt${i}`, `lt-no-existe-${i}`, `e-lt${i}`, MARK, `${10 - i} minutes`);
      await open("lt"); const m = await say("lt", "CUSTOMER", 58, PROMO, false);
      await event("ev-lt", "lt", await extOf(m), MARK, "1 minute");
      const waiting = async () => { const s = await state("lt"); return s !== undefined && s.dirtySeq > s.doneSeq; };
      try {
        assert.equal(await waiting(), false);
        const r = await recover(db, { maxAgeMinutes: 120, limit: 2 });
        assert.equal(r.noted, 1);
        assert.equal(await payloadOf("ev-lt"), "null");
        assert.equal(await waiting(), true);
        // Las que no se pudieron anotar siguen con su marca, para la pasada siguiente.
        for (const i of [1, 2, 3]) assert.notEqual(await payloadOf(`ev-lt${i}`), "null");
      } finally {
        // Pase lo que pase: estas marcas no pueden quedar para las comprobaciones que siguen.
        await x(`DELETE FROM "WebhookEvent" WHERE id LIKE 'ev-lt%'`);
        await settle();
      }
    });
    await check("con la variable del servidor apagada el barrido no mira los eventos: apagado, ni una consulta más que antes", async () => {
      const asked: string[] = [];
      const spy = viaTx((base) => ({
        $queryRawUnsafe: (sql: string, ...p: unknown[]) => { asked.push(sql); return base.$queryRawUnsafe(sql, ...p); },
        $executeRawUnsafe: (sql: string, ...p: unknown[]) => { asked.push(sql); return base.$executeRawUnsafe(sql, ...p); }
      })) as unknown as RuntimeRoot;
      const r = await sweep(production({ db: spy, env: { ...ON, AGENT_RUNTIME_MODE: "apagado" } }), { limit: 10 }) as unknown as { mode: string };
      assert.equal(r.mode, "apagado");
      assert.ok(asked.length > 0, "el barrido sigue vaciando el texto vencido");
      assert.equal(asked.filter((sql) => /"WebhookEvent"/.test(sql)).length, 0);
    });
    await check("mientras la marca de un mensaje con pausa sigue pendiente (su aviso falló y el barrido no pudo recuperarla), nadie decide esa conversación llamando al modelo", async () => {
      await settle();
      await open("c8"); await say("c8", "CUSTOMER", 50, HOURS);
      await runAfterMessage("ext-c8", production());
      assert.equal((await turns("c8")).length, 1);
      const b = await say("c8", "CUSTOMER", 58, PROMO, false);
      await x(`UPDATE "ConversationMessage" SET "createdAt" = timezone('utc', now()) - interval '1 minute' WHERE id = $1`, b);
      await event("ev-c8", "c8", await extOf(b), { ...MARK, paused: true });
      // El barrido no puede leer las marcas (falla esa consulta), pero encuentra el mensaje por la conversación, que ya conocía.
      const blind = viaTx((base) => ({
        $queryRawUnsafe: (sql: string, ...p: unknown[]) => (/AS fresh/.test(sql) ? Promise.reject(new Error("la base no respondió")) : base.$queryRawUnsafe(sql, ...p)),
        $executeRawUnsafe: (sql: string, ...p: unknown[]) => base.$executeRawUnsafe(sql, ...p)
      })) as unknown as RuntimeRoot;
      const calls = tapped(async () => {});
      const r = await sweep(production({ db: blind, model: calls.model }), { limit: 10 }) as unknown as { recovered: number; ran: number };
      assert.equal(r.recovered, 0); assert.ok(r.ran >= 1, "el barrido tomó la conversación");
      assert.equal(calls.out.calls, 0);
      const t = await turns("c8");
      assert.equal(t.length, 2); assert.equal(t[1].triggerMessageId, b); assert.equal(t[1].status, "DESCARTADO"); assert.equal(t[1].checkReason, "PAUSED"); assert.equal(t[1].text, null);
      assert.notEqual(await payloadOf("ev-c8"), "null");
      await sweep(production({ model: calls.model }), { limit: 10 });
      assert.equal(calls.out.calls, 0);
      assert.equal(await payloadOf("ev-c8"), "null");
    });
    await check("un proceso está decidiendo y entra otro mensaje con la pausa, todavía sin procesar ni anotar: su llamada siguiente no sale", async () => {
      await settle();
      await open("c9"); await say("c9", "CUSTOMER", 57, PROMO);
      const cut = tapped(async (calls) => {
        if (calls !== 1) return;
        // El evento recién recibido: conserva su contenido para la ingesta, con la marca adentro.
        await event("ev-c9", "c9", "e-c9-otro", null, "0 minutes", "RECEIVED", { message: { body: "texto inventado" }, agentPending: { ...MARK, paused: true } });
      });
      const r = await runConversation("c9", workerFor("c9", production({ model: cut.model })));
      assert.equal(cut.out.calls, 1);
      assert.equal(r.ran && r.turns, 0);
      // La pausa vino con otro mensaje: este no se da por visto, queda pendiente. Cuando la base se pone al día, la pausa lo frena.
      assert.equal((await turns("c9")).length, 0);
      const st = await state("c9"); assert.ok(st.dirtySeq > st.doneSeq);
      await x(`DELETE FROM "WebhookEvent" WHERE id = 'ev-c9'`);
      await x(`UPDATE "Conversation" SET "externalLabels" = ARRAY['ia_pausa'] WHERE id = 'c9'`);
      await runConversation("c9", workerFor("c9", production({ model: cut.model })));
      assert.equal(cut.out.calls, 1);
      const t = await turns("c9");
      assert.equal(t.length, 1); assert.notEqual(t[0].action, "reply"); assert.equal(t[0].text, null);
    });
    await check("la marca más nueva es la que vale: una pausa de un mensaje anterior no frena si el mensaje siguiente entró sin ella", async () => {
      await settle();
      await open("c10"); const a = await say("c10", "CUSTOMER", 57, PROMO, false); const b = await say("c10", "CUSTOMER", 58, PROMO, false);
      await event("ev-c10a", "c10", await extOf(a), { ...MARK, paused: true }, "2 minutes");
      await event("ev-c10b", "c10", await extOf(b), MARK, "1 minute");
      const calls = tapped(async () => {});
      const r = await sweep(production({ model: calls.model }), { limit: 10 }) as unknown as { recovered: number };
      assert.equal(r.recovered, 2);
      assert.ok(calls.out.calls > 0, "el segundo mensaje, sin pausa, se decide");
      const t = await turns("c10");
      assert.equal(t.length, 1); assert.equal(t[0].triggerMessageId, b); assert.equal(t[0].status, "DECIDIDO");
    });
    // ── Segunda comprobación dirigida de Codex (19/12): la base atrasada respecto de lo ya recibido, las marcas y la segunda vuelta ──
    /** Un evento de esa conversación, de cualquier tipo, sin marca. */
    const eventOf = (id: string, conv: string, type: string, status: "RECEIVED" | "ERROR" | "PROCESSED" = "RECEIVED") => x(
      `INSERT INTO "WebhookEvent" (id, source, "eventType", "accountId", "externalConversationId", payload, status, attempts, "receivedAt")
       VALUES ($1, 'EMOZION', $2, 22, $3, '{"event":"inventado"}'::jsonb, $4::"WebhookEventStatus", 0, timezone('utc', now()))`, id, type, `ext-${conv}`, status);
    const queued = async (id: string) => { const s = await state(id); return s.dirtySeq > s.doneSeq; };
    await check("llegó un cambio de la conversación que la ingesta todavía no procesó: la base está atrasada y nadie decide; el trabajo queda anotado y se decide cuando la base se pone al día", async () => {
      await settle();
      await open("dc1"); const m = await say("dc1", "CUSTOMER", 58, PROMO);
      await eventOf("ev-dc1", "dc1", "conversation_updated");
      const calls = tapped(async () => {});
      const r = await runConversation("dc1", workerFor("dc1", production({ model: calls.model })));
      assert.equal(calls.out.calls, 0);
      assert.deepEqual(await turns("dc1"), []);
      assert.equal(await queued("dc1"), true);
      assert.equal(r.ran && r.behind, true);
      // Un evento que falló y todavía puede reintentarse también deja la base atrasada.
      await x(`UPDATE "WebhookEvent" SET status = 'ERROR' WHERE id = 'ev-dc1'`);
      const swept = await sweep(production({ model: calls.model }), { limit: 10 }) as unknown as { behind: number };
      assert.equal(calls.out.calls, 0);
      assert.equal(swept.behind, 1);
      assert.deepEqual(await turns("dc1"), []);
      // La ingesta lo procesó: ahora sí.
      await x(`UPDATE "WebhookEvent" SET status = 'PROCESSED', payload = 'null'::jsonb WHERE id = 'ev-dc1'`);
      await sweep(production({ model: calls.model }), { limit: 10 });
      assert.ok(calls.out.calls > 0);
      const t = await turns("dc1");
      assert.equal(t.length, 1); assert.equal(t[0].triggerMessageId, m); assert.equal(t[0].status, "DECIDIDO");
    });
    await check("un evento que la ingesta sí procesó y quedó marcado con error (los PAYLOAD_MISSING de producción) no deja la base atrasada; uno que falló de verdad y uno que está entrando sí", async () => {
      await settle();
      // Procesado y después degradado por otra ejecución: tiene su hora de procesado y ya no tiene contenido. La base está al día.
      await open("dc1p"); const m = await say("dc1p", "CUSTOMER", 58, PROMO);
      await eventOf("ev-dc1p", "dc1p", "conversation_updated", "ERROR");
      await x(`UPDATE "WebhookEvent" SET "processedAt" = timezone('utc', now()), payload = NULL, attempts = 2, error = 'processor.tx|ProcessError|PAYLOAD_MISSING|' WHERE id = 'ev-dc1p'`);
      const calls = tapped(async () => {});
      const r = await runConversation("dc1p", workerFor("dc1p", production({ model: calls.model })));
      assert.ok(r.ran && !r.behind);
      assert.ok(calls.out.calls > 0);
      const t = await turns("dc1p");
      assert.equal(t.length, 1); assert.equal(t[0].triggerMessageId, m);
      // Falló de verdad (nunca se procesó, sin contenido), o está entrando: la base sigue atrasada y nadie decide.
      for (const [conv, n, status] of [["dc1q", 58, "ERROR"], ["dc1r", 58, "RECEIVED"]] as const) {
        await open(conv); await say(conv, "CUSTOMER", n, PROMO);
        await eventOf(`ev-${conv}`, conv, "conversation_updated", status);
        if (status === "ERROR") await x(`UPDATE "WebhookEvent" SET payload = NULL, attempts = 1, error = 'processor.tx|ProcessError|PAYLOAD_MISSING|' WHERE id = $1`, `ev-${conv}`);
        const before = calls.out.calls;
        const held = await runConversation(conv, workerFor(conv, production({ model: calls.model })));
        assert.equal(held.ran && held.behind, true, status);
        assert.equal(calls.out.calls, before, status);
        assert.deepEqual(await turns(conv), [], status);
        // Para que no quede frenando lo que sigue.
        await x(`UPDATE "WebhookEvent" SET status = 'PROCESSED', "processedAt" = timezone('utc', now()), payload = NULL WHERE id = $1`, `ev-${conv}`);
      }
    });
    await check("un aviso de entrega sin procesar no atrasa nada: no trae nada que cambie una decisión", async () => {
      await settle();
      await open("dc1b"); await say("dc1b", "CUSTOMER", 58, PROMO);
      await eventOf("ev-dc1b", "dc1b", "message_updated");
      const calls = tapped(async () => {});
      await runConversation("dc1b", workerFor("dc1b", production({ model: calls.model })));
      assert.ok(calls.out.calls > 0);
      assert.equal((await turns("dc1b"))[0].status, "DECIDIDO");
    });
    await check("mientras se decide llega un cambio de la conversación y la ingesta lo procesa enseguida: la decisión espera un instante y sigue", async () => {
      await settle();
      await open("dc2"); await say("dc2", "CUSTOMER", 58, PROMO);
      const cut = tapped(async (calls) => {
        if (calls !== 1) return;
        await eventOf("ev-dc2", "dc2", "conversation_updated");
        setTimeout(() => { x(`UPDATE "WebhookEvent" SET status = 'PROCESSED', payload = 'null'::jsonb WHERE id = 'ev-dc2'`).then(() => {}, () => {}); }, 350);
      });
      await runConversation("dc2", workerFor("dc2", production({ model: cut.model })));
      assert.ok(cut.out.calls > 1, "la decisión siguió");
      const t = await turns("dc2");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DECIDIDO");
    });
    await check("mientras se decide llega un cambio de la conversación que la ingesta no llega a procesar: no sale ninguna llamada más, no queda nada guardado y el trabajo sigue anotado", async () => {
      await settle();
      await open("dc3"); await say("dc3", "CUSTOMER", 58, PROMO);
      const cut = tapped(async (calls) => { if (calls === 1) await eventOf("ev-dc3", "dc3", "conversation_updated"); });
      const r = await runConversation("dc3", workerFor("dc3", production({ model: cut.model })));
      assert.equal(cut.out.calls, 1);
      assert.deepEqual(await turns("dc3"), []);
      assert.equal(await queued("dc3"), true);
      assert.equal((await state("dc3")).leaseToken, null);
      assert.equal(r.ran && r.behind, true);
      await x(`DELETE FROM "WebhookEvent" WHERE id = 'ev-dc3'`);
    });
    await check("mientras se decide llega de nuevo ese mensaje con la pausa y, detrás, otro evento sin ella: la marca más nueva no tapa la pausa, y no sale ninguna llamada más", async () => {
      await settle();
      await open("dc4"); const a = await say("dc4", "CUSTOMER", 58, PROMO); const extA = await extOf(a);
      const cut = tapped(async (calls) => {
        if (calls !== 1) return;
        // El de la pausa entra un instante antes, a propósito: con la misma hora de recepción el orden entre los dos
        // lo define el id, y la prueba daba un resultado u otro (los dos frenan) según el reloj de la base.
        await event("ev-n4a", "dc4", extA, { ...MARK, paused: true }, "1 second");
        await event("ev-dc4b", "dc4", "e-dc4-otro", MARK, "0 minutes");
      });
      await runConversation("dc4", workerFor("dc4", production({ model: cut.model })));
      assert.equal(cut.out.calls, 1);
      assert.deepEqual(await turns("dc4"), []);
      // El barrido recupera los dos avisos: el de la pausa deja ese mensaje como visto, y no se decide.
      await sweep(production({ model: cut.model }), { limit: 10 });
      assert.equal(cut.out.calls, 1);
      assert.equal((await turns("dc4")).filter((t) => t.status === "DECIDIDO").length, 0);
      assert.equal(await queued("dc4"), false);
      assert.equal(await payloadOf("ev-n4a"), "null"); assert.equal(await payloadOf("ev-dc4b"), "null");
    });
    await check("la marca con la pausa del mensaje que se decidiría frena aunque detrás haya muchas marcas sin ella", async () => {
      await settle();
      await open("dc5"); const a = await say("dc5", "CUSTOMER", 58, PROMO); const extA = await extOf(a);
      await event("ev-dc5-0", "dc5", extA, { ...MARK, paused: true }, "2 minutes");
      for (let i = 1; i <= 21; i++) await event(`ev-dc5-${i}`, "dc5", `e-dc5-otro-${i}`, MARK, "1 minute");
      const calls = tapped(async () => {});
      await runConversation("dc5", workerFor("dc5", production({ model: calls.model })));
      assert.equal(calls.out.calls, 0);
      const t = await turns("dc5");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "PAUSED"); assert.equal(t[0].text, null);
      await x(`DELETE FROM "WebhookEvent" WHERE id LIKE 'ev-dc5-%'`);
    });
    await check("mientras se decide entra otro mensaje con una persona que solo figura en su evento: la segunda vuelta tampoco lo decide, ni con una respuesta que no necesita al modelo", async () => {
      await settle();
      // Después de un saludo entra un reclamo: la segunda vuelta se decide por regla, sin llamar al modelo, así que no pasa por el control de antes de cada salida.
      const twice = async (id: string, marker: Record<string, unknown> | null) => {
        await open(id); await say(id, "CUSTOMER", 57, "Hola");
        let entered: string | null = null;
        let before = -1;
        const tap = tapped(async () => {});
        const w: WorkerDeps = { ...workerFor(id, production({ model: tap.model })), afterDecide: async () => {
          if (entered !== null) return;
          // El mensaje ya está en la base; su aviso todavía no quedó anotado.
          entered = await say(id, "CUSTOMER", 58, "Quiero hacer un reclamo", false);
          before = tap.out.calls;
          if (marker !== null) await event(`ev-${id}`, id, await extOf(entered), marker, "0 minutes");
        } };
        await runConversation(id, w);
        const t = await turns(id);
        return { entered, t, last: t[t.length - 1], after: tap.out.calls - before };
      };
      // Sin nada en el evento, el segundo mensaje queda decidido, con su texto y sin ninguna llamada: si no, esta prueba no prueba nada.
      const free = await twice("dc6c", null);
      assert.equal(free.after, 0, "la segunda vuelta no llama al modelo");
      assert.equal(free.last.triggerMessageId, free.entered); assert.equal(free.last.status, "DECIDIDO"); assert.ok(free.last.text, "la decisión por regla tiene texto");
      const held = await twice("dc6", { ...MARK, human: true });
      assert.equal(held.after, 0);
      assert.ok(held.t.every((r) => r.text === null), "no queda ningún texto");
      assert.equal(held.last.triggerMessageId, held.entered); assert.equal(held.last.status, "DESCARTADO"); assert.equal(held.last.checkReason, "HUMAN_ASSIGNED");
      await x(`DELETE FROM "WebhookEvent" WHERE id = 'ev-dc6'`);
    });
    await check("una respuesta que no necesita al modelo tampoco se guarda si, mientras se armaba, llegó un cambio de la conversación que la ingesta todavía no procesó", async () => {
      await settle();
      // Sin ese evento, el saludo queda guardado con su texto: si no, esta prueba no prueba nada.
      await open("dc6b"); await say("dc6b", "CUSTOMER", 58, "Hola");
      let landed = false;
      const w: WorkerDeps = { ...workerFor("dc6b", production()), afterDecide: async () => { if (!landed) { landed = true; await eventOf("ev-dc6b", "dc6b", "conversation_updated"); } } };
      const r = await runConversation("dc6b", w);
      assert.ok(landed);
      assert.deepEqual(await turns("dc6b"), []);
      assert.equal(await queued("dc6b"), true);
      assert.equal(r.ran && r.behind, true);
      await x(`UPDATE "WebhookEvent" SET status = 'PROCESSED', payload = 'null'::jsonb WHERE id = 'ev-dc6b'`);
      await runConversation("dc6b", workerFor("dc6b", production()));
      const t = await turns("dc6b");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DECIDIDO"); assert.ok(t[0].text, "el saludo tiene texto");
    });
    await check("mientras se espera a que la base se ponga al día, la ingesta aplica la pausa del operador: la foto de antes ya no vale, y esa respuesta no se guarda", async () => {
      await settle();
      await open("dc6p"); await say("dc6p", "CUSTOMER", 58, "Hola");
      let landed = false;
      const w: WorkerDeps = { ...workerFor("dc6p", production()), afterDecide: async () => {
        if (landed) return; landed = true;
        // Llega el cambio de la conversación (todavía sin procesar). Un instante después la ingesta lo procesa: aplica la pausa.
        await eventOf("ev-dc6p", "dc6p", "conversation_updated");
        setTimeout(() => {
          x(`UPDATE "Conversation" SET "externalLabels" = ARRAY['ia_pausa'] WHERE id = 'dc6p'`)
            .then(() => x(`UPDATE "WebhookEvent" SET status = 'PROCESSED', payload = 'null'::jsonb WHERE id = 'ev-dc6p'`)).then(() => {}, () => {});
        }, 350);
      } };
      await runConversation("dc6p", w);
      assert.ok(landed);
      const t = await turns("dc6p");
      // El saludo decidido con la conversación sin pausa no quedó como decisión: quedó descartado, con el motivo.
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkAction, "discard"); assert.equal(t[0].checkReason, "PAUSED");
    });
    await check("mientras se arma la respuesta, la ingesta recibe y procesa entera la pausa del operador (la base nunca figura atrasada): tampoco se guarda", async () => {
      await settle();
      await open("dc6d"); await say("dc6d", "CUSTOMER", 58, "Hola");
      // La pausa queda aplicada justo antes del último control de lo ya recibido: ese control no ve ningún evento pendiente.
      let armed = false, landed = false;
      const paused = viaTx((base) => ({
        $queryRawUnsafe: async (sql: string, ...p: unknown[]) => {
          if (armed && !landed && /jsonb_agg\(jsonb_build_object\('message'/.test(sql)) { landed = true; await x(`UPDATE "Conversation" SET "externalLabels" = ARRAY['ia_pausa'] WHERE id = 'dc6d'`); }
          return base.$queryRawUnsafe(sql, ...p);
        },
        $executeRawUnsafe: (sql: string, ...p: unknown[]) => base.$executeRawUnsafe(sql, ...p)
      }));
      await runConversation("dc6d", { ...workerFor("dc6d", production({ db: paused })), afterDecide: async () => { armed = true; } });
      assert.ok(landed, "la pausa entró antes del último control");
      const t = await turns("dc6d");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkAction, "discard"); assert.equal(t[0].checkReason, "PAUSED");
    });
    await check("una decisión que se posterga porque la base estaba atrasada no gasta un intento: después de tres postergaciones, el mensaje se decide igual", async () => {
      await settle();
      await open("dc6e"); const m = await say("dc6e", "CUSTOMER", 58, "Hola");
      for (let i = 1; i <= 3; i++) {
        let landed = false;
        const w: WorkerDeps = { ...workerFor("dc6e", production()), afterDecide: async () => { if (!landed) { landed = true; await eventOf(`ev-dc6e-${i}`, "dc6e", "conversation_updated"); } } };
        const r = await runConversation("dc6e", w);
        assert.ok(landed); assert.equal(r.ran && r.behind, true, `postergación ${i}`);
        assert.deepEqual(await turns("dc6e"), []);
        // La ingesta lo procesa (no cambió nada de la conversación): la próxima corrida arranca con la base al día.
        await x(`UPDATE "WebhookEvent" SET status = 'PROCESSED', payload = 'null'::jsonb WHERE id = $1`, `ev-dc6e-${i}`);
      }
      // En cada una salió una llamada al modelo: quedó anotada en el consumo, y no como intento fallido.
      assert.equal((await q<{ n: number }>(`SELECT count(*)::int AS n FROM "AgentModelCall" WHERE "conversationId" = 'dc6e'`))[0].n, 3);
      assert.equal((await state("dc6e")).failures, 0);
      await runConversation("dc6e", workerFor("dc6e", production()));
      const t = await turns("dc6e");
      assert.equal(t.length, 1); assert.equal(t[0].triggerMessageId, m); assert.equal(t[0].status, "DECIDIDO"); assert.ok(t[0].text);
    });
    await check("un mensaje saliente sin remitente identificable no cuenta como que contestó una persona: el agente calla por autor desconocido; con el remitente de un operador, calla porque escribió una persona", async () => {
      await settle();
      await open("dc6u"); await say("dc6u", "CUSTOMER", 56, "¿Cada cuánto le doy el jarabe?", false);
      const orphan = await say("dc6u", "OPERATOR", 57, "Mensaje automático");
      await say("dc6u", "CUSTOMER", 58, PROMO);
      await runConversation("dc6u", workerFor("dc6u", production()));
      const t = await turns("dc6u");
      assert.equal(t.length, 1); assert.equal(t[0].reason, "UNKNOWN_PARTY"); assert.equal(t[0].text, null);
      // El mismo mensaje con el remitente de Emozion de un operador: es de una persona.
      await open("dc6v"); await say("dc6v", "CUSTOMER", 56, "¿Cada cuánto le doy el jarabe?", false);
      const human = await say("dc6v", "OPERATOR", 57, "Ya te contesto");
      await x(`UPDATE "ConversationMessage" SET "externalSenderId" = '165' WHERE id = $1`, human);
      await say("dc6v", "CUSTOMER", 58, PROMO);
      await runConversation("dc6v", workerFor("dc6v", production()));
      assert.equal((await turns("dc6v"))[0].reason, "HUMAN_WROTE");
      assert.ok(orphan !== human);
    });
    await check("se perdió el aviso de un mensaje con texto y pausa, y detrás entra uno vacío sin ella: el aviso del segundo no borra la pausa del primero", async () => {
      await settle();
      await open("dc7"); const a = await say("dc7", "CUSTOMER", 57, PROMO, false); const b = await say("dc7", "CUSTOMER", 58, "", false);
      await event("ev-n7a", "dc7", await extOf(a), { ...MARK, paused: true }, "2 minutes");
      await event("ev-dc7b", "dc7", await extOf(b), MARK, "1 minute");
      assert.equal(await lost.noteEventWork(db as never, { mode: "sombra", work: "message", externalConversationId: "ext-dc7", inboxId: "53", held: null }), true);
      assert.equal((await state("dc7")).lastTriggerMessageId, a);
      const calls = tapped(async () => {});
      await sweep(production({ model: calls.model }), { limit: 10 });
      assert.equal(calls.out.calls, 0);
      assert.equal(await payloadOf("ev-n7a"), "null"); assert.equal(await payloadOf("ev-dc7b"), "null");
    });
    await check("ese mensaje se está guardando como decidido con la conversación resuelta justo cuando llega de nuevo con la pausa: la anulación espera a que quede guardado", async () => {
      await settle();
      await open("dc8"); const m = await say("dc8", "CUSTOMER", 58, PROMO); const ext = await extOf(m);
      const token = "permiso-dc8";
      const claimed = await claim(root, "dc8", token, 60_000);
      assert.ok(claimed);
      let saved!: () => void; const reached = new Promise<void>((r) => { saved = r; });
      let commit!: () => void; const gate = new Promise<void>((r) => { commit = r; });
      // Quien guarda la decisión tarda en confirmar: la fila de estado queda tomada mientras tanto.
      const slow = {
        $queryRawUnsafe: (sql: string, ...p: unknown[]) => db.$queryRawUnsafe(sql, ...p),
        $executeRawUnsafe: (sql: string, ...p: unknown[]) => db.$executeRawUnsafe(sql, ...p),
        $transaction: (fn: Parameters<RuntimeRoot["$transaction"]>[0]) => root.$transaction(async (tx) => { const out = await fn(tx); saved(); await gate; return out; }),
      } as unknown as RuntimeRoot;
      const resolved = {
        id: "t-dc8", triggerMessageId: m, segmentStartAt: null, mode: "sombra", status: "DECIDIDO", action: "silent", reason: "RESOLVED", gate: null, topic: null, template: null, needsHuman: false, priority: false,
        text: null, note: null, decision: null, checkAction: "keep", checkReason: null, redecided: null, agentVersion: "prueba", knowledgeVersion: null, config: null, failure: null, ms: 1,
      };
      const finishing = finishTurn(slow, { conversationId: "dc8", token, seq: claimed.dirtySeq, stored: null, segmentStartAt: null, turn: resolved as never });
      await reached;
      const holding = hold("dc8", ext);
      await new Promise((r) => setTimeout(r, 300));
      commit();
      await finishing;
      assert.equal(await holding, true);
      const t = await turns("dc8");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "PAUSED"); assert.equal(t[0].reason, null);
    });
    await check("mientras se decide la conversación pasa a tener un asignado del que no se sabe el tipo: no se supone que es un bot, y no sale ninguna llamada más", async () => {
      await settle();
      await open("dc9"); await say("dc9", "CUSTOMER", 58, PROMO);
      const cut = tapped(async (calls) => { if (calls === 1) await x(`UPDATE "Conversation" SET "externalAssigneeId" = '901', "externalAssigneeType" = NULL WHERE id = 'dc9'`); });
      await runConversation("dc9", workerFor("dc9", production({ model: cut.model })));
      assert.equal(cut.out.calls, 1);
      const t = await turns("dc9");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "HUMAN_ASSIGNED"); assert.equal(t[0].text, null);
    });
    await check("la hora de entrada de un mensaje no la da un evento que se ignoró (otra cuenta con los mismos identificadores)", async () => {
      await open("dc10"); const m = await say("dc10", "CUSTOMER", 58, PROMO, false); const ext = await extOf(m);
      await x(`INSERT INTO "WebhookEvent" (id, source, "eventType", "accountId", "externalConversationId", "externalMessageId", status, attempts, "receivedAt")
               VALUES ('ev-n10x', 'EMOZION', 'message_created', 99, 'ext-dc10', $1, 'IGNORED', 0, $2::timestamp)`, ext, iso(at(-2000)));
      assert.equal((await enteredAt(db, m))?.getTime(), at(58).getTime());
    });
    await check("un mensaje que entró a la plataforma antes de la configuración vigente no se decide con ella, aunque la ingesta lo haya guardado después", async () => {
      await settle();
      const received = (id: string, conv: string, ext: string, when: Date) => x(
        `INSERT INTO "WebhookEvent" (id, source, "eventType", "accountId", "externalConversationId", "externalMessageId", payload, status, attempts, "receivedAt", "processedAt")
         VALUES ($1, 'EMOZION', 'message_created', 22, $2, $3, 'null'::jsonb, 'PROCESSED', 2, $4::timestamp, timezone('utc', now()))`, id, `ext-${conv}`, ext, iso(when));
      // La fila del mensaje se creó después de la configuración; el evento se había recibido antes (quedó pendiente y se reintentó).
      await open("c11"); const m = await say("c11", "CUSTOMER", 58, PROMO); await received("ev-c11", "c11", await extOf(m), at(-2000));
      const calls = tapped(async () => {});
      await runAfterMessage("ext-c11", production({ model: calls.model }));
      assert.equal(calls.out.calls, 0);
      let t = await turns("c11");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "STALE");
      // Recibido después de la configuración: se decide.
      await open("c12"); const o = await say("c12", "CUSTOMER", 58, PROMO); await received("ev-c12", "c12", await extOf(o), at(57));
      await runAfterMessage("ext-c12", production({ model: calls.model }));
      assert.ok(calls.out.calls > 0);
      t = await turns("c12");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DECIDIDO");
    });
    await check("Dirección apaga el agente justo después de decidir: lo decidido no queda guardado, ni su texto", async () => {
      await settle();
      await open("c13"); await say("c13", "CUSTOMER", 58, HOURS);
      const w = { ...(workerFor("c13", production()) as WorkerDeps), afterDecide: async () => { await saveCfg(db, { ...shadowConfig(), mode: "apagado" }, "u-1"); } };
      await runConversation("c13", w);
      const t = await q<{ status: string; checkReason: string | null; text: string | null; decision: unknown; note: string | null }>(`SELECT status, "checkReason", text, decision, note FROM "AgentTurn" WHERE "conversationId" = 'c13'`);
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "SWITCHED_OFF");
      assert.equal(t[0].text, null); assert.equal(t[0].decision, null); assert.equal(t[0].note, null);
      await saveCfg(db, shadowConfig({ dailyCapMicroUsd: 50_000_000 }), "u-1");
    });
    await check("Dirección guarda otra versión entre la revalidación y el guardado de la decisión: no queda como decidida con la versión anterior, ni su texto", async () => {
      await settle();
      await open("c14"); await say("c14", "CUSTOMER", 58, HOURS);
      let saved = false;
      const late = {
        $queryRawUnsafe: (sql: string, ...p: unknown[]) => db.$queryRawUnsafe(sql, ...p),
        $executeRawUnsafe: (sql: string, ...p: unknown[]) => db.$executeRawUnsafe(sql, ...p),
        // Lo primero que hace el trabajador en una transacción es guardar la decisión.
        $transaction: async (fn: Parameters<RuntimeRoot["$transaction"]>[0]) => { if (!saved) { saved = true; await saveCfg(db, shadowConfig({ dailyCapMicroUsd: 49_000_000 }), "u-1"); } return root.$transaction(fn); },
      } as unknown as RuntimeRoot;
      await runConversation("c14", workerFor("c14", production({ db: late })));
      assert.ok(saved);
      const t = await q<{ status: string; checkReason: string | null; text: string | null; decision: unknown }>(`SELECT status, "checkReason", text, decision FROM "AgentTurn" WHERE "conversationId" = 'c14'`);
      assert.equal(t.length, 1); assert.equal(t[0].status, "DESCARTADO"); assert.equal(t[0].checkReason, "STALE"); assert.equal(t[0].text, null); assert.equal(t[0].decision, null);
      await saveCfg(db, shadowConfig({ dailyCapMicroUsd: 50_000_000 }), "u-1");
    });
    await check("una llamada que no se pudo anotar en el consumo queda contada aunque a ese proceso le saquen el permiso antes de guardar", async () => {
      await settle();
      await open("c15"); await say("c15", "CUSTOMER", 57, PROMO);
      const before = await loadRuntimeSpend(db, new Date());
      const cut = tapped(async (calls) => {
        if (calls !== 1) return;
        const m2 = await say("c15", "CUSTOMER", 58, "¿y con débito?", false);
        assert.equal(await hold("c15", await extOf(m2)), true);
      });
      const r = await runConversation("c15", workerFor("c15", production({ model: cut.model, recorder: () => async () => { throw new Error("no se pudo anotar"); } })));
      assert.equal(cut.out.calls, 1);
      assert.equal(r.ran && r.lostLease, true);
      const after = await loadRuntimeSpend(db, new Date());
      assert.equal(after.unpricedCalls, before.unpricedCalls + 1);
      assert.equal((await turns("c15")).filter((t) => t.text !== null).length, 0);
      await saveCfg(db, shadowConfig(), "u-1");
    });
    await check("Dirección guarda otra configuración mientras se decide: la decisión tomada con la anterior no vale y no queda su texto", async () => {
      // Con margen de sobra en el tope: lo que se prueba acá no es el tope.
      const roomy = (over: Record<string, unknown> = {}) => shadowConfig({ dailyCapMicroUsd: 50_000_000, ...over });
      await saveCfg(db, roomy(), "u-1");
      await fresh("wp", 58);
      let saved = false;
      await runConversation("wp", { ...workerFor("wp", production()), afterDecide: async () => { if (saved) return; saved = true; await saveCfg(db, roomy({ retentionDays: 6 }), "u-1"); } });
      const t = await turns("wp");
      assert.equal(saved, true);
      assert.equal(t.length, 1); assert.equal(`${t[0].status} ${t[0].checkReason}`, "DESCARTADO STALE"); assert.equal(t[0].text, null);
      const s = await state("wp"); assert.equal(s.dirtySeq, s.doneSeq);
      await saveCfg(db, shadowConfig(), "u-1");
    });
    await check("la configuración cambia justo antes de decidir de nuevo: el mensaje, que entró antes de la nueva, no se decide con ella", async () => {
      await saveCfg(db, shadowConfig({ dailyCapMicroUsd: 50_000_000 }), "u-1");
      await fresh("wq", 58);
      const w = workerFor("wq", production());
      const sent = () => n(`SELECT count(*) AS n FROM "AgentModelCall" WHERE "conversationId" = 'wq'`);
      let asked = 0, added = false, atCheck = -1;
      await runConversation("wq", {
        ...w,
        // Las preguntas por el contexto: al entrar, al decidir, al revalidar y, la cuarta, al decidir de nuevo.
        context: async () => {
          if (++asked === 4) {
            const number = await saveConfig(db, shadowConfig({ dailyCapMicroUsd: 50_000_000, retentionDays: 6 }), "u-1");
            await x(`UPDATE "AgentRuntimeConfig" SET "createdAt" = $1::timestamp WHERE number = $2`, iso(at(61)), number);
          }
          return w.context();
        },
        afterDecide: async () => { if (added) return; added = true; atCheck = await sent(); await say("wq", "CUSTOMER", 59, "¿y la Inventada B?"); },
      });
      assert.ok(asked >= 4, `preguntas por el contexto: ${asked}`); assert.ok(atCheck > 0, "la primera decisión llamó al modelo");
      const t = await turns("wq");
      assert.equal(t.length, 1); assert.equal(`${t[0].status} ${t[0].checkReason}`, "DESCARTADO STALE");
      assert.equal(await sent(), atCheck);
      await x(`UPDATE "AgentConversationState" SET "doneSeq" = "dirtySeq" WHERE "conversationId" = 'wq'`);
      await saveCfg(db, shadowConfig(), "u-1");
    });
    await check("una llamada que no se pudo anotar y hay que decidir de nuevo: en ese turno no sale otra, y la que salió ya cuenta contra el tope para lo que sigue", async () => {
      // El tope justo para una decisión más: después de una llamada sin anotar, que cuenta por su máximo, no entra otra.
      const spent = runtimeBudget(await loadRuntimeSpend(db, clock), 0).spentMicroUsd;
      await saveCfg(db, shadowConfig({ dailyCapMicroUsd: spent + worstTurnMicroUsd() }), "u-1");
      await open("wr"); const first = await say("wr", "CUSTOMER", 58, PROMO);
      const calls = tapped(async () => {});
      let added = false, second = "";
      await runConversation("wr", {
        ...workerFor("wr", production({ model: calls.model, recorder: () => async () => { throw new Error("sin base"); } })),
        afterDecide: async () => { if (added) return; added = true; second = await say("wr", "CUSTOMER", 59, "¿y con débito?"); },
      });
      assert.equal(calls.out.calls, 1);
      const t = await q<{ triggerMessageId: string; status: string; checkReason: string | null; unrecordedCalls: number }>(`SELECT "triggerMessageId", status, "checkReason", "unrecordedCalls" FROM "AgentTurn" WHERE "conversationId" = 'wr' ORDER BY "createdAt", id`);
      assert.deepEqual(t.map((r) => [r.triggerMessageId, r.status, r.checkReason, r.unrecordedCalls]), [[first, "DESCARTADO", "UNRECORDED", 1], [second, "DESCARTADO", "BUDGET", 0]]);
      await saveCfg(db, shadowConfig(), "u-1");
    });
    await check("una llamada al modelo que no se pudo registrar igual cuenta contra el tope del día, por su máximo, y la siguiente no sale", async () => {
      // Con margen de sobra en el tope: lo que se prueba acá no es el tope, es qué queda anotado.
      await saveCfg(db, shadowConfig({ dailyCapMicroUsd: 50_000_000 }), "u-1");
      await open("q8"); await say("q8", "CUSTOMER", 58, PROMO);
      const before = await loadRuntimeSpend(db, new Date());
      const calls = tapped(async () => {});
      // El registro de consumo no responde: la llamada salió, se pagó, y no quedó anotada en ningún lado.
      await runConversation("q8", workerFor("q8", production({ model: calls.model, recorder: () => async () => { throw new Error("sin base"); } })));
      assert.equal(calls.out.calls, 1);
      const t = await q<{ status: string; unrecordedCalls: number }>(`SELECT status, "unrecordedCalls" FROM "AgentTurn" WHERE "conversationId" = 'q8'`);
      assert.equal(t.length, 1); assert.equal(t[0].unrecordedCalls, 1);
      const after = await loadRuntimeSpend(db, new Date());
      assert.equal(after.pricedMicroUsd, before.pricedMicroUsd); assert.equal(after.unpricedCalls, before.unpricedCalls + 1);
      await saveCfg(db, shadowConfig(), "u-1");
    });
    await check("el servicio de mapas tampoco recibe nada si la prueba dejó de valer o el agente se apagó", async () => {
      await saveCfg(db, shadowConfig({ geo: { ...DEFAULT_RUNTIME_CONFIG.geo, sombra: { nearness: true, zone: true, fare: true } } }), "u-1");
      let located = 0, ok = true;
      const inner = { locate: async () => { located++; return { ok: false as const, reason: "not_found" as const }; }, drivingKm: async () => { located++; return 1; } };
      const built = await workerFor("q7", production({ geo: () => inner, leakGate: async () => ({ ok }) })).context();
      assert.ok(!("off" in built));
      const geo = (built as TurnContext).deps.geo;
      assert.ok(geo);
      await geo.locate({ kind: "area", text: "Villa Ficticia" } as never);
      assert.equal(located, 1);
      ok = false;
      assert.deepEqual(await geo.locate({ kind: "area", text: "Villa Ficticia" } as never), { ok: false, reason: "error" });
      assert.equal(await geo.drivingKm({ lat: 0, lng: 0 }, { lat: 0, lng: 0 }), null);
      assert.equal(located, 1);
      assert.equal((built as TurnContext).stopped(), "LEAK_GATE");
      await saveCfg(db, shadowConfig(), "u-1");
    });
    await check("Dirección apaga un uso del mapa durante una decisión en curso: esa decisión no consulta más el mapa, y no queda descartada por eso", async () => {
      const allOn = { nearness: true, zone: true, fare: true };
      await saveCfg(db, shadowConfig({ geo: { ...DEFAULT_RUNTIME_CONFIG.geo, sombra: allOn } }), "u-1");
      let located = 0;
      const inner = { locate: async () => { located++; return { ok: false as const, reason: "not_found" as const }; }, drivingKm: async () => { located++; return 1; } };
      const built = await workerFor("q7", production({ geo: () => inner })).context();
      assert.ok(!("off" in built));
      const geo = (built as TurnContext).deps.geo;
      assert.ok(geo);
      await geo.locate({ kind: "area", text: "Villa Ficticia" } as never);
      assert.equal(located, 1);
      // Una versión nueva que no cambia los usos del mapa no frena nada.
      await saveCfg(db, shadowConfig({ dailyCapMicroUsd: 3_000_000, geo: { ...DEFAULT_RUNTIME_CONFIG.geo, sombra: allOn } }), "u-1");
      await geo.locate({ kind: "area", text: "Villa Ficticia" } as never);
      assert.equal(located, 2);
      // Dirección apaga el costo del envío; la cercanía y la zona siguen prendidas.
      await saveCfg(db, shadowConfig({ geo: { ...DEFAULT_RUNTIME_CONFIG.geo, sombra: { ...allOn, fare: false } } }), "u-1");
      assert.deepEqual(await geo.locate({ kind: "area", text: "Villa Ficticia" } as never), { ok: false, reason: "error" });
      assert.equal(await geo.drivingKm({ lat: 0, lng: 0 }, { lat: 0, lng: 0 }), null);
      assert.equal(located, 2);
      // Para el motor es el mapa que no respondió: sigue sin él. La revalidación final mira la decisión con la configuración nueva.
      assert.equal((built as TurnContext).stopped(), null);
      // Dirección lo vuelve a prender: esa decisión, que arrancó antes, no vuelve a consultar el mapa.
      await saveCfg(db, shadowConfig({ geo: { ...DEFAULT_RUNTIME_CONFIG.geo, sombra: allOn } }), "u-1");
      assert.deepEqual(await geo.locate({ kind: "area", text: "Villa Ficticia" } as never), { ok: false, reason: "error" });
      assert.equal(located, 2);
      await saveCfg(db, shadowConfig(), "u-1");
    });
    await check("la pausa entra mientras se relee la configuración antes de consultar el mapa: la consulta no sale (la pausa y el permiso son lo último que se mira)", async () => {
      const allOn = { nearness: true, zone: true, fare: true };
      await saveCfg(db, shadowConfig({ geo: { ...DEFAULT_RUNTIME_CONFIG.geo, sombra: allOn } }), "u-1");
      await open("g1");
      let located = 0, armed = false, reads = 0;
      const inner = { locate: async () => { located++; return { ok: false as const, reason: "not_found" as const }; }, drivingKm: async () => { located++; return 1; } };
      const pausing = viaTx((base) => ({
        $queryRawUnsafe: async (sql: string, ...p: unknown[]) => {
          // La segunda vez que se lee la configuración antes de esa consulta, el operador pausa la conversación.
          if (armed && /"AgentRuntimeConfig"/.test(sql) && ++reads === 2) await x(`UPDATE "Conversation" SET "externalLabels" = ARRAY['ia_pausa'] WHERE id = 'g1'`);
          return base.$queryRawUnsafe(sql, ...p);
        },
        $executeRawUnsafe: (sql: string, ...p: unknown[]) => base.$executeRawUnsafe(sql, ...p)
      })) as unknown as RuntimeRoot;
      const built = await workerFor("g1", production({ db: pausing, geo: () => inner })).context();
      assert.ok(!("off" in built));
      const geo = (built as TurnContext).deps.geo;
      assert.ok(geo);
      await geo.locate({ kind: "area", text: "Villa Ficticia" } as never);
      assert.equal(located, 1);
      armed = true;
      assert.deepEqual(await geo.locate({ kind: "area", text: "Villa Ficticia" } as never), { ok: false, reason: "error" });
      assert.ok(reads >= 2, "se leyó la configuración dos veces antes de salir");
      assert.equal(located, 1);
      assert.equal((built as TurnContext).stopped(), "PAUSED");
      await saveCfg(db, shadowConfig(), "u-1");
    });
    await check("con las piezas del servidor: en una base sin ninguna prueba de fuga, la compuerta bloquea", async () => {
      const { leakClearance } = await import("../../call-center/agent-runtime");
      assert.deepEqual(await leakClearance(db, "una-huella"), { ok: false });
    });
    await check("apagar el agente no impide vaciar el texto vencido, y vaciar no decide nada ni llama al modelo", async () => {
      await fresh("q4", 58);
      await x(`UPDATE "AgentTurn" SET "createdAt" = timezone('utc', now()) - interval '9 days' WHERE "conversationId" = 'q1'`);
      await x(`UPDATE "AgentTurn" SET "text" = 'texto vencido', decision = '{"a":1}'::jsonb WHERE "conversationId" = 'q1'`);
      const calls = await n(`SELECT count(*) AS n FROM "AgentModelCall"`), turnsBefore = await n(`SELECT count(*) AS n FROM "AgentTurn"`);
      // La variable del servidor apagada (sin AGENT_RUNTIME_MODE), en producción.
      let touched = 0;
      const r = await sweep(production({ env: { VERCEL_ENV: "production" }, now: () => new Date(), enteredAt: new Date(), model: () => { touched++; return rulesModel(); }, knowledge: async () => { touched++; return knowledge; }, leakGate: async () => { touched++; return { ok: true }; } }), { limit: 10 });
      assert.equal(r.mode, "apagado"); assert.ok(r.purged >= 1); assert.equal(r.ran, 0); assert.equal(r.turns, 0); assert.equal(r.pending, 0);
      assert.equal(touched, 0);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentTurn" WHERE "conversationId" = 'q1' AND ("text" IS NOT NULL OR decision IS NOT NULL)`), 0);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentModelCall"`), calls); assert.equal(await n(`SELECT count(*) AS n FROM "AgentTurn"`), turnsBefore);
      const s = await state("q4"); assert.ok(s.dirtySeq > s.doneSeq); assert.equal(s.leaseToken, null);
      await x(`UPDATE "AgentConversationState" SET "doneSeq" = "dirtySeq" WHERE "conversationId" = 'q4'`);
    });
    await check("el barrido en un despliegue anterior al gate (sin las tablas) no falla, y fuera de producción no toca la base", async () => {
      const missing = Object.assign(new Error("Raw query failed. Code: `42P01`. Message: `relation \"AgentRuntimeConfig\" does not exist`"), { code: "P2010", meta: { code: "42P01" } });
      const noTables = { $queryRawUnsafe: async () => { throw missing; }, $executeRawUnsafe: async () => { throw missing; }, $transaction: async () => { throw missing; } };
      assert.deepEqual(await sweep(production({ db: noTables, env: { VERCEL_ENV: "production" } }), { limit: 10 }), { mode: "apagado", pending: 0, ran: 0, turns: 0, failed: 0, purged: 0, recovered: 0, behind: 0 });
      assert.deepEqual(await sweep(production({ db: noTables, env: ON }), { limit: 10 }), { mode: "apagado", pending: 0, ran: 0, turns: 0, failed: 0, purged: 0, recovered: 0, behind: 0 });
      const noDb = { $queryRawUnsafe: async () => { throw new Error("no debería leer"); }, $executeRawUnsafe: async () => { throw new Error("no debería escribir"); }, $transaction: async () => { throw new Error("no"); } };
      assert.deepEqual(await sweep(production({ db: noDb, env: { AGENT_RUNTIME_MODE: "sombra", VERCEL_ENV: "preview" } }), { limit: 10 }), { mode: "apagado", pending: 0, ran: 0, turns: 0, failed: 0, purged: 0, recovered: 0, behind: 0 });
    });

    // ── El barrido que disparan los eventos ──
    const { claimSweep, finishSweep, SWEEP_ROW } = await import("./sweep-turn");
    const { sweepOnEvent, sweepOnSchedule } = await import("./production");
    const turnRow = async () => (await q<{ status: string; ms: number | null; rows: number | null; w: Record<string, number> | null }>(`SELECT status::text AS status, "durationMs" AS ms, "rowsProcessed" AS rows, warnings AS w FROM "SyncLog" WHERE id = '${SWEEP_ROW}'`))[0];
    const age = (seconds: number) => x(`UPDATE "SyncLog" SET "createdAt" = timezone('utc', now()) - ($1::int * interval '1 second') WHERE id = '${SWEEP_ROW}'`, seconds);
    await check("el turno del barrido: de muchos que llegan a la vez gana uno, dentro de los cinco minutos no hay otro, y usa siempre la misma fila", async () => {
      const race = async () => (await Promise.all(Array.from({ length: 12 }, () => claimSweep(root, "WEBHOOK", 300)))).filter((t) => t !== null).length;
      assert.equal(await race(), 1, "la primera vez, sin fila");
      assert.equal(await race(), 0, "recién tomado");
      await age(295); assert.equal(await race(), 0, "a los 4:55");
      await age(300); assert.equal(await race(), 1, "a los cinco minutos");
      assert.equal(await n(`SELECT count(*) AS n FROM "SyncLog" WHERE source = 'EMOZION' AND id = '${SWEEP_ROW}'`), 1);
      assert.equal((await turnRow()).status, "PARTIAL");
      const by = async () => (await q<{ t: string }>(`SELECT "triggeredBy"::text AS t FROM "SyncLog" WHERE id = '${SWEEP_ROW}'`))[0].t;
      assert.equal(await by(), "WEBHOOK");
      await age(400); assert.ok(await claimSweep(root, "CRON", 300)); assert.equal(await by(), "CRON", "queda a la vista quién barrió");
    });
    await check("un barrido que termina tarde no pisa lo que anotó el turno siguiente", async () => {
      await age(400); const old = await claimSweep(root, "WEBHOOK", 300);
      await age(400); const next = await claimSweep(root, "WEBHOOK", 300);
      assert.ok(old !== null && next !== null && old !== next);
      await finishSweep(root, next, { turns: 7 });
      await finishSweep(root, old, null);
      const row = await turnRow(); assert.equal(row.status, "SUCCESS"); assert.equal(row.rows, 7); assert.ok(row.ms !== null && row.ms >= 0);
    });
    await check("un evento recupera lo pendiente de OTRAS conversaciones una sola vez, y el siguiente ya no barre", async () => {
      await settle(); await age(400); await saveCfg(db, shadowConfig({ dailyCapMicroUsd: 50_000_000 }), "u-1");
      for (const id of ["es1", "es2", "es3"]) { await open(id); await say(id, "CUSTOMER", 58, PROMO); }
      const calls = tapped(async () => {});
      const first = await sweepOnEvent(production({ model: calls.model }), { limit: 10 });
      assert.equal(first?.ran, 3); assert.equal(first?.turns, 3);
      const spent = calls.out.calls; assert.ok(spent > 0);
      for (const id of ["es1", "es2", "es3"]) { const t = await turns(id); assert.equal(t.length, 1); assert.equal(t[0].status, "DECIDIDO"); }
      assert.equal(await sweepOnEvent(production({ model: calls.model }), { limit: 10 }), null);
      assert.equal(calls.out.calls, spent);
      const row = await turnRow(); assert.equal(row.status, "SUCCESS"); assert.equal(row.rows, 3); assert.equal(row.w?.pending, 3);
      // Lo anotado son cantidades y nada más.
      assert.ok(Object.values(row.w ?? {}).every((v) => typeof v === "number"));
    });
    await check("barridos y corridas inmediatas a la vez sobre las mismas conversaciones: una decisión y un consumo por mensaje", async () => {
      await settle();
      // Cuánto gasta una sola corrida de ese mensaje, para comparar.
      await open("eq0"); await say("eq0", "CUSTOMER", 58, PROMO);
      const one = tapped(async () => {}); await runConversation("eq0", workerFor("eq0", production({ model: one.model })));
      const ids = ["eq1", "eq2", "eq3"];
      for (const id of ids) { await open(id); await say(id, "CUSTOMER", 58, PROMO); }
      const calls = tapped(async () => { await new Promise((done) => setTimeout(done, 20)); });
      const p = () => production({ model: calls.model });
      // Sin el turno de por medio: aunque dos barridos coincidieran, no duplican.
      await Promise.all([sweep(p(), { limit: 10 }), sweep(p(), { limit: 10 }), ...ids.map((id) => runConversation(id, workerFor(id, p())))]);
      await sweep(p(), { limit: 10 });
      for (const id of ids) { const t = await turns(id); assert.equal(t.length, 1, id); assert.equal(t[0].status, "DECIDIDO"); }
      assert.equal(calls.out.calls, one.out.calls * ids.length);
    });
    await check("la tarea programada no corre a la vez que un barrido de un evento; con ese ya terminado, sí, y un evento posterior no barre de nuevo", async () => {
      await settle(); await age(10);
      assert.equal(await sweepOnSchedule(production(), { limit: 10 }), "busy");
      await age(290); assert.equal(await sweepOnSchedule(production(), { limit: 10 }), "busy", "el límite es uno solo para los dos: cinco minutos");
      await age(301);
      const r = await sweepOnSchedule(production(), { limit: 10 });
      assert.ok(r !== "busy" && r.mode === "sombra");
      assert.equal(await sweepOnEvent(production(), { limit: 10 }), null);
    });
    await check("el barrido de un evento falla: queda anotado como error, sin el motivo, y el turno siguiente se toma igual", async () => {
      await age(400);
      const broken = viaTx((base) => ({ $queryRawUnsafe: (sql: string, ...a: unknown[]) => { if (/to_regclass/.test(sql)) throw new Error("dato +000000"); return base.$queryRawUnsafe(sql, ...a); }, $executeRawUnsafe: (sql: string, ...a: unknown[]) => base.$executeRawUnsafe(sql, ...a) }));
      await assert.rejects(sweepOnEvent(production({ db: broken }), { limit: 10 }));
      const row = await turnRow(); assert.equal(row.status, "ERROR"); assert.equal(row.w, null);
      await age(400); assert.ok(await sweepOnEvent(production(), { limit: 10 }));
    });
    await check("un barrido que se quedó sin tiempo antes de decidir nada no adelanta el siguiente: queda pendiente para el turno de cinco minutos después, y la hora del turno es la real", async () => {
      await settle(); await age(400); await open("st1"); await say("st1", "CUSTOMER", 58, PROMO);
      // Entra con margen y se le va el tiempo mientras prepara la cola.
      let gone = false;
      const slow = viaTx((base) => ({ $queryRawUnsafe: async (sql: string, ...a: unknown[]) => { const rows = await base.$queryRawUnsafe(sql, ...a); if (/INSERT INTO "SyncLog"/.test(sql)) gone = true; return rows; }, $executeRawUnsafe: (sql: string, ...a: unknown[]) => base.$executeRawUnsafe(sql, ...a) }));
      const late = production({ db: slow as never, enteredAt: new Date(clock.getTime() - 15_000), now: () => new Date(clock.getTime() + (gone ? 7_000 : 0)) });
      const first = await sweepOnEvent(late, { limit: 10 });
      // Sin tiempo para decidir tampoco se lee la cola: no se espera una consulta que no se va a usar.
      assert.equal(first?.pending, 0); assert.equal(first?.ran, 0); assert.equal((await turnRow()).status, "PARTIAL");
      assert.equal(await sweepOnEvent(production(), { limit: 10 }), null, "no se repite la limpieza ni la recuperación enseguida");
      const since = (await q<{ s: number }>(`SELECT extract(epoch FROM timezone('utc', now()) - "createdAt")::int AS s FROM "SyncLog" WHERE id = '${SWEEP_ROW}'`))[0].s;
      assert.ok(since < 60, `el turno figura empezado hace ${since} s`);
      await age(301);
      const second = await sweepOnEvent(production(), { limit: 10 });
      assert.equal(second?.turns, 1); assert.equal((await turns("st1"))[0].status, "DECIDIDO");
    });
    await check("la última lectura falla un instante: no sale nada, y el mensaje queda pendiente en vez de darse por visto", async () => {
      await settle(); await open("lf1"); await say("lf1", "CUSTOMER", 58, PROMO);
      let broken = true;
      const flaky = viaTx((base) => ({ $queryRawUnsafe: (sql: string, ...a: unknown[]) => { if (broken && / AS newer\b/.test(sql)) throw new Error("se cortó"); return base.$queryRawUnsafe(sql, ...a); }, $executeRawUnsafe: (sql: string, ...a: unknown[]) => base.$executeRawUnsafe(sql, ...a) }));
      const calls = tapped(async () => {});
      await runConversation("lf1", workerFor("lf1", production({ db: flaky, model: calls.model })));
      assert.equal(calls.out.calls, 0, "llamadas"); assert.deepEqual((await turns("lf1")).map((t) => [t.status, t.checkReason, (t as { failure?: string }).failure]), []);
      const st = await state("lf1"); assert.ok(st.dirtySeq > st.doneSeq, "sigue pendiente");
      broken = false;
      await runConversation("lf1", workerFor("lf1", production({ db: flaky, model: calls.model })));
      assert.ok(calls.out.calls >= 2); assert.equal((await turns("lf1"))[0].status, "DECIDIDO");
    });
    await check("la última lectura falla una y otra vez DESPUÉS de una llamada: el intento queda contado y el mensaje deja de gastar al tercero", async () => {
      await settle(); await open("lf2"); await say("lf2", "CUSTOMER", 58, PROMO);
      let broken = false;
      const flaky = viaTx((base) => ({ $queryRawUnsafe: (sql: string, ...a: unknown[]) => { if (broken && / AS newer\b/.test(sql)) throw new Error("se cortó"); return base.$queryRawUnsafe(sql, ...a); }, $executeRawUnsafe: (sql: string, ...a: unknown[]) => base.$executeRawUnsafe(sql, ...a) }));
      const calls = tapped(async (c) => { if (c >= 1) broken = true; });
      for (let i = 0; i < 6; i++) { broken = false; await runConversation("lf2", workerFor("lf2", production({ db: flaky, model: calls.model }))); }
      assert.ok(calls.out.calls <= 3, `salieron ${calls.out.calls} llamadas`);
      const t = await turns("lf2");
      assert.equal(t.length, 1); assert.equal(t[0].checkReason, "ATTEMPTS");
    });
    await check("la tarea programada sin margen no toma el turno; y si lo pendiente quedó postergado, el turno queda PARTIAL", async () => {
      await settle(); await age(400);
      const before = await turnRow();
      assert.equal(await sweepOnSchedule(production({ enteredAt: new Date(clock.getTime() - 30_000) }), { limit: 10 }), "busy");
      assert.deepEqual(await turnRow(), before, "el turno no se tocó");
      await open("pp1"); await say("pp1", "CUSTOMER", 58, PROMO);
      await event("ev-pp1", "pp1", "e-pp1-otro", null, "0 minutes", "RECEIVED", { message: { body: "texto inventado" } });
      await x(`UPDATE "WebhookEvent" SET "processedAt" = NULL WHERE id = 'ev-pp1'`);
      const r = await sweepOnSchedule(production(), { limit: 10 });
      assert.ok(r !== "busy" && r.pending === 1 && r.turns === 0, JSON.stringify(r));
      assert.equal((await turnRow()).status, "PARTIAL");
      await x(`DELETE FROM "WebhookEvent" WHERE id = 'ev-pp1'`);
      // Una falla técnica deja la conversación pendiente: tampoco es SUCCESS.
      await age(400); await open("pp2"); await say("pp2", "CUSTOMER", 58, PROMO);
      const broken = production({ model: () => { throw new Error("se cayó"); } });
      const r2 = await sweepOnSchedule(broken, { limit: 10 });
      assert.ok(r2 !== "busy" && r2.failed >= 1, JSON.stringify(r2));
      assert.equal((await turnRow()).status, "PARTIAL");
    });
    await check("la recuperación de avisos perdidos falla: el turno no queda SUCCESS", async () => {
      await settle(); await age(400);
      const failing = viaTx((base) => ({ $queryRawUnsafe: (sql: string, ...a: unknown[]) => (/"WebhookEvent" WHERE/.test(sql) && /ORDER BY "receivedAt", id LIMIT/.test(sql) ? Promise.reject(new Error("se cortó")) : base.$queryRawUnsafe(sql, ...a)), $executeRawUnsafe: (sql: string, ...a: unknown[]) => base.$executeRawUnsafe(sql, ...a) }));
      const r = await sweepOnSchedule(production({ db: failing as never }), { limit: 10 });
      assert.ok(r !== "busy");
      assert.equal((await turnRow()).status, "PARTIAL");
    });
    await check("el gasto de un mensaje no le cuenta un intento al siguiente: si la lectura falla antes de que el segundo gaste, su intento se devuelve", async () => {
      await settle(); await open("gm1"); await say("gm1", "CUSTOMER", 57, PROMO);
      let broken = false, b: string | null = null;
      const flaky = {
        $queryRawUnsafe: (sql: string, ...a: unknown[]) => { if (broken && / AS newer\b/.test(sql)) throw new Error("se cortó"); return root.$queryRawUnsafe(sql, ...a); },
        $executeRawUnsafe: (sql: string, ...a: unknown[]) => root.$executeRawUnsafe(sql, ...a),
        // El segundo entra justo antes de que se guarde lo decidido para el primero: la misma corrida sigue con él.
        $transaction: async (fn: Parameters<RuntimeRoot["$transaction"]>[0]) => {
          if (b === null && calls.out.calls > 0) b = await say("gm1", "CUSTOMER", 58, PROMO);
          const out = await root.$transaction(fn); if (b !== null) broken = true; return out;
        },
      };
      const calls = tapped(async () => {});
      await runConversation("gm1", workerFor("gm1", production({ db: flaky, model: calls.model })));
      const t = await turns("gm1");
      assert.equal(t.length, 1, JSON.stringify(t.map((x) => x.status))); assert.notEqual(t[0].triggerMessageId, b);
      const st = await state("gm1");
      assert.ok(st.dirtySeq > st.doneSeq, "el segundo sigue pendiente");
      assert.equal(st.failures, 0, "sin intento contado para el segundo");
    });
    await check("entra otro mensaje mientras se revalida el primero y el control del segundo falla antes de que gaste: el segundo no pierde un intento", async () => {
      await settle(); await open("ab1"); await say("ab1", "CUSTOMER", 57, PROMO);
      let broken = false;
      const flaky = viaTx((base) => ({ $queryRawUnsafe: (sql: string, ...a: unknown[]) => { if (broken && / AS newer\b/.test(sql)) throw new Error("se cortó"); return base.$queryRawUnsafe(sql, ...a); }, $executeRawUnsafe: (sql: string, ...a: unknown[]) => base.$executeRawUnsafe(sql, ...a) }));
      const calls = tapped(async () => {});
      let b: string | null = null;
      const worker = { ...workerFor("ab1", production({ db: flaky, model: calls.model })), afterDecide: async () => { if (b === null) { b = await say("ab1", "CUSTOMER", 58, PROMO); broken = true; } } };
      await runConversation("ab1", worker);
      assert.ok(b !== null);
      const st = await state("ab1");
      assert.ok(st.dirtySeq > st.doneSeq, "el segundo sigue pendiente");
      assert.equal(st.failures, 0, "sin intento contado para el segundo");
    });
    await check("la recuperación de avisos tiene un plazo: si tarda, deja tiempo para decidir lo que ya estaba pendiente", async () => {
      await settle(); await age(400);
      await open("rp0"); await say("rp0", "CUSTOMER", 58, PROMO);
      for (let i = 1; i <= 4; i++) { await open(`rp${i}`); const m = await say(`rp${i}`, "CUSTOMER", 58, HOURS, false); await event(`ev-rp${i}`, `rp${i}`, await extOf(m), MARK); }
      let spent = 0;
      // Cada aviso recuperado tarda 3 s.
      const slow = viaTx((base) => ({ $queryRawUnsafe: (sql: string, ...a: unknown[]) => base.$queryRawUnsafe(sql, ...a), $executeRawUnsafe: async (sql: string, ...a: unknown[]) => { if (/INSERT INTO "AgentConversationState"/.test(sql)) spent += 3_000; return base.$executeRawUnsafe(sql, ...a); } }));
      const r = await sweepOnEvent(production({ db: slow as never, enteredAt: new Date(clock.getTime() - 10_000), now: () => new Date(clock.getTime() + spent) }), { limit: 10 });
      assert.ok(r !== null && r.turns >= 1, `decidió ${r?.turns}`);
      assert.ok(r!.recovered < 4, "no recuperó todo: el plazo lo cortó");
      assert.equal((await turnRow()).status, "PARTIAL");
      await x(`DELETE FROM "WebhookEvent" WHERE id LIKE 'ev-rp%'`);
      await settle();
    });
    await check("una lectura lenta de la base en la preparación no se come el turno: la recuperación se corta y se decide lo pendiente", async () => {
      await settle(); await age(400);
      await open("rs0"); await say("rs0", "CUSTOMER", 58, PROMO);
      await open("rs1"); const m = await say("rs1", "CUSTOMER", 58, HOURS, false); await event("ev-rs1", "rs1", await extOf(m), MARK);
      // La primera lectura de avisos tarda 7 s de verdad, en la base (pg_sleep): más que lo que queda para preparar.
      let slowed = false;
      const slow = viaTx((base) => ({ $queryRawUnsafe: (sql: string, ...a: unknown[]) => {
        if (!slowed && /"WebhookEvent"/.test(sql) && /'message_created'/.test(sql)) { slowed = true; return base.$queryRawUnsafe(`SELECT pg_sleep(7)::text`).then(() => base.$queryRawUnsafe(sql, ...a)); }
        return base.$queryRawUnsafe(sql, ...a);
      }, $executeRawUnsafe: (sql: string, ...a: unknown[]) => base.$executeRawUnsafe(sql, ...a) }));
      const marked = async () => Number((await q<{ n: bigint }>(`SELECT count(*) AS n FROM "WebhookEvent" WHERE id = 'ev-rs1' AND jsonb_typeof(payload) = 'object'`))[0].n);
      const start = Date.now();
      // Toma el turno con 13 s ya pasados: le quedan 8 s antes de no poder empezar una decisión.
      const r = await sweepOnEvent(production({ db: slow as never, enteredAt: new Date(clock.getTime() - 13_000), now: () => new Date(clock.getTime() + (Date.now() - start)) }), { limit: 10 });
      try {
        assert.ok(slowed, "la lectura lenta se pidió");
        assert.ok(r !== null && r.turns >= 1, `decidió ${r?.turns}`);
        assert.equal(r!.recoveryFailed, true, "la recuperación sin tiempo queda a la vista");
        assert.equal((await turnRow()).status, "PARTIAL");
        assert.ok(Date.now() - start < 7_000, `tardó ${Date.now() - start} ms: esperó la lectura lenta`);
        // La base canceló la lectura: no quedó ninguna corriendo, y nada escribe después.
        const sleeping = await q<{ n: bigint }>(`SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND query LIKE 'SELECT pg_sleep(7)%' AND state = 'active'`);
        assert.equal(Number(sleeping[0].n), 0, "la lectura lenta sigue viva en la base");
        assert.equal(await marked(), 1, "la marca quedó para la pasada siguiente");
        await new Promise((ok) => setTimeout(ok, 7_500 - (Date.now() - start)));
        assert.equal(await marked(), 1, "nada sacó la marca después de que el barrido volvió");
        assert.equal((await turns("rs1")).length, 0, "nada decidió esa conversación después");
      } finally { await x(`DELETE FROM "WebhookEvent" WHERE id = 'ev-rs1'`); await settle(); }
    });
    await check("una falla de la recuperación deja el aviso pendiente hasta una confirmación que coincida: ni otro barrido, ni una confirmación vieja, ni repetirla lo pierden", async () => {
      const { ackAlert, currentAlert, raiseAlert } = await import("./sweep-alert");
      await x(`DELETE FROM "SyncLog" WHERE id = 'agent-runtime-alert'`);
      await settle(); await age(400);
      await open("rf1"); const m = await say("rf1", "CUSTOMER", 58, HOURS, false); await event("ev-rf1", "rf1", await extOf(m), MARK);
      const broken = viaTx((base) => ({ $queryRawUnsafe: (sql: string, ...a: unknown[]) => base.$queryRawUnsafe(sql, ...a), $executeRawUnsafe: (sql: string, ...a: unknown[]) => { if (/INSERT INTO "AgentConversationState"/.test(sql)) throw new Error("se cortó"); return base.$executeRawUnsafe(sql, ...a); } }));
      const first = await sweepOnEvent(production({ db: broken as never }), { limit: 10 });
      assert.equal(first?.recoveryFailed, true, "el barrido del evento vio la falla");
      const one = await currentAlert(root);
      assert.ok(one !== null && /^[0-9a-f]{16}\.1$/.test(one), `quedó el aviso: ${one}`);
      await x(`DELETE FROM "WebhookEvent" WHERE id = 'ev-rf1'`);
      // Otros barridos sin falla propia, de un evento o de la tarea, no lo retiran.
      await age(301); assert.ok(await sweepOnEvent(production(), { limit: 10 }));
      await age(301); const cron = await sweepOnSchedule(production(), { limit: 10 });
      assert.ok(cron !== "busy" && cron.recoveryFailed === undefined);
      assert.equal(await currentAlert(root), one, "sigue pendiente hasta que se confirme");
      // Una falla nueva antes de la confirmación: mismo identificador, otro número.
      const two = await raiseAlert(root, "WEBHOOK");
      assert.equal(two, `${one!.split(".")[0]}.2`);
      // La confirmación de la falla anterior no retira la nueva.
      assert.equal(await ackAlert(root, one!), "stale");
      assert.equal(await currentAlert(root), two);
      // Otro identificador con el mismo número, tampoco.
      assert.equal(await ackAlert(root, `ffffffffffffffff.2`), "stale");
      assert.equal(await currentAlert(root), two);
      // La que coincide la retira; repetirla no hace nada.
      assert.equal(await ackAlert(root, two), "acked");
      assert.equal(await currentAlert(root), null);
      assert.equal(await ackAlert(root, two), "stale");
      assert.equal(await currentAlert(root), null);
      // Una falla después: aviso nuevo, con otro identificador.
      const three = await raiseAlert(root, "CRON");
      assert.ok(/\.1$/.test(three) && three.split(".")[0] !== one!.split(".")[0], three);
      assert.equal(await ackAlert(root, three), "acked");
      await settle();
    });
    await check("una falla que llega mientras se confirma la anterior nunca queda borrada", async () => {
      const { ackAlert, currentAlert, raiseAlert } = await import("./sweep-alert");
      for (let round = 0; round < 10; round++) {
        const before = await raiseAlert(root, "WEBHOOK");
        const [, acked] = await Promise.all([raiseAlert(root, "WEBHOOK"), ackAlert(root, before)]);
        const left = await currentAlert(root);
        // Si la confirmación llegó primero, la falla nueva abrió un aviso nuevo; si llegó después, era vieja y no retiró nada.
        assert.ok(left !== null, `ronda ${round}: la falla nueva se perdió (${acked})`);
        assert.notEqual(left, before);
        assert.equal(await ackAlert(root, left!), "acked");
      }
    });
    await check("sin tiempo, la lectura y la confirmación del aviso no se lanzan, y el aviso queda", async () => {
      const { ackAlert, currentAlert, raiseAlert } = await import("./sweep-alert");
      const { boundedDb, isOutOfTime } = await import("./bounded-db");
      const token = await raiseAlert(root, "CRON");
      const late = boundedDb(root, Date.now() - 1);
      await assert.rejects(currentAlert(late), (e: unknown) => isOutOfTime(e));
      await assert.rejects(ackAlert(late, token), (e: unknown) => isOutOfTime(e));
      assert.equal(await currentAlert(root), token);
      assert.equal(await ackAlert(root, token), "acked");
    });
    await check("el recuadro de Operación lee el turno y el aviso tal como quedan en la base, sin escribir nada", async () => {
      const { loadSweepPanel, sweepPanel } = await import("./sweep-panel");
      const { raiseAlert, ackAlert } = await import("./sweep-alert");
      await age(400); const turn = await claimSweep(root, "CRON", 300); assert.ok(turn);
      await finishSweep(root, turn, { pending: 2, ran: 1, turns: 1, failed: 1, purged: 0, recovered: 0, behind: 0, left: 1 }, true);
      const first = await raiseAlert(root, "CRON"); await raiseAlert(root, "WEBHOOK");
      const snapshot = async () => q<{ s: string }>(`SELECT string_agg(id || status::text || coalesce(message, '') || coalesce("rowsProcessed"::text, '') || "createdAt"::text, '|' ORDER BY id) AS s FROM "SyncLog" WHERE id IN ('${SWEEP_ROW}', 'agent-runtime-alert')`);
      const before = await snapshot();
      const read = await loadSweepPanel(root);
      assert.deepEqual(await snapshot(), before, "leer no cambia nada");
      assert.equal(read.sweep?.by, "CRON"); assert.equal(read.sweep?.status, "PARTIAL"); assert.ok(read.sweep?.durationMs !== null);
      assert.equal(read.sweep?.counts?.failed, 1); assert.equal(read.sweep?.counts?.left, 1);
      assert.equal(read.alert?.pending, true); assert.equal(read.alert?.count, 2, "dos fallas sin confirmar");
      assert.ok(read.sweep!.startedAt instanceof Date && Math.abs(read.sweep!.startedAt.getTime() - Date.now()) < 10 * 60_000, "la hora llega en UTC, como la guarda la base");
      const v = sweepPanel({ envMode: "sombra", effective: "sombra", ...read, now: new Date() });
      assert.equal(v.level, "atencion"); assert.equal(v.sweep?.origin, "Tarea programada (GitHub)"); assert.equal(v.alert.count, 2);
      assert.equal(await ackAlert(root, `${first.split(".")[0]}.2`), "acked");
      assert.equal((await loadSweepPanel(root)).alert?.pending, false, "confirmado deja de contar");
    });
    await check("un evento con muy poco margen no toma el turno: la preparación también necesita tiempo", async () => {
      await settle(); await age(400); const before = await turnRow();
      // Le quedan 10 ms para empezar una decisión: no alcanza para preparar la cola.
      assert.equal(await sweepOnEvent(production({ enteredAt: new Date(clock.getTime() - (45_000 - 24_000 - 10)) }), { limit: 10 }), null);
      assert.equal(await sweepOnSchedule(production({ enteredAt: new Date(clock.getTime() - (45_000 - 24_000 - 10)) }), { limit: 10 }), "busy");
      assert.deepEqual(await turnRow(), before);
    });
    await check("quedan avisos perdidos detrás del lote: el turno queda PARTIAL", async () => {
      await settle(); await age(400);
      for (let i = 0; i < 3; i++) { await open(`lot${i}`); const m = await say(`lot${i}`, "CUSTOMER", 58, HOURS, false); await event(`ev-lot${i}`, `lot${i}`, await extOf(m), MARK); }
      const { recoverLostNotes: recover } = await import("./lost-notes");
      const r = await recover(db, { maxAgeMinutes: 120, limit: 2 });
      assert.equal(r.noted, 2); assert.equal(r.more, true, "queda uno detrás del lote");
      const again = await recover(db, { maxAgeMinutes: 120, limit: 2 });
      assert.equal(again.noted, 1); assert.equal(again.more, false);
      await settle();
    });
    await check("sin margen de tiempo no se gasta el turno; apagado por la variable, o fuera de producción, un evento no toca la base", async () => {
      await age(400); const before = await turnRow();
      assert.equal(await sweepOnEvent(production({ enteredAt: new Date(clock.getTime() - 22_000) }), { limit: 10 }), null);
      assert.deepEqual(await turnRow(), before);
      const noDb = { $queryRawUnsafe: async () => { throw new Error("no debería leer"); }, $executeRawUnsafe: async () => { throw new Error("no debería escribir"); }, $transaction: async () => { throw new Error("no"); } };
      for (const env of [{ VERCEL_ENV: "production" }, { VERCEL_ENV: "preview", AGENT_RUNTIME_MODE: "sombra" }]) assert.equal(await sweepOnEvent(production({ db: noDb, env }), { limit: 10 }), null);
      // La tarea programada, apagado el agente, sigue vaciando lo vencido sin tomar ningún turno.
      const off = await sweepOnSchedule(production({ env: { VERCEL_ENV: "production" } }), { limit: 10 });
      assert.ok(off !== "busy" && off.mode === "apagado"); assert.deepEqual(await turnRow(), before);
    });

    await check("guardar la configuración: el usuario se vuelve a leer dentro de la misma transacción, y dos guardados a la vez quedan en fila", async () => {
      const { saveConfigLocked } = await import("./config-store");
      const user = `INSERT INTO "User" (id, name, email, "passwordHash", role, active, "updatedAt")`;
      await x(`${user} VALUES ('u-dir', 'Dirección Inventada', 'direccion@inventado.test', 'x', 'OWNER', true, now())`);
      await x(`${user} VALUES ('u-dir2', 'Dirección Inventada Dos', 'direccion2@inventado.test', 'x', 'OWNER', true, now())`);
      await x(`${user} VALUES ('u-baja', 'Baja Inventada', 'baja@inventado.test', 'x', 'OWNER', false, now())`);
      await x(`${user} VALUES ('u-sup', 'Supervisión Inventada', 'supervision@inventado.test', 'x', 'SUPERVISOR', true, now())`);
      const save = (userId: string, document: unknown) => root.$transaction((tx) => saveConfigLocked(tx, userId, document));
      const before = await loadCurrentConfig(db);
      // Una sesión abierta antes de la baja o del cambio de rol no alcanza: lo que vale es la fila de ahora.
      for (const id of ["u-baja", "u-sup", "u-no-existe"]) assert.deepEqual(await save(id, shadowConfig()), { ok: false, code: "forbidden" });
      assert.deepEqual(await save("u-dir", { ...shadowConfig(), sobra: 1 }), { ok: false, code: "invalid" });
      assert.equal((await loadCurrentConfig(db))?.number, before?.number);
      const one = await save("u-dir", { ...shadowConfig(), mode: "apagado" });
      assert.deepEqual(one, { ok: true, number: (before?.number ?? 0) + 1, previousMode: before?.config?.mode ?? null });
      // Dos a la vez, de dos personas: el primero todavía no terminó su transacción cuando llega el segundo, que espera y ve como anterior lo que guardó el primero.
      const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
      const slow = root.$transaction(async (tx) => { const r = await saveConfigLocked(tx, "u-dir", shadowConfig()); await sleep(400); return r; });
      await sleep(100);
      const [first, second] = await Promise.all([slow, save("u-dir2", { ...shadowConfig(), mode: "apagado" })]);
      assert.ok(first.ok && second.ok);
      assert.equal(first.previousMode, "apagado"); assert.equal(second.number, first.number + 1); assert.equal(second.previousMode, "sombra");
      await saveCfg(db, shadowConfig(), "u-1");
    });

    // 5. La separación de la sombra
    await check("ninguna de las corridas dejó una acción para publicar", async () => {
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentAction"`), 0);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentTurn" WHERE mode <> 'sombra'`), 0);
    });
    // Una decisión por modo en la conversación "a": la de sombra que dejó la prueba, y dos puestas a mano (esos modos todavía no existen en el código).
    const shadowTurn = (await turns("a"))[0].id;
    for (const mode of ["sugerencias", "respuestas"]) await x(`INSERT INTO "AgentTurn" (id, "conversationId", "triggerMessageId", mode, status) VALUES ($1, 'a', $2, $3, 'DECIDIDO')`, `t-${mode}`, `m-a-mano-${mode}`, mode);
    const turnOf: Record<string, string> = { sombra: shadowTurn, sugerencias: "t-sugerencias", respuestas: "t-respuestas" };
    const action = (id: string, kind: string, mode: string, status = "prepared", over: { turnId?: string; conversationId?: string } = {}) =>
      x(`INSERT INTO "AgentAction" (id, "turnId", "conversationId", kind, mode, "dedupeKey", status) VALUES ($1, $2, $6, $3, $4, $1, $5)`, id, over.turnId ?? turnOf[mode], kind, mode, status, over.conversationId ?? "a");
    await check("la base rechaza una acción en modo sombra, y una respuesta al cliente fuera del modo de respuestas", async () => {
      await assert.rejects(action("x1", "nota", "sombra"), /AgentAction_mode_check/);
      await assert.rejects(action("x2", "respuesta", "sombra"), /AgentAction_(mode|kind)_check/);
      await assert.rejects(action("x3", "respuesta", "sugerencias"), /AgentAction_kind_check/);
      await assert.rejects(action("x4", "nota", "sugerencias", "inventado"), /AgentAction_status_check/);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentAction"`), 0);
    });
    await check("la base rechaza una acción que apunta a una decisión de otro modo o de otra conversación: nada se publica colgado de una decisión de sombra", async () => {
      // Una nota o una respuesta colgada de la decisión de sombra, diciendo ser de un modo que publica.
      await assert.rejects(action("x5", "nota", "sugerencias", "prepared", { turnId: shadowTurn }), /AgentAction_turnId_conversationId_mode_fkey|23503|[Ff]oreign/);
      await assert.rejects(action("x6", "respuesta", "respuestas", "prepared", { turnId: shadowTurn }), /AgentAction_turnId_conversationId_mode_fkey|23503|[Ff]oreign/);
      // Una acción de otra conversación colgada de una decisión de esta.
      await assert.rejects(action("x7", "nota", "sugerencias", "prepared", { conversationId: "k" }), /AgentAction_turnId_conversationId_mode_fkey|23503|[Ff]oreign/);
      assert.equal(await n(`SELECT count(*) AS n FROM "AgentAction"`), 0);
    });
    await check("la misma acción no se registra dos veces", async () => {
      await action("ok1", "nota", "sugerencias");
      await assert.rejects(x(`INSERT INTO "AgentAction" (id, "turnId", "conversationId", kind, mode, "dedupeKey", status) VALUES ('ok1-bis', 't-sugerencias', 'a', 'nota', 'sugerencias', 'ok1', 'prepared')`), /dedupeKey|Unique|23505/i);
    });
    // El modelo del modo redactado, guionado. `texts`: lo que devuelve cada redacción, en orden (la última se repite).
    // `after`: corre después de cada llamada, con el número de llamada y la tarea, para cambiar la conversación en el medio.
    const BAD = "Hoy TKL Inventada A abre las 25 horas, {h1}.", GOOD = "Hoy TKL Inventada A abre {h1}.";
    const redacted = (texts: readonly string[], after: (calls: number, task: string) => Promise<void> = async () => {}) => {
      const out = { tasks: [] as string[] };
      let composed = 0;
      const model = (conversationId: string, record: (call: never) => Promise<void>) => {
        const logged = <I, O>(task: string, call: (i: I) => O) => async (i: I) => {
          out.tasks.push(task);
          // Como el cliente real (model/anthropic.ts): una llamada que sale bien trae su uso, y la decisión lo guarda (las métricas lo leen).
          const r = { ...(call(i) as object), usage: { model: "claude-prueba", inputTokens: 10, outputTokens: 5, ms: 1 } } as O;
          await record({ conversationId, task, model: "claude-prueba", result: "ok", failure: null, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, ms: 1 } as never);
          await after(out.tasks.length, task);
          return r;
        };
        const never = () => { throw new Error("el modo redactado no usa esta tarea"); };
        return {
          classify: never, draft: never,
          // Lee el pedido igual que el modelo de las pruebas de la ficha: si el cliente pide el jarabe inventado, hay pedido y, con él, nota.
          extract: logged("extract", (i: ExtractInput) => ({ ok: true, usage: null, value: reads(i) })),
          understand: logged("understand", (i: { places?: Array<{ id: string; name: unknown }> }) => ({ ok: true, usage: null, value: { intent: "consulta", matter: null, more: false, queries: [{ kind: "horarios", days: [], product: false, services: [], place: (i.places ?? []).find((pl) => readSafeText(pl.name as never) === "Inventada A")?.id ?? null }] } })),
          compose: logged("compose", () => ({ ok: true, usage: null, value: { sentences: [{ text: texts[Math.min(composed++, texts.length - 1)], facts: ["h1"] }], unanswered: [] } })),
          verify: logged("verify", () => ({ ok: true, usage: null, value: { supported: true } })),
        } as unknown as AgentModel;
      };
      return { out, model };
    };
    const actions = (id: string) => n(`SELECT count(*) AS n FROM "AgentAction" WHERE "conversationId" = $1`, id);
    await check("modo redactado en sombra: entiende, redacta con un reintento y verifica; responde con el texto final y la revisión lo mantiene; cada llamada queda registrada como sombra, y no se publica ni se anota nada", async () => {
      await saveCfg(db, shadowConfig({ replyStyle: "redactado", dailyCapMicroUsd: 50_000_000 }), "u-1");
      const m = redacted([BAD, GOOD]);
      await open("rd1"); await say("rd1", "CUSTOMER", 58, HOURS);
      await runConversation("rd1", workerFor("rd1", production({ model: m.model })));
      const t = await turns("rd1");
      assert.equal(t.length, 1, JSON.stringify(t)); assert.equal(t[0].mode, "sombra"); assert.equal(t[0].status, "DECIDIDO", JSON.stringify(t[0]));
      // Decidir no alcanza: tiene que ser una respuesta, con su texto final, y la revisión de antes de guardar la mantiene.
      assert.equal(t[0].action, "reply"); assert.ok(t[0].text !== null && t[0].text.includes("Inventada A"), "texto final"); assert.equal(t[0].checkAction, "keep");
      assert.ok(!t[0].text!.includes("25 horas"), "el texto final es el del reintento");
      assert.deepEqual(m.out.tasks, ["understand", "compose", "compose", "verify"], "con el reintento");
      const calls = await q<{ task: string; source: string | null }>(`SELECT task, source FROM "AgentModelCall" WHERE "conversationId" = 'rd1' ORDER BY "createdAt", id`);
      assert.deepEqual(calls.map((c) => c.task).sort(), ["compose", "compose", "understand", "verify"], "el reintento también queda registrado");
      assert.ok(calls.every((c) => c.source === "sombra"));
      assert.equal(await actions("rd1"), 0, "nada publicado");
      assert.equal(t[0].note, null, "sin nota interna");
      assert.equal((await state("rd1")).stored, null);
      // La frase rechazada es para Probar: en la decisión guardada queda solo la regla (22/12).
      const [saved] = await q<{ d: string }>(`SELECT "decision"::text AS d FROM "AgentTurn" WHERE "conversationId" = 'rd1'`);
      assert.ok(!saved.d.includes("25 horas") && !saved.d.includes("sentence"), "sin la frase rechazada");
      assert.deepEqual((JSON.parse(saved.d) as { verification: { rejections: Array<{ rule: unknown }> } }).verification.rejections.map((r) => typeof r.rule), ["string"]);
    });
    await check("modo redactado: si el reintento tampoco pasa la regla, pasa a una persona, no se verifica, y ninguna de las dos frases rechazadas queda guardada", async () => {
      await saveCfg(db, shadowConfig({ replyStyle: "redactado", dailyCapMicroUsd: 50_000_000 }), "u-1");
      const m = redacted([BAD]);
      await open("rd3"); await say("rd3", "CUSTOMER", 58, HOURS);
      await runConversation("rd3", workerFor("rd3", production({ model: m.model })));
      assert.deepEqual(m.out.tasks, ["understand", "compose", "compose"], "dos redacciones y ninguna segunda lectura");
      const t = await turns("rd3");
      assert.equal(t.length, 1, JSON.stringify(t)); assert.equal(t[0].status, "DECIDIDO"); assert.equal(t[0].reason, "DRAFT_REJECTED");
      // Lo único que queda para el cliente es el aviso de que lo atiende una persona.
      assert.equal(t[0].text, "Un compañero del equipo te responde en breve.");
      const [saved] = await q<{ all: string }>(`SELECT row_to_json(a)::text AS all FROM "AgentTurn" a WHERE "conversationId" = 'rd3'`);
      assert.ok(!saved.all.includes("25 horas") && !saved.all.includes("sentence"), "ninguna frase rechazada, en ninguna columna");
      assert.equal(await actions("rd3"), 0, "nada publicado");
    });
    // Las métricas de la sombra (docs/integrations/agente-ia-metricas-sombra.sql) leen estos campos de lo que guarda el agente de verdad:
    // si cambia la forma de la decisión guardada, esta prueba lo dice antes de que las cifras salgan mal.
    await check("las métricas leen lo que guarda el agente: llamadas, aclaración, derivación con texto, causa del reintento, regla final y segunda lectura", async () => {
      const rows = await q<{ c: string; action: string; texto: boolean; persona: boolean; aclaracion: boolean; llamadas: number; registradas: number; sin_precio: number; causa: string | null; final: string | null; lectura: string | null; reintento: string | null }>(`
        SELECT t."conversationId" AS c, t.action, t.text IS NOT NULL AS texto, t."needsHuman" AS persona,
          coalesce(t.template ~ '(^|_)ASK(_|$)' OR t.template = 'ORDER_CLARIFICATION', false) AS aclaracion,
          jsonb_array_length(CASE WHEN jsonb_typeof(t.decision -> 'modelUsage') = 'array' THEN t.decision -> 'modelUsage' ELSE '[]'::jsonb END)::int AS llamadas,
          (SELECT count(*) FROM "AgentModelCall" m WHERE m."conversationId" = t."conversationId" AND m.source = 'sombra')::int AS registradas,
          (SELECT count(*) FROM "AgentModelCall" m WHERE m."conversationId" = t."conversationId" AND m.source = 'sombra' AND m."costMicroUsd" IS NULL)::int AS sin_precio,
          t.decision -> 'verification' -> 'rejections' -> 0 ->> 'rule' AS causa, t.decision -> 'verification' ->> 'failedRule' AS final,
          t.decision -> 'verification' ->> 'secondReading' AS lectura, t.decision -> 'verification' ->> 'retried' AS reintento
        FROM "AgentTurn" t WHERE t."conversationId" IN ('rd1', 'rd3') ORDER BY 1`);
      assert.equal(rows.length, 2, JSON.stringify(rows));
      const [ok, rejected] = rows;
      // rd1: respuesta que no es aclaración ni pide una persona (resolución potencial), con el reintento y la segunda lectura.
      assert.deepEqual([ok.action, ok.texto, ok.persona, ok.aclaracion], ["reply", true, false, false], JSON.stringify(ok));
      assert.equal(typeof ok.causa, "string"); assert.equal(ok.final, null); assert.equal(ok.lectura, "supported"); assert.equal(ok.reintento, "true");
      // rd3: derivación con texto, con las dos reglas y sin segunda lectura.
      assert.deepEqual([rejected.action, rejected.texto, rejected.persona], ["derive", true, true], JSON.stringify(rejected));
      assert.equal(typeof rejected.causa, "string"); assert.equal(typeof rejected.final, "string"); assert.equal(rejected.lectura, "not_run"); assert.equal(rejected.reintento, "true");
      // Las llamadas de la decisión son las registradas, y un modelo sin precio cuenta como "sin precio" (M8 lo separa).
      for (const r of rows) { assert.ok(r.llamadas > 0 && r.llamadas === r.registradas, JSON.stringify(r)); assert.equal(r.sin_precio, r.registradas); }
    });
    // Un pedido deja una nota: la ficha para el equipo. En sombra se guarda en la decisión como hipotética y no se publica.
    const ORDER = "Quiero un jarabe inventado";
    await check("modo redactado: un pedido deja la nota hipotética en la decisión, y no se publica nada (la comparación de las pruebas que siguen)", async () => {
      await saveCfg(db, shadowConfig({ replyStyle: "redactado", dailyCapMicroUsd: 50_000_000 }), "u-1");
      const m = redacted([GOOD]);
      await open("rdn"); await say("rdn", "CUSTOMER", 58, ORDER);
      await runConversation("rdn", workerFor("rdn", production({ model: m.model })));
      const t = await turns("rdn");
      assert.equal(t.length, 1, JSON.stringify(t)); assert.equal(t[0].status, "DECIDIDO", JSON.stringify(t[0]));
      assert.ok(t[0].note !== null && /jarabe inventado/i.test(t[0].note), "nota hipotética con la ficha");
      assert.deepEqual(m.out.tasks, ["extract"], "lee el pedido y pregunta la modalidad, sin redactar");
      assert.equal(await actions("rdn"), 0, "en sombra la nota no se publica");
    });
    // El mismo pedido y, mientras se lee, aparece una persona o la pausa: la revisión de antes de guardar descarta la decisión.
    // Que no haya acciones no prueba nada por sí solo, porque la sombra nunca publica: lo que prueba es que la nota hipotética
    // tampoco quede en la decisión. El texto hipotético sí queda, como en Actual: es para medir y nunca se publica.
    for (const [id, why, reason, change] of [
      ["rdh", "una persona asignada", ["HUMAN_ASSIGNED"], `UPDATE "Conversation" SET status = 'ASIGNADA', "externalAssigneeId" = '165', "externalAssigneeType" = 'USER' WHERE id = 'rdh'`],
      ["rdu", "un asignado del que no se sabe el tipo", ["HUMAN_ASSIGNED", "UNKNOWN_PARTY"], `UPDATE "Conversation" SET "externalAssigneeId" = '901', "externalAssigneeType" = NULL WHERE id = 'rdu'`],
      ["rdp", "la etiqueta de pausa", ["PAUSED"], `UPDATE "Conversation" SET "externalLabels" = ARRAY['ia_pausa'] WHERE id = 'rdp'`],
    ] as const) {
      await check(`modo redactado: con ${why} mientras se lee un pedido, la decisión se descarta sin la nota, tampoco como hipotética, y sin acciones`, async () => {
        await saveCfg(db, shadowConfig({ replyStyle: "redactado", dailyCapMicroUsd: 50_000_000 }), "u-1");
        const m = redacted([GOOD], async (_calls, task) => { if (task === "extract") await x(change); });
        await open(id); await say(id, "CUSTOMER", 58, ORDER);
        await runConversation(id, workerFor(id, production({ model: m.model })));
        assert.deepEqual(m.out.tasks, ["extract"], "la misma lectura que en la comparación");
        const t = await turns(id);
        assert.equal(t.length, 1, JSON.stringify(t)); assert.equal(t[0].status, "DESCARTADO"); assert.ok((reason as readonly string[]).includes(t[0].checkReason ?? ""), String(t[0].checkReason));
        assert.equal(t[0].note, null, "sin nota, tampoco hipotética");
        assert.equal(await actions(id), 0, "nada publicado");
      });
    }
    await check("el tope del día con lo gastado aislado: un micro dólar menos que la reserva de redactado no llama al modelo; justo la reserva, decide; entre la reserva de Actual y la de redactado, Actual decide y redactado no", async () => {
      const ACTUAL = worstTurnMicroUsd(), REDACTED = worstTurnMicroUsd(undefined, "redactado");
      assert.deepEqual([ACTUAL, REDACTED], [465_000, 655_000], "las reservas de una decisión de cada modo");
      // Lo ya gastado hoy por las pruebas anteriores, medido con la misma cuenta del tope: cada tope de acá es eso más la reserva.
      const spentNow = async () => runtimeBudget(await loadRuntimeSpend(db, clock), 0).spentMicroUsd;
      const calls = (id: string) => n(`SELECT count(*) AS n FROM "AgentModelCall" WHERE "conversationId" = $1`, id);
      let spent = await spentNow();
      await saveCfg(db, shadowConfig({ replyStyle: "redactado", dailyCapMicroUsd: spent + REDACTED - 1 }), "u-1");
      const below = redacted([GOOD]);
      await open("rb1"); await say("rb1", "CUSTOMER", 58, HOURS);
      await runConversation("rb1", workerFor("rb1", production({ model: below.model })));
      let t = await turns("rb1");
      assert.equal(t.length, 1); assert.equal(`${t[0].status} ${t[0].checkReason}`, "DESCARTADO BUDGET");
      assert.deepEqual(below.out.tasks, [], "ninguna llamada"); assert.equal(await calls("rb1"), 0);
      assert.equal(await spentNow(), spent, "un corte por el tope no gasta");
      await saveCfg(db, shadowConfig({ replyStyle: "redactado", dailyCapMicroUsd: spent + REDACTED }), "u-1");
      const exact = redacted([GOOD]);
      await open("rb2"); await say("rb2", "CUSTOMER", 58, HOURS);
      await runConversation("rb2", workerFor("rb2", production({ model: exact.model })));
      t = await turns("rb2");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DECIDIDO", JSON.stringify(t[0])); assert.equal(t[0].action, "reply"); assert.equal(t[0].checkAction, "keep");
      assert.deepEqual(exact.out.tasks, ["understand", "compose", "verify"]);
      // Entre las dos reservas: Actual entra, redactado no.
      spent = await spentNow();
      const between = spent + ACTUAL + Math.floor((REDACTED - ACTUAL) / 2);
      await saveCfg(db, shadowConfig({ dailyCapMicroUsd: between }), "u-1");
      const actual = tapped(async () => {});
      await open("rb3"); await say("rb3", "CUSTOMER", 58, HOURS);
      await runConversation("rb3", workerFor("rb3", production({ model: actual.model })));
      t = await turns("rb3");
      assert.equal(t.length, 1); assert.equal(t[0].status, "DECIDIDO", JSON.stringify(t[0])); assert.ok(actual.out.calls > 0);
      spent = await spentNow();
      await saveCfg(db, shadowConfig({ replyStyle: "redactado", dailyCapMicroUsd: spent + ACTUAL + Math.floor((REDACTED - ACTUAL) / 2) }), "u-1");
      const over = redacted([GOOD]);
      await open("rb4"); await say("rb4", "CUSTOMER", 58, HOURS);
      await runConversation("rb4", workerFor("rb4", production({ model: over.model })));
      t = await turns("rb4");
      assert.equal(t.length, 1); assert.equal(`${t[0].status} ${t[0].checkReason}`, "DESCARTADO BUDGET");
      assert.deepEqual(over.out.tasks, [], "ninguna llamada");
      await saveCfg(db, shadowConfig({ dailyCapMicroUsd: 50_000_000 }), "u-1");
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
