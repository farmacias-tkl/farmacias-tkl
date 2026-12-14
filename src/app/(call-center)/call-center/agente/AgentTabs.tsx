"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { activeAgentTab, type AgentTab } from "@/lib/call-center/nav";

// Subpestañas de "Agente IA". Llegan ya filtradas por permiso desde el layout (servidor).
export default function AgentTabs({ tabs }: { tabs: AgentTab[] }) {
  const current = activeAgentTab(usePathname());
  if (tabs.length === 0) return null;
  return (
    <nav aria-label="Pantallas del agente IA" className="flex gap-1 overflow-x-auto border-b border-gray-200">
      {tabs.map((t) => {
        const active = t.key === current;
        return (
          <Link
            key={t.key}
            href={t.href}
            aria-current={active ? "page" : undefined}
            className={`-mb-px inline-flex h-11 shrink-0 items-center border-b-2 px-3 text-sm font-medium ${
              active ? "border-violet-600 text-violet-700" : "border-transparent text-gray-600 hover:text-gray-800"
            }`}
          >
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
