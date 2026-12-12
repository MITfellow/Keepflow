import { afterAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import { mintToken } from "../orgs/tokens.js";
import {
  apiTokens,
  auditEvents,
  messages,
  organizations,
  organizationMembers,
  sessions,
  threads,
  users,
  workspaces,
  workspaceMembers,
} from "../db/schema.js";

/**
 * Cloud threads (CP2, ADR-0019) against the real database: create,
 * append (auto-title from the first user message), ordered reads with
 * message counts, patch rename/archive, cross-workspace 404s (never a
 * leak), unauthenticated 401, and cascade delete.
 * Skipped honestly when DATABASE_URL is unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("threads (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  const userIds: string[] = [];
  let cookieA = "";
  let cookieB = "";
  let workspaceA = "";
  let threadId = "";

  const userBody = "Please summarise the attached quarterly planning notes into next steps";
  const assistantBody = "Here is the summary.";

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      // FK-safe cleanup: threads (messages cascade) before workspaces,
      // then members/sessions, then users.
      const owned = userIds.length
        ? await db.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.ownerId, userIds))
        : [];
      const wsIds = owned.map((w) => w.id);
      if (wsIds.length) {
        await db.delete(threads).where(inArray(threads.workspaceId, wsIds));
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

  it("setup: user A with own workspace, user B with own workspace", async () => {
    const signupA = await app.inject({
      method: "POST",
      url: "/v1/auth/signup",
      payload: { email: `threads-a-${stamp}@example.invalid`, password: "correct-horse-battery", name: "Threads A" },
    });
    expect(signupA.statusCode).toBe(201);
    userIds.push((signupA.json() as { userId: string }).userId);
    cookieA = String(signupA.headers["set-cookie"]).split(";")[0] ?? "";

    const listA = await app.inject({ method: "GET", url: "/v1/workspaces", headers: { cookie: cookieA } });
    workspaceA = (listA.json() as { items: Array<{ id: string }> }).items[0]?.id ?? "";
    expect(workspaceA).toBeTruthy();

    const signupB = await app.inject({
      method: "POST",
      url: "/v1/auth/signup",
      payload: { email: `threads-b-${stamp}@example.invalid`, password: "correct-horse-battery", name: "Threads B" },
    });
    expect(signupB.statusCode).toBe(201);
    userIds.push((signupB.json() as { userId: string }).userId);
    cookieB = String(signupB.headers["set-cookie"]).split(";")[0] ?? "";
    expect(cookieB).toBeTruthy();
  });

  it("create returns 201 thread shape with messageCount 0", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/threads",
      payload: { agentSlug: "harbor-calendar" },
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as {
      id: string; title: string; agentSlug: string | null; status: string;
      createdAt: string; updatedAt: string; messageCount: number;
    };
    threadId = body.id;
    expect(body.id).toBeTruthy();
    expect(body.title).toBe("");
    expect(body.agentSlug).toBe("harbor-calendar");
    expect(body.status).toBe("active");
    expect(body.messageCount).toBe(0);
    expect(body.createdAt).toBeTruthy();
    expect(body.updatedAt).toBeTruthy();
  });

  it("appending the first user message auto-titles from its first 60 chars", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/v1/threads/${threadId}/messages`,
      payload: { role: "user", body: userBody },
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(201);
    const msg = res.json() as { id: string; role: string; body: string; runId: string | null; createdAt: string };
    expect(msg.id).toBeTruthy();
    expect(msg.role).toBe("user");
    expect(msg.body).toBe(userBody);
    expect(msg.runId).toBeNull();
    expect(msg.createdAt).toBeTruthy();

    const detail = await app.inject({ method: "GET", url: `/v1/threads/${threadId}`, headers: { cookie: cookieA } });
    expect((detail.json() as { title: string }).title).toBe(userBody.slice(0, 60));
  });

  it("appending an assistant message keeps the auto-title", async () => {
    const runId = "run-threads-1";
    const res = await app.inject({
      method: "POST",
      url: `/v1/threads/${threadId}/messages`,
      payload: { role: "assistant", body: assistantBody, runId },
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ role: "assistant", body: assistantBody, runId });
  });

  it("get returns messages ordered by creation with messageCount 2", async () => {
    const res = await app.inject({ method: "GET", url: `/v1/threads/${threadId}`, headers: { cookie: cookieA } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      id: string; title: string; messageCount: number;
      messages: Array<{ role: string; body: string }>;
    };
    expect(body.id).toBe(threadId);
    expect(body.title).toBe(userBody.slice(0, 60));
    expect(body.messageCount).toBe(2);
    expect(body.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(body.messages.map((m) => m.body)).toEqual([userBody, assistantBody]);
  });

  it("list returns total 1 with the message count", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/threads", headers: { cookie: cookieA } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { items: Array<{ id: string; messageCount: number }>; total: number };
    expect(body.total).toBe(1);
    expect(body.items[0]?.id).toBe(threadId);
    expect(body.items[0]?.messageCount).toBe(2);
  });

  it("patch renames and archives the thread", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `/v1/threads/${threadId}`,
      payload: { title: "Renamed thread", status: "archived" },
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { title: string; status: string; messageCount: number };
    expect(body.title).toBe("Renamed thread");
    expect(body.status).toBe("archived");
    expect(body.messageCount).toBe(2);
  });

  it("user B gets 404 (never 403) for get/patch/append/delete of A's thread", async () => {
    const detail = await app.inject({ method: "GET", url: `/v1/threads/${threadId}`, headers: { cookie: cookieB } });
    expect(detail.statusCode).toBe(404);

    const patched = await app.inject({
      method: "PATCH",
      url: `/v1/threads/${threadId}`,
      payload: { title: "Hijacked", status: "active" },
      headers: { cookie: cookieB },
    });
    expect(patched.statusCode).toBe(404);

    const appended = await app.inject({
      method: "POST",
      url: `/v1/threads/${threadId}/messages`,
      payload: { role: "user", body: "intrusion" },
      headers: { cookie: cookieB },
    });
    expect(appended.statusCode).toBe(404);

    const removed = await app.inject({
      method: "DELETE",
      url: `/v1/threads/${threadId}`,
      headers: { cookie: cookieB },
    });
    expect(removed.statusCode).toBe(404);

    // A's thread is untouched by B's attempts.
    const still = await app.inject({ method: "GET", url: `/v1/threads/${threadId}`, headers: { cookie: cookieA } });
    expect(still.statusCode).toBe(200);
    expect((still.json() as { title: string }).title).toBe("Renamed thread");
  });

  it("unauthenticated POST is 401", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/threads",
      payload: { title: "Nope" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("delete own thread is 204, then get is 404 and messages are gone", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: `/v1/threads/${threadId}`,
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(204);

    const detail = await app.inject({ method: "GET", url: `/v1/threads/${threadId}`, headers: { cookie: cookieA } });
    expect(detail.statusCode).toBe(404);

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const rows = await db.select({ id: messages.id }).from(messages).where(eq(messages.threadId, threadId));
    expect(rows).toHaveLength(0);
  });

  it("bearer API token (agents scopes) can use thread routes; read-only token cannot write", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const userA = userIds[0] as string;
    const [org] = await db
      .insert(organizations)
      .values({ slug: `threads-bearer-${stamp}`, name: `Threads Bearer ${stamp}`, createdBy: userA })
      .returning({ id: organizations.id });
    if (!org) throw new Error("org insert failed");
    await db.insert(organizationMembers).values({ organizationId: org.id, userId: userA, role: "owner" });
    const emailA = `threads-a-${stamp}@example.invalid`;
    const writeToken = (
      await mintToken(db, {
        orgId: org.id,
        actorId: userA,
        actorEmail: emailA,
        name: "threads-bearer-write",
        scopes: ["agents:read", "agents:write"],
      })
    ).plaintext;
    const readToken = (
      await mintToken(db, {
        orgId: org.id,
        actorId: userA,
        actorEmail: emailA,
        name: "threads-bearer-read",
        scopes: ["agents:read"],
      })
    ).plaintext;
    let bearerThreadId = "";
    try {
      const created = await app.inject({
        method: "POST",
        url: "/v1/threads",
        payload: { title: "Bearer thread" },
        headers: { authorization: `Bearer ${writeToken}` },
      });
      expect(created.statusCode).toBe(201);
      bearerThreadId = (created.json() as { id: string }).id;
      expect(bearerThreadId).toBeTruthy();

      const listed = await app.inject({
        method: "GET",
        url: "/v1/threads",
        headers: { authorization: `Bearer ${writeToken}` },
      });
      expect(listed.statusCode).toBe(200);
      expect((listed.json() as { items: Array<{ id: string }> }).items.map((t) => t.id)).toContain(bearerThreadId);

      const appended = await app.inject({
        method: "POST",
        url: `/v1/threads/${bearerThreadId}/messages`,
        payload: { role: "user", body: "via bearer token" },
        headers: { authorization: `Bearer ${writeToken}` },
      });
      expect(appended.statusCode).toBe(201);

      const detail = await app.inject({
        method: "GET",
        url: `/v1/threads/${bearerThreadId}`,
        headers: { authorization: `Bearer ${writeToken}` },
      });
      expect(detail.statusCode).toBe(200);
      expect((detail.json() as { messages: Array<{ body: string }> }).messages[0]?.body).toBe("via bearer token");

      const readOnlyDenied = await app.inject({
        method: "POST",
        url: "/v1/threads",
        payload: { title: "Nope" },
        headers: { authorization: `Bearer ${readToken}` },
      });
      expect(readOnlyDenied.statusCode).toBe(403);

      const unknownBearer = await app.inject({
        method: "GET",
        url: "/v1/threads",
        headers: { authorization: "Bearer ask_live_not-a-real-token" },
      });
      expect(unknownBearer.statusCode).toBe(401);
    } finally {
      if (bearerThreadId) {
        await db.delete(threads).where(eq(threads.id, bearerThreadId));
      }
      await db.delete(apiTokens).where(eq(apiTokens.organizationId, org.id));
      await db.delete(organizationMembers).where(eq(organizationMembers.organizationId, org.id));
      await db.delete(organizations).where(eq(organizations.id, org.id));
    }
  });
});
