import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import swagger from "@fastify/swagger";
import { z } from "zod";
import { getDb, pingDb } from "./db/client.js";
import { registerRateLimit } from "./rateLimit.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerCatalogRoutes } from "./routes/catalog.js";
import { registerThreadRoutes } from "./routes/threads.js";
import { registerDevicePolicyRoutes } from "./routes/devicePolicy.js";
import { registerDeviceRoutes } from "./routes/devices.js";
import { registerSyncRoutes } from "./routes/sync.js";
import { registerSearchRoutes } from "./routes/search.js";
import { registerKernelRoutes } from "./routes/kernel.js";
import { registerGatewayRoutes } from "./routes/gateway.js";
import { registerRunRoutes } from "./routes/runs.js";
import { registerBillingRoutes } from "./routes/billing.js";
import { registerInstallationRoutes } from "./routes/installations.js";
import { registerReviewRoutes } from "./routes/reviews.js";
import { registerTeamRoutes } from "./routes/teams.js";
import { registerWorkspaceExtraRoutes } from "./routes/workspaceExtras.js";
import { registerWorkspaceRoutes } from "./routes/workspaces.js";
import { registerDevOrgRoutes } from "./routes/devOrgs.js";
import { registerDevAgentRoutes } from "./routes/devAgents.js";
import { registerDevReleasesRoutes } from "./routes/devReleases.js";
import { registerDevStudioRoutes } from "./routes/devStudio.js";
import { registerDevEvalsRoutes } from "./routes/devEvals.js";
import { startOutboxRelay } from "./catalog/outbox.js";
import { registerDevTokenRoutes } from "./routes/devTokens.js";
import { registerDevOidcRoutes } from "./routes/devOidc.js";
import { registerDevOidcExchangeRoutes } from "./routes/devOidcExchange.js";
import { isOidcConfigured, oidcConfigFromEnv, type OidcConfig } from "./auth/oidc.js";
import { registerDevReviewRoutes } from "./routes/devReview.js";
import { registerDevPricingRoutes } from "./routes/devPricing.js";
import { registerDevFinanceRoutes } from "./routes/devFinance.js";
import { registerDevEngagementRoutes } from "./routes/devEngagement.js";
import { registerDevPreviewRoutes } from "./routes/devPreview.js";
import { consumeEngagementEvent, startWebhookWorker } from "./engagement/service.js";
import { registerDevAnalyticsRoutes } from "./routes/devAnalytics.js";
import { startUploadSweeper } from "./catalog/uploads.js";
import { publishDueScheduled } from "./catalog/reviewDecisions.js";
import { registerTwoFactorRoutes } from "./routes/twoFactor.js";
import { createDbTwoFactorStore } from "./auth/totpStore.js";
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
  rateLimitStore?: "db" | "memory";
  /** SSO/OIDC config (D1b); undefined = SSO not configured (honest 503). */
  sso?: OidcConfig;
}

/** Env-driven config, validated at the boundary (no hidden globals). */
export function configFromEnv(env: NodeJS.ProcessEnv): ApiConfig {
  const pick = (key: string) => Boolean(env[key]?.trim());
  // CORS: explicit allowlist only (credentials are used for sessions);
  // a wildcard is refused and falls back to local-dev origins.
  const defaults = [
    "http://127.0.0.1:3100",
    "http://localhost:3100",
    "http://127.0.0.1:3300",
    "http://localhost:3300",
    "http://127.0.0.1:3301",
    "http://localhost:3301",
  ];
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
    sso: oidcConfigFromEnv(env),
  };
}

export function buildApp(config: ApiConfig): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 1_048_576 });
  // CSRF defense-in-depth (M13 review): cookie-authenticated mutations
  // must come from an allowlisted Origin when one is present.
  // (SameSite=Lax already withholds cookies on cross-site POSTs; this
  // closes same-site subdomain abuse. Non-browser clients without an
  // Origin header are unaffected.)
  app.addHook("onRequest", async (req, reply) => {
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return;
    const cookie = req.headers.cookie ?? "";
    if (!cookie.includes("as_session=")) return;
    const origin = req.headers.origin;
    if (origin && !config.corsOrigins.includes(origin)) {
      reply.status(403).send({
        error: { code: "csrf_failed", message: "Cross-origin request rejected." },
      });
    }
  });
  registerRateLimit(app, config.databaseUrl, config.rateLimitStore ? { store: config.rateLimitStore } : {});
  // Capture raw JSON bodies (webhook HMAC verification needs exact bytes);
  // parsed value handed to handlers is unchanged.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    const text = Buffer.isBuffer(body) ? body.toString("utf8") : body;
    (req as unknown as { rawBody?: string }).rawBody = text;
    if (!text) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(text) as unknown);
    } catch (err) {
      done(err as Error, undefined);
    }
  });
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
    registerThreadRoutes(instance, config.databaseUrl);
    registerDevicePolicyRoutes(instance, config.databaseUrl);
    registerDeviceRoutes(instance, config.databaseUrl);
    registerSyncRoutes(instance, config.databaseUrl);
    registerSearchRoutes(instance, config.databaseUrl);
    registerKernelRoutes(instance, config.databaseUrl);
    registerGatewayRoutes(instance, config.databaseUrl);
    registerRunRoutes(instance, config.databaseUrl, {
      apiKey: config.modelApiKey,
      baseUrl: config.modelBaseUrl,
      model: config.modelName,
    });
    registerBillingRoutes(instance, config.databaseUrl);
    registerInstallationRoutes(instance, config.databaseUrl, {
      apiKey: config.modelApiKey,
      baseUrl: config.modelBaseUrl,
      model: config.modelName,
    });
    registerReviewRoutes(instance, config.databaseUrl, {
      apiKey: config.modelApiKey,
      baseUrl: config.modelBaseUrl,
      model: config.modelName,
    });
    registerTeamRoutes(instance, config.databaseUrl, {
      apiKey: config.modelApiKey,
      baseUrl: config.modelBaseUrl,
      model: config.modelName,
    });
    registerWorkspaceExtraRoutes(instance, config.databaseUrl);
    registerDevOrgRoutes(instance, config.databaseUrl);
    registerDevAgentRoutes(instance, config.databaseUrl);
    registerDevReleasesRoutes(instance, config.databaseUrl);
    registerDevStudioRoutes(instance, config.databaseUrl, {
      apiKey: config.modelApiKey,
      baseUrl: config.modelBaseUrl,
      model: config.modelName,
    });
    registerDevEvalsRoutes(instance, config.databaseUrl, {
      apiKey: config.modelApiKey,
      baseUrl: config.modelBaseUrl,
      model: config.modelName,
    });
    registerDevTokenRoutes(instance, config.databaseUrl);
    // Review Console (D6): SSO comes from the same config.sso the
    // OIDC routes use; the reviewer gate fails closed in production
    // when OIDC is not configured (catalog/reviewGate.ts).
    registerDevReviewRoutes(instance, config.databaseUrl, {
      oidcConfigured: isOidcConfigured(config.sso),
    });
    // Pricing (D8) + analytics rollups (D10): registered by coordinator
    // after parallel build-out; tables are feature-local drizzle defs.
    registerDevPricingRoutes(instance, { databaseUrl: config.databaseUrl });
    registerDevFinanceRoutes(instance, { databaseUrl: config.databaseUrl });
    registerDevEngagementRoutes(instance, { databaseUrl: config.databaseUrl, oidcConfigured: isOidcConfigured(config.sso) });
    registerDevPreviewRoutes(instance, { databaseUrl: config.databaseUrl });
    registerDevAnalyticsRoutes(instance, config.databaseUrl);
    // Outbox relay (D3): drains release events every 2s. Started only
    // with a database configured; failures to start are logged, never
    // fatal — the relay is unref'd and stopped on app close. The relay
    // consumes each event BEFORE stamping it (at-least-once): the
    // callback rethrows after logging so a failed consume leaves the
    // row pending for the next tick, and consumer-side dedupe on the
    // outbox event id makes the replay safe.
    if (config.databaseUrl) {
      try {
        const relayDb = getDb(config.databaseUrl);
        if (relayDb) {
          const relay = startOutboxRelay(relayDb, {
            onDelivered: async (events) => {
              for (const event of events) {
                try {
                  await consumeEngagementEvent(relayDb, event);
                } catch (err) {
                  console.error(
                    JSON.stringify({
                      msg: "outbox consumer failed",
                      eventId: event.id,
                      error: String(err).slice(0, 200),
                    }),
                  );
                  throw err;
                }
              }
            },
          });
          instance.addHook("onClose", async () => {
            relay.stop();
          });
          // Upload sweeper (security H-1): expired sessions + orphan dirs.
          const sweeper = startUploadSweeper(relayDb);
          instance.addHook("onClose", async () => {
            sweeper.stop();
          });
          // Webhook delivery worker (D11): due deliveries every 30s.
          const webhookWorker = startWebhookWorker(relayDb);
          instance.addHook("onClose", async () => {
            webhookWorker.stop();
          });
          // Scheduled publishes (D6): sweep due submissions every 30s.
          // Unref'd so it never keeps a process (or test run) alive.
          const scheduledTimer = setInterval(() => {
            void publishDueScheduled(relayDb).catch((err: unknown) => {
              console.error(
                JSON.stringify({
                  msg: "scheduled publish sweep failed",
                  error: String(err).slice(0, 200),
                }),
              );
            });
          }, 30_000);
          scheduledTimer.unref();
          instance.addHook("onClose", async () => {
            clearInterval(scheduledTimer);
          });
        }
      } catch (err) {
        console.error(
          JSON.stringify({ msg: "outbox relay start failed", error: String(err).slice(0, 200) }),
        );
      }
    }
    // SSO/OIDC (D1b): registered unconditionally so an unconfigured
    // deployment answers honest 503 not_configured (never a fake login).
    registerDevOidcRoutes(instance, { config: config.sso, databaseUrl: config.databaseUrl });
    registerDevOidcExchangeRoutes(instance, { databaseUrl: config.databaseUrl, oidcConfig: config.sso });
    // Two-factor (D1): DB-backed store over user_totp (migration 0018);
    // secrets are vault-encrypted by the route layer defaults. Without
    // a database the subsystem is not configured, so its endpoints are
    // simply absent (404) rather than failing per-request.
    if (config.databaseUrl) {
      registerTwoFactorRoutes(instance, {
        store: createDbTwoFactorStore(config.databaseUrl),
        databaseUrl: config.databaseUrl,
      });
    }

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

  // Uniform error envelope: Fastify's built-in error bodies don't match
  // { error: { code, message } }, which failed response serialization
  // (500s) on schema-validation errors. Map everything here instead.
  app.setErrorHandler((error, _req, reply) => {
    const errObj = error as { statusCode?: number; validation?: unknown; message?: string };
    const status = errObj.statusCode ?? 500;
    const isValidation = Boolean(errObj.validation);
    const code = isValidation
      ? "validation_error"
      : status === 404
        ? "not_found"
        : status === 401
          ? "unauthorized"
          : status >= 500
            ? "server_error"
            : "validation_error";
    const message =
      status >= 500
        ? "Something went wrong. Please try again."
        : errObj.message || "Request failed.";
    reply.status(status).send({ error: { code, message } });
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
