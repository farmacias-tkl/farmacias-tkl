import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { loginRedirectFor } from "@/lib/callback-url";
import { prisma } from "@/lib/prisma";
import { knowledgeAccess, knowledgeWritesAllowed } from "@/lib/agent/knowledge/access";
import { promotionOfferText } from "@/lib/agent/knowledge/offer-text";
import { SECTION_NAMES, activePromotions, arDayISO, branchCoverage, contentOf } from "@/lib/agent/knowledge/schema";
import { KnowledgeInvalidError, listKnowledgeVersions, loadCurrentKnowledge } from "@/lib/agent/knowledge/service";
import { SHEETS } from "@/lib/agent/knowledge/workbook";
import KnowledgeImporter from "./KnowledgeImporter";

export const metadata = { title: "Call Center — Conocimiento del agente" };
export const dynamic = "force-dynamic";

// Conocimiento del agente IA: lo que el agente puede usar para responder. Se carga con una
// planilla. Supervisión, Administrador y Dirección; el usuario se vuelve a leer de la base.
export default async function AgentKnowledgePage() {
  const session = await auth();
  const access = await knowledgeAccess(prisma, session?.user?.id);
  if (access.status === 401) redirect(loginRedirectFor("/call-center/agente/conocimiento", !!session?.user));
  if (access.status === 403) redirect("/sin-acceso");

  const now = new Date();
  const versions = await listKnowledgeVersions(prisma);
  const users = await prisma.user.findMany({ where: { id: { in: [...new Set(versions.map((v) => v.createdByUserId))] } }, select: { id: true, name: true } });
  const userName = new Map(users.map((u) => [u.id, u.name]));
  const branches = await prisma.branch.findMany({ select: { id: true, name: true } });
  const branchName = new Map(branches.map((b) => [b.id, b.name]));

  let current: Awaited<ReturnType<typeof loadCurrentKnowledge>> = null;
  let broken = false;
  try { current = await loadCurrentKnowledge(prisma); }
  catch (e) { if (e instanceof KnowledgeInvalidError) broken = true; else throw e; }
  const content = current ? contentOf(current.document) : null;

  return (
    <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6">
      <Link href="/call-center" className="text-xs text-gray-500 hover:text-gray-800">← Volver a conversaciones</Link>
      <h1 className="mt-3 text-xl font-bold text-gray-900">Conocimiento del agente</h1>
      <p className="mt-1 text-sm text-gray-500">
        Lo que el agente puede usar para responder: direcciones, horarios, obras sociales, envíos, promociones. Se carga
        con una planilla. Cada carga confirmada crea una versión nueva; las anteriores no se modifican ni se borran.
      </p>

      {broken && (
        <p className="mt-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          La versión vigente no se puede leer y no se está usando. Avisá a soporte antes de cargar otra.
        </p>
      )}

      <KnowledgeImporter
        currentNumber={broken ? (versions[0]?.number ?? null) : (current?.number ?? null)}
        canWrite={knowledgeWritesAllowed({ VERCEL_ENV: process.env.VERCEL_ENV, DATABASE_URL: process.env.DATABASE_URL })}
        versions={versions.map((v) => ({
          number: v.number, contentHash: v.contentHash, createdAt: formatDay(arDayISO(v.createdAt)),
          createdBy: userName.get(v.createdByUserId) ?? "—", restoredFromNumber: v.restoredFromNumber,
        }))}
      />

      {content && current && (
        <section className="mt-10">
          <h2 className="text-sm font-semibold text-gray-800">Versión vigente: {current.number}</h2>
          <p className="mt-1 text-xs text-gray-500">
            {SHEETS.map((d) => `${d.name}: ${content[d.section].length}`).join(" · ")}
            {" · "}Total: {SECTION_NAMES.reduce((n, s) => n + content[s].length, 0)}
          </p>
          <CoverageTable rows={branchCoverage(content).map((c) => ({ ...c, name: branchName.get(c.branchId) ?? c.branchId }))} />
          <h3 className="mt-6 text-xs font-semibold text-gray-700">Promociones vigentes hoy</h3>
          {activePromotions(content, now).length === 0 ? (
            <p className="mt-1 text-sm text-gray-500">Ninguna.</p>
          ) : (
            <ul className="mt-1 space-y-1 text-sm text-gray-700">
              {activePromotions(content, now).map((p) => (
                <li key={p.id}><span className="text-xs text-gray-400">{p.id} · hasta el {formatDay(p.hasta)}</span><br />{promotionOfferText(p, now)}</li>
              ))}
            </ul>
          )}
        </section>
      )}
    </main>
  );
}

function CoverageTable({ rows }: { rows: Array<{ branchId: string; name: string; direccion: boolean; horarios: string; obrasSociales: boolean; promociones: string; servicios: boolean }> }) {
  if (rows.length === 0) return <p className="mt-3 text-sm text-gray-500">Ninguna sucursal está marcada como que atiende público.</p>;
  const yes = (b: boolean) => (b ? "Sí" : "Falta");
  return (
    <div className="mt-3 overflow-x-auto rounded-lg border border-gray-200 bg-white">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-gray-200 text-xs text-gray-500">
          <tr>{["Sucursal", "Dirección", "Horarios", "Obras sociales", "Promociones", "Servicios"].map((h) => <th key={h} className="px-3 py-2 font-medium">{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.branchId} className="border-b border-gray-100 last:border-0">
              <td className="px-3 py-2">{r.name}</td>
              <td className="px-3 py-2">{yes(r.direccion)}</td>
              <td className="px-3 py-2">{r.horarios === "completo" ? "Sí" : r.horarios === "incompleto" ? "Faltan días" : "Falta"}</td>
              <td className="px-3 py-2">{yes(r.obrasSociales)}</td>
              <td className="px-3 py-2">{r.promociones === "si" ? "Tiene" : r.promociones === "no" ? "No tiene" : "Sin definir"}</td>
              <td className="px-3 py-2">{r.servicios ? "Sí" : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** "2026-03-01" → "01/03/2026". */
function formatDay(dayISO: string): string {
  const [y, m, d] = dayISO.split("-");
  return `${d}/${m}/${y}`;
}
