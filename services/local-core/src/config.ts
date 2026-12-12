/**
 * Local Core configuration (ADR-0017 Local Core contract v1).
 *
 * All values come from validated environment variables at the process
 * boundary; nothing is read from hidden globals elsewhere in the package.
 * Defaults: port 4317, cloud API http://127.0.0.1:8080, data dir under
 * %LOCALAPPDATA% (Windows) or ~/.local/share (POSIX), agents dir ./agents.
 * The local session store home is $AGENTSTORE_HOME or ~/.agentstore —
 * the same home the CLI uses (ADR-0019), so CLI threads and the Threads
 * view below share one `<home>/sessions` directory.
 */
import { homedir } from "node:os";
import path from "node:path";

export const DEFAULT_PORT = 4317;
export const DEFAULT_CLOUD_BASE_URL = "http://127.0.0.1:8080";

export interface LocalCoreConfig {
  port: number;
  cloudBaseUrl: string;
  dataDir: string;
  agentsDirs: string[];
  /** CLI session store dir (`<AGENTSTORE_HOME>/sessions`); read-only here. */
  sessionsDir: string;
  /**
   * Dev escape hatch (`LOCAL_CORE_ALLOW_UNPAIRED_TASKS=1`): allow local
   * task/chat creation while unpaired (no cloud token to consult the
   * device policy with). Production default is false — execution fails
   * closed with `403 not_paired`. Optional so manually constructed
   * configs (tests) keep compiling; the server also honors the env var
   * directly for configs built by hand.
   */
  allowUnpairedTasks?: boolean;
  /**
   * Default working directory for spawned CLI tasks/chats
   * (`$LOCAL_CORE_TASK_CWD`), when configured. Optional so manually
   * constructed configs (tests) keep compiling; undefined means the
   * process cwd at spawn time.
   */
  taskCwd?: string;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

const CLOUD_URL_ERROR =
  "cloud base URL must be https, or http on loopback (127.0.0.1/localhost/[::1]), without credentials";

/**
 * Validate and normalize a cloud base URL: must be https, or http on a
 * loopback host (127.0.0.1, localhost, [::1]) — the paired bearer token
 * rides in the Authorization header, so cleartext http to a non-loopback
 * host is refused (security review D-10). Must carry no embedded
 * credentials; trailing slashes are stripped. A path prefix (e.g. /api)
 * is preserved. Throws a generic Error (no user input echoed beyond what
 * the caller already knows) on invalid input.
 */
export function normalizeCloudBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(CLOUD_URL_ERROR);
  }
  const loopbackHost = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const isLoopback =
    loopbackHost === "127.0.0.1" || loopbackHost === "localhost" || loopbackHost === "::1";
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.hostname.length === 0
  ) {
    throw new Error(CLOUD_URL_ERROR);
  }
  // Search/hash have no meaning on a base URL and would corrupt joins.
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

/**
 * Sessions directory for the CLI's local JSONL store (ADR-0019):
 * `$AGENTSTORE_HOME/sessions` when AGENTSTORE_HOME is set, else
 * `~/.agentstore/sessions` — mirroring the CLI's `resolveSessionHome`
 * semantics so both sides read the same files by default.
 */
export function resolveSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = nonEmpty(env["AGENTSTORE_HOME"]);
  return home !== undefined
    ? path.join(path.resolve(home), "sessions")
    : path.join(homedir(), ".agentstore", "sessions");
}

function defaultDataDir(env: NodeJS.ProcessEnv): string {
  if (process.platform === "win32") {
    const localAppData = nonEmpty(env["LOCALAPPDATA"]);
    return localAppData !== undefined
      ? path.join(localAppData, "AgentStore", "local-core")
      : path.join(homedir(), "AppData", "Local", "AgentStore", "local-core");
  }
  return path.join(homedir(), ".local", "share", "agentstore-local-core");
}

function parsePort(raw: string | undefined): number {
  const text = nonEmpty(raw);
  if (text === undefined) return DEFAULT_PORT;
  if (!/^[0-9]+$/.test(text)) {
    throw new Error("LOCAL_CORE_PORT must be an integer between 1 and 65535");
  }
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("LOCAL_CORE_PORT must be an integer between 1 and 65535");
  }
  return port;
}

function parseAgentsDirs(raw: string | undefined): string[] {
  const text = nonEmpty(raw);
  if (text === undefined) return [path.resolve("./agents")];
  // path.delimiter is ";" on Windows and ":" on POSIX (ADR-0017).
  const dirs = text
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => path.resolve(entry));
  return dirs.length > 0 ? dirs : [path.resolve("./agents")];
}

/** Parse and validate Local Core config from the environment. Throws on invalid values. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): LocalCoreConfig {
  const cloudRaw = nonEmpty(env["LOCAL_CORE_CLOUD_URL"]) ?? DEFAULT_CLOUD_BASE_URL;
  const taskCwdRaw = nonEmpty(env["LOCAL_CORE_TASK_CWD"]);
  return {
    port: parsePort(env["LOCAL_CORE_PORT"]),
    cloudBaseUrl: normalizeCloudBaseUrl(cloudRaw),
    dataDir: path.resolve(nonEmpty(env["LOCAL_CORE_DATA_DIR"]) ?? defaultDataDir(env)),
    agentsDirs: parseAgentsDirs(env["LOCAL_CORE_AGENTS_DIRS"]),
    sessionsDir: resolveSessionsDir(env),
    allowUnpairedTasks: env["LOCAL_CORE_ALLOW_UNPAIRED_TASKS"] === "1",
    taskCwd: taskCwdRaw !== undefined ? path.resolve(taskCwdRaw) : undefined,
  };
}
