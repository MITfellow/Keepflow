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
 * Device installs (C-2 v1, ADR-0020 follow-on) against the real
 * database: register 201 shape, same-fingerprint re-register upserts
 * the same row (same deviceId, advanced last_seen_at, total stays 1),
 * own-workspace-only listing, cross-workspace revoke 404 (never a
 * leak), idempotent revoke, policy-passed `deviceStatus` (revoked +
 * touch, unknown id, absent header → field omitted), unauth 401,
 * bad fingerprint 422. A revoked device stays revoked on
 * re-register. D-05 bearer scoping: tokens resolve by token
 * organizationId to the org-linked workspace (two workspaces, two
 * orgs), read-only tokens cannot register, unlinked-org tokens are
 * 403 token_workspace_mismatch. Session flows unchanged.
 *
 * D-06 proof of possession: registration now requires a real
 * Ed25519 SPKI + signature (missing/bad/stale proof → 422,
 * fingerprint≠SPKI hash → 422, different key bound to an existing
 * fingerprint → 409 fingerprint_key_mismatch); a valid first
 * registration issues a device token once (only its SHA-256 is
 * stored) and a same-key re-register returns deviceToken null.
 * Legacy rows (SPKI/token null) adopt key+token on a valid-PoP
 * re-register. Policy device auth follows the device token: an
 * `x-agentstore-device-id` header WITHOUT the token is now 401
 * device_token_invalid (intentional pin change from the pre-D-06
 * "unknown" answer), and a revoked device's valid-PoP re-register
 * is 200 {status:"revoked", deviceToken:null} (intentional pin
 * change from the pre-D-06 201). Test keys are throwaway in-memory
 * Ed25519 keypairs generated per run — never persisted or committed.
 *
 * Skipped honestly when DATABASE_URL is unset.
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

/** D-06 PoP fields for a key, correctly signed over fingerprint+issuedAt. */
function popFields(key: TestDeviceKey, issuedAt: string = new Date().toISOString()) {
  const signature = sign(
    null,
    Buffer.from(`agentstore-device-register:${key.fingerprint}:${issuedAt}`, "utf8"),
    key.privateKey,
  ).toString("base64");
  return { publicKeySpki: key.publicKeySpki, issuedAt, signature };
}

const keyA = makeDeviceKey();
const keyCA = makeDeviceKey();
const keyCB = makeDeviceKey();
const keyD = makeDeviceKey();
const keyMismatch = makeDeviceKey();
const keyLegacy = makeDeviceKey();

const FP_A = keyA.fingerprint;
const FP_UNKNOWN_UUID = "99999999-9999-4999-8999-999999999999";

describeDb("devices (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  const userIds: string[] = [];
  let cookieA = "";
  let cookieB = "";
  let workspaceA = "";
  let deviceId = "";
  let issuedTokenA = "";
  // D-05 bearer fixtures (user C, two workspaces / two orgs).
  const orgIds: string[] = [];
  let bearerEmailC = "";
  let cookieC = "";
  let workspaceBId = "";
  let tokenCWriteA = "";
  let tokenCWriteB = "";
  let tokenCReadB = "";
  let tokenCOrphan = "";
  let deviceIdC_A = "";
  let deviceIdC_B = "";

  const registerPayload = (key: TestDeviceKey = keyA, overrides: Record<string, unknown> = {}) => ({
    name: "Test Laptop",
    os: "win32",
    arch: "x64",
    coreVersion: "0.1.0",
    publicKeyFingerprint: key.fingerprint,
    ...popFields(key),
    ...overrides,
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

  async function backdateLastSeen(when: Date): Promise<void> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    await db.update(devices).set({ lastSeenAt: when }).where(eq(devices.id, deviceId));
  }

  async function lastSeenFromList(): Promise<string | null> {
    const res = await app.inject({ method: "GET", url: "/v1/devices", headers: { cookie: cookieA } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { devices: Array<{ deviceId: string; lastSeenAt: string | null }> };
    return body.devices.find((d) => d.deviceId === deviceId)?.lastSeenAt ?? null;
  }

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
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
      // D-05 fixtures: orgs after workspaces (organization_id is
      // restrict-on-delete); token-mint audit rows are workspace-null,
      // cleaned by actor email.
      if (orgIds.length) {
        await db.delete(apiTokens).where(inArray(apiTokens.organizationId, orgIds));
        await db.delete(organizationMembers).where(inArray(organizationMembers.organizationId, orgIds));
        await db.delete(organizations).where(inArray(organizations.id, orgIds));
      }
      if (bearerEmailC) {
        await db.delete(auditEvents).where(eq(auditEvents.actor, bearerEmailC));
      }
      if (userIds.length) {
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
    }
    await app.close();
    await closeDb();
  });

  it("setup: users A/B with own workspaces", async () => {
    cookieA = await signup(`devices-a-${stamp}@example.invalid`, "Devices A");
    cookieB = await signup(`devices-b-${stamp}@example.invalid`, "Devices B");
    const listA = await app.inject({ method: "GET", url: "/v1/workspaces", headers: { cookie: cookieA } });
    workspaceA = (listA.json() as { items: Array<{ id: string }> }).items[0]?.id ?? "";
    expect(workspaceA).toBeTruthy();
    expect(cookieB).toBeTruthy();
  });

  it("unauthenticated register is 401", async () => {
    const res = await app.inject({ method: "POST", url: "/v1/devices/register", payload: registerPayload() });
    expect(res.statusCode).toBe(401);
    expect((res.json() as { error: { code: string } }).error.code).toBe("unauthorized");
  });

  it("register with a non-hex fingerprint is 422 validation_error", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: registerPayload(keyA, { publicKeyFingerprint: "not-hex-zzzz" }),
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(422);
    expect((res.json() as { error: { code: string } }).error.code).toBe("validation_error");
  });

  it("D-06: register without signature fields is 422 validation_error", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        name: "Test Laptop",
        os: "win32",
        arch: "x64",
        coreVersion: "0.1.0",
        publicKeyFingerprint: FP_A,
      },
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(422);
    expect((res.json() as { error: { code: string } }).error.code).toBe("validation_error");
  });

  it("D-06: register with a bad signature is 422 validation_error", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: registerPayload(keyA, { signature: Buffer.alloc(64, 7).toString("base64") }),
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(422);
    expect((res.json() as { error: { code: string } }).error.code).toBe("validation_error");
  });

  it("D-06: fingerprint that is not the SHA-256 of the presented SPKI is 422", async () => {
    const issuedAt = new Date().toISOString();
    // Sign correctly over the OTHER fingerprint with keyA, but present
    // keyA's SPKI: only the hash-equality check can reject this.
    const signature = sign(
      null,
      Buffer.from(`agentstore-device-register:${keyCA.fingerprint}:${issuedAt}`, "utf8"),
      keyA.privateKey,
    ).toString("base64");
    const res = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: {
        name: "Test Laptop",
        os: "win32",
        arch: "x64",
        coreVersion: "0.1.0",
        publicKeyFingerprint: keyCA.fingerprint,
        publicKeySpki: keyA.publicKeySpki,
        issuedAt,
        signature,
      },
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(422);
    expect((res.json() as { error: { code: string } }).error.code).toBe("validation_error");
  });

  it("D-06: stale issuedAt (>5min) is 422 even with a valid signature", async () => {
    const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const res = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: registerPayload(keyA, popFields(keyA, stale)),
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(422);
    expect((res.json() as { error: { code: string } }).error.code).toBe("validation_error");
  });

  it("register returns 201 with the active device shape", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: registerPayload(),
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as {
      deviceId: string; status: string; createdAt: string; updatedAt: string; lastSeenAt: string | null;
      deviceToken: string | null;
    };
    expect(body.deviceId).toBeTruthy();
    deviceId = body.deviceId;
    expect(body.status).toBe("active");
    expect(body.createdAt).toBeTruthy();
    expect(body.updatedAt).toBeTruthy();
    expect(body.lastSeenAt).toBeTruthy();
    // D-06: first registration issues the device token exactly once…
    expect(body.deviceToken).toMatch(/^[0-9a-f]{64}$/);
    issuedTokenA = body.deviceToken as string;
    // …and only its SHA-256 (never the plaintext) plus the proven
    // SPKI are stored.
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const [row] = await db.select().from(devices).where(eq(devices.id, deviceId));
    expect(row?.tokenHash).toBe(createHash("sha256").update(issuedTokenA, "utf8").digest("hex"));
    expect(row?.tokenHash).not.toBe(issuedTokenA);
    expect(row?.publicKeySpki).toBe(keyA.publicKeySpki);
  });

  it("re-register same fingerprint: same deviceId, refreshed fields, lastSeen advances, total still 1", async () => {
    const past = new Date(Date.now() - 60_000);
    await backdateLastSeen(past);

    const res = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: registerPayload(keyA, { name: "Renamed Laptop", coreVersion: "0.2.0" }),
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { deviceId: string; lastSeenAt: string | null; deviceToken: string | null };
    expect(body.deviceId).toBe(deviceId);
    // D-06: same-key re-register never re-issues the token.
    expect(body.deviceToken).toBeNull();
    expect(body.lastSeenAt).not.toBeNull();
    expect(Date.parse(body.lastSeenAt as string)).toBeGreaterThan(past.getTime());

    const listed = await app.inject({ method: "GET", url: "/v1/devices", headers: { cookie: cookieA } });
    expect(listed.statusCode).toBe(200);
    const listBody = listed.json() as {
      total: number;
      devices: Array<{ deviceId: string; name: string; coreVersion: string | null; publicKeyFingerprint: string }>;
    };
    expect(listBody.total).toBe(1);
    expect(listBody.devices[0]).toMatchObject({
      deviceId,
      name: "Renamed Laptop",
      coreVersion: "0.2.0",
      publicKeyFingerprint: FP_A,
    });
  });

  it("list is own-workspace only: user B sees an empty list", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/devices", headers: { cookie: cookieB } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ devices: [], total: 0 });
  });

  it("policy without the device header omits deviceStatus (back-compat pin)", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/devices/policy", headers: { cookie: cookieA } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty("deviceStatus");
  });

  it("D-06: policy with a device-id header but NO device token is 401 device_token_invalid (pin change)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: { cookie: cookieA, "x-agentstore-device-id": FP_UNKNOWN_UUID },
    });
    expect(res.statusCode).toBe(401);
    expect((res.json() as { error: { code: string } }).error.code).toBe("device_token_invalid");
  });

  it("policy with the known active device answers deviceStatus active and touches last_seen_at", async () => {
    const past = new Date(Date.now() - 60_000);
    await backdateLastSeen(past);

    const res = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: {
        cookie: cookieA,
        "x-agentstore-device-id": deviceId,
        "x-agentstore-device-token": issuedTokenA,
      },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { deviceStatus?: string }).deviceStatus).toBe("active");

    const seen = await lastSeenFromList();
    expect(seen).not.toBeNull();
    expect(Date.parse(seen as string)).toBeGreaterThan(past.getTime());
  });

  it("revoking another user's device is 404 (never 403), as is an unknown id", async () => {
    const cross = await app.inject({
      method: "POST",
      url: `/v1/devices/${deviceId}/revoke`,
      headers: { cookie: cookieB },
    });
    expect(cross.statusCode).toBe(404);

    const unknown = await app.inject({
      method: "POST",
      url: `/v1/devices/${FP_UNKNOWN_UUID}/revoke`,
      headers: { cookie: cookieA },
    });
    expect(unknown.statusCode).toBe(404);

    // A's device is untouched by B's attempt.
    const listed = await app.inject({ method: "GET", url: "/v1/devices", headers: { cookie: cookieA } });
    const body = listed.json() as { devices: Array<{ status: string }> };
    expect(body.devices[0]?.status).toBe("active");
  });

  it("revoke own device: 200 revoked, re-revoke is idempotent 200", async () => {
    const first = await app.inject({
      method: "POST",
      url: `/v1/devices/${deviceId}/revoke`,
      headers: { cookie: cookieA },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ deviceId, status: "revoked" });

    const second = await app.inject({
      method: "POST",
      url: `/v1/devices/${deviceId}/revoke`,
      headers: { cookie: cookieA },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ deviceId, status: "revoked" });
  });

  it("policy with the revoked device answers deviceStatus revoked and touches last_seen_at", async () => {
    const past = new Date(Date.now() - 60_000);
    await backdateLastSeen(past);

    const res = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: {
        cookie: cookieA,
        "x-agentstore-device-id": deviceId,
        "x-agentstore-device-token": issuedTokenA,
      },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { deviceStatus?: string }).deviceStatus).toBe("revoked");

    const seen = await lastSeenFromList();
    expect(seen).not.toBeNull();
    expect(Date.parse(seen as string)).toBeGreaterThan(past.getTime());
  });

  it("re-registering a revoked device stays revoked (new fingerprint required to return)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: registerPayload(),
      headers: { cookie: cookieA },
    });
    // D-06 pin change: valid-PoP re-register of a revoked device is
    // 200 {status:"revoked", deviceToken:null}, never a resurrection.
    expect(res.statusCode).toBe(200);
    const body = res.json() as { deviceId: string; status: string; deviceToken: string | null };
    expect(body.deviceId).toBe(deviceId);
    expect(body.status).toBe("revoked");
    expect(body.deviceToken).toBeNull();
  });

  it("D-06: different key bound to an existing fingerprint is 409 fingerprint_key_mismatch", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    // Corrupt/legacy row: fingerprint is keyMismatch's, but the stored
    // SPKI is keyA's — a valid PoP from keyMismatch must not repoint it.
    await db.insert(devices).values({
      workspaceId: workspaceA,
      name: "Mismatch Laptop",
      os: "win32",
      arch: "x64",
      publicKeyFingerprint: keyMismatch.fingerprint,
      publicKeySpki: keyA.publicKeySpki,
      status: "active",
    });
    const res = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: registerPayload(keyMismatch),
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: { code: string } }).error.code).toBe("fingerprint_key_mismatch");
  });

  it("D-06: legacy row (SPKI/token null) adopts the proven key and issues a token on valid-PoP re-register", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const [legacy] = await db
      .insert(devices)
      .values({
        workspaceId: workspaceA,
        name: "Legacy Laptop",
        os: "win32",
        arch: "x64",
        publicKeyFingerprint: keyLegacy.fingerprint,
        publicKeySpki: null,
        tokenHash: null,
        status: "active",
      })
      .returning({ id: devices.id });
    if (!legacy) throw new Error("legacy insert failed");

    const res = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: registerPayload(keyLegacy),
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { deviceId: string; deviceToken: string | null };
    expect(body.deviceId).toBe(legacy.id);
    expect(body.deviceToken).toMatch(/^[0-9a-f]{64}$/);
    const [row] = await db.select().from(devices).where(eq(devices.id, legacy.id));
    expect(row?.publicKeySpki).toBe(keyLegacy.publicKeySpki);
    expect(row?.tokenHash).toBe(
      createHash("sha256").update(body.deviceToken as string, "utf8").digest("hex"),
    );
  });

  it("D-05 setup: user C with two workspaces linked to two orgs, plus minted tokens", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const liveDb = db;
    bearerEmailC = `devices-c-${stamp}@example.invalid`;
    cookieC = await signup(bearerEmailC, "Devices C");
    const userC = userIds[userIds.length - 1] as string;
    // Signup workspace (older) → workspace A linked to orgC-A; a
    // second, newer workspace linked to orgC-B. Creator-newest would
    // resolve every bearer to B — the assertions below pin org
    // resolution instead.
    const [wsCA] = await db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.ownerId, userC));
    if (!wsCA) throw new Error("signup workspace missing");

    async function makeOrg(label: string): Promise<string> {
      const [org] = await liveDb
        .insert(organizations)
        .values({ slug: `devices-c-${label}-${stamp}`, name: `Devices C ${label} ${stamp}`, createdBy: userC })
        .returning({ id: organizations.id });
      if (!org) throw new Error("org insert failed");
      orgIds.push(org.id);
      await liveDb.insert(organizationMembers).values({ organizationId: org.id, userId: userC, role: "owner" });
      return org.id;
    }

    const orgCA = await makeOrg("a");
    const orgCB = await makeOrg("b");
    const orgCOrphan = await makeOrg("orphan");
    await db.update(workspaces).set({ organizationId: orgCA }).where(eq(workspaces.id, wsCA.id));
    const [wsB] = await db
      .insert(workspaces)
      .values({ name: "Devices C B", ownerId: userC, organizationId: orgCB })
      .returning({ id: workspaces.id });
    if (!wsB) throw new Error("workspace B insert failed");
    workspaceBId = wsB.id;
    await db.insert(workspaceMembers).values({ workspaceId: wsB.id, userId: userC, role: "owner" });

    tokenCWriteA = (
      await mintToken(db, {
        orgId: orgCA,
        actorId: userC,
        actorEmail: bearerEmailC,
        name: "c-write-a",
        scopes: ["agents:read", "agents:write"],
      })
    ).plaintext;
    tokenCWriteB = (
      await mintToken(db, {
        orgId: orgCB,
        actorId: userC,
        actorEmail: bearerEmailC,
        name: "c-write-b",
        scopes: ["agents:read", "agents:write"],
      })
    ).plaintext;
    tokenCReadB = (
      await mintToken(db, {
        orgId: orgCB,
        actorId: userC,
        actorEmail: bearerEmailC,
        name: "c-read-b",
        scopes: ["agents:read"],
      })
    ).plaintext;
    tokenCOrphan = (
      await mintToken(db, {
        orgId: orgCOrphan,
        actorId: userC,
        actorEmail: bearerEmailC,
        name: "c-orphan",
        scopes: ["agents:read", "agents:write"],
      })
    ).plaintext;
    expect(tokenCWriteA).toBeTruthy();
    expect(tokenCWriteB).toBeTruthy();
    expect(workspaceBId).toBeTruthy();
  });

  it("D-05: bearer register/list resolve by token org — B token sees only B's device, A device stays put", async () => {
    const regA = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: registerPayload(keyCA, { name: "C Laptop A" }),
      headers: { authorization: `Bearer ${tokenCWriteA}` },
    });
    expect(regA.statusCode).toBe(201);
    deviceIdC_A = (regA.json() as { deviceId: string }).deviceId;
    expect(deviceIdC_A).toBeTruthy();

    const regB = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: registerPayload(keyCB, { name: "C Laptop B" }),
      headers: { authorization: `Bearer ${tokenCWriteB}` },
    });
    expect(regB.statusCode).toBe(201);
    deviceIdC_B = (regB.json() as { deviceId: string }).deviceId;
    expect(deviceIdC_B).toBeTruthy();
    expect(deviceIdC_B).not.toBe(deviceIdC_A);

    // B token lists only B's device (org resolution, not newest/creator).
    const listedB = await app.inject({
      method: "GET",
      url: "/v1/devices",
      headers: { authorization: `Bearer ${tokenCWriteB}` },
    });
    expect(listedB.statusCode).toBe(200);
    const bodyB = listedB.json() as { total: number; devices: Array<{ deviceId: string }> };
    expect(bodyB.total).toBe(1);
    expect(bodyB.devices.map((d) => d.deviceId)).toEqual([deviceIdC_B]);

    // A token (older workspace) lists only A's device — creator-newest
    // would wrongly return B's list here.
    const listedA = await app.inject({
      method: "GET",
      url: "/v1/devices",
      headers: { authorization: `Bearer ${tokenCWriteA}` },
    });
    expect(listedA.statusCode).toBe(200);
    const bodyA = listedA.json() as { total: number; devices: Array<{ deviceId: string }> };
    expect(bodyA.total).toBe(1);
    expect(bodyA.devices.map((d) => d.deviceId)).toEqual([deviceIdC_A]);

    // Session path unchanged: cookieC resolves to newest workspace (B).
    const listedSession = await app.inject({ method: "GET", url: "/v1/devices", headers: { cookie: cookieC } });
    expect(listedSession.statusCode).toBe(200);
    expect((listedSession.json() as { devices: Array<{ deviceId: string }> }).devices.map((d) => d.deviceId)).toEqual([
      deviceIdC_B,
    ]);
  });

  it("D-05: B token revoking A's device is 404 (untouched); B token revoking its own device is 200", async () => {
    const cross = await app.inject({
      method: "POST",
      url: `/v1/devices/${deviceIdC_A}/revoke`,
      headers: { authorization: `Bearer ${tokenCWriteB}` },
    });
    expect(cross.statusCode).toBe(404);

    const listedA = await app.inject({
      method: "GET",
      url: "/v1/devices",
      headers: { authorization: `Bearer ${tokenCWriteA}` },
    });
    expect((listedA.json() as { devices: Array<{ status: string }> }).devices[0]?.status).toBe("active");

    const own = await app.inject({
      method: "POST",
      url: `/v1/devices/${deviceIdC_B}/revoke`,
      headers: { authorization: `Bearer ${tokenCWriteB}` },
    });
    expect(own.statusCode).toBe(200);
    expect(own.json()).toEqual({ deviceId: deviceIdC_B, status: "revoked" });
  });

  it("D-05: read-only scope token can list (200) but register/revoke are 403 token_scope_insufficient", async () => {
    const listed = await app.inject({
      method: "GET",
      url: "/v1/devices",
      headers: { authorization: `Bearer ${tokenCReadB}` },
    });
    expect(listed.statusCode).toBe(200);

    const reg = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: registerPayload(keyCB),
      headers: { authorization: `Bearer ${tokenCReadB}` },
    });
    expect(reg.statusCode).toBe(403);
    expect((reg.json() as { error: { code: string } }).error.code).toBe("token_scope_insufficient");

    const revoke = await app.inject({
      method: "POST",
      url: `/v1/devices/${deviceIdC_A}/revoke`,
      headers: { authorization: `Bearer ${tokenCReadB}` },
    });
    expect(revoke.statusCode).toBe(403);
    expect((revoke.json() as { error: { code: string } }).error.code).toBe("token_scope_insufficient");
  });

  it("D-05: token whose org has no linked workspace is 403 token_workspace_mismatch (list and policy)", async () => {
    const listed = await app.inject({
      method: "GET",
      url: "/v1/devices",
      headers: { authorization: `Bearer ${tokenCOrphan}` },
    });
    expect(listed.statusCode).toBe(403);
    expect((listed.json() as { error: { code: string } }).error.code).toBe("token_workspace_mismatch");

    const policy = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: { authorization: `Bearer ${tokenCOrphan}` },
    });
    expect(policy.statusCode).toBe(403);
    expect((policy.json() as { error: { code: string } }).error.code).toBe("token_workspace_mismatch");
  });

  it("D-05 fallback: creator with only a null-org signup workspace resolves via newest (pairing keeps working)", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const emailD = `devices-d-${stamp}@example.invalid`;
    await signup(emailD, "Devices D");
    const userD = userIds[userIds.length - 1] as string;
    const [wsD] = await db
      .select({ id: workspaces.id, organizationId: workspaces.organizationId })
      .from(workspaces)
      .where(eq(workspaces.ownerId, userD));
    if (!wsD) throw new Error("signup workspace missing");
    expect(wsD.organizationId).toBeNull();

    const [org] = await db
      .insert(organizations)
      .values({ slug: `devices-d-org-${stamp}`, name: `Devices D Org ${stamp}`, createdBy: userD })
      .returning({ id: organizations.id });
    if (!org) throw new Error("org insert failed");
    orgIds.push(org.id);
    await db.insert(organizationMembers).values({ organizationId: org.id, userId: userD, role: "owner" });
    const tokenD = (
      await mintToken(db, {
        orgId: org.id,
        actorId: userD,
        actorEmail: emailD,
        name: "d-write",
        scopes: ["agents:read", "agents:write"],
      })
    ).plaintext;

    const reg = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: registerPayload(keyD, { name: "D Laptop" }),
      headers: { authorization: `Bearer ${tokenD}` },
    });
    expect(reg.statusCode).toBe(201);

    const listed = await app.inject({
      method: "GET",
      url: "/v1/devices",
      headers: { authorization: `Bearer ${tokenD}` },
    });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as { total: number }).total).toBe(1);

    const policy = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: { authorization: `Bearer ${tokenD}` },
    });
    expect(policy.statusCode).toBe(200);
    expect((policy.json() as { killSwitchEnabled: boolean }).killSwitchEnabled).toBe(false);

    await db.delete(auditEvents).where(eq(auditEvents.actor, emailD));
  });
});
