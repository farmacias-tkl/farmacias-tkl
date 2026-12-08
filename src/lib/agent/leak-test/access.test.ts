/**
 * Prueba de fuga: quién entra. PURO: la base es un objeto de prueba. Datos inventados.
 *
 *   npx tsx src/lib/agent/leak-test/access.test.ts
 */
import assert from "node:assert/strict";
import type { PrismaClient, UserRole } from "@prisma/client";
import { leakTestAccess } from "./access";

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

type StoredUser = { id: string; active: boolean; role: UserRole; callCenterAccess?: boolean };
/** Una base con esos usuarios. Anota qué se le pidió. */
function db(users: StoredUser[]) {
  const asked: string[] = [];
  const prisma = { user: { findUnique: async ({ where }: { where: { id: string } }) => { asked.push(where.id); return users.find((u) => u.id === where.id) ?? null; } } };
  return { prisma: prisma as unknown as PrismaClient, asked };
}

async function main() {
  await test("Supervisión, Administrador y Dirección entran", async () => {
    for (const role of ["SUPERVISOR", "ADMIN", "OWNER"] as const) {
      const { prisma } = db([{ id: "u1", active: true, role }]);
      assert.equal((await leakTestAccess(prisma, "u1")).status, 200);
    }
  });

  await test("la primera revisión de cada conversación la hace Supervisión: Administrador y Dirección entran, pero no revisan primero", async () => {
    const firstReview = { SUPERVISOR: true, ADMIN: false, OWNER: false } as const;
    for (const role of ["SUPERVISOR", "ADMIN", "OWNER"] as const) {
      const { prisma } = db([{ id: "u1", active: true, role }]);
      assert.deepEqual(await leakTestAccess(prisma, "u1"), { status: 200, userId: "u1", firstReview: firstReview[role] });
    }
  });

  await test("los demás roles no entran, aunque tengan acceso al Call Center", async () => {
    for (const role of ["HR", "BRANCH_MANAGER", "MAINTENANCE"] as const) {
      const { prisma } = db([{ id: "u1", active: true, role, callCenterAccess: true }]);
      assert.deepEqual(await leakTestAccess(prisma, "u1"), { status: 403 });
    }
  });

  await test("sin sesión, con un usuario que no existe o dado de baja: no autenticado", async () => {
    assert.deepEqual(await leakTestAccess(db([]).prisma, null), { status: 401 });
    assert.deepEqual(await leakTestAccess(db([]).prisma, undefined), { status: 401 });
    assert.deepEqual(await leakTestAccess(db([]).prisma, "no-existe"), { status: 401 });
    assert.deepEqual(await leakTestAccess(db([{ id: "u1", active: false, role: "OWNER" }]).prisma, "u1"), { status: 401 });
  });

  await test("el permiso sale de la base en cada pedido, no de lo que traiga la sesión", async () => {
    const { prisma, asked } = db([{ id: "u1", active: true, role: "HR" }]);
    assert.deepEqual(await leakTestAccess(prisma, "u1"), { status: 403 });
    assert.deepEqual(asked, ["u1"]);
  });

  console.log(`\nleak-test/access: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
}
void main();
