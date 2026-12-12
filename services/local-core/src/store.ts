/**
 * Local Core credential store (ADR-0017): the paired portal API token is
 * held on this machine only, in `<dataDir>/config.json` written with mode
 * 0600 (best-effort; POSIX semantics, largely advisory on Windows).
 *
 * Custody rules: the token is loaded into an in-memory cache, is never
 * returned by any read API (`GET /v1/status` exposes only `paired`), and
 * is never logged. Writes are atomic-ish (temp file + rename in the same
 * directory) so a crash mid-write cannot truncate the previous config.
 *
 * The separate per-install core-API token (see `loadCoreToken` below)
 * lives in `core-token.txt` beside `config.json` and gates every
 * `/v1/*` route except `/v1/health`; it is likewise never logged or
 * returned by any API.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { normalizeCloudBaseUrl } from "./config.js";

export interface StoredLocalCoreConfig {
  token?: string;
  cloudBaseUrl?: string;
  /** Cloud device id for this install (C-2 v1); absent until registration succeeds. */
  deviceId?: string;
}

/**
 * Last-good device policy cache (ADR-0020 v1), memory-only: never
 * persisted, never exposes the token. `raw` is the parsed cloud
 * policy payload that produced `killSwitchEnabled`. A cache entry is
 * fresh while `now < expiresAtMs` (fetchedAt + server ttlSeconds).
 */
export interface DevicePolicyCache {
  fetchedAtMs: number;
  expiresAtMs: number;
  killSwitchEnabled: boolean;
  /** Cloud device status pass-through (C-2 v1): "active" | "revoked" | "unknown". */
  deviceStatus?: string;
  raw: unknown;
}

const MAX_STORED_TOKEN_LENGTH = 512;

/* ------------------------- per-install core token ------------------------- */

/** File (inside the data dir) holding the per-install core-API token. */
export const CORE_TOKEN_FILE_NAME = "core-token.txt";

/** Path of the per-install core token file for a data dir. */
export function coreTokenPath(dataDir: string): string {
  return path.join(dataDir, CORE_TOKEN_FILE_NAME);
}

const CORE_TOKEN_HEX = /^[0-9a-f]{64}$/i;

/**
 * Load (or generate) the per-install core-API token at
 * `<dataDir>/core-token.txt`: 32 random bytes hex-encoded (64 chars),
 * written mode 0600 best-effort via temp+rename. Synchronous on purpose:
 * the server factory and `startLocalCore` call this before `listen`, so
 * a 200 from `/v1/health` implies the token file exists and gates work.
 * An existing well-formed token is reused verbatim; a missing/corrupt
 * one is regenerated. The token authenticates loopback callers to
 * `/v1/*` (security review D-01/D-09); it is a local secret like the
 * paired cloud token — never logged and never returned by any API.
 */
export function loadCoreToken(dataDir: string): string {
  const tokenPath = coreTokenPath(dataDir);
  try {
    const existing = readFileSync(tokenPath, "utf8").trim();
    if (CORE_TOKEN_HEX.test(existing)) return existing;
  } catch {
    // Missing/unreadable: generate below.
  }
  const token = randomBytes(32).toString("hex");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dataDir, `${CORE_TOKEN_FILE_NAME}.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(tmpPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort (e.g. filesystems without POSIX modes).
  }
  renameSync(tmpPath, tokenPath);
  try {
    chmodSync(tokenPath, 0o600);
  } catch {
    // Best-effort, see above.
  }
  return token;
}

function parseStoredConfig(raw: string): StoredLocalCoreConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  const out: StoredLocalCoreConfig = {};
  const token = record["token"];
  if (typeof token === "string" && token.length > 0 && token.length <= MAX_STORED_TOKEN_LENGTH) {
    out.token = token;
  }
  const cloudBaseUrl = record["cloudBaseUrl"];
  if (typeof cloudBaseUrl === "string" && cloudBaseUrl.length > 0) {
    try {
      out.cloudBaseUrl = normalizeCloudBaseUrl(cloudBaseUrl);
    } catch {
      // A corrupt stored URL is ignored (falls back to the env default)
      // rather than bricking the daemon on an otherwise readable file.
    }
  }
  const deviceId = record["deviceId"];
  if (typeof deviceId === "string" && deviceId.length > 0 && deviceId.length <= 128) {
    out.deviceId = deviceId;
  }
  return out;
}

export class LocalConfigStore {
  readonly dataDir: string;
  readonly configPath: string;
  private cache: StoredLocalCoreConfig;
  private writeChain: Promise<void> = Promise.resolve();
  private policyCache: DevicePolicyCache | undefined;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.configPath = path.join(dataDir, "config.json");
    this.cache = {};
  }

  /** Load config.json into the in-memory cache. Missing/corrupt file = unpaired. */
  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.configPath, "utf8");
    } catch {
      this.cache = {};
      return;
    }
    this.cache = parseStoredConfig(raw);
  }

  isPaired(): boolean {
    return this.cache.token !== undefined;
  }

  /** Internal-only accessor for the catalog proxy. Never serialize this into a response. */
  getToken(): string | undefined {
    return this.cache.token;
  }

  getStoredCloudBaseUrl(): string | undefined {
    return this.cache.cloudBaseUrl;
  }

  /** Last-good device policy (ADR-0020), or undefined when never fetched OK. */
  getPolicyCache(): DevicePolicyCache | undefined {
    return this.policyCache === undefined ? undefined : { ...this.policyCache };
  }

  setPolicyCache(cache: DevicePolicyCache): void {
    this.policyCache = { ...cache };
  }

  clearPolicyCache(): void {
    this.policyCache = undefined;
  }

  /**
   * Persist a pairing. A supplied cloudBaseUrl replaces the stored
   * override; omitting it keeps any previously stored override (token
   * rotation does not silently change the cloud endpoint). Callers must
   * pass an already-normalized cloudBaseUrl (see normalizeCloudBaseUrl).
   */
  pair(token: string, cloudBaseUrl?: string): Promise<void> {
    const next: StoredLocalCoreConfig = { token };
    const priorCloud = cloudBaseUrl ?? this.cache.cloudBaseUrl;
    if (priorCloud !== undefined) next.cloudBaseUrl = priorCloud;
    // Re-pairing the same install keeps its device id (registration
    // after this pair refreshes it); the fingerprint is unchanged.
    if (this.cache.deviceId !== undefined) next.deviceId = this.cache.deviceId;
    return this.enqueueWrite(next);
  }

  /** Cloud-assigned device id for this install (C-2 v1), if registered. */
  getDeviceId(): string | undefined {
    return this.cache.deviceId;
  }

  /**
   * Persist the cloud-assigned device id alongside the token. The
   * in-memory cache updates only after the write lands (enqueueWrite),
   * so a failed write leaves the previous pairing untouched.
   */
  setDeviceId(deviceId: string): Promise<void> {
    return this.enqueueWrite({ ...this.cache, deviceId });
  }

  private enqueueWrite(next: StoredLocalCoreConfig): Promise<void> {
    const run = this.writeChain.then(async () => {
      await this.persist(next);
      this.cache = next;
    });
    // Keep the chain alive after a failed write so later pairs still run;
    // the failure itself is reported to this caller.
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  private async persist(next: StoredLocalCoreConfig): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const tmpPath = path.join(this.dataDir, `config.json.${process.pid}.${randomUUID()}.tmp`);
    const body = `${JSON.stringify(next)}\n`;
    await writeFile(tmpPath, body, { encoding: "utf8", mode: 0o600 });
    try {
      await chmod(tmpPath, 0o600);
    } catch {
      // Best-effort (e.g. filesystems without POSIX modes); the rename
      // below is the correctness mechanism, the mode is defense in depth.
    }
    await rename(tmpPath, this.configPath);
    try {
      await chmod(this.configPath, 0o600);
    } catch {
      // Best-effort, see above.
    }
  }
}
