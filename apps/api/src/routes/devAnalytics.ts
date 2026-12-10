import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getDb, type Db } from "../db/client.js";
import { requireAuth } from "../auth.js";
import { devTokenPreHandler } from "../auth/devTokenAuth.js";
import { ListingError, assertMember, assertWriteRole } from "../catalog/devListings.js";
import {
  exportAnalytics,
  getAgentAnalytics,
  rollupAgentMetrics,
  toPublishedAnalytics,
} from "../analytics/service.js";

/**
 * Developer Portal analytics routes (D10, /dev/v1): per-agent rollup
 * reads + CSV/JSON export + explicit recompute. Same envelope as
 * devStudio/devEvals: problem+json errors (no Fastify body schemas),
 * session-cookie auth via requireAuth. Member reads; the rollup POST
 * requires a write role (owner/admin/developer via assertWriteRole).
 *
 * Token scope: `analytics:read` (orgs/tokens.ts TOKEN_SCOPES) is the
 * intended scope for token-authenticated callers through the D7
 * verifyToken seam; session auth is authoritative here today and no
 * token enforcement is invented in this slice.
 *
 * Coordinator wiring (index.ts, added by the coordinator — NOT here):
 *   import { registerDevAnalyticsRoutes } from "./routes/devAnalytics.js";
 *   registerDevAnalyticsRoutes(instance, config.databaseUrl);
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RollupBodySchema = z.object({
  agentSlug: z.string().min(1).max(200),
});

/* ------------------------------ helpers ---------------------------- */
type ExecResult = { status: number; payload: unknown };

const TITLES: Record<number, string> = {
  400: "Bad request",
  401: "Authentication required",
  403: "Forbidden",
  404: "Not found",
  409: "Conflict",
  422: "Validation failed",
  429: "Too many requests",
  500: "Internal error",
  503: "Dependency unavailable",
};

function problemResult(
  status: number,
  code: string,
  detail: string,
  fields?: Array<{ path: string; issue?: string; message: string }>,
): ExecResult {
  return {
    status,
    payload: {
      type: `https://docs.agentstore.dev/problems/${code}`,
      title: TITLES[status] ?? "Error",
      status,
      code,
      detail,
      docsUrl: `https://docs.agentstore.dev/errors/${code}`,
      ...(fields ? { fields } : {}),
    },
  };
}

function problemFromError(err: unknown): ExecResult {
  if (err instanceof ListingError) return problemResult(err.status, err.code, err.message, err.fields);
  console.error(JSON.stringify({ msg: "dev analytics handler error", error: String(err).slice(0, 200) }));
  return problemResult(500, "server_error", "Something went wrong. Please try again.");
}

function validationResult(err: z.ZodError, fallback: string): ExecResult {
  return problemResult(
    422,
    "validation_failed",
    fallback,
    err.issues.map((i) => ({
      path: i.path.length ? i.path.join(".") : "body",
      message: i.message,
    })),
  );
}

export function registerDevAnalyticsRoutes(
  app: FastifyInstance,
  databaseUrl: string | undefined,
): void {
  const auth = requireAuth(databaseUrl);
  const tokenDb = getDb(databaseUrl);
  const tokenPre = tokenDb ? devTokenPreHandler(tokenDb) : async () => {};

  function sendExec(reply: FastifyReply, result: ExecResult) {
    return reply
      .type(result.status >= 400 ? "application/problem+json" : "application/json; charset=utf-8")
      .status(result.status)
      .send(result.payload);
  }

  async function runGuarded(
    reply: FastifyReply,
    execute: () => Promise<ExecResult>,
  ): Promise<unknown> {
    try {
      return sendExec(reply, await execute());
    } catch (err) {
      return sendExec(reply, problemFromError(err));
    }
  }

  function dbOr503(): Db | ExecResult {
    const db = getDb(databaseUrl);
    if (!db) return problemResult(503, "not_configured", "Database is not configured.");
    return db;
  }

  function actorOf(req: FastifyRequest): { id: string; email: string } | ExecResult {
    if (!req.authUser) return problemResult(401, "unauthorized", "Sign in required.");
    return { id: req.authUser.id, email: req.authUser.email };
  }

  function orgIdOf(req: FastifyRequest): string | null {
    const orgId = (req.params as { orgId?: string }).orgId ?? "";
    return UUID_RE.test(orgId) ? orgId : null;
  }

  function slugOf(req: FastifyRequest): string {
    return (req.params as { slug?: string }).slug ?? "";
  }

  app.get(
    "/dev/v1/organizations/:orgId/agents/:slug/analytics",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return runGuarded(reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const payload = await getAgentAnalytics(db, orgId, actor.id, slugOf(req));
        return { status: 200, payload };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/agents/:slug/analytics/export",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      const actor = actorOf(req);
      if ("status" in actor) return sendExec(reply, actor);
      const orgId = orgIdOf(req);
      if (!orgId) return sendExec(reply, problemResult(404, "not_found", "Organization not found."));
      const db = dbOr503();
      if ("status" in db) return sendExec(reply, db);
      const formatRaw = (req.query as { format?: string } | undefined)?.format ?? "json";
      if (formatRaw !== "json" && formatRaw !== "csv") {
        return sendExec(
          reply,
          problemResult(422, "validation_failed", "format must be json or csv.", [
            { path: "format", issue: "validation_failed", message: "format must be json or csv" },
          ]),
        );
      }
      try {
        const exported = await exportAnalytics(db, orgId, actor.id, slugOf(req), formatRaw);
        if (formatRaw === "csv") {
          return reply
            .type("text/csv; charset=utf-8")
            .header("content-disposition", "attachment; filename=\"analytics.csv\"")
            .status(200)
            .send(exported as string);
        }
        return sendExec(reply, { status: 200, payload: exported });
      } catch (err) {
        return sendExec(reply, problemFromError(err));
      }
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/analytics/rollup",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return runGuarded(reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = RollupBodySchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return validationResult(parsed.error, "agentSlug is required.");
        }
        // Write role for the recompute mutation; agent org ownership is
        // re-checked inside getAgentAnalytics-equivalent resolution below
        // via rollup + org match (404 cross-org, no existence leak).
        const member = await assertMember(db, orgId, actor.id);
        assertWriteRole(member);
        // organizationId gate throws 404 cross-org before any rollup write.
        const rolled = await rollupAgentMetrics(db, {
          agentSlug: parsed.data.agentSlug,
          organizationId: orgId,
        });
        const published = toPublishedAnalytics({
          agentSlug: rolled.agentSlug,
          windowHours: rolled.windowHours,
          computedAt: rolled.computedAt,
          metrics: rolled.metrics,
          suppressed: rolled.suppressed,
        });
        return {
          status: 200,
          payload: {
            computedAt: published.computedAt,
            agentSlug: published.agentSlug,
            window: published.window,
            metrics: published.metrics,
            suppressed: published.suppressed,
            suppressionReason: published.suppressionReason,
            suppression: published.suppression,
          },
        };
      });
    },
  );
}
