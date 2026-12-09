import { afterAll, describe, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { closeDb, getDb } from "./client.js";
import { runSeed } from "./seed.js";
import { agents, agentVersions } from "./schema.js";

/**
 * Seed idempotency (M0/M2 gate): running twice changes nothing.
 * Skipped honestly when DATABASE_URL is unset.
 *
 * Cleanup policy: the seeded catalog is idempotent reference data that
 * other suites (catalog routes/service) and the live dev server depend
 * on, so this suite deliberately leaves it in place — deleting it here
 * previously emptied the shared dev database after every verify run.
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
  "scholar-scan",
  "brief-builder",
  "ledger-lookout",
  "wander-guide",
];
describeDb("seed (live DB)", () => {
  afterAll(async () => {
    await closeDb();
  });

  it("seeds the reference catalog and is a no-op the second time", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    const first = await runSeed(db);
    expect(first).toEqual({ publishers: 3, agents: 10, versions: 10 });

    const second = await runSeed(db);
    expect(second).toEqual(first);

    const agentRows = await db
      .select({ id: agents.id })
      .from(agents)
      .where(inArray(agents.slug, AGENT_SLUGS));
    expect(agentRows).toHaveLength(10);

    const versionRows = await db
      .select({ id: agentVersions.id, version: agentVersions.version })
      .from(agentVersions)
      .where(inArray(agentVersions.agentId, agentRows.map((a) => a.id)));
    // Seed guarantees exactly one 1.0.0 per reference agent. (CLI imports
    // may legitimately add more versions later — e.g. meeting-notes 1.1.0.)
    expect(versionRows.filter((v) => v.version === "1.0.0")).toHaveLength(10);
  });
});
