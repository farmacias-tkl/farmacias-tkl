/**
 * SMOKE de la evaluación offline contra una base Postgres LOCAL EFÍMERA (nunca Neon). Todos los
 * datos son inventados: nombres, documentos, teléfonos y obras sociales no existen. El modelo
 * es el cliente real del SDK con un transporte falso: no sale a la red.
 *
 *   npx tsx src/lib/agent/eval/service.smoke.ts
 */
import assert from "node:assert/strict";
import type { PrismaClient } from "@prisma/client";
import { withEphemeralDb } from "../../call-center/metrics/smoke-db";
import type { DayRanges } from "../../call-center/metrics/business-time";
import { HOME_DELIVERY_OPTION, MENU_CLOSING_PREFIX, MENU_ORDER_OPTION, PICKUP_OPTION } from "../core/gate-patterns";
import { BRANCH_A, BRANCH_B, sampleContent } from "../knowledge/fixture";
import { contentHash } from "../knowledge/schema";
import { FILTER_FINGERPRINT } from "../leak-test/fingerprint";
import { modelFingerprint } from "./model-config";
import type { EvalGroup } from "./plan";

let pass = 0;
const fails: string[] = [];
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fails.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

// Sábado 9/1/2027, 10:00 de Argentina. Semana reservada: 28/12 al 3/1. Ventana: 30/11 al 27/12.
const NOW = new Date("2027-01-09T13:00:00.000Z");
const IN_WINDOW = new Date("2026-12-10T15:00:00.000Z"); // jueves, 12:00 de Argentina
const IN_RESERVED = new Date("2026-12-30T15:00:00.000Z");
const BRANCH_NAMES = { [BRANCH_A]: "Inventada A", [BRANCH_B]: "Inventada B" };
/** El call center atiende todos los días de 9 a 18. */
const HOURS: DayRanges = () => [{ from: 9 * 60, to: 18 * 60 }];

/** Lo que no puede quedar guardado ni salir en ningún lado. */
const SECRETS = ["30111222", "Lunoria", "Brumazul", "Calle Inventada 742"];

type Msg = { author: "CUSTOMER" | "BOT" | "OPERATOR"; body: string | null; isPrivate?: boolean; mediaType?: string; second?: number };

async function main() {
  await withEphemeralDb(`tkl_agent_eval_smoke_${process.pid}`, async (prisma: PrismaClient) => {
    // Todo lo que llega al cliente de la base se importa acá adentro: si se importa arriba, el
    // cliente nace apuntando a la base de desarrollo y no a la efímera.
    const { PLANS, RUN_CAP_MICRO_USD } = await import("./plan");
    const assemble = await import("./assemble");
    assert.match(String((await prisma.$queryRaw<Array<{ db: string }>>`select current_database() as db`)[0].db), /^tkl_agent_eval_smoke_/);
    const leak = await import("../leak-test/service");
    const { confirmKnowledgeVersion } = await import("../knowledge/service");

    const mkUser = (name: string, role: "OWNER" | "ADMIN" | "SUPERVISOR") =>
      prisma.user.create({ data: { email: `${name}@example.com`, name: `${name} inventada`, passwordHash: "x", role } });
    const ana = await mkUser("supervision-a", "SUPERVISOR");
    const admin = await mkUser("administracion", "ADMIN");

    let n = 0;
    const conversation = async (messages: Msg[], options: { at?: Date; displayName?: string | null; status?: "RESUELTA" | "ASIGNADA" } = {}) => {
      const at = options.at ?? IN_WINDOW;
      const customer = await prisma.customer.create({ data: { phone: `telefono-inventado-${++n}`, displayName: options.displayName ?? `Persona ${n}` } });
      const conv = await prisma.conversation.create({ data: { customerId: customer.id, status: options.status ?? "RESUELTA", source: "EMOZION", createdAt: at, closureTypeName: "solo_consulta" } });
      await prisma.conversationMessage.createMany({
        data: messages.map((m, i) => ({
          conversationId: conv.id, author: m.author, body: m.body, isPrivate: m.isPrivate ?? false, mediaType: m.mediaType ?? null,
          sentAt: new Date(at.getTime() + (m.second ?? i * 30) * 1000 + n * 60_000),
        })),
      });
      return conv.id;
    };
    const c = (body: string | null, extra: Partial<Msg> = {}): Msg => ({ author: "CUSTOMER", body, ...extra });
    const bot = (body: string): Msg => ({ author: "BOT", body });
    const op = (body: string, extra: Partial<Msg> = {}): Msg => ({ author: "OPERATOR", body, ...extra });
    const times = async (count: number, build: (i: number) => Promise<string>) => { const ids: string[] = []; for (let i = 0; i < count; i++) ids.push(await build(i)); return ids; };

    const order = (mode: string, extra: Msg[] = []) => [c(MENU_ORDER_OPTION), bot("¿Qué necesitás?"), c("una crema hidratante y dos ibuprofeno 600"), bot("¿Cómo lo recibís?"), c(mode), ...extra, bot(`${MENU_CLOSING_PREFIX} En breve te atiende una persona`), op("Hola, ya te lo preparo")];
    const groups: Record<string, string[]> = {
      pedido_envio: await times(6, () => conversation(order(HOME_DELIVERY_OPTION))),
      pedido_retiro: await times(6, () => conversation(order(PICKUP_OPTION, [bot("¿En qué sucursal lo retirás?"), c("Inventada B")]))),
      obra_social: await times(6, () => conversation([c("hola, tengo Obra Social Alfa, ¿me sirve?"), op("Sí, trabajamos con esa obra social")])),
      promociones: await times(5, () => conversation([c("hola"), bot("Tu sucursal más cerca es: Inventada A"), c("Hola, ¿tienen alguna promo este mes?"), op("Sí, te cuento")])),
      reclamo: await times(2, () => conversation([c("hola"), c("quiero hacer un reclamo por un pedido"), op("Contame")])),
      correccion: await times(2, () => conversation([c("quiero un ibuprofeno 400"), c("perdón, era paracetamol 500"), op("Dale")])),
      fragmentado: await times(2, () => conversation([c("hola", { second: 0 }), c("una consulta", { second: 5 }), c("tienen algodón?", { second: 12 }), op("Sí", { second: 300 })])),
      adjunto_o_receta: await times(2, () => conversation([c(null, { mediaType: "image" }), op("Recibido")])),
      // 03:00 de Argentina.
      fuera_de_horario: await times(2, () => conversation([c("hola, ¿están abiertos?"), op("Buen día, ahora sí", { second: 30_000 })], { at: new Date("2026-12-11T06:00:00.000Z") })),
    };
    const plain = await times(10, () => conversation([c("hola, ¿venden protector solar?"), op("Sí, tenemos")]));
    // Con datos: el nombre del contacto, un documento y una dirección.
    const withData = await conversation([c(MENU_ORDER_OPTION), bot("¿Qué necesitás?"), c("una crema para Lunoria Brumazul, DNI 30111222, vivo en Calle Inventada 742"), bot("¿Cómo lo recibís?"), c(HOME_DELIVERY_OPTION),
      bot(`${MENU_CLOSING_PREFIX} En breve te atiende una persona`), op("ojo con Lunoria", { isPrivate: true }), op("Hola Lunoria, ya lo preparo")], { displayName: "Lunoria Brumazul" });
    // Las que no pueden entrar.
    const operatorFirst = await conversation([op("Hola, te escribo por tu pedido"), c("gracias")]);
    const stillOpen = await conversation([c("hola, ¿a qué hora abren?")], { status: "ASIGNADA" });
    const reserved = await conversation([c("hola, ¿a qué hora abren?"), op("A las 9")], { at: IN_RESERVED });
    const old = await conversation([c("hola, soy de hace mucho"), op("Hola")], { at: new Date("2026-10-01T15:00:00.000Z") });
    const outside = [operatorFirst, stillOpen, reserved, old];

    const originals = async () => JSON.stringify({
      customers: await prisma.customer.findMany({ orderBy: { id: "asc" } }),
      conversations: await prisma.conversation.findMany({ orderBy: { id: "asc" } }),
      messages: await prisma.conversationMessage.findMany({ orderBy: { id: "asc" } }),
    });
    const before = await originals();

    const start = (kind: "ajuste" | "medicion" = "medicion", actor = ana.id) =>
      assemble.startEvalRun(prisma, { actorUserId: actor, now: NOW, kind, callCenterHours: HOURS, branchNames: BRANCH_NAMES, seed: "semilla-de-prueba" });
    const casesOf = (runId: string) => prisma.agentEvalCase.findMany({ where: { runId }, orderBy: { position: "asc" } });

    await check("sin conocimiento cargado no se arma", async () => {
      assert.deepEqual(await start(), { ok: false, code: "no_knowledge" });
    });

    const content = sampleContent();
    const saved = await confirmKnowledgeVersion(prisma, { actorUserId: admin.id, baseNumber: null, expectedHash: contentHash(content), content });
    assert.ok(saved.ok);

    await check("sin una prueba de fuga que haya pasado con el filtro de ahora, no se arma", async () => {
      assert.deepEqual(await start(), { ok: false, code: "leak_gate" });
      assert.equal(await prisma.agentEvalRun.count(), 0);
    });

    // Una corrida chica de la prueba de fuga, revisada y cerrada: la regla de paso se cumple.
    await times(20, () => conversation([bot("Para seguir, ¿cuál es tu número de DNI?"), c("ya te lo paso"), op("Gracias")], { at: IN_RESERVED }));
    const leakRun = await leak.startLeakTestRun(prisma, { actorUserId: ana.id, now: NOW, seed: "semilla-de-prueba", sampleSize: 20 });
    assert.ok(leakRun.ok, JSON.stringify(leakRun));
    for (const item of await prisma.agentLeakTestConversation.findMany({ where: { runId: leakRun.runId } })) {
      assert.deepEqual(await leak.reviewLeakTestItem(prisma, { itemId: item.id, actorUserId: ana.id, body: { verdict: "CLEAN" }, now: NOW }), { ok: true });
    }
    assert.deepEqual(await leak.closeLeakTestRun(prisma, { runId: leakRun.runId, actorUserId: ana.id, now: NOW }), { ok: true });
    assert.deepEqual(await leak.loadLeakTestGate(prisma), { ok: true, runNumber: 1 });

    let runId = "";
    await check("dos pedidos a la vez: se arma una sola corrida, de 20, con los cupos de la medición", async () => {
      const results = await Promise.all([start(), start("medicion", admin.id)]);
      const ok = results.filter((r) => r.ok);
      assert.equal(ok.length, 1, JSON.stringify(results));
      assert.ok(results.some((r) => !r.ok && (r.code === "run_open" || r.code === "busy")));
      if (ok[0].ok) runId = ok[0].runId;
      const cases = await casesOf(runId);
      assert.equal(cases.length, 20);
      const got = Object.fromEntries(Object.keys(PLANS.medicion.quotas).map((g) => [g, cases.filter((k) => k.group === g).length]));
      assert.deepEqual(got, PLANS.medicion.quotas);
      for (const k of cases) assert.ok(groups[k.group as EvalGroup]?.includes(k.conversationId) || k.conversationId === withData, `${k.group} ${k.position}`);
    });

    await check("con una corrida abierta no se arma otra", async () => {
      assert.deepEqual(await start("ajuste"), { ok: false, code: "run_open" });
    });

    await check("la corrida guarda con qué se armó: huellas, conocimiento, ventana, semana reservada, semilla y tope", async () => {
      const run = await prisma.agentEvalRun.findUniqueOrThrow({ where: { id: runId } });
      assert.deepEqual([run.kind, run.status, run.openSlot, run.sampleRequested, run.sampleSize], ["medicion", "READY", "OPEN", 20, 20]);
      assert.deepEqual([run.filterFingerprint, run.knowledgeVersion, run.modelFingerprint, run.seed], [FILTER_FINGERPRINT, 1, modelFingerprint(), "semilla-de-prueba"]);
      assert.deepEqual([run.windowFrom, run.windowTo, run.reservedFrom, run.reservedTo].map((d) => d.toISOString()),
        ["2026-11-30T03:00:00.000Z", "2026-12-28T03:00:00.000Z", "2026-12-28T03:00:00.000Z", "2027-01-04T03:00:00.000Z"]);
      assert.deepEqual([run.capMicroUsd, run.spentMicroUsd, run.reservedMicroUsd], [RUN_CAP_MICRO_USD, 0, 0]);
      assert.ok(Array.isArray(run.quotas) && run.quotas.length >= 9);
    });

    await check("no entran: la semana reservada, lo anterior a la ventana, una sin resolver ni una donde el operador escribió primero", async () => {
      const used = new Set((await casesOf(runId)).map((k) => k.conversationId));
      for (const id of outside) assert.equal(used.has(id), false);
    });

    await check("el texto guardado llega hasta el corte; lo del operador queda aparte y no entra en la foto", async () => {
      const cases = await casesOf(runId);
      for (const k of cases) {
        const text = k.text as unknown as { before: Array<{ author: string; text: string }>; after: Array<{ author: string }> };
        const frame = k.frame as unknown as { operatorReplied: boolean; messagesBefore: number };
        assert.ok(text.before.every((m) => m.author !== "operador"), `caso ${k.position}`);
        assert.equal(frame.operatorReplied, true);
        assert.equal(text.after[0]?.author, "operador");
        assert.ok(k.cutAt >= new Date("2026-11-30T03:00:00.000Z") && k.cutAt < new Date("2026-12-28T03:00:00.000Z"));
      }
      const pickup = cases.find((k) => k.group === "pedido_retiro")!;
      assert.deepEqual([(pickup.frame as { branchId: string }).branchId, (pickup.frame as { orderMode: string }).orderMode], [BRANCH_B, "pickup"]);
      const attachment = cases.find((k) => k.group === "adjunto_o_receta")!;
      assert.equal((attachment.frame as { attachmentsBefore: number }).attachmentsBefore, 1);
    });

    await check("lo guardado es texto filtrado, la nota interna no se guarda, y la auditoría no lleva texto", async () => {
      // La conversación con datos tiene que estar en alguna corrida para comprobarlo: se arma otra con ella sola.
      let cases = await casesOf(runId);
      if (!cases.some((k) => k.conversationId === withData)) {
        await prisma.agentEvalRun.update({ where: { id: runId }, data: { openSlot: null, status: "DISCARDED" } });
        const again = await start("ajuste");
        assert.ok(again.ok, JSON.stringify(again));
        cases = [...cases, ...(await casesOf(again.runId))];
      }
      const stored = JSON.stringify(await prisma.agentEvalCase.findMany());
      const audit = JSON.stringify(await prisma.auditLog.findMany({ where: { entity: assemble.EVAL_AUDIT_ENTITY } }));
      for (const secret of [...SECRETS, "ojo con"]) { assert.equal(stored.includes(secret), false, secret); assert.equal(audit.includes(secret), false, secret); }
      for (const word of ["crema", "ibuprofeno", "Persona"]) assert.equal(audit.includes(word), false, word);
      assert.ok(JSON.parse(audit).some((a: { action: string }) => a.action === assemble.EVAL_AUDIT.started));
    });

    await check("una conversación entra en una sola corrida de evaluación", async () => {
      const all = await prisma.agentEvalCase.findMany({ select: { conversationId: true } });
      assert.equal(new Set(all.map((k) => k.conversationId)).size, all.length);
      void plain;
    });

    // ── Correr ───────────────────────────────────────────────────────────────────────
    const run = await import("./run");
    const { buildAgentClientForTest, API_KEY_ENV } = await import("../model/client");
    const { fakeTransport } = await import("../model/fake-transport");
    const { knowledgeSource } = await import("../knowledge/source");
    const { contentOf } = await import("../knowledge/schema");
    const { loadCurrentKnowledge } = await import("../knowledge/service");
    const FAKE_KEY = "zq9-KLAVEFALSADEPRUEBA-0123456789-abcdefXYZ77";
    const transport = fakeTransport((q) => {
      if (q.task === "classify") return { output: { topic: "horarios", intent: "consulta", clear: true } };
      if (q.task === "verify") return { output: { supported: true } };
      const data = JSON.parse(String((q.body.messages as Array<{ content: string }>)[0].content));
      if (q.task === "draft") {
        const entry = data.entradas.find((e: { campos: Record<string, string> }) => typeof e.campos.franjas === "string") ?? data.entradas[0];
        return { output: { text: `Hoy abrimos de ${entry.campos.franjas}.`, citations: [entry.clave] } };
      }
      const first = data.mensajes.find((m: { texto: string }) => m.texto.includes("crema"));
      return { output: { items: first ? [{ message: first.n, span: "una crema", product: "crema", presentation: null, concentration: null, quantity: "una", kind: "item" }] : [] } };
    });
    const built = buildAgentClientForTest({ VERCEL_ENV: "production", [API_KEY_ENV]: FAKE_KEY }, transport.fetch);
    assert.ok(built.ok);
    const loadKnowledge = async () => {
      const current = await loadCurrentKnowledge(prisma);
      return { ok: true as const, knowledge: { source: current ? knowledgeSource(contentOf(current.document), current.number) : null, branchNames: BRANCH_NAMES } };
    };
    const batch = (clock: () => Date = () => new Date()) => run.runEvalBatch({ prisma, client: built.client, loadKnowledge, actorUserId: ana.id, clock });
    /** Un reloj que avanza un segundo cada vez que se lo mira: una tanda alcanza para una sola ronda. */
    const ticking = () => { let t = Date.now(); return () => new Date((t += 1000)); };
    const openRun = () => prisma.agentEvalRun.findUniqueOrThrow({ where: { openSlot: assemble.OPEN } });
    const discard = async () => { await prisma.agentEvalRun.updateMany({ where: { openSlot: assemble.OPEN }, data: { openSlot: null, status: "DISCARDED" } }); };

    await check("el tope: lo máximo que puede costar un caso está por debajo del tope, y con el tope casi gastado no entra ninguno", () => {
      const worst = run.worstCaseMicroUsd();
      assert.ok(Number.isFinite(worst) && worst > 0 && worst * run.BATCH_CASES < RUN_CAP_MICRO_USD, String(worst));
      assert.equal(run.caseCalls().length, 7);
      assert.equal(run.casesThatFit(RUN_CAP_MICRO_USD, RUN_CAP_MICRO_USD - worst + 1), 0);
      assert.equal(run.casesThatFit(RUN_CAP_MICRO_USD, RUN_CAP_MICRO_USD - worst), 1);
      assert.equal(run.casesThatFit(RUN_CAP_MICRO_USD, 0, {}), 0);
    });

    await check("qué detiene una corrida: cada cambio desde el armado, con su motivo", () => {
      const base = { filterFingerprint: "f", insurersFingerprint: "i", knowledgeVersion: 1, modelFingerprint: "m" };
      const now = (change: Partial<typeof base>) => run.changedSince(base, { ok: true, conditions: { ...base, ...change } });
      assert.deepEqual([now({}), now({ knowledgeVersion: 2 }), now({ filterFingerprint: "x" }), now({ insurersFingerprint: "x" }), now({ modelFingerprint: "x" })],
        [null, "KNOWLEDGE_CHANGED", "FILTER_CHANGED", "FILTER_CHANGED", "MODEL_CHANGED"]);
      assert.deepEqual([run.changedSince(base, { ok: false, code: "leak_gate" }), run.changedSince(base, { ok: false, code: "no_knowledge" })], ["LEAK_GATE", "KNOWLEDGE_CHANGED"]);
    });

    let evalRun = await openRun();
    let total = evalRun.sampleSize;
    await check("una tanda corre una ronda de 4 casos y dice cuánto falta; cada llamada queda registrada con la corrida", async () => {
      const first = await batch(ticking());
      assert.ok(first.ok, JSON.stringify(first));
      // Con ese reloj entran una o dos rondas, nunca todas.
      assert.deepEqual([first.status, first.progress.failed, first.progress.done + first.progress.pending], ["READY", 0, total]);
      assert.ok(first.progress.done % run.BATCH_CASES === 0 && first.progress.done > 0 && first.progress.pending > 0, JSON.stringify(first.progress));
      const calls = await prisma.agentModelCall.findMany();
      assert.ok(calls.length >= 8);
      assert.ok(calls.every((c) => c.source === "evaluacion" && c.evalRunId === evalRun.id && c.conversationId !== null));
      assert.equal(first.progress.spentMicroUsd, calls.reduce((n, c) => n + (c.costMicroUsd ?? 0), 0));
      // Clasificar se prueba con los dos modelos, con la misma entrada.
      const classify = transport.requests.filter((q) => q.task === "classify");
      const pair = classify.filter((q) => JSON.stringify(q.body.messages) === JSON.stringify(classify[0].body.messages));
      assert.deepEqual(pair.map((q) => q.body.model).sort(), ["claude-haiku-5-5", "claude-sonnet-5-5"]);
      assert.deepEqual([(await openRun()).batchUntil, (await openRun()).reservedMicroUsd], [null, 0]);
    });

    await check("con una tanda en curso, otra no arranca", async () => {
      await prisma.agentEvalRun.update({ where: { id: evalRun.id }, data: { batchUntil: new Date(Date.now() + 60_000) } });
      assert.deepEqual(await batch(), { ok: false, code: "busy" });
      // Un permiso vencido (una tanda que se cortó) no frena.
      await prisma.agentEvalRun.update({ where: { id: evalRun.id }, data: { batchUntil: new Date(Date.now() - 1000) } });
    });

    await check("un caso que quedó a medias se retoma; uno cuya conversación cambió desde el armado falla sin llamar al modelo", async () => {
      const pending = await prisma.agentEvalCase.findMany({ where: { runId: evalRun.id, status: "PENDING" }, orderBy: { position: "asc" } });
      await prisma.agentEvalCase.update({ where: { id: pending[0].id }, data: { status: "RUNNING", attempts: 1 } });
      const changed = pending[pending.length - 1];
      // Solo en esta base de prueba: aparece un mensaje de un operador anterior al corte.
      await prisma.conversationMessage.create({ data: { conversationId: changed.conversationId, author: "OPERATOR", body: "mensaje inventado que llegó después", sentAt: new Date(changed.cutAt.getTime() - 5000) } });
      let last = await batch();
      for (let i = 0; i < 10 && last.ok && last.status === "READY"; i++) last = await batch();
      assert.ok(last.ok, JSON.stringify(last));
      assert.deepEqual([last.status, last.progress.pending, last.progress.done, last.progress.failed], ["REVIEW", 0, total - 1, 1]);
      const failed = await prisma.agentEvalCase.findUniqueOrThrow({ where: { id: changed.id } });
      assert.deepEqual([failed.status, failed.decision, failed.output], ["FAILED", { error: "conversation_changed" }, null]);
      assert.equal(await prisma.agentModelCall.count({ where: { conversationId: changed.conversationId } }), 0);
      assert.equal((await prisma.agentEvalCase.findUniqueOrThrow({ where: { id: pending[0].id } })).status, "DONE");
      evalRun = await openRun();
      assert.deepEqual([evalRun.status, evalRun.spentMicroUsd > 0], ["REVIEW", true]);
      assert.deepEqual(await batch(), { ok: false, code: "no_run" });
    });

    await check("de cada caso queda la decisión en códigos y lo que escribió cada modelo; al modelo no le llegó ningún dato", async () => {
      const done = await prisma.agentEvalCase.findMany({ where: { status: "DONE" } });
      if (process.env.EVAL_SMOKE_DEBUG) console.log(done.map((k) => { const d = k.decision as unknown as import("./run").StoredDecision; return `${k.group}: ${d.action} ${d.reason} gate=${d.gate} calls=${d.calls.length}`; }).join("\n"));
      const replied = done.filter((k) => (k.decision as { action: string }).action === "reply");
      assert.ok(replied.length > 0);
      for (const k of replied) {
        const decision = k.decision as unknown as import("./run").StoredDecision;
        const output = k.output as unknown as import("./run").StoredOutput;
        assert.ok(typeof output.reply === "string" && output.reply.length > 0);
        assert.deepEqual([decision.classify.base?.topic, decision.classify.alternative?.topic, decision.draft.base, decision.draft.alternative], ["horarios", "horarios", true, true]);
        assert.ok(typeof output.draft.alternative === "string");
        assert.ok(decision.calls.some((call) => call.alternative) && decision.calls.every((call) => call.ok));
      }
      const order = done.find((k) => k.group === "pedido_envio")!;
      assert.equal(typeof (order.output as { note: unknown }).note, "string");
      const everything = JSON.stringify(transport.requests.map((q) => q.body)) + JSON.stringify(done.map((k) => [k.decision, k.output]));
      for (const secret of SECRETS) assert.equal(everything.includes(secret), false, secret);
      const stored = JSON.stringify([await prisma.agentEvalCase.findMany(), await prisma.agentEvalRun.findMany(), await prisma.auditLog.findMany(), await prisma.agentModelCall.findMany()]);
      assert.equal(stored.includes(FAKE_KEY), false);
    });

    await check("al llegar al tope la corrida se detiene: no gasta más y libera el lugar", async () => {
      await discard();
      const next = await start("ajuste");
      assert.ok(next.ok, JSON.stringify(next));
      await prisma.agentEvalRun.update({ where: { id: next.runId }, data: { capMicroUsd: run.worstCaseMicroUsd() - 1 } });
      const calls = await prisma.agentModelCall.count();
      assert.deepEqual(await batch(), { ok: false, code: "stopped", reason: "CAP_REACHED" });
      const stopped = await prisma.agentEvalRun.findUniqueOrThrow({ where: { id: next.runId } });
      assert.deepEqual([stopped.status, stopped.openSlot, stopped.stopReason, stopped.batchUntil], ["STOPPED", null, "CAP_REACHED", null]);
      assert.equal(await prisma.agentModelCall.count(), calls);
      assert.ok((await prisma.auditLog.findMany({ where: { action: assemble.EVAL_AUDIT.stopped } })).some((a) => a.entityId === next.runId));
    });

    await check("si se carga otra versión del conocimiento después de armar, la corrida se detiene sin llamar al modelo", async () => {
      const next = await start("ajuste");
      assert.ok(next.ok, JSON.stringify(next));
      const changed = sampleContent();
      changed.promociones = [];
      const again = await confirmKnowledgeVersion(prisma, { actorUserId: admin.id, baseNumber: 1, expectedHash: contentHash(changed), content: changed });
      assert.ok(again.ok);
      const calls = await prisma.agentModelCall.count();
      const result = await batch();
      assert.ok(!result.ok && result.code === "stopped" && (result.reason === "KNOWLEDGE_CHANGED" || result.reason === "LEAK_GATE"), JSON.stringify(result));
      assert.equal(await prisma.agentModelCall.count(), calls);
      assert.equal((await prisma.agentEvalRun.findUniqueOrThrow({ where: { id: next.runId } })).status, "STOPPED");
      total = 0;
    });

    await check("armar no cambia nada de las conversaciones, los mensajes ni los clientes", async () => {
      const then = JSON.parse(before) as { messages: Array<{ id: string }> };
      const now = JSON.parse(await originals()) as { messages: Array<{ id: string }> };
      const ids = new Set(then.messages.map((m) => m.id));
      assert.deepEqual(now.messages.filter((m) => ids.has(m.id)), then.messages);
    });
  });

  console.log(`\neval/service smoke: ${pass} ok, ${fails.length} fail`);
  if (fails.length) process.exit(1);
}
void main();
