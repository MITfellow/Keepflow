/**
 * Local Core HTTP server (ADR-0017 contract v1, frozen at CP1).
 *
 * Loopback only (`127.0.0.1`), JSON APIs plus the served desktop shell.
 * Guards on ALL routes, in order:
 *   1. Host allowlist — `127.0.0.1:<port>` or `localhost:<port>` only,
 *      else 403 `forbidden_host` (DNS-rebinding guard).
 *   2. Mutations (POST) — require `x-agentstore-core: 1` AND
 *      `Content-Type: application/json`, else 403 `core_header_required`.
 *   3. JSON body cap 64 KiB on POST, else 413 `payload_too_large`.
 * No CORS headers are ever emitted. Errors are flat `{code, message}`
 * JSON with no stack traces. The paired token is used only as the
 * upstream `Authorization: Bearer …` header; it is never returned by any
 * route and never logged.
 */
import { lstat, readdir } from "node:fs/promises";
import http from "node:http";
import { hostname } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { ensureDeviceIdentity, persistDeviceId, type DeviceIdentity } from "./identity.js";

import type { LocalCoreConfig } from "./config.js";
import { normalizeCloudBaseUrl } from "./config.js";
import {
  countLocalSessionFiles,
  getLocalSession,
  listLocalSessions,
} from "./sessions.js";
import type { LocalConfigStore } from "./store.js";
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

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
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

/* ------------------------------ server ------------------------------ */

/** Registration lifecycle shown on `/v1/status` as `device.state` (C-2 v1). */
type DeviceRegistrationState = "registered" | "unregistered" | "registration_failed";

export function createLocalCoreServer(config: LocalCoreConfig, store: LocalConfigStore): http.Server {
  const startedAt = Date.now();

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
   * only its public fingerprint is sent. Pairing already succeeded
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

    // Guard 2: mutations require the core header + JSON content type.
    if (req.method === "POST") {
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

    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendError(res, 400, "validation_error", "The request URL could not be understood.");
      return;
    }
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    if (method === "GET" && pathname === "/v1/health") {
      sendJson(res, 200, {
        status: "ok",
        service: "local-core",
        version: LOCAL_CORE_VERSION,
        uptimeMs: Math.max(0, Date.now() - startedAt),
      });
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
        paired: store.isPaired(),
        cloudBaseUrl,
        cloudReachable,
        localAgents: projects.length,
        policy: devicePolicyStatus(store),
        device: deviceStatusBlock(),
        sessions: { count: sessionCount },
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
    // GETs like /v1/local-agents: Host allowlist above applies, no
    // core header needed, and nothing here ever writes to the store.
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
        sendError(res, 400, "validation_error", "cloudBaseUrl must be a valid http(s) URL without credentials.");
        return;
      }
      try {
        normalizedCloud = normalizeCloudBaseUrl(cloudRaw.trim());
      } catch {
        sendError(res, 400, "validation_error", "cloudBaseUrl must be a valid http(s) URL without credentials.");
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
