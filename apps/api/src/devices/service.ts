import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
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
 *
 * D-06 (device credential, migration 0036): registration requires
 * proof of possession — the caller presents its Ed25519 SPKI public
 * key and signs `agentstore-device-register:<fingerprint>:<issuedAt>`
 * with the matching private key (issuedAt within ±5 minutes). A
 * first registration (or a legacy pre-0036 row adopting its key)
 * issues a per-device token (32 random bytes hex); only its SHA-256
 * is stored, and the plaintext is returned exactly once. A row whose
 * stored SPKI differs from the presented key is a hard mismatch
 * (409) — a fingerprint can never be silently repointed at a new
 * key. Policy polling then authenticates with that device token
 * instead of merely asserting a device id (see routes/devicePolicy.ts).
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
  /** Plaintext device token — non-null ONLY on the response that first issues it. */
  deviceToken: string | null;
}

/** Registration proof-of-possession failed (route → 422 validation_error). */
export class DeviceProofError extends Error {}

/** Fingerprint already bound to a different stored key (route → 409). */
export class FingerprintKeyMismatchError extends Error {}

/** SHA-256 hex of a plaintext device token (the only form ever stored). */
export function hashDeviceToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

const REGISTER_MAX_SKEW_MS = 5 * 60 * 1000;

/**
 * Verify the D-06 registration proof: the presented SPKI must be an
 * Ed25519 public key whose DER SHA-256 equals the claimed
 * fingerprint, `issuedAt` must be a parseable datetime within ±5
 * minutes of server now, and `signature` (base64 Ed25519) must verify
 * over `agentstore-device-register:<fingerprint>:<issuedAt>` (utf8,
 * fingerprint normalized to lowercase hex). Any failure is a
 * DeviceProofError — the route maps every proof failure to the same
 * generic 422 so no oracle distinguishes them.
 */
export function verifyRegisterProof(input: {
  publicKeySpki: string;
  publicKeyFingerprint: string;
  issuedAt: string;
  signature: string;
}): void {
  const fingerprint = input.publicKeyFingerprint.toLowerCase();
  if (input.publicKeySpki.length === 0 || input.publicKeySpki.length > 600) {
    throw new DeviceProofError("publicKeySpki out of bounds");
  }
  const der = Buffer.from(input.publicKeySpki, "base64");
  let key: ReturnType<typeof createPublicKey>;
  try {
    key = createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    throw new DeviceProofError("publicKeySpki is not a valid SPKI key");
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new DeviceProofError("publicKeySpki is not an Ed25519 key");
  }
  const recomputed = createHash("sha256").update(der).digest("hex");
  if (recomputed !== fingerprint) {
    throw new DeviceProofError("publicKeyFingerprint does not match publicKeySpki");
  }
  const issuedMs = Date.parse(input.issuedAt);
  if (Number.isNaN(issuedMs) || Math.abs(Date.now() - issuedMs) > REGISTER_MAX_SKEW_MS) {
    throw new DeviceProofError("issuedAt is stale or invalid");
  }
  let valid = false;
  try {
    valid = verify(
      null,
      Buffer.from(`agentstore-device-register:${fingerprint}:${input.issuedAt}`, "utf8"),
      key,
      Buffer.from(input.signature, "base64"),
    );
  } catch {
    valid = false;
  }
  if (!valid) throw new DeviceProofError("registration signature does not verify");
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

async function findByFingerprint(
  db: Db,
  workspaceId: string,
  fingerprint: string,
): Promise<DeviceRow | null> {
  const rows = await db
    .select()
    .from(devices)
    .where(
      and(eq(devices.workspaceId, workspaceId), eq(devices.publicKeyFingerprint, fingerprint)),
    );
  return rows[0] ?? null;
}

function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  if (code === "23505") return true;
  const cause = (err as { cause?: { code?: unknown } })?.cause;
  return cause?.code === "23505";
}

/**
 * Register (or re-register) an install under D-06 proof of
 * possession. The proof is verified first (DeviceProofError on any
 * failure). Then, keyed on (workspace, fingerprint):
 * - no row → insert active, store SPKI + SHA-256 of a fresh device
 *   token, return the token once;
 * - row with a DIFFERENT stored SPKI → FingerprintKeyMismatchError
 *   (409) — never silently repoint a fingerprint at a new key;
 * - legacy row (SPKI/token null, pre-0036) → adopt the presented
 *   SPKI and issue a token the same way;
 * - row already holding a token → touch metadata/last_seen only,
 *   deviceToken null (the token is never re-issued or re-shown);
 * - revoked row → touch only, status stays revoked, deviceToken
 *   null — a valid PoP never resurrects a revoked device.
 * Metadata refreshes name/os/arch/coreVersion; status is
 * deliberately never reset here.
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
    publicKeySpki: string;
    issuedAt: string;
    signature: string;
  },
): Promise<RegisterDeviceResult> {
  verifyRegisterProof(input);
  const now = new Date();
  const fingerprint = input.publicKeyFingerprint.toLowerCase();

  const handleExisting = async (existing: DeviceRow): Promise<RegisterDeviceResult> => {
    if (existing.publicKeySpki !== null && existing.publicKeySpki !== input.publicKeySpki) {
      throw new FingerprintKeyMismatchError("fingerprint is bound to a different key");
    }
    const revoked = toDeviceStatus(existing) === "revoked";
    let deviceToken: string | null = null;
    const set: Partial<DeviceRow> = {
      name: input.name,
      os: input.os,
      arch: input.arch,
      coreVersion: input.coreVersion ?? null,
      lastSeenAt: now,
      updatedAt: now,
    };
    if (!revoked && existing.tokenHash === null) {
      // First issuance (new-style row is handled in the insert path;
      // this is the legacy adoption path): bind the proven SPKI and a
      // fresh token. A revoked row never reaches here.
      deviceToken = randomBytes(32).toString("hex");
      set.tokenHash = hashDeviceToken(deviceToken);
      set.publicKeySpki = input.publicKeySpki;
    } else if (existing.publicKeySpki === null && existing.tokenHash !== null) {
      // Defensive: a token exists but no SPKI was recorded — adopt the
      // proven key without re-issuing the token.
      set.publicKeySpki = input.publicKeySpki;
    }
    const [row] = await db
      .update(devices)
      .set(set)
      .where(and(eq(devices.id, existing.id), eq(devices.workspaceId, input.workspaceId)))
      .returning();
    if (!row) throw new Error("device update returned nothing");
    const view = toDeviceView(row);
    return {
      deviceId: view.deviceId,
      status: view.status,
      createdAt: view.createdAt,
      updatedAt: view.updatedAt,
      lastSeenAt: view.lastSeenAt,
      deviceToken: revoked ? null : deviceToken,
    };
  };

  const existing = await findByFingerprint(db, input.workspaceId, fingerprint);
  if (existing) return handleExisting(existing);

  const deviceToken = randomBytes(32).toString("hex");
  try {
    const [row] = await db
      .insert(devices)
      .values({
        workspaceId: input.workspaceId,
        name: input.name,
        os: input.os,
        arch: input.arch,
        coreVersion: input.coreVersion ?? null,
        publicKeyFingerprint: fingerprint,
        publicKeySpki: input.publicKeySpki,
        tokenHash: hashDeviceToken(deviceToken),
        status: "active",
        lastSeenAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new Error("device insert returned nothing");
    const view = toDeviceView(row);
    return {
      deviceId: view.deviceId,
      status: view.status,
      createdAt: view.createdAt,
      updatedAt: view.updatedAt,
      lastSeenAt: view.lastSeenAt,
      deviceToken,
    };
  } catch (err) {
    // Concurrent first registration won the (workspace, fingerprint)
    // unique race: fall through to the existing-row path (which
    // issues no second token — the winner's token belongs to the
    // winner's response; a same-key loser simply touches).
    if (!isUniqueViolation(err)) throw err;
    const raced = await findByFingerprint(db, input.workspaceId, fingerprint);
    if (!raced) throw err;
    return handleExisting(raced);
  }
}

/**
 * Resolve a device by its stored token hash (D-06 policy auth). The
 * hash is globally unique (partial unique index), so no workspace
 * filter is applied here — the caller compares `workspaceId`
 * against the bearer-resolved workspace and answers 403 on mismatch
 * (never leaking which workspaces exist beyond that). Returns the
 * device id + workspace + status, or null for an unknown token.
 */
export async function getDeviceByTokenHash(
  db: Db,
  tokenHash: string,
): Promise<{ deviceId: string; workspaceId: string; status: DeviceStatus } | null> {
  const rows = await db.select().from(devices).where(eq(devices.tokenHash, tokenHash));
  const row = rows[0];
  if (!row) return null;
  return { deviceId: row.id, workspaceId: row.workspaceId, status: toDeviceStatus(row) };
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
