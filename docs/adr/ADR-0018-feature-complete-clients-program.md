# ADR-0018: Feature-complete clients program — briefs, precedence, build order, environment limits

- **Status:** accepted (scope and order); proposed spikes noted inline
- **Date:** 2026-12-11
- **Owner:** coordinator
- **Related:** `docs/clients/FEATURE-MATRIX.md`, `docs/clients/JOURNEYS.md`, `docs/clients/REFERENCE-STUDY.md`, `docs/clients/session-model.md`; ADR-0004 (WSL2 sandbox), ADR-0012 (CLI verbs), ADR-0014/0015 (secret handles, approval binding), ADR-0017 (Local Core v1)

## Context

The owner supplied two briefs in chat on 2026-12-11 and directed: build the full Claude-Code-like agent harness first (`agentstore` — install package, run it, full interactive run), and make Desktop use the same CLI/engine.

- **Brief F** (Feature-Complete Product Prompt): feature catalog + behavior spec for CLI and Desktop (its §§4–10), extension ecosystem, usability program (§3.1 matrix/journeys/reference study first, six checkpoints).
- **Brief P2** (Phase 2 Master Build Prompt): Excellence audit (Program A, largely executed 2026-12-11), Desktop (Program B, v1 = Local Core daemon + shell per ADR-0017), Agent CLI (Program C, portal verbs), hostd/Local Core architecture, cloud changes C-1…C-17, milestones A0–A3/L0–L3/D1–D4/C1–C3/X/F.

Companion files under `docs/inputs/` do **not** exist in this repo (verified 2026-12-11). Per both briefs ("if any is missing, say so and continue with the code as the source of truth"), the operative companions are: the two chat-supplied briefs (this ADR records their receipt), the in-repo record (PROGRESS, ADRs 0001–0017, `docs/evidence/`, code, tests). Earlier "Phase 2" work (ADR-0017/Audit A/B/C) maps to P2 Programs A/B/C foundations, not to the full P2 milestone ladder — the naming collision is recorded here to avoid confusion: **P2-L\* milestones below are the master-prompt ladder; ADR-0017's A/B/C were the first tranche.**

Precedence (per Brief F §1, adopted): feature completeness and interaction behavior → Brief F wins; security architecture, sandboxing, privacy, distribution mechanics → Brief P2 wins; conflicts → new ADR + owner decision. Known tensions found at intake (none blocking tranche 1):

1. **TUI technology** (F §10.2: decide TS-TUI vs Rust by measurement). Tranche 1 uses a zero-dependency `readline` REPL embedded in the existing TS CLI — no new dependency without the spike. Ink-class or Rust TUI remains an open spike (Checkpoint 3 territory).
2. **hostd process split** (P2 §7: separate daemon, LHAPI over socket). Tranche 1 embeds the existing Emulator/coordinator engine in the CLI process behind a session interface (`packages/cli/src/harness.ts`) so Desktop can adopt the same interface later; extracting the daemon is P2-L2/L3, recorded as a deviation with rationale (one engine first, split second — avoids building the socket before the session model is proven in two clients).
3. **Desktop shell** (F §8 / P2 §8: Electron-class vs Tauri vs native, measure first). No native shell exists; ADR-0017's browser-served shell stands until disk/toolchain/CI allow the spike. Desktop "uses the CLI" in tranche 1 means: same session engine interface + same Local Core contract; the full thread UI is D1+.

## Environment limits (verified 2026-12-11, stated plainly)

- **One test OS:** Windows 11 (this machine). No macOS/Linux build or test capability locally; per-OS sandbox guarantees (§7.6) and desktop packaging (§9.1) **cannot be verified here** — they require CI runners or hardware and will be labelled unproven until then. Existing WSL2 sandbox adapter (ADR-0004) is the only proven local isolation on this host; fail-closed `not_configured` elsewhere is correct behavior, not a gap to paper over.
- Disk free 10.4 GB; Node 22.22.1, Python 3.11.9; no Rust toolchain; Go not on PATH.
- No code-signing certificates (macOS notarization / Windows Authenticode impossible here); pipelines can be built with test certs, signing itself is an owner/CI action.
- Live cloud dependencies (model/payment providers) remain owner-configured per `docs/LAUNCH.md`; local harness runs use existing test/echo gateways unless keys are provided — never faked.

## Decision

1. **Constants** (single definitions, rename-everywhere): command `agentstore`; desktop `AgentStore Desktop`; engine daemon `hostd` (today: embedded harness engine + `services/local-core` companion daemon). Canonical block in `docs/clients/session-model.md`.
2. **Checkpoint order:** CP1 = feature matrix + journeys + reference study + this ADR (in progress); CP2 = shared session model end-to-end in CLI (Desktop thread view follows at D1); CP3 = CLI feature-complete; CP4 = Desktop feature-complete; CP5 = extensions; CP6 = final usability/quality evaluation. (Brief F numbering.)
3. **Tranche 1 (this build):** CP1 docs + CLI harness v1 in `packages/cli` — interactive REPL (embedded engine, approvals, sanitization, trust prompt, modes as client-side policy), headless `-p` with stable exit codes, slash-command subset with honest "not in v1" for the rest. Desktop reuses the same Local Core contract; no fake thread UI.
4. **No regressions:** root `pnpm verify` must stay exit 0; existing CLI verbs/tests untouched in behavior.
5. **Security rails carried into v1:** deny-by-default approvals bound to exact action text (ADR-0015), terminal-escape sanitization on all agent output (F §10.10), untrusted-project restricted mode, no secrets in argv/logs, fail-closed sandbox.

## Consequences

- Positive: users get a Claude-Code-like daily driver immediately on the proven engine; Desktop/hostd work builds on a tested session interface instead of twice.
- Negative: v1 REPL is line-based (not a full TUI), modes are client-side policy until the hostd kernel (L2), no File Journal/undo, no cloud Threads (C-1) — all recorded in the feature matrix as partial/missing with owners, never hidden.
- Reversibility: high. Harness is additive (`agentstore` no-args behavior changes from help to REPL — that **is** a behavior change; `--help` remains, and non-TTY/no-args prints guidance, matching Brief F §10.3).

## How to revisit

Supersede sections when: the TUI spike lands, hostd extraction (L2) starts, CI runners for macOS/Linux exist, or signing certs are provided. Conflicts between Brief F and P2 discovered during the matrix audit get their own ADRs before dependent code.
