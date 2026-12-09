import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getDb, type Db } from "../db/client.js";
import { requireAuth } from "../auth.js";
import { OrgError } from "../orgs/service.js";
import {
  listTokens,
  mintToken,
  revokeToken,
  type ApiTokenMetadata,
} from "../orgs/tokens.js";

/**
 * Developer Portal API-token routes (D1b, /dev/v1).
 *
 * Conventions mirror routes/devOrgs.ts: problem+json errors,
 * Idempotency-Key honored on POST/DELETE (in-process Map, 24h TTL,
 * capped at 1000 entries per handler instance — process-local by
 * design for D1), cursor pagination on lists, session-cookie auth via
 * requireAuth (legacy 401 envelope from the preHandler; handler-level
 * errors are problem+json). No Fastify body schemas are declared, so
 * validation failures reach the handlers and return 422 problem+json.
 *
 * The minted plaintext appears ONLY in the POST 201 response; list
 * responses carry metadata only (hashes never returned).
 */

const CreateTokenSchema = z.object({
  name: z.string().min(1).max(120),
  scopes: z.array(z.string()).min(1).max(9),
  expiresAt: z.string().min(1).optional(),
});

/* ------------------------- response schemas ------------------------ */
const str = { type: "string" } as const;
const nullableStr = { type: ["string", "null"] } as const;
const ProblemBodySchema = {
  type: "object",
  properties: {
    type: str,
    title: str,
    status: { type: "integer" },
    code: str,
    detail: str,
    docsUrl: str,
    fields: {
      type: "array",
      items: {
        type: "object",
        required: ["path", "message"],
        properties: { path: str, message: str },
      },
    },
    error: {
      type: "object",
      properties: { code: str, message: str },
    },
  },
  additionalProperties: true,
} as const;
const problemResponses = Object.fromEntries(
  [400, 401, 403, 404, 409, 412, 422, 429, 500, 503].map((s) => [s, ProblemBodySchema]),
);
const TokenListItemSchema = {
  type: "object",
  required: ["id", "name", "scopes", "createdBy", "expiresAt", "createdAt"],
  properties: {
    id: str,
    name: str,
    scopes: { type: "array", items: str },
    createdBy: str,
    expiresAt: str,
    revokedAt: nullableStr,
    lastUsedAt: nullableStr,
    createdAt: str,
  },
} as const;
const PageTokenSchema = {
  type: "object",
  required: ["items", "nextCursor", "hasMore"],
  properties: {
    items: { type: "array", items: TokenListItemSchema },
    nextCursor: nullableStr,
    hasMore: { type: "boolean" },
  },
} as const;
const TokenCreateSchema = {
  type: "object",
  required: ["id", "name", "scopes", "expiresAt", "createdAt", "token"],
  properties: {
    id: str,
    name: str,
    scopes: { type: "array", items: str },
    expiresAt: str,
    createdAt: str,
    token: str,
  },
} as const;

/* ------------------------------ helpers ---------------------------- */
type ExecResult = { status: number; payload: unknown; headers?: Record<string, string> };

const TITLES: Record<number, string> = {
  400: "Bad request",
  401: "Authentication required",
  403: "Forbidden",
  404: "Not found",
  409: "Conflict",
  412: "Precondition failed",
  422: "Validation failed",
  429: "Too many requests",
  500: "Internal error",
  503: "Dependency unavailable",
};

function problemResult(
  status: number,
  code: string,
  detail: string,
  fields?: Array<{ path: string; message: string }>,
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function tokenToApi(row: ApiTokenMetadata) {
  return {
    id: row.id,
    name: row.name,
    scopes: row.scopes,
    createdBy: row.createdBy,
    expiresAt: row.expiresAt.toISOString(),
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export function registerDevTokenRoutes(app: FastifyInstance, databaseUrl: string | undefined): void {
  const auth = requireAuth(databaseUrl);

  // Idempotency: key -> stored response (process-local, 24h TTL, cap 1000).
  const IDEM_TTL_MS = 24 * 60 * 60 * 1000;
  const IDEM_CAP = 1000;
  const idem = new Map<string, { bodyHash: string; result: ExecResult; storedAt: number }>();

  function sendExec(reply: FastifyReply, result: ExecResult, replayed = false) {
    if (result.headers) {
      for (const [name, value] of Object.entries(result.headers)) reply.header(name, value);
    }
    if (replayed) reply.header("idempotency-replayed", "true");
    // 204 has no body: never serialize a payload for it (and no 204
    // response schema is declared, so Fastify sends it as-is).
    if (result.status === 204) return reply.status(204).send();
    return reply
      .type(result.status >= 400 ? "application/problem+json" : "application/json; charset=utf-8")
      .status(result.status)
      .send(result.payload);
  }

  async function runGuarded(execute: () => Promise<ExecResult>): Promise<ExecResult> {
    try {
      return await execute();
    } catch (err) {
      if (err instanceof OrgError) {
        return problemResult(err.status, err.code, err.message, err.fields);
      }
      console.error(JSON.stringify({ msg: "dev tokens handler error", error: String(err).slice(0, 200) }));
      return problemResult(500, "server_error", "Something went wrong. Please try again.");
    }
  }

  // Wrap execution with a replay short-circuit: a stored response for
  // the same key+body is returned without re-executing the mutation.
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

  function parseListQuery(req: FastifyRequest): { cursor?: string; limit?: number } | ExecResult {
    const q = req.query as Record<string, string | undefined>;
    let limit: number | undefined;
    if (q.limit !== undefined) {
      if (!/^\d+$/.test(q.limit)) {
        return problemResult(422, "validation_failed", "limit must be an integer between 1 and 100.", [
          { path: "limit", message: "must be 1..100" },
        ]);
      }
      limit = Number.parseInt(q.limit, 10);
    }
    return { cursor: q.cursor, limit };
  }

  function orgIdOf(req: FastifyRequest): string | null {
    const orgId = (req.params as { orgId?: string }).orgId ?? "";
    return UUID_RE.test(orgId) ? orgId : null;
  }

  /* ------------------------------ routes --------------------------- */

  app.get(
    "/dev/v1/organizations/:orgId/tokens",
    { preHandler: auth, schema: { response: { 200: PageTokenSchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const q = parseListQuery(req);
        if ("status" in q) return q;
        const page = await listTokens(db, { orgId, actorId: actor.id, cursor: q.cursor, limit: q.limit });
        return {
          status: 200,
          payload: {
            items: page.items.map(tokenToApi),
            nextCursor: page.nextCursor,
            hasMore: page.hasMore,
          },
        };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/tokens",
    { preHandler: auth, schema: { response: { 201: TokenCreateSchema, ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = CreateTokenSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A token name and at least one scope are required.");
        const { token, plaintext } = await mintToken(db, {
          orgId,
          actorId: actor.id,
          actorEmail: actor.email,
          name: parsed.data.name,
          scopes: parsed.data.scopes,
          expiresAt: parsed.data.expiresAt,
        });
        return {
          status: 201,
          payload: {
            id: token.id,
            name: token.name,
            scopes: token.scopes,
            expiresAt: token.expiresAt.toISOString(),
            createdAt: token.createdAt.toISOString(),
            token: plaintext,
          },
        };
      });
    },
  );

  app.delete(
    "/dev/v1/organizations/:orgId/tokens/:tokenId",
    // No 204 response schema: an empty-body 204 must not be serialized
    // through a schema (Fastify would error on a null payload).
    { preHandler: auth, schema: { response: { ...problemResponses } } },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const tokenId = (req.params as { tokenId?: string }).tokenId ?? "";
        if (!UUID_RE.test(tokenId)) return problemResult(404, "not_found", "API token not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        await revokeToken(db, {
          orgId,
          actorId: actor.id,
          actorEmail: actor.email,
          tokenId,
        });
        return { status: 204, payload: null };
      });
    },
  );
}
