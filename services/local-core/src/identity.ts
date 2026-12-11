/**
 * Device identity (C-2 v1, ADR-0020 follow-on): a stable per-install
 * Ed25519 keypair held ONLY on this machine.
 *
 * Files in the Local Core data dir:
 *   - `device-key.pem` — PKCS8 private-key PEM, mode 0600
 *     (best-effort; POSIX semantics, largely advisory on Windows).
 *     The private key is never logged, never returned by any API,
 *     and never sent anywhere.
 *   - `device.json` — `{deviceId?, fingerprint}`: the cloud-assigned
 *     device id once registration succeeds, plus the public-key
 *     fingerprint (SHA-256 hex of the SPKI DER encoding of the
 *     public key) that identifies this install to the cloud.
 *
 * `ensureDeviceIdentity` generates the keypair on first use and
 * reuses it thereafter, so the fingerprint is stable across restarts
 * (re-registering upserts the same cloud device row). A key that
 * exists but cannot be loaded is a typed `DeviceIdentityError`;
 * callers (server.ts) catch it and continue UNREGISTERED rather than
 * regenerating silently — a silently regenerated identity would look
 * like a brand-new device and defeat revocation.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const DEVICE_KEY_FILENAME = "device-key.pem";
export const DEVICE_IDENTITY_FILENAME = "device.json";

export interface DeviceIdentity {
  /** Cloud-assigned device id; absent until registration succeeds. */
  deviceId?: string;
  /** SHA-256 hex of the SPKI DER public key (64 hex chars). */
  fingerprint: string;
}

export class DeviceIdentityError extends Error {
  readonly code = "device_identity_failed";
  constructor(message: string) {
    super(message);
    this.name = "DeviceIdentityError";
  }
}

/** SHA-256 hex (64 chars) of the SPKI DER encoding of the public key. */
export function fingerprintOfPublicKey(publicKey: KeyObject): string {
  const der = publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex");
}

async function readTextIfPresent(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

function parseIdentityFile(raw: string | null): { deviceId?: string } {
  if (raw === null) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const deviceId = record["deviceId"];
    return typeof deviceId === "string" && deviceId.length > 0 ? { deviceId } : {};
  } catch {
    return {};
  }
}

async function writeBestEffort(filePath: string, body: string): Promise<void> {
  await writeFile(filePath, body, { encoding: "utf8", mode: 0o600 });
  try {
    await chmod(filePath, 0o600);
  } catch {
    // Best-effort (e.g. filesystems without POSIX modes).
  }
}

/**
 * Load the install identity, generating and persisting a fresh
 * Ed25519 keypair when no key file exists yet. Throws a typed
 * DeviceIdentityError (generic message, no key material) when an
 * existing key cannot be loaded or files cannot be written.
 */
export async function ensureDeviceIdentity(dataDir: string): Promise<DeviceIdentity> {
  try {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const keyPath = path.join(dataDir, DEVICE_KEY_FILENAME);
    const identityPath = path.join(dataDir, DEVICE_IDENTITY_FILENAME);

    const existingPem = await readTextIfPresent(keyPath);
    let fingerprint: string;
    if (existingPem === null) {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      await writeBestEffort(keyPath, pem);
      fingerprint = fingerprintOfPublicKey(publicKey);
    } else {
      let privateKey: KeyObject;
      try {
        privateKey = createPrivateKey(existingPem);
      } catch {
        throw new DeviceIdentityError("The stored device key could not be loaded.");
      }
      fingerprint = fingerprintOfPublicKey(createPublicKey(privateKey));
    }

    const stored = parseIdentityFile(await readTextIfPresent(identityPath));
    const identity: DeviceIdentity = {
      fingerprint,
      ...(stored.deviceId !== undefined ? { deviceId: stored.deviceId } : {}),
    };
    const expectedBody = `${JSON.stringify(identity)}\n`;
    const currentBody = await readTextIfPresent(identityPath);
    if (currentBody !== expectedBody) {
      await writeBestEffort(identityPath, expectedBody);
    }
    return identity;
  } catch (err) {
    if (err instanceof DeviceIdentityError) throw err;
    throw new DeviceIdentityError("The device identity could not be prepared on this machine.");
  }
}

/**
 * Persist the cloud-assigned device id alongside the fingerprint in
 * `device.json`. Reuses ensureDeviceIdentity so the fingerprint is
 * always derived from the stored key, never from caller input.
 */
export async function persistDeviceId(dataDir: string, deviceId: string): Promise<DeviceIdentity> {
  const identity = await ensureDeviceIdentity(dataDir);
  const next: DeviceIdentity = { deviceId, fingerprint: identity.fingerprint };
  await writeBestEffort(
    path.join(dataDir, DEVICE_IDENTITY_FILENAME),
    `${JSON.stringify(next)}\n`,
  );
  return next;
}
