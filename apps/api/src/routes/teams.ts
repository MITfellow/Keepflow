import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { TeamSchema } from "@agentstore/contracts";
import { getDb } from "../db/client.js";
import { users } from "../db/schema.js";
import { eq } from "drizzle-orm";
import { requireAuth, requireMember } from "../auth.js";
import { TeamError, executeTeam, getTeam, getTeamRun, installTeam, listTeams, resumeTeamRun } from "../teams/service.js";
import { TeamValidationError } from "../teams/dag.js";
import { getProvider, type ModelConfig } from "../runtime/provider.js";
import { errorResponses, jsonSchema } from "../openapi.js";

/**
 * Team routes (M11): public registry reads, admin import, combined
 * install, topo-ordered execution with shared budget, resume.
 */

const TeamRunOut = {
  type: "object",
  required: ["teamRunId", "teamSlug", "status", "costMinor", "nodes"],
  properties: {
    teamRunId: { type: "string" }, teamSlug: { type: "string" }, status: { type: "string" },
    costMinor: { type: "integer" }, budgetMinor: { type: ["integer", "null"] },
    nodes: {
      type: "array",
      items: {
        type: "object",
        required: ["agentSlug", "role", "runId", "status"],
        properties: {
          agentSlug: { type: "string" }, role: { type: "string" },
          runId: { type: "string" }, status: { type: "string" },
        },
      },
    },
  },
} as const;

const InstallTeamOut = {
  type: "object",
  required: ["team", "installations", "combinedPermissions"],
  properties: {
    team: jsonSchema(TeamSchema),
    installations: {
      type: "array",
      items: {
        type: "object",
        required: ["agentSlug", "installationId", "version"],
        properties: {
          agentSlug: { type: "string" }, installationId: { type: "string" }, version: { type: "string" },
        },
      },
    },
    combinedPermissions: {
      type: "array",
      items: {
        type: "object",
        required: ["agentSlug", "scope", "resourcePattern", "risk"],
        properties: {
          agentSlug: { type: "string" }, scope: { type: "string" },
          resourcePattern: { type: "string" }, risk: { type: "string" },
        },
      },
    },
  },
} as const;

const err = (reply: import("fastify").FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } });

export function registerTeamRoutes(
  app: FastifyInstance,
  databaseUrl: string | undefined,
  modelConfig: ModelConfig = {},
): void {
  const auth = requireAuth(databaseUrl);

  const loadMember = async (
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

  const teamErr = (reply: import("fastify").FastifyReply, e: unknown) => {
    if (e instanceof TeamValidationError) return err(reply, 400, e.code, e.message);
    if (e instanceof TeamError) return err(reply, e.code === "not_found" ? 404 : 400, e.code, e.message);
    throw e;
  };

  app.get(
    "/v1/teams",
    {
      schema: {
        response: {
          200: {
            type: "object",
            required: ["items", "nextCursor", "hasMore", "total"],
            properties: {
              items: { type: "array", items: jsonSchema(TeamSchema) },
              nextCursor: { type: ["string", "null"] },
              hasMore: { type: "boolean" },
              total: { type: "integer" },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (_req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const items = await listTeams(db);
      return reply.send({ items, nextCursor: null, hasMore: false, total: items.length });
    },
  );

  app.get(
    "/v1/teams/:slug",
    {
      schema: {
        params: { type: "object", required: ["slug"], properties: { slug: { type: "string" } } },
        response: { 200: jsonSchema(TeamSchema), ...errorResponses },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const { slug } = req.params as { slug: string };
      const team = await getTeam(db, slug);
      if (!team) return err(reply, 404, "not_found", "Team not found.");
      return reply.send(team);
    },
  );

  app.post(
    "/v1/teams",
    {
      preHandler: auth,
      schema: {
        body: { type: "object" },
        response: { 201: jsonSchema(TeamSchema), ...errorResponses },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db || !req.authUser) return err(reply, 503, "not_configured", "Database is not configured.");
      const me = await db.select({ role: users.role }).from(users).where(eq(users.id, req.authUser.id));
      if (me[0]?.role !== "admin") return err(reply, 403, "forbidden", "Team imports require an admin account.");
      try {
        const { importTeam } = await import("../teams/service.js");
        const team = await importTeam(db, req.body, req.authUser.email);
        return reply.status(201).send(team);
      } catch (e) {
        return teamErr(reply, e);
      }
    },
  );

  app.post(
    "/v1/workspaces/:id/teams/:slug/install",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id", "slug"], properties: { id: { type: "string" }, slug: { type: "string" } } },
        response: { 200: InstallTeamOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadMember(req, reply, ["owner", "admin"]);
      if (!ctx) return;
      const { slug } = req.params as { slug: string };
      try {
        const result = await installTeam(ctx.db, { workspaceId: ctx.workspaceId, teamSlug: slug, actor: ctx.actor });
        return reply.send(result);
      } catch (e) {
        return teamErr(reply, e);
      }
    },
  );

  app.post(
    "/v1/workspaces/:id/teams/:slug/runs",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id", "slug"], properties: { id: { type: "string" }, slug: { type: "string" } } },
        body: jsonSchema(z.object({ task: z.string().min(1).max(4000) })),
        response: { 201: TeamRunOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadMember(req, reply);
      if (!ctx) return;
      const parsed = z.object({ task: z.string().min(1).max(4000) }).safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "task is required.");
      const { slug } = req.params as { slug: string };
      try {
        const result = await executeTeam(
          ctx.db,
          { workspaceId: ctx.workspaceId, teamSlug: slug, task: parsed.data.task, actor: ctx.actor },
          getProvider(modelConfig),
        );
        return reply.status(201).send(result);
      } catch (e) {
        return teamErr(reply, e);
      }
    },
  );

  app.get(
    "/v1/workspaces/:id/team-runs/:runId",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id", "runId"], properties: { id: { type: "string" }, runId: { type: "string" } } },
        response: { 200: TeamRunOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadMember(req, reply);
      if (!ctx) return;
      const { runId } = req.params as { runId: string };
      const state = await getTeamRun(ctx.db, runId, ctx.workspaceId);
      if (!state) return err(reply, 404, "not_found", "Team run not found.");
      return reply.send(state);
    },
  );

  app.post(
    "/v1/workspaces/:id/team-runs/:runId/resume",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id", "runId"], properties: { id: { type: "string" }, runId: { type: "string" } } },
        response: { 200: TeamRunOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadMember(req, reply);
      if (!ctx) return;
      const { runId } = req.params as { runId: string };
      try {
        const result = await resumeTeamRun(ctx.db, runId, ctx.actor, getProvider(modelConfig), ctx.workspaceId);
        return reply.send(result);
      } catch (e) {
        return teamErr(reply, e);
      }
    },
  );
}
