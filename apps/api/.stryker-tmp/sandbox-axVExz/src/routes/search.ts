// @ts-nocheck
import type { FastifyInstance } from "fastify";
import { SearchParamsSchema, SearchResultSchema } from "@agentstore/contracts";
import { getDb } from "../db/client.js";
import { autocomplete, searchAgents, searchAll, searchFacets } from "../search/service.js";
import { errorResponses, jsonSchema } from "../openapi.js";

/**
 * Search API (M4): hybrid FTS + trigram ranking over published agents,
 * autocomplete, and facet counts. Teams/tools sections are [] until
 * M11/M6 (honest empty, not fake entries).
 */

const FacetsSchema = {
  type: "object",
  required: ["total", "categories", "pricingModels", "tiers", "autonomyLevels", "verifiedCount"],
  properties: {
    total: { type: "integer" },
    categories: { type: "array", items: { type: "object", required: ["name", "count"], properties: { name: { type: "string" }, count: { type: "integer" } } } },
    pricingModels: { type: "array", items: { type: "object", required: ["name", "count"], properties: { name: { type: "string" }, count: { type: "integer" } } } },
    tiers: { type: "array", items: { type: "object", required: ["name", "count"], properties: { name: { type: "string" }, count: { type: "integer" } } } },
    autonomyLevels: { type: "array", items: { type: "object", required: ["level", "count"], properties: { level: { type: "integer" }, count: { type: "integer" } } } },
    verifiedCount: { type: "integer" },
  },
} as const;

const err = (reply: import("fastify").FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } });

export function registerSearchRoutes(app: FastifyInstance, databaseUrl: string | undefined): void {
  app.get(
    "/v1/search",
    {
      schema: {
        querystring: jsonSchema(SearchParamsSchema),
        response: { 200: jsonSchema(SearchResultSchema), ...errorResponses },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const query = SearchParamsSchema.safeParse(req.query);
      if (!query.success) return err(reply, 400, "validation_error", "Check the search parameters.");
      return reply.send(await searchAll(db, query.data));
    },
  );

  app.get(
    "/v1/search/autocomplete",
    {
      schema: {
        querystring: {
          type: "object",
          required: ["q"],
          properties: { q: { type: "string", maxLength: 300 } },
        },
        response: {
          200: {
            type: "object",
            required: ["agents", "teams", "tools", "publishers", "useCases"],
            properties: {
              agents: { type: "array", items: { type: "object", required: ["slug", "name"], properties: { slug: { type: "string" }, name: { type: "string" } } } },
              teams: { type: "array", items: { type: "object" } },
              tools: { type: "array", items: { type: "object" } },
              publishers: { type: "array", items: { type: "object", required: ["slug", "name"], properties: { slug: { type: "string" }, name: { type: "string" } } } },
              useCases: { type: "array", items: { type: "object", required: ["slug", "name"], properties: { slug: { type: "string" }, name: { type: "string" } } } },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const { q } = req.query as { q: string };
      return reply.send(await autocomplete(db, q));
    },
  );

  app.get(
    "/v1/search/facets",
    {
      schema: {
        querystring: jsonSchema(SearchParamsSchema),
        response: { 200: FacetsSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const query = SearchParamsSchema.partial().safeParse(req.query);
      if (!query.success) return err(reply, 400, "validation_error", "Check the search parameters.");
      const params = { q: "", ...query.data };
      return reply.send(await searchFacets(db, params as typeof query.data & { q: string }));
    },
  );

  // Internal helper for tests/clients: ranked agents only (no sections).
  app.get(
    "/v1/search/agents",
    { schema: { hide: true } },
    async (req, reply) => {
      const db = getDb(databaseUrl);
      if (!db) return err(reply, 503, "not_configured", "Database is not configured.");
      const query = SearchParamsSchema.safeParse(req.query);
      if (!query.success) return err(reply, 400, "validation_error", "Check the search parameters.");
      return reply.send(await searchAgents(db, query.data));
    },
  );
}
