/**
 * Local Core HTTP server (ADR-0017 contract v1, frozen at CP1).
 *
 * Loopback only (`127.0.0.1`), JSON APIs plus the served desktop shell.
 * Guards on ALL routes, in order:
 *   1. Host allowlist — `127.0.0.1:<port>` or `localhost:<port>` only,
 *      else 403 `forbidden_host` (DNS-rebinding guard).
 *   2. Mutations (POST/DELETE) — require `x-agentstore-core: 1` AND
 *      `Content-Type: application/json`, else 403 `core_header_required`.
 *   3. Per-install core token — every `/v1/*` route except
 *      `GET /v1/health` requires `x-agentstore-core-token` matching
 *      `<dataDir>/core-token.txt` (timingSafeEqual): missing → 401
 *      `core_token_required`, mismatch → 403 `core_token_invalid`
 *      (security review D-01/D-09). Shell assets (`/`, `/app.js`,
 *      `/app.css`) stay open; the token is never embedded in them.
 *   4. JSON body cap 64 KiB on POST, else 413 `payload_too_large`.
 * CORS is emitted only on `/v1/health` for loopback origins (echoed
 * `Access-Control-Allow-Origin` + `Vary: Origin`, no credentials);
 * no other route or origin ever gets CORS headers. Errors are flat
 * `{code, message}` JSON with no stack traces. The paired token is
 * used only as the upstream `Authorization: Bearer …` header; neither
 * token is ever returned by any route or logged.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { hostname } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import {
  ensureDeviceIdentity,
  persistDeviceId,
  persistDeviceToken,
  publicKeySpkiBase64,
  readDeviceToken,
  signRegisterChallenge,
  type DeviceIdentity,
} from "./identity.js";

import type { LocalCoreConfig } from "./config.js";
import { normalizeCloudBaseUrl } from "./config.js";
import {
  countLocalSessionFiles,
  getLocalSession,
  listLocalSessions,
} from "./sessions.js";
import { loadCoreToken, type LocalConfigStore } from "./store.js";
import {
  ChatBusyError,
  ChatLimitError,
  ChatNotFoundError,
  ChatRunner,
  ChatValidationError,
  validateCreateChatInput,
} from "./chat.js";
import {
  AgentEntryNotAllowedError,
  CliUnavailableError,
  TaskLimitError,
  TaskNotFoundError,
  TaskRunner,
  TaskValidationError,
  validateCreateTaskInput,
  type TreeKillFn,
} from "./tasks.js";
import { APP_CSS, APP_JS, SHELL_HTML } from "./ui.js";

export const LOCAL_CORE_VERSION = "0.1.0";
export const SHELL_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'";

const JSON_BODY_CAP_BYTES = 64 * 1024;
const JSON_BODY_DISCARD_CAP_BYTES = JSON_BODY_CAP_BYTES + 4 * 1024 * 1024;
const UPSTREAM_BODY_CAP_BYTES = 1024 * 1024;
const QUERY_STRING_CAP_LENGTH = 2048;
const CLOUD_PROBE_TIMEOUT_MS = 2000;
const POLICY_FETCH_TIMEOUT_MS = 2000;
const DEVICE_REGISTER_TIMEOUT_MS = 2000;
const DEFAULT_POLICY_TTL_SECONDS = 300;
const PROXY_TIMEOUT_MS = 5000;
const MAX_TOKEN_LENGTH = 512;
const MAX_LOCAL_PROJECTS = 200;
const MAX_SCAN_DEPTH = 2;
const SKIP_DIR_NAMES: ReadonlySet<string> = new Set(["node_modules", ".next", "dist"]);
const JOURNAL_SNAPSHOT_MAX_BYTES = 256 * 1024;
const JOURNAL_DIFF_MAX_LINES = 200;
const JOURNAL_MANIFEST_MAX_BYTES = 5 * 1024 * 1024;
const JOURNAL_BLOB_SHA_RE = /^[0-9a-f]{64}$/;
const SETTINGS_FILE_NAME = "settings.json";
const SETTINGS_MAX_BYTES = 64 * 1024;

export interface LocalAgentProject {
  name: string;
  path: string;
  /** True when the project contains a `manifest.json` file (an `agentstore.toml`-only project reports false). */
  hasManifest: boolean;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("request body too large");
  }
}

/* ------------------------------ local scan ------------------------------ */

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const stat = await lstat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function visitProjectDir(
  dir: string,
  depth: number,
  out: LocalAgentProject[],
): Promise<void> {
  if (out.length >= MAX_LOCAL_PROJECTS) return;
  const hasManifest = await isRegularFile(path.join(dir, "manifest.json"));
  const hasToml = hasManifest ? false : await isRegularFile(path.join(dir, "agentstore.toml"));
  if (hasManifest || hasToml) {
    const name = path.basename(dir) || dir;
    out.push({ name, path: dir, hasManifest });
    if (out.length >= MAX_LOCAL_PROJECTS) return;
  }
  if (depth >= MAX_SCAN_DEPTH) return;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  entries.sort();
  for (const entry of entries) {
    if (out.length >= MAX_LOCAL_PROJECTS) return;
    if (entry.startsWith(".") || SKIP_DIR_NAMES.has(entry)) continue;
    const full = path.join(dir, entry);
    let stat: Awaited<ReturnType<typeof lstat>>;
    try {
      stat = await lstat(full);
    } catch {
      continue;
    }
    // Symlinks are never followed (lstat, not stat), so a linked tree
    // cannot pull the scan outside the configured roots.
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    await visitProjectDir(full, depth + 1, out);
  }
}

/**
 * Scan each configured agents directory for local agent projects.
 * Depth is relative to each configured root: the root itself is depth 0,
 * its child directories depth 1, grandchildren depth 2. A project is a
 * directory containing `manifest.json` or `agentstore.toml`. Hidden
 * directories and node_modules/.next/dist are skipped, symlinks are
 * never followed, missing/unreadable roots are skipped silently, and at
 * most 200 projects are returned, sorted by name (path breaks ties).
 */
export async function scanLocalAgents(agentsDirs: readonly string[]): Promise<LocalAgentProject[]> {
  const out: LocalAgentProject[] = [];
  for (const root of agentsDirs) {
    if (out.length >= MAX_LOCAL_PROJECTS) break;
    let stat: Awaited<ReturnType<typeof lstat>>;
    try {
      stat = await lstat(root);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    await visitProjectDir(root, 0, out);
  }
  out.sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  return out;
}

/* ------------------------------ HTTP helpers ------------------------------ */

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

/** Loopback-origin CORS echo, health route only (never credentials). */
const LOOPBACK_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

function loopbackCorsHeaders(req: http.IncomingMessage): Record<string, string> {
  const origin = req.headers.origin;
  const value = Array.isArray(origin) ? origin[0] : origin;
  if (value === undefined || !LOOPBACK_ORIGIN_RE.test(value)) return {};
  return { "access-control-allow-origin": value, vary: "Origin" };
}

function coreTokenMatches(candidate: string, expected: string): boolean {
  const candidateBytes = Buffer.from(candidate, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (candidateBytes.length !== expectedBytes.length) return false;
  return timingSafeEqual(candidateBytes, expectedBytes);
}

function sendError(res: http.ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { code, message });
}

function sendShell(
  res: http.ServerResponse,
  body: string,
  contentType: string,
): void {
  if (res.headersSent) return;
  res.writeHead(200, {
    "content-type": contentType,
    "content-security-policy": SHELL_CSP,
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

async function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total <= JSON_BODY_CAP_BYTES) {
      chunks.push(buf);
    } else {
      tooLarge = true;
      if (total > JSON_BODY_DISCARD_CAP_BYTES) {
        req.destroy();
        throw new PayloadTooLargeError();
      }
    }
  }
  if (tooLarge) throw new PayloadTooLargeError();
  return Buffer.concat(chunks);
}

function effectiveCloudBaseUrl(config: LocalCoreConfig, store: LocalConfigStore): string {
  return store.getStoredCloudBaseUrl() ?? config.cloudBaseUrl;
}

/**
 * Reachability probe: any HTTP response from `GET {cloud}/readyz` within
 * 2 s counts as reachable (a 503 "degraded" API is still reachable over
 * the network; readiness is the cloud's own signal, not this daemon's).
 */
async function probeCloudReachable(cloudBaseUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${cloudBaseUrl}/readyz`, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(CLOUD_PROBE_TIMEOUT_MS),
      redirect: "manual",
    });
    try {
      await response.body?.cancel();
    } catch {
      // Body already consumed/closed; reachability was proven by the response.
    }
    return true;
  } catch {
    return false;
  }
}

/* --------------------------- device policy --------------------------- */

/**
 * Gate outcome for `/v1/pair` and the `/v1/agents` proxy (ADR-0020 v1).
 * `expired` = the cloud answered but no usable policy (non-200 or
 * malformed body) and no fresh cache vouches — fail closed.
 * `unreachable` = no HTTP response at all (network failure/timeout)
 * and no fresh cache: pairing/proxying proceed exactly as before this
 * slice (the proxy then surfaces its own 502), because a fully-down
 * cloud cannot serve or leak anything either way, and offline pairing
 * against a down cloud was the pre-ADR-0020 behaviour. The moment the
 * cloud answers — even with a 401 for a bad token — the gate is
 * fail-closed (`expired`). This is the "(when cloud reachable)"
 * qualifier in the ADR-0020 build spec.
 */
type DevicePolicyGateState = "ok" | "kill_switch" | "device_revoked" | "expired" | "unreachable";

function cachedGateState(store: LocalConfigStore, nowMs: number): DevicePolicyGateState | undefined {
  const cache = store.getPolicyCache();
  if (cache === undefined || nowMs >= cache.expiresAtMs) return undefined;
  // C-2 v1: a revoked device is refused like the kill switch, with
  // its own distinct code. Checked first: per-device revocation is
  // the more specific signal when both are on.
  if (cache.deviceStatus === "revoked") return "device_revoked";
  return cache.killSwitchEnabled ? "kill_switch" : "ok";
}

/**
 * Fetch `GET {cloud}/v1/devices/policy` with the paired/candidate
 * bearer token. A 200 with a boolean `killSwitchEnabled` refreshes
 * the last-good cache (`expiresAt = fetchedAt + ttlSeconds`, server
 * ttl, default 300 s) and returns ok/kill_switch. Any failure returns
 * the cached state when still fresh, else expired/unreachable per the
 * distinction above. Never throws; never logs the token.
 */
async function fetchDevicePolicyState(
  store: LocalConfigStore,
  token: string,
  cloudBaseUrl: string,
  deviceId?: string,
): Promise<DevicePolicyGateState> {
  // D-06: the PoP-issued device token (when this install has one
  // persisted) authenticates the device to the cloud; the device id
  // header rides along as before. Missing token file (pre-upgrade
  // install) → no device-token header; the next register call on
  // the pair/startup path issues one automatically.
  const deviceToken = await readDeviceToken(store.dataDir).catch(() => null);
  let response: Response;
  try {
    response = await fetch(`${cloudBaseUrl}/v1/devices/policy`, {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        // C-2 v1: when this install has a registered device id, the
        // cloud answers with its status (and touches last-seen).
        ...(deviceId !== undefined ? { "x-agentstore-device-id": deviceId } : {}),
        ...(deviceToken !== null ? { "x-agentstore-device-token": deviceToken } : {}),
      },
      signal: AbortSignal.timeout(POLICY_FETCH_TIMEOUT_MS),
      redirect: "manual",
    });
  } catch {
    return cachedGateState(store, Date.now()) ?? "unreachable";
  }

  const body = await readUpstreamBodyCapped(response).catch(() => null);
  if (response.status !== 200 || body === null) {
    return cachedGateState(store, Date.now()) ?? "expired";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    return cachedGateState(store, Date.now()) ?? "expired";
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return cachedGateState(store, Date.now()) ?? "expired";
  }
  const record = parsed as Record<string, unknown>;
  const killSwitchEnabled = record["killSwitchEnabled"];
  if (typeof killSwitchEnabled !== "boolean") {
    return cachedGateState(store, Date.now()) ?? "expired";
  }
  const ttlRaw = record["ttlSeconds"];
  const ttlSeconds =
    typeof ttlRaw === "number" && Number.isFinite(ttlRaw) && ttlRaw >= 0
      ? ttlRaw
      : DEFAULT_POLICY_TTL_SECONDS;
  const deviceStatusRaw = record["deviceStatus"];
  const deviceStatus =
    deviceStatusRaw === "active" || deviceStatusRaw === "revoked" || deviceStatusRaw === "unknown"
      ? deviceStatusRaw
      : undefined;
  const fetchedAtMs = Date.now();
  store.setPolicyCache({
    fetchedAtMs,
    expiresAtMs: fetchedAtMs + ttlSeconds * 1000,
    killSwitchEnabled,
    ...(deviceStatus !== undefined ? { deviceStatus } : {}),
    raw: parsed,
  });
  if (deviceStatus === "revoked") return "device_revoked";
  return killSwitchEnabled ? "kill_switch" : "ok";
}

/**
 * Additive `/v1/status` policy block (ADR-0020): honest unknown until
 * a fetch succeeds. C-2 v1 adds `deviceStatus` pass-through ONLY
 * when the last successful fetch carried one (old servers omit it).
 */
function devicePolicyStatus(store: LocalConfigStore): {
  state: "ok" | "kill_switch" | "expired" | "unknown";
  fetchedAt: string | null;
  expiresAt: string | null;
  deviceStatus?: string;
} {
  if (!store.isPaired()) return { state: "unknown", fetchedAt: null, expiresAt: null };
  const cache = store.getPolicyCache();
  if (cache === undefined) return { state: "unknown", fetchedAt: null, expiresAt: null };
  const state =
    Date.now() >= cache.expiresAtMs ? "expired" : cache.killSwitchEnabled ? "kill_switch" : "ok";
  return {
    state,
    fetchedAt: new Date(cache.fetchedAtMs).toISOString(),
    expiresAt: new Date(cache.expiresAtMs).toISOString(),
    ...(cache.deviceStatus !== undefined ? { deviceStatus: cache.deviceStatus } : {}),
  };
}

async function readUpstreamBodyCapped(response: Response): Promise<Buffer | null> {
  if (response.body === null) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value !== undefined) {
      total += value.byteLength;
      if (total > UPSTREAM_BODY_CAP_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // Stream already torn down; the 502 below is the result.
        }
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  }
  return Buffer.concat(chunks);
}

/* --------------------- journal diff + settings --------------------- */

interface JournalDiffLine {
  type: "add" | "del" | "ctx";
  text: string;
}

type SettingsTheme = "light" | "dark";

function isInsideDir(dirAbs: string, targetAbs: string): boolean {
  const rel = path.relative(dirAbs, targetAbs);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Resolve a journal change's project-relative posix path inside a
 * snapshot root (`before/` or `after/`). Absolute paths, drive paths,
 * empty/dot segments, and `..` traversal all return null (no lines).
 */
function resolveInsideSnapshotRoot(rootAbs: string, relPosix: string): string | null {
  if (relPosix === "" || relPosix.includes("\0")) return null;
  if (path.posix.isAbsolute(relPosix) || path.win32.isAbsolute(relPosix) || /^[A-Za-z]:/.test(relPosix)) {
    return null;
  }
  const segments = relPosix.replaceAll("\\", "/").split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  const abs = path.resolve(rootAbs, ...segments);
  return abs !== rootAbs && isInsideDir(rootAbs, abs) ? abs : null;
}

type SnapshotRead =
  | { status: "ok"; text: string }
  | { status: "absent" }
  | { status: "unusable" };

/**
 * Read one snapshot file: absent when missing, unusable when it is a
 * symlink/non-file, over the 256 KiB cap, or binary (NUL byte). Symlinks
 * are never followed (lstat), matching the local scan rules.
 */
async function readSnapshotText(absPath: string): Promise<SnapshotRead> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(absPath);
  } catch {
    return { status: "absent" };
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > JOURNAL_SNAPSHOT_MAX_BYTES) {
    return { status: "unusable" };
  }
  try {
    const buf = await readFile(absPath);
    if (buf.length > JOURNAL_SNAPSHOT_MAX_BYTES || buf.includes(0)) {
      return { status: "unusable" };
    }
    return { status: "ok", text: buf.toString("utf8") };
  } catch {
    return { status: "absent" };
  }
}

function splitJournalLines(text: string): string[] {
  if (text === "") return [];
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const parts = normalized.split("\n");
  // A trailing newline terminates the last line; it is not an extra empty line.
  if (normalized.endsWith("\n")) parts.pop();
  return parts;
}

/**
 * Simple line diff: common prefix/suffix as `ctx`, the differing middle
 * as `del` (before) then `add` (after). Capped at 200 entries total;
 * `truncated` is set only when the full diff exceeds the cap.
 */
function computeJournalDiff(
  beforeLines: readonly string[],
  afterLines: readonly string[],
): { lines: JournalDiffLine[]; truncated: boolean; addedLines: number; removedLines: number } {
  let prefix = 0;
  const maxPrefix = Math.min(beforeLines.length, afterLines.length);
  while (prefix < maxPrefix && beforeLines[prefix] === afterLines[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const beforeMiddleEnd = beforeLines.length - suffix;
  const afterMiddleEnd = afterLines.length - suffix;
  const total =
    prefix + (beforeMiddleEnd - prefix) + (afterMiddleEnd - prefix) + suffix;
  const truncated = total > JOURNAL_DIFF_MAX_LINES;
  const lines: JournalDiffLine[] = [];
  const push = (type: JournalDiffLine["type"], text: string): void => {
    if (lines.length < JOURNAL_DIFF_MAX_LINES) lines.push({ type, text });
  };
  for (let i = 0; i < prefix; i += 1) push("ctx", beforeLines[i] ?? "");
  for (let i = prefix; i < beforeMiddleEnd; i += 1) push("del", beforeLines[i] ?? "");
  for (let i = prefix; i < afterMiddleEnd; i += 1) push("add", afterLines[i] ?? "");
  for (let i = 0; i < suffix; i += 1) {
    push("ctx", beforeLines[beforeMiddleEnd + i] ?? "");
  }
  // Real full-diff counts (not capped by the 200-line display cap).
  return {
    lines,
    truncated,
    addedLines: afterMiddleEnd - prefix,
    removedLines: beforeMiddleEnd - prefix,
  };
}

/**
 * Read one journal manifest (`before.json` / `after.json`) defensively
 * and index its `entries` by path/relPath → sha string. Same 5 MiB cap
 * as the after.json route read; symlinks/non-files/oversize/malformed
 * JSON all yield an empty map (blob enrichment then falls back to the
 * change record's own beforeSha/afterSha fields).
 */
async function readJournalEntryShas(
  runDir: string,
  fileName: string,
  side: "before" | "after",
): Promise<Map<string, string>> {
  const byPath = new Map<string, string>();
  let parsed: unknown;
  try {
    const file = path.join(runDir, fileName);
    const info = await lstat(file);
    if (info.isSymbolicLink() || !info.isFile() || info.size > JOURNAL_MANIFEST_MAX_BYTES) {
      return byPath;
    }
    const buf = await readFile(file);
    if (buf.length > JOURNAL_MANIFEST_MAX_BYTES) return byPath;
    parsed = JSON.parse(buf.toString("utf8")) as unknown;
  } catch {
    return byPath;
  }
  let entriesRaw: unknown[] = [];
  if (Array.isArray(parsed)) {
    entriesRaw = parsed;
  } else if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    const entries = (parsed as Record<string, unknown>)["entries"];
    if (Array.isArray(entries)) entriesRaw = entries;
  }
  const shaFields =
    side === "before" ? ["sha256", "beforeSha", "sha"] : ["sha256", "afterSha", "sha"];
  for (const item of entriesRaw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    let sha: string | null = null;
    for (const field of shaFields) {
      const value = entry[field];
      if (typeof value === "string" && value !== "") {
        sha = value;
        break;
      }
    }
    if (sha === null) continue;
    for (const keyField of ["path", "relPath"] as const) {
      const rawKey = entry[keyField];
      if (typeof rawKey !== "string" || rawKey === "") continue;
      byPath.set(rawKey, sha);
      byPath.set(rawKey.replaceAll("\\", "/"), sha);
    }
  }
  return byPath;
}

function entryShaForPath(
  byPath: ReadonlyMap<string, string>,
  record: Record<string, unknown>,
): string | undefined {
  for (const field of ["path", "relPath"] as const) {
    const value = record[field];
    if (typeof value !== "string" || value === "") continue;
    const hit = byPath.get(value) ?? byPath.get(value.replaceAll("\\", "/"));
    if (hit !== undefined) return hit;
  }
  return undefined;
}

type BlobSide = { status: "empty" } | { status: "sha"; sha: string } | { status: "unusable" };

/**
 * Resolve one side of a blob diff (journal semantics, CLI
 * computeChanges: added has no beforeSha, deleted has no afterSha,
 * modified has both). An explicit record field wins (null = empty
 * side; any other non-string is unusable); otherwise the manifest
 * entry for this path; otherwise the kind-implied empty side for
 * added/deleted; otherwise unusable.
 */
function resolveBlobSide(
  record: Record<string, unknown>,
  field: "beforeSha" | "afterSha",
  entrySha: string | undefined,
  impliedEmpty: boolean,
): BlobSide {
  if (field in record) {
    const raw = record[field];
    if (raw === null) return { status: "empty" };
    if (typeof raw === "string" && raw !== "") return { status: "sha", sha: raw };
    return { status: "unusable" };
  }
  if (entrySha !== undefined) return { status: "sha", sha: entrySha };
  if (impliedEmpty) return { status: "empty" };
  return { status: "unusable" };
}

/**
 * Load one journal blob by sha: strictly 64 lowercase hex chars, the
 * resolved path must stay inside `blobs/`, then the same
 * readSnapshotText discipline (lstat: no symlink follow, ≤256 KiB,
 * NUL/binary rejected).
 */
async function readBlobText(blobsDirAbs: string, sha: string): Promise<SnapshotRead> {
  if (!JOURNAL_BLOB_SHA_RE.test(sha)) return { status: "unusable" };
  const abs = path.resolve(blobsDirAbs, sha);
  if (abs === blobsDirAbs || !isInsideDir(blobsDirAbs, abs)) return { status: "unusable" };
  return readSnapshotText(abs);
}

/**
 * Enrich journal changes with line diffs. Precedence (documented
 * choice): sibling snapshot dirs `<runDir>/before/<path>` +
 * `<runDir>/after/<path>` first (pre-existing behaviour), then the
 * content-addressed blobs `blobs/<sha256>` (the real CLI journal
 * layout — it writes no snapshot dirs) indexed from before.json /
 * after.json entries plus each change's beforeSha/afterSha. Both
 * sources feed the same computeJournalDiff, so identical contents
 * give identical lines/counts. Added files diff against an empty
 * before side, deleted against an empty after side (journal
 * semantics: added = beforeSha null/absent, deleted = afterSha
 * null/absent). When neither source is usable, the change is
 * returned untouched (no `lines`/`addedLines`/`removedLines`) so the
 * pre-existing response shape is preserved exactly.
 */
async function enrichJournalChanges(runDir: string, changes: readonly unknown[]): Promise<unknown[]> {
  const beforeRoot = path.join(runDir, "before");
  const afterRoot = path.join(runDir, "after");
  const blobsDirAbs = path.join(runDir, "blobs");
  const [beforeEntryShas, afterEntryShas] = await Promise.all([
    readJournalEntryShas(runDir, "before.json", "before"),
    readJournalEntryShas(runDir, "after.json", "after"),
  ]);
  const out: unknown[] = [];
  for (const change of changes) {
    if (change === null || typeof change !== "object" || Array.isArray(change)) {
      out.push(change);
      continue;
    }
    const record = change as Record<string, unknown>;
    const rawPath =
      typeof record["path"] === "string" && record["path"] !== ""
        ? record["path"]
        : typeof record["relPath"] === "string" && record["relPath"] !== ""
          ? record["relPath"]
          : null;
    if (rawPath === null) {
      out.push(change);
      continue;
    }
    const beforeAbs = resolveInsideSnapshotRoot(beforeRoot, rawPath);
    const afterAbs = resolveInsideSnapshotRoot(afterRoot, rawPath);
    if (beforeAbs === null || afterAbs === null) {
      out.push(change);
      continue;
    }
    const kind = typeof record["kind"] === "string" ? record["kind"].toLowerCase() : "";
    const isAdded = kind === "added" || kind === "created" || kind === "create" || kind === "add";
    const isDeleted = kind === "deleted" || kind === "removed" || kind === "delete" || kind === "remove";
    let beforeText: string | null = null;
    let afterText: string | null = null;
    // 1) Snapshot dirs (pre-existing behaviour, preferred).
    if (isAdded) {
      const afterRead = await readSnapshotText(afterAbs);
      if (afterRead.status === "ok") {
        beforeText = "";
        afterText = afterRead.text;
      }
    } else if (isDeleted) {
      const beforeRead = await readSnapshotText(beforeAbs);
      if (beforeRead.status === "ok") {
        beforeText = beforeRead.text;
        afterText = "";
      }
    } else {
      const [beforeRead, afterRead] = await Promise.all([
        readSnapshotText(beforeAbs),
        readSnapshotText(afterAbs),
      ]);
      if (beforeRead.status === "ok" && afterRead.status === "ok") {
        beforeText = beforeRead.text;
        afterText = afterRead.text;
      }
    }
    // 2) Blob fallback (real CLI journal layout).
    if (beforeText === null || afterText === null) {
      const beforeSide = resolveBlobSide(
        record,
        "beforeSha",
        entryShaForPath(beforeEntryShas, record),
        isAdded,
      );
      const afterSide = resolveBlobSide(
        record,
        "afterSha",
        entryShaForPath(afterEntryShas, record),
        isDeleted,
      );
      let blobBefore: string | null = null;
      let blobAfter: string | null = null;
      if (beforeSide.status === "empty") {
        blobBefore = "";
      } else if (beforeSide.status === "sha") {
        const beforeRead = await readBlobText(blobsDirAbs, beforeSide.sha);
        if (beforeRead.status === "ok") blobBefore = beforeRead.text;
      }
      if (blobBefore !== null && afterSide.status === "empty") {
        blobAfter = "";
      } else if (blobBefore !== null && afterSide.status === "sha") {
        const afterRead = await readBlobText(blobsDirAbs, afterSide.sha);
        if (afterRead.status === "ok") blobAfter = afterRead.text;
      }
      if (blobBefore !== null && blobAfter !== null) {
        beforeText = blobBefore;
        afterText = blobAfter;
      }
    }
    if (beforeText === null || afterText === null) {
      out.push(change);
      continue;
    }
    const diff = computeJournalDiff(splitJournalLines(beforeText), splitJournalLines(afterText));
    const enriched: Record<string, unknown> = {
      ...record,
      lines: diff.lines,
      addedLines: diff.addedLines,
      removedLines: diff.removedLines,
    };
    if (diff.truncated) enriched["truncated"] = true;
    out.push(enriched);
  }
  return out;
}

function settingsThemeFromUnknown(value: unknown): SettingsTheme | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const theme = (value as Record<string, unknown>)["theme"];
  return theme === "light" || theme === "dark" ? theme : null;
}

/** Read `<dataDir>/settings.json`; missing/corrupt/invalid falls back to light. */
async function readSettingsTheme(dataDir: string): Promise<SettingsTheme> {
  try {
    const file = path.join(dataDir, SETTINGS_FILE_NAME);
    const info = await lstat(file);
    if (info.isSymbolicLink() || !info.isFile() || info.size > SETTINGS_MAX_BYTES) return "light";
    const parsed = JSON.parse(await readFile(file, "utf8")) as unknown;
    return settingsThemeFromUnknown(parsed) ?? "light";
  } catch {
    return "light";
  }
}

/** Persist settings atomically-ish: temp file in the same dir, then rename over. */
async function persistSettingsTheme(dataDir: string, theme: SettingsTheme): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const target = path.join(dataDir, SETTINGS_FILE_NAME);
  const tmp = path.join(dataDir, `${SETTINGS_FILE_NAME}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify({ theme })}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      await rename(tmp, target);
    } catch {
      // Windows can refuse rename over an existing file in some states;
      // the temp write above is complete, so unlink+rename is safe here.
      await rm(target, { force: true }).catch(() => undefined);
      await rename(tmp, target);
    }
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/* ------------------------------ server ------------------------------ */

/** Registration lifecycle shown on `/v1/status` as `device.state` (C-2 v1). */
type DeviceRegistrationState = "registered" | "unregistered" | "registration_failed";

export interface CreateLocalCoreServerOptions {
  /** Injectable task runner (tests inject a fake spawner). */
  taskRunner?: TaskRunner;
  /** Injectable chat runner (tests inject a fake harness spawner). */
  chatRunner?: ChatRunner;
  /** Injectable whole-tree kill for the default runners (tests). */
  killTreeFn?: TreeKillFn;
  /** Dev escape: allow task/chat creation while unpaired (tests). */
  allowUnpairedTasks?: boolean;
}

export function createLocalCoreServer(
  config: LocalCoreConfig,
  store: LocalConfigStore,
  options: CreateLocalCoreServerOptions = {},
): http.Server {
  const startedAt = Date.now();
  // Per-install core token (D-01/D-09): generated/loaded synchronously
  // here, before any listen, so health-ok implies the file exists and
  // the gate below can enforce it. Never logged or returned.
  const coreToken = loadCoreToken(config.dataDir);
  const taskRunner: TaskRunner =
    options.taskRunner ??
    new TaskRunner({
      sessionsDir: config.sessionsDir,
      ...(options.killTreeFn !== undefined ? { killTreeFn: options.killTreeFn } : {}),
    });
  const chatRunner: ChatRunner =
    options.chatRunner ??
    new ChatRunner({
      cwd: config.taskCwd,
      sessionsDir: config.sessionsDir,
      ...(options.killTreeFn !== undefined ? { killTreeFn: options.killTreeFn } : {}),
    });

  /**
   * Dev escape for unpaired execution (`LOCAL_CORE_ALLOW_UNPAIRED_TASKS=1`,
   * also settable via config/options). Default false: task/chat creation
   * while unpaired is refused `403 not_paired` (D-02 fail-closed).
   */
  function unpairedTasksAllowed(): boolean {
    return (
      options.allowUnpairedTasks === true ||
      config.allowUnpairedTasks === true ||
      process.env["LOCAL_CORE_ALLOW_UNPAIRED_TASKS"] === "1"
    );
  }

  // C-2 v1 device registration state (in-memory; the durable bits are
  // the keypair + device.json on disk and deviceId in config.json).
  let deviceIdentity: DeviceIdentity | null = null;
  let deviceRegistrationState: DeviceRegistrationState = "unregistered";
  let knownDeviceId: string | undefined = store.getDeviceId();

  function currentDeviceId(): string | undefined {
    return knownDeviceId ?? store.getDeviceId();
  }

  function deviceStatusBlock(): {
    state: DeviceRegistrationState;
    deviceId?: string;
    fingerprint?: string;
  } {
    const id = currentDeviceId();
    return {
      state: deviceRegistrationState,
      ...(id !== undefined ? { deviceId: id } : {}),
      // The fingerprint is of the PUBLIC key — safe to show.
      ...(deviceIdentity !== null ? { fingerprint: deviceIdentity.fingerprint } : {}),
    };
  }

  /**
   * Register this install with the cloud (C-2 v1):
   * `POST {cloud}/v1/devices/register` with the paired bearer token.
   * NEVER throws and never blocks callers semantically: any failure
   * (identity load, network, non-2xx, malformed body, persist error)
   * lands in `device.state = "registration_failed"` and is retried on
   * the next pair/startup. The private key never leaves this machine;
   * D-06 sends the public SPKI + a proof-of-possession signature,
   * and persists the returned device token (0600, never logged).
   * Pairing already succeeded
   * by the time this runs on the pair path, so a registration failure
   * cannot refuse a pairing the policy gate allowed.
   */
  async function registerDeviceWithCloud(token: string, cloudBaseUrl: string): Promise<void> {
    try {
      if (deviceIdentity === null) {
        deviceIdentity = await ensureDeviceIdentity(config.dataDir);
      }
      const name =
        hostname()
          .replace(/[^\w.\- ]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 120) || "local-core";
      // D-06 proof of possession: canonical SPKI + a signature over
      // `agentstore-device-register:<fingerprint>:<issuedAt>` made
      // with the stored private key (which never leaves this
      // machine). Throws DeviceIdentityError → registration_failed.
      const issuedAt = new Date().toISOString();
      const publicKeySpki = publicKeySpkiBase64(deviceIdentity);
      const signature = signRegisterChallenge(deviceIdentity, deviceIdentity.fingerprint, issuedAt);
      let response: Response;
      try {
        response = await fetch(`${cloudBaseUrl}/v1/devices/register`, {
          method: "POST",
          headers: {
            accept: "application/json",
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name,
            os: process.platform,
            arch: process.arch,
            coreVersion: LOCAL_CORE_VERSION,
            publicKeyFingerprint: deviceIdentity.fingerprint,
            publicKeySpki,
            issuedAt,
            signature,
          }),
          signal: AbortSignal.timeout(DEVICE_REGISTER_TIMEOUT_MS),
          redirect: "manual",
        });
      } catch {
        deviceRegistrationState = "registration_failed";
        return;
      }
      const body = await readUpstreamBodyCapped(response).catch(() => null);
      if ((response.status !== 200 && response.status !== 201) || body === null) {
        deviceRegistrationState = "registration_failed";
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString("utf8")) as unknown;
      } catch {
        deviceRegistrationState = "registration_failed";
        return;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        deviceRegistrationState = "registration_failed";
        return;
      }
      const newDeviceId = (parsed as Record<string, unknown>)["deviceId"];
      if (typeof newDeviceId !== "string" || newDeviceId.length === 0) {
        deviceRegistrationState = "registration_failed";
        return;
      }
      // D-06: on a first issuance the cloud returns the plaintext
      // device token exactly once — persist it (0600) BEFORE the
      // device-id write, since a lost token can never be re-shown
      // (later registers answer deviceToken:null). The token itself
      // is never logged.
      const issuedDeviceToken = (parsed as Record<string, unknown>)["deviceToken"];
      if (typeof issuedDeviceToken === "string" && issuedDeviceToken.length > 0) {
        await persistDeviceToken(config.dataDir, issuedDeviceToken);
      }
      deviceIdentity = await persistDeviceId(config.dataDir, newDeviceId);
      await store.setDeviceId(newDeviceId);
      knownDeviceId = newDeviceId;
      deviceRegistrationState = "registered";
    } catch {
      deviceRegistrationState = "registration_failed";
      return;
    }
  }

  // ADR-0020: when already paired, refresh the policy cache in the
  // background at startup. Fire-and-forget: no startup delay/failure,
  // and fetchDevicePolicyState never throws (belt-and-braces catch).
  // C-2 v1: also re-register this install at startup (upsert — same
  // device row, touches last-seen); similarly fire-and-forget.
  if (store.isPaired()) {
    const token = store.getToken();
    if (token !== undefined) {
      const cloudBaseUrl = effectiveCloudBaseUrl(config, store);
      void fetchDevicePolicyState(store, token, cloudBaseUrl, currentDeviceId()).catch(
        () => undefined,
      );
      void registerDeviceWithCloud(token, cloudBaseUrl).catch(() => undefined);
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      // Generic 500 only: error detail may embed URLs or upstream text,
      // and must never risk echoing the paired token. Nothing is logged
      // with request data in this path (see module header).
      if (!res.headersSent) {
        sendError(res, 500, "server_error", "Something went wrong. Please try again.");
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });

  // Shutting the HTTP server down also stops any still-running local
  // tasks (SIGTERM, then SIGKILL after the runner grace window).
  server.once("close", () => {
    taskRunner.dispose();
    chatRunner.dispose();
  });

  function effectivePort(): number {
    const address: string | AddressInfo | null = server.address();
    return address !== null && typeof address === "object" ? address.port : config.port;
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const port = effectivePort();

    // Guard 1: Host allowlist on ALL routes.
    const hostHeader = (req.headers.host ?? "").trim().toLowerCase();
    if (hostHeader !== `127.0.0.1:${port}` && hostHeader !== `localhost:${port}`) {
      sendError(res, 403, "forbidden_host", "This service only answers its loopback address.");
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendError(res, 400, "validation_error", "The request URL could not be understood.");
      return;
    }
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    // Guard 2: mutations require the core header + JSON content type.
    // (DELETE counts as a mutation: it closes a chat.) Kept ahead of
    // the token gate (defense in depth, and the pre-existing error
    // contract for header-less mutations).
    if (req.method === "POST" || req.method === "DELETE") {
      const coreHeader = req.headers["x-agentstore-core"];
      const contentType = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (coreHeader !== "1" || contentType !== "application/json") {
        sendError(
          res,
          403,
          "core_header_required",
          "Mutating requests must send header x-agentstore-core: 1 with Content-Type application/json.",
        );
        return;
      }
    }

    // Guard 3: per-install core token on every /v1/* route except
    // /v1/health (D-01/D-09). Shell assets are not /v1/* and stay open.
    if (pathname.startsWith("/v1/") && pathname !== "/v1/health") {
      const tokenHeader = req.headers["x-agentstore-core-token"];
      const candidate = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
      if (candidate === undefined || candidate === "") {
        sendError(
          res,
          401,
          "core_token_required",
          "Missing header x-agentstore-core-token. Find the Local Core token in the core-token.txt file in this machine's Local Core data folder.",
        );
        return;
      }
      if (!coreTokenMatches(candidate, coreToken)) {
        sendError(res, 403, "core_token_invalid", "The Local Core token was not accepted. Check the token and try again.");
        return;
      }
    }

    if (method === "OPTIONS" && pathname === "/v1/health") {
      res.writeHead(204, {
        ...loopbackCorsHeaders(req),
        "access-control-allow-methods": "GET",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end();
      return;
    }

    if (method === "GET" && pathname === "/v1/health") {
      sendJson(
        res,
        200,
        {
          status: "ok",
          service: "local-core",
          version: LOCAL_CORE_VERSION,
          uptimeMs: Math.max(0, Date.now() - startedAt),
        },
        loopbackCorsHeaders(req),
      );
      return;
    }

    if (method === "GET" && pathname === "/v1/status") {
      const cloudBaseUrl = effectiveCloudBaseUrl(config, store);
      const [cloudReachable, projects, sessionCount] = await Promise.all([
        probeCloudReachable(cloudBaseUrl),
        scanLocalAgents(config.agentsDirs),
        // Directory entries only (no file reads) so status stays cheap.
        countLocalSessionFiles(config.sessionsDir),
      ]);
      sendJson(res, 200, {
        version: LOCAL_CORE_VERSION,
        paired: store.isPaired(),
        unpairedTasksAllowed: unpairedTasksAllowed(),
        cloudBaseUrl,
        cloudReachable,
        localAgents: projects.length,
        policy: devicePolicyStatus(store),
        device: deviceStatusBlock(),
        sessions: { count: sessionCount },
        tasks: { running: taskRunner.runningCount() },
        chat: { active: chatRunner.activeCount() },
      });
      return;
    }

    if (method === "POST" && pathname === "/v1/pair") {
      await handlePair(req, res);
      return;
    }

    if (method === "GET" && pathname === "/v1/agents") {
      await handleAgentsProxy(req, res);
      return;
    }

    if (method === "GET" && pathname === "/v1/local-agents") {
      sendJson(res, 200, await scanLocalAgents(config.agentsDirs));
      return;
    }

    // Read-only threads view over the CLI session store (ADR-0019).
    // Like /v1/local-agents: Host allowlist + core-token guard above
    // apply (no x-agentstore-core header needed on GETs), and nothing
    // here ever writes to the store.
    if (method === "GET" && pathname === "/v1/sessions") {
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? undefined : Number(rawLimit);
      sendJson(res, 200, await listLocalSessions(config.sessionsDir, { limit }));
      return;
    }

    const sessionMatch =
      method === "GET" ? pathname.match(/^\/v1\/sessions\/([^/]+)$/) : null;
    if (sessionMatch !== null) {
      let sessionId = "";
      try {
        sessionId = decodeURIComponent(sessionMatch[1] ?? "");
      } catch {
        sendError(res, 404, "session_not_found", "No saved session with that id on this device.");
        return;
      }
      const session = await getLocalSession(config.sessionsDir, sessionId);
      if (session === null) {
        sendError(res, 404, "session_not_found", "No saved session with that id on this device.");
        return;
      }
      sendJson(res, 200, session);
      return;
    }

    // Journal read for the Changes panel: after.json written by the
    // harness journal per run. Token-gated like sessions above.
    const journalMatch =
      method === "GET" ? pathname.match(/^\/v1\/journal\/([^/]+)$/) : null;
    if (journalMatch !== null) {
      let runId = "";
      try {
        runId = decodeURIComponent(journalMatch[1] ?? "");
      } catch {
        sendError(res, 404, "journal_not_found", "No journal record for this run.");
        return;
      }
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runId)) {
        sendError(res, 404, "journal_not_found", "No journal record for this run.");
        return;
      }
      const journalPath = path.join(path.dirname(config.sessionsDir), "journal", runId, "after.json");
      try {
        const info = await stat(journalPath);
        if (!info.isFile() || info.size > 5 * 1024 * 1024) throw new Error("bad journal file");
        const parsed = JSON.parse(await readFile(journalPath, "utf8")) as Record<string, unknown>;
        const rawChanges = Array.isArray(parsed["changes"]) ? parsed["changes"] : [];
        const changes = await enrichJournalChanges(path.dirname(journalPath), rawChanges);
        sendJson(res, 200, {
          runId,
          ts: typeof parsed["ts"] === "string" ? parsed["ts"] : null,
          changes,
          protectedTouched: typeof parsed["protectedTouched"] === "number" ? parsed["protectedTouched"] : 0,
        });
      } catch {
        sendError(res, 404, "journal_not_found", "No journal record for this run.");
      }
      return;
    }

    // Settings (shell theme): reads/writes under Guard 2/3 above like
    // every other /v1/* route (POST also needs the core header).
    if (method === "GET" && pathname === "/v1/settings") {
      sendJson(res, 200, { theme: await readSettingsTheme(config.dataDir) });
      return;
    }
    if (method === "POST" && pathname === "/v1/settings") {
      await handleUpdateSettings(req, res);
      return;
    }

    // Local tasks (CLI harness on this device): creation is a guarded
    // mutation after the Host allowlist above; reads and the SSE
    // stream are GETs gated by the core-token guard above (the shell
    // streams via fetch + ReadableStream so it can send the token).
    if (method === "POST" && pathname === "/v1/tasks") {
      await handleCreateTask(req, res);
      return;
    }
    if (method === "GET" && pathname === "/v1/tasks") {
      sendJson(res, 200, { tasks: taskRunner.listTasks() });
      return;
    }
    const taskEventsMatch =
      method === "GET" ? pathname.match(/^\/v1\/tasks\/([^/]+)\/events$/) : null;
    if (taskEventsMatch !== null) {
      let taskId = "";
      try {
        taskId = decodeURIComponent(taskEventsMatch[1] ?? "");
      } catch {
        sendError(res, 404, "task_not_found", "No task with that id on this device.");
        return;
      }
      handleTaskEvents(req, res, taskId);
      return;
    }
    const taskStopMatch =
      method === "POST" ? pathname.match(/^\/v1\/tasks\/([^/]+)\/stop$/) : null;
    if (taskStopMatch !== null) {
      let taskId = "";
      try {
        taskId = decodeURIComponent(taskStopMatch[1] ?? "");
      } catch {
        sendError(res, 404, "task_not_found", "No task with that id on this device.");
        return;
      }
      await handleStopTask(req, res, taskId);
      return;
    }
    const taskDetailMatch =
      method === "GET" ? pathname.match(/^\/v1\/tasks\/([^/]+)$/) : null;
    if (taskDetailMatch !== null) {
      let taskId = "";
      try {
        taskId = decodeURIComponent(taskDetailMatch[1] ?? "");
      } catch {
        sendError(res, 404, "task_not_found", "No task with that id on this device.");
        return;
      }
      const record = taskRunner.getTask(taskId);
      if (record === undefined) {
        sendError(res, 404, "task_not_found", "No task with that id on this device.");
        return;
      }
      sendJson(res, 200, record);
      return;
    }

    // Local chat sessions (harness-server children on this device):
    // creation/messages/approve/stop/undo/close are guarded mutations
    // after the Host allowlist above; reads and the SSE stream are
    // GETs gated by the core-token guard above, streamed by the shell
    // via fetch + ReadableStream so it can send the token.
    if (method === "POST" && pathname === "/v1/chat") {
      await handleCreateChat(req, res);
      return;
    }
    if (method === "GET" && pathname === "/v1/chat") {
      sendJson(res, 200, { chats: chatRunner.listChats() });
      return;
    }
    const chatEventsMatch =
      method === "GET" ? pathname.match(/^\/v1\/chat\/([^/]+)\/events$/) : null;
    if (chatEventsMatch !== null) {
      let chatId = "";
      try {
        chatId = decodeURIComponent(chatEventsMatch[1] ?? "");
      } catch {
        sendError(res, 404, "chat_not_found", "No chat with that id on this device.");
        return;
      }
      handleChatEvents(req, res, chatId);
      return;
    }
    const chatMessageMatch =
      method === "POST" ? pathname.match(/^\/v1\/chat\/([^/]+)\/messages$/) : null;
    if (chatMessageMatch !== null) {
      let chatId = "";
      try {
        chatId = decodeURIComponent(chatMessageMatch[1] ?? "");
      } catch {
        sendError(res, 404, "chat_not_found", "No chat with that id on this device.");
        return;
      }
      await handleChatMessage(req, res, chatId);
      return;
    }
    const chatApproveMatch =
      method === "POST" ? pathname.match(/^\/v1\/chat\/([^/]+)\/approve$/) : null;
    if (chatApproveMatch !== null) {
      let chatId = "";
      try {
        chatId = decodeURIComponent(chatApproveMatch[1] ?? "");
      } catch {
        sendError(res, 404, "chat_not_found", "No chat with that id on this device.");
        return;
      }
      await handleChatApprove(req, res, chatId);
      return;
    }
    const chatStopMatch =
      method === "POST" ? pathname.match(/^\/v1\/chat\/([^/]+)\/stop$/) : null;
    if (chatStopMatch !== null) {
      let chatId = "";
      try {
        chatId = decodeURIComponent(chatStopMatch[1] ?? "");
      } catch {
        sendError(res, 404, "chat_not_found", "No chat with that id on this device.");
        return;
      }
      await handleChatStop(req, res, chatId);
      return;
    }
    const chatUndoMatch =
      method === "POST" ? pathname.match(/^\/v1\/chat\/([^/]+)\/undo$/) : null;
    if (chatUndoMatch !== null) {
      let chatId = "";
      try {
        chatId = decodeURIComponent(chatUndoMatch[1] ?? "");
      } catch {
        sendError(res, 404, "chat_not_found", "No chat with that id on this device.");
        return;
      }
      await handleChatUndo(req, res, chatId);
      return;
    }
    const chatDetailMatch =
      method === "GET" ? pathname.match(/^\/v1\/chat\/([^/]+)$/) : null;
    if (chatDetailMatch !== null) {
      let chatId = "";
      try {
        chatId = decodeURIComponent(chatDetailMatch[1] ?? "");
      } catch {
        sendError(res, 404, "chat_not_found", "No chat with that id on this device.");
        return;
      }
      const record = chatRunner.getChat(chatId);
      if (record === undefined) {
        sendError(res, 404, "chat_not_found", "No chat with that id on this device.");
        return;
      }
      sendJson(res, 200, record);
      return;
    }
    const chatDeleteMatch =
      method === "DELETE" ? pathname.match(/^\/v1\/chat\/([^/]+)$/) : null;
    if (chatDeleteMatch !== null) {
      let chatId = "";
      try {
        chatId = decodeURIComponent(chatDeleteMatch[1] ?? "");
      } catch {
        sendError(res, 404, "chat_not_found", "No chat with that id on this device.");
        return;
      }
      await handleChatClose(req, res, chatId);
      return;
    }

    if (method === "GET" && pathname === "/") {
      sendShell(res, SHELL_HTML, "text/html; charset=utf-8");
      return;
    }
    if (method === "GET" && pathname === "/app.js") {
      sendShell(res, APP_JS, "text/javascript; charset=utf-8");
      return;
    }
    if (method === "GET" && pathname === "/app.css") {
      sendShell(res, APP_CSS, "text/css; charset=utf-8");
      return;
    }

    sendError(res, 404, "not_found", "Not found.");
  }

  /**
   * Fail-closed execution gate for task/chat CREATION only (D-02;
   * pair/proxy keep the ADR-0020 addendum unreachable fall-through).
   * Paired: a fresh policy fetch in this request (or a still-fresh
   * cache when the cloud is unreachable) must say ok — kill switch →
   * 403, revoked → 403, unreachable/expired with no fresh cache →
   * 503 `policy_expired`. Unpaired: refused `403 not_paired` unless
   * the documented dev escape is on. Returns true when refused.
   */
  async function refuseExecutionIfPolicyBlocked(
    res: http.ServerResponse,
    noun: "Tasks" | "Chats",
  ): Promise<boolean> {
    const token = store.getToken();
    if (token === undefined) {
      if (unpairedTasksAllowed()) return false;
      sendError(res, 403, "not_paired", "Local Core is not paired. Pair it with a portal token first.");
      return true;
    }
    const policyState = await fetchDevicePolicyState(
      store,
      token,
      effectiveCloudBaseUrl(config, store),
      currentDeviceId(),
    );
    if (policyState === "device_revoked") {
      sendError(
        res,
        403,
        "device_revoked",
        `This device was revoked by its owner. ${noun} are refused for a revoked device.`,
      );
      return true;
    }
    if (policyState === "kill_switch") {
      sendError(
        res,
        403,
        "kill_switch_active",
        `Workspace kill switch is on. ${noun} are refused until it is turned off.`,
      );
      return true;
    }
    if (policyState === "expired" || policyState === "unreachable") {
      // "unreachable" here means the fetch threw AND no fresh cache
      // vouched (fetchDevicePolicyState returns the cached gate state
      // when fresh), so there is no current policy to execute under.
      sendError(
        res,
        503,
        "policy_expired",
        "Could not confirm the latest device policy. Reconnect to continue.",
      );
      return true;
    }
    return false;
  }

  async function handleCreateTask(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let body: Buffer;
    try {
      body = await readRequestBody(req);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendError(res, 413, "payload_too_large", "Request body is too large.");
        return;
      }
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8")) as unknown;
    } catch {
      sendError(res, 400, "validation_error", "Request body must be a JSON object.");
      return;
    }
    let validated: ReturnType<typeof validateCreateTaskInput>;
    try {
      validated = validateCreateTaskInput(parsed);
    } catch (err) {
      if (err instanceof TaskValidationError) {
        sendError(res, 400, "validation_error", err.message);
        return;
      }
      throw err;
    }

    // D-02 fail-closed execution gate (see helper): paired needs a
    // fresh policy verdict; unpaired is refused unless the dev
    // escape is on. Unlike pair/proxy, execution never falls through
    // on an unreachable cloud with no fresh cache.
    if (await refuseExecutionIfPolicyBlocked(res, "Tasks")) return;

    let record: ReturnType<TaskRunner["createTask"]>;
    try {
      record = taskRunner.createTask(validated);
    } catch (err) {
      if (err instanceof AgentEntryNotAllowedError) {
        sendError(res, 400, "entry_not_allowed", err.message);
        return;
      }
      if (err instanceof TaskValidationError) {
        sendError(res, 400, "validation_error", err.message);
        return;
      }
      if (err instanceof TaskLimitError) {
        sendError(res, 429, "task_limit", err.message);
        return;
      }
      if (err instanceof CliUnavailableError) {
        sendError(res, 503, "cli_unavailable", err.message);
        return;
      }
      throw err;
    }
    sendJson(res, 201, { taskId: record.id, status: record.status });
  }

  async function handleStopTask(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    taskId: string,
  ): Promise<void> {
    // Body is ignored (stop takes no fields) but still read under the
    // same 64 KiB cap so an oversized body is refused consistently.
    try {
      await readRequestBody(req);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendError(res, 413, "payload_too_large", "Request body is too large.");
        return;
      }
      throw err;
    }
    try {
      const record = await taskRunner.stopTask(taskId);
      sendJson(res, 200, record);
    } catch (err) {
      if (err instanceof TaskNotFoundError) {
        sendError(res, 404, "task_not_found", err.message);
        return;
      }
      throw err;
    }
  }

  function handleTaskEvents(
    _req: http.IncomingMessage,
    res: http.ServerResponse,
    taskId: string,
  ): void {
    if (taskRunner.getTask(taskId) === undefined) {
      sendError(res, 404, "task_not_found", "No task with that id on this device.");
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      connection: "keep-alive",
    });
    res.write(":ok\n\n");
    let unsubscribe: () => void = () => undefined;
    let cleanedUp = false;
    const heartbeat = setInterval(() => {
      if (res.writableEnded) return;
      try {
        res.write(": heartbeat\n\n");
      } catch {
        cleanup();
      }
    }, 15_000);
    heartbeat.unref?.();
    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearInterval(heartbeat);
      try {
        unsubscribe();
      } catch {
        // Subscriber already removed at finalization.
      }
    };
    res.on("close", cleanup);
    try {
      unsubscribe = taskRunner.subscribe(
        taskId,
        (line) => {
          if (res.writableEnded) return;
          const text = line.replace(/\r/g, "");
          const payload = text
            .split("\n")
            .map((part) => `data: ${part}`)
            .join("\n");
          try {
            res.write(`${payload}\n\n`);
          } catch {
            cleanup();
          }
        },
        () => {
          cleanup();
          if (!res.writableEnded) {
            try {
              res.end();
            } catch {
              // Socket already torn down by the client.
            }
          }
        },
      );
    } catch (err) {
      cleanup();
      if (err instanceof TaskNotFoundError && !res.headersSent) {
        sendError(res, 404, "task_not_found", err.message);
        return;
      }
      if (!res.writableEnded) res.destroy();
    }
  }

  /* --------------------------- chat handlers --------------------------- */

  /** Map ChatRunner errors to HTTP responses; false = not a runner error (rethrow). */
  function sendChatRunnerError(res: http.ServerResponse, err: unknown): boolean {
    if (err instanceof AgentEntryNotAllowedError) {
      sendError(res, 400, "entry_not_allowed", err.message);
      return true;
    }
    if (err instanceof ChatNotFoundError) {
      sendError(res, 404, "chat_not_found", err.message);
      return true;
    }
    if (err instanceof ChatValidationError) {
      sendError(res, 400, "validation_error", err.message);
      return true;
    }
    if (err instanceof ChatBusyError) {
      sendError(res, 409, "busy", err.message);
      return true;
    }
    if (err instanceof ChatLimitError) {
      sendError(res, 429, "chat_limit", err.message);
      return true;
    }
    if (err instanceof CliUnavailableError) {
      sendError(res, 503, "cli_unavailable", err.message);
      return true;
    }
    return false;
  }

  /** Read + parse a JSON body; sends 413/400 itself and returns null on refusal. */
  async function parseJsonBody(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<{ parsed: unknown } | null> {
    let body: Buffer;
    try {
      body = await readRequestBody(req);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendError(res, 413, "payload_too_large", "Request body is too large.");
        return null;
      }
      throw err;
    }
    try {
      return { parsed: JSON.parse(body.toString("utf8")) as unknown };
    } catch {
      sendError(res, 400, "validation_error", "Request body must be a JSON object.");
      return null;
    }
  }

  /** Read (and ignore) a body under the same 64 KiB cap; false when refused with 413. */
  async function readIgnoredBody(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<boolean> {
    try {
      await readRequestBody(req);
      return true;
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendError(res, 413, "payload_too_large", "Request body is too large.");
        return false;
      }
      throw err;
    }
  }

  async function handleUpdateSettings(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await parseJsonBody(req, res);
    if (body === null) return;
    const parsed = body.parsed;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendError(res, 400, "validation_error", "Request body must be a JSON object.");
      return;
    }
    const record = parsed as Record<string, unknown>;
    if (Object.keys(record).some((key) => key !== "theme")) {
      sendError(res, 400, "validation_error", "Settings must contain only the theme field.");
      return;
    }
    const theme = record["theme"];
    if (theme !== "light" && theme !== "dark") {
      sendError(res, 400, "validation_error", 'theme must be "light" or "dark".');
      return;
    }
    try {
      await persistSettingsTheme(config.dataDir, theme);
    } catch {
      sendError(res, 500, "server_error", "Settings could not be saved on this machine.");
      return;
    }
    sendJson(res, 200, { theme });
  }

  /**
   * D-02 fail-closed execution gate for chat creation, exactly like
   * task creation (shared helper above): paired needs a fresh policy
   * verdict (unreachable + no fresh cache → 503); unpaired → 403
   * `not_paired` unless the dev escape is on.
   */
  async function refuseChatIfPolicyBlocked(res: http.ServerResponse): Promise<boolean> {
    return refuseExecutionIfPolicyBlocked(res, "Chats");
  }

  async function handleCreateChat(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await parseJsonBody(req, res);
    if (body === null) return;
    let validated: ReturnType<typeof validateCreateChatInput>;
    try {
      validated = validateCreateChatInput(body.parsed);
    } catch (err) {
      if (err instanceof ChatValidationError) {
        sendError(res, 400, "validation_error", err.message);
        return;
      }
      throw err;
    }
    if (await refuseChatIfPolicyBlocked(res)) return;
    try {
      const record = chatRunner.createChat(validated);
      sendJson(res, 201, record);
    } catch (err) {
      if (sendChatRunnerError(res, err)) return;
      throw err;
    }
  }

  async function handleChatMessage(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    chatId: string,
  ): Promise<void> {
    const body = await parseJsonBody(req, res);
    if (body === null) return;
    const parsed = body.parsed;
    const text =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)["text"]
        : undefined;
    try {
      chatRunner.sendMessage(chatId, text);
      sendJson(res, 202, { accepted: true });
    } catch (err) {
      if (sendChatRunnerError(res, err)) return;
      throw err;
    }
  }

  async function handleChatApprove(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    chatId: string,
  ): Promise<void> {
    const body = await parseJsonBody(req, res);
    if (body === null) return;
    try {
      chatRunner.approve(chatId, body.parsed);
      sendJson(res, 200, { accepted: true });
    } catch (err) {
      if (sendChatRunnerError(res, err)) return;
      throw err;
    }
  }

  async function handleChatStop(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    chatId: string,
  ): Promise<void> {
    if (!(await readIgnoredBody(req, res))) return;
    try {
      const record = chatRunner.stopChat(chatId);
      sendJson(res, 200, record);
    } catch (err) {
      if (sendChatRunnerError(res, err)) return;
      throw err;
    }
  }

  async function handleChatUndo(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    chatId: string,
  ): Promise<void> {
    if (!(await readIgnoredBody(req, res))) return;
    try {
      chatRunner.undoChat(chatId);
      sendJson(res, 200, { accepted: true });
    } catch (err) {
      if (sendChatRunnerError(res, err)) return;
      throw err;
    }
  }

  async function handleChatClose(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    chatId: string,
  ): Promise<void> {
    if (!(await readIgnoredBody(req, res))) return;
    try {
      chatRunner.closeChat(chatId);
      sendJson(res, 200, { closed: true });
    } catch (err) {
      if (sendChatRunnerError(res, err)) return;
      throw err;
    }
  }

  function handleChatEvents(
    _req: http.IncomingMessage,
    res: http.ServerResponse,
    chatId: string,
  ): void {
    if (chatRunner.getChat(chatId) === undefined) {
      sendError(res, 404, "chat_not_found", "No chat with that id on this device.");
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      connection: "keep-alive",
    });
    res.write(":ok\n\n");
    let unsubscribe: () => void = () => undefined;
    let cleanedUp = false;
    const heartbeat = setInterval(() => {
      if (res.writableEnded) return;
      try {
        res.write(": heartbeat\n\n");
      } catch {
        cleanup();
      }
    }, 15_000);
    heartbeat.unref?.();
    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearInterval(heartbeat);
      try {
        unsubscribe();
      } catch {
        // Subscriber already removed at finalization.
      }
    };
    res.on("close", cleanup);
    try {
      unsubscribe = chatRunner.subscribe(
        chatId,
        (event) => {
          if (res.writableEnded) return;
          try {
            res.write(`data: ${JSON.stringify(event)}\n\n`);
          } catch {
            cleanup();
          }
        },
        () => {
          cleanup();
          if (!res.writableEnded) {
            try {
              res.end();
            } catch {
              // Socket already torn down by the client.
            }
          }
        },
      );
    } catch (err) {
      cleanup();
      if (err instanceof ChatNotFoundError && !res.headersSent) {
        sendError(res, 404, "chat_not_found", err.message);
        return;
      }
      if (!res.writableEnded) res.destroy();
    }
  }

  async function handlePair(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let body: Buffer;
    try {
      body = await readRequestBody(req);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendError(res, 413, "payload_too_large", "Request body is too large.");
        return;
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8")) as unknown;
    } catch {
      sendError(res, 400, "validation_error", "Request body must be a JSON object.");
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendError(res, 400, "validation_error", "Request body must be a JSON object.");
      return;
    }
    const record = parsed as Record<string, unknown>;

    const tokenRaw = record["token"];
    if (typeof tokenRaw !== "string" || tokenRaw.length > MAX_TOKEN_LENGTH || tokenRaw.trim().length === 0) {
      sendError(
        res,
        400,
        "validation_error",
        `token must be a non-empty string of at most ${MAX_TOKEN_LENGTH} characters.`,
      );
      return;
    }

    let normalizedCloud: string | undefined;
    const cloudRaw = record["cloudBaseUrl"];
    if (cloudRaw !== undefined) {
      if (typeof cloudRaw !== "string" || cloudRaw.trim().length === 0) {
        sendError(res, 400, "validation_error", "cloudBaseUrl must be an https URL (or http on loopback) without credentials.");
        return;
      }
      try {
        normalizedCloud = normalizeCloudBaseUrl(cloudRaw.trim());
      } catch {
        sendError(res, 400, "validation_error", "cloudBaseUrl must be an https URL (or http on loopback) without credentials.");
        return;
      }
    }

    // ADR-0020 gate, BEFORE storing anything: fetch the candidate
    // token's workspace policy from the candidate cloud. Kill switch
    // on → 403 and the token is NOT stored; cloud answered but policy
    // unusable/expired → 503 fail-closed, also not stored. Only a
    // network-level failure (cloud unreachable, no fresh cache) falls
    // through to the pre-ADR-0020 offline pairing behaviour.
    const candidateCloud = normalizedCloud ?? effectiveCloudBaseUrl(config, store);
    const policyState = await fetchDevicePolicyState(
      store,
      tokenRaw.trim(),
      candidateCloud,
      currentDeviceId(),
    );
    if (policyState === "device_revoked") {
      sendError(
        res,
        403,
        "device_revoked",
        "This device was revoked by its owner. Pairing is refused for a revoked device.",
      );
      return;
    }
    if (policyState === "kill_switch") {
      sendError(
        res,
        403,
        "kill_switch_active",
        "Workspace kill switch is on. Pairing is refused until it is turned off.",
      );
      return;
    }
    if (policyState === "expired") {
      sendError(
        res,
        503,
        "policy_expired",
        "Could not confirm the latest device policy. Reconnect and try again.",
      );
      return;
    }
    if (policyState === "unreachable") {
      // A stale cache from a previous pairing must not vouch for the
      // new token; the next agents-gate fetch re-establishes state.
      store.clearPolicyCache();
    }

    try {
      await store.pair(tokenRaw.trim(), normalizedCloud);
    } catch {
      sendError(res, 500, "server_error", "Pairing could not be saved on this machine.");
      return;
    }
    // C-2 v1: register this install now that pairing succeeded. The
    // policy gate above already refused revoked/killed/expired-
    // policy pairings, so reaching here means registration is safe
    // to attempt; its failure is recorded in device.state and never
    // un-pairs (pairing stays 200 — see registerDeviceWithCloud).
    await registerDeviceWithCloud(tokenRaw.trim(), effectiveCloudBaseUrl(config, store));
    sendJson(res, 200, { paired: true, cloudBaseUrl: effectiveCloudBaseUrl(config, store) });
  }

  async function handleAgentsProxy(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const token = store.getToken();
    if (token === undefined) {
      sendError(res, 409, "not_paired", "Local Core is not paired. Pair it with a portal token first.");
      return;
    }

    // ADR-0020 gate BEFORE proxying (409 above stays first): refresh
    // policy with the paired token. Kill switch → 403; cloud answered
    // but policy unusable/expired → 503 fail-closed; network-level
    // failure with no fresh cache → fall through to the proxy, which
    // surfaces its own 502 when the cloud is truly down.
    const policyState = await fetchDevicePolicyState(
      store,
      token,
      effectiveCloudBaseUrl(config, store),
      currentDeviceId(),
    );
    if (policyState === "device_revoked") {
      sendError(
        res,
        403,
        "device_revoked",
        "This device was revoked by its owner. Agent lists are refused for a revoked device.",
      );
      return;
    }
    if (policyState === "kill_switch") {
      sendError(
        res,
        403,
        "kill_switch_active",
        "Workspace kill switch is on. Agent lists are refused until it is turned off.",
      );
      return;
    }
    if (policyState === "expired") {
      sendError(
        res,
        503,
        "policy_expired",
        "Could not confirm the latest device policy. Reconnect to continue.",
      );
      return;
    }

    // Passthrough query string exactly as received (no re-encoding),
    // capped so an unbounded URL cannot ride through the proxy.
    const rawUrl = req.url ?? "";
    const queryIndex = rawUrl.indexOf("?");
    const queryString = queryIndex >= 0 ? rawUrl.slice(queryIndex) : "";
    if (queryString.length > QUERY_STRING_CAP_LENGTH) {
      sendError(res, 400, "validation_error", "Query string is too long.");
      return;
    }

    const cloudBaseUrl = effectiveCloudBaseUrl(config, store);
    let upstream: Response;
    try {
      upstream = await fetch(`${cloudBaseUrl}/v1/agents${queryString}`, {
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
        // Redirects are not followed: a redirect target must never
        // receive the paired token, and 3xx is passed through as-is.
        redirect: "manual",
      });
    } catch {
      sendError(res, 502, "cloud_unreachable", "Could not reach the cloud API.");
      return;
    }

    const upstreamBody = await readUpstreamBodyCapped(upstream).catch(() => null);
    if (upstreamBody === null) {
      // Either over the 1 MiB cap or the stream failed mid-body.
      sendError(res, 502, "cloud_response_too_large", "The cloud response was too large or incomplete.");
      return;
    }
    if (res.headersSent || res.writableEnded) return;
    res.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(upstreamBody);
  }

  return server;
}
