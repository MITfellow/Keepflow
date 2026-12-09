import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ToolSchema } from "@agentstore/contracts";
import { getDb } from "../db/client.js";
import { requireAuth, requireMember } from "../auth.js";
import { SsrfError } from "../gateway/egress.js";
import {
  connectTool,
  executeTool,
  getTool,
  listTools,
  revokeTool,
} from "../gateway/service.js";
import { errorResponses, jsonSchema } from "../openapi.js";

/**
 * Tool gateway routes (M6): public registry reads + workspace-scoped
 * connect/list/revoke/execute. Credentials never leave the server;
 * execute is policy-checked by the kernel before anything runs.
 */

const ExecuteSchema = z.object({
  action: z.string().min(1).max(120),
  params: z.record(z.string(), z.unknown()).optional(),
  scope: z.string().max(120).optional(),
  resourcePattern: z.string().max(200).optional(),
  risk: z.enum(["low", "medium", "high"]).optional(),
  alwaysRequiresApproval: z.boolean().optional(),
  untrustedText: z.string().max(20_000).optional(),
});

const ToolOutSchema = jsonSchema(ToolSchema);

const ConnectionOutSchema = {
  type: "object",
  required: ["id", "toolSlug", "provider", "state", "scopes"],
  properties: {
    id: { type: "string" },
    toolSlug: { type: "string" },
    provider: { type: "string" },
    state: { type: "string" },
    scopes: { type: "array", items: { type: "string" } },
  },
} as const;

const ExecuteOutSchema = {
  type: "object",
  required: ["outcome"],
  properties: {
    outcome: { type: "string", enum: ["executed", "needs_approval", "deny"] },
    provider: { type: "string" },
    action: { type: "string" },
    result: {},
    tokenFingerprint: { type: "string" },
    code: { type: "string" },
    approvalId: { type: "string" },
    reasons: { type: "array", items: { type: "string" } },
  },
} as const;

const err = (reply: import("fastify").FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } });

export function registerGatewayRoutes(app: FastifyInstance, databaseUrl: string | undefined): void {
  const auth = requireAuth(databaseUrl);

  const loadMemberWorkspace = async (
    req: import("fastify").FastifyRequest,
    reply: import("fastify").FastifyReply,
    roles?: Array<"owner" | "admin" | "member">,
  ) => {
    const db = getDb(databaseUrl);
    if (!db || !req.authUser) {
      err(reply, 503, "not_configured", "Database is not configured.");
      return null;
    }
    const workspaceId = (req.params as { id: string }).id;
    const role = await requireMember(db, workspaceId, req.authUser.id, roles);
    if (!role) {
      err(reply, 404, "not_found", "Workspace not found.");
      return null;
    }
    return { db, workspaceId, actor: req.authUser.email };
  };

  app.get(
    "/v1/tools",
    {
      schema: {
        querystring: {
          type: "object",
          properties: { type: { type: "string" } },
        },
        response: {
          200: {
            type: "object",
            required: ["items", "nextCursor", "hasMore", "total"],
            properties: {
              items: { type: "array", items: ToolOutSchema },
              nextCursor: { type: ["string", "null"] },
              hasMore: { type: "boolean" },
              total: { type: "integer" },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const { type } = req.query as { type?: string };
      let items = await listTools(db);
      if (type) items = items.filter((t) => t.type === type);
      return reply.send({ items, nextCursor: null, hasMore: false, total: items.length });
    },
  );

  app.get(
    "/v1/tools/:slug",
    {
      schema: {
        params: { type: "object", required: ["slug"], properties: { slug: { type: "string" } } },
        response: { 200: ToolOutSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const { slug } = req.params as { slug: string };
      const tool = await getTool(db, slug);
      if (!tool) return err(reply, 404, "not_found", "Tool not found.");
      return reply.send(tool);
    },
  );

  app.post(
    "/v1/workspaces/:id/tools/:toolSlug/connect",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id", "toolSlug"], properties: { id: { type: "string" }, toolSlug: { type: "string" } } },
        response: { 201: ConnectionOutSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadMemberWorkspace(req, reply, ["owner", "admin"]);
      if (!ctx) return;
      const { toolSlug } = req.params as { toolSlug: string };
      const conn = await connectTool(ctx.db, { workspaceId: ctx.workspaceId, toolSlug, actor: ctx.actor });
      if (!conn) return err(reply, 404, "not_found", "Tool not found.");
      return reply.status(201).send(conn);
    },
  );

  app.get(
    "/v1/workspaces/:id/tools",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: {
          200: {
            type: "object",
            required: ["items"],
            properties: { items: { type: "array", items: ToolOutSchema } },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const ctx = await loadMemberWorkspace(req, reply);
      if (!ctx) return;
      const items = await listTools(ctx.db, ctx.workspaceId);
      return reply.send({ items });
    },
  );

  app.delete(
    "/v1/workspaces/:id/tools/:toolSlug/connect",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id", "toolSlug"], properties: { id: { type: "string" }, toolSlug: { type: "string" } } },
        response: { ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadMemberWorkspace(req, reply, ["owner", "admin"]);
      if (!ctx) return;
      const { toolSlug } = req.params as { toolSlug: string };
      const ok = await revokeTool(ctx.db, { workspaceId: ctx.workspaceId, toolSlug, actor: ctx.actor });
      if (!ok) return err(reply, 404, "not_found", "Tool connection not found.");
      return reply.status(204).send();
    },
  );

  app.post(
    "/v1/workspaces/:id/tools/:toolSlug/execute",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id", "toolSlug"], properties: { id: { type: "string" }, toolSlug: { type: "string" } } },
        body: jsonSchema(ExecuteSchema),
        response: { 200: ExecuteOutSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadMemberWorkspace(req, reply);
      if (!ctx) return;
      const parsed = ExecuteSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "action is required.");
      const { toolSlug } = req.params as { toolSlug: string };
      try {
        const result = await executeTool(ctx.db, {
          workspaceId: ctx.workspaceId,
          toolSlug,
          actor: ctx.actor,
          ...parsed.data,
        });
        return reply.send(result);
      } catch (e) {
        if (e instanceof SsrfError) {
          return err(reply, 403, e.code, e.message);
        }
        throw e;
      }
    },
  );
}
