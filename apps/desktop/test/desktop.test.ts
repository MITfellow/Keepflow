/**
 * Unit tests for the desktop shell's pure helpers (`src/lib.ts`).
 * No Electron, no processes, no filesystem: existence checks are
 * injected predicates and env is passed in explicitly.
 */
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  CORE_HEALTH_PATH,
  DEFAULT_CORE_PORT,
  DEFAULT_WINDOW_BOUNDS,
  DESKTOP_CORE_URL_ENV,
  DESKTOP_DEVTOOLS_ENV,
  MENU_ACTIONS,
  WINDOW_ACTIONS,
  backgroundMaterialFor,
  buildHealthUrl,
  clampWindowBoundsToDisplays,
  coreEntryRelativePath,
  iconCandidatePaths,
  isAllowedNavigation,
  isDesktopAction,
  isDesktopWindowAction,
  isExternalHttpsUrl,
  parseCoreTokenArgument,
  parseSavedWindowState,
  resolveCoreDataDir,
  shouldInjectCoreToken,
  resolveCoreSpawn,
  resolveCoreTarget,
  resolveCoreTokenFilePath,
  resolveIconPath,
  resolveInitialBounds,
  shouldEnableDevTools,
  TITLEBAR_OVERLAY_HEIGHT,
  titleBarOverlayOptions,
  titleBarStyleFor,
} from "../src/lib.js";

const CORE_ORIGIN = "http://127.0.0.1:4317";

describe("isAllowedNavigation", () => {
  it("allows the exact core origin and its subpaths", () => {
    expect(isAllowedNavigation("http://127.0.0.1:4317/", CORE_ORIGIN)).toBe(true);
    expect(isAllowedNavigation("http://127.0.0.1:4317/app.js", CORE_ORIGIN)).toBe(true);
    expect(
      isAllowedNavigation("http://127.0.0.1:4317/v1/status?x=1#frag", CORE_ORIGIN),
    ).toBe(true);
  });

  it("allows dot-segment traversal that stays on the core origin", () => {
    expect(isAllowedNavigation("http://127.0.0.1:4317/../app.js", CORE_ORIGIN)).toBe(true);
    expect(isAllowedNavigation("http://127.0.0.1:4317/%2e%2e/app.js", CORE_ORIGIN)).toBe(true);
  });

  it("allows about:blank (Chromium's initial empty document)", () => {
    expect(isAllowedNavigation("about:blank", CORE_ORIGIN)).toBe(true);
  });

  it("denies a port mismatch", () => {
    expect(isAllowedNavigation("http://127.0.0.1:4318/", CORE_ORIGIN)).toBe(false);
    expect(isAllowedNavigation("http://127.0.0.1/", CORE_ORIGIN)).toBe(false);
  });

  it("denies https and foreign hosts", () => {
    expect(isAllowedNavigation("https://example.com/", CORE_ORIGIN)).toBe(false);
    expect(isAllowedNavigation("https://127.0.0.1:4317/", CORE_ORIGIN)).toBe(false);
    expect(isAllowedNavigation("http://localhost:4317/", CORE_ORIGIN)).toBe(false);
  });

  it("denies the userinfo trick (host is after the @)", () => {
    expect(isAllowedNavigation("http://127.0.0.1@evil.example/", CORE_ORIGIN)).toBe(false);
    expect(
      isAllowedNavigation("http://127.0.0.1:4317@evil.example/", CORE_ORIGIN),
    ).toBe(false);
    expect(
      isAllowedNavigation("http://user:pass@127.0.0.1:4317/", CORE_ORIGIN),
    ).toBe(false);
  });

  it("denies non-http schemes", () => {
    expect(isAllowedNavigation("file:///C:/Windows/win.ini", CORE_ORIGIN)).toBe(false);
    expect(isAllowedNavigation("data:text/html,<h1>x</h1>", CORE_ORIGIN)).toBe(false);
    expect(isAllowedNavigation("javascript:alert(1)", CORE_ORIGIN)).toBe(false);
  });

  it("denies unparseable input and a non-origin core value", () => {
    expect(isAllowedNavigation("not a url", CORE_ORIGIN)).toBe(false);
    expect(isAllowedNavigation("", CORE_ORIGIN)).toBe(false);
    expect(isAllowedNavigation("http://127.0.0.1:4317/", "not a url")).toBe(false);
  });
});

describe("isExternalHttpsUrl", () => {
  it("accepts credential-free https URLs", () => {
    expect(isExternalHttpsUrl("https://example.com/docs")).toBe(true);
    expect(isExternalHttpsUrl("https://sub.example.com:8443/a?b=1")).toBe(true);
  });

  it("rejects http, loopback-http, credentialed, and non-https URLs", () => {
    expect(isExternalHttpsUrl("http://example.com/")).toBe(false);
    expect(isExternalHttpsUrl("http://127.0.0.1:4317/")).toBe(false);
    expect(isExternalHttpsUrl("https://user:pass@example.com/")).toBe(false);
    expect(isExternalHttpsUrl("file:///C:/boot.ini")).toBe(false);
    expect(isExternalHttpsUrl("mailto:ops@example.com")).toBe(false);
    expect(isExternalHttpsUrl("not a url")).toBe(false);
  });
});

describe("buildHealthUrl / CORE_HEALTH_PATH", () => {
  it("pins the frozen health route", () => {
    expect(CORE_HEALTH_PATH).toBe("/v1/health");
  });

  it("joins origin and path without duplicating slashes", () => {
    expect(buildHealthUrl("http://127.0.0.1:4317")).toBe(
      "http://127.0.0.1:4317/v1/health",
    );
    expect(buildHealthUrl("http://127.0.0.1:4317/")).toBe(
      "http://127.0.0.1:4317/v1/health",
    );
    expect(buildHealthUrl("http://localhost:9999")).toBe(
      "http://localhost:9999/v1/health",
    );
  });
});

describe("resolveCoreTarget", () => {
  it("defaults to 127.0.0.1:4317", () => {
    const target = resolveCoreTarget({});
    expect(target).toEqual({
      ok: true,
      coreUrl: "http://127.0.0.1:4317",
      port: DEFAULT_CORE_PORT,
      healthUrl: "http://127.0.0.1:4317/v1/health",
    });
  });

  it("honours LOCAL_CORE_PORT", () => {
    expect(resolveCoreTarget({ LOCAL_CORE_PORT: "5123" })).toEqual({
      ok: true,
      coreUrl: "http://127.0.0.1:5123",
      port: 5123,
      healthUrl: "http://127.0.0.1:5123/v1/health",
    });
  });

  it("rejects invalid LOCAL_CORE_PORT values", () => {
    for (const bad of ["abc", "0", "65536", "-1", "43.5", "4317x"]) {
      const target = resolveCoreTarget({ LOCAL_CORE_PORT: bad });
      expect(target.ok, `port ${bad}`).toBe(false);
    }
  });

  it("prefers a valid AGENTSTORE_DESKTOP_CORE_URL over the port", () => {
    const target = resolveCoreTarget({
      LOCAL_CORE_PORT: "5123",
      [DESKTOP_CORE_URL_ENV]: "http://localhost:7777/",
    });
    expect(target).toEqual({
      ok: true,
      coreUrl: "http://localhost:7777",
      port: 7777,
      healthUrl: "http://localhost:7777/v1/health",
    });
  });

  it("rejects non-loopback, credentialed, https, and pathed overrides", () => {
    const badUrls = [
      "https://127.0.0.1:4317",
      "http://example.com:4317",
      "http://user:pass@127.0.0.1:4317",
      "http://127.0.0.1:4317/api",
      "http://127.0.0.1:4317/?probe=1",
      "not a url",
    ];
    for (const bad of badUrls) {
      const target = resolveCoreTarget({ [DESKTOP_CORE_URL_ENV]: bad });
      expect(target.ok, `url ${bad}`).toBe(false);
    }
  });
});

describe("resolveCoreSpawn", () => {
  const desktopDir = path.join("repo", "apps", "desktop");

  it("points at the built core entrypoint two levels up", () => {
    expect(coreEntryRelativePath()).toBe(
      path.join("services", "local-core", "dist", "index.js"),
    );
    const plan = resolveCoreSpawn({ desktopDir, env: {}, fileExists: () => true });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.command).toBe("node");
    expect(plan.args).toEqual([plan.entryPath]);
    expect(
      plan.entryPath.endsWith(
        path.join("services", "local-core", "dist", "index.js"),
      ),
    ).toBe(true);
    expect(plan.entryPath).toContain(path.join("repo", "services"));
    expect(plan.cwd).toContain("repo");
    expect(plan.env).toEqual({ LOCAL_CORE_PORT: "4317" });
    expect(plan.coreUrl).toBe("http://127.0.0.1:4317");
  });

  it("carries a LOCAL_CORE_PORT override into the child env", () => {
    const plan = resolveCoreSpawn({
      desktopDir,
      env: { LOCAL_CORE_PORT: "6123" },
      fileExists: () => true,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.env.LOCAL_CORE_PORT).toBe("6123");
    expect(plan.port).toBe(6123);
    expect(plan.healthUrl).toBe("http://127.0.0.1:6123/v1/health");
  });

  it("returns a typed failure when the core build is missing", () => {
    const plan = resolveCoreSpawn({
      desktopDir,
      env: {},
      fileExists: () => false,
    });
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.reason).toContain("pnpm --filter @agentstore/local-core build");
    expect(plan.entryPath).toBeDefined();
    expect(
      plan.entryPath?.endsWith(
        path.join("services", "local-core", "dist", "index.js"),
      ),
    ).toBe(true);
  });

  it("fails closed on an invalid core URL override", () => {
    const plan = resolveCoreSpawn({
      desktopDir,
      env: { [DESKTOP_CORE_URL_ENV]: "http://example.com:4317" },
      fileExists: () => true,
    });
    expect(plan.ok).toBe(false);
  });
});

describe("resolveIconPath", () => {
  const desktopDir = path.join("repo", "apps", "desktop");

  it("lists bundled asset first, then existing web logos", () => {
    const candidates = iconCandidatePaths(desktopDir);
    expect(candidates).toHaveLength(3);
    expect(
      candidates[0]?.endsWith(path.join("assets", "icon.png")),
    ).toBe(true);
    expect(
      candidates[1]?.endsWith(
        path.join("apps", "web", "public", "logo.png"),
      ),
    ).toBe(true);
    expect(
      candidates[2]?.endsWith(
        path.join("apps", "web", "src", "app", "icon.png"),
      ),
    ).toBe(true);
  });

  it("prefers the bundled asset, then falls back to the web logo", () => {
    const bundled = resolveIconPath({ desktopDir, fileExists: () => true });
    expect(bundled?.endsWith(path.join("assets", "icon.png"))).toBe(true);

    const webLogo = resolveIconPath({
      desktopDir,
      fileExists: (p) => p.endsWith(path.join("apps", "web", "public", "logo.png")),
    });
    expect(
      webLogo?.endsWith(path.join("apps", "web", "public", "logo.png")),
    ).toBe(true);
  });

  it("returns null when no candidate exists", () => {
    expect(resolveIconPath({ desktopDir, fileExists: () => false })).toBeNull();
  });
});

describe("shouldEnableDevTools", () => {
  it("is true only for the exact opt-in value", () => {
    expect(shouldEnableDevTools({ [DESKTOP_DEVTOOLS_ENV]: "1" })).toBe(true);
    expect(shouldEnableDevTools({ [DESKTOP_DEVTOOLS_ENV]: "true" })).toBe(false);
    expect(shouldEnableDevTools({ [DESKTOP_DEVTOOLS_ENV]: "0" })).toBe(false);
    expect(shouldEnableDevTools({})).toBe(false);
  });
});

describe("MENU_ACTIONS / isDesktopAction", () => {
  it("pins the frozen action list", () => {
    expect(MENU_ACTIONS).toEqual(["new-chat", "focus-composer"]);
  });

  it("accepts only the known actions", () => {
    expect(isDesktopAction("new-chat")).toBe(true);
    expect(isDesktopAction("focus-composer")).toBe(true);
  });

  it("rejects everything else", () => {
    for (const bad of ["new_chat", "NEW-CHAT", "", "reload", null, undefined, 42, true, {}, []]) {
      expect(isDesktopAction(bad), `value ${String(bad)}`).toBe(false);
    }
  });
});

describe("parseSavedWindowState", () => {
  it("parses a full valid state", () => {
    expect(
      parseSavedWindowState('{"x":10,"y":20,"width":1280,"height":820}'),
    ).toEqual({ x: 10, y: 20, width: 1280, height: 820 });
  });

  it("accepts a partial state without x/y", () => {
    expect(parseSavedWindowState('{"width":1280,"height":820}')).toEqual({
      width: 1280,
      height: 820,
    });
  });

  it("ignores unknown fields", () => {
    expect(
      parseSavedWindowState('{"width":1280,"height":820,"maximized":true}'),
    ).toEqual({ width: 1280, height: 820 });
  });

  it("returns null for missing input and corrupt JSON", () => {
    expect(parseSavedWindowState(null)).toBeNull();
    expect(parseSavedWindowState(undefined)).toBeNull();
    expect(parseSavedWindowState("")).toBeNull();
    expect(parseSavedWindowState("not json")).toBeNull();
    expect(parseSavedWindowState("{")).toBeNull();
  });

  it("returns null for non-object JSON", () => {
    for (const raw of ["[]", '"1280"', "42", "null", "true"]) {
      expect(parseSavedWindowState(raw), `raw ${raw}`).toBeNull();
    }
  });

  it("returns null when width or height is missing or non-number", () => {
    expect(parseSavedWindowState('{"height":820}')).toBeNull();
    expect(parseSavedWindowState('{"width":1280}')).toBeNull();
    expect(parseSavedWindowState('{"width":"1280","height":820}')).toBeNull();
    expect(parseSavedWindowState('{"width":1280,"height":null}')).toBeNull();
    expect(parseSavedWindowState('{"width":true,"height":820}')).toBeNull();
    // 1e999 parses to Infinity, which is not finite.
    expect(parseSavedWindowState('{"width":1e999,"height":820}')).toBeNull();
  });

  it("clamps width/height to the saved-state ranges", () => {
    expect(parseSavedWindowState('{"width":100,"height":10}')).toEqual({
      width: 400,
      height: 300,
    });
    expect(parseSavedWindowState('{"width":10000,"height":9999}')).toEqual({
      width: 3840,
      height: 2160,
    });
  });

  it("drops out-of-range or non-number x/y but keeps the size", () => {
    expect(
      parseSavedWindowState('{"x":20000,"y":20,"width":1280,"height":820}'),
    ).toEqual({ y: 20, width: 1280, height: 820 });
    expect(
      parseSavedWindowState('{"x":-10001,"y":20000,"width":1280,"height":820}'),
    ).toEqual({ width: 1280, height: 820 });
    expect(
      parseSavedWindowState('{"x":"10","y":1e999,"width":1280,"height":820}'),
    ).toEqual({ width: 1280, height: 820 });
  });

  it("keeps coordinates at the range boundaries", () => {
    expect(
      parseSavedWindowState('{"x":-10000,"y":10000,"width":1280,"height":820}'),
    ).toEqual({ x: -10000, y: 10000, width: 1280, height: 820 });
  });
});

describe("resolveInitialBounds", () => {
  it("falls back to the defaults when nothing is saved", () => {
    expect(resolveInitialBounds(null)).toEqual({
      width: 1280,
      height: 820,
      minWidth: 900,
      minHeight: 600,
    });
    expect(DEFAULT_WINDOW_BOUNDS).toEqual({
      width: 1280,
      height: 820,
      minWidth: 900,
      minHeight: 600,
    });
  });

  it("applies a valid saved state over the defaults", () => {
    expect(
      resolveInitialBounds({ x: 10, y: 20, width: 1440, height: 900 }),
    ).toEqual({
      x: 10,
      y: 20,
      width: 1440,
      height: 900,
      minWidth: 900,
      minHeight: 600,
    });
  });

  it("honours explicit defaults for size fallbacks and minimums", () => {
    const defaults = { width: 1024, height: 640, minWidth: 800, minHeight: 500 };
    expect(resolveInitialBounds(null, defaults)).toEqual(defaults);
    expect(
      resolveInitialBounds({ width: 1440, height: 900 }, defaults),
    ).toEqual({ width: 1440, height: 900, minWidth: 800, minHeight: 500 });
  });

  it("re-clamps an unparsed saved object defensively", () => {
    expect(resolveInitialBounds({ width: 10000, height: 10 })).toEqual({
      width: 3840,
      height: 300,
      minWidth: 900,
      minHeight: 600,
    });
    expect(resolveInitialBounds({ width: Number.NaN, height: 900 })).toEqual({
      width: 1280,
      height: 900,
      minWidth: 900,
      minHeight: 600,
    });
  });
});

describe("core token path helpers", () => {
  it("resolves the Windows data dir from LOCALAPPDATA, homedir fallback otherwise", () => {
    expect(resolveCoreDataDir({ LOCALAPPDATA: "C:\\Apps\\Local" }, "win32", "C:\\Users\\x")).toBe(
      path.join("C:\\Apps\\Local", "AgentStore", "local-core"),
    );
    expect(resolveCoreDataDir({}, "win32", "C:\\Users\\x")).toBe(
      path.join("C:\\Users\\x", "AppData", "Local", "AgentStore", "local-core"),
    );
  });

  it("uses ~/.local/share on POSIX platforms including darwin (core parity, no Library branch)", () => {
    for (const platform of ["darwin", "linux"]) {
      expect(resolveCoreDataDir({}, platform, "/home/x")).toBe(
        path.join("/home/x", ".local", "share", "agentstore-local-core"),
      );
    }
  });

  it("env override wins and token path appends core-token.txt", () => {
    expect(
      resolveCoreTokenFilePath({ LOCAL_CORE_DATA_DIR: "D:\\data\\core" }, "win32", "C:\\Users\\x"),
    ).toBe(path.join("D:\\data\\core", "core-token.txt"));
  });

  it("parses the token from additionalArguments", () => {
    expect(parseCoreTokenArgument(["--agentstore-version=1", "--agentstore-core-token=abc123"])).toBe("abc123");
    expect(parseCoreTokenArgument(["--agentstore-core-token="])).toBeNull();
    expect(parseCoreTokenArgument(["--other"])).toBeNull();
    expect(parseCoreTokenArgument([])).toBeNull();
  });

  it("injects the token only for a self-spawned core (N-02 fake-core guard)", () => {
    expect(shouldInjectCoreToken(true)).toBe(true);
    expect(shouldInjectCoreToken(false)).toBe(false);
  });
});

describe("titleBarOverlayOptions", () => {
  it("returns light options on win32", () => {
    expect(titleBarOverlayOptions("win32", false)).toEqual({
      color: "#f5f5f7",
      symbolColor: "#1d1d1f",
      height: 44,
    });
  });

  it("returns dark options on win32", () => {
    expect(titleBarOverlayOptions("win32", true)).toEqual({
      color: "#1c1c1e",
      symbolColor: "#f5f5f7",
      height: 44,
    });
  });

  it("returns null on darwin and linux in both modes", () => {
    for (const platform of ["darwin", "linux", "freebsd", ""]) {
      expect(titleBarOverlayOptions(platform, false), platform).toBeNull();
      expect(titleBarOverlayOptions(platform, true), platform).toBeNull();
    }
  });

  // 44, not 40: the shell reserves a 44px top band in the sidebar
  // (body.win-controls-visible .sidebar-col padding-top) and 148px on
  // the right of .thread-header, so the caption band must end flush
  // with that 44px clearance (see TITLEBAR_OVERLAY_HEIGHT in lib.ts).
  it("always uses the 44px caption band in both modes", () => {
    expect(TITLEBAR_OVERLAY_HEIGHT).toBe(44);
    expect(titleBarOverlayOptions("win32", false)?.height).toBe(44);
    expect(titleBarOverlayOptions("win32", true)?.height).toBe(44);
    expect(titleBarOverlayOptions("win32", false)?.height).toBe(
      TITLEBAR_OVERLAY_HEIGHT,
    );
    expect(titleBarOverlayOptions("win32", true)?.height).toBe(
      TITLEBAR_OVERLAY_HEIGHT,
    );
  });
});

describe("titleBarStyleFor", () => {
  it("hides the title bar on win32 (overlay supplies caption buttons)", () => {
    expect(titleBarStyleFor("win32")).toBe("hidden");
  });

  it("returns undefined elsewhere so callers omit the key (native default)", () => {
    for (const platform of ["darwin", "linux", "freebsd", ""]) {
      expect(titleBarStyleFor(platform), platform).toBeUndefined();
    }
  });
});

describe("backgroundMaterialFor", () => {
  it("returns mica on win32", () => {
    expect(backgroundMaterialFor("win32")).toBe("mica");
  });

  it("returns null on darwin, linux, and unknown platforms", () => {
    for (const platform of ["darwin", "linux", "freebsd", ""]) {
      expect(backgroundMaterialFor(platform), platform).toBeNull();
    }
  });
});

describe("clampWindowBoundsToDisplays", () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1080 };
  const secondaryRight = { x: 1920, y: 0, width: 1920, height: 1080 };
  const secondaryLeft = { x: -1920, y: 0, width: 1920, height: 1080 };

  it("keeps x/y when the saved rect is fully inside a display", () => {
    expect(
      clampWindowBoundsToDisplays(
        { x: 100, y: 100, width: 1280, height: 820 },
        [primary],
      ),
    ).toEqual({
      x: 100,
      y: 100,
      width: 1280,
      height: 820,
      minWidth: 900,
      minHeight: 600,
    });
  });

  it("keeps x/y on a partial overlap with a display", () => {
    // 120px of width visible on the primary display.
    expect(
      clampWindowBoundsToDisplays(
        { x: 1800, y: 100, width: 800, height: 600 },
        [primary],
      ),
    ).toEqual({
      x: 1800,
      y: 100,
      width: 800,
      height: 600,
      minWidth: 900,
      minHeight: 600,
    });
    // Straddling the top-left corner, negative coordinates included.
    expect(
      clampWindowBoundsToDisplays(
        { x: -400, y: -200, width: 800, height: 600 },
        [primary],
      ),
    ).toMatchObject({ x: -400, y: -200 });
    // One pixel inside the right edge still overlaps.
    expect(
      clampWindowBoundsToDisplays(
        { x: 1919, y: 0, width: 800, height: 600 },
        [primary],
      ),
    ).toMatchObject({ x: 1919, y: 0 });
  });

  it("keeps x/y when the rect intersects any of several displays", () => {
    expect(
      clampWindowBoundsToDisplays(
        { x: 2000, y: 100, width: 1280, height: 820 },
        [primary, secondaryRight],
      ),
    ).toMatchObject({ x: 2000, y: 100 });
    expect(
      clampWindowBoundsToDisplays(
        { x: -1800, y: 100, width: 1280, height: 820 },
        [primary, secondaryLeft],
      ),
    ).toMatchObject({ x: -1800, y: 100 });
  });

  it("drops x/y when the saved rect intersects no display", () => {
    expect(
      clampWindowBoundsToDisplays(
        { x: 5000, y: 5000, width: 1280, height: 820 },
        [primary],
      ),
    ).toEqual({ width: 1280, height: 820, minWidth: 900, minHeight: 600 });
  });

  it("treats edge-touching (zero-area overlap) as no intersection", () => {
    // Left edge exactly on the display's right edge.
    expect(
      clampWindowBoundsToDisplays(
        { x: 1920, y: 0, width: 1280, height: 820 },
        [primary],
      ),
    ).toEqual({ width: 1280, height: 820, minWidth: 900, minHeight: 600 });
    // Top edge exactly on the display's bottom edge.
    expect(
      clampWindowBoundsToDisplays(
        { x: 0, y: 1080, width: 1280, height: 820 },
        [primary],
      ),
    ).toEqual({ width: 1280, height: 820, minWidth: 900, minHeight: 600 });
  });

  it("drops x/y when no displays are known", () => {
    expect(
      clampWindowBoundsToDisplays(
        { x: 100, y: 100, width: 1280, height: 820 },
        [],
      ),
    ).toEqual({ width: 1280, height: 820, minWidth: 900, minHeight: 600 });
  });

  it("keeps the size clamped by the resolveInitialBounds rules", () => {
    // No intersection: clamped size survives, position is dropped.
    expect(
      clampWindowBoundsToDisplays(
        { x: 5000, y: 5000, width: 10000, height: 10 },
        [primary],
      ),
    ).toEqual({ width: 3840, height: 300, minWidth: 900, minHeight: 600 });
    // Intersection tested at the clamped size: 3840 wide from x=0 still
    // overlaps the primary display, so the position is kept.
    expect(
      clampWindowBoundsToDisplays(
        { x: 0, y: 0, width: 10000, height: 10 },
        [primary],
      ),
    ).toEqual({
      x: 0,
      y: 0,
      width: 3840,
      height: 300,
      minWidth: 900,
      minHeight: 600,
    });
  });

  it("returns the defaults untouched when nothing is saved", () => {
    expect(clampWindowBoundsToDisplays(null, [primary])).toEqual({
      width: 1280,
      height: 820,
      minWidth: 900,
      minHeight: 600,
    });
    const defaults = { width: 1024, height: 640, minWidth: 800, minHeight: 500 };
    expect(clampWindowBoundsToDisplays(null, [primary], defaults)).toEqual(
      defaults,
    );
    expect(
      clampWindowBoundsToDisplays(
        { width: 100, height: 100 },
        [primary],
        defaults,
      ),
    ).toEqual({ width: 400, height: 300, minWidth: 800, minHeight: 500 });
  });

  it("drops both coordinates when only one is present or valid", () => {
    expect(
      clampWindowBoundsToDisplays({ x: 100, width: 1280, height: 820 }, [
        primary,
      ]),
    ).toEqual({ width: 1280, height: 820, minWidth: 900, minHeight: 600 });
    expect(
      clampWindowBoundsToDisplays({ y: 100, width: 1280, height: 820 }, [
        primary,
      ]),
    ).toEqual({ width: 1280, height: 820, minWidth: 900, minHeight: 600 });
    // x out of the saved-coordinate range is dropped by
    // resolveInitialBounds; y must not survive on its own.
    expect(
      clampWindowBoundsToDisplays(
        { x: 20000, y: 100, width: 1280, height: 820 },
        [primary],
      ),
    ).toEqual({ width: 1280, height: 820, minWidth: 900, minHeight: 600 });
  });

  it("ignores degenerate or non-finite display rects", () => {
    const saved = { x: 100, y: 100, width: 1280, height: 820 };
    expect(
      clampWindowBoundsToDisplays(saved, [
        { x: 0, y: 0, width: 0, height: 1080 },
        { x: Number.NaN, y: 0, width: 1920, height: 1080 },
      ]),
    ).toEqual({ width: 1280, height: 820, minWidth: 900, minHeight: 600 });
  });
});

describe("WINDOW_ACTIONS / isDesktopWindowAction", () => {
  it("pins the frozen action list", () => {
    expect(WINDOW_ACTIONS).toEqual([
      "minimize",
      "toggle-maximize",
      "close",
      "is-maximized",
    ]);
  });

  it("accepts exactly the known window actions", () => {
    for (const good of ["minimize", "toggle-maximize", "close", "is-maximized"]) {
      expect(isDesktopWindowAction(good), `value ${good}`).toBe(true);
    }
  });

  it("rejects everything else (guard matrix)", () => {
    const bad: unknown[] = [
      "new-chat",
      "focus-composer",
      "",
      "MINIMIZE",
      "minimize ",
      " minimize",
      "toggle_maximize",
      "maximize",
      "window-close",
      null,
      undefined,
      0,
      42,
      true,
      false,
      {},
      [],
      ["minimize"],
    ];
    for (const value of bad) {
      expect(isDesktopWindowAction(value), `value ${String(value)}`).toBe(false);
    }
  });
});
