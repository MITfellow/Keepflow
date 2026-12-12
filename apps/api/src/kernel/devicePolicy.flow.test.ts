import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  apiTokens,
  auditEvents,
  devices,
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
 * kill-switch toggle reflected immediately, session auth resolving to
 * the caller's newest workspace and bearer-token auth resolving by
 * the token's organizationId to the org-linked workspace (D-05; no
 * creator-newest fallback for tokens, unlinked org → 403
 * token_workspace_mismatch, wrong scope → 403
 * token_scope_insufficient), cross-user isolation (user B's token
 * never sees user A's state), and honest 401s.
 * `suspendedAgentSlugs`/`revokedVersions` are omitted by design
 * (no workspace-scoped source — see routes/devicePolicy.ts) and this
 * suite pins that omission. Skipped honestly when DATABASE_URL unset.
 *
 * D-06 device credential: policy device auth follows the PoP-issued
 * device token (`x-agentstore-device-token`) — valid token → status
 * + last_seen touch; wrong token → 401 device_token_invalid; device
 * id header without a token → 401 (self-assertion removed); another
 * workspace's token → 403 device_token_mismatch; no device headers
 * → deviceStatus omitted (pin intact). Test keys are throwaway
 * in-memory Ed25519 keypairs generated per run.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

interface TestDeviceKey {
  privateKey: KeyObject;
  publicKeySpki: string;
  fingerprint: string;
}

function makeDeviceKey(): TestDeviceKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  return {
    privateKey,
    publicKeySpki: der.toString("base64"),
    fingerprint: createHash("sha256").update(der).digest("hex"),
  };
}

function registerPayloadFor(key: TestDeviceKey): Record<string, unknown> {
  const issuedAt = new Date().toISOString();
  const signature = sign(
    null,
    Buffer.from(`agentstore-device-register:${key.fingerprint}:${issuedAt}`, "utf8"),
    key.privateKey,
  ).toString("base64");
  return {
    name: "Policy Test Laptop",
    os: "win32",
    arch: "x64",
    coreVersion: "0.1.0",
    publicKeyFingerprint: key.fingerprint,
    publicKeySpki: key.publicKeySpki,
    issuedAt,
    signature,
  };
}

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

  async function mintUserToken(
    userId: string,
    email: string,
    label: string,
    workspaceId?: string,
    scopes: readonly string[] = ["agents:read"],
  ): Promise<string> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const [org] = await db
      .insert(organizations)
      .values({ slug: `device-policy-${label}-${stamp}`, name: `Device Policy ${label} ${stamp}`, createdBy: userId })
      .returning({ id: organizations.id });
    if (!org) throw new Error("org insert failed");
    orgIds.push(org.id);
    await db.insert(organizationMembers).values({ organizationId: org.id, userId, role: "owner" });
    // D-05: bearer resolution is by token organizationId → the
    // workspace linked to that org; link the caller's workspace here.
    if (workspaceId) {
      await db.update(workspaces).set({ organizationId: org.id }).where(eq(workspaces.id, workspaceId));
    }
    const minted = await mintToken(db, {
      orgId: org.id,
      actorId: userId,
      actorEmail: email,
      name: `device-policy-${label}`,
      scopes,
    });
    return minted.plaintext;
  }

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      if (orgIds.length) {
        await db.delete(apiTokens).where(inArray(apiTokens.organizationId, orgIds));
        await db.delete(organizationMembers).where(inArray(organizationMembers.organizationId, orgIds));
      }
      const owned = userIds.length
        ? await db.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.ownerId, userIds))
        : [];
      const wsIds = owned.map((w) => w.id);
      if (wsIds.length) {
        await db.delete(devices).where(inArray(devices.workspaceId, wsIds));
        await db.delete(auditEvents).where(inArray(auditEvents.workspaceId, wsIds));
        await db.delete(workspaceMembers).where(inArray(workspaceMembers.workspaceId, wsIds));
        await db.delete(workspaces).where(inArray(workspaces.id, wsIds));
      }
      // Orgs last: workspaces.organization_id is restrict-on-delete, and
      // the D-05 fixtures link workspaces to their token orgs.
      if (orgIds.length) {
        await db.delete(organizations).where(inArray(organizations.id, orgIds));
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
    tokenA = await mintUserToken(userIds[0] as string, emails[0] as string, "a", workspaceA);
    tokenB = await mintUserToken(userIds[1] as string, emails[1] as string, "b", workspaceB);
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
    // D-06 back-compat pin: no device headers → no deviceStatus.
    expect(body).not.toHaveProperty("deviceStatus");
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

  it("bearer token resolves to its org-linked workspace (A's token sees A's kill switch)", async () => {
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

  it("D-05: bearer token resolves by token org across two workspaces (not creator-newest); unlinked org and wrong scope are 403", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const liveDb = db;
    const emailC = `device-policy-c-${stamp}@example.invalid`;
    const cookieC = await signup(emailC, "Device Policy C");
    const userC = userIds[userIds.length - 1] as string;
    // The signup workspace (older) becomes workspace A; a second,
    // newer workspace B is insert-created so creator-newest would
    // wrongly pick B for every token.
    const [wsA] = await db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.ownerId, userC));
    if (!wsA) throw new Error("signup workspace missing");

    async function makeOrg(label: string): Promise<string> {
      const [org] = await liveDb
        .insert(organizations)
        .values({ slug: `device-policy-c-${label}-${stamp}`, name: `Device Policy C ${label} ${stamp}`, createdBy: userC })
        .returning({ id: organizations.id });
      if (!org) throw new Error("org insert failed");
      orgIds.push(org.id);
      await liveDb.insert(organizationMembers).values({ organizationId: org.id, userId: userC, role: "owner" });
      return org.id;
    }

    const orgCA = await makeOrg("a");
    const orgCB = await makeOrg("b");
    const orgCOrphan = await makeOrg("orphan");
    await db.update(workspaces).set({ organizationId: orgCA }).where(eq(workspaces.id, wsA.id));
    const [wsB] = await db
      .insert(workspaces)
      .values({ name: "Device Policy C B", ownerId: userC, organizationId: orgCB })
      .returning({ id: workspaces.id });
    if (!wsB) throw new Error("workspace B insert failed");
    await db.insert(workspaceMembers).values({ workspaceId: wsB.id, userId: userC, role: "owner" });

    const tokenCA = (
      await mintToken(db, { orgId: orgCA, actorId: userC, actorEmail: emailC, name: "c-a", scopes: ["agents:read"] })
    ).plaintext;
    const tokenCB = (
      await mintToken(db, { orgId: orgCB, actorId: userC, actorEmail: emailC, name: "c-b", scopes: ["agents:read"] })
    ).plaintext;
    const tokenCOrphan = (
      await mintToken(db, {
        orgId: orgCOrphan,
        actorId: userC,
        actorEmail: emailC,
        name: "c-orphan",
        scopes: ["agents:read", "agents:write"],
      })
    ).plaintext;
    const tokenCAnalytics = (
      await mintToken(db, {
        orgId: orgCB,
        actorId: userC,
        actorEmail: emailC,
        name: "c-analytics",
        scopes: ["analytics:read"],
      })
    ).plaintext;

    // Kill switch ON for workspace A only.
    const on = await app.inject({
      method: "PATCH",
      url: `/v1/workspaces/${wsA.id}/kill-switch`,
      payload: { enabled: true },
      headers: { cookie: cookieC },
    });
    expect(on.statusCode).toBe(200);

    // Org B token → B's policy (kill off), even though B is also newest.
    const viaB = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: { authorization: `Bearer ${tokenCB}` },
    });
    expect(viaB.statusCode).toBe(200);
    const bodyB = viaB.json() as PolicyBody;
    expect(bodyB.workspaceId).toBe(wsB.id);
    expect(bodyB.killSwitchEnabled).toBe(false);

    // Org A token → A's policy (kill on). Creator-newest would have
    // wrongly returned B/false here, so this pins org resolution.
    const viaA = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: { authorization: `Bearer ${tokenCA}` },
    });
    expect(viaA.statusCode).toBe(200);
    const bodyA = viaA.json() as PolicyBody;
    expect(bodyA.workspaceId).toBe(wsA.id);
    expect(bodyA.killSwitchEnabled).toBe(true);

    // Session path unchanged: cookieC resolves to newest (B).
    const viaCookie = await app.inject({ method: "GET", url: "/v1/devices/policy", headers: { cookie: cookieC } });
    expect(viaCookie.statusCode).toBe(200);
    expect((viaCookie.json() as PolicyBody).workspaceId).toBe(wsB.id);

    // Token whose org has no linked workspace → 403 mismatch (the
    // no-org-claim branch; api_tokens.organization_id is NOT NULL, so
    // an unlinked org is the reachable fixture for it).
    const orphan = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: { authorization: `Bearer ${tokenCOrphan}` },
    });
    expect(orphan.statusCode).toBe(403);
    expect((orphan.json() as { error: { code: string } }).error.code).toBe("token_workspace_mismatch");

    // Wrong scope (no agents:read) → 403 token_scope_insufficient.
    const wrongScope = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: { authorization: `Bearer ${tokenCAnalytics}` },
    });
    expect(wrongScope.statusCode).toBe(403);
    expect((wrongScope.json() as { error: { code: string } }).error.code).toBe("token_scope_insufficient");
  });

  it("D-06: device-token policy auth — valid token (status+touch), wrong token 401, id-only 401, other-workspace token 403, revoked via token", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    // Register a device for A and one for B via PoP (session auth).
    const regA = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: registerPayloadFor(makeDeviceKey()),
      headers: { cookie: cookieA },
    });
    expect(regA.statusCode).toBe(201);
    const bodyA = regA.json() as { deviceId: string; deviceToken: string | null };
    expect(bodyA.deviceToken).toMatch(/^[0-9a-f]{64}$/);
    const deviceIdA = bodyA.deviceId;
    const deviceTokenA = bodyA.deviceToken as string;

    const regB = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: registerPayloadFor(makeDeviceKey()),
      headers: { cookie: cookieB },
    });
    expect(regB.statusCode).toBe(201);
    const deviceTokenB = (regB.json() as { deviceToken: string | null }).deviceToken as string;
    expect(deviceTokenB).toMatch(/^[0-9a-f]{64}$/);

    // Valid device token (with the paired agents:read bearer): active
    // + last_seen touch.
    const past = new Date(Date.now() - 60_000);
    await db.update(devices).set({ lastSeenAt: past }).where(eq(devices.id, deviceIdA));
    const ok = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "x-agentstore-device-id": deviceIdA,
        "x-agentstore-device-token": deviceTokenA,
      },
    });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as PolicyBody)["deviceStatus"]).toBe("active");
    const [row] = await db.select({ lastSeenAt: devices.lastSeenAt }).from(devices).where(eq(devices.id, deviceIdA));
    expect(row?.lastSeenAt).not.toBeNull();
    expect((row?.lastSeenAt as Date).getTime()).toBeGreaterThan(past.getTime());

    // Wrong device token → 401 device_token_invalid.
    const wrong = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "x-agentstore-device-id": deviceIdA,
        "x-agentstore-device-token": "f".repeat(64),
      },
    });
    expect(wrong.statusCode).toBe(401);
    expect((wrong.json() as { error: { code: string } }).error.code).toBe("device_token_invalid");

    // Device id header WITHOUT a device token → 401 (self-assertion gone).
    const idOnly = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "x-agentstore-device-id": deviceIdA,
      },
    });
    expect(idOnly.statusCode).toBe(401);
    expect((idOnly.json() as { error: { code: string } }).error.code).toBe("device_token_invalid");

    // Another workspace's device token → 403 device_token_mismatch.
    const otherWs = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "x-agentstore-device-token": deviceTokenB,
      },
    });
    expect(otherWs.statusCode).toBe(403);
    expect((otherWs.json() as { error: { code: string } }).error.code).toBe("device_token_mismatch");

    // No device headers → 200 with deviceStatus omitted (pin intact).
    const none = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(none.statusCode).toBe(200);
    expect(none.json()).not.toHaveProperty("deviceStatus");

    // Revoked device presenting its (still valid) token → revoked.
    const revoke = await app.inject({
      method: "POST",
      url: `/v1/devices/${deviceIdA}/revoke`,
      headers: { cookie: cookieA },
    });
    expect(revoke.statusCode).toBe(200);
    const revoked = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "x-agentstore-device-id": deviceIdA,
        "x-agentstore-device-token": deviceTokenA,
      },
    });
    expect(revoked.statusCode).toBe(200);
    expect((revoked.json() as PolicyBody)["deviceStatus"]).toBe("revoked");
  });
});
