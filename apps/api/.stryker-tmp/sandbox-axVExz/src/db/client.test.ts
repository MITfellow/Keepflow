// @ts-nocheck
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { closeDb, getDb, pingDb } from "./client.js";
import { users } from "./schema.js";

/**
 * Real-database roundtrip (M0). Runs only when DATABASE_URL is set —
 * CI/dev without a database skips honestly instead of faking green.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("database (live)", () => {
  afterAll(async () => {
    await closeDb();
  });

  it("ping succeeds against the configured PostgreSQL", async () => {
    expect(await pingDb(url)).toBe(true);
  });

  it("insert + select roundtrip on users (then cleanup)", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = `probe-${Date.now()}@example.invalid`;
    const inserted = await db
      .insert(users)
      .values({ email, name: "Probe User", passwordHash: "x".repeat(60) })
      .returning({ id: users.id, email: users.email });
    expect(inserted[0]?.email).toBe(email);
    const found = await db.select().from(users).where(eq(users.email, email));
    expect(found).toHaveLength(1);
    await db.delete(users).where(eq(users.email, email));
    const gone = await db.select().from(users).where(eq(users.email, email));
    expect(gone).toHaveLength(0);
  });
});
