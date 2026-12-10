import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import {
  OidcExchangeError,
  createTrustedPublisher,
  deleteTrustedPublisher,
  exchangeCiToken,
  listTrustedPublishers,
  type CiTrustedPublisher,
} from "../auth/oidcExchange.js";
import { getDb, type Db } from "../db/client.js";
import { OrgError } from "../orgs/service.js";
import type { FetchFn, OidcConfig, OidcNow } from "../auth/oidc.js";

/**
 * D7 OIDC trusted-publishing routes.
 *
 * - POST /dev/v1/auth/oidc-exchange — PUBLIC (no session). A CI job
 *   presents a short-lived OIDC ID token plus the target
 *   organization id; a verified, allowlisted token is exchanged for
 *   a ≤10-minute `releases:submit` API token (plaintext shown once).
 *   When OIDC is not configured the route answers honest 503
 *   `not_configured`; verification failures are generic 401
 *   `oidc_token_invalid`, allowlist misses generic 403
 *   `trusted_publisher_no_match`.
 * - POST/GET/DELETE /dev/v1/organizations/:orgId/ci-trusted-publishers
 *   — session auth via requireAuth; owner/admin only for writes
 *   (enforced in auth/oidcExchange.ts via getMembership; non-members
 *   get 404). These routes are session-only for API tokens
 *   (SCOPE_REQUIREMENTS maps ci-trusted-publishers to null).
 *
 * Coordinator wiring (NOT done in this file): register in index.ts
 * next to registerDevOidcRoutes with
 * `registerDevOidcExchangeRoutes(instance, { databaseUrl: config.databaseUrl, oidcConfig: config.sso })`.
 * Mount devTokenPreHandler before requireAuth on token-accepting
 * routes (see auth/devTokenAuth.ts header).
 *
 * "Configured" for the exchange means an issuer URL + client id
 * (the audience) are present and the issuer URL is https (or http to
 * loopback for a local test IdP) with no embedded credentials; a
 * full SSO config from oidcConfigFromEnv satisfies this. Errors are
 * problem+json mirroring devTokens/devOidc; no token, hash, or IdP
 * payload is ever logged or returned.
 */

export interface DevOidcExchangeDeps {
  databaseUrl?: string;
  oidcConfig?: OidcConfig;
  fetchFn?: FetchFn;
  now?: OidcNow;
}

const ExchangeBodySchema = z.object({
  organizationId: z.string().uuid(),
  idToken: z.string().min(1).max(16384),
});

const CreatePublisherSchema = z.object({
  repo: z.string().min(1).max(200),
  ref: z.string().min(1).max(300),
  workflow: z.string().max(300).optional(),
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TITLES: Record<number, string> = {
  401: "Authentication required",
  403: "Forbidden",
  404: "Not found",
  422: "Validation failed",
  500: "Internal error",
  502: "Identity provider unavailable",
  503: "Not configured",
};

function sendProblem(
  reply: FastifyReply,
  status: number,
  code: string,
  detail: string,
  fields?: Array<{ path: string; message: string }>,
): FastifyReply {
  return reply.status(status).type("application/problem+json").send({
    type: `https://docs.agentstore.dev/problems/${code}`,
    title: TITLES[status] ?? "Error",
    status,
    code,
    detail,
    docsUrl: `https://docs.agentstore.dev/errors/${code}`,
    ...(fields ? { fields } : {}),
  });
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

function exchangeConfigured(config: OidcConfig | undefined): boolean {
  if (!config) return false;
  const issuer = config.issuerUrl?.trim() ?? "";
  const clientId = config.clientId?.trim() ?? "";
  if (!issuer || !clientId) return false;
  try {
    const url = new URL(issuer);
    if (url.username || url.password) return false;
    return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHostname(url.hostname));
  } catch {
    return false;
  }
}

function publisherToApi(row: CiTrustedPublisher) {
  return {
    id: row.id,
    organizationId: row.organizationId,
    repo: row.repo,
    ref: row.ref,
    workflow: row.workflow,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

export function registerDevOidcExchangeRoutes(app: FastifyInstance, deps: DevOidcExchangeDeps): void {
  const auth = requireAuth(deps.databaseUrl);
  const configured = exchangeConfigured(deps.oidcConfig);

  function dbOrNull(): Db | null {
    return getDb(deps.databaseUrl);
  }

  function handleServiceError(reply: FastifyReply, err: unknown): FastifyReply {
    if (err instanceof OidcExchangeError) {
      return sendProblem(reply, err.status, err.code, err.message);
    }
    if (err instanceof OrgError) {
      return sendProblem(reply, err.status, err.code, err.message, err.fields);
    }
    console.error(JSON.stringify({ msg: "dev oidc exchange handler error", error: String(err).slice(0, 200) }));
    return sendProblem(reply, 500, "server_error", "Something went wrong. Please try again.");
  }

  function validation(reply: FastifyReply, err: z.ZodError, fallback: string): FastifyReply {
    return sendProblem(
      reply,
      422,
      "validation_failed",
      fallback,
      err.issues.map((i) => ({ path: i.path.length ? i.path.join(".") : "body", message: i.message })),
    );
  }

  function actorOf(req: FastifyRequest): { id: string; email: string } | null {
    return req.authUser ? { id: req.authUser.id, email: req.authUser.email } : null;
  }

  app.post("/dev/v1/auth/oidc-exchange", async (req, reply) => {
    if (!configured || !deps.oidcConfig) {
      return sendProblem(reply, 503, "not_configured", "OIDC trusted publishing is not configured.");
    }
    const db = dbOrNull();
    if (!db) return sendProblem(reply, 503, "not_configured", "Database is not configured.");
    const parsed = ExchangeBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return validation(reply, parsed.error, "organizationId and idToken are required.");
    }
    try {
      const result = await exchangeCiToken(db, {
        organizationId: parsed.data.organizationId,
        idToken: parsed.data.idToken,
        config: deps.oidcConfig,
        fetchFn: deps.fetchFn,
        now: deps.now,
      });
      return reply.status(200).type("application/json; charset=utf-8").send({
        token: result.token,
        expiresAt: result.expiresAt.toISOString(),
        scopes: result.scopes,
        provenance: result.provenance,
      });
    } catch (err) {
      return handleServiceError(reply, err);
    }
  });

  app.post(
    "/dev/v1/organizations/:orgId/ci-trusted-publishers",
    { preHandler: auth },
    async (req, reply) => {
      const actor = actorOf(req);
      if (!actor) return sendProblem(reply, 401, "unauthorized", "Sign in required.");
      const orgId = (req.params as { orgId?: string }).orgId ?? "";
      if (!UUID_RE.test(orgId)) return sendProblem(reply, 404, "not_found", "Organization not found.");
      const db = dbOrNull();
      if (!db) return sendProblem(reply, 503, "not_configured", "Database is not configured.");
      const parsed = CreatePublisherSchema.safeParse(req.body);
      if (!parsed.success) {
        return validation(reply, parsed.error, "repo and ref are required.");
      }
      try {
        const row = await createTrustedPublisher(db, {
          orgId,
          actorId: actor.id,
          actorEmail: actor.email,
          repo: parsed.data.repo,
          ref: parsed.data.ref,
          workflow: parsed.data.workflow,
        });
        return reply.status(201).type("application/json; charset=utf-8").send(publisherToApi(row));
      } catch (err) {
        return handleServiceError(reply, err);
      }
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/ci-trusted-publishers",
    { preHandler: auth },
    async (req, reply) => {
      const actor = actorOf(req);
      if (!actor) return sendProblem(reply, 401, "unauthorized", "Sign in required.");
      const orgId = (req.params as { orgId?: string }).orgId ?? "";
      if (!UUID_RE.test(orgId)) return sendProblem(reply, 404, "not_found", "Organization not found.");
      const db = dbOrNull();
      if (!db) return sendProblem(reply, 503, "not_configured", "Database is not configured.");
      try {
        const items = await listTrustedPublishers(db, { orgId, actorId: actor.id });
        return reply
          .status(200)
          .type("application/json; charset=utf-8")
          .send({ items: items.map(publisherToApi) });
      } catch (err) {
        return handleServiceError(reply, err);
      }
    },
  );

  app.delete(
    "/dev/v1/organizations/:orgId/ci-trusted-publishers/:publisherId",
    { preHandler: auth },
    async (req, reply) => {
      const actor = actorOf(req);
      if (!actor) return sendProblem(reply, 401, "unauthorized", "Sign in required.");
      const orgId = (req.params as { orgId?: string }).orgId ?? "";
      if (!UUID_RE.test(orgId)) return sendProblem(reply, 404, "not_found", "Organization not found.");
      const publisherId = (req.params as { publisherId?: string }).publisherId ?? "";
      if (!UUID_RE.test(publisherId)) return sendProblem(reply, 404, "not_found", "Trusted publisher not found.");
      const db = dbOrNull();
      if (!db) return sendProblem(reply, 503, "not_configured", "Database is not configured.");
      try {
        await deleteTrustedPublisher(db, {
          orgId,
          actorId: actor.id,
          actorEmail: actor.email,
          publisherId,
        });
        return reply.status(204).send();
      } catch (err) {
        return handleServiceError(reply, err);
      }
    },
  );
}
