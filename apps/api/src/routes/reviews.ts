import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { ReviewSchema, AgentSummarySchema } from "@agentstore/contracts";
import { getDb } from "../db/client.js";
import { users } from "../db/schema.js";
import { SESSION_COOKIE, hashToken, requireAuth } from "../auth.js";
import { sessions } from "../db/schema.js";
import { requireMember } from "../auth.js";
import { ReviewError, listReviews, toggleVote, upsertReview } from "../reviews/service.js";
import {
  computeRunStats,
  latestEvalResults,
  relatedAgents,
  runEvalSuite,
  trustForAgent,
} from "../evals/service.js";
import { getProvider, type ModelConfig } from "../runtime/provider.js";
import { errorResponses, jsonSchema } from "../openapi.js";

/**
 * Review + eval routes (M10): reviews list (public, optional auth for
 * votedHelpful), create/upsert (auth), helpful votes (auth), run stats,
 * trust score, eval suites + admin eval runs, related agents.
 */

const CreateReviewSchema = z.object({
  stars: z.number().int().min(1).max(5),
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(4000),
  tags: z.array(z.string().max(40)).max(10).optional(),
});

const err = (reply: import("fastify").FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } });

export function registerReviewRoutes(
  app: FastifyInstance,
  databaseUrl: string | undefined,
  modelConfig: ModelConfig = {},
): void {
  const auth = requireAuth(databaseUrl);

  /** Optional viewer: resolves session if present, never rejects. */
  const optionalUserId = async (req: import("fastify").FastifyRequest): Promise<string | null> => {
    const db = getDb(databaseUrl);
    if (!db) return null;
    const token = (req.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    if (!token) return null;
    const rows = await db.select().from(sessions).where(eq(sessions.tokenHash, hashToken(token)));
    const s = rows[0];
    if (!s || s.expiresAt.getTime() < Date.now()) return null;
    return s.userId;
  };

  app.get(
    "/v1/agents/:slug/reviews",
    {
      schema: {
        params: { type: "object", required: ["slug"], properties: { slug: { type: "string" } } },
        querystring: {
          type: "object",
          properties: { sort: { type: "string", enum: ["most_helpful", "newest", "highest", "lowest"] } },
        },
        response: {
          200: {
            type: "object",
            required: ["items", "nextCursor", "hasMore", "total"],
            properties: {
              items: { type: "array", items: jsonSchema(ReviewSchema) },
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
      const { slug } = req.params as { slug: string };
      const { sort } = req.query as { sort?: string };
      const viewer = await optionalUserId(req);
      const items = await listReviews(db, slug, sort ?? "most_helpful", viewer);
      return reply.send({ items, nextCursor: null, hasMore: false, total: items.length });
    },
  );

  app.post(
    "/v1/agents/:slug/reviews",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["slug"], properties: { slug: { type: "string" } } },
        body: jsonSchema(CreateReviewSchema),
        response: { 201: jsonSchema(ReviewSchema), ...errorResponses },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db || !req.authUser) return err(reply, 503, "not_configured", "Database is not configured.");
      const parsed = CreateReviewSchema.safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "stars (1–5), title, and body are required.");
      const { slug } = req.params as { slug: string };
      try {
        const review = await upsertReview(db, { agentSlug: slug, userId: req.authUser.id, ...parsed.data });
        return reply.status(201).send(review);
      } catch (e) {
        if (e instanceof ReviewError) {
          return err(reply, e.code === "not_found" ? 404 : 400, e.code, e.message);
        }
        throw e;
      }
    },
  );

  app.post(
    "/v1/reviews/:id/votes",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        response: {
          200: {
            type: "object",
            required: ["votedHelpful"],
            properties: { votedHelpful: { type: "boolean" }, helpfulCount: { type: "integer" } },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db || !req.authUser) return err(reply, 503, "not_configured", "Database is not configured.");
      const { id } = req.params as { id: string };
      try {
        const result = await toggleVote(db, { reviewId: id, userId: req.authUser.id });
        return reply.send(result);
      } catch (e) {
        if (e instanceof ReviewError) return err(reply, 404, e.code, e.message);
        throw e;
      }
    },
  );

const StatsOut = {
  type: "object",
  required: ["agentSlug", "total", "completed", "failed", "successRate", "sampleSize", "computedAt"],
  properties: {
    agentSlug: { type: "string" }, total: { type: "integer" }, completed: { type: "integer" },
    failed: { type: "integer" }, successRate: { type: ["number", "null"] },
    sampleSize: { type: "integer" }, computedAt: { type: "string" },
  },
} as const;

const TrustOut = {
  type: "object",
  required: ["score", "components", "computedAt", "note"],
  properties: {
    score: { type: ["integer", "null"] },
    components: {
      type: "object",
      required: ["successRate", "rating", "ratingCount", "evalScore", "sampleSize"],
      properties: {
        successRate: { type: ["number", "null"] }, rating: { type: ["number", "null"] },
        ratingCount: { type: "integer" }, evalScore: { type: ["number", "null"] },
        sampleSize: { type: "integer" },
      },
    },
    computedAt: { type: "string" }, note: { type: "string" },
  },
} as const;

const EvalRunOut = {
  type: "object",
  required: ["id", "suiteName", "version", "score", "sampleSize"],
  properties: {
    id: { type: "string" }, suiteName: { type: "string" }, version: { type: "string" },
    score: { type: "number" }, sampleSize: { type: "integer" },
  },
} as const;

  app.get(
    "/v1/agents/:slug/stats",
    {
      schema: {
        params: { type: "object", required: ["slug"], properties: { slug: { type: "string" } } },
        response: { 200: StatsOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const { slug } = req.params as { slug: string };
      return reply.send(await computeRunStats(db, slug));
    },
  );

  app.get(
    "/v1/agents/:slug/trust",
    {
      schema: {
        params: { type: "object", required: ["slug"], properties: { slug: { type: "string" } } },
        response: { 200: TrustOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const { slug } = req.params as { slug: string };
      const trust = await trustForAgent(db, slug);
      if (!trust) return err(reply, 404, "not_found", "Agent not found.");
      return reply.send(trust);
    },
  );

  app.get(
    "/v1/agents/:slug/evals",
    {
      schema: {
        params: { type: "object", required: ["slug"], properties: { slug: { type: "string" } } },
        response: {
          200: {
            type: "object",
            required: ["items"],
            properties: {
              items: {
                type: "array",
                items: {
                  type: "object",
                  required: ["name", "version", "score", "sampleSize", "date"],
                  properties: {
                    name: { type: "string" }, version: { type: "string" },
                    score: { type: "number" }, sampleSize: { type: "integer" },
                    date: { type: "string" },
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
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const { slug } = req.params as { slug: string };
      return reply.send({ items: await latestEvalResults(db, slug) });
    },
  );

  app.post(
    "/v1/agents/:slug/evals/run",
    {
      preHandler: auth,
      schema: {
        params: { type: "object", required: ["slug"], properties: { slug: { type: "string" } } },
        body: jsonSchema(z.object({ workspaceId: z.string().uuid(), suiteName: z.string().max(60).optional() })),
        response: { 200: EvalRunOut, ...errorResponses },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db || !req.authUser) return err(reply, 503, "not_configured", "Database is not configured.");
      // Admin-only: eval runs cost provider budget.
      const me = await db.select({ role: users.role }).from(users).where(eq(users.id, req.authUser.id));
      if (me[0]?.role !== "admin") {
        return err(reply, 403, "forbidden", "Eval runs require an admin account.");
      }
      const parsed = z.object({ workspaceId: z.string().uuid(), suiteName: z.string().max(60).optional() }).safeParse(req.body);
      if (!parsed.success) return err(reply, 400, "validation_error", "workspaceId is required.");
      const role = await requireMember(db, parsed.data.workspaceId, req.authUser.id);
      if (!role) return err(reply, 404, "not_found", "Workspace not found.");
      const { slug } = req.params as { slug: string };
      const row = await runEvalSuite(
        db,
        { workspaceId: parsed.data.workspaceId, agentSlug: slug, actor: req.authUser.email, suiteName: parsed.data.suiteName },
        getProvider(modelConfig),
      );
      if (!row) return err(reply, 404, "not_found", "Agent not found.");
      return reply.send({
        id: row.id, suiteName: row.suiteName, version: row.version,
        score: row.score / 10_000, sampleSize: row.sampleSize,
      });
    },
  );

  app.get(
    "/v1/agents/:slug/related",
    {
      schema: {
        params: { type: "object", required: ["slug"], properties: { slug: { type: "string" } } },
        response: {
          200: {
            type: "object",
            required: ["items"],
            properties: { items: { type: "array", items: jsonSchema(AgentSummarySchema) } },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const { slug } = req.params as { slug: string };
      const related = await relatedAgents(db, slug);
      if (!related) return err(reply, 404, "not_found", "Agent not found.");
      return reply.send({ items: related });
    },
  );
}
