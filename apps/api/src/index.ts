import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { z } from "zod";
import { pingDb } from "./db/client.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerWorkspaceRoutes } from "./routes/workspaces.js";

/**
 * AgentStore API (M0 skeleton).
 *
 * Honest-by-default: subsystems that are not configured yet (database,
 * model provider, payments, SMTP) report `not_configured` instead of
 * faking success. /readyz fails closed (503) until the database is
 * wired in M1+. Every response carries no internal detail.
 */

const HealthSchema = z.object({
  status: z.enum(["ok", "degraded"]),
  service: z.literal("api"),
  version: z.string(),
});

const MetaSchema = z.object({
  version: z.string(),
  features: z.object({
    database: z.enum(["configured", "not_configured"]),
    modelProvider: z.enum(["configured", "not_configured"]),
    payments: z.enum(["configured", "not_configured"]),
    smtp: z.enum(["configured", "not_configured"]),
  }),
});

export interface ApiConfig {
  databaseConfigured: boolean;
  databaseUrl?: string;
  modelProviderConfigured: boolean;
  paymentsConfigured: boolean;
  smtpConfigured: boolean;
}

/** Env-driven config, validated at the boundary (no hidden globals). */
export function configFromEnv(env: NodeJS.ProcessEnv): ApiConfig {
  const pick = (key: string) => Boolean(env[key]?.trim());
  return {
    databaseConfigured: pick("DATABASE_URL"),
    databaseUrl: env.DATABASE_URL?.trim() || undefined,
    modelProviderConfigured: pick("MODEL_API_KEY"),
    paymentsConfigured: pick("PAYMENT_PROVIDER_KEY"),
    smtpConfigured: pick("SMTP_URL"),
  };
}

export function buildApp(config: ApiConfig): FastifyInstance {
  const app = Fastify({ logger: false });
  app.register(cookie);

  registerAuthRoutes(app, config.databaseUrl);
  registerWorkspaceRoutes(app, config.databaseUrl);

  app.get("/healthz", async () => {
    return HealthSchema.parse({ status: "ok", service: "api", version: "0.1.0-m0" });
  });

  app.get("/readyz", async (_req, reply) => {
    const ready = config.databaseUrl ? await pingDb(config.databaseUrl) : false;
    const body = HealthSchema.parse({
      status: ready ? "ok" : "degraded",
      service: "api",
      version: "0.1.0-m0",
    });
    return reply.status(ready ? 200 : 503).send(body);
  });

  app.get("/v1/meta", async () => {
    const state = (on: boolean) => (on ? "configured" : "not_configured");
    return MetaSchema.parse({
      version: "0.1.0-m0",
      features: {
        database: state(config.databaseConfigured),
        modelProvider: state(config.modelProviderConfigured),
        payments: state(config.paymentsConfigured),
        smtp: state(config.smtpConfigured),
      },
    });
  });

  // Unknown routes: safe generic 404 (no internals leaked).
  app.setNotFoundHandler((_req, reply) => {
    return reply.status(404).send({
      error: { code: "not_found", message: "Not found." },
    });
  });

  return app;
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 8080);
  const host = process.env.HOST ?? "127.0.0.1"; // loopback only (local dev)
  const app = buildApp(configFromEnv(process.env));
  await app.listen({ port, host });
  // Structured single-line startup log (no secrets, no internals).
  console.log(JSON.stringify({ msg: "api listening", host, port, version: "0.1.0-m0" }));
}

const isMain = process.argv[1]?.endsWith("index.ts") || process.argv[1]?.endsWith("index.js");
if (isMain) {
  main().catch((err: unknown) => {
    console.error(JSON.stringify({ msg: "api failed to start", error: String(err).slice(0, 200) }));
    process.exit(1);
  });
}
