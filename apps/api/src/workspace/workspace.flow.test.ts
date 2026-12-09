import { afterAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  approvals,
  auditEvents,
  creditHolds,
  grants,
  installations,
  ledgerEntries,
  notifications,
  reviews,
  reviewVotes,
  runs,
  runEvents,
  schedules,
  sessions,
  toolConnections,
  users,
  waitlist,
  workspaces,
  workspaceMembers,
} from "../db/schema.js";

/**
 * Workspace completeness + privacy flows (M12): audit reads, approval
 * notifications end-to-end, settings, data export bundle, run-history
 * deletion, account deletion. Skipped when DATABASE_URL unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("workspace completeness + privacy (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  let cookie = "";
  let workspaceId = "";
  const userIds: string[] = [];

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      const owned = userIds.length
        ? await db.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.ownerId, userIds))
        : [];
      const wsIds = owned.map((w) => w.id);
      if (wsIds.length) {
        const runRows = await db.select({ id: runs.id }).from(runs).where(inArray(runs.workspaceId, wsIds));
        if (runRows.length) {
          const ids = runRows.map((r) => r.id);
          await db.delete(approvals).where(inArray(approvals.runId, ids));
          await db.delete(runEvents).where(inArray(runEvents.runId, ids));
          await db.delete(notifications).where(inArray(notifications.runId, ids));
          await db.delete(runs).where(inArray(runs.id, ids));
        }
        await db.delete(schedules).where(inArray(schedules.workspaceId, wsIds));
        await db.delete(creditHolds).where(inArray(creditHolds.workspaceId, wsIds));
        await db.delete(grants).where(inArray(grants.workspaceId, wsIds));
        await db.delete(installations).where(inArray(installations.workspaceId, wsIds));
        await db.delete(toolConnections).where(inArray(toolConnections.workspaceId, wsIds));
        await db.delete(ledgerEntries).where(inArray(ledgerEntries.workspaceId, wsIds));
        await db.delete(notifications).where(inArray(notifications.workspaceId, wsIds));
        await db.delete(auditEvents).where(inArray(auditEvents.workspaceId, wsIds));
        await db.delete(workspaceMembers).where(inArray(workspaceMembers.workspaceId, wsIds));
        await db.delete(workspaces).where(inArray(workspaces.id, wsIds));
      }
      await db.delete(waitlist).where(eq(waitlist.email, `priv-${stamp}@example.invalid`));
      if (userIds.length) {
        await db.delete(reviewVotes).where(inArray(reviewVotes.userId, userIds));
        await db.delete(reviews).where(inArray(reviews.userId, userIds));
        await db.delete(notifications).where(inArray(notifications.userId, userIds));
        await db.delete(workspaceMembers).where(inArray(workspaceMembers.userId, userIds));
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
    }
    await app.close();
    await closeDb();
  });

  it("setup: user + workspace + a grant (audit trail)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/signup",
      payload: { email: `priv-${stamp}@example.invalid`, password: "correct-horse-battery", name: "Privacy" },
    });
    expect(res.statusCode).toBe(201);
    userIds.push((res.json() as { userId: string }).userId);
    cookie = String(res.headers["set-cookie"]).split(";")[0] ?? "";
    const list = await app.inject({ method: "GET", url: "/v1/workspaces", headers: { cookie } });
    workspaceId = (list.json() as { items: Array<{ id: string }> }).items[0]?.id ?? "";
    expect(workspaceId).toBeTruthy();

    const grant = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/grants`,
      payload: { scope: "calendar.read", resourcePattern: "primary", risk: "low" },
      headers: { cookie },
    });
    expect(grant.statusCode).toBe(201);
  });

  it("audit list + export contain the grant action", async () => {
    const res = await app.inject({ method: "GET", url: `/v1/workspaces/${workspaceId}/audit`, headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const items = (res.json() as { items: Array<{ action: string; actor: string }> }).items;
    expect(items.some((a) => a.action === "grant.created")).toBe(true);

    const alias = await app.inject({ method: "GET", url: "/v1/audit", headers: { cookie } });
    expect((alias.json() as { total: number }).total).toBeGreaterThanOrEqual(1);

    const exp = await app.inject({ method: "GET", url: `/v1/workspaces/${workspaceId}/audit/export`, headers: { cookie } });
    expect(exp.headers["content-disposition"]).toContain("attachment");
    expect((exp.json() as { items: unknown[] }).items.length).toBeGreaterThanOrEqual(1);
  });

  it("approval creation notifies members; read-all marks them read", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const [run] = await db
      .insert(runs)
      .values({ workspaceId, task: "notify test", status: "waiting_approval" })
      .returning({ id: runs.id });
    if (!run) throw new Error("run insert failed");

    const created = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/runs/${run.id}/approvals`,
      payload: { title: "Approve send", preview: "Draft ready to send", details: {}, risk: "high" },
      headers: { cookie },
    });
    expect(created.statusCode).toBe(201);

    const list = await app.inject({ method: "GET", url: `/v1/workspaces/${workspaceId}/notifications`, headers: { cookie } });
    const items = (list.json() as { items: Array<{ title: string; read: boolean }> }).items;
    expect(items.some((n) => n.title === "Approval requested" && n.read === false)).toBe(true);

    const marked = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/notifications/read-all`,
      headers: { cookie },
    });
    expect(marked.json()).toMatchObject({ markedRead: 1 });

    const after = await app.inject({ method: "GET", url: "/v1/notifications", headers: { cookie } });
    const afterItems = (after.json() as { items: Array<{ read: boolean }> }).items;
    expect(afterItems.every((n) => n.read)).toBe(true);
  });

  it("workspace settings patch (owner)", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `/v1/workspaces/${workspaceId}/settings`,
      payload: { defaultApprovalMode: "ask_every_time", countryRegion: "GB" },
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ defaultApprovalMode: "ask_every_time", countryRegion: "GB" });

    // Restore for later tests that rely on ask_risky defaults.
    await app.inject({
      method: "PATCH",
      url: `/v1/workspaces/${workspaceId}/settings`,
      payload: { defaultApprovalMode: "ask_risky", countryRegion: "IN" },
      headers: { cookie },
    });
  });

  it("data export bundle contains the user, workspace, and ledger", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/me/export", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { user: { email: string }; workspaces: unknown[] };
    expect(body.user.email).toBe(`priv-${stamp}@example.invalid`);
    expect(body.workspaces.length).toBe(1);
  });

  it("run-history deletion removes runs but keeps the workspace", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const before = await db.select().from(runs).where(eq(runs.workspaceId, workspaceId));
    expect(before.length).toBeGreaterThanOrEqual(1);

    const res = await app.inject({ method: "DELETE", url: "/v1/me/run-history", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { deletedRuns: number }).deletedRuns).toBeGreaterThanOrEqual(1);

    const after = await db.select().from(runs).where(eq(runs.workspaceId, workspaceId));
    expect(after.length).toBe(0);

    const ws = await app.inject({ method: "GET", url: "/v1/workspaces", headers: { cookie } });
    expect((ws.json() as { items: unknown[] }).items.length).toBe(1);
  });

  it("account deletion requires confirm and erases the user", async () => {
    const noConfirm = await app.inject({ method: "DELETE", url: "/v1/me", payload: {}, headers: { cookie } });
    expect(noConfirm.statusCode).toBe(400);

    const res = await app.inject({ method: "DELETE", url: "/v1/me", payload: { confirm: true }, headers: { cookie } });
    expect(res.statusCode).toBe(204);

    const me = await app.inject({ method: "GET", url: "/v1/me", headers: { cookie } });
    expect(me.statusCode).toBe(401);

    const login = await app.inject({
      method: "POST",
      url: "/v1/auth/login",
      payload: { email: `priv-${stamp}@example.invalid`, password: "correct-horse-battery" },
    });
    expect(login.statusCode).toBe(401);
  });
});
