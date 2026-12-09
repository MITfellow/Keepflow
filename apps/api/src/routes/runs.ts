import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { RunSummarySchema } from "@agentstore/contracts";
import { getDb } from "../db/client.js";
import { runs } from "../db/schema.js";
import { requireAuth, requireMember } from "../auth.js";
import { eq } from "drizzle-orm";
import {
  RunError,
  createRun,
  executeRun,
  getRunEvents,
  listRuns,
  resumeRun,
  stopRun,
} from "../runtime/service.js";
import { getProvider, type ModelConfig } from "../runtime/provider.js";
import { errorResponses, jsonSchema } from "../openapi.js";

/**
 * Run routes (M7): create+execute (sync v1; worker queue later),
 * list/detail/events (+SSE replay), resume after approval, stop.
 * Execution is synchronous in-request for the deterministic provider;
 * the lifecycle/events model is identical when a worker takes over.
 */

const CreateRunSchema = z.object({
  agentSlug: z.string().min(1).max(120),
  task: z.string().min(1).max(4000),
  idempotencyKey: z.string().max(200).optional(),
});

const RunOutSchema = {
  type: "object",
  required: ["id", "status"],
  properties: {
    id: { type: "string" },
    status: { type: "string" },
    agentSlug: { type: "string" },
    costMinor: { type: "integer" },
    deduped: { type: "boolean" },
    output: {},
  },
} as const;

const err = (reply: import("fastify").FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } });

export function registerRunRoutes(
  app: FastifyInstance,
  databaseUrl: string | undefined,
  modelConfig: ModelConfig = {},
): void {
  const auth = requireAuth(databaseUrl);

  const loadMemberWorkspace = async (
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
    return { db, actor: req.authUser.email };
  };

  const loadRun = async (req: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply) => {
    const db = getDb(databaseUrl);
    if (!db || !req.authUser) {
      err(reply, 503, "not_configured", "Database is not configured.");
      return null;
    }
    const { id } = req.params as { id: string };
    const rows = await db.select().from(runs).where(eq(runs.id, id));
    const run = rows[0];
    if (!run) {
      err(reply, 404, "not_found", "Run not found.");
      return null;
    }
    const role = await requireMember(db, run.workspaceId, req.authUser.id);
    if (!role) {
      err(reply, 404, "not_found", "Run not found.");
      return null;
    }
    return { db, run, actor: req.authUser.email };
  };

  app.post(
    "/v1/workspaces/:id/runs",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        body: jsonSchema(CreateRunSchema),
        response: { 201: RunOutSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      const { id: workspaceId } = req.params as { id: string };
      const ctx = await loadMemberWorkspace(req, reply, workspaceId);
      if (!ctx) return;
      const parsed = CreateRunSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "agentSlug and task are required.");
      try {
        const { run, deduped } = await createRun(ctx.db, {
          workspaceId,
          actor: ctx.actor,
          ...parsed.data,
        });
        if (deduped) {
          return reply.status(200).send({ id: run.id, status: run.status, deduped: true });
        }
        const provider = getProvider(modelConfig);
        const finished = await executeRun(ctx.db, run.id, provider, ctx.actor);
        return reply.status(201).send({
          id: finished.id,
          status: finished.status,
          costMinor: finished.costMinor,
          output: finished.output ?? undefined,
        });
      } catch (e) {
        if (e instanceof RunError && e.code === "not_found") {
          return err(reply, 404, "not_found", e.message);
        }
        throw e;
      }
    },
  );

  app.get(
    "/v1/runs",
    {
      preHandler: auth,
      schema: {
        querystring: {
          type: "object",
          required: ["workspaceId"],
          properties: {
            workspaceId: { type: "string" },
            status: { type: "string" },
          },
        },
        response: {
          200: {
            type: "object",
            required: ["items", "nextCursor", "hasMore", "total"],
            properties: {
              items: { type: "array", items: jsonSchema(RunSummarySchema) },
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
      const { workspaceId, status } = req.query as { workspaceId: string; status?: string };
      const ctx = await loadMemberWorkspace(req, reply, workspaceId);
      if (!ctx) return;
      const items = await listRuns(ctx.db, workspaceId, status);
      return reply.send({ items, nextCursor: null, hasMore: false, total: items.length });
    },
  );

  app.get(
    "/v1/runs/:id",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: { 200: RunOutSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadRun(req, reply);
      if (!ctx) return;
      return reply.send({
        id: ctx.run.id,
        status: ctx.run.status,
        costMinor: ctx.run.costMinor,
        output: ctx.run.output ?? undefined,
      });
    },
  );

  app.get(
    "/v1/runs/:id/events",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: {
          200: {
            type: "object",
            required: ["items"],
            properties: { items: { type: "array", items: {} } },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const ctx = await loadRun(req, reply);
      if (!ctx) return;
      const items = await getRunEvents(ctx.db, ctx.run.id);
      return reply.send({ items });
    },
  );

  app.get(
    "/v1/runs/:id/events/stream",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
      },
    },
    async (req, reply) => {
      const ctx = await loadRun(req, reply);
      if (!ctx) return;
      const items = await getRunEvents(ctx.db, ctx.run.id);
      reply.hijack();
      reply.raw.setHeader("content-type", "text/event-stream");
      reply.raw.setHeader("cache-control", "no-cache");
      for (const item of items) {
        reply.raw.write(`data: ${JSON.stringify(item)}\n\n`);
      }
      reply.raw.end();
    },
  );

  app.post(
    "/v1/runs/:id/resume",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: { 200: RunOutSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadRun(req, reply);
      if (!ctx) return;
      const resumed = await resumeRun(ctx.db, ctx.run.id, ctx.actor);
      return reply.send({
        id: resumed.id,
        status: resumed.status,
        costMinor: resumed.costMinor,
        output: resumed.output ?? undefined,
      });
    },
  );

  app.post(
    "/v1/runs/:id/stop",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: { 200: RunOutSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      const ctx = await loadRun(req, reply);
      if (!ctx) return;
      const started = performance.now();
      const stopped = await stopRun(ctx.db, ctx.run.id, ctx.actor);
      return reply.send({
        id: stopped.id,
        status: stopped.status,
        costMinor: stopped.costMinor,
        // Stop bound evidence (roadmap gate ≤5s): measured in-handler.
        stopLatencyMs: Math.round(performance.now() - started),
      });
    },
  );
}
