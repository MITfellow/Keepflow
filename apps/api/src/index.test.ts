import { describe, expect, it } from "vitest";
import { buildApp, configFromEnv } from "./index";

const UNCONFIGURED = {
  databaseConfigured: false,
  modelProviderConfigured: false,
  paymentsConfigured: false,
  smtpConfigured: false,
  corsOrigins: [],
};

describe("health endpoints (M0 skeleton)", () => {
  it("GET /healthz is ok", async () => {
    const app = buildApp(UNCONFIGURED);
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "ok", service: "api" });
    await app.close();
  });

  it("GET /readyz fails closed (503) until the database is configured", async () => {
    const app = buildApp(UNCONFIGURED);
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ status: "degraded" });
    await app.close();
  });

  it("GET /v1/meta reports honest not_configured states", async () => {
    const app = buildApp(UNCONFIGURED);
    const res = await app.inject({ method: "GET", url: "/v1/meta" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { features: Record<string, string> };
    expect(body.features.database).toBe("not_configured");
    expect(body.features.modelProvider).toBe("not_configured");
    expect(body.features.payments).toBe("not_configured");
    await app.close();
  });

  it("unknown routes return a safe generic 404", async () => {
    const app = buildApp(UNCONFIGURED);
    const res = await app.inject({ method: "GET", url: "/v1/does-not-exist" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: "not_found" } });
    await app.close();
  });
});

describe("configFromEnv", () => {
  it("reads only presence (never values) into booleans", () => {
    const cfg = configFromEnv({ DATABASE_URL: "postgres://x", MODEL_API_KEY: "" });
    expect(cfg.databaseConfigured).toBe(true);
    expect(cfg.modelProviderConfigured).toBe(false);
  });

  it("default CORS origins cover every local app origin (storefront + portals)", () => {
    const cfg = configFromEnv({});
    for (const origin of [
      "http://127.0.0.1:3100",
      "http://localhost:3100",
      "http://127.0.0.1:3300",
      "http://localhost:3300",
      "http://127.0.0.1:3301",
      "http://localhost:3301",
    ]) {
      expect(cfg.corsOrigins).toContain(origin);
    }
  });
});
