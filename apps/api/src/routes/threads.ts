import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { desc, eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { workspaceMembers, workspaces } from "../db/schema.js";
import { requireAuth } from "../auth.js";
import { extractBearerToken, requiredScopesFor, type DevTokenPrincipal } from "../auth/devTokenAuth.js";
import { verifyToken } from "../orgs/tokens.js";
import {
  appendMessage,
  createThread,
  deleteThread,
  getThread,
  listThreads,
  updateThread,
} from "../threads/service.js";
import { errorResponses, jsonSchema } from "../openapi.js";

/**
 * Cloud session thread routes (CP2, ADR-0019): consumer-authenticated,
 * workspace-less aliases resolved to the caller's newest workspace —
 * the same pattern as the /v1/installations aliases in
 * routes/installations.ts. Cross-workspace and unknown ids are a
 * plain 404 (never 403), so another workspace's threads are not leaked.
 * Auth is session-cookie (`requireAuth`) plus scoped bearer API
 * tokens via the route-local preHandler below (devicePolicy pattern);
 * session-only requests are unchanged.
 */

const CreateThreadSchema = z.object({
  title: z.string().max(200).nullable().optional(),
  agentSlug: z.string().max(120).nullable().optional(),
});
const AppendMessageSchema = z.object({
  role: z.enum(["user", "assistant", "system"]),
  body: z.string().min(1).max(100_000),
  runId: z.string().max(200).nullable().optional(),
});
const PatchThreadSchema = z.object({
  title: z.string().max(200).optional(),
  status: z.enum(["active", "archived"]).optional(),
});
// Query numbers arrive as strings; Fastify schema coercion (as in the
// catalog routes) turns them into numbers before this parse. Limit is
// clamped to the 100 max in the handler rather than rejected, matching
// the engagement list endpoints; non-integer/negative values are 400.
const ListThreadsQuerySchema = z.object({
  limit: z.number().int().min(1).optional(),
  offset: z.number().int().min(0).optional(),
});

const MessageOut = {
  type: "object",
  required: ["id", "role", "body", "runId", "createdAt"],
  properties: {
    id: { type: "string" },
    role: { type: "string" },
    body: { type: "string" },
    runId: { type: ["string", "null"] },
    createdAt: { type: "string" },
  },
} as const;

const ThreadOut = {
  type: "object",
  required: ["id", "title", "agentSlug", "status", "createdAt", "updatedAt", "messageCount"],
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    agentSlug: { type: ["string", "null"] },
    status: { type: "string" },
    createdAt: { type: "string" },
    updatedAt: { type: "string" },
    messageCount: { type: "integer" },
  },
} as const;

const ThreadWithMessagesOut = {
  type: "object",
  required: ["id", "title", "agentSlug", "status", "createdAt", "updatedAt", "messageCount", "messages"],
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    agentSlug: { type: ["string", "null"] },
    status: { type: "string" },
    createdAt: { type: "string" },
    updatedAt: { type: "string" },
    messageCount: { type: "integer" },
    messages: { type: "array", items: MessageOut },
  },
} as const;

const ThreadListOut = {
  type: "object",
  required: ["items", "total"],
  properties: {
    items: { type: "array", items: ThreadOut },
    total: { type: "integer" },
  },
} as const;

const err = (reply: import("fastify").FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } });

export function registerThreadRoutes(app: FastifyInstance, databaseUrl: string | undefined): void {
  const sessionAuth = requireAuth(databaseUrl);

  // Session OR bearer-token auth, route-local like
  // routes/devicePolicy.ts / routes/devices.ts (installations.ts has
  // no bearer precedent — it is session-only). No bearer → the exact
  // session `requireAuth` used before, byte-compatible. Bearer
  // present → `verifyToken` seam (unknown/revoked/expired = hard 401,
  // never fall through to another identity), scope-checked against
  // the SCOPE_REQUIREMENTS /v1/threads entries (GET agents:read,
  // writes agents:write); success stamps req.devToken + req.authUser
  // so resolveNewest resolves the token creator's newest workspace.
  // A missing DB delegates to requireAuth (honest 503 not_configured).
  const auth = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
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

  // Verbatim resolveNewest pattern from routes/installations.ts: the
  // workspace-less alias resolves to the caller's newest workspace.
  const resolveNewest = async (
    req: import("fastify").FastifyRequest,
    reply: import("fastify").FastifyReply,
  ) => {
    const db = getDb(databaseUrl);
    if (!db || !req.authUser) {
      err(reply, 503, "not_configured", "Database is not configured.");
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
    return { db, workspaceId: ws.id, actor: req.authUser.email, userId: req.authUser.id };
  };

  // A non-uuid id can never name a thread; answer the same plain 404 as
  // an unknown/cross-workspace id instead of letting Postgres throw.
  const threadIdOr404 = (
    req: import("fastify").FastifyRequest,
    reply: import("fastify").FastifyReply,
  ): string | null => {
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) {
      err(reply, 404, "not_found", "Thread not found.");
      return null;
    }
    return id;
  };

  app.post(
    "/v1/threads",
    {
      preHandler: auth,
      schema: { body: jsonSchema(CreateThreadSchema), response: { 201: ThreadOut, ...errorResponses } },
    },
    async (req, reply) => {
      const ctx = await resolveNewest(req, reply);
      if (!ctx) return;
      const parsed = CreateThreadSchema.safeParse(req.body ?? {});
      if (!parsed.success) return err(reply, 400, "validation_error", "Check the thread fields.");
      const thread = await createThread(ctx.db, { workspaceId: ctx.workspaceId, ...parsed.data });
      return reply.status(201).send(thread);
    },
  );

  app.get(
    "/v1/threads",
    {
      preHandler: auth,
      schema: { querystring: jsonSchema(ListThreadsQuerySchema), response: { 200: ThreadListOut, ...errorResponses } },
    },
    async (req, reply) => {
      const ctx = await resolveNewest(req, reply);
      if (!ctx) return;
      const parsed = ListThreadsQuerySchema.safeParse(req.query ?? {});
      if (!parsed.success) return err(reply, 400, "validation_error", "Check the pagination fields.");
      const limit = Math.min(100, parsed.data.limit ?? 20);
      const result = await listThreads(ctx.db, {
        workspaceId: ctx.workspaceId,
        limit,
        offset: parsed.data.offset ?? 0,
      });
      return reply.send(result);
    },
  );

  app.get(
    "/v1/threads/:id",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: { 200: ThreadWithMessagesOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await resolveNewest(req, reply);
      if (!ctx) return;
      const id = threadIdOr404(req, reply);
      if (!id) return;
      const thread = await getThread(ctx.db, { workspaceId: ctx.workspaceId, threadId: id });
      if (!thread) return err(reply, 404, "not_found", "Thread not found.");
      return reply.send(thread);
    },
  );

  app.post(
    "/v1/threads/:id/messages",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        body: jsonSchema(AppendMessageSchema),
        response: { 201: MessageOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await resolveNewest(req, reply);
      if (!ctx) return;
      const id = threadIdOr404(req, reply);
      if (!id) return;
      const parsed = AppendMessageSchema.safeParse(req.body ?? {});
      if (!parsed.success) return err(reply, 400, "validation_error", "A role and a message body are required.");
      const message = await appendMessage(ctx.db, { workspaceId: ctx.workspaceId, threadId: id, ...parsed.data });
      if (!message) return err(reply, 404, "not_found", "Thread not found.");
      return reply.status(201).send(message);
    },
  );

  app.patch(
    "/v1/threads/:id",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        body: jsonSchema(PatchThreadSchema),
        response: { 200: ThreadOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await resolveNewest(req, reply);
      if (!ctx) return;
      const id = threadIdOr404(req, reply);
      if (!id) return;
      const parsed = PatchThreadSchema.safeParse(req.body ?? {});
      if (!parsed.success) return err(reply, 400, "validation_error", "Nothing valid to update.");
      const thread = await updateThread(ctx.db, { workspaceId: ctx.workspaceId, threadId: id, ...parsed.data });
      if (!thread) return err(reply, 404, "not_found", "Thread not found.");
      return reply.send(thread);
    },
  );

  app.delete(
    "/v1/threads/:id",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: { ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await resolveNewest(req, reply);
      if (!ctx) return;
      const id = threadIdOr404(req, reply);
      if (!id) return;
      const ok = await deleteThread(ctx.db, { workspaceId: ctx.workspaceId, threadId: id });
      if (!ok) return err(reply, 404, "not_found", "Thread not found.");
      return reply.status(204).send();
    },
  );
}
