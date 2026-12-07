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
 *   # "menu:", "agente:" u "operador:" adelante, es de ese autor.
 *   npx tsx scripts/agente-simulador.ts --sucursal suc-inventada-a --mensaje "¿A qué hora cierran hoy?"
 *
 * Opciones de la conversación a mano:
 *   --sucursal <id>          la sucursal de la conversación
 *   --modalidad retiro|envio la modalidad del pedido
 *   --modo off|suggest|reply|extended   (por defecto reply)
 *   --temas a,b,c            temas habilitados para responder (por defecto, todos los que se redactan)
 *   --etiqueta <nombre>      una etiqueta de la conversación (se puede repetir)
 *   --asignada               la conversación está asignada a una persona
 *   --ahora <fecha ISO>      la hora de la simulación
 *   --planilla <archivo>     usar una planilla local en vez del conocimiento inventado
 *   --ver-texto-modelo       mostrar lo que recibió el modelo
 *
 * Sobre --ver-texto-modelo en una conversación a mano: el filtro puede dejar pasar un nombre o
 * una dirección. Por eso hay que pedirlo. No escribas datos reales de clientes.
 *
 * Sobre --planilla: la planilla tiene datos reales del negocio (no de clientes) y se lee en
 * esta PC. Las sucursales se toman de su hoja de direcciones, sin compararlas con la base.
 */
import fs from "node:fs";
import { arDayISO } from "../src/lib/agent/knowledge/schema";
import { knowledgeSource } from "../src/lib/agent/knowledge/source";
import { formatIssue, importWorkbook, workbookBranches } from "../src/lib/agent/knowledge/workbook";
import { CASES, DEFAULT_BASE, KNOWLEDGE } from "../src/lib/agent/sim/cases";
import {
  compare, formatResult, simulate, type SimAuthor, type SimCase, type SimKnowledge, type SimMessage, type SimState,
} from "../src/lib/agent/sim/runner";

const out = (line = "") => process.stdout.write(`${line}\n`);

class UsageError extends Error {}

interface Args { flags: Set<string>; values: Map<string, string[]> }
const FLAGS = ["lista", "asignada", "ver-texto-modelo", "ayuda"];
const OPTIONS = ["caso", "grupo", "mensaje", "sucursal", "modalidad", "modo", "temas", "etiqueta", "ahora", "planilla"];

function parseArgs(argv: string[]): Args {
  const flags = new Set<string>();
  const values = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new UsageError(`no se entiende "${arg}"`);
    const name = arg.slice(2);
    if (FLAGS.includes(name)) { flags.add(name); continue; }
    if (!OPTIONS.includes(name)) throw new UsageError(`opción desconocida: ${arg}`);
    const value = argv[++i];
    if (value === undefined) throw new UsageError(`a ${arg} le falta un valor`);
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
  if (!k) throw new UsageError(`no hay un caso "${name}". Usá --lista para verlos.`);
  out(`caso:       ${k.name} (${k.group})`);
  out(`modelo:     ${k.script ? "guionado" : "por reglas"}`);
  out("mensajes:");
  for (const m of k.messages) out(`  ${m.from}${m.note ? " (nota interna)" : ""}: ${m.text ?? "(sin texto)"}${m.attachment ? ` [adjunto: ${m.attachment}]` : ""}`);
  out();
  const result = await runCase(k);
  for (const line of formatResult(result, { showModelInput: true })) out(line);
  const diffs = compare(k.expect, result);
  out();
  out(diffs.length === 0 ? "Coincide con lo esperado." : "NO coincide con lo esperado:");
  for (const diff of diffs) out(`  ${diff}`);
  return diffs.length;
}

function loadWorkbook(file: string, now: Date): SimKnowledge {
  let bytes: Uint8Array;
  try { bytes = fs.readFileSync(file); } catch { throw new UsageError(`no se pudo leer la planilla ${file}`); }
  const branches = workbookBranches(bytes);
  if (!branches || branches.length === 0) throw new UsageError("la planilla no tiene la hoja de direcciones con las sucursales");
  const imported = importWorkbook(bytes, { branches, today: arDayISO(now) });
  if (!imported.ok) {
    throw new UsageError([`la planilla tiene ${imported.totalIssues} errores:`, ...imported.issues.slice(0, 20).map((i) => `  ${formatIssue(i)}`)].join("\n"));
  }
  return { source: knowledgeSource(imported.content, 0), branchNames: Object.fromEntries(branches.map((b) => [b.id, b.name])) };
}

const AUTHORS: Record<string, SimAuthor> = { "menu:": "menu", "agente:": "agente", "operador:": "operador", "cliente:": "cliente" };

async function runFree(args: Args): Promise<number> {
  const texts = args.values.get("mensaje") ?? [];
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
    throw new UsageError(`no hay una sucursal "${sucursal}". Las que hay: ${Object.keys(knowledge.branchNames).join(", ")}`);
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

  out(`conocimiento: ${planilla !== undefined ? "la planilla indicada" : "inventado (el de las pruebas)"}`);
  out(`sucursal:     ${sucursal ?? "sin definir"}   modalidad: ${modalidad ?? "sin definir"}   modo: ${modo}`);
  out("modelo:       por reglas (no es el modelo real)");
  out();
  const result = await simulate({ messages, state }, knowledge, { base });
  for (const line of formatResult(result, { showModelInput: args.flags.has("ver-texto-modelo") })) out(line);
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
  if (args.flags.has("lista")) {
    for (const k of CASES) out(`${k.group.padEnd(16)} ${k.name}`);
    out(`\n${CASES.length} casos`);
    return 0;
  }
  const caso = one(args, "caso");
  if (caso !== undefined) return runOne(caso);
  if (args.values.has("mensaje")) return runFree(args);
  const grupo = one(args, "grupo");
  const cases = grupo === undefined ? CASES : CASES.filter((k) => k.group === grupo);
  if (cases.length === 0) throw new UsageError(`no hay casos del grupo "${grupo}". Grupos: ${[...new Set(CASES.map((k) => k.group))].join(", ")}`);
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
