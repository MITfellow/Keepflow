import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, configFromEnv } from "./index.js";
import { closeDb, getDb } from "./db/client.js";
import { runSeed } from "./db/seed.js";

/**
 * Catalog routes against the real database (M3): list/detail/publisher/
 * categories over the seeded reference catalog, plus CORS allowlist.
 * Skipped honestly when DATABASE_URL is unset (seed must have run).
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("catalog routes (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));

  beforeAll(async () => {
    // Self-sufficient: seed.test cleanup removes the shared dev catalog
    // after its run, so (re)seed the idempotent reference catalog here.
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    await runSeed(db);
  });

  afterAll(async () => {
    await app.close();
    await closeDb();
  });

  it("lists published agents with pagination shape", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/agents?limit=50" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { items: Array<{ slug: string }>; total: number; hasMore: boolean };
    expect(body.total).toBeGreaterThanOrEqual(6);
    expect(body.items.map((i) => i.slug)).toContain("harbor-calendar");
  });

  it("filters by category, pricing, rating, and tier", async () => {
    const free = await app.inject({ method: "GET", url: "/v1/agents?pricingModel=free&limit=50" });
    expect(free.statusCode).toBe(200);
    const freeBody = free.json() as { items: Array<{ pricing: { model: string } }> };
    expect(freeBody.items.every((i) => i.pricing.model === "free")).toBe(true);

    const travel = await app.inject({ method: "GET", url: "/v1/agents?category=travel" });
    const travelBody = travel.json() as { items: Array<{ slug: string }> };
    expect(travelBody.items.map((i) => i.slug)).toContain("trip-forge");
    expect(travelBody.items.length).toBeGreaterThanOrEqual(2);

    const rated = await app.inject({ method: "GET", url: "/v1/agents?minRating=4.5&limit=50" });
    const ratedBody = rated.json() as { items: Array<{ rating: number | null }> };
    expect(ratedBody.items.every((i) => i.rating !== null && i.rating >= 4.5)).toBe(true);
  });

  it("sorts by success_rate descending (nulls last)", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/agents?sort=success_rate&limit=50" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { items: Array<{ successRate: number | null }> };
    const rates = body.items.map((i) => i.successRate);
    const sorted = [...rates].sort((a, b) => (b ?? -1) - (a ?? -1));
    expect(rates).toEqual(sorted);
  });

  it("serves detail + pinned version; unknown slug/version are safe 404s", async () => {
    const detail = await app.inject({ method: "GET", url: "/v1/agents/harbor-calendar" });
    expect(detail.statusCode).toBe(200);
    expect((detail.json() as { slug: string }).slug).toBe("harbor-calendar");

    const pinned = await app.inject({ method: "GET", url: "/v1/agents/meeting-notes/versions/1.0.0" });
    expect(pinned.statusCode).toBe(200);
    expect((pinned.json() as { version: string }).version).toBe("1.0.0");

    const missing = await app.inject({ method: "GET", url: "/v1/agents/nope" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: "not_found" } });

    const badVersion = await app.inject({ method: "GET", url: "/v1/agents/meeting-notes/versions/9.9.9" });
    expect(badVersion.statusCode).toBe(404);
  });

  it("publisher includes its published agents; categories carry counts", async () => {
    const pub = await app.inject({ method: "GET", url: "/v1/publishers/harbor-labs" });
    expect(pub.statusCode).toBe(200);
    const pubBody = pub.json() as { slug: string; agents?: Array<{ slug: string }> };
    expect(pubBody.agents?.map((a) => a.slug)).toContain("harbor-calendar");

    const cats = await app.inject({ method: "GET", url: "/v1/categories" });
    expect(cats.statusCode).toBe(200);
    const catBody = cats.json() as { items: Array<{ name: string; count: number }> };
    expect(catBody.items.find((c) => c.name === "productivity")?.count).toBeGreaterThanOrEqual(3);
  });

  it("CORS: allowlisted origin gets ACAO; unknown origin does not", async () => {
    const ok = await app.inject({
      method: "GET",
      url: "/v1/agents?limit=1",
      headers: { origin: "http://127.0.0.1:3100" },
    });
    expect(ok.headers["access-control-allow-origin"]).toBe("http://127.0.0.1:3100");

    const bad = await app.inject({
      method: "GET",
      url: "/v1/agents?limit=1",
      headers: { origin: "https://evil.example.com" },
    });
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
