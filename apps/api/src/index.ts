import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import { z } from "zod";
import { pingDb } from "./db/client.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerCatalogRoutes } from "./routes/catalog.js";
import { registerSearchRoutes } from "./routes/search.js";
import { registerKernelRoutes } from "./routes/kernel.js";
import { registerGatewayRoutes } from "./routes/gateway.js";
import { registerRunRoutes } from "./routes/runs.js";
import { registerWorkspaceRoutes } from "./routes/workspaces.js";
import { errorResponses, jsonSchema } from "./openapi.js";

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
  modelApiKey?: string;
  modelBaseUrl?: string;
  modelName?: string;
  paymentsConfigured: boolean;
  smtpConfigured: boolean;
  corsOrigins: string[];
}

/** Env-driven config, validated at the boundary (no hidden globals). */
export function configFromEnv(env: NodeJS.ProcessEnv): ApiConfig {
  const pick = (key: string) => Boolean(env[key]?.trim());
  // CORS: explicit allowlist only (credentials are used for sessions);
  // a wildcard is refused and falls back to local-dev origins.
  const defaults = ["http://127.0.0.1:3100", "http://localhost:3100"];
  const parsed = (env.CORS_ORIGIN ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== "*");
  return {
    databaseConfigured: pick("DATABASE_URL"),
    databaseUrl: env.DATABASE_URL?.trim() || undefined,
    modelProviderConfigured: pick("MODEL_API_KEY"),
    modelApiKey: env.MODEL_API_KEY?.trim() || undefined,
    modelBaseUrl: env.MODEL_BASE_URL?.trim() || undefined,
    modelName: env.MODEL_NAME?.trim() || undefined,
    paymentsConfigured: pick("PAYMENT_PROVIDER_KEY"),
    smtpConfigured: pick("SMTP_URL"),
    corsOrigins: parsed.length > 0 ? parsed : defaults,
  };
}

export function buildApp(config: ApiConfig): FastifyInstance {
  const app = Fastify({ logger: false });
  app.register(cookie);
  app.register(cors, { origin: config.corsOrigins, credentials: true });
  // OpenAPI spec is generated from route schemas (M0 pipeline);
  // served at /openapi.json, written to docs/ by `openapi:generate`.
  app.register(swagger, {
    openapi: {
      info: {
        title: "AgentStore API",
        description:
          "Versioned JSON API. Errors always look like { error: { code, message } }. Unconfigured subsystems report not_configured honestly.",
        version: "0.1.0-m0",
      },
      servers: [{ url: "http://127.0.0.1:8080" }],
    },
  });

  app.get("/openapi.json", { schema: { hide: true } }, async () => app.swagger());

  // Routes live in a plugin queued AFTER swagger so its onRoute hook
  // observes every route (synchronous app.get calls would be missed).
  app.register(async (instance) => {
    registerAuthRoutes(instance, config.databaseUrl);
    registerWorkspaceRoutes(instance, config.databaseUrl);
    registerCatalogRoutes(instance, config.databaseUrl);
    registerSearchRoutes(instance, config.databaseUrl);
    registerKernelRoutes(instance, config.databaseUrl);
    registerGatewayRoutes(instance, config.databaseUrl);
    registerRunRoutes(instance, config.databaseUrl, {
      apiKey: config.modelApiKey,
      baseUrl: config.modelBaseUrl,
      model: config.modelName,
    });

    instance.get(
      "/healthz",
    {
      schema: {
        response: { 200: jsonSchema(HealthSchema) },
      },
    },
    async () => {
      return HealthSchema.parse({ status: "ok", service: "api", version: "0.1.0-m0" });
    },
  );

    instance.get(
      "/readyz",
    {
      schema: {
        response: { 200: jsonSchema(HealthSchema), 503: jsonSchema(HealthSchema) },
      },
    },
    async (_req, reply) => {
      const ready = config.databaseUrl ? await pingDb(config.databaseUrl) : false;
      const body = HealthSchema.parse({
        status: ready ? "ok" : "degraded",
        service: "api",
        version: "0.1.0-m0",
      });
      return reply.status(ready ? 200 : 503).send(body);
    },
  );

    instance.get(
      "/v1/meta",
    {
      schema: {
        response: { 200: jsonSchema(MetaSchema), ...errorResponses },
      },
    },
    async () => {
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
    },
    );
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
