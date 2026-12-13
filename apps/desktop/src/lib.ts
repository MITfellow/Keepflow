/**
 * Pure helpers for the AgentStore Desktop shell (v1).
 *
 * Everything here is deterministic and Electron-free so the unit tests
 * can import it under plain Node. The Electron main process
 * (`main.ts`) consumes these helpers; nothing in this file may import
 * `electron`, spawn processes, or read the filesystem directly —
 * filesystem existence is injected as a predicate by the caller.
 */
import path from "node:path";

/** Loopback health route served by Local Core (`GET /v1/health`). */
export const CORE_HEALTH_PATH = "/v1/health";

/** Default Local Core loopback port (mirrors services/local-core config). */
export const DEFAULT_CORE_PORT = 4317;

/** Desktop env override: full loopback base URL of an existing core. */
export const DESKTOP_CORE_URL_ENV = "AGENTSTORE_DESKTOP_CORE_URL";

/** Desktop env flag: `"1"` enables the DevTools menu item. */
export const DESKTOP_DEVTOOLS_ENV = "AGENTSTORE_DESKTOP_DEVTOOLS";

/** Local Core env knobs honoured when resolving/spawning the core. */
export const CORE_PORT_ENV = "LOCAL_CORE_PORT";
export const CORE_DATA_DIR_ENV = "LOCAL_CORE_DATA_DIR";
export const CORE_CLOUD_URL_ENV = "LOCAL_CORE_CLOUD_URL";

export type FileExistsFn = (filePath: string) => boolean;

export interface CoreTarget {
  ok: true;
  /** Normalized loopback origin, e.g. `http://127.0.0.1:4317`. */
  coreUrl: string;
  port: number;
  healthUrl: string;
}

export interface CoreTargetFailure {
  ok: false;
  reason: string;
}

export type CoreTargetResolution = CoreTarget | CoreTargetFailure;

export interface CoreSpawnPlan {
  ok: true;
  kind: "spawn";
  /** Always `node` (resolved from PATH by the OS at spawn time). */
  command: string;
  /** `[entryPath]` — the built Local Core entrypoint. */
  args: string[];
  entryPath: string;
  /** Repo root; used as the child working directory. */
  cwd: string;
  port: number;
  coreUrl: string;
  healthUrl: string;
  /** Env additions for the child (the caller merges with its own env). */
  env: { LOCAL_CORE_PORT: string };
}

export interface CoreSpawnFailure {
  ok: false;
  reason: string;
  /** The resolved entrypoint that was looked for, when known. */
  entryPath?: string;
  coreUrl?: string;
}

export type CoreSpawnResolution = CoreSpawnPlan | CoreSpawnFailure;

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

/** Strict port parse: decimal integer in 1..65535, else undefined. */
export function parseCorePort(raw: string | undefined): number | undefined {
  const text = nonEmpty(raw);
  if (text === undefined || !/^[0-9]+$/.test(text)) return undefined;
  const port = Number(text);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost";
}

/**
 * Validate and normalize a loopback core base URL: must be `http:`,
 * loopback host only (`127.0.0.1`/`localhost`), no embedded
 * credentials, no query/hash, no path beyond `/`. Returns the bare
 * origin plus its port. Generic failure reasons: the caller's own
 * input is the only thing echoed back, and only in tests/logs the
 * caller controls.
 */
export function normalizeLoopbackCoreUrl(
  raw: string,
): { ok: true; coreUrl: string; port: number } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "core URL is not a valid URL" };
  }
  if (url.protocol !== "http:") {
    return { ok: false, reason: "core URL must use http:// (Local Core is loopback HTTP)" };
  }
  if (!isLoopbackHostname(url.hostname)) {
    return { ok: false, reason: "core URL must point at 127.0.0.1 or localhost" };
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return { ok: false, reason: "core URL must not contain credentials" };
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    return { ok: false, reason: "core URL must not contain a query string or fragment" };
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    return { ok: false, reason: "core URL must be an origin (no path prefix)" };
  }
  const port = url.port.length > 0 ? Number(url.port) : 80;
  return { ok: true, coreUrl: url.origin, port };
}

/** Health URL for a core origin (trailing slashes never duplicate). */
export function buildHealthUrl(coreUrl: string): string {
  const origin = new URL(coreUrl).origin;
  return `${origin}${CORE_HEALTH_PATH}`;
}

/**
 * Resolve which core the shell should talk to:
 * 1. `AGENTSTORE_DESKTOP_CORE_URL` (validated loopback origin) wins;
 * 2. else `LOCAL_CORE_PORT` (validated 1..65535) on 127.0.0.1;
 * 3. else the Local Core default port 4317.
 * Invalid values fail closed with a typed reason instead of guessing.
 */
export function resolveCoreTarget(
  env: Readonly<Record<string, string | undefined>>,
): CoreTargetResolution {
  const overrideRaw = nonEmpty(env[DESKTOP_CORE_URL_ENV]);
  if (overrideRaw !== undefined) {
    const normalized = normalizeLoopbackCoreUrl(overrideRaw);
    if (!normalized.ok) {
      return {
        ok: false,
        reason: `${DESKTOP_CORE_URL_ENV} is invalid: ${normalized.reason}`,
      };
    }
    return {
      ok: true,
      coreUrl: normalized.coreUrl,
      port: normalized.port,
      healthUrl: buildHealthUrl(normalized.coreUrl),
    };
  }

  const portRaw = env[CORE_PORT_ENV];
  if (nonEmpty(portRaw) !== undefined) {
    const port = parseCorePort(portRaw);
    if (port === undefined) {
      return {
        ok: false,
        reason: `${CORE_PORT_ENV} must be an integer between 1 and 65535`,
      };
    }
    const coreUrl = `http://127.0.0.1:${port}`;
    return { ok: true, coreUrl, port, healthUrl: buildHealthUrl(coreUrl) };
  }

  const coreUrl = `http://127.0.0.1:${DEFAULT_CORE_PORT}`;
  return {
    ok: true,
    coreUrl,
    port: DEFAULT_CORE_PORT,
    healthUrl: buildHealthUrl(coreUrl),
  };
}

/** Repo-relative built Local Core entrypoint (dev-repo layout). */
export function coreEntryRelativePath(): string {
  return path.join("services", "local-core", "dist", "index.js");
}

/**
 * Resolve the spawn plan for a Local Core the shell must start itself.
 * Dev-repo layout only (v1): the entrypoint is
 * `<repo>/services/local-core/dist/index.js`, i.e. two levels above
 * `apps/desktop`. The caller supplies `desktopDir` (the package root,
 * not `src/` or `dist/`) and an existence predicate. A missing build
 * is a typed failure, never a guess at an alternative path.
 */
export function resolveCoreSpawn(input: {
  desktopDir: string;
  env?: Readonly<Record<string, string | undefined>>;
  fileExists: FileExistsFn;
}): CoreSpawnResolution {
  const env = input.env ?? {};
  const target = resolveCoreTarget(env);
  if (!target.ok) {
    return { ok: false, reason: target.reason };
  }
  const repoRoot = path.resolve(input.desktopDir, "..", "..");
  const entryPath = path.join(repoRoot, coreEntryRelativePath());
  if (!input.fileExists(entryPath)) {
    return {
      ok: false,
      reason:
        `Local Core build not found at ${entryPath}. ` +
        "Build it first: pnpm --filter @agentstore/local-core build",
      entryPath,
      coreUrl: target.coreUrl,
    };
  }
  return {
    ok: true,
    kind: "spawn",
    command: "node",
    args: [entryPath],
    entryPath,
    cwd: repoRoot,
    port: target.port,
    coreUrl: target.coreUrl,
    healthUrl: target.healthUrl,
    env: { LOCAL_CORE_PORT: String(target.port) },
  };
}

/**
 * Window/tray icon candidates, in preference order: a bundled desktop
 * asset first, then the existing web app logo (512x464 PNG, reused
 * as-is for v1). Returns the first candidate that exists, else null.
 */
export function iconCandidatePaths(desktopDir: string): string[] {
  const repoRoot = path.resolve(desktopDir, "..", "..");
  return [
    path.join(desktopDir, "assets", "icon.png"),
    path.join(repoRoot, "apps", "web", "public", "logo.png"),
    path.join(repoRoot, "apps", "web", "src", "app", "icon.png"),
  ];
}

export function resolveIconPath(input: {
  desktopDir: string;
  fileExists: FileExistsFn;
}): string | null {
  for (const candidate of iconCandidatePaths(input.desktopDir)) {
    if (input.fileExists(candidate)) return candidate;
  }
  return null;
}

/** DevTools menu item is present only when explicitly opted in. */
export function shouldEnableDevTools(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return env[DESKTOP_DEVTOOLS_ENV] === "1";
}

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/**
 * Navigation allowlist for the shell window: only the exact Local
 * Core origin may load in-window. `about:blank` is allowed (Chromium's
 * initial empty document; it carries no content and no origin).
 * Everything else — other hosts, other ports, `file:`, credentialed
 * URLs (including the `http://127.0.0.1@evil.example` userinfo trick,
 * which the URL parser correctly resolves to host `evil.example`) —
 * is denied. Denied `https:` URLs are handled by the caller via
 * {@link isExternalHttpsUrl} (system browser), never in-window.
 */
export function isAllowedNavigation(urlString: string, coreOrigin: string): boolean {
  if (urlString === "about:blank") return true;
  const candidate = parseUrl(urlString);
  const core = parseUrl(coreOrigin);
  if (candidate === null || core === null) return false;
  if (candidate.username.length > 0 || candidate.password.length > 0) return false;
  if (core.origin === "null") return false;
  return candidate.origin === core.origin;
}

/**
 * Only credential-free `https:` URLs may be handed to the OS browser.
 * `http:` (including loopback lookalikes), `file:`, custom schemes,
 * and credentialed URLs are refused silently by the caller.
 */
export function isExternalHttpsUrl(urlString: string): boolean {
  const candidate = parseUrl(urlString);
  if (candidate === null) return false;
  if (candidate.protocol !== "https:") return false;
  if (candidate.hostname.length === 0) return false;
  if (candidate.username.length > 0 || candidate.password.length > 0) return false;
  return true;
}

/** Menu/IPC actions the main process may send to the served page. */
export const MENU_ACTIONS = ["new-chat", "focus-composer"] as const;

export type DesktopAction = (typeof MENU_ACTIONS)[number];

/** Runtime guard for untrusted IPC payloads (used by main and mirrored in preload). */
export function isDesktopAction(value: unknown): value is DesktopAction {
  return typeof value === "string" && MENU_ACTIONS.some((action) => action === value);
}

export interface SavedWindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

export interface WindowBoundsDefaults {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
}

export interface ResolvedWindowBounds extends WindowBoundsDefaults {
  x?: number;
  y?: number;
}

/** Default window size/minimums used when no valid saved state exists. */
export const DEFAULT_WINDOW_BOUNDS: WindowBoundsDefaults = {
  width: 1280,
  height: 820,
  minWidth: 900,
  minHeight: 600,
};

const SAVED_WIDTH_MIN = 400;
const SAVED_WIDTH_MAX = 3840;
const SAVED_HEIGHT_MIN = 300;
const SAVED_HEIGHT_MAX = 2160;
const SAVED_COORDINATE_MIN = -10000;
const SAVED_COORDINATE_MAX = 10000;

function clampFinite(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function savedCoordinate(value: unknown): number | undefined {
  const coordinate = finiteNumber(value);
  if (coordinate === undefined) return undefined;
  return coordinate >= SAVED_COORDINATE_MIN && coordinate <= SAVED_COORDINATE_MAX
    ? coordinate
    : undefined;
}

/**
 * Parse a saved `window-state.json` payload tolerantly. Unparseable or
 * non-object JSON, and missing/non-finite/non-number `width`/`height`,
 * yield `null`. Width/height are clamped to
 * `[400..3840]`/`[300..2160]`; `x`/`y` are kept only when finite and
 * within `[-10000..10000]`, otherwise that field is dropped (the size
 * is still usable). Unknown fields are ignored.
 */
export function parseSavedWindowState(
  raw: string | null | undefined,
): SavedWindowState | null {
  if (raw === null || raw === undefined || raw.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const width = finiteNumber(record["width"]);
  const height = finiteNumber(record["height"]);
  if (width === undefined || height === undefined) return null;
  const state: SavedWindowState = {
    width: clampFinite(width, SAVED_WIDTH_MIN, SAVED_WIDTH_MAX),
    height: clampFinite(height, SAVED_HEIGHT_MIN, SAVED_HEIGHT_MAX),
  };
  const x = savedCoordinate(record["x"]);
  if (x !== undefined) state.x = x;
  const y = savedCoordinate(record["y"]);
  if (y !== undefined) state.y = y;
  return state;
}

/**
 * Resolve the bounds for a new window: saved size/position (re-clamped
 * defensively, so callers may pass an unparsed object) when valid,
 * otherwise `defaults`. `minWidth`/`minHeight` always come from
 * `defaults`; Electron enforces them against the saved size.
 */
export function resolveInitialBounds(
  saved: SavedWindowState | null,
  defaults: WindowBoundsDefaults = DEFAULT_WINDOW_BOUNDS,
): ResolvedWindowBounds {
  if (saved === null) {
    return {
      width: defaults.width,
      height: defaults.height,
      minWidth: defaults.minWidth,
      minHeight: defaults.minHeight,
    };
  }
  const width = finiteNumber(saved.width);
  const height = finiteNumber(saved.height);
  const bounds: ResolvedWindowBounds = {
    width:
      width === undefined
        ? defaults.width
        : clampFinite(width, SAVED_WIDTH_MIN, SAVED_WIDTH_MAX),
    height:
      height === undefined
        ? defaults.height
        : clampFinite(height, SAVED_HEIGHT_MIN, SAVED_HEIGHT_MAX),
    minWidth: defaults.minWidth,
    minHeight: defaults.minHeight,
  };
  const x = savedCoordinate(saved.x);
  if (x !== undefined) bounds.x = x;
  const y = savedCoordinate(saved.y);
  if (y !== undefined) bounds.y = y;
  return bounds;
}

/** Per-install core token filename inside the Local Core data dir. */
export const CORE_TOKEN_FILENAME = "core-token.txt";

/** `additionalArguments` prefix carrying the core token main → preload. */
export const CORE_TOKEN_ARGUMENT = "--agentstore-core-token=";

/**
 * Local Core data dir, mirroring `services/local-core/src/config.ts`
 * `defaultDataDir` exactly (including NO darwin Library branch — macOS
 * cores use ~/.local/share too): env override wins (resolved); Windows
 * uses %LOCALAPPDATA%/AgentStore/local-core with homedir fallback.
 */
export function resolveCoreDataDir(
  env: Record<string, string | undefined>,
  platform: string,
  homeDir: string,
): string {
  const override = env[CORE_DATA_DIR_ENV]?.trim();
  if (override) return path.resolve(override);
  if (platform === "win32") {
    const localAppData = env["LOCALAPPDATA"]?.trim();
    return localAppData
      ? path.join(localAppData, "AgentStore", "local-core")
      : path.join(homeDir, "AppData", "Local", "AgentStore", "local-core");
  }
  return path.join(homeDir, ".local", "share", "agentstore-local-core");
}

/** Core token file path (`<dataDir>/core-token.txt`); see resolveCoreDataDir. */
export function resolveCoreTokenFilePath(
  env: Record<string, string | undefined>,
  platform: string,
  homeDir: string,
): string {
  return path.join(resolveCoreDataDir(env, platform, homeDir), CORE_TOKEN_FILENAME);
}

/** Extract the core token passed via additionalArguments, or null. */
export function parseCoreTokenArgument(argv: readonly string[]): string | null {
  const hit = argv.find((arg) => arg.startsWith(CORE_TOKEN_ARGUMENT));
  if (hit === undefined) return null;
  const value = hit.slice(CORE_TOKEN_ARGUMENT.length);
  return value.length > 0 ? value : null;
}

/**
 * Inject the real core token into the preload only when this app
 * spawned the core itself (N-02): an attached core could be a fake
 * origin harvesting the credential via its served page, so attached
 * cores use the shell's paste prompt instead.
 */
export function shouldInjectCoreToken(spawnedByUs: boolean): boolean {
  return spawnedByUs;
}

// ---------------------------------------------------------------------------
// Native window chrome helpers (consumed by main.ts for the frameless
// Windows shell: hidden title bar + caption-button overlay)
// ---------------------------------------------------------------------------

export interface TitleBarOverlayOptions {
  color: string;
  symbolColor: string;
  height: number;
}

/**
 * Caption-button band height, aligned to the Local Core shell's
 * measured titlebar clearance: `body.win-controls-visible
 * .sidebar-col { padding-top: 44px }` (services/local-core/src/ui.ts).
 * The shell's `.thread-header` starts below the shell's 12px top
 * padding and reserves 148px on the right for the caption buttons,
 * so a 44px band ends flush with the sidebar clearance and stays
 * inside the header's reserved right zone (no header control sits
 * there). A 40px band left a 4px mismatch against that clearance.
 */
export const TITLEBAR_OVERLAY_HEIGHT = 44;

/**
 * Electron `titleBarOverlay` options for the frameless Windows shell.
 * Windows-only: every other platform returns `null` (native title bar).
 * Colors mirror the shell palette (light `#f5f5f7`/`#1d1d1f`, dark
 * `#1c1c1e`/`#f5f5f7`); height is {@link TITLEBAR_OVERLAY_HEIGHT}.
 */
export function titleBarOverlayOptions(
  platform: string,
  dark: boolean,
): TitleBarOverlayOptions | null {
  if (platform !== "win32") return null;
  return dark
    ? { color: "#1c1c1e", symbolColor: "#f5f5f7", height: TITLEBAR_OVERLAY_HEIGHT }
    : { color: "#f5f5f7", symbolColor: "#1d1d1f", height: TITLEBAR_OVERLAY_HEIGHT };
}

/**
 * Electron `titleBarStyle` for the frameless shell: `"hidden"` on
 * win32 (the OS caption buttons then come from the Window Controls
 * Overlay, {@link titleBarOverlayOptions}); `undefined` everywhere
 * else, so callers omit the key and keep the default native title
 * bar untouched.
 */
export function titleBarStyleFor(platform: string): "hidden" | undefined {
  return platform === "win32" ? "hidden" : undefined;
}

/** Electron `backgroundMaterial` values this shell may request. */
export type DesktopBackgroundMaterial = "mica" | "acrylic";

/** Windows backdrop material: Mica on win32, none elsewhere. */
export function backgroundMaterialFor(
  platform: string,
): DesktopBackgroundMaterial | null {
  return platform === "win32" ? "mica" : null;
}

/** A display work-area rect, in the same coordinate space as a window. */
export interface DisplayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function displayHasPositiveOverlap(
  x: number,
  y: number,
  width: number,
  height: number,
  display: DisplayRect,
): boolean {
  if (
    !Number.isFinite(display.x) ||
    !Number.isFinite(display.y) ||
    !Number.isFinite(display.width) ||
    !Number.isFinite(display.height) ||
    display.width <= 0 ||
    display.height <= 0
  ) {
    return false;
  }
  const overlapWidth =
    Math.min(x + width, display.x + display.width) - Math.max(x, display.x);
  const overlapHeight =
    Math.min(y + height, display.y + display.height) - Math.max(y, display.y);
  return overlapWidth > 0 && overlapHeight > 0;
}

/**
 * Resolve initial bounds like {@link resolveInitialBounds}, then drop
 * `x`/`y` (both fields, size kept and still clamped by the
 * `resolveInitialBounds` rules) when the saved rect — at its clamped
 * size — does not intersect any display with positive overlap area
 * (touching an edge is zero-area overlap and counts as no intersection).
 * An empty `displays` list, or a saved state missing either coordinate,
 * also drops `x`/`y`: Electron then centres the window on the primary
 * display instead of reopening it off-screen after a monitor change.
 * Partial overlap keeps the saved position unchanged.
 */
export function clampWindowBoundsToDisplays(
  saved: SavedWindowState | null,
  displays: readonly DisplayRect[],
  defaults: WindowBoundsDefaults = DEFAULT_WINDOW_BOUNDS,
): ResolvedWindowBounds {
  const bounds = resolveInitialBounds(saved, defaults);
  const { x, y } = bounds;
  if (x === undefined || y === undefined) {
    delete bounds.x;
    delete bounds.y;
    return bounds;
  }
  const intersects = displays.some((display) =>
    displayHasPositiveOverlap(x, y, bounds.width, bounds.height, display),
  );
  if (!intersects) {
    delete bounds.x;
    delete bounds.y;
  }
  return bounds;
}

/** Window-control actions the served page may request via the preload. */
export const WINDOW_ACTIONS = [
  "minimize",
  "toggle-maximize",
  "close",
  "is-maximized",
] as const;

export type DesktopWindowAction = (typeof WINDOW_ACTIONS)[number];

/**
 * Runtime guard for untrusted window-action payloads. The sandboxed
 * preload duplicates this check inline (it must stay self-contained,
 * as with {@link isDesktopAction} / `MENU_ACTIONS` in `preload.ts`) —
 * keep the accepted set and exact-string semantics identical there.
 */
export function isDesktopWindowAction(value: unknown): value is DesktopWindowAction {
  return typeof value === "string" && WINDOW_ACTIONS.some((action) => action === value);
}
