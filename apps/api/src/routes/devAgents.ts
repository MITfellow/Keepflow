import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb, type Db } from "../db/client.js";
import { requireAuth } from "../auth.js";
import { devTokenPreHandler } from "../auth/devTokenAuth.js";
import { organizations } from "../db/schema.js";
import {
  ListingError,
  createDraftAgent,
  createPreviewToken,
  getOrgAgent,
  listOrgAgents,
  resolvePreviewToken,
  revokePreviewToken,
  saveOrgDraft,
} from "../catalog/devListings.js";
import { PackageValidationError } from "../catalog/validate.js";

/**
 * Developer Portal listing routes (D2, /dev/v1).
 *
 * Same envelope as devOrgs: problem+json handler errors (no Fastify
 * body schemas, so Zod failures in handlers return 422 problem+json
 * instead of the global legacy 400), session-cookie auth via
 * requireAuth (its legacy 401 envelope is kept for unauthenticated
 * calls), and Idempotency-Key honored on POST/PUT through a
 * process-local Map (24h TTL, capped at 1000 entries — same local
 * design as D1). No response schemas are declared, so manifest
 * payloads pass through unfiltered.
 *
 * GET /dev/v1/preview/:token is PUBLIC: possession of the token (a
 * ≤15-minute preview link) is the credential; there is no auth.
 */

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CreateAgentSchema = z.object({
  slug: z.string().min(1).max(64).regex(SLUG_RE),
  name: z.string().min(1).max(120),
  tagline: z.string().max(120).optional(),
  description: z.string().max(20_000).optional(),
  category: z.string().max(32).regex(/^[a-z0-9][a-z0-9-]*$/).optional(),
  version: z.string().regex(SEMVER_RE).optional(),
});
const SaveDraftSchema = z.object({
  manifest: z.unknown(),
  baseContentHash: z.string().min(1).max(200),
});
const PreviewTokenSchema = z.object({
  version: z.string().min(1).max(64).optional(),
  ttlMinutes: z.number().int().optional(),
});

/* ------------------------------ helpers ---------------------------- */
type ExecResult = { status: number; payload: unknown; headers?: Record<string, string> };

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

export function registerDevAgentRoutes(app: FastifyInstance, databaseUrl: string | undefined): void {
  const auth = requireAuth(databaseUrl);
  const tokenDb = getDb(databaseUrl);
  const tokenPre = tokenDb ? devTokenPreHandler(tokenDb) : async () => {};

  // Idempotency: key -> stored response (process-local, 24h TTL, cap 1000).
  const IDEM_TTL_MS = 24 * 60 * 60 * 1000;
  const IDEM_CAP = 1000;
  const idem = new Map<string, { bodyHash: string; result: ExecResult; storedAt: number }>();

  function sendExec(reply: FastifyReply, result: ExecResult, replayed = false) {
    if (result.headers) {
      for (const [name, value] of Object.entries(result.headers)) reply.header(name, value);
    }
    if (replayed) reply.header("idempotency-replayed", "true");
    return reply
      .type(result.status >= 400 ? "application/problem+json" : "application/json; charset=utf-8")
      .status(result.status)
      .send(result.payload);
  }

  async function runGuarded(execute: () => Promise<ExecResult>): Promise<ExecResult> {
    try {
      return await execute();
    } catch (err) {
      if (err instanceof ListingError) {
        return problemResult(err.status, err.code, err.message, err.fields);
      }
      if (err instanceof PackageValidationError) {
        return problemResult(
          422,
          "validation_failed",
          "The listing did not pass validation. Fix the fields below and try again.",
          err.issues.map((i) => ({ path: i.path, issue: i.code, message: i.message })),
        );
      }
      console.error(JSON.stringify({ msg: "dev agents handler error", error: String(err).slice(0, 200) }));
      return problemResult(500, "server_error", "Something went wrong. Please try again.");
    }
  }

  async function handle(
    req: FastifyRequest,
    reply: FastifyReply,
    execute: () => Promise<ExecResult>,
  ): Promise<unknown> {
    const rawKey = req.headers["idempotency-key"];
    const key = typeof rawKey === "string" && rawKey.length > 0 && rawKey.length <= 200 ? rawKey : null;
    if (!key) return sendExec(reply, await runGuarded(execute));
    const mapKey = `${req.method} ${req.url.split("?")[0] ?? req.url} ${req.authUser?.id ?? "anon"} ${key}`;
    const rawBody = (req as unknown as { rawBody?: string }).rawBody;
    const bodyText = typeof rawBody === "string" && rawBody ? rawBody : JSON.stringify(req.body ?? null);
    const bodyHash = createHash("sha256").update(bodyText).digest("hex");
    const hit = idem.get(mapKey);
    if (hit && Date.now() - hit.storedAt < IDEM_TTL_MS) {
      if (hit.bodyHash !== bodyHash) {
        return sendExec(
          reply,
          problemResult(409, "idempotency_conflict", "This Idempotency-Key was already used with a different request body."),
        );
      }
      return sendExec(reply, hit.result, true);
    }
    if (hit) idem.delete(mapKey);
    const result = await runGuarded(execute);
    if (result.status < 500) {
      if (idem.size >= IDEM_CAP) {
        const first = idem.keys().next().value;
        if (first) idem.delete(first);
      }
      idem.set(mapKey, { bodyHash, result, storedAt: Date.now() });
    }
    return sendExec(reply, result);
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

  function orgIdOf(req: FastifyRequest): string | null {
    const orgId = (req.params as { orgId?: string }).orgId ?? "";
    return UUID_RE.test(orgId) ? orgId : null;
  }

  function slugOf(req: FastifyRequest): string {
    return (req.params as { slug?: string }).slug ?? "";
  }

  /* ------------------------------ routes --------------------------- */

  app.post(
    "/dev/v1/organizations/:orgId/agents",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = CreateAgentSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A slug and name are required.");
        const orgRows = await db
          .select({ id: organizations.id, slug: organizations.slug, name: organizations.name })
          .from(organizations)
          .where(eq(organizations.id, orgId));
        const org = orgRows[0];
        if (!org) return problemResult(404, "not_found", "Organization not found.");
        const created = await createDraftAgent(db, {
          org,
          actorId: actor.id,
          slug: parsed.data.slug,
          name: parsed.data.name,
          tagline: parsed.data.tagline,
          description: parsed.data.description,
          category: parsed.data.category,
          version: parsed.data.version,
        });
        return { status: 201, payload: created };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/agents",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const items = await listOrgAgents(db, orgId, actor.id);
        return { status: 200, payload: { items, hasMore: false } };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/agents/:slug",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const detail = await getOrgAgent(db, orgId, slugOf(req), actor.id);
        return { status: 200, payload: detail };
      });
    },
  );

  app.put(
    "/dev/v1/organizations/:orgId/agents/:slug/versions/:version",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = SaveDraftSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A manifest and baseContentHash are required.");
        if (parsed.data.manifest === undefined) {
          return problemResult(422, "validation_failed", "A manifest is required.", [
            { path: "manifest", message: "manifest is required" },
          ]);
        }
        const version = (req.params as { version?: string }).version ?? "";
        const saved = await saveOrgDraft(db, {
          orgId,
          actorId: actor.id,
          slug: slugOf(req),
          version,
          manifest: parsed.data.manifest,
          baseContentHash: parsed.data.baseContentHash,
        });
        return { status: 200, payload: saved };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/agents/:slug/preview-tokens",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = PreviewTokenSchema.safeParse(req.body ?? {});
        if (!parsed.success) return validationResult(parsed.error, "version and ttlMinutes must be valid.");
        const created = await createPreviewToken(db, {
          orgId,
          actorId: actor.id,
          slug: slugOf(req),
          version: parsed.data.version,
          ttlMinutes: parsed.data.ttlMinutes,
        });
        return {
          status: 201,
          payload: { id: created.id, token: created.token, expiresAt: created.expiresAt.toISOString() },
        };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/agents/:slug/preview-tokens/:id/revoke",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const tokenId = (req.params as { id?: string }).id ?? "";
        if (!UUID_RE.test(tokenId)) return problemResult(404, "not_found", "Preview link not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const revoked = await revokePreviewToken(db, { orgId, actorId: actor.id, id: tokenId });
        return { status: 200, payload: revoked };
      });
    },
  );

  // Public preview resolution: no auth — the token is the credential.
  app.get("/dev/v1/preview/:token", async (req, reply) => {
    const db = getDb(databaseUrl);
    if (!db) return sendExec(reply, problemResult(503, "not_configured", "Database is not configured."));
    try {
      const token = (req.params as { token?: string }).token ?? "";
      const resolved = await resolvePreviewToken(db, token);
      if (!resolved) return sendExec(reply, problemResult(404, "not_found", "Preview link not found or expired."));
      return reply
        .type("application/json; charset=utf-8")
        .status(200)
        .send({ preview: true, state: resolved.state, version: resolved.version, manifest: resolved.manifest });
    } catch (err) {
      console.error(JSON.stringify({ msg: "dev preview handler error", error: String(err).slice(0, 200) }));
      return sendExec(reply, problemResult(500, "server_error", "Something went wrong. Please try again."));
    }
  });
}
