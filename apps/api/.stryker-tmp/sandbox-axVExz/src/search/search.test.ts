// @ts-nocheck
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AgentSummary } from "@agentstore/contracts";
import { closeDb, getDb } from "../db/client.js";
import { runSeed } from "../db/seed.js";
import { autocomplete, searchAgents, searchFacets } from "./service.js";
import {
  countFacets,
  ndcgAtK,
  recallAtK,
  type LabeledQuery,
} from "./metrics.js";

/** Pure metric/facet invariants (run everywhere, no DB needed). */
describe("search metrics (pure)", () => {
  it("recall@k and ndcg@k behave at the edges", () => {
    expect(recallAtK(["a", "b"], ["a", "b"], 10)).toBe(1);
    expect(recallAtK(["x"], ["a"], 10)).toBe(0);
    expect(recallAtK([], [], 10)).toBe(1);
    expect(ndcgAtK(["a"], ["a"], 10)).toBe(1);
    expect(ndcgAtK(["x", "a"], ["a"], 10)).toBeLessThan(1);
    expect(ndcgAtK(["x", "a"], ["a"], 10)).toBeGreaterThan(0);
  });

  function fake(overrides: Partial<AgentSummary>): AgentSummary {
    return {
      id: "1", slug: "s", name: "N", tagline: "T", avatarSeed: "seed",
      publisher: { id: "p", slug: "pub", name: "Pub", verified: true },
      categories: ["productivity"], pricing: { model: "free", displayText: "Free" },
      rating: 4, ratingCount: 1, successRate: 0.9, successSample: 10,
      capabilityTier: "balanced", autonomyLevel: 2, avgTaskSeconds: 30,
      costPerTaskMinor: 0, languages: ["en"], contentRating: "everyone",
      regions: ["IN"], updatedAt: "2026-01-01T00:00:00.000Z", version: "1.0.0",
      ...overrides,
    };
  }

  it("facet invariants hold for arbitrary sets (pricing sums to total)", () => {
    const sets: AgentSummary[][] = [
      [],
      [fake({})],
      [
        fake({ categories: ["a", "b"], pricing: { model: "free", displayText: "Free" } }),
        fake({ categories: ["a"], pricing: { model: "per_run", amountMinor: 5, currency: "USD", displayText: "x" }, publisher: { id: "p2", slug: "q", name: "Q", verified: false } }),
        fake({ categories: ["b", "c"], pricing: { model: "subscription", amountMinor: 9, currency: "USD", displayText: "y" }, capabilityTier: "fast-small", autonomyLevel: 1 }),
      ],
    ];
    for (const set of sets) {
      const f = countFacets(set);
      expect(f.total).toBe(set.length);
      expect(f.pricingModels.reduce((acc, x) => acc + x.count, 0)).toBe(f.total);
      expect(f.tiers.reduce((acc, x) => acc + x.count, 0)).toBe(f.total);
      expect(f.verifiedCount).toBeLessThanOrEqual(f.total);
      for (const c of f.categories) expect(c.count).toBeLessThanOrEqual(f.total);
    }
  });
});

/** Live search behavior (skipped honestly without DATABASE_URL). */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

function loadDataset(): LabeledQuery[] {
  const here = dirname(fileURLToPath(import.meta.url));
  return JSON.parse(readFileSync(resolve(here, "labeled-queries.json"), "utf8")) as LabeledQuery[];
}

describeDb("search (live DB)", () => {
  beforeAll(async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    await runSeed(db);
  });

  afterAll(async () => {
    await closeDb();
  });

  it("tolerates typos: misspelled names rank the right agent first", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const harbor = await searchAgents(db, { q: "harber calender", limit: 5 });
    expect(harbor.items[0]?.slug).toBe("harbor-calendar");
    const inbox = await searchAgents(db, { q: "inbx triage", limit: 5 });
    expect(inbox.items[0]?.slug).toBe("inbox-triage");
  });

  it("natural-language task queries find the right agent", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const plan = await searchAgents(db, { q: "plan my week around deadlines", limit: 5 });
    expect(plan.items.map((i) => i.slug)).toContain("harbor-calendar");
    const dup = await searchAgents(db, { q: "duplicate subscriptions charged twice", limit: 5 });
    expect(dup.items[0]?.slug).toBe("expense-scout");
  });

  it("meets quality gates on the labeled set (recall@10 / NDCG@10)", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const dataset = loadDataset();
    expect(dataset.length).toBeGreaterThanOrEqual(200);
    let recallSum = 0;
    let ndcgSum = 0;
    let positives = 0;
    const latencies: number[] = [];
    for (const entry of dataset) {
      const started = performance.now();
      const { items } = await searchAgents(db, { q: entry.query, limit: 10 });
      latencies.push(performance.now() - started);
      if (entry.relevantSlugs.length > 0) {
        positives += 1;
        const ranked = items.map((i) => i.slug);
        recallSum += recallAtK(ranked, entry.relevantSlugs, 10);
        ndcgSum += ndcgAtK(ranked, entry.relevantSlugs, 10);
      }
    }
    const recall = recallSum / positives;
    const ndcg = ndcgSum / positives;
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0;
    // Gates: see docs/evidence/m4-search-eval.json for measured values.
    expect(recall).toBeGreaterThanOrEqual(0.85);
    expect(ndcg).toBeGreaterThanOrEqual(0.6);
    expect(p95).toBeLessThan(500);
  });

  it("facets are consistent with the matched set (API-level)", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const facets = await searchFacets(db, { q: "productivity" });
    expect(facets.total).toBeGreaterThanOrEqual(3);
    expect(facets.pricingModels.reduce((a, x) => a + x.count, 0)).toBe(facets.total);
    expect(facets.categories.find((c) => c.name === "productivity")?.count).toBeGreaterThanOrEqual(3);
  });

  it("autocomplete suggests agents, publishers, and use cases", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const ac = await autocomplete(db, "harbor");
    expect(ac.agents.map((a) => a.slug)).toContain("harbor-calendar");
    expect(ac.publishers.map((p) => p.slug)).toContain("harbor-labs");
    const travel = await autocomplete(db, "travel");
    expect(travel.useCases.map((u) => u.slug)).toContain("travel");
  });
});
