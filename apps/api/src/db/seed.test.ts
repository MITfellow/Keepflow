import { afterAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { closeDb, getDb } from "./client.js";
import { runSeed } from "./seed.js";
import { agents, agentVersions, auditEvents, publishers } from "./schema.js";

/**
 * Seed idempotency (M0/M2 gate): running twice changes nothing.
 * Skipped honestly when DATABASE_URL is unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const AGENT_SLUGS = [
  "harbor-calendar",
  "inbox-triage",
  "research-digest",
  "expense-scout",
  "meeting-notes",
  "trip-forge",
];
const PUBLISHER_SLUGS = ["harbor-labs", "northwind-systems", "acme-intelligence"];

describeDb("seed (live DB)", () => {
  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      const seeded = await db
        .select({ id: agents.id })
        .from(agents)
        .where(inArray(agents.slug, AGENT_SLUGS));
      const agentIds = seeded.map((a) => a.id);
      await db.delete(auditEvents).where(eq(auditEvents.actor, "seed"));
      if (agentIds.length) {
        await db.delete(agentVersions).where(inArray(agentVersions.agentId, agentIds));
        await db.delete(agents).where(inArray(agents.id, agentIds));
      }
      await db.delete(publishers).where(inArray(publishers.slug, PUBLISHER_SLUGS));
    }
    await closeDb();
  });

  it("seeds the reference catalog and is a no-op the second time", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    const first = await runSeed(db);
    expect(first).toEqual({ publishers: 3, agents: 6, versions: 6 });

    const second = await runSeed(db);
    expect(second).toEqual(first);

    const agentRows = await db
      .select({ id: agents.id })
      .from(agents)
      .where(inArray(agents.slug, AGENT_SLUGS));
    expect(agentRows).toHaveLength(6);

    const versionRows = await db
      .select({ id: agentVersions.id, version: agentVersions.version })
      .from(agentVersions)
      .where(inArray(agentVersions.agentId, agentRows.map((a) => a.id)));
    // Seed guarantees exactly one 1.0.0 per reference agent. (CLI imports
    // may legitimately add more versions later — e.g. meeting-notes 1.1.0.)
    expect(versionRows.filter((v) => v.version === "1.0.0")).toHaveLength(6);
  });
});
