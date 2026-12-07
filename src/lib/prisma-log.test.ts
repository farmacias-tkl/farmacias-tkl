/**
 * La línea que se registra por un error de Prisma. PURO. Datos inventados.
 *
 *   npx tsx src/lib/prisma-log.test.ts
 */
import assert from "node:assert/strict";
import { attachSafeErrorLog, safePrismaErrorLine, stripPrismaErrorArguments, withArgumentFreeErrors } from "./prisma-log";

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const MARK = "CONTENIDO-INVENTADO";

test("un error de validación: queda la operación y el tipo, no los argumentos", () => {
  const message = `\nInvalid \`prisma.agentKnowledgeVersion.create()\` invocation:\n\n{\n  data: {\n    contentHash: "${MARK}",\n    otro: 1,\n    ~~~~\n  }\n}\n\nUnknown argument \`otro\`.`;
  assert.equal(safePrismaErrorLine(message), `prisma:error prisma.agentKnowledgeVersion.create() tipo=argumento-desconocido`);
});

test("una consulta directa rechazada: queda el código de Postgres, no la fila", () => {
  const message = `\nInvalid \`prisma.$executeRaw()\` invocation:\n\n\nRaw query failed. Code: \`23502\`. Message: \`La fila que falla contiene (x, 9, {"texto": "${MARK}"}).\``;
  assert.equal(safePrismaErrorLine(message), `prisma:error prisma.$executeRaw() tipo=consulta-directa postgres=23502`);
});

test("un valor repetido y un registro que no existe", () => {
  assert.match(safePrismaErrorLine("\nInvalid `prisma.user.create()` invocation:\n\n\nUnique constraint failed on the fields: (`email`)"), /^prisma:error prisma\.user\.create\(\) tipo=unico$/);
  assert.match(safePrismaErrorLine("\nInvalid `prisma.user.update()` invocation:\n\n\nAn operation failed because it depends on one or more records that were required but not found. Record to update not found."), /tipo=no-encontrado/);
});

test("un mensaje que no se reconoce no se copia", () => {
  const line = safePrismaErrorLine(`algo raro con ${MARK} y \`prisma.${MARK}\` adentro`);
  assert.equal(line.includes(MARK), false);
  assert.match(line, /^prisma:error operación desconocida tipo=otro$/);
});

test("el nombre de la operación solo se toma si tiene forma de operación", () => {
  const line = safePrismaErrorLine(`Invalid \`prisma.x.create({ data: "${MARK}" })\` invocation`);
  assert.equal(line.includes(MARK), false);
});

test("un código o una frase de error metidos en los argumentos no llegan a la línea", () => {
  const args = 'contentHash: "Code: `ZZ999`. Unique constraint failed. Raw query failed. Code: `AB123`.",';
  const validation = `\nInvalid \`prisma.agentKnowledgeVersion.create()\` invocation:\n\n{\n  data: {\n    ${args}\n    otro: 1\n  }\n}\n\nUnknown argument \`otro\`.`;
  assert.equal(safePrismaErrorLine(validation), "prisma:error prisma.agentKnowledgeVersion.create() tipo=argumento-desconocido");
  // Una fila rechazada que trae otra frase de error y otro código: vale el código del diagnóstico.
  const raw = "\nInvalid `prisma.$executeRaw()` invocation:\n\n\nRaw query failed. Code: `23502`. Message: `La fila contiene (Unique constraint failed, Code: `ZZ999`)\nUnique constraint failed`";
  assert.equal(safePrismaErrorLine(raw), "prisma:error prisma.$executeRaw() tipo=consulta-directa postgres=23502");
  // Un encabezado que no está al principio no es el encabezado.
  const fake = "texto\nInvalid `prisma.inventado.accion()` invocation:\n\n\nRaw query failed. Code: `ZZ999`.";
  assert.equal(safePrismaErrorLine(fake), "prisma:error operación desconocida tipo=otro");
});

test("algo que no es un texto no rompe", () => {
  assert.equal(safePrismaErrorLine(undefined as unknown as string), "prisma:error operación desconocida tipo=otro");
});

test("si el cliente no deja engancharse (el sustituto del middleware), no tira", () => {
  // Como el sustituto de Prisma en el entorno "edge": falla al tocarle cualquier propiedad.
  const stub = new Proxy({}, { get() { throw new Error("PrismaClient is not configured to run in Edge Runtime"); } });
  assert.equal(attachSafeErrorLog(stub as never, () => {}), false);
});

test("en el entorno edge ni se intenta; en el resto se engancha y registra la línea segura", () => {
  const lines: string[] = [];
  let listener: ((e: { message: string }) => void) | undefined;
  const client = { $on: (_: "error", l: (e: { message: string }) => void) => { listener = l; } };
  const before = process.env.NEXT_RUNTIME;
  process.env.NEXT_RUNTIME = "edge";
  assert.equal(attachSafeErrorLog(client, (l) => lines.push(l)), false);
  assert.equal(listener, undefined);
  if (before === undefined) delete process.env.NEXT_RUNTIME; else process.env.NEXT_RUNTIME = before;
  assert.equal(attachSafeErrorLog(client, (l) => lines.push(l)), true);
  listener!({ message: `algo con ${MARK}` });
  assert.deepEqual(lines, ["prisma:error operación desconocida tipo=otro"]);
});

/** Un error con la forma de los de Prisma. */
function prismaLike(message: string, extra: Record<string, unknown> = {}): Error {
  const e = new Error(message);
  e.name = "PrismaClientKnownRequestError";
  return Object.assign(e, { clientVersion: "5.22.0", ...extra });
}

test("a un error de Prisma se le saca el contenido del mensaje, de la pila y de los datos extra", () => {
  const e = prismaLike(`\nInvalid \`prisma.user.create()\` invocation:\n\n{ data: { nota: "${MARK}" } }\n\nUnique constraint failed on the fields: (\`email\`)`,
    { code: "P2002", meta: { target: ["email"], modelName: "User", message: MARK, detalle: { fila: MARK } } });
  const same = stripPrismaErrorArguments(e) as Error & { code: string; meta: unknown };
  assert.equal(same, e);
  assert.equal(same.message, "prisma.user.create() tipo=unico codigo=P2002 campos=email");
  assert.deepEqual(same.meta, { modelName: "User", target: ["email"] });
  assert.equal(same.code, "P2002");
  assert.equal(`${same.stack}${String(same)}${JSON.stringify(same.meta)}`.includes(MARK), false);
  assert.ok(/\n\s+at /.test(same.stack ?? ""));
});

test("un campo de unicidad que no tiene forma de nombre de columna no se copia", () => {
  const e = stripPrismaErrorArguments(prismaLike("Unique constraint failed", { code: "P2002", meta: { target: [`x ${MARK}`] } })) as Error & { meta: unknown };
  assert.deepEqual(e.meta, {});
  assert.equal(e.message.includes(MARK), false);
});

test("lo que no es un error de Prisma pasa sin tocar", () => {
  const own = new Error(`propio ${MARK}`);
  assert.equal(stripPrismaErrorArguments(own), own);
  assert.equal(own.message, `propio ${MARK}`);
  assert.equal(stripPrismaErrorArguments("texto"), "texto");
  assert.equal(stripPrismaErrorArguments(null), null);
});

test("en el entorno edge, o con el sustituto del middleware, el cliente se devuelve tal cual y no tira", () => {
  const stub = new Proxy({}, { get() { throw new Error("PrismaClient is not configured to run in Edge Runtime"); } });
  assert.equal(withArgumentFreeErrors(stub as never), stub);
  let touched = false;
  const client = { $extends: () => { touched = true; return {}; } };
  const before = process.env.NEXT_RUNTIME;
  process.env.NEXT_RUNTIME = "edge";
  assert.equal(withArgumentFreeErrors(client as never), client);
  if (before === undefined) delete process.env.NEXT_RUNTIME; else process.env.NEXT_RUNTIME = before;
  assert.equal(touched, false);
});

console.log(`\nprisma-log: ${passed} ok, ${failures.length} fail`);
if (failures.length) process.exit(1);
