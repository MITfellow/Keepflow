import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import { runSeed } from "../db/seed.js";
import {
  approvals,
  auditEvents,
  grants,
  reviews,
  reviewVotes,
  runs,
  notifications,
  runEvents,
  sessions,
  toolConnections,
  users,
  workspaces,
  workspaceMembers,
} from "../db/schema.js";

/**
 * Reviews + evals flows against the real database (M10): verified-run
 * badges from logged runs, upsert semantics, helpful votes, run stats,
 * trust endpoint, reproducible eval runs (admin-gated), related rows.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("reviews + evals (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  let cookieA = "";
  let cookieB = "";
  let workspaceId = "";
  const userIds: string[] = [];

  beforeAll(async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    await runSeed(db);
  });

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      if (userIds.length) {
        const myReviews = await db.select({ id: reviews.id }).from(reviews).where(inArray(reviews.userId, userIds));
        if (myReviews.length) {
          await db.delete(reviewVotes).where(inArray(reviewVotes.reviewId, myReviews.map((r) => r.id)));
          await db.delete(reviews).where(inArray(reviews.id, myReviews.map((r) => r.id)));
        }
        await db.delete(reviewVotes).where(inArray(reviewVotes.userId, userIds));
      }
      const owned = userIds.length
        ? await db.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.ownerId, userIds))
        : [];
      const wsIds = owned.map((w) => w.id);
      if (wsIds.length) {
        const runRows = await db.select({ id: runs.id }).from(runs).where(inArray(runs.workspaceId, wsIds));
        if (runRows.length) {
          const ids = runRows.map((r) => r.id);
          await db.delete(notifications).where(inArray(notifications.runId, ids));
          await db.delete(approvals).where(inArray(approvals.runId, ids));
          await db.delete(runEvents).where(inArray(runEvents.runId, ids));
          await db.delete(runs).where(inArray(runs.id, ids));
        }
        await db.delete(grants).where(inArray(grants.workspaceId, wsIds));
        await db.delete(toolConnections).where(inArray(toolConnections.workspaceId, wsIds));
        await db.delete(auditEvents).where(inArray(auditEvents.workspaceId, wsIds));
        await db.delete(workspaceMembers).where(inArray(workspaceMembers.workspaceId, wsIds));
        await db.delete(workspaces).where(inArray(workspaces.id, wsIds));
      }
      if (userIds.length) {
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
    }
    await app.close();
    await closeDb();
  });

  async function signup(email: string, name: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/signup",
      payload: { email, password: "correct-horse-battery", name },
    });
    expect(res.statusCode).toBe(201);
    userIds.push((res.json() as { userId: string }).userId);
    return String(res.headers["set-cookie"]).split(";")[0] ?? "";
  }

  it("setup: two users", async () => {
    cookieA = await signup(`rev-a-${stamp}@example.invalid`, "Reviewer A");
    cookieB = await signup(`rev-b-${stamp}@example.invalid`, "Reviewer B");
    const list = await app.inject({ method: "GET", url: "/v1/workspaces", headers: { cookie: cookieA } });
    workspaceId = (list.json() as { items: Array<{ id: string }> }).items[0]?.id ?? "";
    expect(workspaceId).toBeTruthy();
  });

  it("review before any run is unverified; after a completed run it flips verified", async () => {
    const first = await app.inject({
      method: "POST",
      url: "/v1/agents/harbor-calendar/reviews",
      payload: { stars: 5, title: "Great", body: "Planning finally works.", tags: ["calendar"] },
      headers: { cookie: cookieA },
    });
    expect(first.statusCode).toBe(201);
    const firstBody = first.json() as { id: string; verifiedRun: boolean; authorInitials: string };
    expect(firstBody.verifiedRun).toBe(false);
    expect(firstBody.authorInitials).toBe("RA");

    // Complete a real run of harbor-calendar in this workspace.
    await app.inject({ method: "POST", url: `/v1/workspaces/${workspaceId}/tools/calendar/connect`, headers: { cookie: cookieA } });
    await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/grants`,
      payload: { scope: "calendar.read", resourcePattern: "primary", risk: "low" },
      headers: { cookie: cookieA },
    });
    const run = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/runs`,
      payload: { agentSlug: "harbor-calendar", task: "Plan my week" },
      headers: { cookie: cookieA },
    });
    expect((run.json() as { status: string }).status).toBe("completed");

    const second = await app.inject({
      method: "POST",
      url: "/v1/agents/harbor-calendar/reviews",
      payload: { stars: 4, title: "Good, updated", body: "Updated after running it." },
      headers: { cookie: cookieA },
    });
    const secondBody = second.json() as { id: string; verifiedRun: boolean; stars: number };
    expect(secondBody.id).toBe(firstBody.id); // upsert, one review per user
    expect(secondBody.verifiedRun).toBe(true);
    expect(secondBody.stars).toBe(4);
  });

  it("helpful votes toggle and count", async () => {
    const list = await app.inject({ method: "GET", url: "/v1/agents/harbor-calendar/reviews", headers: { cookie: cookieB } });
    expect(list.statusCode).toBe(200);
    const items = (list.json() as { items: Array<{ id: string; votedHelpful: boolean }> }).items;
    const mine = items.find((i) => i.votedHelpful === false);
    const target = items[0];
    expect(target).toBeTruthy();
    void mine;

    const vote = await app.inject({
      method: "POST",
      url: `/v1/reviews/${target?.id}/votes`,
      headers: { cookie: cookieB },
    });
    expect(vote.json()).toMatchObject({ votedHelpful: true, helpfulCount: 1 });

    const unvote = await app.inject({
      method: "POST",
      url: `/v1/reviews/${target?.id}/votes`,
      headers: { cookie: cookieB },
    });
    expect(unvote.json()).toMatchObject({ votedHelpful: false, helpfulCount: 0 });
  });

  it("stats + trust are computed server-side with sample sizes", async () => {
    const stats = await app.inject({ method: "GET", url: "/v1/agents/harbor-calendar/stats" });
    expect(stats.statusCode).toBe(200);
    const s = stats.json() as { completed: number; successRate: number | null; sampleSize: number };
    expect(s.completed).toBeGreaterThanOrEqual(1);
    expect(s.successRate).not.toBeNull();

    const trust = await app.inject({ method: "GET", url: "/v1/agents/harbor-calendar/trust" });
    expect(trust.statusCode).toBe(200);
    const t = trust.json() as { score: number | null; components: { sampleSize: number } };
    expect(t.score).not.toBeNull();
    expect(t.score ?? -1).toBeGreaterThanOrEqual(0);
    expect(t.score ?? 101).toBeLessThanOrEqual(100);
    expect(t.components.sampleSize).toBeGreaterThanOrEqual(10);
  });

  it("eval runs are admin-gated and reproducible", async () => {
    const denied = await app.inject({
      method: "POST",
      url: "/v1/agents/harbor-calendar/evals/run",
      payload: { workspaceId },
      headers: { cookie: cookieA },
    });
    expect(denied.statusCode).toBe(403);

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const [me] = await db.select({ id: users.id }).from(users).where(eq(users.email, `rev-a-${stamp}@example.invalid`));
    await db.update(users).set({ role: "admin" }).where(eq(users.id, me?.id ?? ""));

    const run1 = await app.inject({
      method: "POST",
      url: "/v1/agents/harbor-calendar/evals/run",
      payload: { workspaceId },
      headers: { cookie: cookieA },
    });
    expect(run1.statusCode).toBe(200);
    const r1 = run1.json() as { score: number; sampleSize: number };
    expect(r1.sampleSize).toBe(5);
    expect(r1.score).toBe(1); // deterministic fake completes all dry-run tasks

    const run2 = await app.inject({
      method: "POST",
      url: "/v1/agents/harbor-calendar/evals/run",
      payload: { workspaceId },
      headers: { cookie: cookieA },
    });
    expect((run2.json() as { score: number }).score).toBe(r1.score); // reproducible

    const evals = await app.inject({ method: "GET", url: "/v1/agents/harbor-calendar/evals" });
    const items = (evals.json() as { items: Array<{ score: number; sampleSize: number }> }).items;
    expect(items.length).toBeGreaterThanOrEqual(1);
    expect(items[0]?.score).toBe(r1.score);
  });

  it("related agents come from the same category, excluding self", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/agents/harbor-calendar/related" });
    expect(res.statusCode).toBe(200);
    const slugs = (res.json() as { items: Array<{ slug: string }> }).items.map((i) => i.slug);
    expect(slugs).not.toContain("harbor-calendar");
    expect(slugs).toContain("meeting-notes");
  });
});
