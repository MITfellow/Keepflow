# ADR-0022: Desktop shell — Electron v1 (measured), Tauri deferred

- **Status:** accepted (v1 shell choice); packaged installer/signing deferred
- **Date:** 2026-12-12
- **Owner:** coordinator
- **Related:** ADR-0017 (browser shell stand-in), ADR-0018 (spike deferred), `apps/desktop/README.md` (builder measurements), P2 §8.2/§9.4

## Context

Owner directed full-focus Desktop (2026-12-11). Constraints measured on this machine: Windows 11 only test host, no Rust toolchain, disk free 7.01 GiB before install, no code-signing certificates. Candidates per P2 §8.2: Electron-class shell, Tauri (needs Rust + WebView2), fully native per-OS (no shared UI). The Local Core already serves the entire UI surface over loopback HTTP with strict CSP, so the shell's job is window/tray/lifecycle mediation, not rendering a second UI.

## Decision

**Electron 32.3.3 shell (`apps/desktop`, `@agentstore/desktop`) hosting the Local Core shell UI unchanged.** Measured on this machine (builder-verified): install delta **378 MiB** (electron dist 265 MiB), single-instance + tray + attached-or-spawned core lifecycle both launch-smoked live (attach to healthy :4317 left it running; spawn on :4319 self-terminated on quit). Security posture: `contextIsolation`, `sandbox:true`, `nodeIntegration:false`, navigation pinned to the exact core origin, all permissions denied, window-open denied (https → OS browser), frozen typed preload bridge with no IPC surface. Root `pnpm.onlyBuiltDependencies` gains `electron` so fresh installs fetch the binary via its postinstall (previously manual).

Tauri remains the recorded alternative if/when a Rust toolchain + per-OS CI exist and bundle size/startup measurements favor it; the shell/core contract (loopback HTTP + static UI) is identical under either, so migration cost is the window layer only.

Deferred honestly: packaged installers (MSIX/MSI/AppImage), signing/notarization (no certificates), auto-update (needs signed manifests + update server, P2 §9.4), Linux/macOS tray/menu verification (Windows-first here).

## Consequences

- Positive: real application window today, reusing the tested shell (threads, tasks composer, approvals surface) with zero UI rewrite; core lifecycle (spawn-if-absent, attach-if-running) proven both ways.
- Negative: +378 MiB on a tight disk; Electron runtime memory higher than Tauri would be; dev-repo run only until packaging slice.
- Reversibility: high — `apps/desktop` is additive; deleting it returns to browser-shell operation unchanged.

## How to revisit

Supersede when: Rust toolchain + macOS/Linux CI land (re-measure Tauri), signing certs exist (packaging slice), or Electron memory/startup budgets (P2 §9.2) measurably miss on reference hardware.
