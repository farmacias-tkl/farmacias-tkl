import { auth } from "@/lib/auth";
import { canViewExecutive, canViewCallCenter, routeDecision } from "@/lib/permissions";
import { afterLoginTarget, cleanLoginSearch, pathToReturn, searchWithoutSession, slashlessTarget } from "@/lib/callback-url";
import { NextResponse } from "next/server";
import type { NextFetchEvent, NextRequest } from "next/server";

const NON_OWNER_MAX_AGE_SEC = 8 * 60 * 60; // 8h

/** Al login, con vuelta a lo que se pidió. El buscador de la bandeja se contesta aparte (callback-url.ts). */
function toLogin(req: NextRequest, expired: boolean): NextResponse {
  const { pathname, search } = req.nextUrl;
  const asSearch = searchWithoutSession(pathname, req.headers.get("content-type"));
  if (asSearch === 401) return NextResponse.json({ error: "No autenticado" }, { status: 401 });
  const url = new URL("/login", req.url);
  url.searchParams.set("callbackUrl", asSearch === "login" ? "/call-center" : pathToReturn(pathname, search));
  if (expired) url.searchParams.set("expired", "1");
  // 303: el navegador pide el login con GET, sin volver a mandar el cuerpo.
  return NextResponse.redirect(url, asSearch === "login" ? 303 : undefined);
}

const withSession = auth((req: NextRequest & { auth: any }) => {
  const { pathname } = req.nextUrl;
  const session = req.auth;
  const host = req.headers.get("host") ?? "";
  const isDashboardHost = host.startsWith("dashboard.");

  // Rutas públicas / de auth
  // /api/sync/* tiene su propia autenticación con Authorization: Bearer (no usa session)
  //
  // EXCEPCIÓN WEBHOOK EMOZION (4B): el webhook lo llama Emozion SIN sesión; su auth es el
  // secreto en la URL, validado en el handler. La excepción es ULTRA acotada: matchea SOLO
  // "/api/call-center/emozion/webhook/<secret>" (con la barra final). NO abre rutas vecinas:
  //   - /api/call-center/conversations/*  → SIGUE gateado por canViewCallCenter (abajo)
  //   - /api/call-center/operators        → SIGUE gateado
  //   - /api/call-center/emozion/<otra>   → NO matchea (requiere "/webhook/")
  //   - /api/call-center/emozion/webhook  (sin barra/secret) → NO matchea
  // Va ANTES del redirect-a-login por no-sesión y del gate; si no, el webhook comería 307.
  if (pathname.startsWith("/api/auth") || pathname.startsWith("/_next") ||
      pathname.startsWith("/api/sync") ||
      pathname.startsWith("/api/call-center/emozion/webhook/") ||
      pathname === "/login" || pathname === "/cambiar-password" || pathname === "/sin-acceso") {
    if (pathname === "/login" && session?.user) {
      // Con la sesión viva no se muestra el login. Si traía adónde volver (una ruta interna),
      // va ahí: es el caso del enlace directo que rebotó por inactividad. Sin eso, el destino
      // de siempre. En el host ejecutivo todo lo que no es /executive vuelve a /executive.
      const isOwner = session.user.role === "OWNER";
      return NextResponse.redirect(new URL(
        isDashboardHost ? "/executive" : afterLoginTarget(req.nextUrl.searchParams.get("callbackUrl"), isOwner),
        req.url,
      ));
    }
    if (pathname === "/login") {
      const clean = cleanLoginSearch(req.nextUrl.search);
      if (clean !== null) return NextResponse.redirect(new URL(`/login${clean}`, req.url));
    }
    return NextResponse.next();
  }

  if (!session?.user) return toLogin(req, false);

  const { role } = session.user;

  // Expiración diferenciada via iat del token: no-OWNER → 8h
  const iat = (session as any).iat as number | undefined;
  if (role !== "OWNER" && typeof iat === "number") {
    const ageSec = Math.floor(Date.now() / 1000) - iat;
    if (ageSec > NON_OWNER_MAX_AGE_SEC) return toLogin(req, true);
  }

  // Host routing ejecutivo — solo en producción (dashboard.*), localhost queda operativo
  if (isDashboardHost) {
    if (!canViewExecutive(session.user)) {
      return NextResponse.redirect(new URL("/sin-acceso", req.url));
    }
    if (pathname === "/") {
      return NextResponse.redirect(new URL("/executive", req.url));
    }
    const execAllowed = pathname.startsWith("/executive") ||
                        pathname.startsWith("/api/dashboard") ||
                        pathname.startsWith("/api/sync");
    if (!execAllowed) {
      return NextResponse.redirect(new URL("/executive", req.url));
    }
    const res = NextResponse.next();
    res.headers.set("x-host-type", "executive");
    return res;
  }

  // Host operativo (app.* o localhost)
  // /executive + /api/dashboard: gate único via canViewExecutive (rol OWNER o
  // flag executiveAccess). No usar canAccessRoute aquí — esa funcion chequea
  // solo por rol y no honra el flag, lo que generaba inconsistencia con la
  // branch dashboardHost (que ya usa canViewExecutive).
  if (pathname.startsWith("/executive") || pathname.startsWith("/api/dashboard")) {
    if (!canViewExecutive(session.user)) {
      if (pathname.startsWith("/api/")) {
        return NextResponse.json({ error: "Sin permisos" }, { status: 403 });
      }
      return NextResponse.redirect(new URL("/sin-acceso", req.url));
    }
    return NextResponse.next();
  }

  // Call Center: gate único via canViewCallCenter (jerarquía OWNER/ADMIN/SUPERVISOR
  // + flag callCenterAccess). No usar canAccessRoute — no honra la jerarquía+flag.
  if (pathname.startsWith("/call-center") || pathname.startsWith("/api/call-center")) {
    if (!canViewCallCenter(session.user)) {
      if (pathname.startsWith("/api/")) {
        return NextResponse.json({ error: "Sin permisos" }, { status: 403 });
      }
      return NextResponse.redirect(new URL("/sin-acceso", req.url));
    }
    return NextResponse.next();
  }

  const decision = routeDecision(role, pathname);
  if (decision === "forbidden") {
    return NextResponse.json({ error: "Sin permisos" }, { status: 403 });
  }
  if (decision === "redirect") {
    const url = new URL("/dashboard", req.url);
    url.searchParams.set("error", "unauthorized");
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
});

/**
 * `/x/` → `/x`, como hacía Next (next.config.js), sin lo buscado (callback-url.ts, slashlessTarget). Va
 * antes que la sesión, también que el webhook: sobre el pedido original, con su dominio y su método (308).
 */
export default function middleware(req: NextRequest, ev: NextFetchEvent) {
  const target = slashlessTarget(req.nextUrl.pathname, req.nextUrl.search);
  if (target !== null) return NextResponse.redirect(new URL(target, req.url), 308);
  return (withSession as unknown as (r: NextRequest, e: NextFetchEvent) => ReturnType<typeof NextResponse.next>)(req, ev);
}

export const config = {
  // Archivos de public/ afuera: sin sesión o sin permiso caían en un redirect, y
  // el manifest y los íconos renderizaban el dashboard entero en cada carga.
  matcher: ["/((?!_next/static|_next/image|public|favicon.ico|manifest.json|.*\\.(?:png|jpg|jpeg|svg|webp|ico)$).*)"],
};
