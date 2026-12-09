// @ts-nocheck
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  AgentDetailSchema,
  AgentSummarySchema,
  PageSchema,
  PricingModelSchema,
  PublisherSchema,
} from "@agentstore/contracts";
import { getDb } from "../db/client.js";
import {
  ImportError,
  getAgentDetail,
  getPublisher,
  listCatalog,
  listCategories,
} from "../catalog/service.js";
import { errorResponses, jsonSchema } from "../openapi.js";

/**
 * Public catalog API (M2): published, non-suspended versions only.
 * Draft/submitted/suspended content is never exposed here.
 */

const CatalogQuerySchema = z.object({
  q: z.string().max(300).optional(),
  category: z.string().max(64).optional(),
  pricingModel: PricingModelSchema.optional(),
  sort: z.enum(["relevance", "name", "newest", "rating", "success_rate", "cheapest"]).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  cursor: z.string().max(200).optional(),
  minRating: z.number().min(0).max(5).optional(),
  verified: z.boolean().optional(),
  autonomy: z.number().int().min(1).max(5).optional(),
  modelTier: z.enum(["fast-small", "balanced", "deep-reasoning"]).optional(),
  maxCostMinor: z.number().int().nonnegative().optional(),
  maxTaskSeconds: z.number().int().nonnegative().optional(),
});

const SlugParamsSchema = {
  type: "object",
  required: ["slug"],
  properties: { slug: { type: "string" } },
} as const;

const VersionParamsSchema = {
  type: "object",
  required: ["slug", "version"],
  properties: { slug: { type: "string" }, version: { type: "string" } },
} as const;

const err = (reply: import("fastify").FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } });

export function registerCatalogRoutes(app: FastifyInstance, databaseUrl: string | undefined): void {
  app.get(
    "/v1/agents",
    {
      schema: {
        querystring: jsonSchema(CatalogQuerySchema),
        response: { 200: jsonSchema(PageSchema(AgentSummarySchema)), ...errorResponses },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const query = CatalogQuerySchema.safeParse(req.query);
      if (!query.success) return err(reply, 400, "validation_error", "Check the catalog filters.");
      try {
        const { q, category, pricingModel, sort, limit, cursor, minRating, verified, autonomy, modelTier, maxCostMinor, maxTaskSeconds } = query.data;
        return reply.send(await listCatalog(db, {
          q, category, pricingModel, sort, limit: limit ?? 12, cursor,
          minRating, verified, autonomy, modelTier, maxCostMinor, maxTaskSeconds,
        }));
      } catch (e) {
        if (e instanceof ImportError && e.code === "invalid_cursor") {
          return err(reply, 400, "validation_error", "Cursor is not valid.");
        }
        throw e;
      }
    },
  );

  app.get(
    "/v1/agents/:slug",
    {
      schema: {
        params: SlugParamsSchema,
        response: { 200: jsonSchema(AgentDetailSchema), ...errorResponses },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const { slug } = req.params as { slug: string };
      const detail = await getAgentDetail(db, slug);
      if (!detail) return err(reply, 404, "not_found", "Agent not found.");
      return reply.send(detail);
    },
  );

  app.get(
    "/v1/agents/:slug/versions/:version",
    {
      schema: {
        params: VersionParamsSchema,
        response: { 200: jsonSchema(AgentDetailSchema), ...errorResponses },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const { slug, version } = req.params as { slug: string; version: string };
      const detail = await getAgentDetail(db, slug, version);
      if (!detail) return err(reply, 404, "not_found", "Agent version not found.");
      return reply.send(detail);
    },
  );

  app.get(
    "/v1/publishers/:slug",
    {
      schema: {
        params: SlugParamsSchema,
        response: {
          200: jsonSchema(PublisherSchema.extend({ agents: z.array(AgentSummarySchema).optional() })),
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const { slug } = req.params as { slug: string };
      const publisher = await getPublisher(db, slug);
      if (!publisher) return err(reply, 404, "not_found", "Publisher not found.");
      return reply.send(publisher);
    },
  );

  app.get(
    "/v1/categories",
    {
      schema: {
        response: {
          200: {
            type: "object",
            required: ["items"],
            properties: {
              items: {
                type: "array",
                items: {
                  type: "object",
                  required: ["name", "count"],
                  properties: { name: { type: "string" }, count: { type: "integer" } },
                },
              },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (_req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      return reply.send({ items: await listCategories(db) });
    },
  );
}
