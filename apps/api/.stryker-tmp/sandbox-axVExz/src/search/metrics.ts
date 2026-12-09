// @ts-nocheck
import type { AgentSummary } from "@agentstore/contracts";

/**
 * Search quality metrics (M4): binary-relevance recall@k and NDCG@k over
 * labeled queries. Pure functions — the eval job and the test suite share
 * them so reported numbers can never drift from measured ones.
 */

export function recallAtK(
  rankedSlugs: string[],
  relevantSlugs: string[],
  k: number,
): number {
  if (relevantSlugs.length === 0) return 1;
  const rel = new Set(relevantSlugs);
  const hits = rankedSlugs.slice(0, k).filter((s) => rel.has(s)).length;
  return hits / relevantSlugs.length;
}

export function ndcgAtK(
  rankedSlugs: string[],
  relevantSlugs: string[],
  k: number,
): number {
  if (relevantSlugs.length === 0) return 1;
  const rel = new Set(relevantSlugs);
  let dcg = 0;
  rankedSlugs.slice(0, k).forEach((slug, i) => {
    if (rel.has(slug)) dcg += 1 / Math.log2(i + 2);
  });
  const idealHits = Math.min(relevantSlugs.length, k);
  let idcg = 0;
  for (let i = 0; i < idealHits; i += 1) idcg += 1 / Math.log2(i + 2);
  return idcg === 0 ? 0 : dcg / idcg;
}

export interface LabeledQuery {
  query: string;
  locale: string;
  relevantSlugs: string[];
}

export interface EvalSummary {
  queries: number;
  positiveQueries: number;
  negativeQueries: number;
  recallAt10: number;
  ndcgAt10: number;
  meanLatencyMs: number;
  p95LatencyMs: number;
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)] ?? 0;
}

/**
 * Facet counts over a matched agent set (pure). Consistency invariants
 * (asserted by property-style tests): pricing-model counts sum to total,
 * verified count ≤ total, every category count ≤ total.
 */
export function countFacets(items: AgentSummary[]) {
  const categories = new Map<string, number>();
  const pricingModels = new Map<string, number>();
  const tiers = new Map<string, number>();
  const autonomyLevels = new Map<number, number>();
  let verifiedCount = 0;
  for (const item of items) {
    for (const c of item.categories) categories.set(c, (categories.get(c) ?? 0) + 1);
    pricingModels.set(item.pricing.model, (pricingModels.get(item.pricing.model) ?? 0) + 1);
    tiers.set(item.capabilityTier, (tiers.get(item.capabilityTier) ?? 0) + 1);
    autonomyLevels.set(item.autonomyLevel, (autonomyLevels.get(item.autonomyLevel) ?? 0) + 1);
    if (item.publisher.verified) verifiedCount += 1;
  }
  const toList = <K extends string | number>(m: Map<K, number>) =>
    [...m.entries()]
      .map(([name, count]) => ({ name: String(name), count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return {
    total: items.length,
    categories: toList(categories),
    pricingModels: toList(pricingModels),
    tiers: toList(tiers),
    autonomyLevels: [...autonomyLevels.entries()]
      .map(([level, count]) => ({ level, count }))
      .sort((a, b) => a.level - b.level),
    verifiedCount,
  };
}
