/**
 * SMOKE del servicio de versiones del conocimiento contra una base Postgres LOCAL EFÍMERA
 * (nunca Neon). Todos los datos son inventados (ver fixture.ts).
 *
 *   npx tsx src/lib/agent/knowledge/service.smoke.ts
 */
import assert from "node:assert/strict";
import { withEphemeralDb } from "../../call-center/metrics/smoke-db";
import { contentHash, type KnowledgeContent } from "./schema";
import { sampleContent } from "./fixture";

let pass = 0;
const fails: string[] = [];
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fails.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}
const change = (fn: (c: KnowledgeContent) => void): KnowledgeContent => { const c = sampleContent(); fn(c); return c; };

async function main() {
  // Un nombre por ejecución: dos corridas a la vez no se borran la base entre sí.
  await withEphemeralDb(`tkl_agent_knowledge_smoke_${process.pid}`, async (prisma) => {
    const {
      KNOWLEDGE_AUDIT_ACTION, confirmKnowledgeVersion, restoreKnowledgeVersion, loadCurrentKnowledge,
      loadKnowledgeVersion, listKnowledgeVersions,
    } = await import("./service");

    const user = await prisma.user.create({
      data: { email: "direccion-inventada@example.com", name: "Dirección Inventada", passwordHash: "x", role: "OWNER" },
    });
    const other = await prisma.user.create({
      data: { email: "supervision-inventada@example.com", name: "Supervisión Inventada", passwordHash: "x", role: "SUPERVISOR" },
    });
    const confirm = (baseNumber: number | null, content: KnowledgeContent, actorUserId = user.id, expectedHash = contentHash(content)) =>
      confirmKnowledgeVersion(prisma, { actorUserId, baseNumber, expectedHash, content });
    const restore = (baseNumber: number, fromNumber: number, expectedHash: string) =>
      restoreKnowledgeVersion(prisma, { actorUserId: user.id, baseNumber, fromNumber, expectedHash });
    const audits = () => prisma.auditLog.findMany({ where: { action: KNOWLEDGE_AUDIT_ACTION }, orderBy: { createdAt: "asc" } });

    const v1 = sampleContent();
    const v2 = change((c) => { c.promociones[0].oferta = "3x2"; });
    const v3 = change((c) => { c.promociones[0].oferta = "4x3"; });

    await check("sin versiones: no hay conocimiento vigente", async () => {
      assert.equal(await loadCurrentKnowledge(prisma), null);
      assert.deepEqual(await listKnowledgeVersions(prisma), []);
    });

    await check("contenido inválido: no guarda nada y los errores no repiten valores", async () => {
      const bad = change((c) => { c.obrasSocialesAlias[0].obraSocialId = "os-secreta-inventada"; });
      const r = await confirm(null, bad);
      assert.ok(!r.ok && r.code === "invalid");
      assert.equal(JSON.stringify(r).includes("os-secreta-inventada"), false);
      assert.equal(await prisma.agentKnowledgeVersion.count(), 0);
      assert.equal((await audits()).length, 0);
    });

    await check("la huella de la vista previa no coincide con el contenido: rechaza", async () => {
      const r = await confirm(null, v1, user.id, contentHash(v2));
      assert.deepEqual(r, { ok: false, code: "hash_mismatch" });
      assert.equal(await prisma.agentKnowledgeVersion.count(), 0);
    });

    await check("primera confirmación: crea la versión 1 con su auditoría, sin contenido", async () => {
      const r = await confirm(null, v1);
      assert.deepEqual(r, { ok: true, number: 1, created: true });
      const row = await prisma.agentKnowledgeVersion.findUniqueOrThrow({ where: { number: 1 } });
      assert.equal(row.createdByUserId, user.id);
      assert.equal(row.baseNumber, null);
      assert.equal(row.restoredFromNumber, null);
      assert.equal(row.contentHash, contentHash(v1));
      const a = await audits();
      assert.equal(a.length, 1);
      assert.equal(a[0].entityId, row.id);
      const detail = a[0].detail as { number: number; origin: string; entries: Record<string, number>; diff: Record<string, { added: number }> };
      assert.equal(detail.number, 1);
      assert.equal(detail.origin, "import");
      assert.equal(detail.entries.promociones, 2);
      assert.equal(detail.diff.promociones.added, 2);
      const text = JSON.stringify(a[0].detail);
      for (const secret of ["Calle Inventada", "Obra Social Alfa", "2x1", "Pedir credencial", "os-alfa", "2026-12-a"]) {
        assert.equal(text.includes(secret), false, `la auditoría no lleva contenido (${secret})`);
      }
    });

    await check("la vigente es la de número más alto y se lee entera", async () => {
      const cur = await loadCurrentKnowledge(prisma);
      assert.equal(cur?.number, 1);
      assert.equal(cur?.contentHash, contentHash(v1));
      assert.equal(cur?.document.sections.promociones.length, 2);
      assert.ok(cur?.document.sections.promociones.every((e) => e.since === 1));
    });

    await check("la misma confirmación repetida devuelve el resultado anterior, sin otra fila ni otra auditoría", async () => {
      const r = await confirm(null, v1);
      assert.deepEqual(r, { ok: true, number: 1, created: false });
      assert.equal(await prisma.agentKnowledgeVersion.count(), 1);
      assert.equal((await audits()).length, 1);
    });

    await check("confirmar lo mismo que ya está vigente, con la base al día: sin cambios", async () => {
      assert.deepEqual(await confirm(1, v1), { ok: false, code: "no_changes" });
      assert.equal(await prisma.agentKnowledgeVersion.count(), 1);
    });

    await check("una base que no existe: conflicto", async () => {
      assert.deepEqual(await confirm(7, v2), { ok: false, code: "conflict", currentNumber: 1 });
    });

    await check("segunda versión: solo la entrada que cambió toma el número nuevo", async () => {
      assert.deepEqual(await confirm(1, v2, other.id), { ok: true, number: 2, created: true });
      const cur = await loadCurrentKnowledge(prisma);
      assert.equal(cur?.number, 2);
      const since = Object.fromEntries(cur!.document.sections.promociones.map((e) => [e.key, e.since]));
      assert.deepEqual(since, { "promociones/2026-12-a": 2, "promociones/2026-12-b": 1 });
      const row = await prisma.agentKnowledgeVersion.findUniqueOrThrow({ where: { number: 2 } });
      assert.equal(row.baseNumber, 1);
      assert.equal(row.createdByUserId, other.id);
      const detail = (await audits())[1].detail as { diff: Record<string, { added: number; changed: number; removed: number }> };
      assert.deepEqual(detail.diff.promociones, { added: 0, changed: 1, removed: 0 });
    });

    await check("guardar no edita ni borra: la versión 1 sigue igual", async () => {
      const old = await loadKnowledgeVersion(prisma, 1);
      assert.equal(old?.contentHash, contentHash(v1));
      assert.equal(await loadKnowledgeVersion(prisma, 99), null);
    });

    await check("vista previa vieja: confirmar otro contenido contra la base 1 es un conflicto", async () => {
      assert.deepEqual(await confirm(1, v3), { ok: false, code: "conflict", currentNumber: 2 });
      assert.equal(await prisma.agentKnowledgeVersion.count(), 2);
    });

    await check("reintento tardío: la confirmación de la versión 2 se repite cuando ya hay una versión 3", async () => {
      assert.deepEqual(await confirm(2, v3), { ok: true, number: 3, created: true });
      assert.deepEqual(await confirm(1, v2, other.id), { ok: true, number: 2, created: false });
      assert.equal(await prisma.agentKnowledgeVersion.count(), 3);
      assert.equal((await audits()).length, 3);
    });

    await check("dos personas confirman a la vez contenidos distintos: gana una y la otra ve un conflicto", async () => {
      const a = change((c) => { c.promociones[0].oferta = "A"; });
      const b = change((c) => { c.promociones[0].oferta = "B"; });
      const results = await Promise.all([confirm(3, a, user.id), confirm(3, b, other.id)]);
      const created = results.filter((r) => r.ok && r.created);
      const conflicts = results.filter((r) => !r.ok && r.code === "conflict");
      assert.equal(created.length, 1);
      assert.equal(conflicts.length, 1);
      assert.equal(await prisma.agentKnowledgeVersion.count(), 4);
      assert.equal((await audits()).length, 4);
    });

    await check("dos confirmaciones idénticas a la vez: una sola fila, una sola auditoría y las dos con éxito", async () => {
      const c = change((x) => { x.promociones[0].oferta = "C"; });
      const results = await Promise.all([confirm(4, c), confirm(4, c), confirm(4, c)]);
      assert.ok(results.every((r) => r.ok && r.number === 5));
      assert.equal(results.filter((r) => r.ok && r.created).length, 1);
      assert.equal(await prisma.agentKnowledgeVersion.count(), 5);
      assert.equal((await audits()).length, 5);
    });

    await check("volver a una versión anterior crea una versión nueva con ese contenido", async () => {
      assert.deepEqual(await restore(5, 1, contentHash(v2)), { ok: false, code: "hash_mismatch" });
      const r = await restore(5, 1, contentHash(v1));
      assert.deepEqual(r, { ok: true, number: 6, created: true });
      const cur = await loadCurrentKnowledge(prisma);
      assert.equal(cur?.contentHash, contentHash(v1));
      const row = await prisma.agentKnowledgeVersion.findUniqueOrThrow({ where: { number: 6 } });
      assert.equal(row.restoredFromNumber, 1);
      assert.equal(row.baseNumber, 5);
      const a = await audits();
      assert.equal((a[a.length - 1].detail as { origin: string; restoredFromNumber: number }).origin, "restore");
      assert.equal((a[a.length - 1].detail as { restoredFromNumber: number }).restoredFromNumber, 1);
      assert.equal(await prisma.agentKnowledgeVersion.count(), 6);
    });

    await check("volver atrás repetido devuelve el resultado anterior; a una versión que no existe, no_encontrada", async () => {
      assert.deepEqual(await restore(5, 1, contentHash(v1)), { ok: true, number: 6, created: false });
      assert.deepEqual(await restore(6, 42, contentHash(v1)), { ok: false, code: "not_found" });
      assert.equal(await prisma.agentKnowledgeVersion.count(), 6);
    });

    await check("una importación con el mismo contenido y la misma base que una vuelta atrás no es la misma operación", async () => {
      // La versión 6 se creó volviendo a la 1 desde la base 5. Importar ese mismo contenido contra
      // la base 5 es otra operación: como la base ya no es la vigente, es un conflicto.
      assert.deepEqual(await confirm(5, v1), { ok: false, code: "conflict", currentNumber: 6 });
    });

    await check("volver a la versión que ya es la vigente: sin cambios", async () => {
      assert.deepEqual(await restore(6, 6, contentHash(v1)), { ok: false, code: "no_changes" });
    });

    await check("el historial lista las versiones sin su contenido", async () => {
      const list = await listKnowledgeVersions(prisma);
      assert.deepEqual(list.map((v) => v.number), [6, 5, 4, 3, 2, 1]);
      assert.deepEqual(Object.keys(list[0]).sort(), ["baseNumber", "contentHash", "createdAt", "createdByUserId", "number", "restoredFromNumber"]);
    });

    await check("un usuario que no existe no puede confirmar: no queda fila sin auditoría", async () => {
      const c = change((x) => { x.promociones[0].oferta = "D"; });
      await assert.rejects(() => confirm(6, c, "usuario-que-no-existe"));
      assert.equal(await prisma.agentKnowledgeVersion.count(), 6);
    });

    await check("una fila tocada a mano que no cierra no se usa: huella, formato o versión de carga", async () => {
      const good = await prisma.agentKnowledgeVersion.findUniqueOrThrow({ where: { number: 6 } });
      const invalid = (e: Error) => e.name === "KnowledgeInvalidError";
      await prisma.agentKnowledgeVersion.update({ where: { number: 6 }, data: { contentHash: contentHash(v2) } });
      await assert.rejects(() => loadCurrentKnowledge(prisma), invalid);
      await prisma.agentKnowledgeVersion.update({ where: { number: 6 }, data: { contentHash: good.contentHash, schemaVersion: 2 } });
      await assert.rejects(() => loadCurrentKnowledge(prisma), invalid);
      const doc = JSON.parse(JSON.stringify(good.data));
      doc.sections.promociones[0].since = 99;
      await prisma.agentKnowledgeVersion.update({ where: { number: 6 }, data: { schemaVersion: 1, data: doc } });
      await assert.rejects(() => loadCurrentKnowledge(prisma), invalid);
      // Con la huella intacta y el documento dañado, ni "sin cambios" ni "ya estaba hecho" se apoyan en esa fila.
      await assert.rejects(() => confirm(6, v1), invalid);
      await assert.rejects(() => restore(5, 1, contentHash(v1)), invalid);
      await prisma.agentKnowledgeVersion.update({ where: { number: 6 }, data: { data: good.data as object } });
      assert.equal((await loadCurrentKnowledge(prisma))?.number, 6);
    });

    await check("volver a una versión anterior con el mismo contenido que la vigente queda registrado igual", async () => {
      assert.deepEqual(await restore(6, 1, contentHash(v1)), { ok: true, number: 7, created: true });
      const row = await prisma.agentKnowledgeVersion.findUniqueOrThrow({ where: { number: 7 } });
      assert.equal(row.restoredFromNumber, 1);
      assert.equal(row.contentHash, contentHash(v1));
      assert.deepEqual(await restore(6, 1, contentHash(v1)), { ok: true, number: 7, created: false });
      assert.equal(await prisma.agentKnowledgeVersion.count(), 7);
      const cur = await loadCurrentKnowledge(prisma);
      assert.ok(cur?.document.sections.promociones.every((e) => e.since <= 6), "nada cambió: ninguna entrada toma el número nuevo");
    });

    await check("la versión de origen cambia mientras se vuelve atrás: no se restaura la copia anterior", async () => {
      // Se simula la corrección del historial con una transacción que cambia la huella de la
      // versión 2 justo antes de que la vuelta atrás la vuelva a mirar.
      const original = await prisma.agentKnowledgeVersion.findUniqueOrThrow({ where: { number: 2 } });
      const p = restore(7, 2, original.contentHash);
      await prisma.agentKnowledgeVersion.update({ where: { number: 2 }, data: { contentHash: "corregida" } });
      // Tres resultados posibles, según quién llegue primero: la vuelta atrás se hizo con la
      // fila sana; se rechazó al volver a mirarla; o la leyó ya cambiada y, como la huella no
      // cierra con el contenido, no la usó. Nunca queda una versión 8 con otra huella.
      const r = await p.catch((e: Error) => {
        assert.equal(e.name, "KnowledgeInvalidError");
        return { ok: false as const, code: "hash_mismatch" as const };
      });
      await prisma.agentKnowledgeVersion.update({ where: { number: 2 }, data: { contentHash: original.contentHash } });
      const v8 = await prisma.agentKnowledgeVersion.findUnique({ where: { number: 8 } });
      if (r.ok) assert.equal(v8?.contentHash, original.contentHash);
      else { assert.equal(r.code, "hash_mismatch"); assert.equal(v8, null); }
      if (v8) await prisma.agentKnowledgeVersion.delete({ where: { number: 8 } });
    });

    await check("un documento guardado que no valida no se usa: la lectura falla sin mostrar contenido", async () => {
      await prisma.agentKnowledgeVersion.create({
        data: { number: 8, schemaVersion: 1, data: { roto: "dato-inventado-que-no-debe-salir" }, contentHash: "x", baseNumber: 7, createdByUserId: user.id },
      });
      await assert.rejects(() => loadCurrentKnowledge(prisma), (e: Error) => {
        assert.equal(e.message.includes("dato-inventado-que-no-debe-salir"), false);
        assert.equal(e.name, "KnowledgeInvalidError");
        return true;
      });
      // Y no se puede construir una versión encima de una base rota.
      await assert.rejects(() => confirm(8, v2));
    });
  });

  console.log(`\nagent/knowledge/service.smoke: ${pass} ok, ${fails.length} fail`);
  if (fails.length) process.exit(1);
}

main().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
