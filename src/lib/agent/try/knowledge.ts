/**
 * Página "Agente IA → Probar": el conocimiento vigente, como lo va a leer el agente.
 *
 * Solo lee: la versión vigente del conocimiento y los nombres de las sucursales.
 */
import type { PrismaClient } from "@prisma/client";
import { contentOf, customerBranchNames } from "../knowledge/schema";
import { KnowledgeInvalidError, loadCurrentKnowledge } from "../knowledge/service";
import { knowledgeSource } from "../knowledge/source";
import type { SimKnowledge } from "../sim/runner";

export type TryKnowledge = { ok: true; knowledge: SimKnowledge } | { ok: false; code: "knowledge_invalid" };

/** Sin ninguna versión cargada el agente corre igual, sin conocimiento: deriva, que es lo que haría. */
export async function loadTryKnowledge(prisma: PrismaClient): Promise<TryKnowledge> {
  let current;
  try { current = await loadCurrentKnowledge(prisma); }
  catch (e) { if (e instanceof KnowledgeInvalidError) return { ok: false, code: "knowledge_invalid" }; throw e; }
  // Solo las sucursales activas: el agente toma este mapa como la lista de las que existen.
  const branches = await prisma.branch.findMany({ where: { active: true }, select: { id: true, name: true } });
  const branchNames = Object.fromEntries(branches.map((b) => [b.id, b.name]));
  if (!current) return { ok: true, knowledge: { source: null, branchNames } };
  const content = contentOf(current.document);
  return { ok: true, knowledge: { source: knowledgeSource(content, current.number), branchNames: customerBranchNames(content, branchNames) } };
}
