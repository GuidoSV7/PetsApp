import { NextRequest, NextResponse } from "next/server";
import { internalApiOrigin } from "@/lib/petsapp-api-origin";

/**
 * Server-side gate for /admin/** (S2): without a session cookie the request
 * never reaches the admin area, and the session's role is verified against
 * the internal API before entry. The client AdminLayout check stays as
 * defense in depth.
 */
const SESSION_COOKIES = ["__Host-petsapp_session", "petsapp_session"] as const;

const ADMIN_ROLES = new Set(["admin", "super_admin"]);

/** A hung internal API must not stall admin navigation. */
const PROFILE_TIMEOUT_MS = 3000;

function leerCookieSesion(req: NextRequest): { nombre: string; valor: string } | null {
  for (const nombre of SESSION_COOKIES) {
    const valor = req.cookies.get(nombre)?.value;
    if (valor) return { nombre, valor };
  }
  return null;
}

export default async function proxy(req: NextRequest): Promise<NextResponse> {
  const cookie = leerCookieSesion(req);
  if (!cookie) {
    return NextResponse.redirect(new URL("/login", req.url));
  }

  const destino = `${internalApiOrigin().replace(/\/$/, "")}/auth/profile`;
  try {
    const res = await fetch(destino, {
      headers: { cookie: `${cookie.nombre}=${cookie.valor}` },
      cache: "no-store",
      signal: AbortSignal.timeout(PROFILE_TIMEOUT_MS),
    });
    if (res.ok) {
      const perfil = (await res.json()) as { role?: string; roles?: string[] };
      const roles = [perfil.role, ...(perfil.roles ?? [])];
      if (roles.some((rol) => rol !== undefined && ADMIN_ROLES.has(rol))) {
        return NextResponse.next();
      }
    }
    return NextResponse.redirect(new URL("/account", req.url));
  } catch (error) {
    // Fail closed (#69): with a session cookie but an unreachable/hung API the
    // admin shell must never be served. The outage is logged server-side and
    // the request is sent to /login; the API's @Roles(ADMIN) enforcement still
    // protects every data path behind the proxy.
    console.warn(
      "[proxy] No se pudo verificar el perfil del admin:",
      error instanceof Error ? error.message : error,
    );
    return NextResponse.redirect(new URL("/login", req.url));
  }
}

export const config = {
  matcher: "/admin/:path*",
};
