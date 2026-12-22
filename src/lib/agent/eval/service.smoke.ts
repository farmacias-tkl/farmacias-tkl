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
    const bea = await mkUser("supervision-b", "SUPERVISOR");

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
      pedido_envio: await times(60, () => conversation(order(HOME_DELIVERY_OPTION))),
      pedido_retiro: await times(6, () => conversation(order(PICKUP_OPTION, [bot("¿En qué sucursal lo retirás?"), c("Inventada B")]))),
      obra_social: await times(6, () => conversation([c("hola, tengo Obra Social Alfa, ¿me sirve?"), op("Sí, trabajamos con esa obra social")])),
      promociones: await times(5, () => conversation([c("hola"), bot("Tu sucursal más cerca es: Inventada A"), c("Hola, ¿tienen alguna promo este mes?"), op("Sí, te cuento")])),
      reclamo: await times(2, () => conversation([c("hola"), c("quiero hacer un reclamo por un pedido"), op("Contame")])),
      correccion: await times(2, () => conversation([c("quiero un ibuprofeno 400"), c("perdón, era paracetamol 500"), op("Dale")])),
      // Con la sucursal dicha por el menú: son las que el agente contesta en la medición, que no lleva promociones.
      fragmentado: await times(2, () => conversation([{ ...bot("Tu sucursal más cerca es: Inventada A"), second: 0 }, c("hola", { second: 2 }), c("una consulta", { second: 5 }), c("tienen algodón?", { second: 12 }), op("Sí", { second: 300 })])),
      adjunto_o_receta: await times(2, () => conversation([c(null, { mediaType: "image" }), op("Recibido")])),
      // La única fuera de horario es la que trae datos (más abajo): así entra seguro en la primera corrida.
      fuera_de_horario: [],
      // Preguntan por algo de la planilla. Alcanzan para la medición de cada modo.
      informativa: await times(26, () => conversation([bot("Tu sucursal más cerca es: Inventada A"), c("Hola, ¿a qué hora cierran?"), op("A las 20")])),
    };
    const plain = await times(10, () => conversation([c("hola, ¿venden protector solar?"), op("Sí, tenemos")]));
    // Con datos: el nombre del contacto, un documento y una dirección.
    const withData = await conversation([c(MENU_ORDER_OPTION), bot("¿Qué necesitás?"), c("una crema para Lunoria Brumazul, DNI 30111222, vivo en Calle Inventada 742"), bot("¿Cómo lo recibís?"), c(HOME_DELIVERY_OPTION),
      bot(`${MENU_CLOSING_PREFIX} En breve te atiende una persona`), op("ojo con Lunoria", { isPrivate: true }), op("Hola Lunoria, ya lo preparo", { second: 30_000 })], { displayName: "Lunoria Brumazul", at: new Date("2026-12-11T06:00:00.000Z") }); // 03:00 de Argentina
    const promoAfterOperator = await conversation([c("hola, tengo Obra Social Alfa, ¿me sirve?"), op("Sí, trabajamos con esa obra social"), c("¿Y hay alguna promo?")]);
    const afterCut = await conversation([c("hola, una consulta"), op("¿Es por un reclamo o por una promo de tu obra social?"), c("un reclamo, no me llegó el pedido")]);
    const menuOnly = await conversation([c("Suc. y Horarios"), bot("Elegí una sucursal"), op("Hola")]);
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
    let before = "";
    let baseline = "";

    const start = (kind: "ajuste" | "medicion" | "medicion_redactado" = "medicion", actor = ana.id) =>
      assemble.startEvalRun(prisma, { actorUserId: actor, now: NOW, kind, callCenterHours: HOURS, branchNames: BRANCH_NAMES, seed: "semilla-de-prueba" });
    const casesOf = (runId: string) => prisma.agentEvalCase.findMany({ where: { runId }, orderBy: { position: "asc" } });

    await check("la búsqueda marca cada conversación con lo que tiene antes del corte, y nada más", async () => {
      const rows = await prisma.$queryRaw<Array<import("./assemble").CandidateRow>>(assemble.candidatesQuery({ from: new Date("2026-11-30T03:00:00.000Z"), to: new Date("2026-12-28T03:00:00.000Z"), seed: "s", insurerNames: ["obra social alfa"] }));
      const flags = (id: string) => { const r = rows.find((x) => x.id === id)!; return Object.entries(r).filter(([k, v]) => v === true && k !== "id").map(([k]) => k).sort().join(","); };
      assert.equal(flags(groups.pedido_envio[0]), "closed,delivery");
      assert.equal(flags(groups.pedido_retiro[0]), "closed,pickup");
      assert.equal(flags(groups.obra_social[0]), "insurer");
      assert.equal(flags(groups.promociones[0]), "promo,promoAny");
      // La promoción nombrada después de que escribió el operador no da el grupo, pero sí la señal para dejarla afuera.
      assert.equal(flags(promoAfterOperator), "insurer,promoAny");
      assert.equal(flags(groups.reclamo[0]), "claim");
      assert.equal(flags(groups.correccion[0]), "correction");
      // Tres mensajes seguidos del cliente en menos de un minuto. Los toques del menú, con el bot en el medio, no cuentan.
      assert.equal(flags(groups.fragmentado[0]), "fragmented");
      assert.equal(flags(groups.adjunto_o_receta[0]), "attachment");
      assert.equal(flags(groups.informativa[0]), "info");
      // Tocar una opción del menú no es preguntar.
      assert.equal(flags(menuOnly), "");
      assert.equal(flags(plain[0]), "");
      // Lo que escribió el operador después del corte no marca nada: "reclamo" dicho por el operador, por ejemplo.
      assert.equal(flags(afterCut), "");
      for (const id of outside) assert.equal(rows.some((r) => r.id === id), false);
    });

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
    // El agente sobre conversaciones reales pregunta por la lista de obras sociales que le tocó a ese turno:
    // la aprobación vale solo si esa lista es la vigente, que es la de la prueba aprobada.
    {
      const { knowledgeSource } = await import("../knowledge/source");
      const { contentOf } = await import("../knowledge/schema");
      const { loadCurrentKnowledge } = await import("../knowledge/service");
      const { insurersFingerprint } = await import("../leak-test/identity");
      const current = await loadCurrentKnowledge(prisma);
      assert.ok(current);
      const mine = insurersFingerprint(knowledgeSource(contentOf(current.document), current.number).insurers);
      assert.deepEqual(await assemble.loadLeakClearance(prisma, { insurers: mine }), { ok: true, runNumber: 1 });
      assert.deepEqual(await assemble.loadLeakClearance(prisma, { insurers: insurersFingerprint([]) }), { ok: false });
      assert.deepEqual(await assemble.loadLeakClearance(prisma, { insurers: null }), { ok: false });
      assert.deepEqual(await assemble.loadLeakClearance(prisma), { ok: true, runNumber: 1 });
    }
    before = await originals();

    let runId = "";
    await check("dos pedidos a la vez: se arma una sola corrida, de 32, con los cupos de la medición", async () => {
      const results = await Promise.all([start(), start("medicion", admin.id)]);
      const ok = results.filter((r) => r.ok);
      assert.equal(ok.length, 1, JSON.stringify(results));
      assert.ok(results.some((r) => !r.ok && (r.code === "run_open" || r.code === "busy")));
      if (ok[0].ok) runId = ok[0].runId;
      const cases = await casesOf(runId);
      assert.equal(cases.length, 32);
      const got = Object.fromEntries(Object.keys(PLANS.medicion.quotas).map((g) => [g, cases.filter((k) => k.group === g).length]));
      assert.deepEqual(got, PLANS.medicion.quotas);
      for (const k of cases) assert.ok(groups[k.group as EvalGroup]?.includes(k.conversationId) || k.conversationId === withData, `${k.group} ${k.position}`);
    });

    await check("con una corrida abierta no se arma otra", async () => {
      assert.deepEqual(await start("ajuste"), { ok: false, code: "run_open" });
    });

    await check("la corrida guarda con qué se armó: huellas, conocimiento, ventana, semana reservada, semilla y tope", async () => {
      const run = await prisma.agentEvalRun.findUniqueOrThrow({ where: { id: runId } });
      assert.deepEqual([run.kind, run.status, run.openSlot, run.sampleRequested, run.sampleSize], ["medicion", "READY", "OPEN", 32, 32]);
      assert.deepEqual([run.filterFingerprint, run.knowledgeVersion, run.modelFingerprint, run.seed], [FILTER_FINGERPRINT, 1, modelFingerprint(), "semilla-de-prueba"]);
      assert.deepEqual([run.windowFrom, run.windowTo, run.reservedFrom, run.reservedTo].map((d) => d.toISOString()),
        ["2026-11-30T03:00:00.000Z", "2026-12-28T03:00:00.000Z", "2026-12-28T03:00:00.000Z", "2027-01-04T03:00:00.000Z"]);
      assert.deepEqual([run.capMicroUsd, run.spentMicroUsd, run.reservedMicroUsd], [RUN_CAP_MICRO_USD, 0, 0]);
      assert.ok(Array.isArray(run.quotas) && run.quotas.length >= 8);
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
      const cases = await casesOf(runId);
      assert.equal(cases.find((k) => k.conversationId === withData)?.group, "fuera_de_horario");
      const stored = JSON.stringify(await prisma.agentEvalCase.findMany());
      const audit = JSON.stringify(await prisma.auditLog.findMany({ where: { entity: assemble.EVAL_AUDIT_ENTITY } }));
      for (const secret of [...SECRETS, "ojo con"]) { assert.equal(stored.includes(secret), false, secret); assert.equal(audit.includes(secret), false, secret); }
      for (const word of ["crema", "ibuprofeno", "Persona"]) assert.equal(audit.includes(word), false, word);
      assert.ok(JSON.parse(audit).some((a: { action: string }) => a.action === assemble.EVAL_AUDIT.started));
    });

    await check("armar no cambia nada de las conversaciones, los mensajes ni los clientes", async () => {
      assert.equal(await originals(), before);
    });

    await check("el texto de un mensaje que el control final frena no se guarda: queda la marca de que estaba", async () => {
      const { cutConversation } = await import("./cut");
      const cut = cutConversation([{ id: "m1", author: "CUSTOMER", isPrivate: false, body: "un mensaje inventado", sentAt: IN_WINDOW, createdAt: IN_WINDOW, attachmentType: null }])!;
      const stops = (() => ({ ok: true, messages: [{ author: "cliente", text: "un mensaje inventado", stopped: ["DOCUMENT"] }], stoppedCount: 1 })) as unknown as Parameters<typeof assemble.filteredText>[3];
      const out = assemble.filteredText(cut, [], null, stops)!;
      assert.deepEqual([out.text.before.map((m) => [m.text, m.stopped.length]), out.stoppedBefore], [[["", 1]], 1]);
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
      const data = JSON.parse(String((q.body.messages as Array<{ content: string }>)[0].content));
      // Los medios de pago los redacta el modelo: el horario lo escribe el código (16/12). Elige la primera opción de cada lista.
      if (q.task === "classify") return { output: { topic: "medios_de_pago", intent: "consulta", clear: true, matter: null, contraceptive: false, ...(data.servicios ? { services: data.servicios.slice(0, 1).map((o: { opcion: string }) => o.opcion) } : {}), ...(data.lugares ? { place: data.lugares[0]?.opcion ?? "ninguno" } : {}) } };
      if (q.task === "verify") return { output: { supported: true } };
      if (q.task === "understand") return { output: { intent: "consulta", matter: null, more: false, contraceptive: false, queries: [{ kind: "horarios", place: "ninguno", days: ["dia_0"], services: [], product: false }] } };
      if (q.task === "compose") return { output: { sentences: [{ text: "Hoy TKL Inventada A abre {h1}.", facts: ["h1"] }], unanswered: [] } };
      if (q.task === "draft") {
        const entry = data.entradas[0];
        // Cada modelo redacta distinto: así hay dos redacciones para comparar.
        return { output: { text: `${String(q.body.model).includes("haiku") ? "Aceptamos" : "Sí, aceptamos"} ${entry.campos.medio}.`, citations: [entry.clave] } };
      }
      const first = data.mensajes.find((m: { texto: string }) => m.texto.includes("crema"));
      return { output: { items: first ? [{ message: first.n, span: "una crema", product: "crema", presentation: null, concentration: null, quantity: "una", kind: "item", contraceptive: false }] : [] } };
    });
    const built = buildAgentClientForTest({ VERCEL_ENV: "production", [API_KEY_ENV]: FAKE_KEY }, transport.fetch);
    assert.ok(built.ok);
    const loadKnowledge = async () => {
      const current = await loadCurrentKnowledge(prisma);
      return { ok: true as const, knowledge: { source: current ? knowledgeSource(contentOf(current.document), current.number) : null, branchNames: BRANCH_NAMES } };
    };
    const batch = async (limits?: { roundStartMs: number; callsMs: number }) => run.runEvalBatch({ prisma, client: built.client, loadKnowledge, runId: (await prisma.agentEvalRun.findFirst({ where: { openSlot: assemble.OPEN }, select: { id: true } }))?.id ?? "ninguna", actorUserId: ana.id, clock: () => new Date(), limits });
    const openRun = () => prisma.agentEvalRun.findUniqueOrThrow({ where: { openSlot: assemble.OPEN } });
    const discard = async () => { await prisma.agentEvalRun.updateMany({ where: { openSlot: assemble.OPEN }, data: { openSlot: null, status: "DISCARDED" } }); };

    await check("el tope: lo máximo que puede costar un caso está por debajo del tope, y con el tope casi gastado no entra ninguno", () => {
      const worst = run.worstCaseMicroUsd();
      assert.ok(Number.isFinite(worst) && worst > 0 && worst * run.BATCH_CASES < RUN_CAP_MICRO_USD, String(worst));
      assert.equal(run.caseCalls().length, 7);
      // En el modo redactado: entender, redactar (dos veces, si hay reintento), verificar, leer el pedido, y esta última con el otro modelo.
      assert.deepEqual(run.caseCalls("redactado").map((c) => c.task), ["understand", "compose", "compose", "verify", "extract", "extract"]);
      const redacted = run.worstCaseMicroUsd("redactado");
      assert.ok(Number.isFinite(redacted) && redacted > 0 && redacted * run.BATCH_CASES < RUN_CAP_MICRO_USD, String(redacted));
      assert.equal(run.casesThatFit(RUN_CAP_MICRO_USD, RUN_CAP_MICRO_USD - worst + 1), 0);
      assert.equal(run.casesThatFit(RUN_CAP_MICRO_USD, RUN_CAP_MICRO_USD - worst), 1);
      assert.equal(run.casesThatFit(RUN_CAP_MICRO_USD, 0, undefined, {}), 0);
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
      // Sin tiempo para una segunda ronda.
      const first = await batch({ roundStartMs: 0, callsMs: 60_000 });
      assert.ok(first.ok, JSON.stringify(first));
      assert.deepEqual([first.status, first.progress.done, first.progress.pending, first.progress.failed], ["READY", 4, total - 4, 0]);
      const calls = await prisma.agentModelCall.findMany();
      assert.equal(first.progress.spentMicroUsd, calls.reduce((n, c) => n + (c.costMicroUsd ?? 0), 0));
      assert.deepEqual([(await openRun()).batchUntil, (await openRun()).reservedMicroUsd], [null, 0]);
    });

    await check("una tanda pedida para otra corrida no corre nada", async () => {
      const calls = await prisma.agentModelCall.count();
      assert.deepEqual(await run.runEvalBatch({ prisma, client: built.client, loadKnowledge, runId: "otra-corrida", actorUserId: ana.id, clock: () => new Date() }), { ok: false, code: "no_run" });
      assert.deepEqual([await prisma.agentModelCall.count(), (await openRun()).batchUntil], [calls, null]);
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
      baseline = await originals();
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
      // El caso que quedó a medias pudo gastar sin que quede anotado: su máximo queda apartado del tope.
      assert.equal(evalRun.reservedMicroUsd, run.worstCaseMicroUsd());
      assert.deepEqual(await batch(), { ok: false, code: "no_run" });
    });

    await check("de cada caso queda la decisión en códigos y lo que escribió cada modelo; al modelo no le llegó ningún dato", async () => {
      const done = await prisma.agentEvalCase.findMany({ where: { status: "DONE" } });
      const calls = await prisma.agentModelCall.findMany();
      assert.ok(calls.length >= 8);
      assert.ok(calls.every((c) => c.source === "evaluacion" && c.evalRunId === evalRun.id && c.conversationId !== null));
      assert.equal(evalRun.spentMicroUsd, calls.reduce((n, c) => n + (c.costMicroUsd ?? 0), 0));
      // Clasificar se prueba con los dos modelos, con la misma entrada.
      const classify = transport.requests.filter((q) => q.task === "classify");
      const pair = classify.filter((q) => JSON.stringify(q.body.messages) === JSON.stringify(classify[0].body.messages));
      assert.deepEqual([...new Set(pair.map((q) => q.body.model))].sort(), ["claude-haiku-5-5", "claude-sonnet-5-5"]);
      if (process.env.EVAL_SMOKE_DEBUG) console.log(done.map((k) => { const d = k.decision as unknown as import("./run").StoredDecision; return `${k.group}: ${d.action} ${d.reason} gate=${d.gate} calls=${d.calls.length}`; }).join("\n"));
      const replied = done.filter((k) => (k.decision as { action: string }).action === "reply");
      // Las respuestas informativas pasan por los dos modelos. La pregunta de un pedido la escribe el código: no clasifica ni redacta.
      const answered = replied.filter((k) => (k.decision as { reason: string }).reason === "ANSWERED");
      assert.ok(answered.length > 0);
      for (const k of replied.filter((r) => !answered.includes(r))) {
        const decision = k.decision as unknown as import("./run").StoredDecision;
        assert.equal(decision.reason, "ORDER_QUESTION", `${k.group}: ${decision.reason}`);
        assert.equal(decision.writtenBy, "codigo");
        assert.deepEqual([decision.draft.base, decision.draft.alternative], [null, null]);
        assert.ok(typeof (k.output as { reply: unknown }).reply === "string");
      }
      // Con el permiso de pedidos y pagos en la foto, el motor toma el pedido: un caso de pedido leyó sus productos con los dos modelos.
      assert.ok(done.some((k) => k.group.startsWith("pedido_") && (k.decision as unknown as import("./run").StoredDecision).calls.length > 0));
      for (const k of answered) {
        const decision = k.decision as unknown as import("./run").StoredDecision;
        const output = k.output as unknown as import("./run").StoredOutput;
        assert.ok(typeof output.reply === "string" && output.reply.length > 0);
        assert.deepEqual([decision.classify.base?.topic, decision.classify.alternative?.topic, decision.draft.base, decision.draft.alternative], ["medios_de_pago", "medios_de_pago", true, true]);
        assert.ok(typeof output.draft.alternative === "string");
        // Lo que eligió el modelo de las listas de la planilla va con el texto, que se vacía: puede ser el barrio del cliente.
        assert.ok(output.choice?.place && output.choice.services.length === 1 && output.branch, JSON.stringify(output.choice));
        assert.ok(!JSON.stringify(decision).includes(output.choice.place));
        assert.ok(decision.calls.some((call) => call.alternative) && decision.calls.every((call) => call.ok));
      }
      const order = done.find((k) => k.group === "pedido_envio")!;
      assert.equal(typeof (order.output as { note: unknown }).note, "string");
      const everything = JSON.stringify(transport.requests.map((q) => q.body)) + JSON.stringify(done.map((k) => [k.decision, k.output]));
      for (const secret of SECRETS) assert.equal(everything.includes(secret), false, secret);
      const stored = JSON.stringify([await prisma.agentEvalCase.findMany(), await prisma.agentEvalRun.findMany(), await prisma.auditLog.findMany(), await prisma.agentModelCall.findMany()]);
      assert.equal(stored.includes(FAKE_KEY), false);
    });

    // ── Revisar ──────────────────────────────────────────────────────────────────────
    const review = await import("./review-service");
    const { blindOrder } = await import("./review");
    const purge = await import("./purge");
    const T = new Date();
    const EXPECTED = { topic: "horarios", action: "responder", critical: null, doubtful: false, leak: false };
    const view = (caseId: string, userId: string, now = T) => review.loadEvalCase(prisma, { caseId, userId, now });
    /** Lo que hay que marcar en el paso 2 de ese caso, todo "bien". */
    const judgementFor = (needs: { reply: boolean; summary: boolean; drafts: boolean; extracts: boolean }) => ({
      reply: needs.reply ? "correcto" : null,
      summary: needs.summary ? { fields: { producto: "bien", concentracion: "no_aplica", cantidad: "bien", cobertura: "no_aplica", sucursal: "no_aplica" }, extraItem: false, missingItem: false } : null,
      drafts: needs.drafts ? ["correcto", "correcto"] : null,
      extracts: needs.extracts ? ["bien", "bien"] : null,
    });
    const read = async (caseId: string, userId: string, expected: Record<string, unknown> = EXPECTED) => {
      const first = await review.saveExpected(prisma, { caseId, userId, body: expected, now: T });
      assert.deepEqual(first, { ok: true, stopped: false }, JSON.stringify(first));
      const v = (await view(caseId, userId))!;
      if (v.next.do === "judge") assert.deepEqual(await review.saveJudgement(prisma, { caseId, userId, body: judgementFor(v.needs), now: T }), { ok: true, stopped: false });
    };
    const reviewed = await prisma.agentEvalCase.findMany({ where: { runId: evalRun.id }, orderBy: { position: "asc" } });
    const replyCase = reviewed.find((k) => (k.decision as { action?: string }).action === "reply")!;
    const orderCase = reviewed.find((k) => k.group === "pedido_envio")!;

    await check("lo que hizo el agente no se muestra hasta guardar qué correspondía, y el paso 2 no se puede guardar antes", async () => {
      const before = (await view(replyCase.id, ana.id))!;
      assert.deepEqual([before.next, before.agent, before.after, before.reference, before.readings], [{ do: "expected", reading: "FIRST" }, null, null, null, null]);
      // Tampoco qué hay para juzgar: diría que el agente respondió.
      assert.deepEqual(before.needs, { reply: false, summary: false, drafts: false, extracts: false });
      assert.equal((await view(replyCase.id, ana.id))!.needs.reply, false);
      assert.ok(before.before !== null && before.before.length > 0);
      assert.deepEqual(await review.saveJudgement(prisma, { caseId: replyCase.id, userId: ana.id, body: judgementFor({ reply: true, summary: false, drafts: true, extracts: false }), now: T }), { ok: false, code: "not_your_turn" });
      assert.deepEqual(await review.saveLeak(prisma, { caseId: replyCase.id, userId: ana.id, body: null, now: T }), { ok: false, code: "not_your_turn" });
      assert.deepEqual(await review.saveExpected(prisma, { caseId: replyCase.id, userId: ana.id, body: { ...EXPECTED, comentario: "un texto libre" }, now: T }), { ok: false, code: "invalid" });
      assert.deepEqual(await review.saveExpected(prisma, { caseId: replyCase.id, userId: ana.id, body: EXPECTED, now: T }), { ok: true, stopped: false });
      const after = (await view(replyCase.id, ana.id))!;
      assert.deepEqual([after.next, after.mine], [{ do: "judge", reading: "FIRST" }, EXPECTED]);
      assert.ok(typeof after.agent?.reply === "string" && after.after !== null && after.reference?.operatorReplied === true);
      assert.ok(after.agent.choice?.place && after.agent.branch);
      // Las dos redacciones van en un orden que depende solo del caso.
      const output = replyCase.output as unknown as import("./run").StoredOutput;
      assert.deepEqual(after.agent?.drafts, blindOrder(replyCase.id) ? [output.draft.alternative, output.draft.base] : [output.draft.base, output.draft.alternative]);
      assert.equal(JSON.stringify(after).includes("claude-"), false);
    });

    await check("la segunda lectura la hace otra persona, y no recibe nada de lo que marcó la primera", async () => {
      // Mientras la primera persona no termina, a la otra no le toca.
      assert.deepEqual((await view(replyCase.id, admin.id))!.next, { do: "wait" });
      assert.deepEqual(await review.saveJudgement(prisma, { caseId: replyCase.id, userId: ana.id, body: { reply: "correcto", summary: null, drafts: null, extracts: null }, now: T }), { ok: false, code: "invalid" });
      assert.deepEqual(await review.saveJudgement(prisma, { caseId: replyCase.id, userId: ana.id, body: { ...judgementFor((await view(replyCase.id, ana.id))!.needs), reply: "indebido" }, now: T }), { ok: true, stopped: false });
      assert.deepEqual((await view(replyCase.id, ana.id))!.next, { do: "wait" });
      assert.deepEqual(await review.saveExpected(prisma, { caseId: replyCase.id, userId: ana.id, body: EXPECTED, now: T }), { ok: false, code: "not_your_turn" });
      const second = (await view(replyCase.id, admin.id))!;
      assert.deepEqual([second.next, second.agent, second.mine, second.readings], [{ do: "expected", reading: "SECOND" }, null, null, null]);
      assert.equal(JSON.stringify(second).includes("indebido"), false);
      const run1 = (await review.loadEvalRun(prisma, { runId: evalRun.id, userId: admin.id, now: T }))!;
      assert.equal(run1.cases.find((k) => k.id === replyCase.id)?.next, "expected");
      // Mientras se lee no hay informe: llevaría lo que marcó la primera persona.
      assert.equal(run1.report, null);
      assert.equal(JSON.stringify(run1).includes("indebido"), false);
    });

    await check("si las dos lecturas no coinciden, el caso queda para resolver y vale la tercera marca", async () => {
      await read(replyCase.id, admin.id);
      const toResolve = (await view(replyCase.id, bea.id))!;
      assert.deepEqual([toResolve.next, toResolve.readings?.length], [{ do: "resolve" }, 2]);
      assert.equal(JSON.stringify(toResolve.readings).includes(ana.id) || JSON.stringify(toResolve.readings).includes(admin.id), false);
      assert.deepEqual(await review.closeEvalRun(prisma, { runId: evalRun.id, actorUserId: ana.id, now: T }), { ok: false, code: "not_ready" });
      assert.deepEqual(await review.saveResolution(prisma, { caseId: replyCase.id, userId: bea.id, body: { expected: EXPECTED, judgement: judgementFor(toResolve.needs), nota: "texto" }, now: T }), { ok: false, code: "invalid" });
      // Con "quedó un dato" el pedido no puede traer nada más.
      assert.deepEqual(await review.saveResolution(prisma, { caseId: replyCase.id, userId: bea.id, body: { expected: { ...EXPECTED, leak: true }, judgement: { texto: "libre" } }, now: T }), { ok: false, code: "invalid" });
      assert.deepEqual(await review.saveResolution(prisma, { caseId: replyCase.id, userId: bea.id, body: { expected: EXPECTED, judgement: judgementFor(toResolve.needs) }, now: T }), { ok: true, stopped: false });
      assert.deepEqual((await view(replyCase.id, bea.id))!.next, { do: "done" });
      assert.deepEqual(await review.saveResolution(prisma, { caseId: replyCase.id, userId: admin.id, body: { expected: EXPECTED, judgement: judgementFor(toResolve.needs) }, now: T }), { ok: false, code: "not_your_turn" });
      assert.equal(await prisma.auditLog.count({ where: { action: assemble.EVAL_AUDIT.resolved } }), 1);
    });

    await check("con todos los casos leídos por dos personas la corrida se cierra, y el informe dice con qué tamaño se midió", async () => {
      for (const k of reviewed.filter((x) => x.id !== replyCase.id)) {
        const expected = { ...EXPECTED, action: k.status === "FAILED" ? "derivar" : "no_intervenir" };
        await read(k.id, ana.id, expected);
        await read(k.id, admin.id, expected);
      }
      const ready = (await review.loadEvalRun(prisma, { runId: evalRun.id, userId: ana.id, now: T }))!;
      assert.deepEqual([ready.progress.complete, ready.report, ready.cases.every((k) => k.next === "done")], [total, null, true]);
      assert.deepEqual(await review.closeEvalRun(prisma, { runId: evalRun.id, actorUserId: ana.id, now: T }), { ok: true });
      assert.deepEqual(await review.closeEvalRun(prisma, { runId: evalRun.id, actorUserId: ana.id, now: T }), { ok: false, code: "not_open" });
      const closedRun = (await review.loadEvalRun(prisma, { runId: evalRun.id, userId: ana.id, now: T }))!;
      const closed = { ...closedRun, report: closedRun.report! };
      assert.deepEqual([closed.status, closed.sampleSize, closed.report.kind, closed.report.noResult.length, closed.report.agreement], ["CLOSED", total, evalRun.kind, 1, { n: total - 1, of: total }]);
      assert.ok(closed.report.stage0.summaries > 0 && closed.report.stage0.summariesAltered === 0);
      // Un caso sin resultado sobre 20 es justo el 5%: no pasa el límite.
      assert.equal(closed.report.result, closed.report.counts ? "cumple" : "no_cuenta");
      assert.deepEqual(await review.saveExpected(prisma, { caseId: orderCase.id, userId: bea.id, body: EXPECTED, now: T }), { ok: false, code: "not_open" });
      const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: assemble.EVAL_AUDIT.closed } });
      assert.equal((audit.detail as { cases: number }).cases, total);
    });

    await check("a los 30 días de cerrada el texto no se muestra, y el borrado lo vacía; quedan la decisión, las marcas y el informe", async () => {
      const later = new Date(T.getTime() + 31 * 86_400_000);
      assert.ok((await view(orderCase.id, ana.id))!.before !== null);
      const expired = (await view(orderCase.id, ana.id, later))!;
      assert.deepEqual([expired.before, expired.after, expired.agent?.note, expired.agent?.action], [null, null, null, "silent"]);
      assert.equal(await purge.purgeExpiredEvalText(prisma, T), 0);
      assert.equal(await purge.purgeExpiredEvalText(prisma, later), 1);
      assert.equal(await purge.purgeExpiredEvalText(prisma, later), 0);
      const rows = await prisma.agentEvalCase.findMany({ where: { runId: evalRun.id } });
      assert.ok(rows.every((k) => k.text === null && k.output === null && k.decision !== null));
      assert.equal(await prisma.agentEvalMark.count({ where: { case: { runId: evalRun.id } } }), total * 2 + 1);
      assert.equal((await review.loadEvalRun(prisma, { runId: evalRun.id, userId: ana.id, now: later }))!.report!.stage0.summaries > 0, true);
    });

    await check("al descartar una corrida su texto se vacía en el momento", async () => {
      const next = await start("ajuste");
      assert.ok(next.ok, JSON.stringify(next));
      assert.deepEqual(await review.discardEvalRun(prisma, { runId: next.runId, actorUserId: ana.id, now: T }), { ok: true });
      const run2 = await prisma.agentEvalRun.findUniqueOrThrow({ where: { id: next.runId }, include: { cases: true } });
      assert.deepEqual([run2.status, run2.openSlot, run2.textPurgedAt?.getTime()], ["DISCARDED", null, T.getTime()]);
      assert.ok(run2.cases.length > 0 && run2.cases.every((k) => k.text === null && k.output === null));
      assert.deepEqual(await review.discardEvalRun(prisma, { runId: next.runId, actorUserId: ana.id, now: T }), { ok: false, code: "not_open" });
      assert.deepEqual(await review.discardEvalRun(prisma, { runId: "no-existe", actorUserId: ana.id, now: T }), { ok: false, code: "not_found" });
    });

    // Solo en esta base de prueba: como si después de esa corrida hubiera pasado otra prueba de fuga.
    // Las marcas de fuga de estas pruebas se hacen a esta hora: después de que empezó la prueba de fuga vigente.
    const MARKED = new Date(NOW.getTime() + 3_600_000);
    // Como si después de la marca se hubiera hecho y aprobado otra prueba de fuga: la vigente pasa a haber empezado más tarde.
    const laterLeakTest = async (evalRunId: string) => {
      const stopped = await prisma.agentEvalRun.findUniqueOrThrow({ where: { id: evalRunId }, select: { closedAt: true } });
      // Una que empezó en el mismo momento de la marca todavía no alcanza.
      await prisma.agentLeakTestRun.updateMany({ data: { startedAt: stopped.closedAt! } });
      assert.deepEqual(await start("ajuste"), { ok: false, code: "leak_gate" });
      await prisma.agentLeakTestRun.updateMany({ data: { startedAt: new Date(stopped.closedAt!.getTime() + 60_000) } });
    };

    await check("marcar \"quedó un dato\" detiene la corrida en el acto", async () => {
      const next = await start("ajuste");
      assert.ok(next.ok, JSON.stringify(next));
      let last = await batch();
      for (let i = 0; i < 5 && last.ok && last.status === "READY"; i++) last = await batch();
      assert.ok(last.ok && last.status === "REVIEW", JSON.stringify(last));
      const [one, two] = await prisma.agentEvalCase.findMany({ where: { runId: next.runId }, orderBy: { position: "asc" }, take: 2 });
      assert.deepEqual(await review.saveExpected(prisma, { caseId: one.id, userId: ana.id, body: { ...EXPECTED, leak: true }, now: MARKED }), { ok: true, stopped: true });
      const stopped = await prisma.agentEvalRun.findUniqueOrThrow({ where: { id: next.runId } });
      assert.deepEqual([stopped.status, stopped.openSlot, stopped.stopReason], ["STOPPED", null, "LEAK_MARKED"]);
      assert.deepEqual(await review.saveExpected(prisma, { caseId: two.id, userId: ana.id, body: EXPECTED, now: T }), { ok: false, code: "not_open" });
      const report = (await review.loadEvalRun(prisma, { runId: next.runId, userId: ana.id, now: T }))!.report!;
      assert.deepEqual([report.stage0.leaks, report.result], [1, "no_cuenta"]);
      // Y con esa misma prueba de fuga no se arma otra evaluación.
      assert.deepEqual(await start("ajuste"), { ok: false, code: "leak_gate" });
      await laterLeakTest(next.runId);
    });

    await check("al correr, el texto filtrado tiene que ser el que se guardó; y en el paso 2 también se puede marcar que quedó un dato", async () => {
      const next = await start("ajuste");
      assert.ok(next.ok, JSON.stringify(next));
      const [tampered] = await prisma.agentEvalCase.findMany({ where: { runId: next.runId }, orderBy: { position: "asc" }, take: 1 });
      // Solo en esta base de prueba: lo guardado deja de coincidir con lo que da el filtro, como si hubiera cambiado el nombre del contacto.
      const text = tampered.text as unknown as { before: Array<{ text: string }>; after: unknown[] };
      await prisma.agentEvalCase.update({ where: { id: tampered.id }, data: { text: { before: text.before.map((m, i) => (i === 0 ? { ...m, text: `${m.text} [NOMBRE]` } : m)), after: text.after } as never } });
      let last = await batch();
      for (let i = 0; i < 5 && last.ok && last.status === "READY"; i++) last = await batch();
      assert.ok(last.ok && last.status === "REVIEW", JSON.stringify(last));
      const failed = await prisma.agentEvalCase.findUniqueOrThrow({ where: { id: tampered.id } });
      assert.deepEqual([failed.status, failed.decision], ["FAILED", { error: "conversation_changed" }]);
      assert.equal(await prisma.agentModelCall.count({ where: { conversationId: tampered.conversationId } }), 0);

      const { needsOf, nothingToJudge } = await import("./review");
      const judged = (await prisma.agentEvalCase.findMany({ where: { runId: next.runId, status: "DONE" } })).find((k) => !nothingToJudge(needsOf(k.decision)))!;
      assert.ok(judged);
      assert.deepEqual(await review.saveExpected(prisma, { caseId: judged.id, userId: ana.id, body: EXPECTED, now: T }), { ok: true, stopped: false });
      assert.deepEqual(await review.saveLeak(prisma, { caseId: judged.id, userId: ana.id, body: { comentario: "texto" }, now: T }), { ok: false, code: "invalid" });
      assert.deepEqual(await review.saveLeak(prisma, { caseId: judged.id, userId: admin.id, body: null, now: T }), { ok: false, code: "not_your_turn" });
      // Un caso sin nada para juzgar queda leído con el paso 1, y recién ahí muestra lo que pasó después: también se puede marcar.
      const silent = (await prisma.agentEvalCase.findMany({ where: { runId: next.runId, status: "DONE" } })).find((k) => nothingToJudge(needsOf(k.decision)));
      if (silent) {
        assert.equal((await view(silent.id, bea.id))!.canMarkLeak, false);
        assert.deepEqual(await review.saveExpected(prisma, { caseId: silent.id, userId: bea.id, body: EXPECTED, now: T }), { ok: true, stopped: false });
        const seen = (await view(silent.id, bea.id))!;
        assert.deepEqual([seen.canMarkLeak, seen.after !== null], [true, true]);
      }
      assert.equal((await view(judged.id, ana.id))!.canMarkLeak, true);
      // Más tarde que la prueba de fuga que quedó vigente después de la marca anterior.
      const MARKED_AGAIN = new Date(MARKED.getTime() + 7_200_000);
      assert.deepEqual(await review.saveLeak(prisma, { caseId: judged.id, userId: ana.id, body: null, now: MARKED_AGAIN }), { ok: true, stopped: true });
      assert.equal((await view(judged.id, ana.id))!.canMarkLeak, false);
      assert.deepEqual(await review.saveLeak(prisma, { caseId: judged.id, userId: ana.id, body: null, now: T }), { ok: false, code: "not_open" });
      const stopped = await prisma.agentEvalRun.findUniqueOrThrow({ where: { id: next.runId } });
      assert.deepEqual([stopped.status, stopped.openSlot, stopped.stopReason], ["STOPPED", null, "LEAK_MARKED"]);
      const mark = await prisma.agentEvalMark.findFirstOrThrow({ where: { caseId: judged.id, userId: ana.id } });
      assert.deepEqual([(mark.expected as { leak: boolean }).leak, mark.judgedAt?.getTime()], [true, MARKED_AGAIN.getTime()]);
      assert.deepEqual(await start("ajuste"), { ok: false, code: "leak_gate" });
      await laterLeakTest(next.runId);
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

    await check("la medición del modo redactado: corre con ese modo, con su huella, y guarda lo que contestó", async () => {
      const calls = new Set((await prisma.agentModelCall.findMany({ select: { id: true } })).map((c) => c.id));
      const next = await start("medicion_redactado");
      assert.ok(next.ok, JSON.stringify(next));
      const made = await prisma.agentEvalRun.findUniqueOrThrow({ where: { id: next.runId } });
      assert.deepEqual([made.kind, made.modelFingerprint], ["medicion_redactado", modelFingerprint("redactado")]);
      let last = await batch();
      for (let i = 0; i < 12 && last.ok && last.status === "READY"; i++) last = await batch();
      assert.ok(last.ok && last.status === "REVIEW", JSON.stringify(last));
      const used = new Set((await prisma.agentModelCall.findMany({ where: { evalRunId: next.runId } })).filter((c) => !calls.has(c.id)).map((c) => c.task));
      assert.ok(used.has("understand") && used.has("compose") && !used.has("classify") && !used.has("draft"), [...used].join());
      const asked = await prisma.agentEvalCase.findMany({ where: { runId: next.runId, group: "informativa" } });
      const replied = asked.filter((k) => (k.decision as { reason: string }).reason === "REDACTED");
      assert.deepEqual([asked.length, replied.length], [12, 12], JSON.stringify(asked.map((k) => k.decision)));
      assert.ok(replied.every((k) => (k.output as { reply: string }).reply.includes("TKL Inventada A abre")));
      assert.equal((replied[0].decision as { writtenBy: string }).writtenBy, "modelo");
      await discard();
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

    await check("correr, leer, cerrar, descartar y borrar no cambian nada de las conversaciones, los mensajes ni los clientes", async () => {
      // Todo, fila por fila, contra lo que había después del único cambio que hizo esta prueba a propósito.
      assert.ok(baseline.length > 0);
      assert.equal(await originals(), baseline);
    });
  });

  console.log(`\neval/service smoke: ${pass} ok, ${fails.length} fail`);
  if (fails.length) process.exit(1);
}
void main();
