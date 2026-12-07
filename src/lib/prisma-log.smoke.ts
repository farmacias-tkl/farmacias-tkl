/**
 * Un error de escritura no deja el contenido en el registro. Contra una base local y efímera,
 * con datos inventados.
 *
 *   npx tsx src/lib/prisma-log.smoke.ts
 */
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { withEphemeralDb } from "./call-center/metrics/smoke-db";
import { buildPrismaClient } from "./prisma-log";

// El .env local dice que esto es desarrollo, y Prisma lo carga al importarse. Acá se prueba el
// cliente de la aplicación como queda en producción: se fija antes de que nadie lo construya.
(process.env as Record<string, string>).NODE_ENV = "production";

let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.name : String(e)}`); }
}

const MARK = "CONTENIDO-INVENTADO-QUE-NO-DEBE-SALIR";
/** Un texto con la forma de un código de Postgres, puesto en los datos: tampoco tiene que salir. */
const FAKE_CODE = "ZZ999";
const row = (number: number) => ({
  number, schemaVersion: 1, data: { texto: MARK, nota: `Code: \`${FAKE_CODE}\`. Unique constraint failed` },
  contentHash: MARK, createdByUserId: "usuario-inventado",
});

/** Escrituras que fallan, todas con el contenido marcado en sus argumentos. */
const FAILURES: Array<[name: string, expected: string, run: (p: PrismaClient) => Promise<unknown>]> = [
  ["número de versión repetido", "prisma.agentKnowledgeVersion.create() tipo=unico", (p) => p.agentKnowledgeVersion.create({ data: row(1) })],
  ["un dato de otro tipo", "prisma.agentKnowledgeVersion.create() tipo=valor-invalido", (p) => p.agentKnowledgeVersion.create({ data: { ...row(2), schemaVersion: MARK as unknown as number } })],
  ["un campo que no existe", "prisma.agentKnowledgeVersion.create() tipo=argumento-desconocido", (p) => p.agentKnowledgeVersion.create({ data: { ...row(2), otro: 1 } as never })],
  ["una fila que la base rechaza", "prisma.$executeRaw() tipo=consulta-directa postgres=23502", (p) => p.$executeRaw`INSERT INTO "AgentKnowledgeVersion" (id, number, "schemaVersion", data, "contentHash", "createdByUserId") VALUES ('x', 9, 1, ${JSON.stringify(row(9).data)}::jsonb, NULL, 'u')`],
  ["actualizar una versión que no existe", "prisma.agentKnowledgeVersion.update() tipo=no-encontrado", (p) => p.agentKnowledgeVersion.update({ where: { number: 77 }, data: { contentHash: MARK } })],
];

/** Corre `fn` y devuelve todo lo que se escribió en la salida y en la salida de errores. */
async function capture(fn: () => Promise<unknown>): Promise<{ output: string; failed: boolean }> {
  let output = "";
  const out = process.stdout.write, err = process.stderr.write;
  process.stdout.write = ((chunk: unknown) => { output += String(chunk); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => { output += String(chunk); return true; }) as typeof process.stderr.write;
  let failed = false;
  try { await fn(); } catch { failed = true; }
  await new Promise((resolve) => setTimeout(resolve, 100)); // el evento de error llega después
  process.stdout.write = out; process.stderr.write = err;
  return { output, failed };
}

async function main() {
  // Un nombre por corrida: dos corridas a la vez no se borran la base entre sí.
  await withEphemeralDb(`tkl_smoke_prisma_log_${process.pid}`, async () => {
    const datasources = { db: { url: process.env.DATABASE_URL! } };
    const production = buildPrismaClient("production", { datasources });
    const development = buildPrismaClient("development", { datasources });
    await production.agentKnowledgeVersion.create({ data: row(1) });

    for (const [name, expected, run] of FAILURES) {
      await check(`producción · ${name}: se registra una línea sin el contenido`, async () => {
        const { output, failed } = await capture(() => run(production));
        assert.equal(failed, true);
        assert.equal(output.includes(MARK) || output.includes(FAKE_CODE), false);
        assert.equal(output, `prisma:error ${expected}\n`);
      });
    }

    /** Todo lo que se puede sacar de un error atrapado: lo que imprimiría quien lo registre entero. */
    const everything = (e: unknown) => [inspect(e, { depth: 6 }), String(e), (e as Error).message, (e as Error).stack, JSON.stringify((e as { meta?: unknown }).meta ?? null)].join(" | ");
    const caught = async (run: () => Promise<unknown>) => { try { await run(); } catch (e) { return e; } throw new Error("no falló"); };
    const clean = (e: unknown) => assert.equal(everything(e).includes(MARK) || everything(e).includes(FAKE_CODE), false);

    for (const [name, expected, run] of FAILURES) {
      await check(`producción · ${name}: el error que recibe el código no trae el contenido`, async () => {
        const e = await caught(() => run(production)) as Error;
        clean(e);
        assert.ok(e.message.startsWith(expected), "el mensaje dice la operación y el tipo");
        assert.ok(/\n\s+at /.test(e.stack ?? ""), "conserva la pila");
      });
    }

    await check("producción · el error sigue siendo el mismo tipo de error, con su código y su campo", async () => {
      const e = await caught(() => FAILURES[0][2](production));
      assert.ok(e instanceof Prisma.PrismaClientKnownRequestError);
      assert.equal(e.code, "P2002");
      assert.deepEqual((e.meta as { target?: unknown }).target, ["number"]);
      assert.equal(e.message, "prisma.agentKnowledgeVersion.create() tipo=unico codigo=P2002 campos=number");
      const missing = await caught(() => FAILURES[4][2](production));
      assert.ok(missing instanceof Prisma.PrismaClientKnownRequestError && missing.code === "P2025");
      assert.ok(await caught(() => FAILURES[2][2](production)) instanceof Prisma.PrismaClientValidationError);
    });

    await check("producción · dentro de una transacción también; un error propio pasa sin tocar", async () => {
      clean(await caught(() => production.$transaction(async (tx) => { await tx.agentKnowledgeVersion.create({ data: row(1) }); })));
      clean(await caught(() => production.$transaction([production.agentKnowledgeVersion.create({ data: row(1) })])));
      const own = new Error(`propio ${MARK}`);
      assert.equal(await caught(() => production.$transaction(async () => { throw own; })), own);
      assert.equal(own.message, `propio ${MARK}`);
    });

    await check("producción · lo que anda sigue andando: leer, escribir y transacción", async () => {
      const made = await production.$transaction(async (tx) => tx.agentKnowledgeVersion.create({ data: { ...row(2), contentHash: "h2" } }));
      assert.equal(made.number, 2);
      assert.equal((await production.agentKnowledgeVersion.findUnique({ where: { number: 2 } }))?.contentHash, "h2");
      assert.equal(await production.agentKnowledgeVersion.count(), 2);
      await production.agentKnowledgeVersion.delete({ where: { number: 2 } });
      assert.deepEqual(await production.$queryRaw`SELECT 1::int AS uno`, [{ uno: 1 }]);
    });

    await check("desarrollo · el error llega entero, como antes", async () => {
      const e = await caught(() => FAILURES[2][2](development));
      assert.equal(everything(e).includes(MARK), true);
    });

    await check("la prueba sirve: con el registro de desarrollo el contenido sí sale", async () => {
      let leaks = 0;
      for (const [, , run] of FAILURES) if ((await capture(() => run(development))).output.includes(MARK)) leaks++;
      assert.ok(leaks >= 2, `fugas: ${leaks}`);
    });

    await check("el cliente compartido de la aplicación, en producción, tampoco deja el contenido", async () => {
      const { prisma } = await import("./prisma");
      const { output, failed } = await capture(() => FAILURES[2][2](prisma));
      assert.equal(failed, true);
      assert.equal(output, `prisma:error ${FAILURES[2][1]}\n`);
    });

    await check("las escrituras que fallaron no guardaron nada", async () => {
      assert.equal(await production.agentKnowledgeVersion.count(), 1);
    });

    await production.$disconnect();
    await development.$disconnect();
  });
  console.log(`\nprisma-log (smoke): ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
}
main().catch((e) => { console.error(e instanceof Error ? e.name : e); process.exit(1); });
