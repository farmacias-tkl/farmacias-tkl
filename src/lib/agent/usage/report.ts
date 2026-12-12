/**
 * Resumen del consumo del modelo: el mes y el mes anterior, por modelo y por función, y el
 * costo promedio por conversación. Sale de la tabla `AgentModelCall`; no lee ningún texto.
 */
import type { PrismaClient } from "@prisma/client";

const AR_OFFSET_MS = 3 * 60 * 60 * 1000;

/** El mes calendario de Argentina (UTC−3) que contiene `now`, y dónde empieza el anterior. */
export function monthRange(now: Date): { from: Date; to: Date; previousFrom: Date } {
  const local = new Date(now.getTime() - AR_OFFSET_MS);
  const start = (monthOffset: number) => new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + monthOffset, 1) + AR_OFFSET_MS);
  return { from: start(0), to: start(1), previousFrom: start(-1) };
}

export interface UsageGroup {
  model: string;
  task: string;
  calls: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costMicroUsd: number;
  /** Llamadas sin costo estimado: el modelo no tenía precio cargado. */
  unpricedCalls: number;
}

export type UsageTotals = Omit<UsageGroup, "model" | "task">;
export interface UsageRow extends UsageTotals { key: string }

export interface UsageSummary {
  total: UsageTotals;
  byModel: UsageRow[];
  byTask: UsageRow[];
  /** Conversaciones con al menos una llamada. */
  conversations: number;
  /** Costo de las llamadas hechas por una conversación, dividido por esas conversaciones. `null` si no hubo ninguna. */
  averagePerConversationMicroUsd: number | null;
}

const ZERO: UsageTotals = { calls: 0, errors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costMicroUsd: 0, unpricedCalls: 0 };
const FIELDS = Object.keys(ZERO) as (keyof UsageTotals)[];
const add = (a: UsageTotals, b: UsageTotals): UsageTotals => Object.fromEntries(FIELDS.map((f) => [f, a[f] + b[f]])) as unknown as UsageTotals;

function by(groups: readonly UsageGroup[], key: "model" | "task"): UsageRow[] {
  const rows = new Map<string, UsageTotals>();
  for (const g of groups) rows.set(g[key], add(rows.get(g[key]) ?? ZERO, g));
  // Lo que más cuesta, primero.
  return [...rows].map(([k, totals]) => ({ key: k, ...totals })).sort((a, b) => b.costMicroUsd - a.costMicroUsd || b.calls - a.calls || (a.key < b.key ? -1 : 1));
}

export function summarizeUsage(groups: readonly UsageGroup[], perConversation: { conversations: number; costMicroUsd: number }): UsageSummary {
  return {
    total: groups.reduce<UsageTotals>(add, ZERO),
    byModel: by(groups, "model"),
    byTask: by(groups, "task"),
    conversations: perConversation.conversations,
    averagePerConversationMicroUsd: perConversation.conversations > 0 ? Math.round(perConversation.costMicroUsd / perConversation.conversations) : null,
  };
}

/**
 * Cuánto del período fue de la página Probar: llamadas marcadas "probar". Va aparte del resumen
 * porque usa la columna de la marca, que se agregó después: si todavía no existe, quien llama
 * muestra el resumen sin este dato.
 */
export async function loadTryUsage(prisma: PrismaClient, from: Date, to: Date): Promise<{ calls: number; costMicroUsd: number }> {
  const r = await prisma.agentModelCall.aggregate({ where: { createdAt: { gte: from, lt: to }, source: "probar" }, _count: { _all: true }, _sum: { costMicroUsd: true } });
  return { calls: r._count._all, costMicroUsd: r._sum.costMicroUsd ?? 0 };
}

/** El resumen de un período, leído de la base. Tres consultas de totales: no trae filas sueltas. */
export async function loadUsageSummary(prisma: PrismaClient, from: Date, to: Date): Promise<UsageSummary> {
  const where = { createdAt: { gte: from, lt: to } };
  const sums = { inputTokens: true, outputTokens: true, cacheReadTokens: true, cacheWriteTokens: true, costMicroUsd: true } as const;
  const [groups, unpriced, conversations] = await Promise.all([
    prisma.agentModelCall.groupBy({ by: ["model", "task", "result"], where, _count: { _all: true }, _sum: sums }),
    prisma.agentModelCall.groupBy({ by: ["model", "task"], where: { ...where, costMicroUsd: null }, _count: { _all: true } }),
    prisma.agentModelCall.groupBy({ by: ["conversationId"], where: { ...where, conversationId: { not: null } }, _sum: { costMicroUsd: true } }),
  ]);
  const merged = new Map<string, UsageGroup>();
  for (const g of groups) {
    const key = `${g.model}\u0000${g.task}`;
    const row = merged.get(key) ?? { model: g.model, task: g.task, ...ZERO };
    merged.set(key, {
      ...row, ...add(row, {
        calls: g._count._all, errors: g.result === "ok" ? 0 : g._count._all,
        inputTokens: g._sum.inputTokens ?? 0, outputTokens: g._sum.outputTokens ?? 0, cacheReadTokens: g._sum.cacheReadTokens ?? 0,
        cacheWriteTokens: g._sum.cacheWriteTokens ?? 0, costMicroUsd: g._sum.costMicroUsd ?? 0, unpricedCalls: 0,
      }),
    });
  }
  for (const u of unpriced) {
    const row = merged.get(`${u.model}\u0000${u.task}`);
    if (row) row.unpricedCalls = u._count._all;
  }
  return summarizeUsage([...merged.values()], {
    conversations: conversations.length,
    costMicroUsd: conversations.reduce((sum, c) => sum + (c._sum.costMicroUsd ?? 0), 0),
  });
}
