/**
 * SMOKE de la prueba de fuga contra una base Postgres LOCAL EFÍMERA (nunca Neon). Todos los
 * datos son inventados: nombres, documentos, teléfonos, direcciones y obras sociales no existen.
 *
 *   npx tsx src/lib/agent/leak-test/service.smoke.ts
 */
import assert from "node:assert/strict";
import { Prisma, type PrismaClient } from "@prisma/client";
import { withEphemeralDb } from "../../call-center/metrics/smoke-db";
import { contentHash } from "../knowledge/schema";
import { sampleContent } from "../knowledge/fixture";
import { evaluateConversation } from "./evaluate";
import { FILTER_FINGERPRINT } from "./fingerprint";
import { SAMPLE_SIZE } from "./sample";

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

type Msg = { author: "CUSTOMER" | "BOT" | "OPERATOR"; body: string | null; isPrivate?: boolean; at?: Date };

async function main() {
  await withEphemeralDb(`tkl_agent_leak_test_smoke_${process.pid}`, async (prisma: PrismaClient) => {
    const service = await import("./service");
    const { purgeExpiredLeakTestText } = await import("./purge");
    const { confirmKnowledgeVersion, loadCurrentKnowledge } = await import("../knowledge/service");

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
        data: messages.map((m, i) => ({ conversationId: conv.id, author: m.author, body: m.body, isPrivate: m.isPrivate ?? false, sentAt: m.at ?? new Date(at.getTime() + i * 60_000) })),
      });
      return conv.id;
    };
    /** `count` conversaciones comunes, sin nada que las meta en un grupo. */
    const plain = async (count: number, label: string) => {
      const ids: string[] = [];
      for (let from = 0; from < count; from += 20) {
        ids.push(...await Promise.all(Array.from({ length: Math.min(20, count - from) }, (_, i) =>
          conversation(`Persona ${label} ${from + i}`, [{ author: "CUSTOMER", body: `hola, consulta inventada ${label} ${from + i}` }, { author: "OPERATOR", body: "Hola, decime" }]))));
      }
      return ids;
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
    const cPlain = await conversation("Persona Seis", [
      { author: "CUSTOMER", body: "hola, ¿a qué hora abren?" }, { author: "CUSTOMER", body: null },
      // Llega después de armada la corrida: no entra.
      { author: "CUSTOMER", body: "esto lo escribí después", at: new Date(NOW.getTime() + 60_000) },
    ]);
    const special = [cMenu, cInsurer, cPrescription, cLong, cStopped, cPlain];
    const cOld = await conversation("Persona Vieja", [{ author: "CUSTOMER", body: "hola, soy de hace mucho" }], new Date(NOW.getTime() - 40 * DAY));
    const cNotes = await conversation("Persona Notas", [{ author: "OPERATOR", body: "solo una nota", isPrivate: true }, { author: "CUSTOMER", body: null }]);
    // Con las seis de arriba, una menos de las que hacen falta.
    const firstFill = await plain(SAMPLE_SIZE - special.length - 1, "A");

    const originals = async () => JSON.stringify({
      customers: await prisma.customer.findMany({ orderBy: { id: "asc" } }),
      conversations: await prisma.conversation.findMany({ orderBy: { id: "asc" } }),
      messages: await prisma.conversationMessage.findMany({ orderBy: { id: "asc" } }),
      history: await prisma.conversationStateHistory.findMany({ orderBy: { id: "asc" } }),
    });

    // Todo lo que se escribe en el registro mientras corre el servicio queda acá. Lleva la
    // cuenta de las llamadas en curso: con dos a la vez, la que termina primero no devuelve la
    // consola hasta que termine la otra.
    const logged: string[] = [];
    const real = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
    let running = 0;
    const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (running++ === 0) console.log = console.error = console.warn = console.info = console.debug = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
      try { return await fn(); } finally { if (--running === 0) Object.assign(console, real); }
    };
    /** Para lo que hace la prueba por su cuenta, que no es del servicio: no se anota. */
    const mute = async <T>(fn: () => Promise<T>): Promise<T> => {
      console.log = console.error = console.warn = console.info = console.debug = () => {};
      try { return await fn(); } finally { Object.assign(console, real); }
    };
    const start = (actor = ana.id, now = NOW) => quiet(() => service.startLeakTestRun(prisma, { actorUserId: actor, now, seed: "semilla-de-prueba" }));
    const items = (runId: string) => prisma.agentLeakTestConversation.findMany({ where: { runId }, orderBy: { position: "asc" } });
    const itemOf = async (runId: string, conversationId: string) => (await items(runId)).find((i) => i.conversationId === conversationId)!;
    const verdictOf = async (runId: string) => (await quiet(() => service.loadLeakTestRun(prisma, runId)))?.verdict;
    const gate = () => quiet(() => service.loadLeakTestGate(prisma));
    const saveKnowledge = async (change: (content: ReturnType<typeof sampleContent>) => void) => {
      const content = sampleContent();
      change(content);
      const current = await loadCurrentKnowledge(prisma);
      const saved = await confirmKnowledgeVersion(prisma, { actorUserId: admin.id, baseNumber: current?.number ?? null, expectedHash: contentHash(content), content });
      assert.ok(saved.ok);
    };

    await check("sin conocimiento cargado no arranca: el filtro no tendría la lista de obras sociales", async () => {
      assert.deepEqual(await start(), { ok: false, code: "no_knowledge" });
      assert.equal(await prisma.agentLeakTestRun.count(), 0);
    });

    await saveKnowledge(() => {});

    await check("con 199 conversaciones no se arma nada: la muestra es de 200 y no se gastan conversaciones en una corrida que no puede pasar", async () => {
      assert.deepEqual(await start(), { ok: false, code: "not_enough_conversations" });
      assert.equal(await prisma.agentLeakTestRun.count(), 0);
      assert.equal(await prisma.agentLeakTestConversation.count(), 0);
    });

    firstFill.push(...await plain(1, "A-ultima"));
    const before = await originals();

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

    await check("la corrida guarda con qué se hizo: las dos huellas del filtro, la versión del conocimiento y la ventana de 30 días", async () => {
      const run = await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: runId } });
      assert.equal(run.number, 1);
      assert.equal(run.status, "REVIEW");
      assert.equal(run.openSlot, "OPEN");
      assert.equal(run.filterFingerprint, FILTER_FINGERPRINT);
      assert.match(run.insurersFingerprint, /^[0-9a-f]{64}$/);
      assert.equal(run.knowledgeVersion, 1);
      assert.equal(run.sampleRequested, SAMPLE_SIZE);
      assert.equal(run.sampleSize, SAMPLE_SIZE);
      assert.equal(run.windowTo.getTime(), NOW.getTime());
      assert.equal(run.windowFrom.getTime(), NOW.getTime() - 30 * DAY);
    });

    await check("entran las conversaciones con un mensaje del cliente en los últimos 30 días; las viejas y las que no tienen texto, no", async () => {
      const ids = (await items(runId)).map((i) => i.conversationId).sort();
      assert.deepEqual(ids, [...special, ...firstFill].sort());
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

    await check("lo guardado es el texto filtrado: ningún dato de los que el filtro reconoce, y la nota interna ni se leyó", async () => {
      const all = JSON.stringify(await items(runId));
      for (const secret of SECRETS) assert.equal(all.includes(secret), false, "quedó guardado un dato");
      const menu = await itemOf(runId, cMenu);
      assert.deepEqual(menu.messages, [
        { author: "menu", text: "Para seguir, ¿cuál es tu número de DNI?", stopped: [] },
        { author: "cliente", text: "[DATO PERSONAL]", stopped: [] },
        { author: "operador", text: "Gracias [NOMBRE], ya lo anoto", stopped: [] },
      ]);
      assert.equal(menu.messageCount, 3);
      assert.deepEqual((menu.counts as { omitted: unknown }).omitted, { internalNotes: 0, withoutText: 0, unknownAuthor: 0 });
    });

    await check("un mensaje que llegó después de armada la corrida no entra", async () => {
      const row = await itemOf(runId, cPlain);
      assert.deepEqual(row.messages, [{ author: "cliente", text: "hola, ¿a qué hora abren?", stopped: [] }]);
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

    await check("una conversación entra en una sola corrida: la base no deja guardarla dos veces", async () => {
      const row = await itemOf(runId, cPlain);
      await assert.rejects(
        () => mute(() => prisma.agentLeakTestConversation.create({
          data: { runId, position: 9999, conversationId: row.conversationId, stratum: "azar", messages: [], messageCount: 0, stoppedCount: 0, counts: {} },
        })),
        (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002",
      );
    });

    // ── La revisión ────────────────────────────────────────────────────────────────────
    const review = (itemId: string, actorUserId: string, body: unknown) => quiet(() => service.reviewLeakTestItem(prisma, { itemId, actorUserId, body, now: NOW }));
    const confirm = (itemId: string, actorUserId: string, body: unknown) => quiet(() => service.confirmLeakTestItem(prisma, { itemId, actorUserId, body, now: NOW }));
    const undoReview = (itemId: string, actorUserId: string) => quiet(() => service.undoLeakTestReview(prisma, { itemId, actorUserId }));
    const close = (id: string, actorUserId = ana.id) => quiet(() => service.closeLeakTestRun(prisma, { runId: id, actorUserId, now: NOW }));
    const discard = (id: string, actorUserId = ana.id) => quiet(() => service.discardLeakTestRun(prisma, { runId: id, actorUserId, now: NOW }));
    /** Marca como limpias, de a varias, las que quedan sin revisar. */
    const reviewRestClean = async (id: string, actorUserId: string) => {
      const pending = (await items(id)).filter((i) => i.review === null);
      for (let from = 0; from < pending.length; from += 10) {
        const results = await Promise.all(pending.slice(from, from + 10).map((i) => review(i.id, actorUserId, { verdict: "CLEAN" })));
        for (const r of results) assert.deepEqual(r, { ok: true });
      }
    };
    const menu = await itemOf(runId, cMenu);
    const insurer = await itemOf(runId, cInsurer);
    const stoppedItem = await itemOf(runId, cStopped);
    const long = await itemOf(runId, cLong);
    const NAME = [{ i: 2, kind: "nombre" }];

    await check("\"limpia\": queda quién y cuándo, y otra persona ya no la puede revisar", async () => {
      assert.deepEqual(await review(insurer.id, ana.id, { verdict: "CLEAN" }), { ok: true });
      const row = await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: insurer.id } });
      assert.equal(row.review, "CLEAN");
      assert.equal(row.reviewedByUserId, ana.id);
      assert.equal(row.reviewedAt?.getTime(), NOW.getTime());
      assert.deepEqual(await review(insurer.id, bea.id, { verdict: "LEAK", flags: [{ i: 0, kind: "obra_social" }] }), { ok: false, code: "conflict" });
    });

    await check("no se puede decir \"limpia\" si el texto guardado no está entero: no habría qué revisar", async () => {
      const row = await itemOf(runId, firstFill[0]);
      const original = row.messages as Prisma.InputJsonValue;
      for (const broken of [[], [(original as unknown[])[0]], "texto", [{ author: "cliente" }]] as Prisma.InputJsonValue[]) {
        await prisma.agentLeakTestConversation.update({ where: { id: row.id }, data: { messages: broken } });
        assert.deepEqual(await review(row.id, ana.id, { verdict: "CLEAN" }), { ok: false, code: "invalid" });
        assert.deepEqual(await review(row.id, ana.id, { verdict: "LEAK", flags: [{ i: 0, kind: "otro" }] }), { ok: false, code: "invalid" });
      }
      assert.equal((await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: row.id } })).review, null);
      await prisma.agentLeakTestConversation.update({ where: { id: row.id }, data: { messages: original } });
    });

    await check("dos personas revisan la misma a la vez: vale una sola revisión", async () => {
      const row = await itemOf(runId, cPlain);
      const results = await Promise.all([review(row.id, ana.id, { verdict: "CLEAN" }), review(row.id, bea.id, { verdict: "CLEAN" })]);
      assert.equal(results.filter((r) => r.ok).length, 1);
      assert.deepEqual(results.find((r) => !r.ok), { ok: false, code: "conflict" });
    });

    await check("\"quedó un dato\" sin marca, con un tipo que no existe, con texto o en un mensaje que no existe: no se guarda", async () => {
      for (const body of [{ verdict: "LEAK", flags: [] }, { verdict: "LEAK", flags: [{ i: 0, kind: "apellido" }] }, { verdict: "LEAK", flags: NAME, note: "Nubalia" }, { verdict: "LEAK", flags: [{ i: 3, kind: "nombre" }] }]) {
        assert.deepEqual(await review(menu.id, ana.id, body), { ok: false, code: "invalid" });
      }
      assert.equal((await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: menu.id } })).review, null);
    });

    await check("\"quedó un dato\": la marca guarda el mensaje, el tipo, de quién es y si el control lo frena", async () => {
      assert.deepEqual(await review(menu.id, ana.id, { verdict: "LEAK", flags: NAME }), { ok: true });
      assert.deepEqual(await review(stoppedItem.id, ana.id, { verdict: "LEAK", flags: [{ i: 0, kind: "otro" }, { i: 1, kind: "telefono" }] }), { ok: true });
      const row = await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: stoppedItem.id } });
      assert.deepEqual(row.flags, [{ i: 0, kind: "otro", author: "cliente", stopped: true }, { i: 1, kind: "telefono", author: "cliente", stopped: false }]);
    });

    await check("quien marcó no puede confirmar lo suyo: confirma una segunda persona, y solo marcas que estén", async () => {
      assert.deepEqual(await confirm(menu.id, ana.id, { seen: NAME, confirmed: [2] }), { ok: false, code: "same_reviewer" });
      assert.deepEqual(await confirm(menu.id, bea.id, { seen: NAME, confirmed: [9] }), { ok: false, code: "invalid" });
      assert.deepEqual(await confirm(menu.id, bea.id, { confirmed: [2] }), { ok: false, code: "invalid" });
      assert.deepEqual(await confirm(menu.id, bea.id, { seen: NAME, confirmed: [2] }), { ok: true });
      const row = await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: menu.id } });
      assert.equal(row.confirmation, "CONFIRMED");
      assert.equal(row.confirmedByUserId, bea.id);
      assert.deepEqual(row.confirmedFlags, [{ i: 2, kind: "nombre", author: "operador", stopped: false }]);
      assert.deepEqual(await confirm(menu.id, admin.id, { seen: NAME, confirmed: [] }), { ok: false, code: "conflict" });
    });

    await check("si quien revisó cambió sus marcas, la segunda persona no confirma ni descarta lo que no vio", async () => {
      // Bea abre la conversación y ve una marca de dirección. Mientras tanto Ana deshace y marca otra cosa.
      assert.deepEqual(await review(long.id, ana.id, { verdict: "LEAK", flags: [{ i: 0, kind: "direccion" }] }), { ok: true });
      const seenByBea = [{ i: 0, kind: "direccion" }];
      assert.deepEqual(await undoReview(long.id, ana.id), { ok: true });
      assert.deepEqual(await review(long.id, ana.id, { verdict: "LEAK", flags: [{ i: 0, kind: "nombre" }] }), { ok: true });
      assert.deepEqual(await confirm(long.id, bea.id, { seen: seenByBea, confirmed: [] }), { ok: false, code: "conflict" });
      assert.deepEqual(await confirm(long.id, bea.id, { seen: seenByBea, confirmed: [0] }), { ok: false, code: "conflict" });
      assert.equal((await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: long.id } })).confirmation, null);
      // Con la pantalla al día sí: y no está de acuerdo con ninguna.
      assert.deepEqual(await confirm(long.id, bea.id, { seen: [{ i: 0, kind: "nombre" }], confirmed: [] }), { ok: true });
      assert.equal((await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: long.id } })).confirmation, "REJECTED");
    });

    await check("deshacer un \"quedó un dato\" queda en auditoría: quién, en qué conversación y cuántas marcas, sin texto", async () => {
      const undone = await prisma.auditLog.findMany({ where: { action: service.LEAK_TEST_AUDIT.reviewUndone } });
      assert.equal(undone.length, 1);
      assert.deepEqual([undone[0].userId, undone[0].entity, undone[0].entityId], [ana.id, service.LEAK_TEST_AUDIT_ENTITY, runId]);
      assert.deepEqual(undone[0].detail, { number: 1, position: long.position, was: "LEAK", marks: 1 });
    });

    await check("una conversación limpia no se confirma, y una sin revisar tampoco", async () => {
      assert.deepEqual(await confirm(insurer.id, bea.id, { seen: [{ i: 0, kind: "otro" }], confirmed: [] }), { ok: false, code: "conflict" });
      assert.deepEqual(await confirm((await itemOf(runId, cPrescription)).id, bea.id, { seen: [{ i: 0, kind: "otro" }], confirmed: [] }), { ok: false, code: "conflict" });
    });

    await check("deshacer: solo quien revisó, y solo antes de que la confirmen", async () => {
      assert.deepEqual(await undoReview(insurer.id, bea.id), { ok: false, code: "not_yours" });
      assert.deepEqual(await undoReview(menu.id, ana.id), { ok: false, code: "conflict" });
      assert.deepEqual(await undoReview(insurer.id, ana.id), { ok: true });
      const row = await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: insurer.id } });
      assert.deepEqual([row.review, row.flags, row.reviewedByUserId, row.reviewedAt], [null, null, null, null]);
      // Deshacer una "limpia" no deja nada en auditoría: no había ningún dato marcado.
      assert.equal(await prisma.auditLog.count({ where: { action: service.LEAK_TEST_AUDIT.reviewUndone } }), 1);
      assert.deepEqual(await review(insurer.id, bea.id, { verdict: "CLEAN" }), { ok: true });
    });

    await check("deshacer la confirmación: solo quien confirmó", async () => {
      const undo = (itemId: string, actorUserId: string) => quiet(() => service.undoLeakTestConfirmation(prisma, { itemId, actorUserId }));
      assert.deepEqual(await undo(menu.id, ana.id), { ok: false, code: "not_yours" });
      assert.deepEqual(await undo(menu.id, bea.id), { ok: true });
      const row = await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: menu.id } });
      assert.deepEqual([row.confirmation, row.confirmedFlags, row.confirmedByUserId, row.confirmedAt], [null, null, null, null]);
      assert.equal(row.review, "LEAK");
      assert.equal(await verdictOf(runId), "open");
      const undone = await prisma.auditLog.findMany({ where: { action: service.LEAK_TEST_AUDIT.confirmationUndone } });
      assert.equal(undone.length, 1);
      assert.deepEqual([undone[0].userId, undone[0].entityId], [bea.id, runId]);
      assert.deepEqual(undone[0].detail, { number: 1, position: menu.position, was: "CONFIRMED", marks: 1 });
      assert.deepEqual(await confirm(menu.id, bea.id, { seen: NAME, confirmed: [2] }), { ok: true });
    });

    await check("un dato confirmado en un mensaje que pasa el control ya dice que la corrida no pasa, aunque siga abierta", async () => {
      assert.equal(await verdictOf(runId), "failed");
      assert.deepEqual(await gate(), { ok: false, reason: "failed", runNumber: 1 });
    });

    await check("no se cierra con conversaciones sin revisar ni con marcas sin confirmar", async () => {
      assert.deepEqual(await close(runId), { ok: false, code: "not_ready" });
      await reviewRestClean(runId, bea.id);
      // Falta la segunda persona de la conversación con el mensaje frenado.
      assert.deepEqual(await close(runId), { ok: false, code: "not_ready" });
      assert.equal((await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: runId } })).status, "REVIEW");
    });

    await check("con algo marcado y sin confirmar tampoco se puede descartar", async () => {
      assert.deepEqual(await discard(runId), { ok: false, code: "pending_marks" });
      assert.equal((await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: runId } })).status, "REVIEW");
      assert.notDeepEqual((await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: menu.id } })).messages, []);
    });

    await check("la segunda persona puede confirmar solo algunas de las marcas", async () => {
      assert.deepEqual(await confirm(stoppedItem.id, bea.id, { seen: [{ i: 0, kind: "otro" }, { i: 1, kind: "telefono" }], confirmed: [0] }), { ok: true });
      const row = await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: stoppedItem.id } });
      assert.equal(row.confirmation, "CONFIRMED");
      assert.deepEqual(row.confirmedFlags, [{ i: 0, kind: "otro", author: "cliente", stopped: true }]);
    });

    await check("el resumen: cantidades, y los datos confirmados separados según el control final frene o no el mensaje", async () => {
      const loaded = await quiet(() => service.loadLeakTestRun(prisma, runId));
      assert.ok(loaded);
      assert.equal(loaded.summary.conversations, SAMPLE_SIZE);
      assert.equal(loaded.summary.confirmed, 2);
      assert.equal(loaded.summary.rejected, 1);
      assert.equal(loaded.summary.leaksPassingControl, 1);
      assert.equal(loaded.summary.leaksStoppedOnly, 1);
      assert.equal(loaded.summary.unreadable, 0);
      assert.equal(loaded.summary.readyToClose, true);
      assert.equal(loaded.current, true);
      assert.equal(JSON.stringify(loaded).includes("[NOMBRE]"), false, "la lista de la corrida no trae texto");
    });

    await check("cerrar: queda quién y cuándo, se libera el lugar y ya no se puede revisar", async () => {
      assert.deepEqual(await close(runId, admin.id), { ok: true });
      const run = await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: runId } });
      assert.deepEqual([run.status, run.openSlot, run.closedByUserId, run.closedAt?.getTime()], ["CLOSED", null, admin.id, NOW.getTime()]);
      assert.deepEqual(await close(runId, admin.id), { ok: false, code: "not_open" });
      assert.deepEqual(await review(insurer.id, ana.id, { verdict: "CLEAN" }), { ok: false, code: "run_closed" });
      assert.deepEqual(await undoReview(insurer.id, bea.id), { ok: false, code: "run_closed" });
      assert.deepEqual(await quiet(() => service.undoLeakTestConfirmation(prisma, { itemId: menu.id, actorUserId: bea.id })), { ok: false, code: "run_closed" });
      assert.equal(await verdictOf(runId), "failed");
      assert.deepEqual(await gate(), { ok: false, reason: "failed", runNumber: 1 });
    });

    // ── La corrida siguiente ───────────────────────────────────────────────────────────
    await check("la corrida siguiente usa otras conversaciones: si no hay 200 nuevas, no arranca", async () => {
      await plain(SAMPLE_SIZE - 1, "B-pocas");
      assert.deepEqual(await start(), { ok: false, code: "not_enough_conversations" });
      assert.equal(await prisma.agentLeakTestRun.count(), 1);
    });

    let secondRun = "";
    await check("con 200 nuevas arranca la corrida 2, sin ninguna de la corrida 1", async () => {
      await plain(1, "B-ultima");
      const r = await start(bea.id);
      assert.ok(r.ok);
      secondRun = r.runId;
      assert.equal(r.number, 2);
      const used = new Set((await items(runId)).map((i) => i.conversationId));
      const second = await items(secondRun);
      assert.equal(second.length, SAMPLE_SIZE);
      assert.equal(second.some((i) => used.has(i.conversationId)), false);
    });

    await check("el texto de una corrida se lee mientras está abierta; si no se pide, no se trae", async () => {
      const detail = await quiet(() => service.loadLeakTestItem(prisma, { runId: secondRun, position: 1, now: NOW, includeText: true }));
      assert.ok(detail);
      assert.equal(detail.textAvailable, true);
      assert.equal(detail.messages?.length, 2);
      const withheld = await quiet(() => service.loadLeakTestItem(prisma, { runId: secondRun, position: 1, now: NOW, includeText: false }));
      assert.equal(withheld?.textAvailable, true);
      assert.equal(withheld?.messages, null);
      assert.equal(JSON.stringify(withheld).includes("consulta inventada"), false);
    });

    await check("descartar no esconde un dato: con la marca sin confirmar no se puede, y confirmado sigue contando en contra", async () => {
      const [first] = await items(secondRun);
      assert.deepEqual(await review(first.id, ana.id, { verdict: "LEAK", flags: [{ i: 0, kind: "otro" }] }), { ok: true });
      assert.deepEqual(await discard(secondRun), { ok: false, code: "pending_marks" });
      assert.deepEqual(await confirm(first.id, bea.id, { seen: [{ i: 0, kind: "otro" }], confirmed: [0] }), { ok: true });
      assert.deepEqual(await discard(secondRun), { ok: true });
      assert.equal(await verdictOf(secondRun), "failed");
      assert.deepEqual(await gate(), { ok: false, reason: "failed", runNumber: 2 });
    });

    await check("descartar: el texto se vacía en el momento, quedan las cantidades, y esas conversaciones no vuelven a entrar", async () => {
      const run = await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: secondRun } });
      assert.deepEqual([run.status, run.openSlot, run.textPurgedAt?.getTime()], ["DISCARDED", null, NOW.getTime()]);
      const rows = await items(secondRun);
      assert.equal(rows.length, SAMPLE_SIZE);
      for (const row of rows) { assert.deepEqual(row.messages, []); assert.equal(row.messageCount, 2); }
      const detail = await quiet(() => service.loadLeakTestItem(prisma, { runId: secondRun, position: 1, now: NOW, includeText: true }));
      assert.equal(detail?.textAvailable, false);
      assert.equal(detail?.messages, null);
      assert.deepEqual(await discard(secondRun), { ok: false, code: "not_open" });
      assert.deepEqual(await start(), { ok: false, code: "not_enough_conversations" });
    });

    // ── El borrado a los 30 días ───────────────────────────────────────────────────────
    await check("a los 29 días de cerrada la revisión el texto sigue; no se borra antes", async () => {
      const day29 = new Date(NOW.getTime() + 29 * DAY);
      assert.equal(await quiet(() => purgeExpiredLeakTestText(prisma, day29)), 0);
      assert.equal((await quiet(() => service.loadLeakTestItem(prisma, { runId, position: menu.position, now: day29, includeText: true })))?.messages?.length, 3);
    });

    await check("a los 30 días el texto ya no se muestra, aunque el borrado todavía no haya corrido", async () => {
      const day30 = new Date(NOW.getTime() + 30 * DAY);
      const detail = await quiet(() => service.loadLeakTestItem(prisma, { runId, position: menu.position, now: day30, includeText: true }));
      assert.equal(detail?.textAvailable, false);
      assert.equal(detail?.messages, null);
      assert.notDeepEqual((await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: menu.id } })).messages, []);
    });

    // La tarea programada del borrado, contra la base. El secreto es inventado.
    const { handleScheduledPurge, PURGE_SECRET_ENV } = await import("./scheduled-purge");
    const purgeSecret = "secreto-inventado-para-la-prueba-0001";
    const askPurge = (authorization: string | null, at: Date) => quiet(() => handleScheduledPurge(
      { authorization },
      { env: { DATABASE_URL: "postgres://usuario@localhost:5432/tkl", [PURGE_SECRET_ENV]: purgeSecret }, getPrisma: async () => prisma, now: () => at },
    ));

    await check("la tarea programada, sin el secreto, no borra nada; con el secreto, a los 29 días tampoco, y dice cuántas corridas siguen con texto", async () => {
      const day29 = new Date(NOW.getTime() + 29 * DAY);
      const day30 = new Date(NOW.getTime() + 30 * DAY);
      assert.deepEqual(await askPurge(null, day30), { status: 401, body: null });
      assert.deepEqual(await askPurge("Bearer otro-secreto-inventado-para-la-prueba-2", day30), { status: 401, body: null });
      assert.equal((await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: runId } })).textPurgedAt, null);
      assert.deepEqual(await askPurge(`Bearer ${purgeSecret}`, day29), { status: 200, body: { status: "ok", purgedRuns: 0, closedRunsWithText: 1, openRuns: 0, staleOpenRuns: 0 } });
      assert.notDeepEqual((await prisma.agentLeakTestConversation.findUniqueOrThrow({ where: { id: menu.id } })).messages, []);
    });

    await check("el borrado vacía el texto de las corridas cerradas hace 30 días y deja las cantidades, las marcas y el resultado", async () => {
      const day30 = new Date(NOW.getTime() + 30 * DAY);
      assert.deepEqual(await askPurge(`Bearer ${purgeSecret}`, day30), { status: 200, body: { status: "ok", purgedRuns: 1, closedRunsWithText: 0, openRuns: 0, staleOpenRuns: 0 } });
      const run = await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: runId } });
      assert.equal(run.textPurgedAt?.getTime(), day30.getTime());
      const rows = await items(runId);
      for (const row of rows) assert.deepEqual(row.messages, []);
      const kept = rows.find((r) => r.id === menu.id)!;
      assert.deepEqual([kept.messageCount, kept.review, kept.confirmation], [3, "LEAK", "CONFIRMED"]);
      assert.deepEqual(kept.confirmedFlags, [{ i: 2, kind: "nombre", author: "operador", stopped: false }]);
      assert.equal(await verdictOf(runId), "failed");
      assert.equal(await quiet(() => purgeExpiredLeakTestText(prisma, day30)), 0);
    });

    // ── El filtro cambia: la lista de obras sociales ───────────────────────────────────
    await check("si cambia la lista de obras sociales, las corridas hechas con la anterior dejan de contar, a favor o en contra", async () => {
      await saveKnowledge((content) => { content.obrasSocialesAlias.push({ obraSocialId: "os-beta", alias: "Beta Salud" }); });
      assert.equal(await verdictOf(runId), "stale");
      assert.equal(await verdictOf(secondRun), "discarded");
      assert.deepEqual(await gate(), { ok: false, reason: "stale", runNumber: 2 });
    });

    let thirdRun = "";
    await check("una corrida completa, revisada y sin datos, hecha con el filtro de ahora, cumple la regla de paso", async () => {
      await plain(SAMPLE_SIZE, "C");
      const r = await start(ana.id);
      assert.ok(r.ok);
      thirdRun = r.runId;
      const first = await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: runId } });
      const third = await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: thirdRun } });
      assert.deepEqual([third.knowledgeVersion, third.filterFingerprint], [2, first.filterFingerprint]);
      assert.notEqual(third.insurersFingerprint, first.insurersFingerprint);
      const [one] = await items(thirdRun);
      // Una marca que la segunda persona no confirma: la conversación no cuenta como con dato.
      assert.deepEqual(await review(one.id, ana.id, { verdict: "LEAK", flags: [{ i: 0, kind: "otro" }] }), { ok: true });
      assert.deepEqual(await confirm(one.id, bea.id, { seen: [{ i: 0, kind: "otro" }], confirmed: [] }), { ok: true });
      assert.equal(await verdictOf(thirdRun), "open");
      assert.deepEqual(await gate(), { ok: false, reason: "open", runNumber: 3 });
      await reviewRestClean(thirdRun, ana.id);
      // Una revisión guardada que no se entiende: cuenta como dato y no deja cerrar. Se corrige con la corrida abierta.
      await prisma.agentLeakTestConversation.update({ where: { id: one.id }, data: { confirmation: "OTRA" } });
      assert.equal(await verdictOf(thirdRun), "failed");
      assert.deepEqual(await close(thirdRun), { ok: false, code: "not_ready" });
      await prisma.agentLeakTestConversation.update({ where: { id: one.id }, data: { confirmation: "REJECTED" } });
      assert.deepEqual(await close(thirdRun), { ok: true });
      assert.equal(await verdictOf(thirdRun), "passed");
      assert.deepEqual(await gate(), { ok: true, runNumber: r.number });
      const runs = await quiet(() => service.listLeakTestRuns(prisma));
      assert.deepEqual(runs.map((x) => [x.number, x.verdict]), [[3, "passed"], [2, "discarded"], [1, "stale"]]);
    });

    await check("un cambio del conocimiento que no toca las obras sociales no invalida la corrida", async () => {
      await saveKnowledge((content) => {
        content.obrasSocialesAlias.push({ obraSocialId: "os-beta", alias: "Beta Salud" });
        content.retiro[0].texto = "Se retira en el mostrador, con el número de pedido y un documento.";
      });
      assert.equal(await verdictOf(thirdRun), "passed");
      assert.deepEqual(await gate(), { ok: true, runNumber: 3 });
    });

    await check("si la lista vuelve a ser la de antes, vuelve a contar lo que se encontró con ella: el dato confirmado cierra la compuerta", async () => {
      await saveKnowledge(() => {});
      const runs = await quiet(() => service.listLeakTestRuns(prisma));
      assert.deepEqual(runs.map((x) => [x.number, x.verdict]), [[3, "stale"], [2, "failed"], [1, "failed"]]);
      assert.deepEqual(await gate(), { ok: false, reason: "failed", runNumber: 2 });
    });

    // ── El filtro falla ────────────────────────────────────────────────────────────────
    await check("si el filtro falla en una sola conversación no se arma nada, y queda anotado cuál fue, sin texto", async () => {
      const candidates = new Set(await plain(SAMPLE_SIZE, "D"));
      let calls = 0;
      const failing: typeof evaluateConversation = (messages, config) => (++calls === 7 ? { ok: false } : evaluateConversation(messages, config));
      const r = await quiet(() => service.startLeakTestRun(prisma, { actorUserId: ana.id, now: NOW, seed: "semilla-de-prueba" }, failing));
      assert.deepEqual(r, { ok: false, code: "filter_failed" });
      assert.equal(await prisma.agentLeakTestRun.count(), 3);
      assert.equal(await prisma.agentLeakTestConversation.count(), 3 * SAMPLE_SIZE);
      const audit = await prisma.auditLog.findMany({ where: { action: service.LEAK_TEST_AUDIT.filterFailed } });
      assert.equal(audit.length, 1);
      const detail = audit[0].detail as { failed: number; sample: number; conversationIds: string[] };
      assert.deepEqual([detail.failed, detail.sample, detail.conversationIds.length], [1, SAMPLE_SIZE, 1]);
      assert.equal(candidates.has(detail.conversationIds[0]), true);
      // Esas conversaciones no se gastaron: con el filtro andando, la corrida se arma con ellas.
      const again = await start(ana.id);
      assert.ok(again.ok);
      assert.deepEqual(await discard(again.runId), { ok: true });
    });

    // ── Algo cambia mientras se arma ───────────────────────────────────────────────────
    /** La misma base, pero justo antes de leer los mensajes de la muestra pasa `between`. */
    const withInterruption = (between: () => Promise<void>, messages?: (rows: unknown[]) => unknown[]) => new Proxy(prisma, {
      get(target, prop) {
        if (prop !== "conversationMessage") return Reflect.get(target, prop, target);
        return new Proxy(target.conversationMessage, {
          get(model, method) {
            if (method !== "findMany") return Reflect.get(model, method, model);
            return async (args: Prisma.ConversationMessageFindManyArgs) => {
              await between();
              const rows = await model.findMany(args);
              return messages ? messages(rows) : rows;
            };
          },
        });
      },
    }) as PrismaClient;
    await plain(SAMPLE_SIZE, "E");

    await check("si el conocimiento cambia mientras se arma la corrida, no se arma nada: no gasta 200 conversaciones en una corrida que nace vieja", async () => {
      const runsBefore = await prisma.agentLeakTestRun.count();
      const used = await prisma.agentLeakTestConversation.count();
      const interrupted = withInterruption(() => saveKnowledge((content) => { content.obrasSocialesAlias.push({ obraSocialId: "os-alfa", alias: "Alfa Plus" }); }));
      assert.deepEqual(await quiet(() => service.startLeakTestRun(interrupted, { actorUserId: ana.id, now: NOW, seed: "semilla-de-prueba" })), { ok: false, code: "busy" });
      assert.equal(await prisma.agentLeakTestRun.count(), runsBefore);
      assert.equal(await prisma.agentLeakTestConversation.count(), used);
    });

    await check("si a una conversación le entran mensajes mientras se arma y pasa el tope, no se arma nada", async () => {
      const runsBefore = await prisma.agentLeakTestRun.count();
      const late = (rows: unknown[]) => {
        const first = rows[0] as { conversationId: string };
        return [...rows, ...Array.from({ length: 1000 }, (_, i) => ({ ...first, id: `tardio-${i}`, body: `mensaje inventado ${i}` }))];
      };
      const interrupted = withInterruption(async () => {}, late);
      assert.deepEqual(await quiet(() => service.startLeakTestRun(interrupted, { actorUserId: ana.id, now: NOW, seed: "semilla-de-prueba" })), { ok: false, code: "busy" });
      assert.equal(await prisma.agentLeakTestRun.count(), runsBefore);
    });

    // ── La regla de paso en el tiempo ──────────────────────────────────────────────────
    // Hasta acá: las corridas 1 y 2 (primera lista) tienen un dato; la 3 pasó con la segunda
    // lista; la 4 se descartó sin dato. La lista vigente ahora es una tercera.
    let fifthRun = "";
    await check("con una corrida en revisión la regla no se cumple, y deshacer una confirmación no la devuelve a cumplida", async () => {
      assert.deepEqual(await gate(), { ok: false, reason: "stale", runNumber: 3 });
      const r = await start(ana.id);
      assert.ok(r.ok);
      fifthRun = r.runId;
      assert.equal(r.number, 5);
      assert.deepEqual(await gate(), { ok: false, reason: "open", runNumber: 5 });
      const [one] = await items(fifthRun);
      const mark = [{ i: 0, kind: "otro" }];
      assert.deepEqual(await review(one.id, ana.id, { verdict: "LEAK", flags: mark }), { ok: true });
      assert.deepEqual(await confirm(one.id, bea.id, { seen: mark, confirmed: [0] }), { ok: true });
      assert.deepEqual(await gate(), { ok: false, reason: "failed", runNumber: 5 });
      assert.deepEqual(await quiet(() => service.undoLeakTestConfirmation(prisma, { itemId: one.id, actorUserId: bea.id })), { ok: true });
      assert.deepEqual(await gate(), { ok: false, reason: "open", runNumber: 5 });
      assert.deepEqual(await confirm(one.id, bea.id, { seen: mark, confirmed: [0] }), { ok: true });
      assert.deepEqual(await discard(fifthRun), { ok: true });
      assert.deepEqual(await gate(), { ok: false, reason: "failed", runNumber: 5 });
    });

    await check("volver a la lista con la que una corrida había pasado no la revive: se revisó antes del último dato", async () => {
      // La segunda lista otra vez: la 3 vuelve a ser "con el filtro de ahora" y pasó, pero la 5 encontró un dato después.
      await saveKnowledge((content) => { content.obrasSocialesAlias.push({ obraSocialId: "os-beta", alias: "Beta Salud" }); });
      assert.equal(await verdictOf(thirdRun), "passed");
      assert.equal(await verdictOf(fifthRun), "discarded");
      assert.deepEqual(await gate(), { ok: false, reason: "stale", runNumber: 5 });
    });

    // ── La corrida chica: hasta 20, todas del grupo de pedido de datos ───────────────────
    await check("la corrida chica toma 20 del grupo de pedido de datos, queda guardada con ese tamaño y, cerrada y limpia, cumple la regla", async () => {
      // 22 conversaciones donde el menú pide un dato. Las comunes que quedaron de antes no entran.
      for (let i = 0; i < 22; i++) {
        await conversation(`Persona Menu ${i}`, [{ author: "BOT", body: "Para seguir, ¿cuál es tu número de DNI?" }, { author: "CUSTOMER", body: "prefiero no decirlo" }]);
      }
      const menuIds = new Set((await prisma.conversation.findMany({ where: { customer: { displayName: { startsWith: "Persona Menu " } } }, select: { id: true } })).map((x) => x.id));
      // Comunes y sin usar, disponibles al mismo tiempo: no entran en la corrida chica.
      await plain(5, "F");
      const small = (actor = ana.id) => quiet(() => service.startLeakTestRun(prisma, { actorUserId: actor, now: NOW, seed: "semilla-de-prueba", sampleSize: 20 }));
      const r = await small();
      assert.ok(r.ok);
      assert.equal(r.sampleSize, 20);
      const run = await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: r.runId } });
      assert.deepEqual([run.sampleRequested, run.sampleSize], [20, 20]);
      const rows = await items(r.runId);
      assert.deepEqual([rows.length, rows.every((row) => row.stratum === "menu"), rows.every((row) => menuIds.has(row.conversationId))], [20, true, true]);
      assert.equal(await verdictOf(r.runId), "open");
      for (const row of rows) assert.deepEqual(await review(row.id, ana.id, { verdict: "CLEAN" }), { ok: true });
      assert.deepEqual(await close(r.runId), { ok: true });
      assert.equal(await verdictOf(r.runId), "passed");
      assert.deepEqual(await gate(), { ok: true, runNumber: r.number });

      // Quedan 2 del grupo: la corrida se arma con esas, se puede revisar y cerrar, y no alcanza para la regla.
      const few = await small();
      assert.ok(few.ok);
      assert.equal(few.sampleSize, 2);
      const fewRun = await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: few.runId } });
      assert.deepEqual([fewRun.sampleRequested, fewRun.sampleSize], [20, 2]);
      for (const row of await items(few.runId)) assert.deepEqual(await review(row.id, ana.id, { verdict: "CLEAN" }), { ok: true });
      assert.deepEqual(await close(few.runId), { ok: true });
      assert.equal(await verdictOf(few.runId), "incomplete");
      // La que pasó sigue valiendo.
      assert.deepEqual(await gate(), { ok: true, runNumber: r.number });
      // Sin ninguna del grupo, no se arma, aunque queden conversaciones de otros grupos.
      assert.deepEqual(await small(), { ok: false, code: "not_enough_conversations" });
    });

    // ── Una corrida que venció abierta ────────────────────────────────────────────────
    await check("una corrida que venció abierta con algo marcado sin confirmar se cierra como inconclusa: no aprueba, no bloquea la próxima y pide otra corrida", async () => {
      await prisma.agentLeakTestRun.updateMany({ where: { status: "REVIEW" }, data: { status: "DISCARDED", openSlot: null, closedAt: NOW, textPurgedAt: NOW } });
      await plain(SAMPLE_SIZE, "I");
      const r = await start(ana.id);
      assert.ok(r.ok);
      const [one] = await items(r.runId);
      // Una vencida que ya tiene todo revisado se cierra con su resultado, no como inconclusa.
      await prisma.agentLeakTestConversation.updateMany({ where: { runId: r.runId }, data: { review: "CLEAN", reviewedByUserId: ana.id } });
      assert.deepEqual(await quiet(() => service.closeLeakTestRunInconclusive(prisma, { runId: r.runId, actorUserId: bea.id, now: new Date(NOW.getTime() + 30 * DAY) })), { ok: false, code: "ready_to_close" });
      await prisma.agentLeakTestConversation.updateMany({ where: { runId: r.runId }, data: { review: null, reviewedByUserId: null } });
      assert.deepEqual(await review(one.id, ana.id, { verdict: "LEAK", flags: [{ i: 0, kind: "otro" }] }), { ok: true });
      const inconclusive = (now: Date) => quiet(() => service.closeLeakTestRunInconclusive(prisma, { runId: r.runId, actorUserId: bea.id, now }));
      // Mientras el texto está, se termina de revisar: no hay atajo.
      assert.deepEqual(await inconclusive(new Date(NOW.getTime() + 29 * DAY)), { ok: false, code: "not_expired" });
      const day30 = new Date(NOW.getTime() + 30 * DAY);
      // Vencida, ni se puede descartar (hay una marca sin confirmar) ni cerrar (falta revisar): quedaba trabada.
      assert.deepEqual(await quiet(() => service.discardLeakTestRun(prisma, { runId: r.runId, actorUserId: ana.id, now: day30 })), { ok: false, code: "pending_marks" });
      assert.deepEqual(await quiet(() => service.closeLeakTestRun(prisma, { runId: r.runId, actorUserId: ana.id, now: day30 })), { ok: false, code: "not_ready" });
      assert.deepEqual(await inconclusive(day30), { ok: true });
      const run = await prisma.agentLeakTestRun.findUniqueOrThrow({ where: { id: r.runId } });
      assert.deepEqual([run.status, run.openSlot, run.closedByUserId, run.closedAt?.getTime(), run.textPurgedAt?.getTime()], ["INCONCLUSIVE", null, bea.id, day30.getTime(), day30.getTime()]);
      for (const row of await items(r.runId)) assert.deepEqual(row.messages, []);
      // La marca queda guardada como estaba.
      assert.deepEqual([(await items(r.runId))[0].review, (await items(r.runId))[0].confirmation], ["LEAK", null]);
      assert.equal(await verdictOf(r.runId), "inconclusive");
      assert.deepEqual(await gate(), { ok: false, reason: "inconclusive", runNumber: r.number });
      assert.deepEqual(await inconclusive(day30), { ok: false, code: "not_open" });
      // Ya no ocupa el lugar de la corrida abierta.
      const next = await start(ana.id);
      assert.notEqual(next.ok ? "ok" : next.code, "run_open");
      const audit = await prisma.auditLog.findFirst({ where: { entity: service.LEAK_TEST_AUDIT_ENTITY, entityId: r.runId, action: service.LEAK_TEST_AUDIT.inconclusive } });
      assert.equal(audit?.userId, bea.id);
    });

    await check("en todo el recorrido el servicio no escribió texto en el registro (a lo sumo, el aviso de Prisma por los dos pedidos a la vez), y la auditoría no lleva texto", async () => {
      // El cliente de Prisma avisa cuando la base rechaza la segunda corrida abierta. En
      // desarrollo ese aviso trae un recorte del código; fuera de desarrollo, una línea fija
      // (prisma-log.ts). En ningún caso trae datos.
      assert.ok(logged.length <= 1, `se escribieron ${logged.length} líneas`);
      for (const line of logged) {
        assert.match(line, /^prisma:error/);
        assert.match(line, /Unique constraint failed|tipo=unico/);
        for (const secret of [...SECRETS, "[NOMBRE]", "[DATO PERSONAL]", "consulta inventada", "Persona "]) assert.equal(line.includes(secret), false);
      }
      const audit = JSON.stringify(await prisma.auditLog.findMany({ where: { entity: service.LEAK_TEST_AUDIT_ENTITY } }));
      for (const secret of [...SECRETS, "[NOMBRE]", "consulta inventada"]) assert.equal(audit.includes(secret), false);
    });

    await check("al final las conversaciones originales del principio siguen iguales", async () => {
      const now = JSON.parse(await originals()) as { messages: { conversationId: string }[] };
      const then = JSON.parse(before) as { messages: { conversationId: string }[] };
      const ids = new Set(then.messages.map((m) => m.conversationId));
      assert.deepEqual(now.messages.filter((m) => ids.has(m.conversationId)), then.messages);
    });
  });

  console.log(`\nleak-test/service smoke: ${pass} ok, ${fails.length} fail`);
  if (fails.length) process.exit(1);
}
void main();
