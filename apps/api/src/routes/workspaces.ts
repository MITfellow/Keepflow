import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { and, desc, eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { users, workspaces, workspaceInvites, workspaceMembers } from "../db/schema.js";
import { hashToken, requireAuth, requireMember } from "../auth.js";
import { recordAudit } from "../audit.js";
import { errorResponses, jsonSchema } from "../openapi.js";

/**
 * Workspace routes (M1): create/list/get, members, invites.
 * Cross-tenant ids return 404 (never 403) — no existence leaks.
 */

const CreateWorkspaceSchema = z.object({ name: z.string().min(1).max(120) });
const AddMemberSchema = z.object({
  userId: z.string().uuid(),
  // Owners are minted only by the workspace creator flow — never via
  // member invites (admins cannot create peers with full control).
  role: z.enum(["admin", "member"]).default("member"),
});
const InviteSchema = z.object({
  email: z.string().email(),
  role: z.enum(["admin", "member"]).default("member"),
});

/** OpenAPI shapes matching the handlers below. */
const str = { type: "string" } as const;
const WorkspaceSummarySchema = {
  type: "object",
  required: ["id", "name", "countryRegion"],
  properties: { id: str, name: str, countryRegion: str, role: str },
} as const;
const WorkspaceDetailSchema = {
  type: "object",
  required: ["id", "name", "countryRegion", "defaultApprovalMode", "killSwitchEnabled"],
  properties: {
    id: str,
    name: str,
    countryRegion: str,
    defaultApprovalMode: str,
    killSwitchEnabled: { type: "boolean" },
    yourRole: str,
  },
} as const;
const IdParamsSchema = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string" } },
} as const;

const err = (reply: import("fastify").FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } });

export function registerWorkspaceRoutes(app: FastifyInstance, databaseUrl: string | undefined): void {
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
    return { db, workspaceId, role, userId: req.authUser.id, actor: req.authUser.email };
  };

  app.post(
    "/v1/workspaces",
    {
      preHandler: auth,
      schema: {
        body: jsonSchema(CreateWorkspaceSchema),
        response: { 201: WorkspaceDetailSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
    const parsed = CreateWorkspaceSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, "validation_error", "A workspace name is required.");
    const db = getDb(databaseUrl);
    if (!db || !req.authUser) return err(reply, 503, "not_configured", "Database is not configured.");
    const [ws] = await db
      .insert(workspaces)
      .values({ name: parsed.data.name, ownerId: req.authUser.id })
      .returning();
    if (!ws) return err(reply, 500, "server_error", "Could not create the workspace.");
    await db.insert(workspaceMembers).values({ workspaceId: ws.id, userId: req.authUser.id, role: "owner" });
    await recordAudit(db, {
      workspaceId: ws.id,
      actor: req.authUser.email,
      action: "workspace.created",
      target: "workspace",
      inputSummary: { name: parsed.data.name },
      result: "ok",
    });
    return reply.status(201).send({
      id: ws.id,
      name: ws.name,
      countryRegion: ws.countryRegion,
      defaultApprovalMode: ws.defaultApprovalMode,
      killSwitchEnabled: ws.killSwitchEnabled,
    });
  });

  app.get(
    "/v1/workspaces",
    {
      preHandler: auth,
      schema: {
        response: {
          200: {
            type: "object",
            required: ["items"],
            properties: { items: { type: "array", items: WorkspaceSummarySchema } },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
    const db = getDb(databaseUrl);
    if (!db || !req.authUser) return err(reply, 503, "not_configured", "Database is not configured.");
    const rows = await db
      .select({ workspace: workspaces, role: workspaceMembers.role })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
      .where(eq(workspaceMembers.userId, req.authUser.id))
      .orderBy(desc(workspaces.createdAt));
    return reply.send({
      items: rows.map((r) => ({
        id: r.workspace.id,
        name: r.workspace.name,
        role: r.role,
        countryRegion: r.workspace.countryRegion,
      })),
    });
  });

  app.get(
    "/v1/workspaces/:id",
    {
      preHandler: auth,
      schema: {
        params: IdParamsSchema,
        response: { 200: WorkspaceDetailSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
    const ctx = await loadMemberWorkspace(req, reply);
    if (!ctx) return;
    const rows = await ctx.db.select().from(workspaces).where(eq(workspaces.id, ctx.workspaceId));
    const ws = rows[0];
    if (!ws) return err(reply, 404, "not_found", "Workspace not found.");
    return reply.send({
      id: ws.id,
      name: ws.name,
      countryRegion: ws.countryRegion,
      defaultApprovalMode: ws.defaultApprovalMode,
      killSwitchEnabled: ws.killSwitchEnabled,
      yourRole: ctx.role,
    });
  });

  app.get(
    "/v1/workspaces/:id/members",
    {
      preHandler: auth,
      schema: {
        params: IdParamsSchema,
        response: {
          200: {
            type: "object",
            required: ["items"],
            properties: {
              items: {
                type: "array",
                items: {
                  type: "object",
                  required: ["userId", "email", "name", "role", "joinedAt"],
                  properties: {
                    userId: str,
                    email: str,
                    name: str,
                    role: str,
                    joinedAt: str,
                  },
                },
              },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
    const ctx = await loadMemberWorkspace(req, reply);
    if (!ctx) return;
    const rows = await ctx.db
      .select({ member: workspaceMembers, user: users })
      .from(workspaceMembers)
      .innerJoin(users, eq(workspaceMembers.userId, users.id))
      .where(eq(workspaceMembers.workspaceId, ctx.workspaceId));
    return reply.send({
      items: rows.map((r) => ({
        userId: r.user.id,
        email: r.user.email,
        name: r.user.name,
        role: r.member.role,
        joinedAt: r.member.createdAt.toISOString(),
      })),
    });
  });

  app.post(
    "/v1/workspaces/:id/members",
    {
      preHandler: auth,
      schema: {
        params: IdParamsSchema,
        body: jsonSchema(AddMemberSchema),
        response: {
          201: {
            type: "object",
            required: ["userId", "role"],
            properties: { userId: str, role: str },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
    const ctx = await loadMemberWorkspace(req, reply, ["owner", "admin"]);
    if (!ctx) return;
    const parsed = AddMemberSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, "validation_error", "userId and a valid role are required.");
    const { userId, role } = parsed.data;
    // Assigning the admin role itself requires an existing owner.
    if (role === "admin") {
      const callerRole = await requireMember(ctx.db, ctx.workspaceId, ctx.userId, ["owner"]);
      if (!callerRole) return err(reply, 404, "not_found", "Workspace not found.");
    }
    const target = await ctx.db.select({ id: users.id }).from(users).where(eq(users.id, userId));
    if (target.length === 0) return err(reply, 404, "not_found", "User not found.");
    const existing = await ctx.db
      .select()
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, ctx.workspaceId), eq(workspaceMembers.userId, userId)));
    if (existing.length > 0) return err(reply, 409, "conflict", "That user is already a member.");
    await ctx.db.insert(workspaceMembers).values({ workspaceId: ctx.workspaceId, userId, role });
    await recordAudit(ctx.db, {
      workspaceId: ctx.workspaceId,
      actor: ctx.actor,
      action: "member.added",
      target: "member",
      inputSummary: { userId, role },
      result: "ok",
    });
    return reply.status(201).send({ userId, role });
  });

  app.post(
    "/v1/workspaces/:id/invites",
    {
      preHandler: auth,
      schema: {
        params: IdParamsSchema,
        body: jsonSchema(InviteSchema),
        response: {
          201: {
            type: "object",
            required: ["expiresAt", "emailSent"],
            properties: {
              inviteId: { type: ["string", "null"] },
              expiresAt: str,
              emailSent: { type: "boolean" },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
    const ctx = await loadMemberWorkspace(req, reply, ["owner", "admin"]);
    if (!ctx) return;
    const parsed = InviteSchema.safeParse(req.body);
    if (!parsed.success) return err(reply, 400, "validation_error", "A valid email and role are required.");
    const token = randomBytes(24).toString("hex");
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const [invite] = await ctx.db
      .insert(workspaceInvites)
      .values({
        workspaceId: ctx.workspaceId,
        email: parsed.data.email.toLowerCase(),
        role: parsed.data.role,
        tokenHash: hashToken(token),
        expiresAt,
      })
      .returning({ id: workspaceInvites.id });
    await recordAudit(ctx.db, {
      workspaceId: ctx.workspaceId,
      actor: ctx.actor,
      action: "invite.created",
      target: "invite",
      inputSummary: { email: parsed.data.email.toLowerCase(), role: parsed.data.role },
      result: "ok",
    });
    // The token itself travels by email; SMTP is not configured yet, so
    // the response carries only the id + expiry (honest: no fake send).
    return reply.status(201).send({
      inviteId: invite?.id,
      expiresAt: expiresAt.toISOString(),
      emailSent: false,
    });
  });

  app.get(
    "/v1/workspaces/:id/invites",
    {
      preHandler: auth,
      schema: {
        params: IdParamsSchema,
        response: {
          200: {
            type: "object",
            required: ["items"],
            properties: {
              items: {
                type: "array",
                items: {
                  type: "object",
                  required: ["inviteId", "email", "role", "expiresAt"],
                  properties: {
                    inviteId: str,
                    email: str,
                    role: str,
                    expiresAt: str,
                  },
                },
              },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
    const ctx = await loadMemberWorkspace(req, reply, ["owner", "admin"]);
    if (!ctx) return;
    const rows = await ctx.db
      .select()
      .from(workspaceInvites)
      .where(eq(workspaceInvites.workspaceId, ctx.workspaceId))
      .orderBy(desc(workspaceInvites.createdAt));
    return reply.send({
      items: rows
        .filter((r) => !r.acceptedAt)
        .map((r) => ({
          inviteId: r.id,
          email: r.email,
          role: r.role,
          expiresAt: r.expiresAt.toISOString(),
        })),
    });
  });

  app.delete(
    "/v1/workspaces/:id/invites/:inviteId",
    {
      preHandler: auth,
      schema: {
        params: {
          type: "object",
          required: ["id", "inviteId"],
          properties: { id: { type: "string" }, inviteId: { type: "string" } },
        },
        response: { ...errorResponses },
      },
    },
    async (req, reply) => {
    const ctx = await loadMemberWorkspace(req, reply, ["owner", "admin"]);
    if (!ctx) return;
    const { inviteId } = req.params as { inviteId: string };
    await ctx.db
      .delete(workspaceInvites)
      .where(and(eq(workspaceInvites.id, inviteId), eq(workspaceInvites.workspaceId, ctx.workspaceId)));
    return reply.status(204).send();
  });
}
