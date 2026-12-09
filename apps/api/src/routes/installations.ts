import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { desc, eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { workspaceMembers, workspaces } from "../db/schema.js";
import { requireAuth, requireMember } from "../auth.js";
import { getProvider, type ModelConfig } from "../runtime/provider.js";
import {
  InstallationError,
  applyUpdate,
  createSchedule,
  installAgent,
  joinWaitlist,
  listInstallations,
  listSchedules,
  listWaitlist,
  patchInstallation,
  patchSchedule,
  removeInstallation,
  runDueSchedules,
  startTrial,
} from "../installations/service.js";
import { errorResponses, jsonSchema } from "../openapi.js";

/**
 * Installation routes (M9): pin/version/configure/update/remove,
 * trials (dry-run), schedules, waitlist — plus workspace-less aliases
 * the web client already speaks (/v1/installations, /v1/updates,
 * /v1/agents/:slug/trials), resolved to the caller's newest workspace.
 */

const InstallSchema = z.object({
  agentSlug: z.string().min(1).max(120),
  version: z.string().max(40).optional(),
  approvalMode: z.enum(["ask_every_time", "ask_risky", "autonomous"]).optional(),
  spendCapMinor: z.number().int().nonnegative().nullable().optional(),
  customInstructions: z.string().max(4000).optional(),
});
const PatchInstallationSchema = z.object({
  state: z.enum(["active", "paused"]).optional(),
  approvalMode: z.enum(["ask_every_time", "ask_risky", "autonomous"]).optional(),
  spendCapMinor: z.number().int().nonnegative().nullable().optional(),
  customInstructions: z.string().max(4000).optional(),
});
const TrialSchema = z.object({ task: z.string().min(1).max(4000) });
const ScheduleSchema = z.object({
  installationId: z.string().uuid(),
  task: z.string().min(1).max(4000),
  kind: z.enum(["once", "cron", "trigger"]),
  label: z.string().min(1).max(200),
  cronExpr: z.string().max(120).optional(),
  runAt: z.string().max(60).optional(),
});
const PatchScheduleSchema = z.object({
  state: z.enum(["active", "paused", "deleted"]).optional(),
  label: z.string().max(200).optional(),
  task: z.string().max(4000).optional(),
});
const WaitlistSchema = z.object({
  email: z.string().email(),
  workspaceId: z.string().uuid().optional(),
});
const ApplySchema = z.object({ installationId: z.string().uuid() });

const ScheduleOut = {
  type: "object",
  required: ["id", "agentSlug", "kind", "label", "state"],
  properties: {
    id: { type: "string" }, agentSlug: { type: "string" }, kind: { type: "string" },
    label: { type: "string" }, cronExpr: { type: ["string", "null"] }, task: { type: "string" },
    state: { type: "string" },
    nextRunAt: { type: ["string", "null"] }, lastRunAt: { type: ["string", "null"] },
  },
} as const;

const InstallationOut = {
  type: "object",
  required: ["id", "agentSlug", "agentName", "version", "state"],
  properties: {
    id: { type: "string" }, agentSlug: { type: "string" }, agentName: { type: "string" },
    version: { type: "string" }, state: { type: "string" },
    approvalMode: { type: "string" },
    spendCapMinor: { type: ["integer", "null"] },
    schedule: {
      type: ["object", "null"],
      properties: {
        id: { type: "string" }, agentSlug: { type: "string" }, kind: { type: "string" },
        label: { type: "string" }, state: { type: "string" }, nextRunAt: { type: ["string", "null"] },
      },
    },
    updateAvailable: { type: "boolean" },
    newScopes: { type: "array", items: { type: "string" } },
  },
} as const;

const err = (reply: import("fastify").FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } });

export function registerInstallationRoutes(
  app: FastifyInstance,
  databaseUrl: string | undefined,
  modelConfig: ModelConfig = {},
): void {
  const auth = requireAuth(databaseUrl);

  const loadMember = async (
    req: import("fastify").FastifyRequest,
    reply: import("fastify").FastifyReply,
    workspaceId: string,
    roles?: Array<"owner" | "admin" | "member">,
  ) => {
    const db = getDb(databaseUrl);
    if (!db || !req.authUser) {
      err(reply, 503, "not_configured", "Database is not configured.");
      return null;
    }
    const role = await requireMember(db, workspaceId, req.authUser.id, roles);
    if (!role) {
      err(reply, 404, "not_found", "Workspace not found.");
      return null;
    }
    return { db, workspaceId, actor: req.authUser.email };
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

  /** Alias mutations (install/patch/remove/apply) are owner/admin only. */
  const requireAliasAdmin = async (
    ctx: { db: NonNullable<ReturnType<typeof getDb>>; workspaceId: string; userId: string },
    reply: import("fastify").FastifyReply,
  ): Promise<boolean> => {
    const role = await requireMember(ctx.db, ctx.workspaceId, ctx.userId, ["owner", "admin"]);
    if (!role) {
      err(reply, 404, "not_found", "Workspace not found.");
      return false;
    }
    return true;
  };

  const instErr = (reply: import("fastify").FastifyReply, e: unknown) => {
    if (e instanceof InstallationError) {
      const status = e.code === "not_found" ? 404 : e.code === "trial_exhausted" ? 403 : 400;
      return err(reply, status, e.code, e.message);
    }
    throw e;
  };

  const scheduleOut = (s: {
    id: string; agentSlug: string; kind: string; label: string; cronExpr: string | null;
    state: string; nextRunAt: Date | null; lastRunAt: Date | null; task: string;
  }) => ({
    id: s.id, agentSlug: s.agentSlug, kind: s.kind, label: s.label,
    cronExpr: s.cronExpr, task: s.task, state: s.state,
    nextRunAt: s.nextRunAt?.toISOString() ?? null,
    lastRunAt: s.lastRunAt?.toISOString() ?? null,
  });

  // --- Workspace-scoped -------------------------------------------------

  app.post(
    "/v1/workspaces/:id/installations",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        body: jsonSchema(InstallSchema),
        response: { 201: InstallationOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const ctx = await loadMember(req, reply, id, ["owner", "admin"]);
      if (!ctx) return;
      const parsed = InstallSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "agentSlug is required.");
      try {
        const { installation } = await installAgent(ctx.db, { workspaceId: id, actor: ctx.actor, ...parsed.data });
        const list = await listInstallations(ctx.db, id);
        const out = list.find((i) => i.id === installation.id);
        return reply.status(201).send(out ?? { id: installation.id, agentSlug: parsed.data.agentSlug, agentName: parsed.data.agentSlug, version: "", state: installation.state });
      } catch (e) {
        return instErr(reply, e);
      }
    },
  );

  app.get(
    "/v1/workspaces/:id/installations",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: { 200: { type: "array", items: InstallationOut }, ...errorResponses },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const ctx = await loadMember(req, reply, id);
      if (!ctx) return;
      return reply.send(await listInstallations(ctx.db, id));
    },
  );

  app.patch(
    "/v1/workspaces/:id/installations/:installationId",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id", "installationId"], properties: { id: { type: "string" }, installationId: { type: "string" } } },
        body: jsonSchema(PatchInstallationSchema),
        response: { 200: InstallationOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const { id, installationId } = req.params as { id: string; installationId: string };
      const ctx = await loadMember(req, reply, id, ["owner", "admin"]);
      if (!ctx) return;
      const parsed = PatchInstallationSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "Nothing valid to update.");
      const updated = await patchInstallation(ctx.db, { workspaceId: id, installationId, actor: ctx.actor, ...parsed.data });
      if (!updated) return err(reply, 404, "not_found", "Installation not found.");
      const list = await listInstallations(ctx.db, id);
      return reply.send(list.find((i) => i.id === installationId) ?? updated);
    },
  );

  app.delete(
    "/v1/workspaces/:id/installations/:installationId",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id", "installationId"], properties: { id: { type: "string" }, installationId: { type: "string" } } },
        response: { ...errorResponses },
      },
    },
    async (req, reply) => {
      const { id, installationId } = req.params as { id: string; installationId: string };
      const ctx = await loadMember(req, reply, id, ["owner", "admin"]);
      if (!ctx) return;
      const ok = await removeInstallation(ctx.db, { workspaceId: id, installationId, actor: ctx.actor });
      if (!ok) return err(reply, 404, "not_found", "Installation not found.");
      return reply.status(204).send();
    },
  );

  app.get(
    "/v1/workspaces/:id/updates",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: { 200: { type: "array", items: InstallationOut }, ...errorResponses },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const ctx = await loadMember(req, reply, id);
      if (!ctx) return;
      const all = await listInstallations(ctx.db, id);
      return reply.send(all.filter((i) => i.updateAvailable));
    },
  );

  app.post(
    "/v1/workspaces/:id/updates/apply",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        body: jsonSchema(ApplySchema),
        response: {
          200: {
            type: "object",
            required: ["updated"],
            properties: {
              updated: { type: "boolean" },
              needsApproval: { type: "boolean" },
              approvalId: { type: "string" },
              newScopes: { type: "array", items: { type: "string" } },
              version: { type: "string" },
              reason: { type: "string" },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const ctx = await loadMember(req, reply, id, ["owner", "admin"]);
      if (!ctx) return;
      const parsed = ApplySchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "installationId is required.");
      try {
        const result = await applyUpdate(ctx.db, { workspaceId: id, installationId: parsed.data.installationId, actor: ctx.actor });
        return reply.send(result);
      } catch (e) {
        return instErr(reply, e);
      }
    },
  );

  app.post(
    "/v1/workspaces/:id/agents/:slug/trials",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id", "slug"], properties: { id: { type: "string" }, slug: { type: "string" } } },
        body: jsonSchema(TrialSchema),
        response: {
          200: {
            type: "object",
            required: ["runId", "trialsLeft", "status"],
            properties: {
              runId: { type: "string" }, trialsLeft: { type: "integer" },
              status: { type: "string" }, output: {},
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const { id, slug } = req.params as { id: string; slug: string };
      const ctx = await loadMember(req, reply, id);
      if (!ctx) return;
      const parsed = TrialSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "task is required.");
      try {
        const result = await startTrial(ctx.db, { workspaceId: id, agentSlug: slug, task: parsed.data.task, actor: ctx.actor }, getProvider(modelConfig));
        return reply.send(result);
      } catch (e) {
        return instErr(reply, e);
      }
    },
  );

  app.post(
    "/v1/workspaces/:id/schedules",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        body: jsonSchema(ScheduleSchema),
        response: { 201: ScheduleOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const ctx = await loadMember(req, reply, id);
      if (!ctx) return;
      const parsed = ScheduleSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "installationId, task, kind, and label are required.");
      try {
        const row = await createSchedule(ctx.db, { workspaceId: id, actor: ctx.actor, ...parsed.data });
        return reply.status(201).send(scheduleOut(row));
      } catch (e) {
        return instErr(reply, e);
      }
    },
  );

  app.get(
    "/v1/workspaces/:id/schedules",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        querystring: { type: "object", properties: { installationId: { type: "string" } } },
        response: {
          200: { type: "object", required: ["items"], properties: { items: { type: "array", items: ScheduleOut } } },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const ctx = await loadMember(req, reply, id);
      if (!ctx) return;
      const { installationId } = req.query as { installationId?: string };
      const rows = await listSchedules(ctx.db, id, installationId);
      return reply.send({ items: rows.map(scheduleOut) });
    },
  );

  app.patch(
    "/v1/workspaces/:id/schedules/:scheduleId",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id", "scheduleId"], properties: { id: { type: "string" }, scheduleId: { type: "string" } } },
        body: jsonSchema(PatchScheduleSchema),
        response: { 200: ScheduleOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const { id, scheduleId } = req.params as { id: string; scheduleId: string };
      const ctx = await loadMember(req, reply, id);
      if (!ctx) return;
      const parsed = PatchScheduleSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "Nothing valid to update.");
      const row = await patchSchedule(ctx.db, { workspaceId: id, scheduleId, actor: ctx.actor, ...parsed.data });
      if (!row) return err(reply, 404, "not_found", "Schedule not found.");
      return reply.send(scheduleOut(row));
    },
  );

  app.post(
    "/v1/workspaces/:id/schedules/run-due",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: {
          200: {
            type: "object",
            required: ["executed", "skipped"],
            properties: {
              executed: { type: "array", items: { type: "string" } },
              skipped: {
                type: "array",
                items: {
                  type: "object",
                  required: ["scheduleId", "reason"],
                  properties: { scheduleId: { type: "string" }, reason: { type: "string" } },
                },
              },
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
      const result = await runDueSchedules(ctx.db, id, getProvider(modelConfig), ctx.actor);
      return reply.send(result);
    },
  );

  app.get(
    "/v1/workspaces/:id/waitlist",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: {
          200: {
            type: "object",
            required: ["items"],
            properties: {
              items: {
                type: "array",
                items: {
                  type: "object",
                  required: ["id", "agentSlug", "email", "createdAt"],
                  properties: {
                    id: { type: "string" }, agentSlug: { type: "string" },
                    email: { type: "string" }, createdAt: { type: "string" },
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
      const { id } = req.params as { id: string };
      const ctx = await loadMember(req, reply, id);
      if (!ctx) return;
      const rows = await listWaitlist(ctx.db, id);
      return reply.send({
        items: rows.map((r) => ({ id: r.id, agentSlug: r.agentSlug, email: r.email, createdAt: r.createdAt.toISOString() })),
      });
    },
  );

  // --- Public waitlist ---------------------------------------------------

  app.post(
    "/v1/agents/:slug/waitlist",
    {
      schema: {
        params: { type: "object", required: ["slug"], properties: { slug: { type: "string" } } },
        body: jsonSchema(WaitlistSchema),
        response: {
          200: {
            type: "object",
            required: ["waitlisted"],
            properties: { waitlisted: { type: "boolean" }, deduped: { type: "boolean" } },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const { slug } = req.params as { slug: string };
      const parsed = WaitlistSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "A valid email is required.");
      const result = await joinWaitlist(db, { agentSlug: slug, email: parsed.data.email, workspaceId: parsed.data.workspaceId ?? null });
      return reply.send(result);
    },
  );

  // --- Workspace-less aliases (web client shapes) ------------------------

  app.get("/v1/installations", { preHandler: auth }, async (req, reply) => {
    const ctx = await resolveNewest(req, reply);
    if (!ctx) return;
    return reply.send(await listInstallations(ctx.db, ctx.workspaceId));
  });

  app.post(
    "/v1/installations",
    { preHandler: auth, schema: { body: jsonSchema(InstallSchema) } },
    async (req, reply) => {
      const ctx = await resolveNewest(req, reply);
      if (!ctx) return;
      if (!(await requireAliasAdmin(ctx, reply))) return;
      const parsed = InstallSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "agentSlug is required.");
      try {
        const { installation } = await installAgent(ctx.db, { workspaceId: ctx.workspaceId, actor: ctx.actor, ...parsed.data });
        const list = await listInstallations(ctx.db, ctx.workspaceId);
        return reply.status(201).send(list.find((i) => i.id === installation.id));
      } catch (e) {
        return instErr(reply, e);
      }
    },
  );

  app.patch(
    "/v1/installations/:id",
    { preHandler: auth, schema: { body: jsonSchema(PatchInstallationSchema) } },
    async (req, reply) => {
      const ctx = await resolveNewest(req, reply);
      if (!ctx) return;
      if (!(await requireAliasAdmin(ctx, reply))) return;
      const { id } = req.params as { id: string };
      const parsed = PatchInstallationSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "Nothing valid to update.");
      const updated = await patchInstallation(ctx.db, { workspaceId: ctx.workspaceId, installationId: id, actor: ctx.actor, ...parsed.data });
      if (!updated) return err(reply, 404, "not_found", "Installation not found.");
      const list = await listInstallations(ctx.db, ctx.workspaceId);
      return reply.send(list.find((i) => i.id === id));
    },
  );

  app.delete(
    "/v1/installations/:id",
    { preHandler: auth },
    async (req, reply) => {
      const ctx = await resolveNewest(req, reply);
      if (!ctx) return;
      if (!(await requireAliasAdmin(ctx, reply))) return;
      const { id } = req.params as { id: string };
      const ok = await removeInstallation(ctx.db, { workspaceId: ctx.workspaceId, installationId: id, actor: ctx.actor });
      if (!ok) return err(reply, 404, "not_found", "Installation not found.");
      return reply.status(204).send();
    },
  );

  app.get("/v1/updates", { preHandler: auth }, async (req, reply) => {
    const ctx = await resolveNewest(req, reply);
    if (!ctx) return;
    const all = await listInstallations(ctx.db, ctx.workspaceId);
    return reply.send(all.filter((i) => i.updateAvailable));
  });

  app.post("/v1/updates/apply", { preHandler: auth }, async (req, reply) => {
    const ctx = await resolveNewest(req, reply);
    if (!ctx) return;
    if (!(await requireAliasAdmin(ctx, reply))) return;
    const all = await listInstallations(ctx.db, ctx.workspaceId);
    let updated = false;
    for (const inst of all.filter((i) => i.updateAvailable)) {
      try {
        const r = await applyUpdate(ctx.db, { workspaceId: ctx.workspaceId, installationId: inst.id, actor: ctx.actor });
        if ("updated" in r && r.updated) updated = true;
      } catch {
        // Per-installation failures don't block others; surfaced via GET /updates.
      }
    }
    return reply.send({ updated });
  });

  app.post(
    "/v1/agents/:slug/trials",
    { preHandler: auth, schema: { body: jsonSchema(TrialSchema) } },
    async (req, reply) => {
      const ctx = await resolveNewest(req, reply);
      if (!ctx) return;
      const { slug } = req.params as { slug: string };
      const parsed = TrialSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "task is required.");
      try {
        const result = await startTrial(ctx.db, { workspaceId: ctx.workspaceId, agentSlug: slug, task: parsed.data.task, actor: ctx.actor }, getProvider(modelConfig));
        return reply.send({ runId: result.runId, trialsLeft: result.trialsLeft });
      } catch (e) {
        return instErr(reply, e);
      }
    },
  );
}
