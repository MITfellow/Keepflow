/**
 * Local Core (AgentStore Desktop) availability probe.
 *
 * AgentStore Desktop today is the browser-served Local Core shell
 * (ADR-0018: desktop = the Local Core shell contract, the same engine
 * surface as the CLI harness). This probe lets the Studio playground
 * show a quiet "Open Desktop" card when the user's own machine is
 * already running the core, so the agent can also be run there as an
 * interactive chat. Copy uses the plain-language local vocabulary of
 * ADR-0021 (no portal/token jargon, no permission claims).
 *
 * Semantics (deny by default, never throws):
 * - Hostname gate: only `localhost` / `127.0.0.1` page origins probe
 *   at all. Production https origins skip entirely — a fetch from an
 *   https page to http://127.0.0.1 would be mixed content and fail
 *   anyway, and a hosted origin has no "user's machine" to probe.
 *   Server-rendered contexts (no `window`) also skip.
 * - One GET to http://127.0.0.1:4317/v1/health with an AbortController
 *   timeout (default 800 ms).
 * - Available only when the JSON body matches the frozen health
 *   contract { status: "ok", service: "local-core" } (services/
 *   local-core `GET /v1/health`); `version` is reported only when it
 *   is a non-empty string. Any network error, timeout, non-2xx
 *   response, unparsable body or mismatched shape returns
 *   { available: false }.
 * - Local Core emits no CORS headers, so a browser fetch from the
 *   portal origin may be blocked before the body is readable. That
 *   failure lands here as unavailable (render nothing), never as a
 *   guessed success.
 *
 * `fetchFn` and `hostname` are injectable so tests can drive every
 * branch with a fake fetch and no network.
 */

export const LOCAL_CORE_BASE_URL = "http://127.0.0.1:4317";
export const LOCAL_CORE_HEALTH_URL = `${LOCAL_CORE_BASE_URL}/v1/health`;

const DEFAULT_TIMEOUT_MS = 800;
const LOCAL_HOSTNAMES: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
]);

export interface LocalCoreProbeResult {
  available: boolean;
  version?: string;
}

/** Minimal structural subset of the fetch Response this probe reads. */
export interface LocalCoreFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type LocalCoreFetchFn = (
  url: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<LocalCoreFetchResponse>;

export interface ProbeLocalCoreDeps {
  /** Fetch implementation; defaults to the global `fetch`. */
  fetchFn?: LocalCoreFetchFn;
  /**
   * Page hostname override for tests. Defaults to
   * `window.location.hostname` (empty string outside the browser,
   * which fails the localhost gate).
   */
  hostname?: string;
}

function pageHostname(): string {
  return typeof window !== "undefined" ? window.location.hostname : "";
}

export async function probeLocalCore(
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  deps: ProbeLocalCoreDeps = {},
): Promise<LocalCoreProbeResult> {
  const hostname = deps.hostname ?? pageHostname();
  if (!LOCAL_HOSTNAMES.has(hostname)) {
    return { available: false };
  }

  const fetchFn =
    deps.fetchFn ??
    (typeof fetch === "function" ? (fetch as LocalCoreFetchFn) : undefined);
  if (!fetchFn) {
    return { available: false };
  }

  const limit =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, limit);

  try {
    const response = await fetchFn(LOCAL_CORE_HEALTH_URL, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!response || !response.ok) {
      return { available: false };
    }
    const body: unknown = await response.json();
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return { available: false };
    }
    const record = body as Record<string, unknown>;
    if (record["status"] !== "ok" || record["service"] !== "local-core") {
      return { available: false };
    }
    const rawVersion = record["version"];
    const version =
      typeof rawVersion === "string" && rawVersion.trim().length > 0
        ? rawVersion.trim()
        : undefined;
    return version ? { available: true, version } : { available: true };
  } catch {
    return { available: false };
  } finally {
    clearTimeout(timer);
  }
}
