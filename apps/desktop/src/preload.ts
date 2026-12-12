/**
 * Sandboxed preload (v1): exposes a frozen, read-only identity object
 * so the shell page can tell it is running inside AgentStore Desktop.
 * No IPC invoke surface and no fs: the only IPC is a one-way
 * `desktop-action` listener (main → page `postMessage`, validated
 * against the fixed action list below). No Node APIs beyond
 * `process.argv` / `process.platform` (the values the main process
 * passes via `additionalArguments`) — the served shell does not need
 * more in v1, and every future addition must be justified per-API.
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

contextBridge.exposeInMainWorld(
  "agentstoreDesktop",
  Object.freeze({
    version,
    platform: process.platform,
    coreUrl,
    // Per-install core token for the served shell's API calls (D-01 gate).
    // Read fresh via this call; never persisted by the preload itself.
    getCoreToken: () => coreToken,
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
