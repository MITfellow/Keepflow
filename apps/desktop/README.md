# AgentStore Desktop (`@agentstore/desktop`)

Electron shell v1 for the Local Core loopback UI. It does not render
its own interface: it attaches to (or spawns) the Local Core daemon
and loads the shell the core already serves
(status / threads / agents / tasks) in one sandboxed Chromium window.

## Decision note (for the coordinator's ADR)

ADR-0018 deferred a native shell pending a spike. The owner then
directed full focus to Desktop, with Electron chosen for v1:

- Chromium rendering consistency with the web shell (the served UI is
  HTML/CSS/JS; no re-implementation, no WebView version skew).
- No Rust toolchain required (the deferred option's main local cost).

Measured during this build (2026-12-12, Windows 11, Node v22.22.1,
pnpm 10.20.0):

| Metric | Value |
| --- | --- |
| Electron installed | **32.3.3** (`^32.3.3` in this package's devDependencies, resolved by pnpm into the root lockfile) |
| Disk free before install | 7,520,239,616 bytes |
| Disk free after `pnpm add` + binary download | 7,123,714,048 bytes |
| Install disk delta | **396,525,568 bytes (~378 MiB)** — includes the Electron distribution (277,684,061 bytes / 73 files, `electron.exe` alone 186,328,576 bytes) plus pnpm's hardlinked store entries for this package's devDependencies |
| Window-creation smoke | process alive ≥10s; `desktop window created url=…` logged; attach and spawn paths both verified (see below) |

Known install caveat: the root `package.json` pins
`pnpm.onlyBuiltDependencies: []`, so pnpm 10 ignores Electron's
postinstall binary download. The binary was fetched by running
Electron's own installer inside this package:

```powershell
node apps/desktop/node_modules/electron/install.js
```

The root `package.json` now lists `electron` in
`pnpm.onlyBuiltDependencies`, so a fresh `pnpm install` performs the
download; the manual step above remains as a fallback if a local
install was made before that change. Root files were out of scope for
the original build and were not edited by it.

## Prerequisites

- Node.js ≥22 on `PATH` (the shell spawns the core with `node`).
- pnpm workspace install from the repo root (`pnpm install`).
- Local Core built once (the shell loads `services/local-core/dist/index.js`):

```powershell
pnpm --filter @agentstore/local-core build
```

## Run

```powershell
pnpm --filter @agentstore/desktop build   # tsc + dist/package.json marker
pnpm --filter @agentstore/desktop start    # build, then `electron .`
```

Behaviour:

1. Single-instance lock — launching again focuses the running window.
2. Probe `GET /v1/health` on the resolved core target:
   - healthy → **attach** (the pre-existing core is never signalled);
   - unhealthy → **spawn** `node services/local-core/dist/index.js`,
     poll health up to 10s at 250ms intervals.
3. Open the window at the exact core origin. Closing the window
   quits the app: a core this process spawned stops with it; an
   attached core keeps running.

## Menu, IPC actions and window state

Application menu (single template on all platforms; Windows-first —
macOS app-menu conventions are out of scope, see Honest limits):

| Menu | Item | Effect |
| --- | --- | --- |
| File | New Chat (`CommandOrCtrl+Shift+O`) | Sends the `new-chat` desktop action to the page. |
| File | Focus Composer (`CommandOrCtrl+L`) | Sends the `focus-composer` desktop action to the page. |
| File | Reload / Quit | Standard Electron roles. |
| View | Toggle Developer Tools | Present only when `AGENTSTORE_DESKTOP_DEVTOOLS=1`. |
| View | Reset Zoom / Zoom In / Zoom Out | Standard Electron zoom roles; always present. |
| Help | About AgentStore Desktop | Version, core URL and platform dialog. |

Menu actions travel main → preload → page: the main process sends
`desktop-action` over IPC with one of the fixed `MENU_ACTIONS` values
(`"new-chat"`, `"focus-composer"` in `src/lib.ts`); the sandboxed
preload validates the value against the same list (duplicated inline
so the preload stays self-contained) and re-posts it as a same-origin
window message:

```js
window.addEventListener("message", (event) => {
  if (event.origin !== window.location.origin) return;
  if (event.data?.type !== "agentstore-desktop") return;
  // event.data.action is "new-chat" or "focus-composer".
});
```

Window bounds persist best-effort to `window-state.json` in Electron's
`userData` directory (`app.getPath("userData")` — on Windows,
`%APPDATA%\AgentStore Desktop\window-state.json`; exact location
depends on the platform/app name). The file is read at startup
(width/height clamped to 400–3840 / 300–2160, `x`/`y` kept only within
−10000–10000; corrupt or partial files fall back to 1280×820) and
rewritten on `resize`/`move` (debounced 500ms) and on window `close`.
A failure to read or write it never blocks startup or shutdown.

## Environment variables

| Variable | Effect |
| --- | --- |
| `AGENTSTORE_DESKTOP_CORE_URL` | Full loopback origin override, e.g. `http://127.0.0.1:4317`. Must be `http:`, `127.0.0.1`/`localhost`, no credentials/query/path — invalid values fail closed with an error dialog. Wins over `LOCAL_CORE_PORT`. |
| `LOCAL_CORE_PORT` | Port used both to probe and (when spawning) as the child's listen port. Default `4317`. |
| `AGENTSTORE_DESKTOP_DEVTOOLS` | `1` enables the View → Toggle DevTools menu item. Unset otherwise. |
| `LOCAL_CORE_DATA_DIR`, `LOCAL_CORE_CLOUD_URL`, `LOCAL_CORE_AGENTS_DIRS`, `AGENTSTORE_HOME` | Passed through to a spawned core unchanged (see `services/local-core` config). |

## Security model

- `nodeIntegration: false`, `contextIsolation: true`, `sandbox: true`.
- Preload exposes only a frozen `{ version, platform, coreUrl }`
  object via `contextBridge` — no IPC invoke surface. Its one
  listener forwards validated menu actions (`new-chat`,
  `focus-composer`) to the page as same-origin window messages; no
  invoke/handle surface exists for the page to call into.
- Navigation is pinned to the exact core origin (`src/lib.ts`
  `isAllowedNavigation`, unit-tested incl. port mismatch and the
  `http://127.0.0.1@evil` userinfo trick). Denied `https:` links open
  in the OS browser; everything else is silently dropped. New
  windows are always denied in-app.
- All web permissions denied (`setPermissionRequestHandler` and
  `setPermissionCheckHandler` both refuse).
- CSP comes from the core's shell headers; the shell sets none itself.
- Menu is explicit by construction: File (New Chat, Focus Composer,
  Reload, Quit), View (DevTools only when opted in, plus zoom
  roles), Help (About). No default Electron menu items beyond the
  roles named here.
- The shell never kills a core it did not spawn.

## Layout

```text
src/lib.ts      pure helpers (target/spawn/icon resolution, navigation policy, menu actions, window-state parse/bounds) — unit-tested
src/main.ts     Electron main process (singleton, core lifecycle, window + saved bounds, tray, menu)
src/preload.ts  sandboxed contextBridge identity object + validated desktop-action forwarder
test/desktop.test.ts
scripts/write-dist-package.mjs   marks dist/ as CommonJS for the build output
```

Build output is CommonJS `dist/*.js` (the formats Electron's main
loader and sandbox preload loader accept unconditionally), with a
generated `dist/package.json` (`{"type":"commonjs"}`) because the
package itself is `"type": "module"`. `dist/` is generated — never
edit it by hand; run `pnpm build`.

## Icon

Reused as-is, no new artwork: `apps/web/public/logo.png`
(512×464 PNG; identical copies exist at `apps/web/src/app/icon.png`
and `apps/marketing/public/logo.png`). Resolution order is
`apps/desktop/assets/icon.png` (future bundled asset) → web public
logo → web app icon. Window and tray share the resolved icon.

## Honest limits (v1)

- **Dev-repo run only.** The core entrypoint is resolved relative to
  the repo layout (`../../services/local-core/dist/index.js`).
  Packaged runs (`resources/` siblings), installers, code signing,
  auto-update, and uninstall are not implemented.
- **Windows-first.** Verified on Windows; tray/menu behaviour on
  Linux/macOS is implemented on the same Electron APIs but was not
  exercised. One menu template serves every platform, so macOS
  app-menu conventions (a dedicated app menu with its standard
  labels/roles) are not followed; macOS quit semantics follow
  Electron defaults.
- Closing the window quits the desktop app (and a desktop-spawned
  core). There is no "run in background" mode in v1; an attached
  core started elsewhere keeps running, which is how the daemon
  survives independently.
- The preload bridge identity object is informational only; the
  served shell does not consume it yet. Menu actions are forwarded
  as `{ type: "agentstore-desktop", action }` window messages — a
  served shell without a `message` listener simply ignores them, so
  New Chat / Focus Composer do nothing until the page listens.
- Saved window position is restored as-is (within the clamp ranges
  in `src/lib.ts`); it is not checked against the displays connected
  at launch, so a position saved on another monitor may reopen
  off-screen. Delete `window-state.json` (see above) to reset to
  the 1280×820 default.
- No screenshot/visual verification was possible in the build
  environment; launch evidence is the process-stays-up + health +
  stdout-log smoke described above.
