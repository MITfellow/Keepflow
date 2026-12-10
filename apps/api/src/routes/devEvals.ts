import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getDb, type Db } from "../db/client.js";
import { requireAuth } from "../auth.js";
import { devTokenPreHandler } from "../auth/devTokenAuth.js";
import { ListingError } from "../catalog/devListings.js";
import { PlaygroundError } from "../catalog/playground.js";
import {
  createSuite,
  getBaseline,
  listAgentEvalRuns,
  listSuites,
  runSuite,
  updateSuite,
} from "../catalog/evalSuites.js";
import type { ModelConfig } from "../runtime/provider.js";

/**
 * Developer Portal eval routes (D5, /dev/v1): eval suite CRUD
 * (platform mandatory suites listed, never mutable), suite runs
 * against org agents, run history, and per-suite baselines. Same
 * envelope as devStudio: problem+json errors (no Fastify body
 * schemas, so Zod-style failures return 422 problem+json),
 * session-cookie auth via requireAuth, and Idempotency-Key honored
 * on mutations through a process-local Map (24h TTL, capped at 1000
 * entries — same local design as D1–D4). Provider config mirrors
 * devStudio: index.ts passes the env-derived model config.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function problemFromError(err: unknown): ExecResult {
  if (err instanceof ListingError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof PlaygroundError) return problemResult(err.status, err.code, err.message, err.fields);
  console.error(JSON.stringify({ msg: "dev evals handler error", error: String(err).slice(0, 200) }));
  return problemResult(500, "server_error", "Something went wrong. Please try again.");
}

export function registerDevEvalsRoutes(
  app: FastifyInstance,
  databaseUrl: string | undefined,
  modelConfig: ModelConfig = {},
): void {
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
      return problemFromError(err);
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

  function orgIdOf(req: FastifyRequest): string | null {
    const orgId = (req.params as { orgId?: string }).orgId ?? "";
    return UUID_RE.test(orgId) ? orgId : null;
  }

  function slugOf(req: FastifyRequest): string {
    return (req.params as { slug?: string }).slug ?? "";
  }

  /* ------------------------------ suites ------------------------------ */

  app.get(
    "/dev/v1/organizations/:orgId/eval-suites",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const items = await listSuites(db, orgId, actor.id);
        return { status: 200, payload: { items } };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/eval-suites",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const suite = await createSuite(db, orgId, actor.id, req.body);
        return { status: 201, payload: suite };
      });
    },
  );

  app.patch(
    "/dev/v1/organizations/:orgId/eval-suites/:suiteId",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const suiteId = (req.params as { suiteId?: string }).suiteId ?? "";
        if (!UUID_RE.test(suiteId)) return problemResult(404, "not_found", "Eval suite not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const suite = await updateSuite(db, orgId, actor.id, suiteId, req.body);
        return { status: 200, payload: suite };
      });
    },
  );

  /* ------------------------------ runs ------------------------------ */

  app.post(
    "/dev/v1/organizations/:orgId/agents/:slug/eval-runs",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;

        const body = (req.body ?? {}) as Record<string, unknown>;
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          return problemResult(422, "validation_failed", "Request body must be a JSON object.");
        }
        for (const key of Object.keys(body)) {
          if (key !== "suiteId" && key !== "suiteSlug" && key !== "version") {
            return problemResult(422, "unknown_field", `Unknown field: ${key}.`, [
              { path: key, issue: "unknown_field", message: `Unknown field: ${key}` },
            ]);
          }
        }
        const suiteId = body["suiteId"];
        if (suiteId !== undefined && (typeof suiteId !== "string" || !UUID_RE.test(suiteId))) {
          return problemResult(422, "validation_failed", "suiteId must be a UUID.", [
            { path: "suiteId", issue: "validation_failed", message: "suiteId must be a UUID" },
          ]);
        }
        const suiteSlug = body["suiteSlug"];
        if (suiteSlug !== undefined && (typeof suiteSlug !== "string" || suiteSlug.length < 1 || suiteSlug.length > 80)) {
          return problemResult(422, "validation_failed", "suiteSlug must be 1–80 characters.");
        }
        const version = body["version"];
        if (version !== undefined && (typeof version !== "string" || version.length < 1 || version.length > 64)) {
          return problemResult(422, "validation_failed", "version must be 1–64 characters.");
        }

        const result = await runSuite(
          db,
          {
            orgId,
            actorId: actor.id,
            actorEmail: actor.email,
            suiteId: typeof suiteId === "string" ? suiteId : undefined,
            suiteSlug: typeof suiteSlug === "string" ? suiteSlug : undefined,
            agentSlug: slugOf(req),
            version: typeof version === "string" ? version : undefined,
          },
          modelConfig,
        );
        return { status: 201, payload: result };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/agents/:slug/eval-runs",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const items = await listAgentEvalRuns(db, orgId, actor.id, slugOf(req));
        return { status: 200, payload: { items } };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/agents/:slug/eval-baseline",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const baseline = await getBaseline(db, orgId, actor.id, slugOf(req));
        return { status: 200, payload: baseline };
      });
    },
  );
}
