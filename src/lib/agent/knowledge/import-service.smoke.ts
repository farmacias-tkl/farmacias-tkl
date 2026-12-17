/**
 * SMOKE de la importación de la planilla (vista previa, confirmación y permisos) contra una
 * base Postgres LOCAL EFÍMERA (nunca Neon). Todos los datos son inventados.
 *
 *   npx tsx src/lib/agent/knowledge/import-service.smoke.ts
 */
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { withEphemeralDb } from "../../call-center/metrics/smoke-db";
import { BRANCH_A, sampleContent } from "./fixture";
import { contentHash } from "./schema";
import { A, B, BRANCHES, add, build, filled, set } from "./workbook-fixture";

let pass = 0;
const fails: string[] = [];
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fails.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const NOW = new Date("2026-12-04T15:00:00.000Z");

async function main() {
  await withEphemeralDb(`tkl_agent_import_smoke_${process.pid}`, async (prisma) => {
    const { previewKnowledgeImport, confirmKnowledgeImport, confirmDay, templateWorkbook } = await import("./import-service");
    const { knowledgeAccess, knowledgeWritesAllowed } = await import("./access");
    const { loadCurrentKnowledge, KNOWLEDGE_AUDIT_ACTION } = await import("./service");

    for (const b of BRANCHES) await prisma.branch.create({ data: { id: b.id, name: b.name } });
    // Activa pero sin ventas (una administración): no entra en la planilla.
    await prisma.branch.create({ data: { id: "suc-inventada-sin-ventas", name: "Administración Inventada" } });
    const sale = (branchId: string, day: string, receipts = 10) => prisma.salesSnapshot.create({
      data: { branchId, snapshotDate: new Date(`${day}T00:00:00.000Z`), totalSales: 1000, units: 20, receipts, avgTicket: 100, rawData: {}, dataSource: "inventado" },
    });
    for (const b of BRANCHES) await sale(b.id, "2026-11-20");
    await sale("suc-inventada-sin-ventas", "2026-05-01");      // fuera de los 90 días
    await sale("suc-inventada-sin-ventas", "2026-11-21", 0);    // un día sin tickets no cuenta
    await prisma.salesSnapshot.create({ data: { branchId: "suc-inventada-sin-ventas", snapshotDate: new Date("2026-11-22T00:00:00.000Z"), totalSales: -500, units: -1, receipts: 1, avgTicket: 0, rawData: {}, dataSource: "inventado" } }); // solo devoluciones
    await sale("suc-inventada-sin-ventas", "2026-12-20");       // posterior al día de la carga
    await prisma.branch.create({ data: { id: "suc-inventada-cerrada", name: "Sucursal Inventada Cerrada", active: false } });
    await sale("suc-inventada-cerrada", "2026-11-20");
    const mk = (email: string, role: "OWNER" | "ADMIN" | "SUPERVISOR" | "HR" | "BRANCH_MANAGER") =>
      prisma.user.create({ data: { email, name: `Usuario Inventado ${role}`, passwordHash: "x", role } });
    const owner = await mk("direccion-inventada@example.com", "OWNER");
    const admin = await mk("administracion-inventada@example.com", "ADMIN");
    const supervisor = await mk("supervision-inventada@example.com", "SUPERVISOR");
    const hr = await mk("rrhh-inventado@example.com", "HR");
    const manager = await mk("encargado-inventado@example.com", "BRANCH_MANAGER");

    const file = build(filled());
    const preview = (f: Buffer = file) => previewKnowledgeImport(prisma, f, NOW);
    const confirm = (f: Buffer, baseNumber: number | null, expectedHash: string, actorUserId = owner.id) =>
      confirmKnowledgeImport(prisma, { file: f, actorUserId, baseNumber, expectedHash, day: "2026-12-04" });

    // Ventas con obras sociales, como las guarda la sincronización. El vendedor no tiene que salir en la planilla.
    const withOs = (branchId: string, day: string, obras_sociales: unknown, dataSource = "siaf") => prisma.salesSnapshot.create({
      data: {
        branchId, snapshotDate: new Date(`${day}T00:00:00.000Z`), totalSales: 1000, units: 20, receipts: 10, avgTicket: 100, dataSource,
        rawData: { source: dataSource, vendedores: [{ codigo: "9", nombre: "VENDEDOR-INVENTADO", ventas: 1 }], obras_sociales } as object,
      },
    });
    const osRow = (codigo: string, nombre: string, ventas_bruto = 1000, tickets = 50) => ({ codigo, nombre, ventas_bruto, descuentos: 0, ventas_neto: ventas_bruto, tickets, unidades: tickets });
    await withOs(BRANCHES[0].id, "2026-11-25", [osRow("001", "O.S. ALFA"), osRow("000", "PARTICULAR", 9000, 900), osRow("090", "RARA", 100, 1)]);
    await withOs(BRANCHES[0].id, "2026-12-04", [osRow("001", "O.S. ALFA")]);                 // el día de la carga entra
    await withOs(BRANCHES[0].id, "2026-09-05", [osRow("001", "O.S. ALFA"), osRow("055", "VIEJA")]); // justo fuera de los 90 días
    await withOs(BRANCHES[0].id, "2026-12-05", [osRow("056", "FUTURA")]);                    // posterior al día de la carga
    await withOs(BRANCHES[1].id, "2026-11-25", [osRow("014", "ALFA OBRA SOCIAL")]);
    await withOs(BRANCHES[1].id, "2026-11-26", "no es una lista");
    await withOs("suc-inventada-cerrada", "2026-11-25", [osRow("070", "DE LA CERRADA")]);
    await withOs(BRANCHES[1].id, "2026-11-27", [osRow("080", "DE OTRO ORIGEN", 1000, 5000)], "manual"); // no vino de SIAF

    await check("la planilla modelo trae la propuesta de obras sociales de las ventas de 90 días, sin nada más de la venta", async () => {
      const file = await templateWorkbook(prisma, NOW);
      const wb = XLSX.read(file, { type: "buffer" });
      const rowsOf = (sheet: string) => XLSX.utils.sheet_to_json<Array<string | number>>(wb.Sheets[sheet], { header: 1 }).slice(1);
      assert.deepEqual(rowsOf("Obras sociales en SIAF").map((r) => [r[0], r[2], r[3], r[5], r[6], r[7], r[8]]), [
        [BRANCHES[1].id, "014", "ALFA OBRA SOCIAL", "sí", 50, 1, "25/11/2026"],
        [BRANCHES[0].id, "001", "O.S. ALFA", "sí", 100, 2, "04/12/2026"],
      ]);
      assert.deepEqual(rowsOf("Obras sociales en SIAF, resto").map((r) => r[3]), ["RARA"]);
      const all = wb.SheetNames.map((n) => XLSX.utils.sheet_to_csv(wb.Sheets[n])).join(" | ");
      for (const absent of ["VENDEDOR-INVENTADO", "PARTICULAR", "VIEJA", "FUTURA", "DE LA CERRADA", "DE OTRO ORIGEN"]) assert.equal(all.includes(absent), false, absent);
      assert.ok(all.includes("1 fila de ventas no tenía código o nombre"));
      // La planilla que entrega la plataforma se puede volver a subir tal cual.
      const p = await previewKnowledgeImport(prisma, file, NOW);
      assert.equal(p.ok, true, p.ok ? "" : p.errors.join(" | "));
    });

    await check("la planilla modelo trae las sucursales activas con ventas en 90 días; ni las inactivas ni las que no venden", async () => {
      const wb = XLSX.read(await templateWorkbook(prisma, NOW), { type: "buffer" });
      const rows = XLSX.utils.sheet_to_json<string[]>(wb.Sheets["Direcciones"], { header: 1 }).slice(1);
      assert.deepEqual(rows.map((r) => r[0]).sort(), BRANCHES.map((b) => b.id).sort());
    });

    let hash1 = "";
    await check("primera vista previa: todo son altas, sin versión de base, y no guarda nada", async () => {
      const p = await preview();
      assert.equal(p.ok, true, p.ok ? "" : p.errors.join(" | "));
      if (!p.ok) return;
      hash1 = p.hash;
      assert.equal(p.baseNumber, null);
      assert.equal(p.noChanges, false);
      assert.equal(p.hash, contentHash(sampleContent()));
      assert.equal(p.changes.every((c) => c.changed === 0 && c.removed === 0 && c.added === c.total), true);
      assert.equal(await prisma.agentKnowledgeVersion.count(), 0);
      assert.equal(await prisma.auditLog.count(), 0);
    });

    await check("la vista previa muestra la cobertura por sucursal, con su nombre", async () => {
      const p = await preview();
      if (!p.ok) throw new Error("vista previa rechazada");
      assert.deepEqual(p.coverage.map((c) => [c.name, c.horarios, c.promociones, c.direccion]), [
        ["Sucursal Inventada A", "completo", "si", true], ["Sucursal Inventada B", "incompleto", "no", true],
      ]);
      assert.ok(p.warnings.some((w) => w.includes("Sucursal Inventada B") && w.includes("algún día")));
    });

    await check("la vista previa muestra las promociones vigentes hoy con el texto que arma el código", async () => {
      const p = await preview();
      if (!p.ok) throw new Error("vista previa rechazada");
      // La 2026-12-b rige desde el 10/12: hoy (04/12) no está vigente.
      assert.deepEqual(p.promotions, [{
        id: "2026-12-a", hasta: "2026-12-31",
        text: "Este mes Crema Inventada 50 g está 2x1 en nuestras sucursales y en la tienda online. El precio final te lo confirmamos al armar el pedido.",
      }]);
      assert.ok(p.warnings.some((w) => w.includes("mes en curso")));
    });

    await check("avisos: feriados sin dato, promoción vencida, promoción por vencer", async () => {
      const t = filled();
      add(t, "Promociones", { identificador: "2026-11-vieja", producto: "Jabón Inventado", oferta: "10%", canal: "tiendas", desde: "01/11/2026", hasta: "30/11/2026" });
      add(t, "Promociones", { identificador: "2026-12-corta", producto: "Gel Inventado", oferta: "15%", canal: "tiendas", desde: "01/12/2026", hasta: "08/12/2026" });
      const p = await preview(build(t));
      if (!p.ok) throw new Error(p.errors.join(" | "));
      assert.ok(p.warnings.some((w) => w.includes("vencida") && w.includes("2026-11-vieja")));
      assert.ok(p.warnings.some((w) => w.includes("siete días") && w.includes("2026-12-corta") && !w.includes("2026-12-a")));
      assert.ok(p.warnings.some((w) => w.includes("feriado")));
    });

    await check("avisos: un día con horario especial que no es feriado se dice cuál es, y quién queda con el de siempre", async () => {
      const t = filled();
      add(t, "Feriados", { ...A, fecha: "24/12/2026", feriado: "Nochebuena", abre: "9:00", cierra: "13:00" });
      const p = await preview(build(t));
      if (!p.ok) throw new Error(p.errors.join(" | "));
      assert.ok(p.warnings.includes("Feriados tiene un día que no es feriado nacional: 24/12/2026. Ese día vale el horario cargado ahí. Sin fila, con su horario de siempre: Sucursal Inventada B (24/12/2026). Si la fecha está mal, corregila."));
    });

    await check("una planilla con errores no devuelve huella: no se puede confirmar", async () => {
      const t = filled();
      set(t, "Horarios", { ...A, "día": "lunes" }, { "abre 1": "tarde" });
      const p = await preview(build(t));
      assert.equal(p.ok, false);
      assert.equal("hash" in p, false);
      const c = await confirm(build(t), null, hash1);
      assert.deepEqual([c.ok, c.ok ? "" : c.code], [false, "invalid_file"]);
      assert.equal(await prisma.agentKnowledgeVersion.count(), 0);
    });

    await check("confirmar con otro archivo que el de la vista previa no guarda", async () => {
      const t = filled();
      set(t, "Retiro", { "sucursal id": "todas" }, { texto: "Otro texto inventado." });
      const c = await confirm(build(t), null, hash1);
      assert.deepEqual([c.ok, c.ok ? "" : c.code], [false, "hash_mismatch"]);
      assert.equal(await prisma.agentKnowledgeVersion.count(), 0);
    });

    await check("confirmar el mismo archivo crea la versión 1, con auditoría sin contenido", async () => {
      const c = await confirm(file, null, hash1, supervisor.id);
      assert.deepEqual(c, { ok: true, number: 1, created: true });
      const current = await loadCurrentKnowledge(prisma);
      assert.equal(current?.contentHash, hash1);
      const audits = await prisma.auditLog.findMany({ where: { action: KNOWLEDGE_AUDIT_ACTION } });
      assert.equal(audits.length, 1);
      assert.equal(audits[0].userId, supervisor.id);
      const detail = JSON.stringify(audits[0].detail);
      for (const text of ["Inventad", "Ficticia", "os-alfa", "2x1"]) assert.equal(detail.includes(text), false, text);
    });

    await check("un doble clic en confirmar devuelve la misma versión y no duplica nada", async () => {
      const c = await confirm(file, null, hash1, supervisor.id);
      assert.deepEqual(c, { ok: true, number: 1, created: false });
      assert.equal(await prisma.agentKnowledgeVersion.count(), 1);
      assert.equal(await prisma.auditLog.count({ where: { action: KNOWLEDGE_AUDIT_ACTION } }), 1);
    });

    await check("subir de nuevo la misma planilla: sin cambios", async () => {
      const p = await preview();
      if (!p.ok) throw new Error("vista previa rechazada");
      assert.deepEqual([p.baseNumber, p.noChanges], [1, true]);
      assert.equal(p.changes.every((c) => c.added + c.changed + c.removed === 0), true);
      const c = await confirm(file, 1, p.hash);
      assert.deepEqual([c.ok, c.ok ? "" : c.code], [false, "no_changes"]);
    });

    let hash2 = "";
    const t2 = filled();
    set(t2, "Horarios", { ...A, "día": "lunes" }, { "cierra 1": "21:00" });
    set(t2, "Promociones por sucursal", B, { texto: "Esta sucursal no tiene las promociones. Podés retirar en otra." });
    t2["Servicios"] = t2["Servicios"].slice(0, 1);
    const file2 = build(t2);
    await check("una segunda planilla muestra qué cambia, con el antes y el después, y avisa lo que desaparece", async () => {
      const p = await preview(file2);
      if (!p.ok) throw new Error(p.errors.join(" | "));
      hash2 = p.hash;
      const of = (section: string) => p.changes.find((c) => c.section === section)!;
      assert.deepEqual([of("horarios").changed, of("horarios").added, of("horarios").removed], [1, 0, 0]);
      assert.deepEqual(of("horarios").detail, [{
        key: `horarios/${BRANCH_A}/1`,
        before: { branchId: BRANCH_A, dia: 1, franjas: [{ from: "08:00", to: "20:00" }] },
        after: { branchId: BRANCH_A, dia: 1, franjas: [{ from: "08:00", to: "21:00" }] },
      }]);
      assert.equal(of("servicios").removed, 1);
      assert.equal(of("servicios").detail[0].after, null);
      assert.ok(p.warnings.some((w) => w.includes("Servicios") && w.includes("desaparece")));
    });

    await check("si alguien guardó otra versión después de la vista previa, la confirmación avisa el conflicto", async () => {
      const t3 = filled();
      set(t3, "Retiro", { "sucursal id": "todas" }, { texto: "Texto inventado de otra persona." });
      const other = build(t3);
      const p3 = await preview(other);
      if (!p3.ok) throw new Error("vista previa rechazada");
      assert.deepEqual(await confirm(other, 1, p3.hash, admin.id), { ok: true, number: 2, created: true });
      const c = await confirm(file2, 1, hash2);
      assert.deepEqual(c, { ok: false, code: "conflict", currentNumber: 2 });
    });

    await check("una sucursal activa sin ventas no se puede cargar", async () => {
      const t = filled();
      add(t, "Servicios", { "sucursal id": "suc-inventada-sin-ventas", servicio: "Servicio Inventado", disponible: "sí" });
      const p = await preview(build(t));
      assert.equal(p.ok, false);
      if (!p.ok) assert.deepEqual(p.errors, ['Hoja "Servicios", fila 3, columna "sucursal id": la sucursal no existe o no está activa']);
    });

    await check("la vista previa muestra todas las entradas que cambian, sin recortar", async () => {
      const t = filled();
      for (let i = 0; i < 350; i++) add(t, "Obras sociales", { identificador: `os-extra-${i}`, nombre: `Obra Social Inventada ${i}`, estado: "se trabaja" });
      const p = await preview(build(t));
      if (!p.ok) throw new Error(p.errors.join(" | "));
      const os = p.changes.find((c) => c.section === "obrasSociales")!;
      assert.deepEqual([os.added, os.detail.length], [350, 350]);
    });

    await check("un reintento después de fin de mes lee la planilla con el día de la vista previa", async () => {
      assert.equal(confirmDay("2026-12-31", new Date("2027-01-01T03:30:00.000Z")), "2026-12-31"); // 00:30 del 1/1 en Argentina
      assert.equal(confirmDay("2026-12-31", new Date("2027-01-01T02:30:00.000Z")), "2026-12-31"); // todavía 31/12
      assert.equal(confirmDay("2026-12-30", new Date("2027-01-01T03:30:00.000Z")), null);
      assert.equal(confirmDay("2027-01-02", new Date("2027-01-01T03:30:00.000Z")), null);
      assert.equal(confirmDay("cualquier cosa", NOW), null);
      // La promoción sin fechas toma el mes del día de la vista previa: la huella no cambia al reintentar.
      const again = await confirmKnowledgeImport(prisma, { file, actorUserId: supervisor.id, baseNumber: null, expectedHash: hash1, day: "2026-12-04" });
      assert.deepEqual(again, { ok: true, number: 1, created: false });
    });

    await check("permisos: Dirección, Administrador y Supervisión pasan; RRHH y Encargado no; sin sesión, 401", async () => {
      for (const u of [owner, admin, supervisor]) assert.deepEqual(await knowledgeAccess(prisma, u.id), { status: 200, userId: u.id });
      for (const u of [hr, manager]) assert.deepEqual(await knowledgeAccess(prisma, u.id), { status: 403 });
      assert.deepEqual(await knowledgeAccess(prisma, undefined), { status: 401 });
      assert.deepEqual(await knowledgeAccess(prisma, "usuario-que-no-existe"), { status: 401 });
    });

    await check("el flag de acceso al Call Center no da acceso al conocimiento", async () => {
      await prisma.user.update({ where: { id: hr.id }, data: { callCenterAccess: true } });
      assert.deepEqual(await knowledgeAccess(prisma, hr.id), { status: 403 });
    });

    await check("una sesión abierta antes de la baja del usuario ya no entra", async () => {
      await prisma.user.update({ where: { id: admin.id }, data: { active: false } });
      assert.deepEqual(await knowledgeAccess(prisma, admin.id), { status: 401 });
    });

    await check("si le sacan el rol entre la vista previa y la confirmación, ya no pasa", async () => {
      assert.equal((await knowledgeAccess(prisma, supervisor.id)).status, 200);
      await prisma.user.update({ where: { id: supervisor.id }, data: { role: "HR" } });
      assert.deepEqual(await knowledgeAccess(prisma, supervisor.id), { status: 403 });
    });

    await check("dónde se puede guardar: producción en Vercel, o una base local fuera de Vercel", () => {
      const neon = "postgresql://u@ep-inventado.aws.neon.tech/db";
      const local = "postgresql://u@localhost:5432/db";
      assert.equal(knowledgeWritesAllowed({ VERCEL_ENV: "production", DATABASE_URL: neon }), true);
      assert.equal(knowledgeWritesAllowed({ VERCEL_ENV: "preview", DATABASE_URL: neon }), false);
      assert.equal(knowledgeWritesAllowed({ VERCEL_ENV: "preview", DATABASE_URL: local }), false);
      assert.equal(knowledgeWritesAllowed({ VERCEL_ENV: "development", DATABASE_URL: neon }), false);
      assert.equal(knowledgeWritesAllowed({ DATABASE_URL: local }), true);
      assert.equal(knowledgeWritesAllowed({ DATABASE_URL: "postgresql://u@127.0.0.1:5432/db" }), true);
      assert.equal(knowledgeWritesAllowed({ DATABASE_URL: neon }), false);
      assert.equal(knowledgeWritesAllowed({}), false);
      assert.equal(knowledgeWritesAllowed({ DATABASE_URL: "no es una dirección" }), false);
    });
  });

  console.log(`\nagent/knowledge/import-service (smoke): ${pass} ok, ${fails.length} fail`);
  if (fails.length) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
