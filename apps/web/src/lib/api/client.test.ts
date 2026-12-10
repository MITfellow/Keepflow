import { describe, expect, it } from "vitest";
import { isBlockedInRealMode, isRealPath, rankAgents } from "./client";
import type { AgentSummary } from "./contract";

/**
 * Hybrid client (M3): path classification + chart ranking are pure and
 * pinned here so mock→real swaps cannot silently reroute subresources
 * (reviews/trials/installations stay mock until their milestones).
 */

const REAL = "http://127.0.0.1:8080";

describe("isRealPath", () => {
  it("routes catalog reads to the real API when configured", () => {
    expect(isRealPath("/v1/agents", REAL)).toBe(true);
    expect(isRealPath("/v1/agents?q=x&limit=12", REAL)).toBe(true);
    expect(isRealPath("/v1/agents/harbor-calendar", REAL)).toBe(true);
    expect(isRealPath("/v1/publishers/harbor-labs", REAL)).toBe(true);
    expect(isRealPath("/v1/categories", REAL)).toBe(true);
  });

  it("keeps subresources and non-catalog resources on the mock", () => {
    expect(isRealPath("/v1/teams", REAL)).toBe(true); // real since M11
    expect(isRealPath("/v1/me", REAL)).toBe(false);
  });

  it("routes M4 search reads to the real API", () => {
    expect(isRealPath("/v1/search?q=inbox", REAL)).toBe(true);
    expect(isRealPath("/v1/search/autocomplete?q=har", REAL)).toBe(true);
    expect(isRealPath("/v1/search/facets?q=x", REAL)).toBe(true);
  });

  it("routes M8 billing reads/writes to the real API", () => {
    expect(isRealPath("/v1/billing/ledger", REAL)).toBe(true);
    expect(isRealPath("/v1/billing/topup", REAL)).toBe(true);
    expect(isRealPath("/v1/redeem", REAL)).toBe(true);
    expect(isRealPath("/v1/billing/webhooks/test-mode", REAL)).toBe(true);
  });

  it("routes M9 installation aliases to the real API (not subresources)", () => {
    expect(isRealPath("/v1/installations", REAL)).toBe(true);
    expect(isRealPath("/v1/installations/abc", REAL)).toBe(true);
    expect(isRealPath("/v1/updates", REAL)).toBe(true);
    expect(isRealPath("/v1/agents/harbor-calendar/trials", REAL)).toBe(true);
    expect(isRealPath("/v1/agents/harbor-calendar/reviews", REAL)).toBe(true);
  });

  it("is fully mock when no real base is configured", () => {
    expect(isRealPath("/v1/agents", "")).toBe(false);
    expect(isRealPath("/v1/agents/harbor-calendar", "")).toBe(false);
  });
});

/**
 * Launch gate: with a real base configured the mock worker is off, so
 * unclassified paths must be blocked with an honest error by the
 * request layer — never served mock data or a same-origin 404.
 */
describe("isBlockedInRealMode", () => {
  it("blocks unclassified paths in real mode", () => {
    expect(isBlockedInRealMode("/v1/me", REAL)).toBe(true);
    expect(isBlockedInRealMode("/v1/tools", REAL)).toBe(true);
    expect(isBlockedInRealMode("/v1/editorial", REAL)).toBe(true);
    expect(isBlockedInRealMode("/v1/auth/login", REAL)).toBe(true);
    expect(isBlockedInRealMode("/v1/wishlist", REAL)).toBe(true);
  });

  it("never blocks classified real paths", () => {
    expect(isBlockedInRealMode("/v1/agents", REAL)).toBe(false);
    expect(isBlockedInRealMode("/v1/installations/abc", REAL)).toBe(false);
    expect(isBlockedInRealMode("/v1/runs/abc/events", REAL)).toBe(false);
  });

  it("blocks nothing in mock mode (no base configured)", () => {
    expect(isBlockedInRealMode("/v1/me", "")).toBe(false);
    expect(isBlockedInRealMode("/v1/agents", "")).toBe(false);
  });
});

function summary(overrides: Partial<AgentSummary>): AgentSummary {
  return {
    id: overrides.id ?? "id-1",
    slug: overrides.slug ?? "agent-one",
    name: overrides.name ?? "Agent One",
    tagline: "A tagline",
    avatarSeed: "seed",
    publisher: { id: "p1", slug: "pub", name: "Pub", verified: true },
    categories: ["productivity"],
    pricing: { model: "free", displayText: "Free" },
    rating: 4.0,
    ratingCount: 10,
    successRate: 0.9,
    successSample: 100,
    capabilityTier: "balanced",
    autonomyLevel: 2,
    avgTaskSeconds: 30,
    costPerTaskMinor: 10,
    languages: ["en"],
    contentRating: "everyone",
    regions: ["IN"],
    updatedAt: "2026-01-01T00:00:00.000Z",
    version: "1.0.0",
    ...overrides,
  };
}

describe("rankAgents", () => {
  const items = [
    summary({ id: "a", slug: "a", name: "Alpha", rating: 4.9, ratingCount: 5, successRate: 0.8, avgTaskSeconds: 90, costPerTaskMinor: 90 }),
    summary({ id: "b", slug: "b", name: "Beta", rating: 4.1, ratingCount: 500, successRate: 0.99, avgTaskSeconds: 12, costPerTaskMinor: 5, pricing: { model: "per_run", amountMinor: 5, currency: "USD", displayText: "$0.05" } }),
    summary({ id: "c", slug: "c", name: "Gamma", rating: null, ratingCount: 0, successRate: null, avgTaskSeconds: null, costPerTaskMinor: null }),
  ];

  it("free chart keeps only free agents, rated first", () => {
    const ranked = rankAgents("free", items);
    expect(ranked.map((r) => r.slug)).toEqual(["a", "c"]);
    expect(ranked[0]?.rank).toBe(1);
  });

  it("paid chart keeps only paid agents", () => {
    expect(rankAgents("paid", items).map((r) => r.slug)).toEqual(["b"]);
  });

  it("trending sorts by ratingCount; success_rate puts nulls last", () => {
    expect(rankAgents("trending", items).map((r) => r.slug)).toEqual(["b", "a", "c"]);
    expect(rankAgents("success_rate", items).map((r) => r.slug)).toEqual(["b", "a", "c"]);
  });

  it("fastest/cheapest exclude nulls and sort ascending", () => {
    expect(rankAgents("fastest", items).map((r) => r.slug)).toEqual(["b", "a"]);
    expect(rankAgents("cheapest", items).map((r) => r.slug)).toEqual(["b", "a"]);
  });
});
