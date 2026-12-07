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
 * Esto cubre lo que imprime Prisma. No cubre a quien atrapa el error y lo imprime entero
 * (`console.error(e)`): el mensaje del error sigue trayendo los argumentos. Tampoco la
 * variable DEBUG=prisma:*, que no tiene que estar puesta en producción.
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
  return client as unknown as PrismaClient;
}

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
