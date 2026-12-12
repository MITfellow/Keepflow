import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  apiTokens,
  auditEvents,
  organizationMembers,
  organizations,
  sessions,
  threads,
  users,
  workspaces,
  workspaceMembers,
} from "../db/schema.js";
import { mintToken } from "../orgs/tokens.js";

/**
 * Sync v1 (C-6, ADR-0024) against the real database: push counts,
 * idempotent re-push (skipped, not duplicated), pull ordering +
 * empty future pull, invalid cursor 422, thread last-write-wins
 * (older skipped / newer applied), message immutability conflict,
 * cross-workspace thread conflict leaving the owner untouched,
 * bearer-token auth (the Local Core credential), per-call caps
 * 422, and unauthenticated 401s. Skipped honestly when
 * DATABASE_URL is unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

interface PushBody {
  threads: { pushed: number; updated: number; skipped: number };
  messages: { pushed: number; skipped: number };
  conflicts: Array<{ kind: string; id: string; reason: string }>;
}

interface PullBody {
  threads: Array<{
    id: string; clientId: string | null; title: string;
    agentSlug: string | null; status: string; createdAt: string; updatedAt: string;
  }>;
  messages: Array<{
    id: string; clientId: string | null; threadId: string;
    role: string; body: string; runId: string | null; createdAt: string;
  }>;
  serverTime: string;
}

describeDb("sync (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];
  let cookieA = "";
  let cookieB = "";
  let tokenA = "";
  let serverThreadId = "";

  const clientThreadId = randomUUID();
  const clientMsg1 = randomUUID();
  const clientMsg2 = randomUUID();
  const T_CREATE = "2026-06-01T10:00:00.000Z";
  const T_OLDER = "2026-06-01T09:00:00.000Z";
  const T_NEWER = "2026-06-01T11:00:00.000Z";
  const T_HIJACK = "2026-06-01T12:00:00.000Z";
  const MT1 = "2026-06-01T10:00:01.000Z";
  const MT2 = "2026-06-01T10:00:02.000Z";
  const EPOCH = "1970-01-01T00:00:00.000Z";

  const threadPayload = {
    id: clientThreadId,
    title: "Quarterly planning",
    agentSlug: "harbor-calendar",
    status: "active",
    createdAt: T_CREATE,
    updatedAt: T_CREATE,
  };
  const messagesPayload = [
    { id: clientMsg1, threadId: clientThreadId, role: "user", body: "Please summarise the notes", createdAt: MT1 },
    { id: clientMsg2, threadId: clientThreadId, role: "assistant", body: "Here is the summary.", runId: "run-sync-1", createdAt: MT2 },
  ];
  const pushPayload = { threads: [threadPayload], messages: messagesPayload };

  async function signup(email: string, name: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/signup",
      payload: { email, password: "correct-horse-battery", name },
    });
    expect(res.statusCode).toBe(201);
    userIds.push((res.json() as { userId: string }).userId);
    emails.push(email);
    return String(res.headers["set-cookie"]).split(";")[0] ?? "";
  }

  async function pullAs(headers: Record<string, string>, since: string): Promise<PullBody> {
    const res = await app.inject({
      method: "GET",
      url: `/v1/sync/pull?since=${encodeURIComponent(since)}`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    return res.json() as PullBody;
  }

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      if (orgIds.length) {
        await db.delete(apiTokens).where(inArray(apiTokens.organizationId, orgIds));
        await db.delete(organizationMembers).where(inArray(organizationMembers.organizationId, orgIds));
        await db.delete(organizations).where(inArray(organizations.id, orgIds));
      }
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

  it("setup: users A/B with own workspaces; A gets a bearer token", async () => {
    cookieA = await signup(`sync-a-${stamp}@example.invalid`, "Sync A");
    cookieB = await signup(`sync-b-${stamp}@example.invalid`, "Sync B");
    expect(cookieA).toBeTruthy();
    expect(cookieB).toBeTruthy();

    const listA = await app.inject({ method: "GET", url: "/v1/workspaces", headers: { cookie: cookieA } });
    expect((listA.json() as { items: Array<{ id: string }> }).items[0]?.id).toBeTruthy();

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const userA = userIds[0];
    const emailA = emails[0];
    if (!userA || !emailA) throw new Error("setup users missing");
    const [org] = await db
      .insert(organizations)
      .values({ slug: `sync-${stamp}`, name: `Sync ${stamp}`, createdBy: userA })
      .returning({ id: organizations.id });
    if (!org) throw new Error("org insert failed");
    orgIds.push(org.id);
    await db.insert(organizationMembers).values({ organizationId: org.id, userId: userA, role: "owner" });
    const minted = await mintToken(db, {
      orgId: org.id,
      actorId: userA,
      actorEmail: emailA,
      name: "sync-test",
      // N-01: push requires agents:write (bearer test below pushes).
      scopes: ["agents:read", "agents:write"],
    });
    tokenA = minted.plaintext;
    expect(tokenA).toBeTruthy();
  });

  it("push thread + 2 messages counts pushed rows with no conflicts", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/sync/push",
      payload: pushPayload,
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as PushBody;
    expect(body.threads).toEqual({ pushed: 1, updated: 0, skipped: 0 });
    expect(body.messages).toEqual({ pushed: 2, skipped: 0 });
    expect(body.conflicts).toEqual([]);
  });

  it("re-pushing the identical payload skips everything (idempotent)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/sync/push",
      payload: pushPayload,
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as PushBody;
    expect(body.threads).toEqual({ pushed: 0, updated: 0, skipped: 1 });
    expect(body.messages).toEqual({ pushed: 0, skipped: 2 });
    expect(body.conflicts).toEqual([]);
  });

  it("pull since epoch returns the thread and messages in chronological order", async () => {
    const body = await pullAs({ cookie: cookieA }, EPOCH);
    expect(body.threads).toHaveLength(1);
    expect(body.threads[0]?.clientId).toBe(clientThreadId);
    expect(body.threads[0]?.title).toBe("Quarterly planning");
    expect(body.threads[0]?.agentSlug).toBe("harbor-calendar");
    expect(body.threads[0]?.status).toBe("active");
    expect(body.threads[0]?.createdAt).toBe(T_CREATE);
    serverThreadId = body.threads[0]?.id ?? "";
    expect(serverThreadId).toBeTruthy();
    expect(serverThreadId).not.toBe(clientThreadId);

    expect(body.messages).toHaveLength(2);
    expect(body.messages.map((m) => m.body)).toEqual(["Please summarise the notes", "Here is the summary."]);
    expect(body.messages.map((m) => m.clientId)).toEqual([clientMsg1, clientMsg2]);
    expect(body.messages.every((m) => m.threadId === clientThreadId)).toBe(true);
    expect(body.messages[0]?.createdAt).toBe(MT1);
    expect(body.messages[1]?.runId).toBe("run-sync-1");
    expect(Number.isNaN(Date.parse(body.serverTime))).toBe(false);
  });

  it("pull since now+1s is empty", async () => {
    const future = new Date(Date.now() + 1000).toISOString();
    const body = await pullAs({ cookie: cookieA }, future);
    expect(body.threads).toEqual([]);
    expect(body.messages).toEqual([]);
    expect(body.serverTime).toBeTruthy();
  });

  it("pull with an invalid since is 422 validation_error", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/v1/sync/pull?since=not-a-date",
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(422);
    expect((res.json() as { error: { code: string } }).error.code).toBe("validation_error");
  });

  it("LWW: an older updatedAt is skipped and the stored title is unchanged", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/sync/push",
      payload: { threads: [{ ...threadPayload, title: "Stale title", updatedAt: T_OLDER }] },
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as PushBody).threads).toEqual({ pushed: 0, updated: 0, skipped: 1 });

    const detail = await app.inject({ method: "GET", url: `/v1/threads/${serverThreadId}`, headers: { cookie: cookieA } });
    expect((detail.json() as { title: string }).title).toBe("Quarterly planning");
  });

  it("LWW: a newer updatedAt wins (title + status applied)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/sync/push",
      payload: { threads: [{ ...threadPayload, title: "Renamed by sync", status: "archived", updatedAt: T_NEWER }] },
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as PushBody).threads).toEqual({ pushed: 0, updated: 1, skipped: 0 });

    const detail = await app.inject({ method: "GET", url: `/v1/threads/${serverThreadId}`, headers: { cookie: cookieA } });
    const body = detail.json() as { title: string; status: string; updatedAt: string };
    expect(body.title).toBe("Renamed by sync");
    expect(body.status).toBe("archived");
    expect(body.updatedAt).toBe(T_NEWER);
  });

  it("message conflict: same id with a different body conflicts and never overwrites", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/sync/push",
      payload: {
        messages: [
          { id: clientMsg1, threadId: clientThreadId, role: "user", body: "EDITED BODY", createdAt: MT1 },
        ],
      },
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as PushBody;
    expect(body.messages).toEqual({ pushed: 0, skipped: 0 });
    expect(body.conflicts).toEqual([{ kind: "message", id: clientMsg1, reason: "different_body" }]);

    const detail = await app.inject({ method: "GET", url: `/v1/threads/${serverThreadId}`, headers: { cookie: cookieA } });
    const stored = (detail.json() as { messages: Array<{ body: string }> }).messages;
    expect(stored.map((m) => m.body)).toEqual(["Please summarise the notes", "Here is the summary."]);
  });

  it("cross-workspace thread push conflicts and leaves the owner's thread untouched", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/sync/push",
      payload: { threads: [{ ...threadPayload, title: "Hijacked", updatedAt: T_HIJACK }] },
      headers: { cookie: cookieB },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as PushBody;
    expect(body.threads).toEqual({ pushed: 0, updated: 0, skipped: 0 });
    expect(body.conflicts).toEqual([{ kind: "thread", id: clientThreadId, reason: "other_workspace" }]);

    const detail = await app.inject({ method: "GET", url: `/v1/threads/${serverThreadId}`, headers: { cookie: cookieA } });
    expect(detail.statusCode).toBe(200);
    expect((detail.json() as { title: string }).title).toBe("Renamed by sync");
  });

  it("bearer-token auth works for push and pull (Local Core credential)", async () => {
    const bearerThreadId = randomUUID();
    const res = await app.inject({
      method: "POST",
      url: "/v1/sync/push",
      payload: {
        threads: [
          {
            id: bearerThreadId,
            title: "Pushed by bearer",
            agentSlug: null,
            status: "active",
            createdAt: T_CREATE,
            updatedAt: T_CREATE,
          },
        ],
      },
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as PushBody).threads).toEqual({ pushed: 1, updated: 0, skipped: 0 });

    const pulled = await pullAs({ authorization: `Bearer ${tokenA}` }, EPOCH);
    expect(pulled.threads.some((t) => t.clientId === bearerThreadId)).toBe(true);
  });

  it("N-01: read-only bearer can pull but push is 403 token_scope_insufficient", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const userA = userIds[0];
    const emailA = emails[0];
    if (!userA || !emailA) throw new Error("setup users missing");
    const [org] = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.slug, `sync-${stamp}`));
    if (!org) throw new Error("sync org missing");
    const readOnly = (
      await mintToken(db, {
        orgId: org.id,
        actorId: userA,
        actorEmail: emailA,
        name: "sync-readonly",
        scopes: ["agents:read"],
      })
    ).plaintext;

    const pulled = await pullAs({ authorization: `Bearer ${readOnly}` }, EPOCH);
    expect(pulled.threads.length).toBeGreaterThan(0);

    const res = await app.inject({
      method: "POST",
      url: "/v1/sync/push",
      payload: {
        threads: [
          {
            id: randomUUID(),
            title: "Must not push",
            agentSlug: null,
            status: "active",
            createdAt: T_CREATE,
            updatedAt: T_CREATE,
          },
        ],
      },
      headers: { authorization: `Bearer ${readOnly}` },
    });
    expect(res.statusCode).toBe(403);
    expect((res.json() as { error: { code: string } }).error.code).toBe("token_scope_insufficient");
  });

  it("pushing 101 threads exceeds the per-call cap (422)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/sync/push",
      payload: {
        threads: Array.from({ length: 101 }, () => ({
          id: randomUUID(),
          title: "Bulk",
          agentSlug: null,
          status: "active",
          createdAt: T_CREATE,
          updatedAt: T_CREATE,
        })),
      },
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(422);
    expect((res.json() as { error: { code: string } }).error.code).toBe("validation_error");
  });

  it("unauthenticated push and pull are 401", async () => {
    const pushed = await app.inject({ method: "POST", url: "/v1/sync/push", payload: pushPayload });
    expect(pushed.statusCode).toBe(401);

    const pulled = await app.inject({
      method: "GET",
      url: `/v1/sync/pull?since=${encodeURIComponent(EPOCH)}`,
    });
    expect(pulled.statusCode).toBe(401);
  });
});
