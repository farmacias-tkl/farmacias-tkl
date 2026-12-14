import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import { canViewCallCenter, canSeePlatformLinkFromCallCenter, PLATFORM_HOME_ROUTE } from "@/lib/permissions";
import { callCenterSections } from "@/lib/call-center/nav";
import CallCenterNav from "./CallCenterNav";

export const metadata = {
  title: "Call Center — Farmacias TKL",
  robots: "noindex, nofollow",
};

export default async function CallCenterLayout({ children }: { children: React.ReactNode }) {
  const session = await auth();
  if (!session?.user) redirect("/login");
  if (!canViewCallCenter(session.user)) redirect("/sin-acceso");

  // Dominio separado con layout propio (espeja el Ejecutivo). El root layout ya
  // provee <html>/<body>; acá el wrapper de identidad y la barra fija de secciones.
  // La barra solo ofrece lo que el usuario puede abrir; cada pantalla vuelve a comprobar
  // su permiso. Todo el contenido va debajo, a todo el ancho: cada pantalla decide el suyo.
  return (
    <div style={{ minHeight: "100vh", backgroundColor: "#F4F5F7", fontFamily: "system-ui, -apple-system, sans-serif" }}>
      <CallCenterNav
        sections={callCenterSections(session.user)}
        platformHref={canSeePlatformLinkFromCallCenter(session.user) ? PLATFORM_HOME_ROUTE : null}
      />
      {children}
    </div>
  );
}
