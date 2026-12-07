/**
 * El manejador de errores del Call Center no deja el contenido del error en el registro.
 * PURO. Datos inventados.
 *
 *   npx tsx src/lib/call-center/http-error.test.ts
 */
import assert from "node:assert/strict";
import { errorToResponse, HttpError } from "./http-error";

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const MARK = "CONTENIDO-INVENTADO";

/** Un error con la forma de los de Prisma: el mensaje trae los argumentos de la consulta. */
function prismaLikeError(): Error {
  const e = new Error(`\nInvalid \`prisma.message.create()\` invocation:\n\n{ data: { body: "${MARK}" } }\n\nUnique constraint failed on the fields: (\`externalId\`)`);
  e.name = "PrismaClientKnownRequestError";
  Object.assign(e, { code: "P2002", meta: { target: ["externalId"], detalle: MARK } });
  return e;
}

function captured(nodeEnv: string, fn: () => void): string {
  const before = process.env.NODE_ENV;
  const original = console.error;
  const out: string[] = [];
  console.error = (...args: unknown[]) => { out.push(args.map((a) => (a instanceof Error ? `${a.stack}` : String(a))).join(" ")); };
  (process.env as Record<string, string>).NODE_ENV = nodeEnv;
  try { fn(); } finally {
    console.error = original;
    if (before === undefined) delete (process.env as Record<string, string | undefined>).NODE_ENV;
    else (process.env as Record<string, string>).NODE_ENV = before;
  }
  return out.join("\n");
}

(async () => {
  await test("fuera de desarrollo: queda etapa, nombre, código y campo; no el contenido", async () => {
    let res: Response | undefined;
    const out = captured("production", () => { res = errorToResponse(prismaLikeError()); });
    assert.equal(out, "[call-center] error inesperado: call_center.route|PrismaClientKnownRequestError|P2002|externalId");
    assert.equal(res!.status, 500);
    assert.deepEqual(await res!.json(), { error: "Error interno" });
  });

  await test("sin NODE_ENV también se registra solo el código seguro", () => {
    const out = captured("", () => { errorToResponse(prismaLikeError()); });
    assert.equal(out.includes(MARK), false);
  });

  await test("en desarrollo se imprime el error entero", () => {
    const out = captured("development", () => { errorToResponse(prismaLikeError()); });
    assert.equal(out.includes(MARK), true);
  });

  await test("un HttpError responde su código y no registra nada", async () => {
    let res: Response | undefined;
    const out = captured("production", () => { res = errorToResponse(new HttpError(409, "Ya la tomó otra persona")); });
    assert.equal(out, "");
    assert.equal(res!.status, 409);
  });

  console.log(`\nhttp-error: ${passed} ok, ${failures.length} fail`);
  if (failures.length) process.exit(1);
})();
