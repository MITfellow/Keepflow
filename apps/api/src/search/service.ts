import { sql } from "drizzle-orm";
import {
  AgentDetailSchema,
  type AgentSummary,
  type Publisher,
  type SearchParams,
  type SearchResult,
} from "@agentstore/contracts";
import type { Db } from "../db/client.js";
import { decodeCursor } from "../catalog/service.js";
import { countFacets } from "./metrics.js";
import { embedText, toVectorLiteral } from "./embedding.js";

/**
 * Search service (M4): PostgreSQL FTS (tsvector over the manifest) +
 * pg_trgm similarity for typo tolerance, blended into one relevance
 * score. Filters/facets run over the matched set. Teams/tools sections
 * are empty until M11/M6 — returned as [] rather than faked content.
 * Hashing embeddings (embedding.ts) are blended as a third signal via a
 * pgvector HNSW index; `vector` must be pre-created by a superuser.
 */

interface SearchRow {
  [key: string]: unknown;
  agent_id: string;
  slug: string;
  publisher_id: string | null;
  publisher_slug: string | null;
  publisher_name: string | null;
  publisher_verified: boolean | null;
  manifest: unknown;
  published_at: string | Date | null;
  row_version: string;
  score: number;
}

const ftsText = sql`coalesce(av.manifest->>'name','') || ' ' || coalesce(av.manifest->>'tagline','') || ' ' || coalesce(av.manifest->>'description','') || ' ' || coalesce(av.manifest->'categories' #>> '{}','') || ' ' || coalesce(av.manifest->'canDo' #>> '{}','') || ' ' || coalesce(av.manifest->'limitations' #>> '{}','') || ' ' || coalesce(av.manifest->'toolsUsed' #>> '{}','') || ' ' || coalesce(av.manifest->'permissions' #>> '{}','') || ' ' || coalesce(av.manifest->'pricing'->>'model','') || ' ' || coalesce(av.manifest->'pricing'->>'displayText','') || ' ' || coalesce(av.manifest->'publisher'->>'name','')`;
const nameTagline = sql`(coalesce(av.manifest->>'name','') || ' ' || coalesce(av.manifest->>'tagline',''))`;
const ratingNum = sql`(CASE WHEN jsonb_typeof(av.manifest->'rating') = 'number' THEN (av.manifest->>'rating')::float ELSE NULL END)`;
const successNum = sql`(CASE WHEN jsonb_typeof(av.manifest->'successRate') = 'number' THEN (av.manifest->>'successRate')::float ELSE NULL END)`;
const costNum = sql`(CASE WHEN jsonb_typeof(av.manifest->'costPerTaskMinor') = 'number' THEN (av.manifest->>'costPerTaskMinor')::float ELSE NULL END)`;

function toSummary(row: SearchRow): AgentSummary | null {
  const parsed = AgentDetailSchema.safeParse(row.manifest);
  if (!parsed.success) return null;
  const m = parsed.data;
  return {
    id: row.agent_id,
    slug: row.slug,
    name: m.name,
    tagline: m.tagline,
    avatarSeed: m.avatarSeed,
    publisher: {
      id: row.publisher_id ?? m.publisher.id,
      slug: row.publisher_slug ?? m.publisher.slug,
      name: row.publisher_name ?? m.publisher.name,
      verified: row.publisher_verified ?? m.publisher.verified,
    },
    categories: m.categories,
    pricing: m.pricing,
    rating: m.rating,
    ratingCount: m.ratingCount,
    successRate: m.successRate,
    successSample: m.successSample,
    capabilityTier: m.capabilityTier,
    autonomyLevel: m.autonomyLevel,
    avgTaskSeconds: m.avgTaskSeconds,
    costPerTaskMinor: m.costPerTaskMinor,
    languages: m.languages,
    contentRating: m.contentRating,
    regions: m.regions,
    updatedAt: m.updatedAt,
    version: m.version,
    runtimeKind: m.runtimeKind,
    toolsUsed: m.toolsUsed,
    // C-3: preserve declared execution locations + local block (only when present).
    ...(m.runtimeLocations ? { runtimeLocations: m.runtimeLocations } : {}),
    ...(m.local ? { local: m.local } : {}),
  };
}

export async function searchAgents(
  db: Db,
  params: SearchParams,
): Promise<{ items: AgentSummary[]; total: number }> {
  const q = params.q.trim();
  const limit = params.limit ?? 12;
  const offset = decodeCursor(params.cursor ?? undefined);

  const conditions = [sql`av.state = 'published'`, sql`a.suspended = false`];
  let tsQuery = "";
  if (q.length > 0) {
    // OR-token tsquery: any stemmed term may match (plainto would AND
    // every word and miss natural-language queries). Tokens are reduced
    // to [a-z0-9 ] before joining, so the tsquery string is safe.
    tsQuery = q
      .toLowerCase()
      .replace(/[^a-z0-9 ]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 1)
      .join(" | ");
    conditions.push(sql`(
      to_tsvector('english', ${ftsText}) @@ to_tsquery('english', ${tsQuery})
      OR similarity(${nameTagline}, ${q}) >= 0.05
      OR word_similarity(${q}, ${nameTagline}) >= 0.4
      OR word_similarity(${q}, coalesce(av.manifest->>'name','')) >= 0.3
      OR av.manifest->>'name' ILIKE '%' || ${q} || '%'
      OR av.manifest->>'tagline' ILIKE '%' || ${q} || '%'
      OR (av.embedding IS NOT NULL AND (1 - (av.embedding <=> ${sql.raw(`'${toVectorLiteral(embedText(q))}'::vector`)})) >= 0.35)
    )`);
  }
  if (params.category) {
    conditions.push(sql`av.manifest->'categories' @> ${JSON.stringify([params.category])}::jsonb`);
  }
  if (params.pricingModel) {
    conditions.push(sql`av.manifest->'pricing'->>'model' = ${params.pricingModel}`);
  }
  if (params.minRating !== undefined) {
    conditions.push(sql`${ratingNum} >= ${params.minRating}`);
  }
  if (params.verified !== undefined) {
    conditions.push(sql`coalesce(p.verified, false) = ${params.verified}`);
  }
  if (params.autonomy !== undefined) {
    conditions.push(sql`(av.manifest->>'autonomyLevel')::int = ${params.autonomy}`);
  }
  if (params.modelTier) {
    conditions.push(sql`av.manifest->>'capabilityTier' = ${params.modelTier}`);
  }
  if (params.maxCostMinor !== undefined) {
    conditions.push(sql`${costNum} IS NOT NULL AND ${costNum} <= ${params.maxCostMinor}`);
  }
  if (params.maxTaskSeconds !== undefined) {
    conditions.push(sql`(CASE WHEN jsonb_typeof(av.manifest->'avgTaskSeconds') = 'number' THEN (av.manifest->>'avgTaskSeconds')::float ELSE NULL END) <= ${params.maxTaskSeconds}`);
  }
  if (params.integration) {
    conditions.push(sql`av.manifest->'toolsUsed' @> ${JSON.stringify([params.integration])}::jsonb`);
  }

  const score = q.length > 0
    ? sql`(ts_rank(to_tsvector('english', ${ftsText}), to_tsquery('english', ${tsQuery}))
        + similarity(${nameTagline}, ${q}) * 2.0
        + word_similarity(${q}, coalesce(av.manifest->>'name','')) * 1.5
        + (CASE WHEN av.embedding IS NOT NULL THEN (1 - (av.embedding <=> ${sql.raw(`'${toVectorLiteral(embedText(q))}'::vector`)})) * 0.3 ELSE 0 END)
        + coalesce(${ratingNum}, 0) / 5.0 * 0.05)`
    : sql`(coalesce(${ratingNum}, 0) / 5.0)`;

  const orderBy = (() => {
    switch (params.sort) {
      case "rating":
        return sql`${ratingNum} DESC NULLS LAST, score DESC`;
      case "success_rate":
        return sql`${successNum} DESC NULLS LAST, score DESC`;
      case "newest":
        return sql`av.published_at DESC NULLS LAST, score DESC`;
      case "cheapest":
        return sql`${costNum} ASC NULLS LAST, score DESC`;
      default:
        return sql`score DESC`;
    }
  })();

  const result = await db.execute<SearchRow>(sql`
    SELECT
      a.id AS agent_id,
      a.slug AS slug,
      a.publisher_id AS publisher_id,
      p.slug AS publisher_slug,
      p.name AS publisher_name,
      p.verified AS publisher_verified,
      av.manifest AS manifest,
      av.published_at AS published_at,
      av.version AS row_version,
      ${score} AS score
    FROM agents a
    JOIN agent_versions av ON av.agent_id = a.id
    LEFT JOIN publishers p ON p.id = a.publisher_id
    WHERE ${sql.join(conditions, sql` AND `)}
    ORDER BY ${orderBy}
  `);

  // A-01: one row per agent — latest published version wins (mirrors
  // catalog publishedRows; rollback re-stamps published_at so it becomes
  // current again). SQL result order is preserved by first appearance.
  const publishedMs = (v: string | Date | null): number =>
    v == null ? Number.NEGATIVE_INFINITY : v instanceof Date ? v.getTime() : Date.parse(v) || Number.NEGATIVE_INFINITY;
  const winners = new Map<string, SearchRow>();
  const order: string[] = [];
  for (const row of result.rows) {
    const cur = winners.get(row.agent_id);
    if (!cur) {
      winners.set(row.agent_id, row);
      order.push(row.agent_id);
    } else if (
      publishedMs(row.published_at) > publishedMs(cur.published_at) ||
      (publishedMs(row.published_at) === publishedMs(cur.published_at) && row.row_version > cur.row_version)
    ) {
      winners.set(row.agent_id, row);
    }
  }
  const summaries = order
    .map((id) => winners.get(id) as SearchRow)
    .map(toSummary)
    .filter((s): s is AgentSummary => s !== null);
  return { items: summaries.slice(offset, offset + limit), total: summaries.length };
}

export async function searchAll(db: Db, params: SearchParams): Promise<SearchResult> {
  const type = params.type ?? "all";
  const wantAgents = type === "all" || type === "agents" || type === "use_cases";
  const wantPublishers = type === "all" || type === "publishers";

  const agents = wantAgents ? await searchAgents(db, params) : { items: [], total: 0 };

  let publishersList: Publisher[] = [];
  if (wantPublishers && params.q.trim().length > 0) {
    const q = params.q.trim();
    const rows = await db.execute<{ id: string; slug: string; name: string; verified: boolean; bio: string | null; website_url: string | null }>(sql`
      SELECT id, slug, name, verified, bio, website_url FROM publishers
      WHERE name ILIKE '%' || ${q} || '%' OR slug ILIKE '%' || ${q} || '%'
      ORDER BY similarity(name, ${q}) DESC
      LIMIT 5
    `);
    publishersList = rows.rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      name: r.name,
      verified: r.verified,
      bio: r.bio ?? undefined,
      websiteUrl: r.website_url ?? undefined,
    }));
  }

  return {
    agents: agents.items,
    teams: [],
    tools: [],
    publishers: publishersList,
    total: agents.total + publishersList.length,
  };
}

export interface AutocompleteResult {
  agents: Array<{ slug: string; name: string }>;
  teams: Array<{ slug: string; name: string }>;
  tools: Array<{ slug: string; name: string }>;
  publishers: Array<{ slug: string; name: string }>;
  useCases: Array<{ slug: string; name: string }>;
}

export async function autocomplete(db: Db, qRaw: string): Promise<AutocompleteResult> {
  const q = qRaw.trim();
  if (q.length === 0) {
    return { agents: [], teams: [], tools: [], publishers: [], useCases: [] };
  }
  const agentRows = await db.execute<{ slug: string; name: string }>(sql`
    SELECT a.slug AS slug, av.manifest->>'name' AS name
    FROM agents a
    JOIN agent_versions av ON av.agent_id = a.id
    WHERE av.state = 'published' AND a.suspended = false
      AND (av.manifest->>'name' ILIKE '%' || ${q} || '%'
           OR word_similarity(${q}, av.manifest->>'name') >= 0.3)
    ORDER BY word_similarity(${q}, av.manifest->>'name') DESC
    LIMIT 15
  `);
  // A-01: same agent can match once per published version — keep the
  // highest-similarity row per slug (rows arrive similarity-ordered).
  const seenSlugs = new Set<string>();
  const dedupedAgents = agentRows.rows.filter((r) => {
    if (seenSlugs.has(r.slug)) return false;
    seenSlugs.add(r.slug);
    return true;
  }).slice(0, 5);
  const pubRows = await db.execute<{ slug: string; name: string }>(sql`
    SELECT slug, name FROM publishers
    WHERE name ILIKE '%' || ${q} || '%' OR slug ILIKE '%' || ${q} || '%'
    ORDER BY similarity(name, ${q}) DESC
    LIMIT 3
  `);
  const catRows = await db.execute<{ category: string }>(sql`
    SELECT DISTINCT elem AS category
    FROM agent_versions av
    JOIN agents a2 ON a2.id = av.agent_id
    CROSS JOIN LATERAL jsonb_array_elements_text(av.manifest->'categories') AS elem
    WHERE av.state = 'published' AND a2.suspended = false
      AND elem ILIKE '%' || ${q} || '%'
    LIMIT 5
  `);
  return {
    agents: dedupedAgents,
    teams: [],
    tools: [],
    publishers: pubRows.rows,
    useCases: catRows.rows.map((r) => ({ slug: r.category, name: r.category })),
  };
}

export async function searchFacets(db: Db, params: SearchParams) {
  // Facets over the full matched set (before pagination): fetch a large
  // page, count in the pure helper so invariants live in one place.
  const matched = await searchAgents(db, { ...params, limit: 50, cursor: null });
  // Counts above 50 matched agents would need DB-side aggregation; the
  // current catalog is far below that. total still reports the true set size.
  const facets = countFacets(matched.items);
  return { ...facets, total: matched.total };
}
