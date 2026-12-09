import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { approvals, runs, workspaceMembers } from "../db/schema.js";
import { requireAuth, requireMember } from "../auth.js";
import {
  createApproval,
  createGrant,
  decideApproval,
  evaluateForWorkspace,
  listApprovals,
  listGrants,
  revokeGrant,
  setKillSwitch,
} from "../kernel/service.js";
import { errorResponses, jsonSchema } from "../openapi.js";

/**
 * Kernel routes (M5): grants CRUD, policy evaluation, kill switch,
 * approvals. Workspace-scoped; non-members get 404 (no leaks).
 */

const CreateGrantSchema = z.object({
  installationId: z.string().uuid().optional(),
  agentSlug: z.string().max(120).optional(),
  scope: z.string().min(1).max(120),
  resourcePattern: z.string().min(1).max(200),
  risk: z.enum(["low", "medium", "high"]).default("medium"),
  frozen: z.boolean().default(false),
});

const EvaluateSchema = z.object({
  scope: z.string().min(1).max(120),
  resourcePattern: z.string().min(1).max(200),
  risk: z.enum(["low", "medium", "high"]),
  alwaysRequiresApproval: z.boolean().optional(),
  costMinor: z.number().int().nonnegative().optional(),
  spendCapMinor: z.number().int().nonnegative().nullable().optional(),
  untrustedText: z.string().max(20_000).optional(),
});

const KillSwitchSchema = z.object({ enabled: z.boolean() });

const CreateApprovalSchema = z.object({
  title: z.string().min(1).max(200),
  preview: z.string().min(1).max(2000),
  details: z.record(z.string(), z.unknown()).default({}),
  risk: z.enum(["low", "medium", "high"]).default("medium"),
  ttlMinutes: z.number().int().min(1).max(1440).default(30),
});

const DecideSchema = z.object({
  decision: z.enum(["approved", "edited", "denied"]),
});

const IdParamsSchema = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string" } },
} as const;

const GrantOutSchema = {
  type: "object",
  required: ["id", "scope", "resourcePattern", "risk", "state", "frozen"],
  properties: {
    id: { type: "string" },
    scope: { type: "string" },
    resourcePattern: { type: "string" },
    risk: { type: "string" },
    state: { type: "string" },
    frozen: { type: "boolean" },
    agentSlug: { type: ["string", "null"] },
  },
} as const;

const EvaluateOutSchema = {
  type: "object",
  required: ["outcome", "code", "reasons", "injectionFlags"],
  properties: {
    outcome: { type: "string", enum: ["allow", "deny", "needs_approval"] },
    code: { type: "string" },
    reasons: { type: "array", items: { type: "string" } },
    matchedGrantId: { type: "string" },
    injectionFlags: { type: "array", items: { type: "string" } },
  },
} as const;

const ApprovalOutSchema = {
  type: "object",
  required: ["id", "runId", "title", "state", "risk", "expiresAt"],
  properties: {
    id: { type: "string" },
    runId: { type: "string" },
    title: { type: "string" },
    preview: { type: "string" },
    risk: { type: "string" },
    state: { type: "string" },
    expiresAt: { type: "string" },
  },
} as const;

const err = (reply: import("fastify").FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } });

export function registerKernelRoutes(app: FastifyInstance, databaseUrl: string | undefined): void {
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
    return { db, workspaceId, role, actor: req.authUser.email, userId: req.authUser.id };
  };

  app.post(
    "/v1/workspaces/:id/grants",
    {
      preHandler: auth,
      schema: {
        params: IdParamsSchema,
        body: jsonSchema(CreateGrantSchema),
        response: { 201: GrantOutSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadMemberWorkspace(req, reply, ["owner", "admin"]);
      if (!ctx) return;
      const parsed = CreateGrantSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "scope, resourcePattern, and risk are required.");
      const row = await createGrant(ctx.db, { workspaceId: ctx.workspaceId, actor: ctx.actor, ...parsed.data });
      return reply.status(201).send({
        id: row.id,
        scope: row.scope,
        resourcePattern: row.resourcePattern,
        risk: row.risk,
        state: row.state,
        frozen: row.frozen,
        createdAt: row.createdAt.toISOString(),
      });
    },
  );

  app.get(
    "/v1/workspaces/:id/grants",
    {
      preHandler: auth,
      schema: {
        params: IdParamsSchema,
        querystring: {
          type: "object",
          properties: { state: { type: "string", enum: ["active", "revoked"] } },
        },
        response: { 200: { type: "object", required: ["items"], properties: { items: { type: "array", items: GrantOutSchema } } }, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadMemberWorkspace(req, reply);
      if (!ctx) return;
      const { state } = req.query as { state?: string };
      const items = await listGrants(ctx.db, ctx.workspaceId, state);
      return reply.send({
        items: items.map((g) => ({
          id: g.id,
          scope: g.scope,
          resourcePattern: g.resourcePattern,
          risk: g.risk,
          state: g.state,
          frozen: g.frozen,
          agentSlug: g.agentSlug,
        })),
      });
    },
  );

  app.delete(
    "/v1/workspaces/:id/grants/:grantId",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id", "grantId"], properties: { id: { type: "string" }, grantId: { type: "string" } } },
        response: { ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadMemberWorkspace(req, reply, ["owner", "admin"]);
      if (!ctx) return;
      const { grantId } = req.params as { grantId: string };
      const ok = await revokeGrant(ctx.db, { workspaceId: ctx.workspaceId, grantId, actor: ctx.actor });
      if (!ok) return err(reply, 404, "not_found", "Grant not found.");
      return reply.status(204).send();
    },
  );

  app.post(
    "/v1/workspaces/:id/policy/evaluate",
    {
      preHandler: auth,
      schema: {
        params: IdParamsSchema,
        body: jsonSchema(EvaluateSchema),
        response: { 200: EvaluateOutSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadMemberWorkspace(req, reply);
      if (!ctx) return;
      const parsed = EvaluateSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "scope, resourcePattern, and risk are required.");
      const result = await evaluateForWorkspace(ctx.db, ctx.workspaceId, parsed.data);
      if (!result) return err(reply, 404, "not_found", "Workspace not found.");
      return reply.send(result);
    },
  );

  app.patch(
    "/v1/workspaces/:id/kill-switch",
    {
      preHandler: auth,
      schema: {
        params: IdParamsSchema,
        body: jsonSchema(KillSwitchSchema),
        response: {
          200: {
            type: "object",
            required: ["workspaceId", "killSwitchEnabled"],
            properties: {
              workspaceId: { type: "string" },
              killSwitchEnabled: { type: "boolean" },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const ctx = await loadMemberWorkspace(req, reply, ["owner", "admin"]);
      if (!ctx) return;
      const parsed = KillSwitchSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "enabled (boolean) is required.");
      const ok = await setKillSwitch(ctx.db, { workspaceId: ctx.workspaceId, enabled: parsed.data.enabled, actor: ctx.actor });
      if (!ok) return err(reply, 404, "not_found", "Workspace not found.");
      return reply.send({ workspaceId: ctx.workspaceId, killSwitchEnabled: parsed.data.enabled });
    },
  );

  app.post(
    "/v1/workspaces/:id/runs/:runId/approvals",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id", "runId"], properties: { id: { type: "string" }, runId: { type: "string" } } },
        body: jsonSchema(CreateApprovalSchema),
        response: { 201: ApprovalOutSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadMemberWorkspace(req, reply);
      if (!ctx) return;
      const parsed = CreateApprovalSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "title, preview, and details are required.");
      const { runId } = req.params as { runId: string };
      const row = await createApproval(ctx.db, {
        workspaceId: ctx.workspaceId,
        runId,
        actor: ctx.actor,
        ...parsed.data,
      });
      if (!row) return err(reply, 404, "not_found", "Run not found.");
      return reply.status(201).send({
        id: row.id,
        runId: row.runId,
        title: row.title,
        state: row.state,
        risk: row.risk,
        expiresAt: row.expiresAt.toISOString(),
      });
    },
  );

  app.get(
    "/v1/workspaces/:id/approvals",
    {
      preHandler: auth,
      schema: {
        params: IdParamsSchema,
        querystring: {
          type: "object",
          properties: { state: { type: "string", enum: ["pending", "approved", "edited", "denied", "expired"] } },
        },
        response: { 200: { type: "object", required: ["items"], properties: { items: { type: "array", items: ApprovalOutSchema } } }, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadMemberWorkspace(req, reply);
      if (!ctx) return;
      const { state } = req.query as { state?: string };
      const items = await listApprovals(ctx.db, ctx.workspaceId, state);
      return reply.send({
        items: items.map((a) => ({
          id: a.id,
          runId: a.runId,
          title: a.title,
          preview: a.preview,
          risk: a.risk,
          state: a.state,
          expiresAt: a.expiresAt.toISOString(),
        })),
      });
    },
  );

  app.post(
    "/v1/approvals/:id/decide",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        body: jsonSchema(DecideSchema),
        response: {
          200: {
            type: "object",
            required: ["id", "state", "idempotent"],
            properties: {
              id: { type: "string" },
              state: { type: "string" },
              idempotent: { type: "boolean" },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db || !req.authUser) return err(reply, 503, "not_configured", "Database is not configured.");
      const parsed = DecideSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "decision is required.");
      const { id } = req.params as { id: string };

      // Membership: decide only if caller belongs to the approval's workspace.
      const approvalRows = await db.select().from(approvals).where(eq(approvals.id, id));
      const approval = approvalRows[0];
      if (!approval) return err(reply, 404, "not_found", "Approval not found.");
      const runRows = await db.select({ workspaceId: runs.workspaceId }).from(runs).where(eq(runs.id, approval.runId));
      const wsId = runRows[0]?.workspaceId;
      if (!wsId) return err(reply, 404, "not_found", "Approval not found.");
      const role = await requireMember(db, wsId, req.authUser.id);
      if (!role) return err(reply, 404, "not_found", "Approval not found.");

      // Self-approval guard: in multi-member workspaces the creator
      // cannot approve their own request (single-member personal
      // workspaces are exempt — owner approving own agent is the norm).
      if (approval.createdByActor && approval.createdByActor === req.authUser.email) {
        const members = await db
          .select({ userId: workspaceMembers.userId })
          .from(workspaceMembers)
          .where(eq(workspaceMembers.workspaceId, wsId));
        if (members.length > 1) {
          return err(reply, 403, "self_approval_forbidden", "Another workspace member must decide this approval.");
        }
      }

      const result = await decideApproval(db, {
        approvalId: id,
        decision: parsed.data.decision,
        actor: req.authUser.email,
      });
      if (result.status === "not_found") return err(reply, 404, "not_found", "Approval not found.");
      if (result.status === "expired") {
        return err(reply, 409, "conflict", "This approval has expired. Nothing was allowed.");
      }
      if (result.status === "conflict") {
        return err(reply, 409, "conflict", `Already decided as ${result.state}.`);
      }
      return reply.send({ id, state: result.state, idempotent: result.idempotent });
    },
  );
}
