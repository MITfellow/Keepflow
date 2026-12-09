// @ts-nocheck
import { afterAll, describe, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "./index.js";
import { closeDb, getDb } from "./db/client.js";
import {
  auditEvents,
  sessions,
  users,
  workspaces,
  workspaceInvites,
  workspaceMembers,
} from "./db/schema.js";

/**
 * M1 auth + workspace flows against the real database.
 * Skipped honestly when DATABASE_URL is unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("auth + workspaces (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const created: { userIds: string[]; workspaceIds: string[] } = { userIds: [], workspaceIds: [] };
  let cookieA = "";
  let cookieB = "";
  let workspaceId = "";

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      // FK-safe cleanup order: audit/invites/members/sessions first, then
      // workspaces (incl. each user's personal workspace), then users.
      // Test-only deletes — production audit rows are never deleted.
      const owned = created.userIds.length
        ? await db
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(inArray(workspaces.ownerId, created.userIds))
        : [];
      const wsIds = [...new Set([...created.workspaceIds, ...owned.map((w) => w.id)])];
      if (wsIds.length) {
        await db.delete(auditEvents).where(inArray(auditEvents.workspaceId, wsIds));
        await db.delete(workspaceInvites).where(inArray(workspaceInvites.workspaceId, wsIds));
        await db.delete(workspaceMembers).where(inArray(workspaceMembers.workspaceId, wsIds));
        await db.delete(workspaces).where(inArray(workspaces.id, wsIds));
      }
      if (created.userIds.length) {
        await db.delete(sessions).where(inArray(sessions.userId, created.userIds));
        await db.delete(users).where(inArray(users.id, created.userIds));
      }
    }
    await app.close();
    await closeDb();
  });

  it("signup creates user + personal workspace + session cookie", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/signup",
      payload: { email: `flow-a-${Date.now()}@example.invalid`, password: "correct-horse-battery", name: "Flow A" },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { userId: string };
    created.userIds.push(body.userId);
    const setCookie = res.headers["set-cookie"];
    expect(setCookie).toContain("as_session=");
    cookieA = String(setCookie).split(";")[0] ?? "";
  });

  it("me reflects the signed-up user; wrong password is a generic 401", async () => {
    const me = await app.inject({ method: "GET", url: "/v1/me", headers: { cookie: cookieA } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ plan: "free" });

    const wrong = await app.inject({
      method: "POST",
      url: "/v1/auth/login",
      payload: { email: me.json().email as string, password: "wrong-password" },
    });
    expect(wrong.statusCode).toBe(401);
  });

  it("second user cannot see the first workspace (404, no leak)", async () => {
    const signupB = await app.inject({
      method: "POST",
      url: "/v1/auth/signup",
      payload: { email: `flow-b-${Date.now()}@example.invalid`, password: "correct-horse-battery", name: "Flow B" },
    });
    expect(signupB.statusCode).toBe(201);
    created.userIds.push((signupB.json() as { userId: string }).userId);
    cookieB = String(signupB.headers["set-cookie"]).split(";")[0] ?? "";

    const listA = await app.inject({ method: "GET", url: "/v1/workspaces", headers: { cookie: cookieA } });
    workspaceId = (listA.json() as { items: Array<{ id: string }> }).items[0]?.id ?? "";
    expect(workspaceId).toBeTruthy();
    created.workspaceIds.push(workspaceId);

    const peek = await app.inject({ method: "GET", url: `/v1/workspaces/${workspaceId}`, headers: { cookie: cookieB } });
    expect(peek.statusCode).toBe(404);
  });

  it("owner creates a workspace and adds the second user as member", async () => {
    const createdWs = await app.inject({
      method: "POST",
      url: "/v1/workspaces",
      payload: { name: "Flow WS" },
      headers: { cookie: cookieA },
    });
    expect(createdWs.statusCode).toBe(201);
    const newId = (createdWs.json() as { id: string }).id;
    created.workspaceIds.push(newId);

    const add = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${newId}/members`,
      payload: { userId: created.userIds[1], role: "member" },
      headers: { cookie: cookieA },
    });
    expect(add.statusCode).toBe(201);

    const members = await app.inject({ method: "GET", url: `/v1/workspaces/${newId}/members`, headers: { cookie: cookieB } });
    expect(members.statusCode).toBe(200);
    expect((members.json() as { items: unknown[] }).items).toHaveLength(2);
  });

  it("logout invalidates the session", async () => {
    const out = await app.inject({ method: "POST", url: "/v1/auth/logout", headers: { cookie: cookieB } });
    expect(out.statusCode).toBe(200);
    const me = await app.inject({ method: "GET", url: "/v1/me", headers: { cookie: cookieB } });
    expect(me.statusCode).toBe(401);
  });
});
