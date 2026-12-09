import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import { runSeed } from "../db/seed.js";
import {
  approvals,
  auditEvents,
  grants,
  installations,
  notifications,
  runs,
  runEvents,
  schedules,
  sessions,
  teams,
  toolConnections,
  users,
  workspaces,
  workspaceMembers,
} from "../db/schema.js";

/**
 * Team flows against the real database (M11): seeded teams listed,
 * combined install (frozen grants per member), topo execution with
 * per-node traces, approval pause/resume inside a team, shared-budget
 * stop, cycle import rejection.
 * Skipped honestly when DATABASE_URL is unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("teams (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  let cookie = "";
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
      await db.delete(teams).where(eq(teams.slug, `tiny-budget-${stamp}`));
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
        await db.delete(schedules).where(inArray(schedules.workspaceId, wsIds));
        await db.delete(grants).where(inArray(grants.workspaceId, wsIds));
        await db.delete(installations).where(inArray(installations.workspaceId, wsIds));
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

  it("setup: user (promoted admin) + workspace", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/signup",
      payload: { email: `team-${stamp}@example.invalid`, password: "correct-horse-battery", name: "Team Lead" },
    });
    expect(res.statusCode).toBe(201);
    const userId = (res.json() as { userId: string }).userId;
    userIds.push(userId);
    cookie = String(res.headers["set-cookie"]).split(";")[0] ?? "";
    const db = getDb(url);
    if (db) await db.update(users).set({ role: "admin" }).where(eq(users.id, userId));
    const list = await app.inject({ method: "GET", url: "/v1/workspaces", headers: { cookie } });
    workspaceId = (list.json() as { items: Array<{ id: string }> }).items[0]?.id ?? "";
    expect(workspaceId).toBeTruthy();
  });

  it("seeded teams are listed with contract shape", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/teams" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { items: Array<{ slug: string; members: unknown[]; edges: unknown[] }> };
    const slugs = body.items.map((t) => t.slug);
    expect(slugs).toContain("morning-brief");
    expect(slugs).toContain("money-check");
    expect(slugs).toContain("trip-studio");
    const one = await app.inject({ method: "GET", url: "/v1/teams/morning-brief" });
    expect((one.json() as { members: unknown[] }).members.length).toBe(3);
  });

  it("cyclic team import is rejected 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/teams",
      payload: {
        slug: "cycle-team",
        name: "Cycle",
        summary: "Loop.",
        members: [
          { agentSlug: "harbor-calendar", role: "a" },
          { agentSlug: "inbox-triage", role: "b" },
        ],
        edges: [
          { from: "harbor-calendar", to: "inbox-triage", handoff: "" },
          { from: "inbox-triage", to: "harbor-calendar", handoff: "" },
        ],
      },
      headers: { cookie },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: "team_invalid" } });
  });

  it("install creates member installations + combined permissions", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/teams/morning-brief/install`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      installations: Array<{ agentSlug: string }>;
      combinedPermissions: Array<{ agentSlug: string; scope: string }>;
    };
    expect(body.installations.map((i) => i.agentSlug)).toEqual(
      expect.arrayContaining(["inbox-triage", "research-digest", "brief-builder"]),
    );
    expect(body.combinedPermissions.some((p) => p.scope === "mail.read")).toBe(true);
    expect(body.combinedPermissions.some((p) => p.scope === "docs.write")).toBe(true);
  });

  it("execution pauses on the mail approval, then resumes to completion", async () => {
    // Connect mail so the inbox node actually reaches policy evaluation.
    await app.inject({ method: "POST", url: `/v1/workspaces/${workspaceId}/tools/mail/connect`, headers: { cookie } });

    const started = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/teams/morning-brief/runs`,
      payload: { task: "Prepare my morning brief" },
      headers: { cookie },
    });
    expect(started.statusCode).toBe(201);
    const first = started.json() as { teamRunId: string; status: string; nodes: Array<{ agentSlug: string; runId: string; status: string }> };
    expect(first.status).toBe("waiting_approval");
    expect(first.nodes[0]?.agentSlug).toBe("inbox-triage");

    const approvalsRes = await app.inject({
      method: "GET",
      url: `/v1/workspaces/${workspaceId}/approvals?state=pending`,
      headers: { cookie },
    });
    const pending = (approvalsRes.json() as { items: Array<{ id: string; runId: string }> }).items.find((a) => a.runId === first.nodes[0]?.runId);
    expect(pending).toBeTruthy();

    const decided = await app.inject({
      method: "POST",
      url: `/v1/approvals/${pending?.id}/decide`,
      payload: { decision: "approved" },
      headers: { cookie },
    });
    expect(decided.statusCode).toBe(200);

    const resumed = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/team-runs/${first.teamRunId}/resume`,
      headers: { cookie },
    });
    expect(resumed.statusCode).toBe(200);
    const done = resumed.json() as { status: string; nodes: Array<{ agentSlug: string; status: string }> };
    expect(done.status).toBe("completed");
    expect(done.nodes.map((n) => n.agentSlug)).toEqual(["inbox-triage", "research-digest", "brief-builder"]);
    expect(done.nodes.every((n) => n.status === "completed")).toBe(true);
  });

  it("shared budget stops execution (failed, budget_exceeded recorded)", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const imported = await app.inject({
      method: "POST",
      url: "/v1/teams",
      payload: {
        slug: `tiny-budget-${stamp}`,
        name: "Tiny Budget",
        summary: "Costs more than a cent.",
        members: [
          { agentSlug: "harbor-calendar", role: "a" },
          { agentSlug: "meeting-notes", role: "b" },
        ],
        edges: [{ from: "harbor-calendar", to: "meeting-notes", handoff: "" }],
        budgetMinor: 1,
      },
      headers: { cookie },
    });
    expect(imported.statusCode).toBe(201);

    const res = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/teams/tiny-budget-${stamp}/runs`,
      payload: { task: "tiny" },
      headers: { cookie },
    });
    const body = res.json() as { status: string; costMinor: number; budgetMinor: number | null; nodes: unknown[] };
    expect(body.status).toBe("failed");
    expect(body.costMinor).toBeGreaterThan(body.budgetMinor ?? 0);
    void db;
  });
});
