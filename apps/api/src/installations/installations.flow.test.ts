import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import { runSeed, buildManifest, AGENT_SEEDS, PUBLISHER_SEEDS } from "../db/seed.js";
import {
  approvals,
  auditEvents,
  agents,
  agentVersions,
  grants,
  installations,
  runs,
  notifications,
  runEvents,
  schedules,
  sessions,
  users,
  waitlist,
  workspaces,
  workspaceMembers,
} from "../db/schema.js";
import { importPackage, transitionVersion } from "../catalog/service.js";

/**
 * Installation lifecycle against the real database (M9): install pins a
 * version + frozen grants, dedupe, pause, update with permission
 * re-approval, trial limits (dry-run), schedules (create + run-due),
 * waitlist idempotency, removal revokes grants.
 * Skipped honestly when DATABASE_URL is unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("installations (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  let cookie = "";
  let workspaceId = "";
  let installationId = "";
  const userIds: string[] = [];

  beforeAll(async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    await runSeed(db);
  });

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      await db.delete(waitlist).where(eq(waitlist.email, `wl-${stamp}@example.invalid`));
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
        await db.delete(auditEvents).where(inArray(auditEvents.workspaceId, wsIds));
        await db.delete(workspaceMembers).where(inArray(workspaceMembers.workspaceId, wsIds));
        await db.delete(workspaces).where(inArray(workspaces.id, wsIds));
      }
      if (userIds.length) {
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
      // Remove the test-published 1.1.0 layered onto the shared seed agent
      // (after workspace installations are gone, so the FK is free).
      const harbor = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, "harbor-calendar"));
      if (harbor[0]) {
        await db
          .delete(agentVersions)
          .where(and(eq(agentVersions.agentId, harbor[0].id), eq(agentVersions.version, "1.1.0")));
      }
    }
    await app.close();
    await closeDb();
  });

  it("setup: user + workspace", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/signup",
      payload: { email: `inst-${stamp}@example.invalid`, password: "correct-horse-battery", name: "Inst" },
    });
    expect(res.statusCode).toBe(201);
    userIds.push((res.json() as { userId: string }).userId);
    cookie = String(res.headers["set-cookie"]).split(";")[0] ?? "";
    const list = await app.inject({ method: "GET", url: "/v1/workspaces", headers: { cookie } });
    workspaceId = (list.json() as { items: Array<{ id: string }> }).items[0]?.id ?? "";
    expect(workspaceId).toBeTruthy();
  });

  it("install pins the version and freezes grants; reinstall dedupes", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/installations`,
      payload: { agentSlug: "harbor-calendar", version: "1.0.0", approvalMode: "ask_risky", spendCapMinor: 5000 },
      headers: { cookie },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { id: string; version: string; state: string };
    installationId = body.id;
    expect(body.version).toBe("1.0.0");
    expect(body.state).toBe("active");

    const again = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/installations`,
      payload: { agentSlug: "harbor-calendar" },
      headers: { cookie },
    });
    expect((again.json() as { id: string }).id).toBe(installationId);

    const grantsRes = await app.inject({
      method: "GET",
      url: `/v1/workspaces/${workspaceId}/grants?state=active`,
      headers: { cookie },
    });
    const items = (grantsRes.json() as { items: Array<{ scope: string; frozen: boolean }> }).items;
    const cal = items.find((g) => g.scope === "calendar.read");
    expect(cal?.frozen).toBe(true);

    const patched = await app.inject({
      method: "PATCH",
      url: `/v1/workspaces/${workspaceId}/installations/${installationId}`,
      payload: { state: "paused" },
      headers: { cookie },
    });
    expect((patched.json() as { state: string }).state).toBe("paused");
    await app.inject({
      method: "PATCH",
      url: `/v1/workspaces/${workspaceId}/installations/${installationId}`,
      payload: { state: "active" },
      headers: { cookie },
    });
  });

  it("update with new scopes requires re-approval, then applies", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const seed = AGENT_SEEDS[0];
    if (!seed) throw new Error("seed missing");
    const pub = PUBLISHER_SEEDS.find((p) => p.slug === seed.publisherSlug);
    if (!pub) throw new Error("pub missing");
    const harbor = await db.select({ id: agents.id, publisherId: agents.publisherId }).from(agents).where(eq(agents.slug, "harbor-calendar"));
    // Deterministic start: clear any 1.1.0 left by an earlier crashed run
    // (this workspace's pin is 1.0.0, so no FK blocks the delete).
    if (harbor[0]) {
      await db
        .delete(agentVersions)
        .where(and(eq(agentVersions.agentId, harbor[0].id), eq(agentVersions.version, "1.1.0")));
    }
    const manifest = buildManifest(seed, harbor[0]?.publisherId ?? "pub", pub);
    manifest.version = "1.1.0";
    manifest.versions = [
      { version: "1.1.0", publishedAt: "2026-12-09T00:00:00.000Z", changelog: "Adds mail read for briefings.", current: true },
    ];
    manifest.permissions = [
      ...manifest.permissions,
      { scope: "mail.read", resourcePattern: "primary inbox", risk: "medium", justification: "Reads the inbox to prepare morning briefings.", alwaysRequiresApproval: false },
    ];

    const imported = await importPackage(db, manifest, { actor: "m9-test" });
    expect(imported.status).toBe("imported");
    await transitionVersion(db, "harbor-calendar", "1.1.0", "published", "m9-test");

    const updates = await app.inject({
      method: "GET",
      url: `/v1/workspaces/${workspaceId}/updates`,
      headers: { cookie },
    });
    const upd = (updates.json() as Array<{ id: string; updateAvailable?: boolean; newScopes?: string[] }>).find((i) => i.id === installationId);
    expect(upd?.updateAvailable).toBe(true);
    expect(upd?.newScopes).toContain("mail.read");

    const apply1 = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/updates/apply`,
      payload: { installationId },
      headers: { cookie },
    });
    const a1 = apply1.json() as { updated: boolean; needsApproval?: boolean; approvalId?: string };
    expect(a1).toMatchObject({ updated: false, needsApproval: true });
    expect(a1.approvalId).toBeTruthy();

    const decided = await app.inject({
      method: "POST",
      url: `/v1/approvals/${a1.approvalId}/decide`,
      payload: { decision: "approved" },
      headers: { cookie },
    });
    expect(decided.statusCode).toBe(200);

    const apply2 = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/updates/apply`,
      payload: { installationId },
      headers: { cookie },
    });
    expect(apply2.json()).toMatchObject({ updated: true, version: "1.1.0" });

    const grantsRes = await app.inject({
      method: "GET",
      url: `/v1/workspaces/${workspaceId}/grants?state=active`,
      headers: { cookie },
    });
    const scopes = (grantsRes.json() as { items: Array<{ scope: string }> }).items.map((g) => g.scope);
    expect(scopes).toContain("mail.read");
  });

  it("trials: dry-run executes, limit enforced server-side", async () => {
    for (let i = 0; i < 3; i += 1) {
      const res = await app.inject({
        method: "POST",
        url: `/v1/workspaces/${workspaceId}/agents/harbor-calendar/trials`,
        payload: { task: `Trial plan ${i}` },
        headers: { cookie },
      });
      expect(res.statusCode, `trial ${i}`).toBe(200);
      expect((res.json() as { status: string }).status).toBe("completed");
    }
    const exhausted = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/agents/harbor-calendar/trials`,
      payload: { task: "One too many" },
      headers: { cookie },
    });
    expect(exhausted.statusCode).toBe(403);
    expect(exhausted.json()).toMatchObject({ error: { code: "trial_exhausted" } });
  });

  it("schedules: cron computes next run; due once-schedule executes via run-due", async () => {
    const cron = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/schedules`,
      payload: { installationId, task: "Plan the week", kind: "cron", label: "Weekdays 9am", cronExpr: "0 9 * * 1-5" },
      headers: { cookie },
    });
    expect(cron.statusCode).toBe(201);
    const cronBody = cron.json() as { nextRunAt: string | null };
    expect(cronBody.nextRunAt).toBeTruthy();
    expect(new Date(cronBody.nextRunAt ?? "").getUTCHours()).toBe(9);

    const bad = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/schedules`,
      payload: { installationId, task: "x", kind: "cron", label: "bad", cronExpr: "99 * * * *" },
      headers: { cookie },
    });
    expect(bad.statusCode).toBe(400);

    const once = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/schedules`,
      payload: { installationId, task: "One-off plan", kind: "once", label: "Now", runAt: new Date(Date.now() - 1000).toISOString() },
      headers: { cookie },
    });
    expect(once.statusCode).toBe(201);

    const due = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/schedules/run-due`,
      headers: { cookie },
    });
    expect(due.statusCode).toBe(200);
    const dueBody = due.json() as { executed: string[] };
    expect(dueBody.executed.length).toBeGreaterThanOrEqual(1);

    // Once-schedule consumed → paused, not re-run.
    const due2 = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/schedules/run-due`,
      headers: { cookie },
    });
    expect((due2.json() as { executed: string[] }).executed).toHaveLength(0);
  });

  it("waitlist joins idempotently (public)", async () => {
    const first = await app.inject({
      method: "POST",
      url: "/v1/agents/wander-guide/waitlist",
      payload: { email: `wl-${stamp}@example.invalid`, workspaceId },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ waitlisted: true, deduped: false });
    const second = await app.inject({
      method: "POST",
      url: "/v1/agents/wander-guide/waitlist",
      payload: { email: `wl-${stamp}@example.invalid`, workspaceId },
    });
    expect(second.json()).toMatchObject({ deduped: true });
  });

  it("remove revokes grants and deletes the installation", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: `/v1/workspaces/${workspaceId}/installations/${installationId}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(204);

    const revoked = await app.inject({
      method: "GET",
      url: `/v1/workspaces/${workspaceId}/grants?state=revoked`,
      headers: { cookie },
    });
    const scopes = (revoked.json() as { items: Array<{ scope: string }> }).items.map((g) => g.scope);
    expect(scopes).toContain("calendar.read");

    const list = await app.inject({
      method: "GET",
      url: `/v1/workspaces/${workspaceId}/installations`,
      headers: { cookie },
    });
    expect((list.json() as unknown[]).length).toBe(0);
  });
});
