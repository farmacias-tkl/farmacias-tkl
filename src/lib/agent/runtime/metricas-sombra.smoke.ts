/**
 * SMOKE de las métricas de la sombra (docs/integrations/agente-ia-metricas-sombra.sql) contra una base
 * Postgres LOCAL EFÍMERA (nunca Neon). Corre las consultas tal como están en el archivo, cambiando solo el
 * período, sobre datos inventados cuyo resultado se calculó a mano. No alcanza con que corran: cada cifra
 * tiene que dar lo esperado. Ningún dato es real: teléfonos, textos y modelos son inventados.
 *
 *   (desde la copia principal, que tiene el .env local) npx tsx <copia>/src/lib/agent/runtime/metricas-sombra.smoke.ts
 *
 * Un día por grupo, para que los casos no se mezclen: M1 el 10/03/2031, M2 el 11, M3 el 12, M4 a M9 el 13.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Prisma, type ConversationMessageAuthor, type ConversationStatus, type PrismaClient } from "@prisma/client";
import { withEphemeralDb } from "../../call-center/metrics/smoke-db";

let pass = 0;
const fails: string[] = [];
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fails.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const SQL_FILE = path.resolve(__dirname, "../../../../docs/integrations/agente-ia-metricas-sombra.sql");
const FROM = "timestamp '2026-12-26 00:00'", TO = "timestamp '2026-12-29 00:00'";

/** Las sentencias del archivo, en orden, con su rótulo (M1, M2, …; la segunda de M8 es "M8b"). */
function statements(): Map<string, string> {
  const text = fs.readFileSync(SQL_FILE, "utf8");
  const out = new Map<string, string>();
  let label = "", buffer: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const header = line.match(/^-- (M\d)\. /);
    if (header) label = header[1];
    if (line.startsWith("--")) continue;
    buffer.push(line);
    if (line.trimEnd().endsWith(";")) {
      const sql = buffer.join("\n").trim();
      buffer = [];
      if (sql === ";" || sql === "") continue;
      out.set(out.has(label) ? `${label}b` : label, sql.replace(/;\s*$/, ""));
    }
  }
  return out;
}

/** La misma consulta, para un solo día (hora de Argentina). */
function forDay(sql: string, day: string): string {
  assert.ok(sql.includes(FROM) && sql.includes(TO), "la consulta no tiene el período de siempre");
  const next = new Date(`${day}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
  return sql.split(FROM).join(`timestamp '${day} 00:00'`).split(TO).join(`timestamp '${next.toISOString().slice(0, 10)} 00:00'`);
}

/** Hora de Argentina → instante. */
const art = (day: string, hms: string) => new Date(`${day}T${hms}-03:00`);

type Row = Record<string, unknown>;
const plain = (rows: Row[]) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k,
  v instanceof Prisma.Decimal ? Number(v.toString()) : typeof v === "bigint" ? Number(v) : v instanceof Date ? v.toISOString().slice(0, 10) : v])));

let phones = 0;
async function conversation(db: PrismaClient, history: Array<[string, ConversationStatus, string | null]> = []): Promise<string> {
  const customer = await db.customer.create({ data: { phone: `telefono-inventado-metricas-${++phones}` } });
  const c = await db.conversation.create({ data: { customerId: customer.id, status: "SIN_ASIGNAR", source: "EMOZION" } });
  for (const [at, toStatus, assignee] of history) {
    await db.conversationStateHistory.create({ data: { conversationId: c.id, toStatus, changedAt: new Date(at), externalAssigneeType: assignee } });
  }
  return c.id;
}
let msgs = 0;
async function say(db: PrismaClient, conversationId: string, lines: Array<[ConversationMessageAuthor, Date, boolean?]>) {
  await db.conversationMessage.createMany({
    data: lines.map(([author, sentAt, isPrivate]) => ({ conversationId, author, sentAt, isPrivate: isPrivate === true, body: "texto inventado", externalMessageId: `metricas-${++msgs}` })),
  });
}

async function main() {
  const sql = statements();
  await check("el archivo tiene las diez consultas, M1 a M9 y la segunda de M8", () => {
    assert.deepEqual([...sql.keys()], ["M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M8b", "M9"]);
  });

  await withEphemeralDb("tkl_agent_metricas_sombra_smoke", async (db) => {
    const run = async (label: string, day: string) => plain(await db.$queryRawUnsafe<Row[]>(forDay(sql.get(label)!, day)));

    // ---- M1, 10/03/2031 ----
    const D1 = "2031-03-10";
    const a = await conversation(db);
    await say(db, a, [
      ["CUSTOMER", art("2031-03-09", "23:59:30")],   // antes del período
      ["CUSTOMER", art(D1, "00:00:10")],             // sigue al anterior: no es turno nuevo
      ["CUSTOMER", art(D1, "10:00:00")],             // turno
      ["BOT", art(D1, "10:00:20")],
      ["CUSTOMER", art(D1, "10:00:30"), true],       // nota privada: no cuenta ni corta
      ["CUSTOMER", art(D1, "10:00:40")],             // el bot cortó: turno
      ["CUSTOMER", art(D1, "11:00:00")],             // turno
      ["CUSTOMER", art(D1, "11:01:00")],             // 60 s justos: turno
    ]);
    const b = await conversation(db);
    await say(db, b, [["CUSTOMER", art(D1, "20:00:00")], ["CUSTOMER", art(D1, "20:00:59")]]); // un solo turno
    await check("M1: el mensaje anterior al período, el bot que corta y los 60 s justos", async () => {
      assert.deepEqual(await run("M1", D1), [
        { dia: D1, franja: "manana", mensajes: 4, conversaciones: 1, turnos: 4 },
        { dia: D1, franja: "noche", mensajes: 3, conversaciones: 2, turnos: 1 },
      ]);
    });

    // ---- M2, 11/03/2031 ----
    const D2 = "2031-03-11", before = art(D2, "14:00:00").toISOString(), prevDay = art("2031-03-10", "09:00:00").toISOString();
    const menuThenFree = await conversation(db, [[prevDay, "SIN_ASIGNAR", null]]);
    await say(db, menuThenFree, [["CUSTOMER", art(D2, "10:00:00")], ["BOT", art(D2, "10:00:20")], ["CUSTOMER", art(D2, "10:00:40")]]);
    const pending = await conversation(db, [[before, "PENDIENTE", null]]);
    await say(db, pending, [["CUSTOMER", art(D2, "15:00:00")]]);
    const botAfter = await conversation(db, [[before, "SIN_ASIGNAR", null]]);
    await say(db, botAfter, [["CUSTOMER", art(D2, "15:00:00")], ["BOT", art(D2, "15:00:05")]]);
    const assignedLater = await conversation(db, [[before, "SIN_ASIGNAR", null], [art(D2, "15:00:05").toISOString(), "ASIGNADA", "USER"]]);
    await say(db, assignedLater, [["CUSTOMER", art(D2, "15:00:00")]]);
    const resolved = await conversation(db, [[before, "RESUELTA", null]]);
    await say(db, resolved, [["CUSTOMER", art(D2, "15:00:00")]]);
    const operated = await conversation(db, [[before, "SIN_ASIGNAR", null]]);
    await say(db, operated, [["OPERATOR", art(D2, "14:30:00")], ["CUSTOMER", art(D2, "15:00:00")]]);
    const noHistory = await conversation(db);
    await say(db, noHistory, [["CUSTOMER", art(D2, "15:00:00")]]);
    await check("M2: sin la ventana de 10 s, y el menú como la compuerta 11 (pendiente o el bot después del turno)", async () => {
      const rows = await run("M2", D2);
      const by = Object.fromEntries(rows.map((r) => [`${r.donde}|${r.franja}`, [r.turnos, r.pct_del_total]]));
      assert.deepEqual(by, {
        "11 menu activo|manana": [1, 12.5],
        "habilitado para el agente|manana": [1, 12.5],
        "11 menu activo|tarde": [2, 25],
        "habilitado para el agente|tarde": [1, 12.5],  // la asignación llegó 5 s después: al llegar estaba habilitado
        "4 resuelta|tarde": [1, 12.5],
        "7 operador|tarde": [1, 12.5],
        "sin historial|tarde": [1, 12.5],
      });
    });

    // ---- M3, 12/03/2031 ----
    const D3 = "2031-03-12";
    const m1 = await conversation(db);
    await say(db, m1, [["BOT", art(D3, "09:00:00")], ["CUSTOMER", art(D3, "09:01:00")], ["BOT", art(D3, "09:02:00")], ["OPERATOR", art(D3, "09:10:00")], ["BOT", art(D3, "09:20:00")], ["CUSTOMER", art(D3, "09:30:00")]]);
    const m2 = await conversation(db);
    await say(db, m2, [["OPERATOR", art(D3, "10:00:00")], ["CUSTOMER", art(D3, "10:05:00")], ["BOT", art(D3, "10:06:00")]]);
    const m3 = await conversation(db);
    await say(db, m3, [["CUSTOMER", art(D3, "11:00:00")], ["BOT", art(D3, "11:01:00")], ["BOT", art(D3, "11:02:00")], ["CUSTOMER", art(D3, "11:03:00")], ["OPERATOR", art(D3, "11:21:00")]]);
    const m4 = await conversation(db);
    await say(db, m4, [["CUSTOMER", art(D3, "12:00:00")], ["BOT", art(D3, "12:01:00")]]);
    await check("M3: solo hasta que interviene una persona, y sin esperas negativas", async () => {
      assert.deepEqual(await run("M3", D3), [{
        conversaciones: 4, con_menu: 3, mensajes_del_menu_prom: 1.7, mensajes_del_cliente_prom: 1.3, llegaron_a_operador: 3, minutos_hasta_operador_mediana: 15,
      }]);
    });

    // ---- M4 a M9, 13/03/2031 ----
    const D4 = "2031-03-13", at = art(D4, "10:00:00");
    // Las columnas guardan UTC sin zona (como las escribe Prisma). En SQL directo va el texto en UTC, para que la zona de la base local no lo corra.
    const atUtc = at.toISOString().replace("Z", "");
    const agentConv = await conversation(db);
    // El cliente de Prisma de la copia no trae las tablas del agente: se cargan con SQL, como en el resto de las pruebas.
    await db.$executeRaw`INSERT INTO "AgentConversationState" ("conversationId") VALUES (${agentConv})`;
    const call = (n: number) => Array.from({ length: n }, () => ({ task: "classify", model: "modelo-inventado", inputTokens: 1, outputTokens: 1, ms: 1 }));
    interface T { status: string; action?: string; text?: string | null; template?: string; reason?: string; gate?: number; needsHuman?: boolean; checkAction?: string; checkReason?: string; failure?: string; decision: unknown }
    const turns: T[] = [
      /* T1  */ { status: "DECIDIDO", action: "reply", text: "inventado", template: "HOURS", reason: "HOURS", decision: { modelUsage: call(1), replaced: { phone: 1, email: 0 }, verification: { failedRule: null, secondReading: "supported", rejections: [{ rule: "TOO_LONG" }], retried: true } } },
      /* T2  */ { status: "DECIDIDO", action: "reply", text: "inventado", template: "ORDER_ASK_MODE", reason: "ORDER_QUESTION", decision: { modelUsage: call(1) } },
      /* T3  */ { status: "DECIDIDO", action: "derive", text: "inventado", reason: "DRAFT_REJECTED", needsHuman: true, decision: { modelUsage: call(2), replaced: { phone: 2 }, verification: { failedRule: "UNSUPPORTED_FACT", secondReading: "not_run", rejections: [{ rule: "UNSUPPORTED_FACT" }, { rule: "TOO_LONG" }], retried: true } } },
      /* T4  */ { status: "DECIDIDO", action: "derive", text: null, reason: "MODEL_ERROR", needsHuman: true, decision: { modelUsage: [], replaced: { dni: 1 } } },
      /* T5  */ { status: "REEMPLAZADO", action: "reply", text: "inventado", template: "HOURS", decision: { modelUsage: call(1) } },
      /* T6  */ { status: "DESCARTADO", action: "reply", text: "inventado", template: "HOURS", reason: "HOURS", checkAction: "discard", checkReason: "HUMAN_ASSIGNED", decision: { modelUsage: call(1) } },
      /* T7  */ { status: "DECIDIDO", action: "silent", gate: 11, reason: "MENU_ACTIVE", decision: { modelUsage: [] } },
      /* T8  */ { status: "FALLO", failure: "DB_TIMEOUT", decision: null },
      /* T9  */ { status: "DECIDIDO", action: "suggest", text: "inventado", reason: "TOPIC_DISABLED", needsHuman: true, decision: { modelUsage: call(1) } },
      /* T10 */ { status: "DECIDIDO", action: "reply", text: "inventado", template: "ORDER_TAKEN", reason: "ORDER_TAKEN", needsHuman: true, decision: { modelUsage: call(1) } },
    ];
    const insertTurn = (id: string, mode: string, ms: number, t: T) => db.$executeRaw`
      INSERT INTO "AgentTurn" (id, "conversationId", "triggerMessageId", mode, status, action, text, template, reason, gate, "needsHuman", "checkAction", "checkReason", failure, decision, ms, "createdAt")
      VALUES (${id}, ${agentConv}, ${`mensaje-${id}`}, ${mode}, ${t.status}, ${t.action ?? null}, ${t.text ?? null}, ${t.template ?? null}, ${t.reason ?? null}, ${t.gate ?? null}::int,
        ${t.needsHuman ?? false}, ${t.checkAction ?? null}, ${t.checkReason ?? null}, ${t.failure ?? null}, ${t.decision === null ? null : JSON.stringify(t.decision)}::jsonb, ${ms}, ${atUtc}::timestamp)`;
    for (const [i, t] of turns.entries()) await insertTurn(`turno-metricas-${i + 1}`, "sombra", 100 * (i + 1), t);
    // Otro modo: no entra en ninguna métrica de la sombra.
    await insertTurn("turno-metricas-otro-modo", "sugerencias", 99_999, { status: "DECIDIDO", action: "reply", text: "inventado", template: "HOURS", decision: { modelUsage: call(3), replaced: { phone: 9 } } });

    await check("M4: respuesta generada, aclaración, derivación (con texto), resolución potencial y a una persona, separadas; solo vigentes", async () => {
      assert.deepEqual(await run("M4", D4), [{
        dia: D4, turnos: 10, reemplazados: 1, vigentes: 9, decididos: 7,
        llegaron_al_modelo: 7, llegaron_con_error: 1, sin_modelo: 1,
        respuesta_generada: 4, aclaracion: 1, derivacion: 2, derivacion_con_texto: 1, resolucion_potencial: 1,
        a_una_persona: 4, sugerencia: 1, callado: 1, descartados: 1, con_fallo: 1,
      }]);
    });
    await check("M5: en un descarte manda el motivo de la revalidación; la falla del modelo cuenta como con modelo", async () => {
      const rows = await run("M5", D4);
      const by = (status: string, motivo: string) => rows.filter((r) => r.status === status && r.motivo === motivo).map((r) => [r.etapa, r.turnos]);
      assert.deepEqual(by("DESCARTADO", "HUMAN_ASSIGNED"), [["con modelo", 1]]);
      assert.deepEqual(by("DESCARTADO", "HOURS"), []);
      assert.deepEqual(by("DECIDIDO", "MODEL_ERROR"), [["con modelo", 1]]);
      assert.deepEqual(by("DECIDIDO", "MENU_ACTIVE"), [["antes del modelo", 1]]);
      assert.deepEqual(by("FALLO", "DB_TIMEOUT"), [["sin detalle", 1]]);
      assert.equal(rows.reduce((s, r) => s + (r.turnos as number), 0), 10);
    });
    await check("M6: la derivación con texto no es «sin respuesta»; el otro modo no entra", async () => {
      assert.deepEqual(await run("M6", D4), [
        { tipo: "phone", turnos: 2, reemplazos: 3, sin_respuesta: 0 },
        { tipo: "dni", turnos: 1, reemplazos: 1, sin_respuesta: 1 },
      ]);
    });
    await check("M7: la causa del reintento sale de la primera regla rechazada", async () => {
      assert.deepEqual(await run("M7", D4), [
        { causa_del_reintento: "-", regla_final: "-", segunda_lectura: "-", con_reintento: 0, turnos: 7 },
        { causa_del_reintento: "TOO_LONG", regla_final: "-", segunda_lectura: "supported", con_reintento: 1, turnos: 1 },
        { causa_del_reintento: "UNSUPPORTED_FACT", regla_final: "UNSUPPORTED_FACT", segunda_lectura: "not_run", con_reintento: 1, turnos: 1 },
      ]);
    });

    let calls = 0;
    const call8 = (conversationId: string | null, task: string, model: string, costMicroUsd: number | null, ms: number, source = "sombra") =>
      db.$executeRaw`INSERT INTO "AgentModelCall" (id, "conversationId", task, model, result, "inputTokens", "outputTokens", ms, "costMicroUsd", source, "createdAt")
        VALUES (${`llamada-${++calls}`}, ${conversationId}, ${task}, ${model}, 'ok', 10, 5, ${ms}, ${costMicroUsd}::int, ${source}, ${atUtc}::timestamp)`;
    await call8("conversacion-inventada-x", "classify", "modelo-inventado", 1000, 100);
    await call8("conversacion-inventada-x", "draft", "modelo-inventado", 2049, 300);
    await call8("conversacion-inventada-y", "verify", "modelo-sin-precio", null, 50);
    await call8("conversacion-inventada-z", "classify", "modelo-inventado", 900_000, 10, "probar");
    await check("M8: gasto con precio, llamadas sin precio aparte, el modelo, y dividir antes de redondear", async () => {
      assert.deepEqual(await run("M8", D4), [
        { dia: D4, franja: "manana", tarea: "classify", modelo: "modelo-inventado", llamadas: 1, sin_precio: 0, usd_con_precio: 0.001, conversaciones: 1, ms_prom: 100 },
        { dia: D4, franja: "manana", tarea: "draft", modelo: "modelo-inventado", llamadas: 1, sin_precio: 0, usd_con_precio: 0.002, conversaciones: 1, ms_prom: 300 },
        { dia: D4, franja: "manana", tarea: "verify", modelo: "modelo-sin-precio", llamadas: 1, sin_precio: 1, usd_con_precio: 0, conversaciones: 1, ms_prom: 50 },
      ]);
      // 3049 millonésimas: redondeado antes daría 0.0030 / 4 = 0.00075; dividido antes, 0.00076.
      assert.deepEqual(await run("M8b", D4), [{
        usd_con_precio: 0.003, llamadas_con_precio: 2, llamadas_sin_precio: 1, conversaciones_con_precio: 1, respuestas_generadas: 4,
        usd_por_conversacion: 0.00305, usd_por_respuesta: 0.00076,
      }]);
    });
    await check("M9: mediana, p95 y máximo del tiempo de los turnos de la sombra", async () => {
      assert.deepEqual(await run("M9", D4), [{ dia: D4, turnos: 10, ms_mediana: 500, ms_p95: 1000, ms_max: 1000 }]);
    });
  });

  console.log(`\nmetricas-sombra smoke: ${pass} ok, ${fails.length} fail`);
  if (fails.length) process.exit(1);
}

void main();
