import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { workspaceMembers, workspaces } from "../db/schema.js";
import { requireAuth } from "../auth.js";
import { extractBearerToken, requiredScopesFor, type DevTokenPrincipal } from "../auth/devTokenAuth.js";
import { verifyToken } from "../orgs/tokens.js";
import { pullSync, pushSync } from "../sync/service.js";
import { ErrorBodySchema, errorResponses } from "../openapi.js";

/**
 * Sync v1 routes (C-6, ADR-0024): `POST /v1/sync/push`,
 * `GET /v1/sync/pull`. Client stores push threads + messages keyed
 * by their own uuids; the server answers per-item counts plus a
 * conflict list (never a partial-write 500 for an item-level
 * problem), and pulls everything changed after a cursor.
 *
 * Auth mirrors routes/devices.ts post-D-05 (N-01): session-cookie
 * resolution via `requireAuth`, plus bearer API tokens (the credential
 * a paired Local Core holds) scope-checked agents:read (pull) /
 * agents:write (push) and resolved by token organization to that
 * org's workspace (null-org signup fallback only when the creator has
 * no org-linked workspace at all). Every service call is scoped to
 * the resolved workspace.
 *
 * Validation is zod in the handler (not Fastify schema) so bad
 * input answers 422 validation_error in the house `{error:{code,
 * message}}` envelope. Per-call caps: 100 threads / 500 messages
 * on push; pull limit defaults to 200 and clamps at 500.
 */

const IsoDateTime = z.iso.datetime({ offset: true });

const PushThreadSchema = z.object({
  id: z.string().uuid(),
  title: z.string().max(200),
  agentSlug: z.string().max(120).nullable(),
  status: z.enum(["active", "archived"]),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});

const PushMessageSchema = z.object({
  id: z.string().uuid(),
  threadId: z.string().uuid(),
  role: z.enum(["user", "assistant", "system"]),
  body: z.string().max(100_000),
  runId: z.string().max(200).nullable().optional(),
  createdAt: IsoDateTime,
});

const PushSchema = z.object({
  threads: z.array(PushThreadSchema).max(100).optional(),
  messages: z.array(PushMessageSchema).max(500).optional(),
});

const SyncConflictOut = {
  type: "object",
  required: ["kind", "id", "reason"],
  properties: {
    kind: { type: "string" },
    id: { type: "string" },
    reason: { type: "string" },
  },
} as const;

const PushOut = {
  type: "object",
  required: ["threads", "messages", "conflicts"],
  properties: {
    threads: {
      type: "object",
      required: ["pushed", "updated", "skipped"],
      properties: {
        pushed: { type: "integer" },
        updated: { type: "integer" },
        skipped: { type: "integer" },
      },
    },
    messages: {
      type: "object",
      required: ["pushed", "skipped"],
      properties: {
        pushed: { type: "integer" },
        skipped: { type: "integer" },
      },
    },
    conflicts: { type: "array", items: SyncConflictOut },
  },
} as const;

const PullThreadOut = {
  type: "object",
  required: ["id", "clientId", "title", "agentSlug", "status", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string" },
    clientId: { type: ["string", "null"] },
    title: { type: "string" },
    agentSlug: { type: ["string", "null"] },
    status: { type: "string" },
    createdAt: { type: "string" },
    updatedAt: { type: "string" },
  },
} as const;

const PullMessageOut = {
  type: "object",
  required: ["id", "clientId", "threadId", "role", "body", "runId", "createdAt"],
  properties: {
    id: { type: "string" },
    clientId: { type: ["string", "null"] },
    threadId: { type: "string" },
    role: { type: "string" },
    body: { type: "string" },
    runId: { type: ["string", "null"] },
    createdAt: { type: "string" },
  },
} as const;

const PullOut = {
  type: "object",
  required: ["threads", "messages", "serverTime"],
  properties: {
    threads: { type: "array", items: PullThreadOut },
    messages: { type: "array", items: PullMessageOut },
    serverTime: { type: "string" },
  },
} as const;

const err = (reply: FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } });

export function registerSyncRoutes(app: FastifyInstance, databaseUrl: string | undefined): void {
  const sessionAuth = requireAuth(databaseUrl);

  // Verbatim auth glue from routes/devices.ts: session OR
  // bearer-token auth. No bearer → the exact `requireAuth` used by
  // the threads routes. Bearer present → verifyToken seam
  // (unknown/revoked/expired = hard 401, never fall through to
  // another identity); success stamps req.devToken + req.authUser.
  // A missing DB delegates to requireAuth (honest 503 not_configured).
  const syncAuth = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const bearer = extractBearerToken(req);
    if (!bearer) {
      await sessionAuth(req, reply);
      return;
    }
    const db = databaseUrl ? getDb(databaseUrl) : null;
    if (!db) {
      await sessionAuth(req, reply);
      return;
    }
    const verified = await verifyToken(db, bearer);
    if (!verified) {
      err(reply, 401, "unauthorized", "Sign in required.");
      return;
    }
    // N-01 scope enforcement, mirroring routes/devices.ts exactly:
    // pull agents:read, push agents:write (SCOPE_REQUIREMENTS).
    const required = requiredScopesFor(req.method, req.url);
    if (!required || required.some((scope) => !verified.scopes.includes(scope))) {
      err(reply, 403, "token_scope_insufficient", "This API token does not have the scope required for this operation.");
      return;
    }
    const principal: DevTokenPrincipal = {
      kind: "token",
      userId: verified.createdBy,
      organizationId: verified.organizationId,
      scopes: verified.scopes,
      tokenId: verified.tokenId,
    };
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

  // Workspace resolution (N-01/D-05): session requests keep the verbatim
  // resolveNewest pattern — the caller's newest workspace. Bearer
  // requests (req.devToken set by syncAuth) resolve by the token's
  // organizationId to the workspace linked to that org, requiring the
  // token creator to still be a member; legacy null-org signup
  // fallback only when the creator has no org-linked workspace at all.
  const resolveWorkspace = async (req: FastifyRequest, reply: FastifyReply) => {
    const db = getDb(databaseUrl);
    if (!db || !req.authUser) {
      err(reply, 503, "not_configured", "Database is not configured.");
      return null;
    }
    if (req.devToken) {
      const organizationId = req.devToken.organizationId;
      const rows = organizationId
        ? await db
            .select({ workspace: workspaces })
            .from(workspaceMembers)
            .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
            .where(
              and(
                eq(workspaceMembers.userId, req.devToken.userId),
                eq(workspaces.organizationId, organizationId),
              ),
            )
            .orderBy(desc(workspaces.createdAt))
            .limit(1)
        : [];
      const ws = rows[0]?.workspace;
      if (ws) {
        return { db, workspaceId: ws.id };
      }
      const linked = await db
        .select({ id: workspaces.id })
        .from(workspaceMembers)
        .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
        .where(
          and(
            eq(workspaceMembers.userId, req.devToken.userId),
            isNotNull(workspaces.organizationId),
          ),
        )
        .limit(1);
      if (!linked[0]) {
        const anyRows = await db
          .select({ workspace: workspaces })
          .from(workspaceMembers)
          .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
          .where(eq(workspaceMembers.userId, req.devToken.userId))
          .orderBy(desc(workspaces.createdAt))
          .limit(1);
        const anyWs = anyRows[0]?.workspace;
        if (anyWs) {
          return { db, workspaceId: anyWs.id };
        }
      }
      err(reply, 403, "token_workspace_mismatch", "This API token is not linked to a workspace for its organization.");
      return null;
    }
    const rows = await db
      .select({ workspace: workspaces })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
      .where(eq(workspaceMembers.userId, req.authUser.id))
      .orderBy(desc(workspaces.createdAt))
      .limit(1);
    const ws = rows[0]?.workspace;
    if (!ws) {
      err(reply, 404, "not_found", "No workspace found.");
      return null;
    }
    return { db, workspaceId: ws.id };
  };

  app.post(
    "/v1/sync/push",
    {
      preHandler: syncAuth,
      schema: { response: { 200: PushOut, 422: ErrorBodySchema, ...errorResponses } },
    },
    async (req, reply) => {
      const ctx = await resolveWorkspace(req, reply);
      if (!ctx) return;
      const parsed = PushSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return err(reply, 422, "validation_error", "Check the sync push fields.");
      }
      const result = await pushSync(ctx.db, {
        workspaceId: ctx.workspaceId,
        threads: parsed.data.threads ?? [],
        messages: parsed.data.messages ?? [],
      });
      return reply.send(result);
    },
  );

  app.get(
    "/v1/sync/pull",
    {
      preHandler: syncAuth,
      schema: { response: { 200: PullOut, 422: ErrorBodySchema, ...errorResponses } },
    },
    async (req, reply) => {
      const ctx = await resolveWorkspace(req, reply);
      if (!ctx) return;
      const query = (req.query ?? {}) as { since?: unknown; limit?: unknown };
      const sinceParsed = IsoDateTime.safeParse(query.since);
      if (!sinceParsed.success) {
        return err(reply, 422, "validation_error", "Check the sync pull cursor.");
      }
      let limit = 200;
      if (query.limit !== undefined) {
        const raw = String(query.limit);
        if (!/^\d+$/.test(raw)) {
          return err(reply, 422, "validation_error", "Check the sync pull limit.");
        }
        const n = Number.parseInt(raw, 10);
        if (n < 1) {
          return err(reply, 422, "validation_error", "Check the sync pull limit.");
        }
        limit = Math.min(500, n);
      }
      const result = await pullSync(ctx.db, {
        workspaceId: ctx.workspaceId,
        since: new Date(sinceParsed.data),
        limit,
      });
      return reply.send(result);
    },
  );
}
