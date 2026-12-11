import { afterAll, describe, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  apiTokens,
  auditEvents,
  organizationMembers,
  organizations,
  sessions,
  users,
  workspaces,
  workspaceMembers,
} from "../db/schema.js";
import { mintToken } from "../orgs/tokens.js";

/**
 * Device policy endpoint (ADR-0020 v1) against the real database:
 * default killSwitchEnabled=false with ttlSeconds=300, the kernel
 * kill-switch toggle reflected immediately, session AND bearer-token
 * auth resolving to the caller's newest workspace, cross-user
 * isolation (user B's token never sees user A's state), and honest
 * 401s. `suspendedAgentSlugs`/`revokedVersions` are omitted by design
 * (no workspace-scoped source — see routes/devicePolicy.ts) and this
 * suite pins that omission. Skipped honestly when DATABASE_URL unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("device policy (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];
  let cookieA = "";
  let cookieB = "";
  let workspaceA = "";
  let workspaceB = "";
  let tokenA = "";
  let tokenB = "";

  interface PolicyBody {
    workspaceId: string;
    killSwitchEnabled: boolean;
    fetchedAt: string;
    ttlSeconds: number;
    [key: string]: unknown;
  }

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

  async function newestWorkspace(cookie: string): Promise<string> {
    const list = await app.inject({ method: "GET", url: "/v1/workspaces", headers: { cookie } });
    expect(list.statusCode).toBe(200);
    const id = (list.json() as { items: Array<{ id: string }> }).items[0]?.id ?? "";
    expect(id).toBeTruthy();
    return id;
  }

  async function mintUserToken(userId: string, email: string, label: string): Promise<string> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const [org] = await db
      .insert(organizations)
      .values({ slug: `device-policy-${label}-${stamp}`, name: `Device Policy ${label} ${stamp}`, createdBy: userId })
      .returning({ id: organizations.id });
    if (!org) throw new Error("org insert failed");
    orgIds.push(org.id);
    await db.insert(organizationMembers).values({ organizationId: org.id, userId, role: "owner" });
    const minted = await mintToken(db, {
      orgId: org.id,
      actorId: userId,
      actorEmail: email,
      name: `device-policy-${label}`,
      scopes: ["agents:read"],
    });
    return minted.plaintext;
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
        await db.delete(auditEvents).where(inArray(auditEvents.workspaceId, wsIds));
        await db.delete(workspaceMembers).where(inArray(workspaceMembers.workspaceId, wsIds));
        await db.delete(workspaces).where(inArray(workspaces.id, wsIds));
      }
      if (emails.length) {
        await db.delete(auditEvents).where(inArray(auditEvents.actor, emails));
      }
      if (userIds.length) {
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
    }
    await app.close();
    await closeDb();
  });

  it("setup: users A/B with own workspaces and minted bearer tokens", async () => {
    cookieA = await signup(`device-policy-a-${stamp}@example.invalid`, "Device Policy A");
    cookieB = await signup(`device-policy-b-${stamp}@example.invalid`, "Device Policy B");
    workspaceA = await newestWorkspace(cookieA);
    workspaceB = await newestWorkspace(cookieB);
    expect(workspaceA).not.toBe(workspaceB);
    tokenA = await mintUserToken(userIds[0] as string, emails[0] as string, "a");
    tokenB = await mintUserToken(userIds[1] as string, emails[1] as string, "b");
    expect(tokenA).toBeTruthy();
    expect(tokenB).toBeTruthy();
  });

  it("default: killSwitchEnabled=false, ttlSeconds=300, fetchedAt is now-ish ISO", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/devices/policy", headers: { cookie: cookieA } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as PolicyBody;
    expect(body.workspaceId).toBe(workspaceA);
    expect(body.killSwitchEnabled).toBe(false);
    expect(body.ttlSeconds).toBe(300);
    expect(Number.isNaN(Date.parse(body.fetchedAt))).toBe(false);
    // Omitted by design (see routes/devicePolicy.ts header).
    expect(body).not.toHaveProperty("suspendedAgentSlugs");
    expect(body).not.toHaveProperty("revokedVersions");
  });

  it("unauthenticated (no cookie, no bearer) is 401 unauthorized", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/devices/policy" });
    expect(res.statusCode).toBe(401);
    expect((res.json() as { error: { code: string } }).error.code).toBe("unauthorized");
  });

  it("kernel kill-switch toggle is reflected immediately", async () => {
    const on = await app.inject({
      method: "PATCH",
      url: `/v1/workspaces/${workspaceA}/kill-switch`,
      payload: { enabled: true },
      headers: { cookie: cookieA },
    });
    expect(on.statusCode).toBe(200);

    const res = await app.inject({ method: "GET", url: "/v1/devices/policy", headers: { cookie: cookieA } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as PolicyBody).killSwitchEnabled).toBe(true);
  });

  it("cross-user isolation: B (cookie and bearer) sees only B's own state (false)", async () => {
    const viaCookie = await app.inject({ method: "GET", url: "/v1/devices/policy", headers: { cookie: cookieB } });
    expect(viaCookie.statusCode).toBe(200);
    const cookieBody = viaCookie.json() as PolicyBody;
    expect(cookieBody.workspaceId).toBe(workspaceB);
    expect(cookieBody.killSwitchEnabled).toBe(false);

    const viaBearer = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(viaBearer.statusCode).toBe(200);
    const bearerBody = viaBearer.json() as PolicyBody;
    expect(bearerBody.workspaceId).toBe(workspaceB);
    expect(bearerBody.killSwitchEnabled).toBe(false);
  });

  it("bearer token resolves to its creator's workspace (A's token sees A's kill switch)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as PolicyBody;
    expect(body.workspaceId).toBe(workspaceA);
    expect(body.killSwitchEnabled).toBe(true);
  });

  it("an unknown bearer token is 401 unauthorized", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: { authorization: "Bearer ask_live_not-a-real-token" },
    });
    expect(res.statusCode).toBe(401);
    expect((res.json() as { error: { code: string } }).error.code).toBe("unauthorized");
  });

  it("toggling the kill switch off is reflected immediately", async () => {
    const off = await app.inject({
      method: "PATCH",
      url: `/v1/workspaces/${workspaceA}/kill-switch`,
      payload: { enabled: false },
      headers: { cookie: cookieA },
    });
    expect(off.statusCode).toBe(200);

    const res = await app.inject({ method: "GET", url: "/v1/devices/policy", headers: { cookie: cookieA } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as PolicyBody).killSwitchEnabled).toBe(false);
  });
});
