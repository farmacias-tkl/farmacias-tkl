"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { BarChart3, Inbox, LayoutDashboard, Sparkles } from "lucide-react";
import { activeSection, type NavSection, type SectionKey } from "@/lib/call-center/nav";

const ICON: Record<SectionKey, typeof Inbox> = { bandeja: Inbox, metricas: BarChart3, agente: Sparkles };

// Barra fija del Call Center: "Volver a la plataforma" a la izquierda y las secciones que el
// usuario puede abrir, con la actual marcada. Las secciones llegan ya filtradas por permiso
// desde el layout (servidor); acá solo se marca cuál está abierta.
export default function CallCenterNav({ sections, platformHref }: { sections: NavSection[]; platformHref: string | null }) {
  const current = activeSection(usePathname());
  return (
    <header className="sticky top-0 z-30 border-b border-gray-200 bg-white">
      <div className="flex h-14 items-stretch gap-1 px-2 sm:gap-2 sm:px-4 lg:px-6">
        {platformHref && (
          <Link
            href={platformHref}
            title="Volver a la plataforma"
            aria-label="Volver a la plataforma"
            className="my-auto inline-flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-semibold text-[#1E2D5A] transition-colors hover:bg-[#1E2D5A] hover:text-white"
          >
            <LayoutDashboard className="h-4 w-4 shrink-0" />
            <span className="hidden md:inline">Volver a la plataforma</span>
          </Link>
        )}
        {platformHref && <span aria-hidden className="my-3 w-px shrink-0 bg-gray-200" />}
        <nav aria-label="Secciones del Call Center" className="flex min-w-0 flex-1 items-stretch gap-1 overflow-x-auto">
          {sections.map((s) => {
            const active = s.key === current;
            const Icon = ICON[s.key];
            return (
              <Link
                key={s.key}
                href={s.href}
                aria-current={active ? "page" : undefined}
                className={`inline-flex shrink-0 items-center gap-1.5 border-b-2 px-3 text-sm font-semibold transition-colors ${
                  active ? "border-[#1E2D5A] text-[#1E2D5A]" : "border-transparent text-gray-600 hover:text-gray-900"
                }`}
              >
                {/* Violeta = IA, siempre junto al nombre de la sección. */}
                <Icon className={`h-4 w-4 shrink-0 ${s.key === "agente" ? "text-violet-600" : ""}`} />
                <span>{s.label}</span>
              </Link>
            );
          })}
        </nav>
      </div>
    </header>
  );
}
