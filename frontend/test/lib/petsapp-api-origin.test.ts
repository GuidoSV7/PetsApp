import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildApiProxyDestination,
  shouldUseInsecureTls,
  internalApiOrigin,
  petsappPublicClientUrl,
} from "@/lib/petsapp-api-origin";

describe("petsappPublicClientUrl", () => {
  afterEach(() => {
    delete process.env.NEXT_PUBLIC_PETSAPP_API_URL;
  });

  it("usa el proxy same-origin si no hay env", () => {
    expect(petsappPublicClientUrl()).toBe("/petsapp-api");
  });

  it("no manda el browser a un host traefik.me (certificado default)", () => {
    process.env.NEXT_PUBLIC_PETSAPP_API_URL =
      "https://app-hack-bluetooth-monitor-38vpk4-c29fd3-187-127-17-128.traefik.me";
    expect(petsappPublicClientUrl()).toBe("/petsapp-api");
  });

  it("respeta localhost para desarrollo", () => {
    process.env.NEXT_PUBLIC_PETSAPP_API_URL = "http://localhost:3001/";
    expect(petsappPublicClientUrl()).toBe("http://localhost:3001");
  });
});

describe("internalApiOrigin", () => {
  const NODE_ENV_ORIGINAL = process.env.NODE_ENV;

  afterEach(() => {
    delete process.env.PETSAPP_API_INTERNAL_URL;
    delete process.env.NETLIFY;
    delete process.env.URL;
    delete process.env.SITE_NAME;
    delete process.env.DEPLOY_URL;
    delete process.env.DEPLOY_PRIME_URL;
    delete process.env.CONTEXT;
    if (NODE_ENV_ORIGINAL === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = NODE_ENV_ORIGINAL;
    }
  });

  it("prioriza PETSAPP_API_INTERNAL_URL (override explícito)", () => {
    process.env.PETSAPP_API_INTERNAL_URL = "http://backend:3001/";
    process.env.NODE_ENV = "production";
    expect(internalApiOrigin()).toBe("http://backend:3001");
  });

  it("en desarrollo local (no Netlify) usa 127.0.0.1:3001", () => {
    process.env.NODE_ENV = "development";
    expect(internalApiOrigin()).toBe("http://127.0.0.1:3001");
  });

  it("fuera de desarrollo local falla rápido sin PETSAPP_API_INTERNAL_URL (#66)", () => {
    process.env.NODE_ENV = "production";
    expect(() => internalApiOrigin()).toThrow(/PETSAPP_API_INTERNAL_URL/);
  });

  it("en Netlify sin PETSAPP_API_INTERNAL_URL falla rápido (sin host dokploy/traefik.me)", () => {
    process.env.NODE_ENV = "production";
    process.env.NETLIFY = "true";
    expect(() => internalApiOrigin()).toThrow(/PETSAPP_API_INTERNAL_URL/);
  });

  it("en desarrollo pero en Netlify falla rápido (la dev-local no cruza a Netlify)", () => {
    process.env.NODE_ENV = "development";
    process.env.URL = "https://petsappbol.netlify.app";
    expect(() => internalApiOrigin()).toThrow(/PETSAPP_API_INTERNAL_URL/);
  });
});

describe("buildApiProxyDestination", () => {
  it("concatena ruta y query", () => {
    expect(
      buildApiProxyDestination("https://api.example", ["auth", "login"], "?x=1"),
    ).toBe("https://api.example/auth/login?x=1");
  });
});

describe("shouldUseInsecureTls (S4)", () => {
  afterEach(() => {
    delete process.env.PETSAPP_API_ALLOW_INSECURE_TLS;
    vi.restoreAllMocks();
  });

  it("nunca desactiva la verificación TLS por defecto (ni siquiera en traefik.me)", () => {
    delete process.env.PETSAPP_API_ALLOW_INSECURE_TLS;
    expect(shouldUseInsecureTls()).toBe(false);
  });

  it("solo acepta el flag explícito PETSAPP_API_ALLOW_INSECURE_TLS=true y lo registra", () => {
    process.env.PETSAPP_API_ALLOW_INSECURE_TLS = "true";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(shouldUseInsecureTls()).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("PETSAPP_API_ALLOW_INSECURE_TLS"));
  });

  it.each(["1", "yes", "TRUE", ""])("rechaza el valor %s", (valor) => {
    process.env.PETSAPP_API_ALLOW_INSECURE_TLS = valor;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(shouldUseInsecureTls()).toBe(false);
  });
});
