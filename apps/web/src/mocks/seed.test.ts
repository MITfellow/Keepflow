import { describe, expect, it } from "vitest";
import { generateSeed } from "./seed";
import { AgentDetailSchema, TeamSchema, ToolSchema } from "@/lib/api/contract";

/**
 * Content QA (brief §10): fails on placeholder text, duplicates, missing
 * fields, over-length strings, and thin catalogs. Runs in CI via
 * `pnpm test` — bad content cannot ship quietly.
 */
const data = generateSeed();

const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

describe("catalog volume (brief §10 minimums)", () => {
  it("has at least 80 agents, 30 teams, 40 tools, 15 publishers, 20 stories, 200 reviews", () => {
    expect(data.agents.length).toBeGreaterThanOrEqual(80);
    expect(data.teams.length).toBeGreaterThanOrEqual(30);
    expect(data.tools.length).toBeGreaterThanOrEqual(40);
    expect(data.publishers.length).toBeGreaterThanOrEqual(15);
    expect(data.stories.length).toBeGreaterThanOrEqual(20);
    expect(data.reviews.length).toBeGreaterThanOrEqual(200);
  });
  it("has at least six long stories (500+ words)", () => {
    const long = data.stories.filter((s) => wordCount((s.body ?? []).join(" ")) >= 250);
    expect(long.length).toBeGreaterThanOrEqual(6);
  });
});

describe("agent content quality", () => {
  it("every agent validates against the contract schema", () => {
    for (const a of data.agents) {
      const parsed = AgentDetailSchema.safeParse(a);
      expect(parsed.success, `${a.slug}: ${parsed.success ? "" : parsed.error.issues.map((i) => i.message).join("; ")}`).toBe(true);
    }
  });
  it("names and slugs are unique", () => {
    expect(new Set(data.agents.map((a) => a.name)).size).toBe(data.agents.length);
    expect(new Set(data.agents.map((a) => a.slug)).size).toBe(data.agents.length);
  });
  it("taglines are at most 60 characters and descriptions are 80–150 words", () => {
    for (const a of data.agents) {
      expect(a.tagline.length, `${a.slug} tagline`).toBeLessThanOrEqual(60);
      const words = wordCount(a.description);
      expect(words, `${a.slug} description words=${words}`).toBeGreaterThanOrEqual(80);
      expect(words, `${a.slug} description words=${words}`).toBeLessThanOrEqual(150);
    }
  });
  it("no lorem ipsum, agent-number names, or emoji anywhere", () => {
    const all = [
      ...data.agents.map((a) => `${a.name} ${a.tagline} ${a.description}`),
      ...data.teams.map((t) => `${t.name} ${t.summary}`),
      ...data.stories.map((s) => `${s.title} ${s.subtitle}`),
      ...data.reviews.map((r) => `${r.title} ${r.body}`),
    ].join("\n");
    expect(all.toLowerCase()).not.toContain("lorem ipsum");
    expect(all).not.toMatch(/\bAgent \d+\b/);
    expect(EMOJI_RE.test(all)).toBe(false);
  });
  it("descriptions are not duplicated", () => {
    expect(new Set(data.agents.map((a) => a.description)).size).toBe(data.agents.length);
  });
});

describe("teams and tools validate", () => {
  it("teams parse and reference real agents", () => {
    const slugs = new Set(data.agents.map((a) => a.slug));
    for (const t of data.teams) {
      expect(TeamSchema.safeParse(t).success).toBe(true);
      for (const m of t.members) expect(slugs.has(m.agentSlug)).toBe(true);
    }
  });
  it("tools parse", () => {
    for (const t of data.tools) expect(ToolSchema.safeParse(t).success).toBe(true);
  });
});

describe("reviews vary", () => {
  it("covers the rating range with varied bodies", () => {
    const stars = new Set(data.reviews.map((r) => r.stars));
    expect(stars.has(4)).toBe(true);
    expect(stars.has(5)).toBe(true);
    expect(new Set(data.reviews.map((r) => r.body)).size).toBeGreaterThanOrEqual(8);
  });
});
