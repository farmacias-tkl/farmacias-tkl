import { auth } from "@/lib/auth";
import { agentTabsFor } from "@/lib/call-center/nav";
import AgentTabs from "./AgentTabs";

// Sección "Agente IA": las subpestañas arriba de cada pantalla del agente. Solo se ofrecen
// las que el usuario puede abrir; cada pantalla vuelve a leer al usuario de la base.
export default async function AgentLayout({ children }: { children: React.ReactNode }) {
  const session = await auth();
  return (
    <>
      <div className="mx-auto max-w-5xl px-4 pt-4 sm:px-6">
        <AgentTabs tabs={agentTabsFor(session?.user)} />
      </div>
      {children}
    </>
  );
}
