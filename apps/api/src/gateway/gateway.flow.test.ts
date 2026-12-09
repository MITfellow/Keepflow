import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import { runSeed } from "../db/seed.js";
import { approvals, auditEvents, grants, notifications, runs, sessions, toolConnections, tools, users, workspaces, workspaceMembers } from "../db/schema.js";

/**
 * Tool gateway flows against the real database (M6): registry reads,
 * connect → policy-gated execute → approval on high risk → revoke,
 * SSRF block, and a vault-dump check (no plaintext credential in DB).
 * Skipped honestly when DATABASE_URL is unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("tool gateway (live DB)", () => {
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
      const owned = userIds.length
        ? await db.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.ownerId, userIds))
        : [];
      const wsIds = owned.map((w) => w.id);
      if (wsIds.length) {
        const runRows = await db.select({ id: runs.id }).from(runs).where(inArray(runs.workspaceId, wsIds));
        if (runRows.length) {
          await db.delete(notifications).where(inArray(notifications.runId, runRows.map((r) => r.id)));
        await db.delete(approvals).where(inArray(approvals.runId, runRows.map((r) => r.id)));
          await db.delete(runs).where(inArray(runs.id, runRows.map((r) => r.id)));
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

  it("setup: user + workspace", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/signup",
      payload: { email: `gw-${stamp}@example.invalid`, password: "correct-horse-battery", name: "GW" },
    });
    expect(res.statusCode).toBe(201);
    userIds.push((res.json() as { userId: string }).userId);
    cookie = String(res.headers["set-cookie"]).split(";")[0] ?? "";
    const list = await app.inject({ method: "GET", url: "/v1/workspaces", headers: { cookie } });
    workspaceId = (list.json() as { items: Array<{ id: string }> }).items[0]?.id ?? "";
    expect(workspaceId).toBeTruthy();
  });

  it("registry: 12 first-party tools listed and fetchable", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/tools" });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { items: Array<{ slug: string }>; total: number };
    expect(body.total).toBe(12);
    expect(body.items.map((t) => t.slug)).toContain("calendar");

    const one = await app.inject({ method: "GET", url: "/v1/tools/calendar" });
    expect(one.statusCode).toBe(200);
    expect((one.json() as { scopes: string[] }).scopes).toContain("calendar.read");

    const missing = await app.inject({ method: "GET", url: "/v1/tools/nope" });
    expect(missing.statusCode).toBe(404);
  });

  it("connect → execute denied without grant → grant → executed (stand-in)", async () => {
    const connect = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/tools/calendar/connect`,
      headers: { cookie },
    });
    expect(connect.statusCode).toBe(201);
    expect(connect.json()).toMatchObject({ toolSlug: "calendar", state: "connected", provider: "stand-in" });

    const denied = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/tools/calendar/execute`,
      payload: { action: "list_events", scope: "calendar.read", resourcePattern: "primary", risk: "low" },
      headers: { cookie },
    });
    expect(denied.statusCode).toBe(200);
    expect(denied.json()).toMatchObject({ outcome: "deny", code: "no_matching_grant" });

    const grant = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/grants`,
      payload: { scope: "calendar.read", resourcePattern: "primary", risk: "low" },
      headers: { cookie },
    });
    expect(grant.statusCode).toBe(201);

    const executed = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/tools/calendar/execute`,
      payload: { action: "list_events", scope: "calendar.read", resourcePattern: "primary", risk: "low", params: { days: 7 } },
      headers: { cookie },
    });
    expect(executed.statusCode).toBe(200);
    const body = executed.json() as { outcome: string; tokenFingerprint?: string; provider?: string };
    expect(body.outcome).toBe("executed");
    expect(body.provider).toBe("stand-in");
    expect(body.tokenFingerprint).toMatch(/^[0-9a-f]{8}$/);
  });

  it("high-risk execute creates an approval instead of running", async () => {
    await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/tools/mail/connect`,
      headers: { cookie },
    });
    await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/grants`,
      payload: { scope: "mail.send", resourcePattern: "primary outbox", risk: "high" },
      headers: { cookie },
    });
    const res = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/tools/mail/execute`,
      payload: { action: "send_reply", scope: "mail.send", resourcePattern: "primary outbox", risk: "high" },
      headers: { cookie },
    });
    const body = res.json() as { outcome: string; code?: string; approvalId?: string };
    expect(body.outcome).toBe("needs_approval");
    expect(body.approvalId).toBeTruthy();
  });

  it("SSRF: execute with a metadata URL is blocked 403", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/tools/browser/connect`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(201);
    const blocked = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/tools/browser/execute`,
      payload: { action: "open", params: { url: "https://169.254.169.254/latest/meta-data/" } },
      headers: { cookie },
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json()).toMatchObject({ error: { code: "ssrf_blocked" } });
  });

  it("vault dump: no plaintext credential anywhere in DB rows", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const calendar = await db.select().from(tools).where(eq(tools.slug, "calendar"));
    const toolId = calendar[0]?.id;
    if (!toolId) throw new Error("calendar tool missing");
    const conns = await db
      .select()
      .from(toolConnections)
      .where(and(eq(toolConnections.workspaceId, workspaceId), eq(toolConnections.toolId, toolId)));
    const conn = conns[0];
    expect(conn?.vaultCiphertext).toBeTruthy();
    expect(conn?.vaultCiphertext).not.toContain("standin_");

    const audit = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.workspaceId, workspaceId));
    for (const row of audit) {
      expect(JSON.stringify(row.inputSummary)).not.toContain("standin_");
    }
  });

  it("revoke wipes the credential and blocks further execution", async () => {
    const revoked = await app.inject({
      method: "DELETE",
      url: `/v1/workspaces/${workspaceId}/tools/calendar/connect`,
      headers: { cookie },
    });
    expect(revoked.statusCode).toBe(204);

    const res = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/tools/calendar/execute`,
      payload: { action: "list_events", scope: "calendar.read", resourcePattern: "primary", risk: "low" },
      headers: { cookie },
    });
    expect(res.json()).toMatchObject({ outcome: "deny", code: "tool_not_connected" });

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const calendar = await db.select().from(tools).where(eq(tools.slug, "calendar"));
    const conns = await db
      .select()
      .from(toolConnections)
      .where(and(eq(toolConnections.workspaceId, workspaceId), eq(toolConnections.toolId, calendar[0]?.id ?? "")));
    expect(conns[0]?.vaultCiphertext).toBe("");
    expect(conns[0]?.state).toBe("revoked");
  });
});
