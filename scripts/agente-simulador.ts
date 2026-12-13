/**
 * agente-simulador.ts — Simulador del Agente IA del Call Center, por línea de comandos.
 *
 * Corre en la PC. No usa la red ni la base, no llama al modelo real (haya o no una clave) y no
 * guarda nada: lo que muestra queda en la terminal.
 *
 * El modelo es el de reglas: clasifica por palabras y redacta copiando el conocimiento. Sirve
 * para ver el recorrido del código (compuertas, filtro, conocimiento, resumen de pedido), NO
 * para juzgar cómo entiende o redacta un modelo de verdad. Los casos fijos que necesitan que el
 * modelo diga algo puntual traen su guion.
 *
 * Uso:
 *
 *   # Todos los casos fijos. Termina con error si alguno cambió de resultado.
 *   npx tsx scripts/agente-simulador.ts
 *
 *   # La lista de casos, o los de un grupo.
 *   npx tsx scripts/agente-simulador.ts --lista
 *   npx tsx scripts/agente-simulador.ts --grupo pedidos
 *
 *   # Un caso, con el detalle y lo que recibió el modelo (los casos son inventados).
 *   npx tsx scripts/agente-simulador.ts --caso horarios-de-hoy
 *
 *   # Una conversación escrita a mano. Cada --mensaje es un mensaje del cliente; con
 *   # "menu:", "agente:" u "operador:" adelante, es de ese autor. Muestra qué se decide al
 *   # llegar cada mensaje del cliente (y al final, si lo último lo escribió otro), y el
 *   # detalle del último paso. Con --detalle, el detalle de cada paso.
 *   npx tsx scripts/agente-simulador.ts --sucursal suc-inventada-a --mensaje "¿A qué hora cierran hoy?"
 *
 *   # Lo mismo, con la conversación en un archivo de texto: un mensaje por renglón.
 *   npx tsx scripts/agente-simulador.ts --sucursal suc-inventada-a --archivo conversacion.txt
 *
 * SOLO DATOS INVENTADOS. Lo que se escribe en --mensaje queda en el historial de la terminal y
 * puede quedar en los registros de npm ANTES de que el filtro lo vea. El simulador no es para
 * pegar conversaciones reales: eso es la prueba de fuga, que tiene su propio circuito.
 *
 * Opciones de la conversación a mano:
 *   --sucursal <id>          la sucursal de la conversación
 *   --modalidad retiro|envio la modalidad del pedido
 *   --modo off|suggest|reply|extended   (por defecto reply)
 *   --temas a,b,c            temas habilitados para responder (por defecto, todos los que se redactan)
 *   --etiqueta <nombre>      una etiqueta de la conversación (se puede repetir)
 *   --asignada               la conversación está asignada a una persona
 *   --ahora <fecha ISO>      la hora de la simulación
 *   --planilla <archivo>     usar una planilla local (en un disco de esta PC) en vez del conocimiento inventado
 *   --detalle                mostrar el detalle de cada paso, no solo el del último
 *   --ver-resumen            mostrar la nota del resumen del pedido
 *   --ver-texto-modelo       mostrar lo que recibió el modelo
 *
 * Sobre --ver-resumen y --ver-texto-modelo en una conversación a mano: la nota lleva fragmentos
 * de lo que se escribió, y el filtro puede dejar pasar un nombre o una dirección. Por eso hay
 * que pedirlos.
 *
 * Sobre --planilla: la planilla tiene datos reales del negocio (no de clientes) y se lee en
 * esta PC. Las sucursales se toman de su hoja de direcciones, sin compararlas con la base: si a
 * la planilla le falta una sucursal, el simulador no se entera, y "en todas nuestras
 * sucursales" quiere decir "en todas las de la planilla". Una ruta de red escrita como tal se
 * rechaza; una unidad de red con letra (Z:) no se distingue de un disco, así que no la uses.
 *
 * Termina con 0 si todo salió bien, 1 si algún caso fijo cambió de resultado, 2 si las opciones
 * están mal o el simulador falló, y 3 si no pudo escribir la salida.
 */
import fs from "node:fs";
import { leakCodes } from "../src/lib/agent/core/final-check";
import { isPlainName } from "../src/lib/agent/core/insurer-reply";
import { arDayISO } from "../src/lib/agent/knowledge/schema";
import { knowledgeSource } from "../src/lib/agent/knowledge/source";
import { formatIssue, importWorkbook, workbookBranches } from "../src/lib/agent/knowledge/workbook";
import { CASES, DEFAULT_BASE, KNOWLEDGE } from "../src/lib/agent/sim/cases";
import {
  compare, formatResult, simulate, type SimAuthor, type SimCase, type SimKnowledge, type SimMessage, type SimResult, type SimState,
} from "../src/lib/agent/sim/runner";

const out = (line = "") => process.stdout.write(`${line}\n`);
// Si quien lee la salida corta antes (un "| head"), no es un error. Cualquier otra falla al escribir, sí.
process.stdout.on("error", (e: NodeJS.ErrnoException) => { process.exit(e.code === "EPIPE" ? 0 : 3); });

class UsageError extends Error {}

interface Args { flags: Set<string>; values: Map<string, string[]> }
const FLAGS = ["lista", "asignada", "detalle", "ver-texto-modelo", "ver-resumen", "ayuda"];
const OPTIONS = ["caso", "grupo", "mensaje", "archivo", "sucursal", "modalidad", "modo", "temas", "etiqueta", "ahora", "planilla"];

function parseArgs(argv: string[]): Args {
  const flags = new Set<string>();
  const values = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // Lo que no se entiende no se repite en pantalla: puede ser un pedazo de un mensaje sin comillas.
    if (!arg.startsWith("--")) throw new UsageError(`hay un argumento suelto en la posición ${i + 1}. ¿Faltan las comillas de un --mensaje?`);
    const name = arg.slice(2);
    if (FLAGS.includes(name)) { flags.add(name); continue; }
    if (!OPTIONS.includes(name)) throw new UsageError(`hay una opción desconocida en la posición ${i + 1}`);
    const value = argv[++i];
    // Un valor que empieza con "--" es la opción siguiente: a esta le falta el suyo.
    if (value === undefined || value.startsWith("--")) throw new UsageError(`a ${arg} le falta un valor`);
    values.set(name, [...(values.get(name) ?? []), value]);
  }
  return { flags, values };
}

const one = (args: Args, name: string): string | undefined => {
  const all = args.values.get(name);
  if (all && all.length > 1) throw new UsageError(`--${name} va una sola vez`);
  return all?.[0];
};

const runCase = (k: SimCase) => simulate(k, KNOWLEDGE[k.knowledge ?? "muestra"](), { base: new Date(k.base ?? DEFAULT_BASE) });

async function runAll(cases: readonly SimCase[]): Promise<number> {
  let failed = 0;
  let group = "";
  for (const k of cases) {
    if (k.group !== group) { group = k.group; out(`\n${group}`); }
    const result = await runCase(k);
    const diffs = compare(k.expect, result);
    out(`  ${diffs.length === 0 ? "✓" : "✗"} ${k.name}  →  ${result.decision.action} · ${result.decision.reason}`);
    for (const diff of diffs) out(`      ${diff}`);
    if (diffs.length > 0) failed++;
  }
  out(`\n${cases.length} casos, ${failed} con diferencias. Modelo por reglas o guionado: prueba el recorrido del código, no la redacción de un modelo real.`);
  return failed;
}

async function runOne(name: string): Promise<number> {
  const k = CASES.find((x) => x.name === name);
  if (!k) throw new UsageError("no hay un caso con ese nombre. Usá --lista para verlos.");
  out(`caso:       ${k.name} (${k.group})`);
  out(`modelo:     ${k.script ? "guionado" : "por reglas"}`);
  out("mensajes:");
  for (const m of k.messages) out(`  ${m.from}${m.note ? " (nota interna)" : ""}: ${m.text ?? "(sin texto)"}${m.attachment ? ` [adjunto: ${m.attachment}]` : ""}`);
  out();
  const result = await runCase(k);
  for (const line of formatResult(result, { showModelInput: true, showNote: true })) out(line);
  const diffs = compare(k.expect, result);
  out();
  out(diffs.length === 0 ? "Coincide con lo esperado." : "NO coincide con lo esperado:");
  for (const diff of diffs) out(`  ${diff}`);
  return diffs.length;
}

/**
 * Un id de sucursal. Acá no está la base para decir cuáles existen, y el id termina en las
 * claves que se muestran. Vale el de la base (un cuid: 25 letras y cifras mezcladas, que puede
 * traer cifras seguidas) y uno escrito a mano sin forma de dato: ni un número suelto, ni un
 * rótulo ("dni-…"), ni cinco cifras seguidas.
 */
const CUID = /^c[a-z0-9]{24}$/;
const BRANCH_ID = /^[a-z][a-z0-9_-]{5,60}$/i;
const looksLikeBranchId = (id: string) =>
  /[a-z].*[a-z].*[a-z]/i.test(id) && (CUID.test(id) || (BRANCH_ID.test(id) && leakCodes(id.replace(/[-_]/g, " ")).length === 0));

/** Una ruta de esta PC: una ruta de red haría una lectura por la red. */
function localPath(file: string, what: string): string {
  if (/^[\\/]{2}/.test(file)) throw new UsageError(`${what} tiene que estar en un disco de esta PC, no en una carpeta de red`);
  return file;
}

function loadWorkbook(file: string, now: Date): SimKnowledge {
  let bytes: Uint8Array;
  try { bytes = fs.readFileSync(localPath(file, "la planilla")); } catch (e) {
    if (e instanceof UsageError) throw e;
    throw new UsageError("no se pudo leer la planilla");
  }
  const branches = workbookBranches(bytes);
  const rejected = (r: ReturnType<typeof importWorkbook>) => (r.ok ? null
    : new UsageError([`la planilla tiene ${r.totalIssues} errores:`, ...r.issues.slice(0, 20).map((i) => `  ${formatIssue(i)}`)].join("\n")));
  if (!branches || branches.length === 0) {
    // Si el libro no se pudo leer, el motivo lo dice el importador (qué hoja falta, por ejemplo).
    throw rejected(importWorkbook(bytes, { branches: [], today: arDayISO(now) })) ?? new UsageError("la planilla no tiene sucursales en la hoja de direcciones");
  }
  if (branches.some((b) => !looksLikeBranchId(b.id))) throw new UsageError("la planilla tiene un id de sucursal que no parece un id de la base");
  // El nombre de una sucursal se escribe en las respuestas y en la nota: tiene que ser solo un nombre.
  if (branches.some((b) => !isPlainName(b.name))) throw new UsageError("la planilla tiene un nombre de sucursal que no es solo un nombre (trae números o signos)");
  const imported = importWorkbook(bytes, { branches, today: arDayISO(now) });
  const failure = rejected(imported);
  if (failure || !imported.ok) throw failure ?? new UsageError("la planilla no se pudo importar");
  return { source: knowledgeSource(imported.content, 0), branchNames: Object.fromEntries(branches.map((b) => [b.id, b.name])) };
}

const AUTHORS: Record<string, SimAuthor> = { "menu:": "menu", "agente:": "agente", "operador:": "operador", "cliente:": "cliente" };

function readConversation(file: string): string[] {
  let text: string;
  try { text = fs.readFileSync(localPath(file, "el archivo"), "utf8"); } catch (e) {
    if (e instanceof UsageError) throw e;
    throw new UsageError("no se pudo leer el archivo de la conversación");
  }
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
}

async function runFree(args: Args): Promise<number> {
  const archivo = one(args, "archivo");
  if (archivo !== undefined && args.values.has("mensaje")) throw new UsageError("--archivo y --mensaje no van juntos");
  const texts = archivo !== undefined ? readConversation(archivo) : args.values.get("mensaje") ?? [];
  if (texts.length === 0) throw new UsageError("la conversación no tiene mensajes");
  if (texts.length > 200) throw new UsageError("la conversación tiene más de 200 mensajes");
  const planilla = one(args, "planilla");
  const ahora = one(args, "ahora");
  // Con el conocimiento inventado la hora es la del conjunto de casos, para que el resultado se repita.
  const now = ahora !== undefined ? new Date(ahora) : planilla !== undefined ? new Date() : new Date(new Date(DEFAULT_BASE).getTime() + 60 * 60_000);
  if (Number.isNaN(now.getTime())) throw new UsageError("--ahora no es una fecha");
  const knowledge = planilla !== undefined ? loadWorkbook(planilla, now) : KNOWLEDGE.muestra();

  // Los mensajes van de a un minuto, y el último es de hace un minuto.
  const base = new Date(now.getTime() - (texts.length + 1) * 60_000);
  const messages: SimMessage[] = texts.map((raw, i) => {
    const prefix = Object.keys(AUTHORS).find((p) => raw.toLowerCase().startsWith(p));
    return { from: prefix ? AUTHORS[prefix] : "cliente", minute: i + 1, text: prefix ? raw.slice(prefix.length).trim() : raw };
  });

  const modalidad = one(args, "modalidad");
  if (modalidad !== undefined && modalidad !== "retiro" && modalidad !== "envio") throw new UsageError("--modalidad es retiro o envio");
  const modo = one(args, "modo") ?? "reply";
  if (!["off", "suggest", "reply", "extended"].includes(modo)) throw new UsageError("--modo es off, suggest, reply o extended");
  const sucursal = one(args, "sucursal");
  if (sucursal !== undefined && !Object.hasOwn(knowledge.branchNames, sucursal)) {
    throw new UsageError(`no hay una sucursal con ese id. Las que hay: ${Object.keys(knowledge.branchNames).join(", ")}`);
  }
  const temas = one(args, "temas");
  const state: SimState = {
    nowMinute: texts.length + 1,
    segmentMinute: 0,
    branchId: sucursal ?? null,
    orderMode: modalidad === "retiro" ? "pickup" : modalidad === "envio" ? "delivery" : null,
    mode: modo as SimState["mode"],
    labels: args.values.get("etiqueta") ?? [],
    assignee: args.flags.has("asignada") ? "persona" : "nadie",
    ...(temas !== undefined ? { enabledTopics: temas.split(",").map((t) => t.trim()).filter(Boolean) } : {}),
  };

  out(`conocimiento: ${planilla !== undefined ? "la planilla indicada (sus sucursales no se comparan con la base)" : "inventado (el de las pruebas)"}`);
  out(`sucursal:     ${sucursal ?? "sin definir"}   modalidad: ${modalidad ?? "sin definir"}   modo: ${modo}`);
  out("modelo:       por reglas (no es el modelo real)");
  out();
  // Qué se decide al llegar cada mensaje del cliente, con la conversación hasta ese mensaje. Y
  // al final, si lo último lo escribió el menú, el agente o un operador (el cierre del menú).
  const steps: number[] = [];
  messages.forEach((m, i) => { if (m.from === "cliente" || i === messages.length - 1) steps.push(i); });
  const format = { showModelInput: args.flags.has("ver-texto-modelo"), showNote: args.flags.has("ver-resumen") };
  const everyStep = args.flags.has("detalle");
  // Turno por turno, como en una conversación real: cada paso recibe la ficha del pedido del anterior.
  let form: SimResult["order"]["form"] | null = null;
  for (const last of steps) {
    const result: SimResult = await simulate({ messages: messages.slice(0, last + 1), state: { ...state, nowMinute: messages[last].minute + 1 } }, knowledge, { base, priorForm: form });
    form = result.order.form;
    const isLast = last === steps[steps.length - 1];
    if (steps.length > 1) {
      out(`${messages[last].from === "cliente" ? "al llegar el" : "después del"} mensaje ${last + 1}:  ${result.decision.action} · ${result.decision.reason}${result.summary?.ok ? " · con resumen de pedido" : ""}${result.order.notice !== null ? " · con aviso para el operador" : ""}`);
    }
    if (everyStep || isLast) {
      if (steps.length > 1 && !everyStep) out("\ndetalle del último paso:");
      for (const line of formatResult(result, format)) out(everyStep && steps.length > 1 ? `  ${line}` : line);
    }
  }
  return 0;
}

function help() {
  const source = fs.readFileSync(__filename, "utf8");
  const header = source.slice(source.indexOf("/**") + 3, source.indexOf("*/"));
  for (const line of header.split("\n")) out(line.replace(/^ \* ?/, ""));
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.flags.has("ayuda")) { help(); return 0; }
  // Cada forma de uso con sus opciones: una opción que no se va a usar no se ignora en silencio.
  const free = args.values.has("mensaje") || args.values.has("archivo");
  const given = [...args.flags, ...args.values.keys()];
  const only = (allowed: string[], what: string) => {
    if (given.some((name) => !allowed.includes(name))) throw new UsageError(`${what} no lleva otras opciones`);
  };
  if (args.flags.has("lista")) only(["lista"], "--lista");
  else if (args.values.has("caso")) only(["caso"], "--caso");
  else if (!free) only(["grupo"], "sin --mensaje ni --archivo, el simulador corre los casos fijos y eso");
  else if (args.values.has("grupo")) throw new UsageError("--grupo no va con una conversación a mano");
  if (args.flags.has("lista")) {
    for (const k of CASES) out(`${k.group.padEnd(16)} ${k.name}`);
    out(`\n${CASES.length} casos`);
    return 0;
  }
  const caso = one(args, "caso");
  if (caso !== undefined) return runOne(caso);
  if (free) return runFree(args);
  const grupo = one(args, "grupo");
  const cases = grupo === undefined ? CASES : CASES.filter((k) => k.group === grupo);
  if (cases.length === 0) throw new UsageError(`no hay casos de ese grupo. Grupos: ${[...new Set(CASES.map((k) => k.group))].join(", ")}`);
  return runAll(cases);
}

main().then(
  (failed) => { process.exitCode = failed > 0 ? 1 : 0; },
  (e) => {
    // Un error de uso se explica; cualquier otro se muestra sin el texto de la conversación.
    process.stderr.write(e instanceof UsageError ? `${e.message}\nAyuda: npx tsx scripts/agente-simulador.ts --ayuda\n` : `El simulador falló: ${e instanceof Error ? e.name : "error"}\n`);
    process.exitCode = 2;
  },
);
