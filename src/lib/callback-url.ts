/**
 * Adónde volver después de iniciar sesión. PURO: lo usan el middleware, la pantalla de login
 * y las páginas que mandan al login.
 *
 * `callbackUrl` viaja en la URL y lo puede escribir cualquiera: solo se acepta una ruta de
 * esta misma aplicación. Cualquier otra cosa (otro sitio, "//otro.sitio", una ruta de la API,
 * el propio login) se descarta y el destino es el de siempre.
 */

const BASE = "http://interno.invalid";
const MAX_LENGTH = 2048;
/** Rutas a las que no tiene sentido volver: son del inicio de sesión o no son una pantalla. */
const NOT_A_DESTINATION = ["/login", "/cambiar-password", "/sin-acceso", "/api", "/_next"];

/** `callbackUrl` → ruta interna (con su consulta) o null si no es una ruta interna válida. */
export function internalCallbackUrl(value: string | null | undefined): string | null {
  if (!value || value.length > MAX_LENGTH) return null;
  // Una sola barra al principio; sin barras invertidas ni caracteres de control, que algunos
  // navegadores leen como "//" o cortan.
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return null;
  let url: URL;
  try { url = new URL(value, BASE); } catch { return null; }
  if (url.origin !== BASE) return null;
  if (NOT_A_DESTINATION.some((p) => url.pathname === p || url.pathname.startsWith(`${p}/`))) return null;
  // Lo que se devuelve es la ruta YA normalizada, y quien la recibe la vuelve a resolver contra
  // su propia URL. Al normalizar, "/.//otro.sitio" queda en "//otro.sitio", que resuelto de
  // nuevo es otro sitio: la ruta normalizada tiene que seguir siendo interna.
  const path = `${url.pathname}${url.search}`;
  if (path.startsWith("//")) return null;
  try { if (new URL(path, BASE).origin !== BASE) return null; } catch { return null; }
  return path;
}

/**
 * La ruta a la que se vuelve después de entrar, a partir de la que se pidió. Un enlace viejo de la
 * bandeja traía lo buscado a la vista (`q`: el nombre o el teléfono de un cliente): no se copia a otra
 * dirección. Se vuelve a la bandeja con los demás filtros.
 */
export function pathToReturn(pathname: string, search: string): string {
  if (pathname.replace(/\/+$/, "") !== "/call-center") return pathname + search;
  const params = new URLSearchParams(search);
  if (!params.has("q")) return pathname + search;
  params.delete("q");
  const rest = params.toString();
  return rest ? `${pathname}?${rest}` : pathname;
}

/**
 * La consulta de la pantalla del login, sin lo buscado en la vuelta, y sin la vuelta si no es una ruta
 * interna válida. `null`: no hace falta cambiarla.
 * Se aplica antes de mostrarla: si no, la dirección del login, y lo que el inicio de sesión manda con
 * ella, llevan el nombre o el teléfono.
 */
export function cleanLoginSearch(search: string): string | null {
  const params = new URLSearchParams(search);
  if (!params.has("callbackUrl")) return null;
  const path = internalCallbackUrl(params.get("callbackUrl"));
  // Una vuelta que no se acepta no sirve para nada y puede traer cualquier cosa: se saca.
  if (path === null || params.getAll("callbackUrl").length > 1) {
    params.delete("callbackUrl");
    const rest = params.toString();
    return rest ? `?${rest}` : "";
  }
  const url = new URL(path, "http://interno.invalid");
  const clean = pathToReturn(url.pathname, url.search);
  if (clean === path) return null;
  params.set("callbackUrl", clean);
  return `?${params.toString()}`;
}

/**
 * Adónde va una ruta con barra final, sin ella (lo que hacía Next). La bandeja sin lo buscado; el
 * login sin una vuelta con lo buscado o inválida. `null`: no termina en barra, o es la raíz.
 */
export function slashlessTarget(pathname: string, search: string): string | null {
  if (pathname === "/" || !pathname.endsWith("/")) return null;
  const bare = pathname.replace(/\/+$/, "") || "/";
  if (bare === "/login") return `/login${cleanLoginSearch(search) ?? search}`;
  return pathToReturn(bare, search);
}

/** El buscador de la bandeja: recibe un POST con lo buscado en el cuerpo. */
const SEARCH_PATH = "/api/call-center/search";
/**
 * Sin sesión, qué se le contesta al buscador. No el redirect de siempre: conserva el método, y el
 * navegador volvería a mandar lo buscado, ahora al login. Al buscador, 401; al formulario sin
 * JavaScript, al login con vuelta a la bandeja (`"login"`). `null`: no es el buscador.
 */
export function searchWithoutSession(pathname: string, contentType: string | null): 401 | "login" | null {
  if (pathname !== SEARCH_PATH) return null;
  return (contentType ?? "").startsWith("application/x-www-form-urlencoded") ? "login" : 401;
}

/** Enlace al login que vuelve a `path` después de entrar. */
export function loginHref(path: string): string {
  return `/login?${new URLSearchParams({ callbackUrl: path }).toString()}`;
}

/**
 * Destino después de entrar. Con una ruta interna pedida, esa, sin lo buscado en la bandeja (pathToReturn). Sin ella, el de siempre:
 * Dirección al dashboard ejecutivo y el resto a la plataforma.
 */
export function afterLoginTarget(callbackUrl: string | null | undefined, isOwner: boolean): string {
  const path = internalCallbackUrl(callbackUrl);
  if (path === null) return isOwner ? "/executive" : "/dashboard";
  // Un enlace al login armado antes de cerrar la búsqueda puede traer lo buscado en la vuelta: tampoco se pide con eso.
  const url = new URL(path, "http://interno.invalid");
  return pathToReturn(url.pathname, url.search);
}

/**
 * Adónde manda una página cuando la base dice que el usuario no puede seguir (401).
 *
 * Sin sesión, al login con vuelta a la página. Con sesión (el usuario fue dado de baja o ya
 * no existe, y su sesión sigue abierta) NO se pide la vuelta: el login lo devolvería a esta
 * misma página, que lo volvería a rechazar, sin fin.
 */
export function loginRedirectFor(path: string, hasSession: boolean): string {
  return hasSession ? "/login" : loginHref(path);
}
