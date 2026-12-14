/**
 * SMOKE de las consultas de la bandeja (filtros, búsqueda, orden y datos de cada fila) contra
 * una base Postgres LOCAL EFÍMERA (nunca Neon). Nombres, teléfonos y textos inventados.
 *
 *   npx tsx src/lib/call-center/inbox-list.smoke.ts
 */
import assert from "node:assert/strict";
import type { PrismaClient, ConversationStatus, ConversationMessageAuthor } from "@prisma/client";
import { withEphemeralDb } from "./metrics/smoke-db";
import type { InboxFilters } from "./inbox-list";
import type { OperatorFilter } from "./operator-display";

const NOW = new Date("2026-03-10T18:00:00.000Z");
const minAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

let pass = 0;
const fails: string[] = [];
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fails.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

type Msg = { author: ConversationMessageAuthor; min: number; body?: string | null; isPrivate?: boolean };
interface Spec {
  name: string | null; phone: string; snapshot?: string; status: ConversationStatus;
  assignee?: string; assigneeType?: string; updatedMin: number; msgs: Msg[]; botExitMin?: number;
}

// Cuentas inventadas: 9001 y 9002 operadores, 9009 de sistema.
const ACCOUNTS = [
  { externalId: "9001", alias: "Mostrador", system: false, supervision: false },
  { externalId: "9002", alias: null, system: false, supervision: false },
  { externalId: "9009", alias: null, system: true, supervision: false },
] as const;

const SPECS: Record<string, Spec> = {
  // Espera hace 300 min: la que más espera. La fila de la conversación no se actualiza desde
  // hace 600 min, pero su último mensaje es de hace 100: esa es su última actividad.
  viejaEspera: { name: "Ana Prueba", phone: "+5491100000001", status: "ASIGNADA", assignee: "9001", assigneeType: "USER", updatedMin: 600,
    msgs: [{ author: "OPERATOR", min: 400, body: "respuesta inventada" }, { author: "CUSTOMER", min: 300, body: "primera sin responder" }, { author: "CUSTOMER", min: 100, body: "segunda sin responder" }] },
  // Espera hace 50 min, sin respuesta humana; el bot contestó después y eso no corta la espera.
  nuevaEspera: { name: "Bruno Ejemplo", phone: "+5491100000002", status: "SIN_ASIGNAR", assignee: "9009", assigneeType: "USER", updatedMin: 5, botExitMin: 45,
    msgs: [{ author: "CUSTOMER", min: 50, body: "quiero consultar" }, { author: "BOT", min: 49, body: "menú inventado" }] },
  // Respondida: no espera. La nota interna posterior no cuenta como último mensaje.
  respondida: { name: "Darío Ñandú", phone: "+5491100000003", status: "ASIGNADA", assignee: "9002", updatedMin: 20,
    msgs: [{ author: "CUSTOMER", min: 60, body: "hola" }, { author: "OPERATOR", min: 30, body: "respuesta pública inventada" }, { author: "OPERATOR", min: 12, body: "nota interna inventada", isPrivate: true }] },
  // Resuelta con el cliente escribiendo último: no espera (está cerrada).
  resuelta: { name: "Ana Otra", phone: "+5491100000004", status: "RESUELTA", assignee: "9001", assigneeType: "USER", updatedMin: 10,
    msgs: [{ author: "OPERATOR", min: 200, body: "listo" }, { author: "CUSTOMER", min: 190, body: "gracias" }] },
  // Asignada a un bot con el mismo número que una cuenta: cuenta como "Sin tomar", no como la 9001.
  bot: { name: null, phone: "+5491155550000", snapshot: "+54 9 11 5555-0000", status: "PENDIENTE", assignee: "9001", assigneeType: "AGENT_BOT", updatedMin: 1,
    msgs: [{ author: "CUSTOMER", min: 2, body: null }] },
  // Sin asignado y sin mensajes.
  vacia: { name: "50% Raro_Nombre", phone: "+5491100000006", status: "PENDIENTE", updatedMin: 500, msgs: [] },
};

async function seed(prisma: PrismaClient): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  let n = 0;
  for (const [key, s] of Object.entries(SPECS)) {
    const customer = await prisma.customer.create({ data: { phone: s.phone, displayName: s.name } });
    const c = await prisma.conversation.create({
      data: {
        customerId: customer.id, status: s.status, source: "EMOZION", externalConversationId: `inbox-${key}`,
        customerPhoneSnapshot: s.snapshot ?? null, externalAssigneeId: s.assignee ?? null, externalAssigneeType: s.assigneeType ?? null,
      },
    });
    for (const m of s.msgs) {
      await prisma.conversationMessage.create({
        data: { conversationId: c.id, author: m.author, body: m.body === undefined ? "texto inventado" : m.body, isPrivate: !!m.isPrivate, sentAt: minAgo(m.min), externalMessageId: `inbox-${++n}` },
      });
    }
    if (s.botExitMin !== undefined) {
      await prisma.conversationStateHistory.create({ data: { conversationId: c.id, fromStatus: "PENDIENTE", toStatus: "SIN_ASIGNAR", changedAt: minAgo(s.botExitMin) } });
    }
    // updatedAt es automático: se fija a mano al final para controlar el orden.
    await prisma.conversation.update({ where: { id: c.id }, data: { updatedAt: minAgo(s.updatedMin) } });
    ids[key] = c.id;
  }
  return ids;
}

async function main() {
  await withEphemeralDb("tkl_smoke_inbox_list", async (prisma) => {
    const { countInbox, lastActivity, loadInboxPageIds, loadInboxRowDetails } = await import("./inbox-list");
    const { operatorWhere } = await import("./operator-display");
    const ids = await seed(prisma);
    const keyOf = (id: string) => Object.entries(ids).find(([, v]) => v === id)?.[0] ?? id;
    const all = { skip: 0, take: 50 };
    const none: InboxFilters = { status: null, operator: null, q: null };
    const list = async (f: Partial<InboxFilters>, sort: "recent" | "wait" = "recent", page = all) =>
      (await loadInboxPageIds({ ...none, ...f }, ACCOUNTS, sort, page)).map(keyOf);

    await check("sin filtros: todas, por última actividad (un mensaje nuevo cuenta aunque la conversación no se haya actualizado)", async () => {
      assert.equal(await countInbox(none, ACCOUNTS), 6);
      // `viejaEspera` se actualizó hace 600 min y `vacia` hace 500, pero la primera tiene un mensaje de hace 100.
      assert.deepEqual(await list({}), ["bot", "nuevaEspera", "resuelta", "respondida", "viejaEspera", "vacia"]);
    });

    await check("filtro por operador: da lo mismo que operatorWhere, con y sin estado", async () => {
      const operators: Array<OperatorFilter | null> = [null, { kind: "NONE" }, { kind: "SYSTEM" }, { kind: "ACCOUNT", account: "9001" }, { kind: "ACCOUNT", account: "9002" }, { kind: "ACCOUNT", account: "7777" }];
      const statuses: Array<ConversationStatus | null> = [null, "PENDIENTE", "SIN_ASIGNAR", "ASIGNADA", "RESUELTA"];
      for (const operator of operators) for (const status of statuses) {
        const expected = await prisma.conversation.findMany({ where: { ...(status ? { status } : {}), ...operatorWhere(operator, ACCOUNTS) }, select: { id: true } });
        const label = `${JSON.stringify(operator)} ${status}`;
        assert.equal(await countInbox({ status, operator, q: null }, ACCOUNTS), expected.length, label);
        assert.deepEqual((await list({ status, operator })).sort(), expected.map((c) => keyOf(c.id)).sort(), label);
      }
    });

    await check("un bot con el número de una cuenta es \"Sin tomar\", no esa cuenta", async () => {
      assert.deepEqual(await list({ operator: { kind: "ACCOUNT", account: "9001" } }), ["resuelta", "viejaEspera"]);
      assert.deepEqual(await list({ operator: { kind: "SYSTEM" } }), ["bot", "nuevaEspera"]);
      assert.deepEqual(await list({ operator: { kind: "NONE" } }), ["vacia"]);
      // Sin cuentas de sistema configuradas, "Sin tomar" son solo los bots.
      assert.deepEqual((await loadInboxPageIds({ ...none, operator: { kind: "SYSTEM" } }, [], "recent", all)).map(keyOf), ["bot"]);
    });

    await check("búsqueda por nombre: sin distinguir mayúsculas, y combinada con el estado", async () => {
      assert.deepEqual(await list({ q: "ana" }), ["resuelta", "viejaEspera"]);
      assert.deepEqual(await list({ q: "ANA PRU" }), ["viejaEspera"]);
      assert.deepEqual(await list({ q: "ana", status: "RESUELTA" }), ["resuelta"]);
      assert.equal(await countInbox({ ...none, q: "nadie con este nombre" }, ACCOUNTS), 0);
      // Sin tildes de ningún lado; la ñ es otra letra.
      assert.deepEqual(await list({ q: "dario" }), ["respondida"]);
      assert.deepEqual(await list({ q: "DARÍO ñan" }), ["respondida"]);
      assert.deepEqual(await list({ q: "nandu" }), []);
    });

    await check("búsqueda: % y _ se buscan como texto, y una comilla no rompe la consulta", async () => {
      assert.deepEqual(await list({ q: "50%" }), ["vacia"]);
      assert.deepEqual(await list({ q: "raro_nombre" }), ["vacia"]);
      assert.deepEqual(await list({ q: "%" }), ["vacia"]);
      assert.deepEqual(await list({ q: "_" }), ["vacia"]);
      assert.deepEqual(await list({ q: "'; DROP TABLE \"Conversation\"; --" }), []);
      assert.equal(await countInbox(none, ACCOUNTS), 6);
    });

    await check("búsqueda por teléfono: con o sin espacios, guiones y +", async () => {
      assert.deepEqual(await list({ q: "5555-0000" }), ["bot"]);
      assert.deepEqual(await list({ q: "+54 9 11 5555" }), ["bot"]);
      assert.deepEqual(await list({ q: "0000003" }), ["respondida"]);
      // Dos dígitos no alcanzan para buscar por teléfono.
      assert.deepEqual(await list({ q: "55" }), []);
    });

    await check("orden por mayor espera: primero las que esperan, de más a menos; después el resto", async () => {
      // `bot` espera hace 2 min (escribió y nadie respondió); `resuelta` y `respondida` no esperan.
      assert.deepEqual(await list({}, "wait"), ["viejaEspera", "nuevaEspera", "bot", "resuelta", "respondida", "vacia"]);
      assert.deepEqual(await list({ status: "RESUELTA" }, "wait"), ["resuelta"]);
      assert.deepEqual(await list({ operator: { kind: "SYSTEM" } }, "wait"), ["nuevaEspera", "bot"]);
    });

    await check("paginado: las páginas no repiten ni saltean, en los dos órdenes", async () => {
      for (const sort of ["recent", "wait"] as const) {
        const whole = await list({}, sort);
        const paged = [...await list({}, sort, { skip: 0, take: 4 }), ...await list({}, sort, { skip: 4, take: 4 })];
        assert.deepEqual(paged, whole, sort);
      }
    });

    await check("datos de la fila: último mensaje público, espera y salida del bot", async () => {
      const d = await loadInboxRowDetails(Object.values(ids));
      const of = (k: string) => d.get(ids[k])!;
      assert.equal(d.size, 6);
      // Espera desde el PRIMER mensaje sin responder; la vista previa es el último.
      assert.equal(of("viejaEspera").waitStart?.getTime(), minAgo(300).getTime());
      assert.equal(of("viejaEspera").lastCustomerAt?.getTime(), minAgo(100).getTime());
      assert.deepEqual(of("viejaEspera").last, { author: "CUSTOMER", body: "segunda sin responder" });
      assert.equal(of("viejaEspera").hasHumanResponse, true);
      // El bot respondió último: se ve en la vista previa, pero el cliente sigue esperando.
      assert.deepEqual(of("nuevaEspera").last, { author: "BOT", body: "menú inventado" });
      assert.equal(of("nuevaEspera").waitStart?.getTime(), minAgo(50).getTime());
      assert.equal(of("nuevaEspera").hasHumanResponse, false);
      assert.equal(of("nuevaEspera").botExitAt?.getTime(), minAgo(45).getTime());
      // La nota interna no se muestra ni cuenta.
      assert.deepEqual(of("respondida").last, { author: "OPERATOR", body: "respuesta pública inventada" });
      assert.equal(of("respondida").waitStart, null);
      // Resuelta: no espera aunque el cliente haya escrito último.
      assert.equal(of("resuelta").waitStart, null);
      assert.deepEqual(of("resuelta").last, { author: "CUSTOMER", body: "gracias" });
      // Mensaje sin texto y conversación sin mensajes.
      assert.deepEqual(of("bot").last, { author: "CUSTOMER", body: null });
      assert.deepEqual(of("vacia"), { last: null, waitStart: null, lastCustomerAt: null, hasHumanResponse: false, botExitAt: null, lastMessageAt: null, firstCustomerAt: null, invalidOptionCount: 0 });
      // Primer mensaje del cliente, y ninguna tiene mensajes de opción inválida del bot.
      assert.equal(of("viejaEspera").firstCustomerAt?.getTime(), minAgo(300).getTime());
      assert.equal(of("nuevaEspera").invalidOptionCount, 0);
      // Última actividad: el último mensaje, sea cual sea (también la nota interna), si es más nuevo.
      assert.equal(of("viejaEspera").lastMessageAt?.getTime(), minAgo(100).getTime());
      assert.equal(of("respondida").lastMessageAt?.getTime(), minAgo(12).getTime());
      assert.equal(lastActivity(minAgo(600), of("viejaEspera").lastMessageAt).getTime(), minAgo(100).getTime());
      assert.equal(lastActivity(minAgo(5), of("nuevaEspera").lastMessageAt).getTime(), minAgo(5).getTime());
      assert.equal(lastActivity(minAgo(500), null).getTime(), minAgo(500).getTime());
    });

    await check("un mensaje sin hora (guardado con la hora cero) no cuenta para la espera", async () => {
      const customer = await prisma.customer.create({ data: { phone: "+5491100000098" } });
      const c = await prisma.conversation.create({ data: { customerId: customer.id, status: "PENDIENTE", externalConversationId: "inbox-sin-hora" } });
      await prisma.conversationMessage.create({ data: { conversationId: c.id, author: "CUSTOMER", body: "sin hora", sentAt: new Date(0), externalMessageId: "inbox-sin-hora-1" } });
      await prisma.conversation.update({ where: { id: c.id }, data: { updatedAt: minAgo(700) } });
      // No encabeza "Mayor espera" con décadas de espera: va con las que no esperan, al final.
      const wait = await loadInboxPageIds(none, ACCOUNTS, "wait", all);
      assert.equal(keyOf(wait[0]), "viejaEspera");
      assert.equal(wait[wait.length - 1], c.id);
      const d = (await loadInboxRowDetails([c.id])).get(c.id)!;
      assert.equal(d.waitStart, null);
      assert.equal(d.lastCustomerAt, null);
      // Con un mensaje con hora después, espera desde ese.
      await prisma.conversationMessage.create({ data: { conversationId: c.id, author: "CUSTOMER", body: "con hora", sentAt: minAgo(30), externalMessageId: "inbox-sin-hora-2" } });
      assert.equal((await loadInboxRowDetails([c.id])).get(c.id)?.waitStart?.getTime(), minAgo(30).getTime());
      await prisma.conversation.delete({ where: { id: c.id } });
    });

    await check("trabados en el bot: filtro, primero en \"Mayor espera\" y datos de la fila; la consulta y bot-stuck.ts coinciden", async () => {
      const { botStuck, isInvalidOptionMessage } = await import("./bot-stuck");
      const INVALIDA = "🙋🏻‍♂️ Por favor ingresa nuevamente la opción 🤗";
      const SIN_EMOJI = "Por favor ingresa nuevamente la opción";
      type M = { author: ConversationMessageAuthor; min: number; body: string; isPrivate?: boolean };
      const cases: Record<string, { status: ConversationStatus; msgs: M[] }> = {
        // 1 repetición: no marca.
        unaVez: { status: "PENDIENTE", msgs: [{ author: "CUSTOMER", min: 9, body: "texto inventado" }, { author: "BOT", min: 8, body: INVALIDA }] },
        // 2 repeticiones (una sin emoji): marca. Espera hace 6 min, menos que todas las demás.
        dosVeces: { status: "PENDIENTE", msgs: [{ author: "CUSTOMER", min: 6, body: "texto inventado" }, { author: "BOT", min: 5, body: INVALIDA }, { author: "CUSTOMER", min: 4, body: "otro texto inventado" }, { author: "BOT", min: 3, body: SIN_EMOJI }] },
        // 2 repeticiones y ya respondió un operador: no marca.
        dosVecesRespondida: { status: "ASIGNADA", msgs: [{ author: "CUSTOMER", min: 40, body: "texto inventado" }, { author: "BOT", min: 39, body: INVALIDA }, { author: "BOT", min: 38, body: INVALIDA }, { author: "OPERATOR", min: 20, body: "respuesta inventada" }] },
        // 3 repeticiones y solo una nota interna de un operador: la nota no es una respuesta, marca.
        tresVecesConNota: { status: "SIN_ASIGNAR", msgs: [{ author: "CUSTOMER", min: 15, body: "texto inventado" }, { author: "BOT", min: 14, body: INVALIDA }, { author: "BOT", min: 13, body: INVALIDA }, { author: "BOT", min: 12, body: INVALIDA }, { author: "OPERATOR", min: 11, body: "nota inventada", isPrivate: true }] },
        // 2 repeticiones y resuelta: no marca.
        dosVecesResuelta: { status: "RESUELTA", msgs: [{ author: "CUSTOMER", min: 70, body: "texto inventado" }, { author: "BOT", min: 69, body: INVALIDA }, { author: "BOT", min: 68, body: INVALIDA }] },
        // El cliente escribe el mismo texto dos veces: solo cuentan los mensajes del bot.
        clienteLoEscribe: { status: "PENDIENTE", msgs: [{ author: "CUSTOMER", min: 30, body: SIN_EMOJI }, { author: "CUSTOMER", min: 29, body: SIN_EMOJI }, { author: "BOT", min: 28, body: "menú inventado" }] },
      };
      const made: string[] = [];
      let k = 0;
      for (const [key, s] of Object.entries(cases)) {
        const customer = await prisma.customer.create({ data: { phone: `+54911000001${String(++k).padStart(2, "0")}` } });
        const c = await prisma.conversation.create({ data: { customerId: customer.id, status: s.status, externalConversationId: `inbox-trabado-${key}` } });
        let n = 0;
        for (const m of s.msgs) {
          await prisma.conversationMessage.create({ data: { conversationId: c.id, author: m.author, body: m.body, isPrivate: !!m.isPrivate, sentAt: minAgo(m.min), externalMessageId: `inbox-trabado-${key}-${++n}` } });
        }
        ids[key] = c.id;
        made.push(c.id);
      }
      try {
        // Filtro: solo las dos trabadas, solo o combinado.
        assert.equal(await countInbox({ ...none, stuck: true }, ACCOUNTS), 2);
        assert.deepEqual((await list({ stuck: true })).sort(), ["dosVeces", "tresVecesConNota"]);
        assert.deepEqual(await list({ stuck: true, status: "PENDIENTE" }), ["dosVeces"]);
        assert.deepEqual(await list({ stuck: true, status: "RESUELTA" }), []);
        // "Mayor espera": las trabadas primero (entre ellas, la que más espera), aunque otras esperen mucho más.
        const wait = await list({}, "wait");
        assert.deepEqual(wait.slice(0, 4), ["tresVecesConNota", "dosVeces", "viejaEspera", "nuevaEspera"]);
        assert.deepEqual(await list({ stuck: true }, "wait"), ["tresVecesConNota", "dosVeces"]);
        // Sin el filtro siguen estando todas.
        assert.equal(await countInbox(none, ACCOUNTS), 12);
        // Datos de la fila, y la misma regla calculada sobre ellos.
        const d = await loadInboxRowDetails(made);
        const of = (key: string) => d.get(ids[key])!;
        const counts = Object.fromEntries(Object.keys(cases).map((key) => [key, of(key).invalidOptionCount]));
        assert.deepEqual(counts, { unaVez: 1, dosVeces: 2, dosVecesRespondida: 2, tresVecesConNota: 3, dosVecesResuelta: 2, clienteLoEscribe: 0 });
        for (const [key, s] of Object.entries(cases)) {
          assert.equal(of(key).invalidOptionCount, s.msgs.filter((m) => m.author === "BOT" && isInvalidOptionMessage(m.body)).length, key);
        }
        const marked = Object.keys(cases).filter((key) => botStuck({ ...of(key), resolved: cases[key].status === "RESUELTA" }, NOW) !== null);
        assert.deepEqual(marked.sort(), ["dosVeces", "tresVecesConNota"]);
        assert.deepEqual(botStuck({ ...of("dosVeces"), resolved: false }, NOW), { minutes: 6, repeats: 2 });
        assert.equal(of("dosVeces").firstCustomerAt?.getTime(), minAgo(6).getTime());
      } finally {
        await prisma.conversation.deleteMany({ where: { id: { in: made } } });
        for (const key of Object.keys(cases)) delete ids[key];
      }
    });

    await check("\"Mayor espera\" ordena por el mismo inicio que el número: 20 min va arriba de 12 min", async () => {
      const { realWaitMinutes } = await import("./metrics/wait-level");
      type M = { author: ConversationMessageAuthor; min: number };
      const cases: Record<string, { msgs: M[]; botExitMin?: number }> = {
        // 26 min con el bot y 12 esperando a un operador: muestra 12 min. Su primer mensaje (hace 38) es el más viejo de las tres.
        salioDelBot: { msgs: [{ author: "CUSTOMER", min: 38 }, { author: "BOT", min: 37 }], botExitMin: 12 },
        // Sin salida del bot registrada: 20 min desde su primer mensaje.
        directa: { msgs: [{ author: "CUSTOMER", min: 20 }] },
        // Ya respondió un operador: 15 min desde el primer mensaje sin responder; la salida del bot ya no cuenta.
        nuevaRespuesta: { msgs: [{ author: "CUSTOMER", min: 220 }, { author: "OPERATOR", min: 100 }, { author: "CUSTOMER", min: 15 }], botExitMin: 200 },
      };
      const made: string[] = [];
      let k = 0;
      for (const [key, s] of Object.entries(cases)) {
        const customer = await prisma.customer.create({ data: { phone: `+54911000002${String(++k).padStart(2, "0")}` } });
        const c = await prisma.conversation.create({ data: { customerId: customer.id, status: "SIN_ASIGNAR", externalConversationId: `inbox-orden-${key}` } });
        let n = 0;
        for (const m of s.msgs) {
          await prisma.conversationMessage.create({ data: { conversationId: c.id, author: m.author, body: "texto inventado", sentAt: minAgo(m.min), externalMessageId: `inbox-orden-${key}-${++n}` } });
        }
        if (s.botExitMin !== undefined) {
          await prisma.conversationStateHistory.create({ data: { conversationId: c.id, fromStatus: "PENDIENTE", toStatus: "SIN_ASIGNAR", changedAt: minAgo(s.botExitMin) } });
        }
        ids[key] = c.id;
        made.push(c.id);
      }
      try {
        // Antes salía salioDelBot (12 min) arriba de directa (20 min), por su primer mensaje.
        const wait = await list({}, "wait");
        assert.deepEqual(wait.slice(0, 5), ["viejaEspera", "nuevaEspera", "directa", "nuevaRespuesta", "salioDelBot"]);
        // Los minutos que muestra cada fila, en ese orden, nunca suben.
        const d = await loadInboxRowDetails(wait.slice(0, 5).map((key) => ids[key]));
        const minutes = wait.slice(0, 5).map((key) => {
          const r = d.get(ids[key])!;
          return realWaitMinutes({ hasHumanResponse: r.hasHumanResponse, botExitAt: r.botExitAt, waitStart: r.waitStart! }, NOW);
        });
        assert.deepEqual(minutes, [300, 45, 20, 15, 12]);
        // Entre páginas tampoco se repite ni se saltea.
        assert.deepEqual([...await list({}, "wait", { skip: 0, take: 3 }), ...await list({}, "wait", { skip: 3, take: 20 })], wait);
      } finally {
        await prisma.conversationStateHistory.deleteMany({ where: { conversationId: { in: made } } });
        await prisma.conversation.deleteMany({ where: { id: { in: made } } });
        for (const key of Object.keys(cases)) delete ids[key];
      }
    });

    await check("el texto del último mensaje sale de la base ya cortado", async () => {
      const customer = await prisma.customer.create({ data: { phone: "+5491100000099" } });
      const c = await prisma.conversation.create({ data: { customerId: customer.id, status: "PENDIENTE", externalConversationId: "inbox-largo" } });
      await prisma.conversationMessage.create({ data: { conversationId: c.id, author: "CUSTOMER", body: "x".repeat(5000), sentAt: minAgo(1), externalMessageId: "inbox-largo-1" } });
      const d = await loadInboxRowDetails([c.id]);
      assert.equal(d.get(c.id)?.last?.body?.length, 200);
      assert.equal((await loadInboxRowDetails([])).size, 0);
    });
  });

  console.log(`\ninbox-list smoke: ${pass} ok, ${fails.length} fail`);
  if (fails.length) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
