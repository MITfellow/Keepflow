/**
 * AgentStore Desktop main process (Electron shell v1, dev-repo run).
 *
 * Responsibilities, in order:
 * 1. Single-instance lock (a second launch focuses the first window).
 * 2. Resolve the Local Core target (env override → LOCAL_CORE_PORT →
 *    4317). If a healthy core answers on loopback, attach to it and
 *    never touch it. Otherwise spawn the built core
 *    (`services/local-core/dist/index.js`) as a tracked child.
 * 3. Poll `/v1/health` for up to 10s, then open ONE sandboxed window
 *    pinned to the exact core origin. Navigation away from that
 *    origin is denied; `https:` links open in the OS browser; all
 *    permissions are denied; the CSP comes from the core's shell
 *    headers. The window restores its last bounds from
 *    `<userData>/window-state.json` (best-effort; a saved position
 *    intersecting no display work area is dropped). On win32 the
 *    title bar is hidden and caption buttons come from the Window
 *    Controls Overlay, refreshed when the OS theme changes. The
 *    application menu forwards `new-chat` / `focus-composer` actions to the page
 *    over IPC (the preload re-posts them as window messages).
 *
 * Closing the window quits the app. A core this process spawned is
 * stopped on quit; a pre-existing (attached) core is left running —
 * it was never ours to stop. Packaged runs, installers, signing and
 * the production `resources/` layout are out of scope for v1; see
 * README.md.
 *
 * This file compiles to CommonJS (`dist/main.js`, marked by the
 * generated `dist/package.json`) — the format Electron's
 * main-process loader accepts unconditionally. Pure logic lives in
 * `lib.ts` (unit-tested
 * under plain Node); importing this file outside Electron is guarded
 * at the bottom.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  screen,
  shell,
  Tray,
  type MenuItemConstructorOptions,
} from "electron";

import {
  clampWindowBoundsToDisplays,
  isAllowedNavigation,
  isDesktopWindowAction,
  isExternalHttpsUrl,
  parseSavedWindowState,
  resolveCoreSpawn,
  resolveCoreTarget,
  resolveCoreTokenFilePath,
  resolveIconPath,
  resolveInitialBounds,
  shouldEnableDevTools,
  shouldInjectCoreToken,
  titleBarOverlayOptions,
  titleBarStyleFor,
  type CoreSpawnPlan,
  type DesktopAction,
  type ResolvedWindowBounds,
} from "./lib.js";

const HEALTH_WAIT_TIMEOUT_MS = 10_000;
const HEALTH_POLL_INTERVAL_MS = 250;
const HEALTH_PROBE_TIMEOUT_MS = 750;
const WINDOW_STATE_SAVE_DEBOUNCE_MS = 500;

/** Default window title; the page title replaces it live via `page-title-updated`. */
const DEFAULT_WINDOW_TITLE = "AgentStore Desktop";

/**
 * BrowserWindow `backgroundColor`, matching the Local Core shell's
 * `--paper` token (`services/local-core/src/ui.ts`, APP_CSS `:root`
 * `--paper: #ffffff;`) so the pre-paint window matches the shell
 * surface instead of flashing the Electron default. Hardcoded here
 * because main.ts must not import the shell CSS at runtime.
 */
const WINDOW_BACKGROUND_COLOR = "#ffffff";

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let spawnedCore: ChildProcess | null = null;
/** Per-install core token, read once at start; handed to preload only (never logged). */
let loadedCoreToken: string | null = null;
let coreUrlForAbout = "";
let initialWindowBounds: ResolvedWindowBounds | null = null;
let windowStateSaveTimer: NodeJS.Timeout | null = null;

function resolveDesktopDir(): string {
  // dist/main.js -> apps/desktop
  return path.resolve(__dirname, "..");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function windowStatePath(): string {
  return path.join(app.getPath("userData"), "window-state.json");
}

/**
 * Best-effort load of the previous window bounds; any failure means
 * defaults. The saved position is kept only when the saved rect
 * still intersects a connected display's work area
 * ({@link clampWindowBoundsToDisplays}), so a monitor change can
 * never reopen the window off-screen. If the display list is
 * unavailable, fall back to the unclamped saved position.
 */
function loadInitialWindowBounds(): ResolvedWindowBounds {
  let raw: string | null = null;
  try {
    raw = readFileSync(windowStatePath(), "utf8");
  } catch {
    // No readable saved state (first run, missing/corrupt dir): defaults apply.
    raw = null;
  }
  const saved = parseSavedWindowState(raw);
  try {
    const workAreas = screen.getAllDisplays().map((display) => display.workArea);
    return clampWindowBoundsToDisplays(saved, workAreas);
  } catch {
    return resolveInitialBounds(saved);
  }
}

/** Best-effort write of the current bounds; never throws. */
function persistWindowState(): void {
  try {
    if (mainWindow === null || mainWindow.isDestroyed()) return;
    const state = parseSavedWindowState(JSON.stringify(mainWindow.getBounds()));
    if (state === null) return;
    writeFileSync(windowStatePath(), JSON.stringify(state), "utf8");
  } catch {
    // Window-state persistence is cosmetic: failing to save must never
    // block quitting or window management.
  }
}

function scheduleWindowStateSave(): void {
  if (windowStateSaveTimer !== null) clearTimeout(windowStateSaveTimer);
  windowStateSaveTimer = setTimeout(() => {
    windowStateSaveTimer = null;
    persistWindowState();
  }, WINDOW_STATE_SAVE_DEBOUNCE_MS);
}

/** Send a menu action to the served page (preload re-posts it as a window message). */
function sendAction(action: DesktopAction): void {
  if (mainWindow === null || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("desktop-action", action);
}

/**
 * True only when a Local Core answers: HTTP 200 whose JSON body
 * identifies `service: "local-core"`. Any other loopback occupant on
 * the port is treated as "no core", so we never attach the shell UI
 * to a foreign server (and the spawn then fails honestly on the
 * busy port instead of pretending to work).
 */
async function probeCore(healthUrl: string): Promise<boolean> {
  try {
    const response = await fetch(healthUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
      redirect: "manual",
    });
    if (response.status !== 200) {
      try {
        await response.body?.cancel();
      } catch {
        // Body already closed; the status alone decided this probe.
      }
      return false;
    }
    const body: unknown = await response.json().catch(() => null);
    return (
      body !== null &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      (body as Record<string, unknown>)["service"] === "local-core"
    );
  } catch {
    return false;
  }
}

async function waitForCore(
  healthUrl: string,
  child: ChildProcess | null,
): Promise<boolean> {
  const deadline = Date.now() + HEALTH_WAIT_TIMEOUT_MS;
  for (;;) {
    if (child !== null && child.exitCode !== null) return false;
    if (await probeCore(healthUrl)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(HEALTH_POLL_INTERVAL_MS);
  }
}

function spawnCore(plan: CoreSpawnPlan): void {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LOCAL_CORE_PORT: plan.env.LOCAL_CORE_PORT,
  };
  // A real `node` must never inherit Electron's run-as-node mode.
  delete env["ELECTRON_RUN_AS_NODE"];
  const child = spawn(plan.command, plan.args, {
    cwd: plan.cwd,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  spawnedCore = child;
  console.log(`spawned core: ${plan.command} ${plan.entryPath} (port ${plan.port})`);
  child.stdout?.on("data", (chunk: Buffer) => {
    process.stdout.write(`[core] ${chunk.toString("utf8")}`);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    process.stderr.write(`[core] ${chunk.toString("utf8")}`);
  });
  child.on("error", (err: Error) => {
    console.error(`core spawn error: ${err.message}`);
  });
  child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
    console.log(`core exited code=${code === null ? "null" : String(code)} signal=${signal ?? "null"}`);
  });
}

/** Stop the core only if this process spawned it. Never signals an attached core. */
function stopSpawnedCore(): void {
  if (spawnedCore !== null && spawnedCore.exitCode === null) {
    spawnedCore.kill("SIGTERM");
  }
  spawnedCore = null;
}

async function failStart(message: string): Promise<void> {
  console.error(message);
  try {
    await dialog.showErrorBox("AgentStore Desktop", message);
  } catch {
    // Dialog unavailable (e.g. no display): the console line above is the record.
  }
  stopSpawnedCore();
  app.exit(1);
}

function showMainWindow(): void {
  if (mainWindow === null || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function buildMenu(devToolsEnabled: boolean): Menu {
  // Windows-first v1: one template for every platform. macOS app-menu
  // conventions (dedicated app menu, platform labels) are out of scope.
  const viewSubmenu: MenuItemConstructorOptions[] = [];
  if (devToolsEnabled) {
    viewSubmenu.push({ label: "Toggle Developer Tools", role: "toggleDevTools" });
  }
  viewSubmenu.push(
    { label: "Reset Zoom", role: "resetZoom" },
    { label: "Zoom In", role: "zoomIn" },
    { label: "Zoom Out", role: "zoomOut" },
  );
  const template: MenuItemConstructorOptions[] = [
    {
      label: "File",
      submenu: [
        {
          label: "New Chat",
          accelerator: "CmdOrCtrl+Shift+O",
          click: () => sendAction("new-chat"),
        },
        {
          label: "Focus Composer",
          accelerator: "CmdOrCtrl+L",
          click: () => sendAction("focus-composer"),
        },
        { type: "separator" },
        { label: "Reload", accelerator: "CmdOrCtrl+R", role: "reload" },
        { type: "separator" },
        { label: "Quit", accelerator: "CmdOrCtrl+Q", role: "quit" },
      ],
    },
    { label: "View", submenu: viewSubmenu },
  ];
  template.push({
    label: "Help",
    submenu: [
      {
        label: "About AgentStore Desktop",
        click: () => {
          void dialog
            .showMessageBox({
              type: "info",
              title: "About AgentStore Desktop",
              message: "AgentStore Desktop",
              detail:
                `Version ${app.getVersion()}\n` +
                `Core: ${coreUrlForAbout}\n` +
                `Platform: ${process.platform} (${process.arch})`,
              buttons: ["OK"],
            })
            .catch(() => undefined);
        },
      },
    ],
  });
  return Menu.buildFromTemplate(template);
}

function createTray(iconPath: string | null): void {
  if (iconPath === null) {
    console.error("tray icon not found; running without a tray icon");
    return;
  }
  const image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) {
    console.error(`tray icon could not be loaded from ${iconPath}; running without a tray icon`);
    return;
  }
  tray = new Tray(image);
  tray.setToolTip("AgentStore Desktop");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open AgentStore", click: () => showMainWindow() },
      { type: "separator" },
      { label: "Quit", click: () => app.quit() },
    ]),
  );
  tray.on("click", () => showMainWindow());
}

async function createWindow(
  coreOrigin: string,
  coreUrl: string,
  iconPath: string | null,
): Promise<void> {
  if (mainWindow !== null && !mainWindow.isDestroyed()) {
    showMainWindow();
    return;
  }
  const bounds = initialWindowBounds ?? resolveInitialBounds(null);
  // Frameless Windows chrome (win32 only): hidden title bar with the
  // Window Controls Overlay supplying caption buttons. Both keys are
  // omitted off-win32, keeping the default native title bar. The
  // overlay colours follow the OS theme and are refreshed live via
  // `nativeTheme` below (shell-drawn buttons arrive later; the
  // main-side `desktop-window` handler is unchanged).
  const titleBarStyle = titleBarStyleFor(process.platform);
  const titleBarOverlay = titleBarOverlayOptions(
    process.platform,
    nativeTheme.shouldUseDarkColors,
  );
  // backgroundMaterial (win32, Electron 32+): try "mica", then "acrylic",
  // then no material key (plain). Options are declarative — a build/OS
  // that does not support a material is expected to ignore it, but the
  // try/catch retry guarantees an unsupported value can never strand
  // the app without a window. Non-win32 never sends the key.
  const backgroundMaterials: readonly ("mica" | "acrylic")[] =
    process.platform === "win32" ? ["mica", "acrylic"] : [];
  let win: BrowserWindow | null = null;
  let lastWindowError: unknown = null;
  for (const material of [...backgroundMaterials, undefined] as const) {
    try {
      win = new BrowserWindow({
        ...(bounds.x !== undefined ? { x: bounds.x } : {}),
        ...(bounds.y !== undefined ? { y: bounds.y } : {}),
        width: bounds.width,
        height: bounds.height,
        minWidth: bounds.minWidth,
        minHeight: bounds.minHeight,
        title: DEFAULT_WINDOW_TITLE,
        ...(iconPath !== null ? { icon: iconPath } : {}),
        backgroundColor: WINDOW_BACKGROUND_COLOR,
        ...(titleBarStyle !== undefined ? { titleBarStyle } : {}),
        ...(titleBarOverlay !== null ? { titleBarOverlay } : {}),
        ...(material !== undefined ? { backgroundMaterial: material } : {}),
        show: false,
        autoHideMenuBar: false,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          preload: path.join(__dirname, "preload.js"),
          additionalArguments: [
            `--agentstore-version=${app.getVersion()}`,
            `--agentstore-core-url=${coreUrl}`,
            ...(loadedCoreToken !== null ? [`--agentstore-core-token=${loadedCoreToken}`] : []),
          ],
        },
      });
      break;
    } catch (err: unknown) {
      lastWindowError = err;
      win = null;
    }
  }
  if (win === null) {
    throw lastWindowError instanceof Error
      ? lastWindowError
      : new Error("failed to create BrowserWindow");
  }
  mainWindow = win;

  // Keep the caption-button overlay in step with the OS theme.
  // Cosmetic only: a failed update is swallowed, never fatal.
  if (titleBarOverlay !== null) {
    const onNativeThemeUpdated = (): void => {
      if (win.isDestroyed()) return;
      const next = titleBarOverlayOptions(
        process.platform,
        nativeTheme.shouldUseDarkColors,
      );
      if (next === null) return;
      try {
        win.setTitleBarOverlay(next);
      } catch {
        // Overlay update unsupported here; the window keeps its colours.
      }
    };
    nativeTheme.on("updated", onNativeThemeUpdated);
    win.once("closed", () => {
      nativeTheme.off("updated", onNativeThemeUpdated);
    });
  }

  const { session } = win.webContents;
  session.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  session.setPermissionCheckHandler(() => false);

  win.webContents.on("will-navigate", (event, url) => {
    if (isAllowedNavigation(url, coreOrigin)) return;
    event.preventDefault();
    if (isExternalHttpsUrl(url)) {
      void shell.openExternal(url).catch(() => undefined);
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalHttpsUrl(url)) {
      void shell.openExternal(url).catch(() => undefined);
    }
    return { action: "deny" };
  });
  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription) => {
    console.error(`page load failed code=${errorCode} ${errorDescription}`);
  });
  win.webContents.on("page-title-updated", (event, title) => {
    // Window title follows the page title live; a blank page title
    // falls back to the default instead of leaving an empty title bar.
    event.preventDefault();
    if (win.isDestroyed()) return;
    const trimmedTitle = title.trim();
    win.setTitle(trimmedTitle.length > 0 ? trimmedTitle : DEFAULT_WINDOW_TITLE);
  });

  win.once("ready-to-show", () => {
    win.show();
    console.log(`desktop window created url=${coreOrigin}`);
  });
  win.on("resize", scheduleWindowStateSave);
  win.on("move", scheduleWindowStateSave);
  win.on("close", () => {
    if (windowStateSaveTimer !== null) {
      clearTimeout(windowStateSaveTimer);
      windowStateSaveTimer = null;
    }
    persistWindowState();
  });
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });

  try {
    await win.loadURL(coreOrigin);
  } catch (err: unknown) {
    // loadURL rejects on ERR_ABORTED etc.; the window (and its Chromium
    // error page) stays so the failure is visible, never silent.
    const message = err instanceof Error ? err.message : "unknown load error";
    console.error(`initial load failed: ${message}`);
  }
}

async function start(): Promise<void> {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }
  app.setName("AgentStore Desktop");
  app.on("second-instance", () => {
    showMainWindow();
  });

  await app.whenReady();

  initialWindowBounds = loadInitialWindowBounds();
  const desktopDir = resolveDesktopDir();
  const target = resolveCoreTarget(process.env);
  if (!target.ok) {
    await failStart("Local Core configuration is invalid.\n" + target.reason);
    return;
  }
  const { coreUrl, healthUrl } = target;
  const coreOrigin = new URL(coreUrl).origin;
  coreUrlForAbout = coreUrl;

  // Window-controls bridge (preload windowControls): sender must be the
  // main window's webContents on the core origin; action allowlisted.
  // Invalid sender/action resolves false (preload also fails soft).
  ipcMain.handle("desktop-window", async (event, action: unknown): Promise<boolean> => {
    try {
      const win = mainWindow;
      if (win === null || win.isDestroyed() || event.sender !== win.webContents) return false;
      const frameUrl = event.senderFrame?.url;
      if (frameUrl && new URL(frameUrl).origin !== coreOrigin) return false;
      if (!isDesktopWindowAction(action)) return false;
      switch (action) {
        case "minimize":
          win.minimize();
          return !win.isDestroyed();
        case "toggle-maximize":
          if (win.isMaximized()) win.unmaximize();
          else win.maximize();
          return !win.isDestroyed();
        case "close":
          win.close();
          return true;
        case "is-maximized":
          return win.isMaximized();
        default:
          return false;
      }
    } catch {
      return false;
    }
  });

  let healthy = await probeCore(healthUrl);
  if (healthy) {
    console.log(`attached to existing core at ${coreUrl}`);
  } else {
    const plan = resolveCoreSpawn({
      desktopDir,
      env: process.env,
      fileExists: existsSync,
    });
    if (!plan.ok) {
      await failStart(`Local Core did not start.\n${plan.reason}`);
      return;
    }
    spawnCore(plan);
    healthy = await waitForCore(healthUrl, spawnedCore);
    if (!healthy) {
      await failStart(
        `Local Core did not start within 10 seconds.\n` +
          `Check that Node.js is on PATH and that port ${plan.port} is free, then try again.`,
      );
      return;
    }
    console.log(`spawned core healthy at ${coreUrl}`);
  }

  // Core token (D-01 gate): inject ONLY when this app spawned the core
  // (N-02 fake-core harvest guard). The core generates core-token.txt
  // before it starts listening, so by health-ok it exists on the spawn
  // path; brief retry covers FS settling. Attached cores get no token —
  // the shell prompts the user to paste it instead. Boolean-only log.
  if (shouldInjectCoreToken(spawnedCore !== null)) {
    const tokenPath = resolveCoreTokenFilePath(process.env, process.platform, homedir());
    for (let attempt = 0; attempt < 10 && loadedCoreToken === null; attempt += 1) {
      try {
        const raw = readFileSync(tokenPath, "utf8").trim();
        if (raw) loadedCoreToken = raw;
      } catch {
        // not written yet — retry below
      }
      if (loadedCoreToken === null) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }
  console.log(`core token loaded: ${loadedCoreToken !== null}`);

  const iconPath = resolveIconPath({ desktopDir, fileExists: existsSync });
  Menu.setApplicationMenu(buildMenu(shouldEnableDevTools(process.env)));
  createTray(iconPath);

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  app.on("activate", () => {
    void createWindow(coreOrigin, coreUrl, iconPath).catch(() => undefined);
  });
  app.on("before-quit", () => {
    stopSpawnedCore();
  });

  await createWindow(coreOrigin, coreUrl, iconPath);
}

if (process.versions.electron !== undefined) {
  void start().catch(() => {
    console.error("AgentStore Desktop failed to start.");
    app.exit(1);
  });
} else {
  console.error(
    "AgentStore Desktop main must run inside Electron (got a plain Node.js invocation).",
  );
}

