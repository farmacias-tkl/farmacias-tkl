/**
 * Navegación del Call Center: tres secciones y las subpestañas del agente. PURO.
 *
 * Decide solo QUÉ SE OFRECE a cada usuario, con los mismos permisos que ya protegen cada
 * pantalla (src/lib/permissions.ts). No reemplaza esos controles: cada página y cada ruta de
 * la API vuelven a comprobar el permiso por su cuenta. Una opción sin permiso no aparece.
 *
 * Para sumar una subpestaña del agente (por ejemplo Evaluación) alcanza con una línea en
 * AGENT_TABS. Una sección nueva va en callCenterSections.
 */
import type { UserRole } from "@prisma/client";
import {
  canManageAgentKnowledge, canReviewAgentLeakTest, canTryAgent, canViewAgentOperation, canViewAgentUsage,
  canViewCallCenter, canViewCallCenterMetrics,
} from "../permissions";

export type NavUser = { role: UserRole; callCenterAccess?: boolean | null };

export type SectionKey = "bandeja" | "metricas" | "agente";
export interface NavSection { key: SectionKey; label: string; href: string }

export type AgentTabKey = "conocimiento" | "probar" | "evaluacion" | "prueba-de-fuga" | "consumo" | "operacion";
export interface AgentTab { key: AgentTabKey; label: string; href: string }

const AGENT_BASE = "/call-center/agente";

/** Subpestañas del agente, en el orden en que se muestran, cada una con su permiso. */
const AGENT_TABS: ReadonlyArray<AgentTab & { can: (u: NavUser) => boolean }> = [
  { key: "conocimiento", label: "Conocimiento", href: `${AGENT_BASE}/conocimiento`, can: canManageAgentKnowledge },
  { key: "probar", label: "Probar el agente", href: `${AGENT_BASE}/probar`, can: canTryAgent },
  // La evaluación entra con el mismo permiso que el chat de prueba (src/lib/agent/eval/http.ts).
  { key: "evaluacion", label: "Evaluación", href: `${AGENT_BASE}/evaluacion`, can: canTryAgent },
  { key: "prueba-de-fuga", label: "Prueba de fuga", href: `${AGENT_BASE}/prueba-de-fuga`, can: canReviewAgentLeakTest },
  { key: "consumo", label: "Consumo del modelo", href: `${AGENT_BASE}/consumo`, can: canViewAgentUsage },
  { key: "operacion", label: "Operación", href: `${AGENT_BASE}/operacion`, can: canViewAgentOperation },
];

/** Subpestañas del agente que este usuario puede abrir. */
export function agentTabsFor(u: NavUser | null | undefined): AgentTab[] {
  if (!u) return [];
  return AGENT_TABS.filter((t) => t.can(u)).map(({ key, label, href }) => ({ key, label, href }));
}

/**
 * Secciones de la barra para este usuario. "Agente IA" aparece si puede abrir al menos una
 * subpestaña, y lleva a la primera que puede abrir.
 */
export function callCenterSections(u: NavUser | null | undefined): NavSection[] {
  if (!u || !canViewCallCenter(u)) return [];
  const out: NavSection[] = [{ key: "bandeja", label: "Bandeja", href: "/call-center" }];
  if (canViewCallCenterMetrics(u)) out.push({ key: "metricas", label: "Métricas", href: "/call-center/metricas" });
  const tabs = agentTabsFor(u);
  if (tabs.length > 0) out.push({ key: "agente", label: "Agente IA", href: tabs[0].href });
  return out;
}

const under = (pathname: string, base: string) => pathname === base || pathname.startsWith(`${base}/`);

/** Sección a la que pertenece una ruta. Una conversación (/call-center/<id>) es de la bandeja. */
export function activeSection(pathname: string): SectionKey {
  if (under(pathname, "/call-center/metricas")) return "metricas";
  if (under(pathname, AGENT_BASE)) return "agente";
  return "bandeja";
}

/** Subpestaña del agente a la que pertenece una ruta (también sus pantallas de adentro), o null. */
export function activeAgentTab(pathname: string): AgentTabKey | null {
  return AGENT_TABS.find((t) => under(pathname, t.href))?.key ?? null;
}
