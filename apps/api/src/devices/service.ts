import { and, count, desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { devices } from "../db/schema.js";

/**
 * Paired device installs (C-2 v1, ADR-0020 follow-on).
 *
 * Workspace-scoped exactly like threads/installations: every read and
 * write filters on workspace_id, and an unknown or cross-workspace
 * device id resolves to null (the route maps that to a plain 404 —
 * never a 403, so existence in another workspace is not leaked).
 *
 * Identity is the install's public-key fingerprint: (workspace_id,
 * public_key_fingerprint) is unique, so re-registering the same
 * install upserts the same row (same deviceId) and touches
 * last_seen_at. A revoked row stays revoked on re-register — only a
 * new fingerprint (new install identity) can come back active.
 * Only the fingerprint is stored; no private key ever reaches the
 * cloud.
 */

export type DeviceStatus = "active" | "revoked";

export interface DeviceView {
  deviceId: string;
  name: string;
  os: string;
  arch: string;
  coreVersion: string | null;
  publicKeyFingerprint: string;
  status: DeviceStatus;
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RegisterDeviceResult {
  deviceId: string;
  status: DeviceStatus;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string | null;
}

type DeviceRow = typeof devices.$inferSelect;

function toDeviceStatus(row: DeviceRow): DeviceStatus {
  return row.status === "revoked" ? "revoked" : "active";
}

function toDeviceView(row: DeviceRow): DeviceView {
  return {
    deviceId: row.id,
    name: row.name,
    os: row.os,
    arch: row.arch,
    coreVersion: row.coreVersion,
    publicKeyFingerprint: row.publicKeyFingerprint,
    status: toDeviceStatus(row),
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function findDevice(db: Db, workspaceId: string, deviceId: string): Promise<DeviceRow | null> {
  const rows = await db
    .select()
    .from(devices)
    .where(and(eq(devices.id, deviceId), eq(devices.workspaceId, workspaceId)));
  return rows[0] ?? null;
}

/**
 * Register (or re-register) an install. Upsert on
 * (workspace, fingerprint): refreshes name/os/arch/coreVersion and
 * touches last_seen_at/updated_at on the existing row; status is
 * deliberately NOT reset, so a revoked device cannot resurrect
 * itself by re-registering.
 */
export async function registerDevice(
  db: Db,
  input: {
    workspaceId: string;
    name: string;
    os: string;
    arch: string;
    coreVersion?: string | null;
    publicKeyFingerprint: string;
  },
): Promise<RegisterDeviceResult> {
  const now = new Date();
  const fingerprint = input.publicKeyFingerprint.toLowerCase();
  const [row] = await db
    .insert(devices)
    .values({
      workspaceId: input.workspaceId,
      name: input.name,
      os: input.os,
      arch: input.arch,
      coreVersion: input.coreVersion ?? null,
      publicKeyFingerprint: fingerprint,
      status: "active",
      lastSeenAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [devices.workspaceId, devices.publicKeyFingerprint],
      set: {
        name: input.name,
        os: input.os,
        arch: input.arch,
        coreVersion: input.coreVersion ?? null,
        lastSeenAt: now,
        updatedAt: now,
      },
    })
    .returning();
  if (!row) throw new Error("device upsert returned nothing");
  const view = toDeviceView(row);
  return {
    deviceId: view.deviceId,
    status: view.status,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    lastSeenAt: view.lastSeenAt,
  };
}

export async function listDevices(
  db: Db,
  input: { workspaceId: string },
): Promise<{ devices: DeviceView[]; total: number }> {
  const totalRows = await db
    .select({ n: count(devices.id) })
    .from(devices)
    .where(eq(devices.workspaceId, input.workspaceId));
  const total = totalRows[0]?.n ?? 0;
  const rows = await db
    .select()
    .from(devices)
    .where(eq(devices.workspaceId, input.workspaceId))
    .orderBy(desc(devices.createdAt), desc(devices.id));
  return { devices: rows.map(toDeviceView), total };
}

/**
 * Revoke a device in this workspace. Null for unknown/cross-workspace
 * ids (route → 404, no leak). Idempotent: re-revoking an already
 * revoked device returns it again with status "revoked".
 */
export async function revokeDevice(
  db: Db,
  input: { workspaceId: string; deviceId: string },
): Promise<{ deviceId: string; status: DeviceStatus } | null> {
  const existing = await findDevice(db, input.workspaceId, input.deviceId);
  if (!existing) return null;
  if (existing.status !== "revoked") {
    await db
      .update(devices)
      .set({ status: "revoked", updatedAt: new Date() })
      .where(and(eq(devices.id, existing.id), eq(devices.workspaceId, input.workspaceId)));
  }
  return { deviceId: existing.id, status: "revoked" };
}

/**
 * Status of one device in this workspace, or null when unknown /
 * cross-workspace / malformed id (route maps malformed ids to the
 * same null before querying — see touchDeviceLastSeen).
 */
export async function getDeviceStatus(
  db: Db,
  input: { workspaceId: string; deviceId: string },
): Promise<{ status: DeviceStatus } | null> {
  const row = await findDevice(db, input.workspaceId, input.deviceId);
  if (!row) return null;
  return { status: toDeviceStatus(row) };
}

/**
 * Touch last_seen_at for policy polls. Returns false when the device
 * is unknown, cross-workspace, or the id is not a uuid (a non-uuid
 * can never name a device; answering false instead of letting
 * Postgres throw keeps the caller fail-open for old cores).
 */
export async function touchDeviceLastSeen(
  db: Db,
  input: { workspaceId: string; deviceId: string },
): Promise<boolean> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.deviceId)) {
    return false;
  }
  const rows = await db
    .update(devices)
    .set({ lastSeenAt: new Date(), updatedAt: new Date() })
    .where(and(eq(devices.id, input.deviceId), eq(devices.workspaceId, input.workspaceId)))
    .returning({ id: devices.id });
  return rows.length > 0;
}
