import { afterAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  auditEvents,
  devices,
  sessions,
  users,
  workspaces,
  workspaceMembers,
} from "../db/schema.js";

/**
 * Device installs (C-2 v1, ADR-0020 follow-on) against the real
 * database: register 201 shape, same-fingerprint re-register upserts
 * the same row (same deviceId, advanced last_seen_at, total stays 1),
 * own-workspace-only listing, cross-workspace revoke 404 (never a
 * leak), idempotent revoke, policy-passed `deviceStatus` (revoked +
 * touch, unknown id, absent header → field omitted), unauth 401,
 * bad fingerprint 422. A revoked device stays revoked on
 * re-register. Skipped honestly when DATABASE_URL is unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const FP_A = "a".repeat(64);
const FP_UNKNOWN_UUID = "99999999-9999-4999-8999-999999999999";

describeDb("devices (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  const userIds: string[] = [];
  let cookieA = "";
  let cookieB = "";
  let workspaceA = "";
  let deviceId = "";

  const registerPayload = (overrides: Record<string, unknown> = {}) => ({
    name: "Test Laptop",
    os: "win32",
    arch: "x64",
    coreVersion: "0.1.0",
    publicKeyFingerprint: FP_A,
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
      payload: registerPayload({ publicKeyFingerprint: "not-hex-zzzz" }),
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
    };
    expect(body.deviceId).toBeTruthy();
    deviceId = body.deviceId;
    expect(body.status).toBe("active");
    expect(body.createdAt).toBeTruthy();
    expect(body.updatedAt).toBeTruthy();
    expect(body.lastSeenAt).toBeTruthy();
  });

  it("re-register same fingerprint: same deviceId, refreshed fields, lastSeen advances, total still 1", async () => {
    const past = new Date(Date.now() - 60_000);
    await backdateLastSeen(past);

    const res = await app.inject({
      method: "POST",
      url: "/v1/devices/register",
      payload: registerPayload({ name: "Renamed Laptop", coreVersion: "0.2.0" }),
      headers: { cookie: cookieA },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { deviceId: string; lastSeenAt: string | null };
    expect(body.deviceId).toBe(deviceId);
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

  it("policy with an unknown device header answers deviceStatus unknown (no error)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: { cookie: cookieA, "x-agentstore-device-id": FP_UNKNOWN_UUID },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { deviceStatus?: string }).deviceStatus).toBe("unknown");
  });

  it("policy with the known active device answers deviceStatus active and touches last_seen_at", async () => {
    const past = new Date(Date.now() - 60_000);
    await backdateLastSeen(past);

    const res = await app.inject({
      method: "GET",
      url: "/v1/devices/policy",
      headers: { cookie: cookieA, "x-agentstore-device-id": deviceId },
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
      headers: { cookie: cookieA, "x-agentstore-device-id": deviceId },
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
    expect(res.statusCode).toBe(201);
    const body = res.json() as { deviceId: string; status: string };
    expect(body.deviceId).toBe(deviceId);
    expect(body.status).toBe("revoked");
  });
});
