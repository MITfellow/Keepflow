import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { desc, eq } from "drizzle-orm";
import { AuditEventSchema, NotificationSchema, PageSchema } from "@agentstore/contracts";
import { getDb } from "../db/client.js";
import { SESSION_COOKIE, requireAuth, requireMember } from "../auth.js";
import { workspaceMembers, workspaces } from "../db/schema.js";
import {
  deleteAccount,
  deleteOwnedRunHistory,
  exportUserData,
  listAudit,
  listNotifications,
  markAllRead,
  updateWorkspaceSettings,
} from "../workspace/service.js";
import { errorResponses, jsonSchema } from "../openapi.js";

/**
 * Workspace completeness routes (M12): audit list/export,
 * notifications, workspace settings, data export, run-history
 * deletion, account deletion. Workspace-less aliases mirror the web
 * client's existing paths (/v1/audit, /v1/notifications).
 */

const SettingsSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  countryRegion: z.string().max(8).optional(),
  defaultApprovalMode: z.enum(["ask_every_time", "ask_risky", "autonomous"]).optional(),
});

const err = (reply: import("fastify").FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } });

export function registerWorkspaceExtraRoutes(app: FastifyInstance, databaseUrl: string | undefined): void {
  const auth = requireAuth(databaseUrl);

  const loadMember = async (
    req: import("fastify").FastifyRequest,
    reply: import("fastify").FastifyReply,
    workspaceId: string,
  ) => {
    const db = getDb(databaseUrl);
    if (!db || !req.authUser) {
      err(reply, 503, "not_configured", "Database is not configured.");
      return null;
    }
    const role = await requireMember(db, workspaceId, req.authUser.id);
    if (!role) {
      err(reply, 404, "not_found", "Workspace not found.");
      return null;
    }
    return { db, workspaceId, actor: req.authUser.email, userId: req.authUser.id };
  };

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

  const auditPage = async (
    reply: import("fastify").FastifyReply,
    items: Awaited<ReturnType<typeof listAudit>>,
  ) => reply.send({ items, nextCursor: null, hasMore: false, total: items.length });

  app.get(
    "/v1/workspaces/:id/audit",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: { 200: jsonSchema(PageSchema(AuditEventSchema)), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const ctx = await loadMember(req, reply, id);
      if (!ctx) return;
      return auditPage(reply, await listAudit(ctx.db, id));
    },
  );

  app.get(
    "/v1/workspaces/:id/audit/export",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const ctx = await loadMember(req, reply, id);
      if (!ctx) return;
      const items = await listAudit(ctx.db, id);
      reply.header("content-disposition", `attachment; filename="audit-${id}.json"`);
      return reply.send({ workspaceId: id, exportedAt: new Date().toISOString(), items });
    },
  );

  app.get("/v1/audit", { preHandler: auth }, async (req, reply) => {
    const ctx = await resolveNewest(req, reply);
    if (!ctx) return;
    return auditPage(reply, await listAudit(ctx.db, ctx.workspaceId));
  });

  app.get(
    "/v1/workspaces/:id/notifications",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: { 200: jsonSchema(PageSchema(NotificationSchema)), ...errorResponses },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const ctx = await loadMember(req, reply, id);
      if (!ctx) return;
      const items = await listNotifications(ctx.db, id, ctx.userId);
      return reply.send({ items, nextCursor: null, hasMore: false, total: items.length });
    },
  );

  app.post(
    "/v1/workspaces/:id/notifications/read-all",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: {
          200: {
            type: "object",
            required: ["markedRead"],
            properties: { markedRead: { type: "integer" } },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const ctx = await loadMember(req, reply, id);
      if (!ctx) return;
      const markedRead = await markAllRead(ctx.db, id, ctx.userId);
      return reply.send({ markedRead });
    },
  );

  app.get("/v1/notifications", { preHandler: auth }, async (req, reply) => {
    const ctx = await resolveNewest(req, reply);
    if (!ctx) return;
    const items = await listNotifications(ctx.db, ctx.workspaceId, ctx.userId);
    return reply.send({ items, nextCursor: null, hasMore: false, total: items.length });
  });

  app.post("/v1/notifications/read", { preHandler: auth }, async (req, reply) => {
    const ctx = await resolveNewest(req, reply);
    if (!ctx) return;
    const markedRead = await markAllRead(ctx.db, ctx.workspaceId, ctx.userId);
    return reply.send({ read: markedRead > 0 ? true : false, markedRead });
  });

  app.patch(
    "/v1/workspaces/:id/settings",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        body: jsonSchema(SettingsSchema),
        response: {
          200: {
            type: "object",
            required: ["id", "name", "countryRegion", "defaultApprovalMode"],
            properties: {
              id: { type: "string" }, name: { type: "string" },
              countryRegion: { type: "string" }, defaultApprovalMode: { type: "string" },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const ctx = await loadMember(req, reply, id);
      if (!ctx) return;
      // Settings changes are owner/admin.
      const role = await requireMember(ctx.db, id, ctx.userId, ["owner", "admin"]);
      if (!role) return err(reply, 404, "not_found", "Workspace not found.");
      const parsed = SettingsSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "Nothing valid to update.");
      const updated = await updateWorkspaceSettings(ctx.db, { workspaceId: id, actor: ctx.actor, ...parsed.data });
      if (!updated) return err(reply, 404, "not_found", "Workspace not found.");
      return reply.send({
        id: updated.id, name: updated.name,
        countryRegion: updated.countryRegion, defaultApprovalMode: updated.defaultApprovalMode,
      });
    },
  );

  app.get(
    "/v1/me/export",
    {
      preHandler: auth,
      schema: {
        response: { 200: {}, ...errorResponses },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db || !req.authUser) return err(reply, 503, "not_configured", "Database is not configured.");
      const bundle = await exportUserData(db, req.authUser.id);
      if (!bundle) return err(reply, 404, "not_found", "User not found.");
      reply.header("content-disposition", 'attachment; filename="agentstore-export.json"');
      return reply.send(bundle);
    },
  );

  app.delete(
    "/v1/me/run-history",
    {
      preHandler: auth,
      schema: {
        response: {
          200: {
            type: "object",
            required: ["deletedRuns"],
            properties: { deletedRuns: { type: "integer" } },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db || !req.authUser) return err(reply, 503, "not_configured", "Database is not configured.");
      const result = await deleteOwnedRunHistory(db, req.authUser.id);
      return reply.send(result);
    },
  );

  app.delete(
    "/v1/me",
    {
      preHandler: auth,
      schema: {
        body: jsonSchema(z.object({ confirm: z.literal(true) })),
        response: { ...errorResponses },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db || !req.authUser) return err(reply, 503, "not_configured", "Database is not configured.");
      const parsed = z.object({ confirm: z.literal(true) }).safeParse(req.body);
      if (!parsed.success) {
        return err(reply, 400, "validation_error", "Send { \"confirm\": true } to delete your account and workspace data.");
      }
      await deleteAccount(db, req.authUser.id);
      reply.clearCookie(SESSION_COOKIE, { path: "/" });
      return reply.status(204).send();
    },
  );
}
