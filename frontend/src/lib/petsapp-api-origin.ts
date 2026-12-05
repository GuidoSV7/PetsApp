/** Prefijo same-origin: el browser no habla TLS con Traefik. */
export const API_PROXY_PREFIX = "/petsapp-api";

export function petsappPublicClientUrl(): string {
  const cruda = process.env.NEXT_PUBLIC_PETSAPP_API_URL?.trim();
  if (!cruda) return API_PROXY_PREFIX;
  const normalizada = cruda.replace(/\/$/, "");
  if (/traefik\.me/i.test(normalizada)) return API_PROXY_PREFIX;
  return normalizada;
}

/** OpenNext no siempre define NETLIFY=true; sin esto el proxy usa el DNS de Docker y Netlify responde 500. */
export function isOnNetlify(): boolean {
  const marcas = [
    process.env.NETLIFY,
    process.env.NETLIFY_DEV,
    process.env.SITE_NAME,
    process.env.URL,
    process.env.DEPLOY_URL,
    process.env.DEPLOY_PRIME_URL,
    process.env.CONTEXT,
  ]
    .filter(Boolean)
    .join(" ");
  if (process.env.NETLIFY === "true" || process.env.NETLIFY === "1") return true;
  return /netlify/i.test(marcas);
}

export function internalApiOrigin(): string {
  const override = process.env.PETSAPP_API_INTERNAL_URL?.trim();
  if (override) return override.replace(/\/$/, "");
  if (process.env.NODE_ENV === "development" && !isOnNetlify()) {
    return "http://127.0.0.1:3001";
  }
  // Fail fast (#66): outside local development there is no safe guess for the
  // internal origin; a missing configuration must be explicit, never a silent
  // host borrowed from another deploy (dokploy/traefik.me).
  throw new Error(
    "[origin] PETSAPP_API_INTERNAL_URL is not configured: outside local " +
      "development the internal API origin must be set explicitly (e.g. " +
      "http://backend:3001). Refusing to fall back to a hardcoded host.",
  );
}

export function buildApiProxyDestination(
  origen: string,
  segmentos: string[],
  search: string,
): string {
  const base = origen.replace(/\/$/, "");
  const path = `/${segmentos.map((s) => encodeURIComponent(s)).join("/")}`;
  const query = search.startsWith("?") || search === "" ? search : `?${search}`;
  return `${base}${path}${query}`;
}

/**
 * Insecure TLS is never silent (S4): only the explicit flag
 * `PETSAPP_API_ALLOW_INSECURE_TLS=true` disables certificate verification,
 * and every use logs a warning. Production uses the http internal origin,
 * so it never needs this.
 */
export function shouldUseInsecureTls(): boolean {
  if (process.env.PETSAPP_API_ALLOW_INSECURE_TLS === "true") {
    console.warn(
      "[proxy] PETSAPP_API_ALLOW_INSECURE_TLS=true: se desactiva la verificación TLS hacia el API interno",
    );
    return true;
  }
  return false;
}
