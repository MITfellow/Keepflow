/**
 * Sandboxed preload (v1): exposes a frozen, read-only bridge object
 * so the shell page can tell it is running inside AgentStore Desktop
 * and can request basic window controls. No fs and no general IPC:
 * the only IPC is (a) a one-way `desktop-action` listener (main →
 * page `postMessage`, validated against the fixed action list below)
 * and (b) a narrow invoke surface, `ipcRenderer.invoke(
 * "desktop-window", action)`, reachable only through the four
 * argument-free `windowControls` methods below — the page cannot
 * pass a raw channel or action string through this bridge.
 *
 * Window-control contract: `action` is one of `minimize`,
 * `toggle-maximize`, `close`, `is-maximized`, validated locally
 * against that allowlist before any IPC (an invalid action resolves
 * `false` without invoking). The main process MUST still validate
 * the sender (`event.sender` is the owned window's `webContents`,
 * from the pinned core origin) and the action against the same
 * allowlist before acting — preload validation is defense in depth,
 * not the trust boundary. The handler (added by the coordinator in
 * the next slice) must resolve a boolean: `true` when the action
 * was taken; for `is-maximized`, the window's current maximized
 * state (so `false` there means "not maximized" or "request failed"
 * — the page cannot tell them apart, by design of this surface).
 *
 * Until that handler is registered, `ipcRenderer.invoke` rejects
 * with an `Error` (no handler registered for the channel). Every
 * `windowControls` method therefore catches rejections (and treats
 * non-boolean results as failure) and resolves `false`, so the page
 * never sees an uncaught rejection from this bridge.
 *
 * No Node APIs beyond `process.argv` / `process.platform` (the values
 * the main process passes via `additionalArguments`) — the served
 * shell does not need more in v1, and every future addition must be
 * justified per-API.
 *
 * This file compiles to CommonJS (`dist/preload.js`, marked by the
 * generated `dist/package.json`): sandboxed preload scripts are
 * loaded by Electron's sandbox module loader, which requires
 * CommonJS.
 */
import { contextBridge, ipcRenderer } from "electron";

function argumentValue(prefix: string): string | undefined {
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit !== undefined && hit.length > prefix.length
    ? hit.slice(prefix.length)
    : undefined;
}

const version = argumentValue("--agentstore-version=") ?? "0.1.0";
const coreUrl = argumentValue("--agentstore-core-url=") ?? "";
const coreToken = argumentValue("--agentstore-core-token=") ?? null;

// Window-control actions for the `desktop-window` invoke channel.
// Duplicated here for the same reason as the desktop-action guard
// below: the sandboxed preload must stay self-contained.
type WindowControlAction =
  | "minimize"
  | "toggle-maximize"
  | "close"
  | "is-maximized";

function isWindowControlAction(value: unknown): value is WindowControlAction {
  return (
    value === "minimize" ||
    value === "toggle-maximize" ||
    value === "close" ||
    value === "is-maximized"
  );
}

/**
 * Invoke one allowlisted window action in main. Never rejects:
 * an invalid action resolves `false` without IPC, and any invoke
 * rejection (e.g. no handler registered yet) or non-boolean result
 * also resolves `false` — the page sees a plain `Promise<boolean>`.
 */
async function invokeWindowControl(action: unknown): Promise<boolean> {
  if (!isWindowControlAction(action)) return false;
  try {
    const result: unknown = await ipcRenderer.invoke("desktop-window", action);
    return result === true;
  } catch {
    return false;
  }
}

contextBridge.exposeInMainWorld(
  "agentstoreDesktop",
  Object.freeze({
    version,
    platform: process.platform,
    coreUrl,
    // Per-install core token for the served shell's API calls (D-01 gate).
    // Read fresh via this call; never persisted by the preload itself.
    getCoreToken: () => coreToken,
    windowControls: Object.freeze({
      minimize: (): Promise<boolean> => invokeWindowControl("minimize"),
      toggleMaximize: (): Promise<boolean> =>
        invokeWindowControl("toggle-maximize"),
      close: (): Promise<boolean> => invokeWindowControl("close"),
      isMaximized: (): Promise<boolean> => invokeWindowControl("is-maximized"),
    }),
  }),
);

// Menu actions (lib.ts MENU_ACTIONS) forwarded to the served page as
// window messages. The guard is duplicated here on purpose: the
// sandboxed preload must stay self-contained, so it cannot import
// lib.ts at runtime beyond what tsc emits alongside it.
function isDesktopAction(value: unknown): boolean {
  return value === "new-chat" || value === "focus-composer";
}

// This package compiles without the DOM lib, so `window` is typed
// structurally here; in the renderer `globalThis` is the window.
const pageWindow = globalThis as unknown as {
  postMessage(message: unknown, targetOrigin: string): void;
  location: { origin: string };
};

ipcRenderer.on("desktop-action", (_event, action: unknown) => {
  if (isDesktopAction(action)) {
    pageWindow.postMessage(
      { type: "agentstore-desktop", action },
      pageWindow.location.origin,
    );
  }
});
