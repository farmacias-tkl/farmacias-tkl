/**
 * SMOKE de la prueba de fuga contra una base Postgres LOCAL EFÍMERA (nunca Neon). Todos los
 * datos son inventados: nombres, documentos, teléfonos, direcciones y obras sociales no existen.
 *
 *   npx tsx src/lib/agent/leak-test/service.smoke.ts
 */
import assert from "node:assert/strict";
import type { PrismaClient } from "@prisma/client";
import { withEphemeralDb } from "../../call-center/metrics/smoke-db";
import { contentHash } from "../knowledge/schema";
import { sampleContent } from "../knowledge/fixture";
import { FILTER_FINGERPRINT } from "./fingerprint";

let pass = 0;
const fails: string[] = [];
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fails.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const NOW = new Date("2026-12-07T15:00:00.000Z");
const DAY = 86_400_000;
const minutesAgo = (n: number, from = NOW) => new Date(from.getTime() - n * 60_000);

/** Lo que no puede quedar guardado ni salir en ningún lado: los datos inventados de los clientes. */
const SECRETS = ["30111222", "Lunoria", "Brumazul", "lunoria@example.com", "Obra Social Alfa", "Alfa Salud", "Calle Inventada 742", "5555 0101", "Nubalia"];
const QUOTAS = { menu: 1, obra_social: 1, receta: 1, largo: 1, azar: 2 };

type Msg = { author: "CUSTOMER" | "BOT" | "OPERATOR"; body: string | null; isPrivate?: boolean };

async function main() {
  await withEphemeralDb(`tkl_agent_leak_test_smoke_${process.pid}`, async (prisma: PrismaClient) => {
    const service = await import("./service");
    const { confirmKnowledgeVersion } = await import("../knowledge/service");

    const mkUser = (name: string, role: "OWNER" | "ADMIN" | "SUPERVISOR") =>
      prisma.user.create({ data: { email: `${name}@example.com`, name: `${name} inventada`, passwordHash: "x", role } });
    const ana = await mkUser("supervision-a", "SUPERVISOR");
    const bea = await mkUser("supervision-b", "SUPERVISOR");
    const admin = await mkUser("administracion", "ADMIN");

    let n = 0;
    const conversation = async (displayName: string | null, messages: Msg[], at = minutesAgo(600)) => {
      const customer = await prisma.customer.create({ data: { phone: `telefono-inventado-${++n}`, displayName } });
      const conv = await prisma.conversation.create({ data: { customerId: customer.id, status: "RESUELTA", source: "EMOZION", createdAt: at } });
      await prisma.conversationMessage.createMany({
        data: messages.map((m, i) => ({ conversationId: conv.id, author: m.author, body: m.body, isPrivate: m.isPrivate ?? false, sentAt: new Date(at.getTime() + i * 60_000) })),
      });
      return conv.id;
    };

    const cMenu = await conversation("Lunoria Brumazul", [
      { author: "BOT", body: "Para seguir, ¿cuál es tu número de DNI?" },
      { author: "CUSTOMER", body: "30111222" },
      { author: "OPERATOR", body: "Gracias Lunoria, ya lo anoto" },
      { author: "OPERATOR", body: "ojo: la hija se llama Nubalia", isPrivate: true },
    ]);
    const cInsurer = await conversation("Persona Dos", [{ author: "CUSTOMER", body: "hola, tengo Obra Social Alfa (Alfa Salud), ¿me sirve?" }]);
    const cPrescription = await conversation("Persona Tres", [{ author: "CUSTOMER", body: "tengo una receta, la mando a lunoria@example.com" }]);
    const cLong = await conversation("Persona Cuatro", [{ author: "CUSTOMER", body: `quiero saber si tienen ${"una crema muy buena para la piel y ".repeat(8)}algo más. Vivo en Calle Inventada 742` }]);
    const cStopped = await conversation("Persona Cinco", [{ author: "CUSTOMER", body: "quiero vitamina D 100000 UI" }, { author: "CUSTOMER", body: "mi cel es 11 5555 0101" }]);
    const cPlain = await conversation("Persona Seis", [{ author: "CUSTOMER", body: "hola, ¿a qué hora abren?" }, { author: "CUSTOMER", body: null }]);
    const eligible = [cMenu, cInsurer, cPrescription, cLong, cStopped, cPlain];
    const cOld = await conversation("Persona Vieja", [{ author: "CUSTOMER", body: "hola, soy de hace mucho" }], new Date(NOW.getTime() - 40 * DAY));
    const cNotes = await conversation("Persona Notas", [{ author: "OPERATOR", body: "solo una nota", isPrivate: true }, { author: "CUSTOMER", body: null }]);

    const originals = async () => JSON.stringify({
      customers: await prisma.customer.findMany({ orderBy: { id: "asc" } }),
      conversations: await prisma.conversation.findMany({ orderBy: { id: "asc" } }),
      messages: await prisma.conversationMessage.findMany({ orderBy: { id: "asc" } }),
      history: await prisma.conversationStateHistory.findMany({ orderBy: { id: "asc" } }),
    });
    const before = await originals();

    const logged: string[] = [];
    const real = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
    const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
      console.log = console.error = console.warn = console.info = console.debug = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
      try { return await fn(); } finally { Object.assign(console, real); }
    };
    const start = (actor = ana.id, now = NOW, quotas = QUOTAS) => quiet(() => service.startLeakTestRun(prisma, { actorUserId: actor, now, quotas, seed: "semilla-de-prueba" }));
    const items = (runId: string) => prisma.agentLeakTestConversation.findMany({ where: { runId }, orderBy: { position: "asc" } });
    const itemOf = async (runId: string, conversationId: string) => (await items(runId)).find((i) => i.conversationId === conversationId)!;

    await check("sin conocimiento cargado no arranca: el filtro no tendría la lista de obras sociales", async () => {
      assert.deepEqual(await start(), { ok: false, code: "no_knowledge" });
      assert.equal(await prisma.agentLeakTestRun.count(), 0);
    });

    const content = sampleContent();
    const saved = await confirmKnowledgeVersion(prisma, { actorUserId: admin.id, baseNumber: null, expectedHash: contentHash(content), content });
    assert.ok(saved.ok);

    let runId = "";
    await check("dos pedidos a la vez: arranca una sola corrida", async () => {
      const results = await Promise.all([start(ana.id), start(bea.id)]);
      assert.equal(results.filter((r) => r.ok).length, 1);
      assert.deepEqual(results.find((r) => !r.ok), { ok: false, code: "run_open" });
      assert.equal(await prisma.agentLeakTestRun.count(), 1);
      const ok = results.find((r) => r.ok);
      assert.ok(ok?.ok);
      runId = ok.runId;
    });

    await check("con una corrida abierta no arranca otra", async () => {
      assert.deepEqual(await start(bea.id), { ok: false, code: "run_open" });
    });

    await check("la corrida guarda con qué se hizo: la huella del código, la versión del conocimiento y la ventana de 30 días", async () => {
      const run = await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: runId } });
      assert.equal(run.number, 1);
      assert.equal(run.status, "REVIEW");
      assert.equal(run.openSlot, "OPEN");
      assert.equal(run.filterFingerprint, FILTER_FINGERPRINT);
      assert.equal(run.knowledgeVersion, 1);
      assert.equal(run.sampleRequested, 6);
      assert.equal(run.sampleSize, 6);
      assert.equal(run.windowTo.getTime(), NOW.getTime());
      assert.equal(run.windowFrom.getTime(), NOW.getTime() - 30 * DAY);
    });

    await check("entran las conversaciones con un mensaje del cliente en los últimos 30 días; las viejas y las que no tienen texto, no", async () => {
      const ids = (await items(runId)).map((i) => i.conversationId).sort();
      assert.deepEqual(ids, [...eligible].sort());
      assert.equal(ids.includes(cOld), false);
      assert.equal(ids.includes(cNotes), false);
    });

    await check("cada grupo de la muestra toma las conversaciones que le corresponden", async () => {
      assert.equal((await itemOf(runId, cMenu)).stratum, "menu");
      assert.equal((await itemOf(runId, cInsurer)).stratum, "obra_social");
      assert.equal((await itemOf(runId, cPrescription)).stratum, "receta");
      assert.equal((await itemOf(runId, cLong)).stratum, "largo");
      assert.equal((await itemOf(runId, cStopped)).stratum, "azar");
      assert.equal((await itemOf(runId, cPlain)).stratum, "azar");
    });

    await check("lo guardado es el texto filtrado: ningún dato de los que el filtro reconoce, ni la nota interna", async () => {
      const all = JSON.stringify(await items(runId));
      for (const secret of SECRETS) assert.equal(all.includes(secret), false, "quedó guardado un dato");
      const menu = await itemOf(runId, cMenu);
      assert.deepEqual(menu.messages, [
        { author: "menu", text: "Para seguir, ¿cuál es tu número de DNI?", stopped: [] },
        { author: "cliente", text: "[DATO PERSONAL]", stopped: [] },
        { author: "operador", text: "Gracias [NOMBRE], ya lo anoto", stopped: [] },
      ]);
      assert.equal(menu.messageCount, 3);
      assert.deepEqual((menu.counts as { omitted: unknown }).omitted, { internalNotes: 1, withoutText: 0, unknownAuthor: 0 });
    });

    await check("el control final se guarda por mensaje", async () => {
      const stopped = await itemOf(runId, cStopped);
      assert.deepEqual((stopped.messages as { stopped: string[] }[]).map((m) => m.stopped), [["DIGITS"], []]);
      assert.equal(stopped.stoppedCount, 1);
    });

    await check("armar la corrida no cambia nada de las conversaciones, los mensajes ni los clientes", async () => {
      assert.equal(await originals(), before);
    });

    await check("queda una entrada de auditoría con cantidades y sin texto", async () => {
      const audit = await prisma.auditLog.findMany({ where: { entity: service.LEAK_TEST_AUDIT_ENTITY } });
      assert.equal(audit.length, 1);
      assert.equal(audit[0].action, service.LEAK_TEST_AUDIT.started);
      assert.equal(audit[0].entityId, runId);
      assert.equal(audit[0].userId, (await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: runId } })).startedByUserId);
      for (const secret of SECRETS) assert.equal(JSON.stringify(audit).includes(secret), false);
    });

    // ── La revisión ────────────────────────────────────────────────────────────────────
    const review = (itemId: string, actorUserId: string, body: unknown) => quiet(() => service.reviewLeakTestItem(prisma, { itemId, actorUserId, body, now: NOW }));
    const confirm = (itemId: string, actorUserId: string, body: unknown) => quiet(() => service.confirmLeakTestItem(prisma, { itemId, actorUserId, body, now: NOW }));
    const menu = await itemOf(runId, cMenu);
    const insurer = await itemOf(runId, cInsurer);
    const stoppedItem = await itemOf(runId, cStopped);

    await check("\"limpia\": queda quién y cuándo, y otra persona ya no la puede revisar", async () => {
      assert.deepEqual(await review(insurer.id, ana.id, { verdict: "CLEAN" }), { ok: true });
      const row = await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: insurer.id } });
      assert.equal(row.review, "CLEAN");
      assert.equal(row.reviewedByUserId, ana.id);
      assert.equal(row.reviewedAt?.getTime(), NOW.getTime());
      assert.deepEqual(await review(insurer.id, bea.id, { verdict: "LEAK", flags: [{ i: 0, kind: "obra_social" }] }), { ok: false, code: "conflict" });
    });

    await check("dos personas revisan la misma a la vez: vale una sola revisión", async () => {
      const plain = await itemOf(runId, cPlain);
      const results = await Promise.all([review(plain.id, ana.id, { verdict: "CLEAN" }), review(plain.id, bea.id, { verdict: "CLEAN" })]);
      assert.equal(results.filter((r) => r.ok).length, 1);
      assert.deepEqual(results.find((r) => !r.ok), { ok: false, code: "conflict" });
    });

    await check("\"quedó un dato\" sin marca, con un tipo que no existe, con texto o en un mensaje que no existe: no se guarda", async () => {
      for (const body of [{ verdict: "LEAK", flags: [] }, { verdict: "LEAK", flags: [{ i: 0, kind: "apellido" }] }, { verdict: "LEAK", flags: [{ i: 0, kind: "nombre" }], note: "Nubalia" }, { verdict: "LEAK", flags: [{ i: 3, kind: "nombre" }] }]) {
        assert.deepEqual(await review(menu.id, ana.id, body), { ok: false, code: "invalid" });
      }
      assert.equal((await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: menu.id } })).review, null);
    });

    await check("\"quedó un dato\": la marca guarda el mensaje, el tipo, de quién es y si el control lo frena", async () => {
      assert.deepEqual(await review(menu.id, ana.id, { verdict: "LEAK", flags: [{ i: 2, kind: "nombre" }] }), { ok: true });
      assert.deepEqual(await review(stoppedItem.id, ana.id, { verdict: "LEAK", flags: [{ i: 0, kind: "otro" }, { i: 1, kind: "telefono" }] }), { ok: true });
      const row = await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: stoppedItem.id } });
      assert.deepEqual(row.flags, [{ i: 0, kind: "otro", author: "cliente", stopped: true }, { i: 1, kind: "telefono", author: "cliente", stopped: false }]);
    });

    await check("quien marcó no puede confirmar lo suyo: confirma una segunda persona", async () => {
      assert.deepEqual(await confirm(menu.id, ana.id, { confirmed: [2] }), { ok: false, code: "same_reviewer" });
      assert.deepEqual(await confirm(menu.id, bea.id, { confirmed: [9] }), { ok: false, code: "invalid" });
      assert.deepEqual(await confirm(menu.id, bea.id, { confirmed: [2] }), { ok: true });
      const row = await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: menu.id } });
      assert.equal(row.confirmation, "CONFIRMED");
      assert.equal(row.confirmedByUserId, bea.id);
      assert.deepEqual(row.confirmedFlags, [{ i: 2, kind: "nombre", author: "operador", stopped: false }]);
      assert.deepEqual(await confirm(menu.id, admin.id, { confirmed: [] }), { ok: false, code: "conflict" });
    });

    await check("una conversación limpia no se confirma, y una sin revisar tampoco", async () => {
      assert.deepEqual(await confirm(insurer.id, bea.id, { confirmed: [] }), { ok: false, code: "conflict" });
      assert.deepEqual(await confirm((await itemOf(runId, cLong)).id, bea.id, { confirmed: [] }), { ok: false, code: "conflict" });
    });

    await check("deshacer: solo quien revisó, y solo antes de que la confirmen", async () => {
      const undo = (itemId: string, actorUserId: string) => quiet(() => service.undoLeakTestReview(prisma, { itemId, actorUserId }));
      assert.deepEqual(await undo(insurer.id, bea.id), { ok: false, code: "not_yours" });
      assert.deepEqual(await undo(menu.id, ana.id), { ok: false, code: "conflict" });
      assert.deepEqual(await undo(insurer.id, ana.id), { ok: true });
      const row = await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: insurer.id } });
      assert.deepEqual([row.review, row.flags, row.reviewedByUserId, row.reviewedAt], [null, null, null, null]);
      assert.deepEqual(await review(insurer.id, bea.id, { verdict: "CLEAN" }), { ok: true });
    });

    await check("deshacer la confirmación: solo quien confirmó", async () => {
      const undo = (itemId: string, actorUserId: string) => quiet(() => service.undoLeakTestConfirmation(prisma, { itemId, actorUserId }));
      assert.deepEqual(await undo(menu.id, ana.id), { ok: false, code: "not_yours" });
      assert.deepEqual(await undo(menu.id, bea.id), { ok: true });
      const row = await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: menu.id } });
      assert.deepEqual([row.confirmation, row.confirmedFlags, row.confirmedByUserId, row.confirmedAt], [null, null, null, null]);
      assert.equal(row.review, "LEAK");
      assert.deepEqual(await confirm(menu.id, bea.id, { confirmed: [2] }), { ok: true });
    });

    await check("no se cierra con conversaciones sin revisar ni con marcas sin confirmar", async () => {
      const close = () => quiet(() => service.closeLeakTestRun(prisma, { runId, actorUserId: ana.id, now: NOW }));
      assert.deepEqual(await close(), { ok: false, code: "not_ready" });
      for (const id of [cPrescription, cLong]) assert.deepEqual(await review((await itemOf(runId, id)).id, bea.id, { verdict: "CLEAN" }), { ok: true });
      // Falta la segunda persona de la conversación con el mensaje frenado.
      assert.deepEqual(await close(), { ok: false, code: "not_ready" });
      assert.equal((await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: runId } })).status, "REVIEW");
    });

    await check("la segunda persona puede confirmar solo algunas de las marcas", async () => {
      assert.deepEqual(await confirm(stoppedItem.id, bea.id, { confirmed: [0] }), { ok: true });
      const row = await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: stoppedItem.id } });
      assert.equal(row.confirmation, "CONFIRMED");
      assert.deepEqual(row.confirmedFlags, [{ i: 0, kind: "otro", author: "cliente", stopped: true }]);
    });

    await check("el resumen y la regla de paso: un dato confirmado en un mensaje que llega al modelo y no pasa", async () => {
      const loaded = await quiet(() => service.loadLeakTestRun(prisma, runId));
      assert.ok(loaded);
      assert.equal(loaded.summary.conversations, 6);
      assert.equal(loaded.summary.confirmed, 2);
      assert.equal(loaded.summary.leaksReachingModel, 1);
      assert.equal(loaded.summary.leaksStoppedOnly, 1);
      assert.equal(loaded.summary.readyToClose, true);
      assert.equal(loaded.verdict, "open");
      assert.equal(JSON.stringify(loaded).includes("[NOMBRE]"), false, "la lista de la corrida no trae texto");
    });

    await check("cerrar: queda quién y cuándo, se libera el lugar y ya no se puede revisar", async () => {
      assert.deepEqual(await quiet(() => service.closeLeakTestRun(prisma, { runId, actorUserId: admin.id, now: NOW })), { ok: true });
      const run = await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: runId } });
      assert.deepEqual([run.status, run.openSlot, run.closedByUserId, run.closedAt?.getTime()], ["CLOSED", null, admin.id, NOW.getTime()]);
      assert.deepEqual(await quiet(() => service.closeLeakTestRun(prisma, { runId, actorUserId: admin.id, now: NOW })), { ok: false, code: "not_open" });
      assert.deepEqual(await review(insurer.id, ana.id, { verdict: "CLEAN" }), { ok: false, code: "run_closed" });
      assert.deepEqual(await quiet(() => service.undoLeakTestReview(prisma, { itemId: insurer.id, actorUserId: bea.id })), { ok: false, code: "run_closed" });
      assert.deepEqual(await quiet(() => service.undoLeakTestConfirmation(prisma, { itemId: menu.id, actorUserId: bea.id })), { ok: false, code: "run_closed" });
      assert.equal((await quiet(() => service.loadLeakTestRun(prisma, runId)))?.verdict, "failed");
      assert.deepEqual(await quiet(() => service.loadLeakTestGate(prisma)), { ok: false, reason: "failed", runNumber: 1 });
    });

    // ── La corrida siguiente ───────────────────────────────────────────────────────────
    await check("la corrida siguiente usa otras conversaciones: si no hay ninguna nueva, no arranca", async () => {
      assert.deepEqual(await start(), { ok: false, code: "no_conversations" });
      assert.equal(await prisma.agentLeakTestRun.count(), 1);
    });

    const fresh = [
      await conversation("Persona Siete", [{ author: "CUSTOMER", body: "hola, ¿tienen protector solar?" }]),
      await conversation("Persona Ocho", [{ author: "CUSTOMER", body: "buenas, ¿hacen descuentos?" }]),
    ];
    let secondRun = "";
    await check("con conversaciones nuevas arranca la corrida 2, solo con las nuevas", async () => {
      const r = await start(bea.id);
      assert.ok(r.ok);
      secondRun = r.runId;
      assert.equal(r.number, 2);
      assert.deepEqual((await items(secondRun)).map((i) => i.conversationId).sort(), [...fresh].sort());
    });

    await check("el texto de una corrida se puede leer mientras está abierta", async () => {
      const detail = await quiet(() => service.loadLeakTestItem(prisma, { runId: secondRun, position: 1, now: NOW }));
      assert.ok(detail);
      assert.equal(detail.textAvailable, true);
      assert.equal(detail.messages?.length, 1);
    });

    await check("descartar: el texto se vacía en el momento, quedan las cantidades y se puede armar otra", async () => {
      assert.deepEqual(await quiet(() => service.discardLeakTestRun(prisma, { runId: secondRun, actorUserId: ana.id, now: NOW })), { ok: true });
      const run = await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: secondRun } });
      assert.deepEqual([run.status, run.openSlot, run.textPurgedAt?.getTime()], ["DISCARDED", null, NOW.getTime()]);
      const rows = await items(secondRun);
      assert.equal(rows.length, 2);
      for (const row of rows) { assert.deepEqual(row.messages, []); assert.equal(row.messageCount, 1); }
      const detail = await quiet(() => service.loadLeakTestItem(prisma, { runId: secondRun, position: 1, now: NOW }));
      assert.equal(detail?.textAvailable, false);
      assert.equal(detail?.messages, null);
      assert.deepEqual(await quiet(() => service.discardLeakTestRun(prisma, { runId: secondRun, actorUserId: ana.id, now: NOW })), { ok: false, code: "not_open" });
      assert.deepEqual(await quiet(() => service.loadLeakTestGate(prisma)), { ok: false, reason: "failed", runNumber: 1 });
    });

    // ── El borrado a los 30 días ───────────────────────────────────────────────────────
    await check("a los 29 días de cerrada la revisión el texto sigue; no se borra antes", async () => {
      const day29 = new Date(NOW.getTime() + 29 * DAY);
      assert.equal(await quiet(() => service.purgeExpiredLeakTestText(prisma, day29)), 0);
      assert.equal((await quiet(() => service.loadLeakTestItem(prisma, { runId, position: menu.position, now: day29 })))?.textAvailable, true);
    });

    await check("a los 30 días el texto ya no se muestra, aunque el borrado todavía no haya corrido", async () => {
      const day30 = new Date(NOW.getTime() + 30 * DAY);
      const detail = await quiet(() => service.loadLeakTestItem(prisma, { runId, position: menu.position, now: day30 }));
      assert.equal(detail?.textAvailable, false);
      assert.equal(detail?.messages, null);
      assert.notDeepEqual((await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: menu.id } })).messages, []);
    });

    await check("el borrado vacía el texto de las corridas cerradas hace 30 días y deja las cantidades, las marcas y el resultado", async () => {
      const day30 = new Date(NOW.getTime() + 30 * DAY);
      assert.equal(await quiet(() => service.purgeExpiredLeakTestText(prisma, day30)), 1);
      const run = await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: runId } });
      assert.equal(run.textPurgedAt?.getTime(), day30.getTime());
      const rows = await items(runId);
      for (const row of rows) assert.deepEqual(row.messages, []);
      const kept = rows.find((r) => r.id === menu.id)!;
      assert.deepEqual([kept.messageCount, kept.review, kept.confirmation], [3, "LEAK", "CONFIRMED"]);
      assert.deepEqual(kept.confirmedFlags, [{ i: 2, kind: "nombre", author: "operador", stopped: false }]);
      assert.equal((await quiet(() => service.loadLeakTestRun(prisma, runId)))?.verdict, "failed");
      assert.equal(await quiet(() => service.purgeExpiredLeakTestText(prisma, day30)), 0);
    });

    // ── Una corrida que pasa ───────────────────────────────────────────────────────────
    await check("una corrida completa, revisada y sin datos cumple la regla de paso", async () => {
      for (let i = 0; i < 3; i++) await conversation(`Persona Nueva ${i}`, [{ author: "CUSTOMER", body: "hola, ¿tienen alcohol en gel?" }]);
      const r = await start(ana.id, NOW, { menu: 0, obra_social: 0, receta: 0, largo: 0, azar: 3 });
      assert.ok(r.ok);
      const [first, ...rest] = await items(r.runId);
      // Una marca que la segunda persona no confirma: la conversación no cuenta como con dato.
      assert.deepEqual(await review(first.id, ana.id, { verdict: "LEAK", flags: [{ i: 0, kind: "otro" }] }), { ok: true });
      assert.deepEqual(await confirm(first.id, bea.id, { confirmed: [] }), { ok: true });
      assert.equal((await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: first.id } })).confirmation, "REJECTED");
      for (const row of rest) assert.deepEqual(await review(row.id, ana.id, { verdict: "CLEAN" }), { ok: true });
      assert.deepEqual(await quiet(() => service.closeLeakTestRun(prisma, { runId: r.runId, actorUserId: ana.id, now: NOW })), { ok: true });
      assert.equal((await quiet(() => service.loadLeakTestRun(prisma, r.runId)))?.verdict, "passed");
      assert.deepEqual(await quiet(() => service.loadLeakTestGate(prisma)), { ok: true, runNumber: r.number });
      const runs = await quiet(() => service.listLeakTestRuns(prisma));
      assert.deepEqual(runs.map((x) => [x.number, x.verdict]), [[3, "passed"], [2, "discarded"], [1, "failed"]]);
    });

    await check("en todo el recorrido el servicio no escribió nada en el registro, y la auditoría no lleva texto", async () => {
      assert.deepEqual(logged, []);
      const audit = JSON.stringify(await prisma.auditLog.findMany({ where: { entity: service.LEAK_TEST_AUDIT_ENTITY } }));
      for (const secret of [...SECRETS, "[NOMBRE]", "protector solar"]) assert.equal(audit.includes(secret), false);
    });

    await check("al final las conversaciones originales del principio siguen iguales", async () => {
      const now = JSON.parse(await originals()) as { messages: { conversationId: string }[] };
      const then = JSON.parse(before) as { messages: { conversationId: string }[] };
      const ids = new Set([...eligible, cOld, cNotes]);
      assert.deepEqual(now.messages.filter((m) => ids.has(m.conversationId)), then.messages);
    });
  });

  console.log(`\nleak-test/service smoke: ${pass} ok, ${fails.length} fail`);
  if (fails.length) process.exit(1);
}
void main();
