/**
 * Local Core companion client (ADR-0017, Local Core contract v1):
 * `agentstore local status|pair` probes/pairs the loopback daemon at
 * `LOCAL_CORE_URL` (default http://127.0.0.1:4317). The portal token is
 * read from a caller-named environment variable, sent only to the core
 * `/v1/pair` body, and never printed, logged, or included in errors.
 *
 * `agentstore local token` (explicit user request only) prints the
 * per-install core token FILE content (`core-token.txt` in the core
 * data dir) to stdout — that token is the credential, so the verb
 * exists for the operator who asked for it and its help warns it must
 * never be shared or committed.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
export const DEFAULT_LOCAL_CORE_URL = "http://127.0.0.1:4317";
export const DEFAULT_CLOUD_API_URL = "http://127.0.0.1:8080";
export const LOCAL_CORE_START_COMMAND = "pnpm --filter @agentstore/local-core build && pnpm --filter @agentstore/local-core start";
export const LOCAL_CORE_NOT_RUNNING_LINE = `Local Core: not running — start it with: ${LOCAL_CORE_START_COMMAND}`;

export type LocalFetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface LocalCoreHealth {
  status?: string;
  service?: string;
  version?: string;
  uptimeMs?: number;
  [key: string]: unknown;
}

/** ADR-0020 device-policy block on `/v1/status` (absent on pre-ADR-0020 cores). */
export interface LocalCorePolicyStatus {
  state?: string;
  fetchedAt?: string | null;
  expiresAt?: string | null;
  /** C-2 v1 pass-through when the cloud sent one: active | revoked | unknown. */
  deviceStatus?: string;
  [key: string]: unknown;
}

/** C-2 v1 device registration block on `/v1/status` (absent on pre-C-2 cores). */
export interface LocalCoreDeviceStatus {
  state?: string;
  deviceId?: string;
  fingerprint?: string;
  [key: string]: unknown;
}

export interface LocalCoreStatus {
  paired?: boolean;
  cloudBaseUrl?: string | null;
  cloudReachable?: boolean;
  localAgents?: number | unknown[] | { count?: number; [key: string]: unknown };
  policy?: LocalCorePolicyStatus;
  device?: LocalCoreDeviceStatus;
  [key: string]: unknown;
}

function nonEmptyTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

/** `LOCAL_CORE_URL` ?? default, trailing slashes removed. */
export function resolveLocalCoreUrl(env: Record<string, string | undefined>): string {
  return stripTrailingSlashes(nonEmptyTrimmed(env["LOCAL_CORE_URL"]) ?? DEFAULT_LOCAL_CORE_URL);
}

/** `AGENTSTORE_API_URL` ?? default cloud API URL, trailing slashes removed. */
export function resolveCloudApiUrl(env: Record<string, string | undefined>): string {
  return stripTrailingSlashes(nonEmptyTrimmed(env["AGENTSTORE_API_URL"]) ?? DEFAULT_CLOUD_API_URL);
}

/** Per-install core token filename inside the Local Core data dir. */
export const CORE_TOKEN_FILENAME = "core-token.txt";

/**
 * Local Core data dir, mirroring `services/local-core/src/config.ts`
 * (`defaultDataDir` + `LOCAL_CORE_DATA_DIR`): env override wins
 * (resolved); Windows uses %LOCALAPPDATA%/AgentStore/local-core with a
 * homedir AppData fallback; Linux/other POSIX uses
 * ~/.local/share/agentstore-local-core.
 *
 * Note (flagged discrepancy): config.ts has no darwin branch — it
 * falls through to the POSIX ~/.local/share path on macOS too — while
 * the CLI spec for this verb lists the conventional macOS location
 * ~/Library/Application Support/AgentStore/local-core. The spec list
 * is implemented here; reconcile config.ts if the core token must
 * agree on darwin.
 */
export function resolveCoreDataDir(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = nonEmptyTrimmed(env["LOCAL_CORE_DATA_DIR"]);
  if (override !== undefined) return path.resolve(override);
  if (platform === "win32") {
    const localAppData = nonEmptyTrimmed(env["LOCALAPPDATA"]);
    return localAppData !== undefined
      ? path.join(localAppData, "AgentStore", "local-core")
      : path.join(homedir(), "AppData", "Local", "AgentStore", "local-core");
  }
  if (platform === "darwin") {
    return path.join(homedir(), "Library", "Application Support", "AgentStore", "local-core");
  }
  return path.join(homedir(), ".local", "share", "agentstore-local-core");
}

/** Core token file path (`<dataDir>/core-token.txt`); see resolveCoreDataDir. */
export function resolveCoreTokenFilePath(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return path.join(resolveCoreDataDir(env, platform), CORE_TOKEN_FILENAME);
}

/** Alias for resolveCoreTokenFilePath. */
export const coreTokenFilePath = resolveCoreTokenFilePath;

/**
 * `x-agentstore-core-token` header from the on-disk per-install token
 * when present (post-D-01 cores gate every /v1 route except health).
 * Missing/unreadable file → no header (older cores still work).
 */
function readCoreTokenHeader(env: Record<string, string | undefined>): Record<string, string> {
  try {
    const token = readFileSync(resolveCoreTokenFilePath(env), "utf8").trim();
    return token ? { "x-agentstore-core-token": token } : {};
  } catch {
    return {};
  }
}

const defaultFetch: LocalFetchFn = (url, init) => fetch(url, init);

function redactToken(text: string, token: string): string {
  return token.length > 0 ? text.split(token).join("[REDACTED]") : text;
}

/** Parse a response body as JSON without throwing (null when not JSON). */
export async function parseJsonBody(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => "");
  if (text.length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Best-effort `{code, message}` extraction from a core/API error body. */
export function extractErrorDetail(payload: unknown, httpStatus: number, token?: string): { code: string; message: string } {
  const record = asRecord(payload);
  const nested = asRecord(record["error"]);
  const codeRaw = typeof record["code"] === "string" ? record["code"]
    : typeof nested["code"] === "string" ? nested["code"]
    : `http_${httpStatus}`;
  const messageRaw = typeof record["message"] === "string" ? record["message"]
    : typeof nested["message"] === "string" ? nested["message"]
    : typeof record["detail"] === "string" ? record["detail"]
    : typeof nested["detail"] === "string" ? nested["detail"]
    : typeof record["error"] === "string" ? record["error"]
    : `request failed with HTTP ${httpStatus}`;
  return {
    code: codeRaw,
    message: token !== undefined ? redactToken(messageRaw, token) : messageRaw,
  };
}

export type LocalCoreHealthProbe =
  | { running: true; health: LocalCoreHealth }
  | { running: false };

/** GET /v1/health with a 2 s timeout; any transport failure means not running. */
export async function probeLocalCoreHealth(
  env: Record<string, string | undefined>,
  fetchFn?: LocalFetchFn,
): Promise<LocalCoreHealthProbe> {
  const base = resolveLocalCoreUrl(env);
  const doFetch = fetchFn ?? defaultFetch;
  let response: Response;
  try {
    response = await doFetch(`${base}/v1/health`, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    return { running: false };
  }
  if (!response.ok) {
    // Something answered, but it is not a healthy Local Core.
    await parseJsonBody(response);
    return { running: false };
  }
  const payload = await parseJsonBody(response);
  return { running: true, health: asRecord(payload) as LocalCoreHealth };
}

export type LocalCoreProbe =
  | { kind: "running"; health: LocalCoreHealth; status: LocalCoreStatus }
  | { kind: "not_running" }
  | { kind: "error"; message: string };

/** GET /v1/health then GET /v1/status (2 s each), per ADR-0017. */
export async function probeLocalCore(
  env: Record<string, string | undefined>,
  fetchFn?: LocalFetchFn,
): Promise<LocalCoreProbe> {
  const healthProbe = await probeLocalCoreHealth(env, fetchFn);
  if (!healthProbe.running) return { kind: "not_running" };
  const base = resolveLocalCoreUrl(env);
  const doFetch = fetchFn ?? defaultFetch;
  let response: Response;
  try {
    response = await doFetch(`${base}/v1/status`, {
      method: "GET",
      headers: { accept: "application/json", ...readCoreTokenHeader(env) },
      signal: AbortSignal.timeout(2000),
    });
  } catch (err) {
    return {
      kind: "error",
      message: `Local Core at ${base} answered /v1/health but /v1/status failed (${err instanceof Error ? err.message : String(err)})`,
    };
  }
  const payload = await parseJsonBody(response);
  if (!response.ok) {
    const detail = extractErrorDetail(payload, response.status);
    return { kind: "error", message: `${detail.code}: ${detail.message} (HTTP ${response.status})` };
  }
  return { kind: "running", health: healthProbe.health, status: asRecord(payload) as LocalCoreStatus };
}

/** Local-agent count from a status payload (number, array, or `{count}`). */
export function localAgentsCount(status: LocalCoreStatus): number {
  const value = status.localAgents;
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.floor(value));
  if (Array.isArray(value)) return value.length;
  if (value !== null && typeof value === "object") {
    const count = (value as { count?: unknown }).count;
    if (typeof count === "number" && Number.isFinite(count)) return Math.max(0, Math.floor(count));
  }
  return 0;
}

function versionLabel(health: LocalCoreHealth): string {
  const raw = typeof health.version === "string" && health.version.length > 0 ? health.version : "unknown";
  return raw.replace(/^v(?=\d)/, "");
}

function uptimeSeconds(health: LocalCoreHealth): number {
  if (typeof health.uptimeMs === "number" && Number.isFinite(health.uptimeMs)) {
    return Math.max(0, Math.floor(health.uptimeMs / 1000));
  }
  const seconds = (health as Record<string, unknown>)["uptimeSeconds"];
  if (typeof seconds === "number" && Number.isFinite(seconds)) return Math.max(0, Math.floor(seconds));
  return 0;
}

/**
 * The human `local status` lines (ADR-0017 wording). ADR-0020 adds a
 * fifth `Policy: <state>` line ONLY when the core reports a policy
 * block (old cores omit it — back-compatible); C-2 v1 adds a
 * `Device: <deviceId8> (<state>)` line ONLY when the payload carries
 * a device block. `--json` output is the raw status payload either
 * way and needs no change here.
 */
export function formatLocalStatusHuman(health: LocalCoreHealth, status: LocalCoreStatus): string[] {
  const cloudBaseUrl = typeof status.cloudBaseUrl === "string" && status.cloudBaseUrl.length > 0
    ? status.cloudBaseUrl
    : "not configured";
  const lines = [
    `Local Core: running (v${versionLabel(health)} uptime ${uptimeSeconds(health)}s)`,
    `Paired: ${status.paired === true ? "yes" : "no"}`,
    `Cloud: ${cloudBaseUrl} (${status.cloudReachable === true ? "reachable" : "unreachable"})`,
    `Local agents: ${localAgentsCount(status)}`,
  ];
  const policy = status.policy;
  if (
    policy !== null &&
    typeof policy === "object" &&
    !Array.isArray(policy) &&
    typeof policy.state === "string" &&
    policy.state.length > 0
  ) {
    lines.push(`Policy: ${policy.state}`);
  }
  const device = status.device;
  if (
    device !== null &&
    typeof device === "object" &&
    !Array.isArray(device) &&
    typeof device.state === "string" &&
    device.state.length > 0
  ) {
    const deviceId8 =
      typeof device.deviceId === "string" && device.deviceId.length > 0
        ? device.deviceId.slice(0, 8)
        : "unknown";
    lines.push(`Device: ${deviceId8} (${device.state})`);
  }
  return lines;
}

export type LocalPairResult =
  | { kind: "paired"; cloudBaseUrl: string }
  | { kind: "not_running" }
  | { kind: "http_error"; status: number; code: string; message: string };

/**
 * POST /v1/pair `{token, cloudBaseUrl?}` with the `x-agentstore-core: 1`
 * guard header and a 5 s timeout. The token goes only in the request body.
 */
export async function pairLocalCore(options: {
  env: Record<string, string | undefined>;
  token: string;
  cloudBaseUrl?: string;
  fetchFn?: LocalFetchFn;
}): Promise<LocalPairResult> {
  const base = resolveLocalCoreUrl(options.env);
  const doFetch = options.fetchFn ?? defaultFetch;
  const body: Record<string, string> = { token: options.token };
  const cloudBaseUrl = nonEmptyTrimmed(options.cloudBaseUrl);
  if (cloudBaseUrl !== undefined) body["cloudBaseUrl"] = cloudBaseUrl;
  let response: Response;
  try {
    response = await doFetch(`${base}/v1/pair`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-agentstore-core": "1",
        ...readCoreTokenHeader(options.env),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    return { kind: "not_running" };
  }
  const payload = await parseJsonBody(response);
  if (!response.ok) {
    const detail = extractErrorDetail(payload, response.status, options.token);
    return { kind: "http_error", status: response.status, code: detail.code, message: detail.message };
  }
  const record = asRecord(payload);
  const resolved = typeof record["cloudBaseUrl"] === "string" && record["cloudBaseUrl"].length > 0
    ? (record["cloudBaseUrl"] as string)
    : (cloudBaseUrl ?? "");
  return { kind: "paired", cloudBaseUrl: resolved };
}
