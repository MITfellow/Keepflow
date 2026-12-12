import type { FastifyReply, FastifyRequest } from "fastify";
import type { Db } from "../db/client.js";
import { verifyToken } from "../orgs/tokens.js";

/**
 * Developer API-token authentication (D7 backend slice).
 *
 * This module is the seam between session-cookie auth (`requireAuth`
 * in src/auth.ts) and scoped bearer API tokens (`verifyToken` in
 * src/orgs/tokens.ts). It deliberately does NOT replace session auth:
 *
 * - No `Authorization: Bearer …` header → the preHandler passes
 *   through untouched and the existing session flow runs unchanged.
 * - Bearer present + a session user already resolved (`req.authUser`
 *   set by an earlier preHandler) → session wins; nothing is changed.
 * - Bearer present + no session → the token is verified, its
 *   organization binding is checked against the route's `:orgId`
 *   param (mismatch = 404, never leaking org existence), and its
 *   scopes are checked against SCOPE_REQUIREMENTS (no table entry =
 *   session-only route = 403 for tokens). On success the request
 *   carries `req.devToken` and — when the route has no `authUser`
 *   yet — a synthetic `req.authUser` so downstream handlers that
 *   read `req.authUser.id` keep working.
 *
 * Coordinator wiring (auth.ts/index.ts are NOT edited by this slice):
 * mount `devTokenPreHandler(db)` BEFORE `requireAuth(...)` in each
 * /dev/v1 route's preHandler array (or as a scoped hook), and make
 * `requireAuth` skip users already authenticated by token (see the
 * wiring snippet returned with this slice). PreHandler arrays run in
 * order, so token auth must resolve first.
 *
 * Membership caveat (documented, coordinator follow-up): a token's
 * `userId` here is `api_tokens.created_by` (the human who minted it).
 * Downstream org handlers typically re-assert membership with
 * `getMembership(db, orgId, userId)`. For machine tokens that check
 * can fail when the creator later leaves the org, even though the
 * token itself is org-bound and scope-checked here. v1 keeps the
 * synthetic-authUser + `req.devToken` marker honest: org binding and
 * scopes are enforced in this middleware; per-route membership
 * semantics for tokens (skip membership when `req.devToken` is set
 * and the token's organizationId matches) are the coordinator's
 * follow-up, route by route. Routes NOT yet token-aware that assert
 * membership will 404/403 for tokens whose creator left — fail-closed,
 * never fail-open.
 *
 * Scope semantics: every required scope must be present on the token
 * (AND). The table mirrors docs/portal/openapi-dev-v1.yaml
 * `x-required-scopes` with the D7 simplification from the build spec:
 * release-submission routes require ONLY `releases:submit` (the YAML
 * additionally lists `agents:write` on uploads-complete / releases
 * POST / package; a CI token minted by OIDC exchange carries only
 * `releases:submit`, so `agents:write` alone must NOT satisfy those
 * routes and is not required in addition). Eval-run creation
 * likewise requires only `runs:execute` (YAML: agents:write +
 * runs:execute). This divergence is recorded here and in the slice
 * report; reconcile the YAML at integration.
 */

export interface DevTokenPrincipal {
  kind: "token";
  /** The token creator's user id (api_tokens.created_by). */
  userId: string;
  organizationId: string;
  scopes: string[];
  tokenId: string;
}

export interface SessionPrincipal {
  kind: "session";
  userId: string;
}

export type DevPrincipal = DevTokenPrincipal | SessionPrincipal;

declare module "fastify" {
  interface FastifyRequest {
    /** Set by devTokenPreHandler when a bearer API token authenticated. */
    devToken?: DevTokenPrincipal;
  }
}

/* --------------------------- bearer extraction ----------------------- */

const BEARER_RE = /^Bearer[ \t]+(\S+)$/i;

/**
 * Extract the credential from `Authorization: Bearer <token>`
 * (scheme is case-insensitive). Returns null when the header is
 * absent, is not a Bearer credential, or carries an empty/malformed
 * value. Accepts any request-shaped object with `headers` so it is
 * unit-testable without Fastify.
 */
export function extractBearerToken(req: {
  headers: Record<string, string | string[] | undefined>;
}): string | null {
  const header = req.headers.authorization;
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== "string") return null;
  const match = BEARER_RE.exec(value.trim());
  return match?.[1] ?? null;
}

/* ------------------------------ scope table -------------------------- */

export interface ScopeRequirement {
  /** HTTP method (uppercase), or "*" for any method. */
  method: string;
  /** Path pattern tested against the pathname (query string stripped). */
  pattern: RegExp;
  /**
   * Scopes the token must ALL carry, or null for session-only routes
   * (no token acceptance, regardless of the token's scopes).
   */
  scopes: readonly string[] | null;
}

const ANY = "*";
const ORG = String.raw`[^/]+`;

/**
 * Ordered route-pattern → required-scopes table. First match wins, so
 * session-only rules and specific sub-routes precede the generic
 * agents rules. Unmatched paths are session-only (null): token
 * acceptance is an allowlist, deny-by-default.
 */
export const SCOPE_REQUIREMENTS: readonly ScopeRequirement[] = [
  // Session-only surfaces first (never token-accessible).
  { method: ANY, pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/tokens(?:/.*)?$`), scopes: null },
  { method: ANY, pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/signing-keys(?:/.*)?$`), scopes: null },
  { method: ANY, pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/ci-trusted-publishers(?:/.*)?$`), scopes: null },
  { method: ANY, pattern: /^\/dev\/v1\/review(?:\/.*)?$/, scopes: null },
  { method: ANY, pattern: /^\/dev\/v1\/internal(?:\/.*)?$/, scopes: null },
  { method: ANY, pattern: /\/review-decisions(?:\/.*)?$/, scopes: null },

  // Analytics (YAML: analytics:read; exports POST included).
  { method: ANY, pattern: /\/analytics(?:\/.*)?$/, scopes: ["analytics:read"] },

  // Audit log reads (YAML: audit:read).
  { method: "GET", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/audit-events(?:/.*)?$`), scopes: ["audit:read"] },

  // Finance reads (YAML: finance:read) and pricing writes (build spec: agents:write).
  { method: "GET", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/pricing-plans(?:/.*)?$`), scopes: ["finance:read"] },
  { method: "GET", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/earnings(?:/.*)?$`), scopes: ["finance:read"] },
  { method: "GET", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/statements(?:/.*)?$`), scopes: ["finance:read"] },
  { method: "GET", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/payouts(?:/.*)?$`), scopes: ["finance:read"] },
  { method: "GET", pattern: /\/pricing$/, scopes: ["finance:read"] },
  { method: "POST", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/promo-codes(?:/.*)?$`), scopes: ["agents:write"] },

  // Release submission (build spec: releases:submit ONLY).
  { method: "POST", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/uploads/${ORG}/complete$`), scopes: ["releases:submit"] },
  { method: "POST", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/releases(?:/.*)?$`), scopes: ["releases:submit"] },
  { method: "POST", pattern: /\/package$/, scopes: ["releases:submit"] },

  // Eval runs execute (build spec: runs:execute ONLY); suite reads agents:read.
  { method: "POST", pattern: /\/eval-runs$/, scopes: ["runs:execute"] },
  { method: "GET", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/eval-suites(?:/.*)?$`), scopes: ["agents:read"] },
  { method: "POST", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/eval-suites(?:/.*)?$`), scopes: ["agents:write"] },
  { method: "PATCH", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/eval-suites(?:/.*)?$`), scopes: ["agents:write"] },

  // Uploads transport (YAML: create/parts agents:write, read agents:read).
  { method: "POST", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/uploads$`), scopes: ["agents:write"] },
  { method: "PUT", pattern: /\/parts\/[^/]+$/, scopes: ["agents:write"] },
  { method: "GET", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/uploads(?:/.*)?$`), scopes: ["agents:read"] },

  // Releases reads (build spec + YAML: agents:read).
  { method: "GET", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/releases(?:/.*)?$`), scopes: ["agents:read"] },

  // Webhooks management (YAML: webhooks:manage on mutations; reads denied by default below).
  { method: "POST", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/webhooks(?:/.*)?$`), scopes: ["webhooks:manage"] },
  { method: "PATCH", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/webhooks(?:/.*)?$`), scopes: ["webhooks:manage"] },
  { method: "DELETE", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/webhooks(?:/.*)?$`), scopes: ["webhooks:manage"] },
  { method: "PUT", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/webhooks(?:/.*)?$`), scopes: ["webhooks:manage"] },

  // Studio specifics that precede the generic agents rules.
  { method: "POST", pattern: /\/lint$/, scopes: ["agents:read"] },
  { method: "GET", pattern: /\/playground-runs(?:\/.*)?$/, scopes: ["agents:read"] },
  { method: "POST", pattern: /\/playground-runs$/, scopes: ["agents:write"] },
  { method: "POST", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/live-test-opt-in$`), scopes: ["agents:write"] },
  { method: "GET", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/tools(?:/.*)?$`), scopes: ["agents:read"] },
  { method: "POST", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/tools(?:/.*)?$`), scopes: ["agents:write"] },
  { method: "DELETE", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/tools(?:/.*)?$`), scopes: ["agents:write"] },

  // Generic agents (build spec): reads agents:read, writes agents:write.
  { method: "GET", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/agents(?:/.*)?$`), scopes: ["agents:read"] },
  { method: "POST", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/agents(?:/.*)?$`), scopes: ["agents:write"] },
  { method: "PUT", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/agents(?:/.*)?$`), scopes: ["agents:write"] },
  { method: "PATCH", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/agents(?:/.*)?$`), scopes: ["agents:write"] },
  { method: "DELETE", pattern: new RegExp(String.raw`^/dev/v1/organizations/${ORG}/agents(?:/.*)?$`), scopes: ["agents:write"] },

  // Device routes (D-05): policy/list reads agents:read (the paired
  // Local Core credential); register/revoke writes agents:write.
  // Enforced route-locally in routes/devices.ts / devicePolicy.ts via
  // requiredScopesFor, like threads below. /policy precedes the
  // generic /v1/devices list; revoke's id segment is any non-slash id.
  { method: "GET", pattern: /^\/v1\/devices\/policy$/, scopes: ["agents:read"] },
  { method: "GET", pattern: /^\/v1\/devices$/, scopes: ["agents:read"] },
  { method: "POST", pattern: /^\/v1\/devices\/register$/, scopes: ["agents:write"] },
  { method: "POST", pattern: /^\/v1\/devices\/[^/]+\/revoke$/, scopes: ["agents:write"] },

  // Cloud session threads (/v1 workspace-less aliases): reads
  // agents:read, writes (create/append/patch/delete) agents:write.
  // Enforced route-locally in routes/threads.ts via requiredScopesFor
  // (the /v1 pattern from routes/devicePolicy.ts), so token answers
  // keep this file's { error: { code, message } } shape.
  { method: "GET", pattern: /^\/v1\/threads(?:\/.*)?$/, scopes: ["agents:read"] },
  { method: "POST", pattern: /^\/v1\/threads(?:\/.*)?$/, scopes: ["agents:write"] },
  { method: "PATCH", pattern: /^\/v1\/threads(?:\/.*)?$/, scopes: ["agents:write"] },
  { method: "DELETE", pattern: /^\/v1\/threads(?:\/.*)?$/, scopes: ["agents:write"] },

  // Sync (N-01): pull reads agents:read, push writes agents:write.
  // Enforced route-locally in routes/sync.ts via requiredScopesFor,
  // like devices/threads above.
  { method: "GET", pattern: /^\/v1\/sync\/pull$/, scopes: ["agents:read"] },
  { method: "POST", pattern: /^\/v1\/sync\/push$/, scopes: ["agents:write"] },
];

/**
 * Required scopes for a method+path, or null when the route accepts
 * no API tokens (session-only) or matches no allowlisted pattern.
 * HEAD follows GET; the query string is ignored.
 */
export function requiredScopesFor(method: string, path: string): string[] | null {
  const verb = method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
  const pathname = path.split("?")[0] ?? path;
  for (const rule of SCOPE_REQUIREMENTS) {
    if (rule.method !== ANY && rule.method !== verb) continue;
    if (rule.pattern.test(pathname)) {
      return rule.scopes ? [...rule.scopes] : null;
    }
  }
  return null;
}

/* ---------------------------- authentication ------------------------- */

/**
 * Resolve the dev principal for a request: session user when one is
 * already present, else the verified bearer token, else null.
 */
export async function authenticateDevRequest(
  db: Db,
  req: FastifyRequest,
): Promise<DevPrincipal | null> {
  const sessionUserId = req.authUser?.id;
  if (sessionUserId) return { kind: "session", userId: sessionUserId };
  const bearer = extractBearerToken(req);
  if (!bearer) return null;
  const verified = await verifyToken(db, bearer);
  if (!verified) return null;
  return {
    kind: "token",
    userId: verified.createdBy,
    organizationId: verified.organizationId,
    scopes: verified.scopes,
    tokenId: verified.tokenId,
  };
}

const TITLES: Record<number, string> = {
  401: "Authentication required",
  403: "Forbidden",
  404: "Not found",
};

function sendProblem(reply: FastifyReply, status: number, code: string, detail: string): void {
  reply.status(status).type("application/problem+json").send({
    type: `https://docs.agentstore.dev/problems/${code}`,
    title: TITLES[status] ?? "Error",
    status,
    code,
    detail,
    docsUrl: `https://docs.agentstore.dev/errors/${code}`,
  });
}

/**
 * Fastify preHandler factory for bearer-token auth on /dev/v1 routes.
 * Mount BEFORE requireAuth: with no bearer header it passes through
 * (session flow unchanged); with a bearer header it authenticates,
 * enforces org binding (404 on mismatch) and scopes (403), then sets
 * `req.devToken` and a synthetic `req.authUser` when none exists.
 */
export function devTokenPreHandler(db: Db) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const bearer = extractBearerToken(req);
    if (!bearer) return; // Session flow unchanged.
    const principal = await authenticateDevRequest(db, req);
    if (!principal || principal.kind !== "token") {
      // Session already present (principal.kind === "session") passes
      // through untouched; an unverifiable bearer is a hard 401.
      if (principal?.kind === "session") return;
      return sendProblem(reply, 401, "unauthorized", "The presented API token is invalid or expired.");
    }
    const orgId = (req.params as { orgId?: unknown } | undefined)?.orgId;
    if (typeof orgId === "string" && orgId.length > 0 && orgId !== principal.organizationId) {
      return sendProblem(reply, 404, "not_found", "Organization not found.");
    }
    const required = requiredScopesFor(req.method, req.url);
    if (!required || required.some((scope) => !principal.scopes.includes(scope))) {
      return sendProblem(
        reply,
        403,
        "token_scope_insufficient",
        "This API token does not have the scope required for this operation.",
      );
    }
    req.devToken = principal;
    if (!req.authUser) {
      req.authUser = {
        id: principal.userId,
        email: "",
        name: "API token",
        role: "user",
      };
    }
  };
}
