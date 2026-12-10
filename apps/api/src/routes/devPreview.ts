import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { getDb, type Db } from "../db/client.js";
import { requireAuth } from "../auth.js";
import { devTokenPreHandler } from "../auth/devTokenAuth.js";
import { ListingError } from "../catalog/devListings.js";
import { PlaygroundError } from "../catalog/playground.js";
import { InstallationError } from "../installations/service.js";
import { RunTransitionError } from "../runtime/lifecycle.js";
import {
  PreviewError,
  clearEditorialPick,
  closeChannel,
  createChannel,
  createInvite,
  inviteView,
  listChannels,
  listInvites,
  listPreviewRuns,
  redeemInvite,
  runPreview,
  setEditorialPick,
  type EditorialPickRow,
  type PreviewChannelRow,
} from "../preview/service.js";

/**
 * Developer Portal preview channels + editorial routes (D12).
 * Same envelope as devStudio/devPricing: problem+json handler
 * errors (no Fastify body schemas, so Zod failures return 422
 * problem+json), session-cookie auth via requireAuth, bearer API
 * tokens via devTokenPreHandler on /dev/v1 routes (the D7 scope
 * table has no preview-channel/editorial entries yet, so tokens
 * are session-only there — fail-closed), and Idempotency-Key
 * honored on mutations through a process-local Map (24h TTL,
 * capped at 1000 entries — same local design as D1–D4).
 *
 * Registration is exported only (coordinator wires this into
 * apps/api/src/index.ts):
 *   registerDevPreviewRoutes(app, { databaseUrl })
 * A plain databaseUrl string is also accepted for symmetry with
 * the other dev route registrars.
 *
 * /v1/preview/* routes are session-only (invite redemption and
 * preview runs are consumer-session actions, not portal tokens).
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CreateChannelSchema = z.object({
  agentSlug: z.string().trim().min(1).max(120),
  version: z.string().trim().min(1).max(64),
  name: z.string().trim().max(120).optional(),
});
const CreateInviteSchema = z.object({
  email: z.string().trim().min(3).max(254),
  ttlDays: z.number().int().min(1).max(90).optional(),
});
const EmptyBodySchema = z.object({}).passthrough();
const PreviewRunSchema = z.object({
  slug: z.string().trim().min(1).max(120),
  task: z.string().min(1).max(2000),
  token: z.string().trim().min(1).max(200).optional(),
});
const EditorialPickSchema = z.object({
  agentSlug: z.string().trim().min(1).max(120),
  placement: z.string().trim().min(1).max(64).optional(),
  label: z.string().trim().min(1).max(120).optional(),
  notes: z.string().max(2000).optional(),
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
  if (err instanceof PreviewError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof ListingError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof PlaygroundError) return problemResult(err.status, err.code, err.message, err.fields);
  if (err instanceof InstallationError) {
    return problemResult(err.code === "not_found" ? 404 : 400, err.code, err.message);
  }
  if (err instanceof RunTransitionError) return problemResult(409, "invalid_transition", err.message);
  console.error(JSON.stringify({ msg: "dev preview handler error", error: String(err).slice(0, 200) }));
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

function channelView(row: PreviewChannelRow): Record<string, unknown> {
  return {
    id: row.id,
    organizationId: row.organizationId,
    agentId: row.agentId,
    agentSlug: row.agentSlug,
    version: row.version,
    name: row.name,
    status: row.status,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

function inviteRouteView(row: ReturnType<typeof inviteView>): Record<string, unknown> {
  return {
    id: row.id,
    channelId: row.channelId,
    email: row.email,
    expiresAt: row.expiresAt.toISOString(),
    redeemedAt: row.redeemedAt ? row.redeemedAt.toISOString() : null,
    redeemedBy: row.redeemedBy,
    createdAt: row.createdAt.toISOString(),
  };
}

function editorialView(row: EditorialPickRow, agentSlug?: string): Record<string, unknown> {
  return {
    id: row.id,
    agentId: row.agentId,
    ...(agentSlug ? { agentSlug } : {}),
    placement: row.placement,
    label: row.label,
    notes: row.notes,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function registerDevPreviewRoutes(
  app: FastifyInstance,
  optsOrDatabaseUrl: string | { databaseUrl?: string } | undefined,
): void {
  const databaseUrl =
    typeof optsOrDatabaseUrl === "string" ? optsOrDatabaseUrl : optsOrDatabaseUrl?.databaseUrl;
  const auth = requireAuth(databaseUrl);
  const tokenDb = getDb(databaseUrl);
  const tokenPre = tokenDb ? devTokenPreHandler(tokenDb) : async () => {};

  // Idempotency: key -> stored response (process-local, 24h TTL, cap 1000).
  const IDEM_TTL_MS = 24 * 60 * 60 * 1000;
  const IDEM_CAP = 1000;
  const idem = new Map<string, { bodyHash: string; result: ExecResult; storedAt: number }>();

  function sendExec(reply: FastifyReply, result: ExecResult, replayed = false) {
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

  function channelIdOf(req: FastifyRequest): string | null {
    const channelId = (req.params as { channelId?: string }).channelId ?? "";
    return UUID_RE.test(channelId) ? channelId : null;
  }

  /* ------------------------------ channels ------------------------------ */

  app.post(
    "/dev/v1/organizations/:orgId/preview-channels",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = CreateChannelSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "An agent slug and version are required.");
        const row = await createChannel(db, {
          orgId,
          actorId: actor.id,
          agentSlug: parsed.data.agentSlug,
          version: parsed.data.version,
          name: parsed.data.name,
        });
        return { status: 201, payload: channelView(row) };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/preview-channels",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const rows = await listChannels(db, { orgId, actorId: actor.id });
        return { status: 200, payload: { items: rows.map(channelView) } };
      });
    },
  );

  app.post(
    "/dev/v1/organizations/:orgId/preview-channels/:channelId/close",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const channelId = channelIdOf(req);
        if (!channelId) return problemResult(404, "not_found", "Preview channel not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const row = await closeChannel(db, { orgId, actorId: actor.id, channelId });
        return { status: 200, payload: channelView(row) };
      });
    },
  );

  /* ------------------------------ invites ------------------------------ */

  app.post(
    "/dev/v1/organizations/:orgId/preview-channels/:channelId/invites",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const channelId = channelIdOf(req);
        if (!channelId) return problemResult(404, "not_found", "Preview channel not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = CreateInviteSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "A valid email is required.");
        const created = await createInvite(db, {
          orgId,
          actorId: actor.id,
          channelId,
          email: parsed.data.email,
          ttlDays: parsed.data.ttlDays,
        });
        return {
          status: 201,
          payload: { invite: inviteRouteView(created.invite), token: created.token },
        };
      });
    },
  );

  app.get(
    "/dev/v1/organizations/:orgId/preview-channels/:channelId/invites",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const orgId = orgIdOf(req);
        if (!orgId) return problemResult(404, "not_found", "Organization not found.");
        const channelId = channelIdOf(req);
        if (!channelId) return problemResult(404, "not_found", "Preview channel not found.");
        const db = dbOr503();
        if ("status" in db) return db;
        const rows = await listInvites(db, { orgId, actorId: actor.id, channelId });
        return { status: 200, payload: { items: rows.map(inviteRouteView) } };
      });
    },
  );

  /* ------------------------------ consumer preview (/v1) ------------------------------ */

  app.post(
    "/v1/preview/:token/redeem",
    { preHandler: [auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = EmptyBodySchema.safeParse(req.body ?? {});
        if (!parsed.success) return validationResult(parsed.error, "Invalid request body.");
        const token = (req.params as { token?: string }).token ?? "";
        const result = await redeemInvite(db, {
          token,
          userId: actor.id,
          actor: actor.email || actor.id,
        });
        return { status: 201, payload: result };
      });
    },
  );

  app.post(
    "/v1/preview/runs",
    { preHandler: [auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = PreviewRunSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "An agent slug and task are required.");
        const result = await runPreview(db, {
          userId: actor.id,
          token: parsed.data.token,
          slug: parsed.data.slug,
          task: parsed.data.task,
        });
        return { status: 201, payload: { ...result.run, output: result.output } };
      });
    },
  );

  app.get(
    "/v1/preview/runs",
    { preHandler: [auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const items = await listPreviewRuns(db, { userId: actor.id });
        return { status: 200, payload: { items } };
      });
    },
  );

  /* ------------------------------ editorial (admin) ------------------------------ */

  app.post(
    "/dev/v1/admin/editorial-picks",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const parsed = EditorialPickSchema.safeParse(req.body);
        if (!parsed.success) return validationResult(parsed.error, "An agent slug is required.");
        // Admin role (users.role) is asserted in the service from the
        // DB row on every call; the route does not trust client claims.
        const row = await setEditorialPick(db, {
          actorUserId: actor.id,
          agentSlug: parsed.data.agentSlug,
          placement: parsed.data.placement,
          label: parsed.data.label,
          notes: parsed.data.notes,
        });
        return { status: 201, payload: editorialView(row, parsed.data.agentSlug) };
      });
    },
  );

  app.delete(
    "/dev/v1/admin/editorial-picks/:agentSlug",
    { preHandler: [tokenPre, auth] },
    async (req, reply) => {
      return handle(req, reply, async () => {
        const actor = actorOf(req);
        if ("status" in actor) return actor;
        const db = dbOr503();
        if ("status" in db) return db;
        const agentSlug = (req.params as { agentSlug?: string }).agentSlug ?? "";
        if (!agentSlug) return problemResult(404, "not_found", "Agent not found.");
        const result = await clearEditorialPick(db, { actorUserId: actor.id, agentSlug });
        return { status: 200, payload: { cleared: result.cleared, agentSlug } };
      });
    },
  );
}
