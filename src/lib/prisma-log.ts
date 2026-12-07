/**
 * Qué registra el cliente de Prisma cuando una consulta falla.
 *
 * Prisma, por su cuenta, imprime el mensaje entero del error. Ese mensaje puede traer los
 * argumentos de la consulta (un error de validación los copia completos) o la fila que rechazó
 * la base ("la fila que falla contiene…"). `errorFormat: "minimal"` saca el recorte de código,
 * pero no eso: está probado en prisma-log.smoke.ts.
 *
 * Fuera de desarrollo, entonces, Prisma no imprime nada: avisa del error por evento y acá se
 * registra una línea armada solo con datos fijos — la operación, el tipo de error y el código
 * de Postgres —, nunca con texto del mensaje.
 *
 * Además, fuera de desarrollo cada error que entrega el cliente ya viene sin argumentos
 * (stripPrismaErrorArguments): quien lo atrapa y lo imprime entero, o Next cuando nadie lo
 * atrapa, tampoco deja contenido. No cubre la variable DEBUG=prisma:*, que no tiene que estar
 * puesta en producción.
 */
import { Prisma, PrismaClient } from "@prisma/client";

/**
 * Tipos de error que se reconocen por cómo EMPIEZA la última línea del mensaje, que es la que
 * escribe Prisma. Lo que va antes puede ser argumentos de la consulta y no se mira.
 */
const KINDS: Array<[label: string, phrase: RegExp]> = [
  ["argumento-desconocido", /^Unknown arg(ument)? `/],
  ["valor-invalido", /^(Argument `[^`]*`: Invalid value provided|Argument `[^`]*` (is missing|must not be null)|Invalid value for argument)/],
  ["unico", /^Unique constraint failed/],
  ["clave-foranea", /^Foreign key constraint/],
  ["nulo", /^Null constraint violation/],
  ["no-encontrado", /^(An operation failed because it depends on one or more records that were required but not found|No \w+ found)/],
  ["columna-o-tabla-inexistente", /^The (column|table) .* does not exist in the current database/],
  ["sin-conexion", /^(Can't reach database server|Server has closed the connection|Error in connector)/],
  ["sin-conexiones-libres", /^Timed out fetching a new connection/],
  ["transaccion", /^(Transaction (API error|already closed|not found)|Transaction failed due to a write conflict or a deadlock)/],
];

/** El encabezado que Prisma pone al principio: "Invalid `prisma.modelo.accion()` invocation". */
const HEADER = /^\s*Invalid `(prisma\.[A-Za-z0-9_$]+(?:\.[A-Za-z0-9_$]+)?\(\))` invocation( in\b[^\n]*)?:?[ \t]*\n/;
/** Una consulta directa rechazada: va justo después del encabezado, con el código de Postgres. */
const RAW = /^\s*Raw query failed\. Code: `([0-9A-Z]{5})`\./;

/**
 * La línea que se registra por un error de Prisma. Sale del mensaje, pero solo de las partes
 * que escribe Prisma en un lugar fijo: el encabezado, al principio, y el diagnóstico, al final
 * (o justo después del encabezado en una consulta directa). Un texto con la misma forma metido
 * en los argumentos no está en ninguno de esos lugares.
 */
export function safePrismaErrorLine(message: string): string {
  const text = typeof message === "string" ? message : "";
  const header = text.match(HEADER);
  const operation = header?.[1] ?? "operación desconocida";
  const raw = header ? text.slice(header[0].length).match(RAW) : null;
  if (raw) return `prisma:error ${operation} tipo=consulta-directa postgres=${raw[1]}`;
  const lastLine = text.trimEnd().split("\n").pop() ?? "";
  const kind = KINDS.find(([, phrase]) => phrase.test(lastLine))?.[0] ?? "otro";
  return `prisma:error ${operation} tipo=${kind}`;
}

/**
 * El cliente de Prisma de la aplicación. En desarrollo imprime errores y avisos enteros, que
 * es lo que sirve para trabajar. En cualquier otro entorno registra solo la línea segura.
 */
export function buildPrismaClient(
  nodeEnv: string | undefined,
  options: Pick<Prisma.PrismaClientOptions, "datasources"> = {},
  write: (line: string) => void = (line) => console.error(line),
): PrismaClient {
  if (nodeEnv === "development") return new PrismaClient({ ...options, log: ["error", "warn"] });
  const client = new PrismaClient({ ...options, errorFormat: "minimal", log: [{ emit: "event", level: "error" }] });
  attachSafeErrorLog(client, write);
  return withArgumentFreeErrors(client as unknown as PrismaClient);
}

const PRISMA_CODE = /^P\d{4}$/;
const IDENTIFIER = /^[A-Za-z0-9_]{1,64}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;

/** De los datos extra de un error de Prisma, solo los que no pueden traer contenido. */
function safeMeta(meta: unknown): Record<string, unknown> | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const m = meta as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof m.modelName === "string" && IDENTIFIER.test(m.modelName)) out.modelName = m.modelName;
  if (typeof m.code === "string" && SQLSTATE.test(m.code)) out.code = m.code;
  if (typeof m.target === "string" && IDENTIFIER.test(m.target)) out.target = m.target;
  if (Array.isArray(m.target) && m.target.length <= 10 && m.target.every((t) => typeof t === "string" && IDENTIFIER.test(t))) out.target = [...m.target];
  return out;
}

const STRIPPED = Symbol.for("tkl.prismaErrorStripped");
/** Un lugar del código en una pila: "    at función (archivo:línea:columna)". */
const FRAME = /^\s+at .*(:\d+:\d+\)?|\(native\)|<anonymous>\)?)$/;

/**
 * Le saca a un error de Prisma todo lo que puede traer contenido: el mensaje (argumentos de la
 * consulta, o la fila que rechazó la base), la pila (que empieza con ese mensaje) y los datos
 * extra. El error sigue siendo el mismo objeto, del mismo tipo, con su código (P2002…) y con
 * los campos de una regla de unicidad: quien decide por `instanceof`, por `code` o por
 * `meta.target` no nota la diferencia. Lo que no es un error de Prisma pasa sin tocar.
 */
export function stripPrismaErrorArguments<T>(e: T): T {
  if (!(e instanceof Error) || typeof (e as { clientVersion?: unknown }).clientVersion !== "string") return e;
  const err = e as Error & { code?: unknown; meta?: unknown; cause?: unknown; [STRIPPED]?: true };
  // Ya se le sacó: hacerlo de nuevo leería el mensaje seguro como si fuera el original.
  if (err[STRIPPED]) return e;
  try {
    const meta = safeMeta(err.meta);
    let message = safePrismaErrorLine(err.message).replace(/^prisma:error /, "");
    if (typeof err.code === "string" && PRISMA_CODE.test(err.code)) message += ` codigo=${err.code}`;
    const target = meta?.target;
    if (target !== undefined) message += ` campos=${Array.isArray(target) ? target.join(",") : target}`;
    // De la pila quedan solo los lugares del código ("    at …"), que van al final.
    const lines = (typeof err.stack === "string" ? err.stack : "").split("\n");
    let first = lines.length;
    while (first > 0 && FRAME.test(lines[first - 1])) first--;
    const frames = lines.slice(first);
    Object.defineProperty(err, "message", { value: message, writable: true, configurable: true, enumerable: false });
    Object.defineProperty(err, "stack", { value: [`${err.name}: ${message}`, ...frames].join("\n"), writable: true, configurable: true, enumerable: false });
    if ("meta" in err) err.meta = meta;
    // La causa puede ser el error original, entero.
    if ("cause" in err) delete err.cause;
    Object.defineProperty(err, STRIPPED, { value: true, enumerable: false });
  } catch {
    // Un error que no se deja modificar: se entrega uno nuevo, sin nada del original.
    throw new Error("prisma: error sin detalle");
  }
  return e;
}

/**
 * El mismo cliente, pero cada consulta que falla entrega su error ya sin argumentos. Así un
 * error que nadie atrapa (y que Next imprime entero) tampoco deja contenido en el registro.
 *
 * En el entorno "edge" del middleware Prisma es un sustituto que falla al tocarlo: ahí se
 * devuelve tal cual, igual que en attachSafeErrorLog.
 */
export function withArgumentFreeErrors(client: PrismaClient, write: (line: string) => void = (line) => console.error(line)): PrismaClient {
  if (process.env.NEXT_RUNTIME === "edge") return client;
  let extended: PrismaClient;
  try {
    extended = client.$extends({
      name: "errores-sin-argumentos",
      query: {
        async $allOperations({ args, query }) {
          try { return await query(args); } catch (e) { throw stripPrismaErrorArguments(e); }
        },
      },
    }) as unknown as PrismaClient;
  } catch {
    // El sustituto del middleware llega acá si no está marcado el entorno. En cualquier otro
    // caso la aplicación sigue andando, pero que se sepa que quedó sin esta protección.
    try { write("prisma:error no se pudo activar la entrega de errores sin argumentos"); } catch { /* nada */ }
    return client;
  }
  // Lo que no pasa por una consulta: abrir o confirmar una transacción, conectar.
  return new Proxy(extended, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function" || !OUTSIDE_QUERIES.has(prop as string)) return value;
      return (...args: unknown[]) => {
        let result: unknown;
        try { result = (value as (...a: unknown[]) => unknown).apply(target, args); } catch (e) { throw stripPrismaErrorArguments(e); }
        if (result && typeof (result as { then?: unknown }).then === "function") {
          return (result as Promise<unknown>).then((v) => v, (e) => { throw stripPrismaErrorArguments(e); });
        }
        return result;
      };
    },
  });
}
const OUTSIDE_QUERIES = new Set(["$transaction", "$connect", "$disconnect"]);

/**
 * Engancha el registro seguro al aviso de error del cliente.
 *
 * El middleware importa este cliente (por la sesión) y corre en el entorno "edge", donde Prisma
 * es un sustituto que falla apenas se le toca cualquier cosa. Ahí no se consulta la base, así
 * que no hay nada que registrar; pero si engancharse falla, la aplicación entera deja de
 * atender. Por eso nunca tira.
 */
export function attachSafeErrorLog(
  client: { $on: (event: "error", listener: (e: { message: string }) => void) => unknown },
  write: (line: string) => void,
): boolean {
  if (process.env.NEXT_RUNTIME === "edge") return false;
  try {
    client.$on("error", (e) => write(safePrismaErrorLine(e.message)));
    return true;
  } catch {
    return false;
  }
}
