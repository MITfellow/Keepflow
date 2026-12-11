# ADR-0017: Phase 2 scope (Excellence Audit + Desktop/Local Core + Agent CLI); companions absent

- **Status:** accepted (scope); proposed (native-wrapper follow-up)
- **Date:** 2026-12-11
- **Owner:** coordinator
- **Related:** `docs/evidence/phase2-cp1.md` (Checkpoint 1), ADR-0007/0011 (absent-companion pattern), ADR-0012 (CLI verb arbitration), ADR-0014 (secret handles — token custody analogy)

## Context

Phase 2 was commissioned as three programs: **A** Excellence Audit, **B** Desktop + Local Core, **C** Agent CLI, "heavy work to build", with a Checkpoint-1 gate (as-built/baseline/traceability) before dependent builds. The commissioning text referenced companion documents under `docs/inputs/`; that directory does not exist in this repo (verified 2026-12-11, same pattern as ADR-0007/0011). Per the established precedent, the in-repo record (PROGRESS, TRACEABILITY, ADRs 0001–0016, code) plus this ADR is the operative truth. Any pasted-text detail that conflicts with measured environment facts loses to the facts and is recorded here.

Measured environment facts at CP1 (2026-12-11, Verified):

- Disk free on C: **7.6 GB** (was 13.3 GB at planning). A Rust/Tauri toolchain plus WebView2 deps, or an Electron distribution build, does not credibly fit alongside the existing tree without owner-provided space/CI.
- No Rust toolchain (Windows or WSL2); no Go on PATH (the portable Go under `%TEMP%\opencode\go-sdk` did not survive the session restart).
- Baseline is green: root `pnpm verify` exit 0 on 2026-12-11 (commit `34656af`); `pnpm audit --prod` clean.
- Existing assets already cover much of B/C's intent: `services/runtime-host` (durable execution host), `packages/cli` (agent + portal verbs, emulator, doctor), portal clients (`@agentstore/sdk`, `agentstore_sdk`).

## Decision

### Program A — Excellence Audit (docs-only, read-only on code)

Independent fresh-context audit across security posture, reliability (timeouts/idempotency/retries), performance evidence, accessibility residuals, docs-vs-code accuracy, dependency hygiene, and test determinism. Output: `docs/excellence-audit.md` with severity-ranked findings (evidence `file:line`, recommendation, suggested fix owner). No code changes in A; fixes land as follow-up slices so A stays independent (author ≠ reviewer).

### Program B — Desktop + Local Core (v1: local daemon + served shell)

- New deployable `services/local-core` (`@agentstore/local-core`, TypeScript, **zero new dependencies**): a loopback-only companion daemon on `127.0.0.1:4317` (configurable) that (1) holds the user's portal API token (custody: never returned to the browser, never logged — the desktop analogue of ADR-0014's host-held handles), (2) proxies catalog reads to the configured cloud API with timeouts and size caps, (3) discovers local agent projects on disk, and (4) serves the desktop shell UI itself.
- `apps/desktop` is **not** created in v1. The shell is static assets served by local-core (`GET /`, `/app.js`, `/app.css`), CSP `default-src 'self'`, no CORS, Host-header allowlist, loopback bind only.
- Local *execution* of agents by the core (embedding the runtime-host coordinator) is explicitly **out of v1** and gated on a follow-up ADR — the coordinator already exists as a tested service; embedding it needs a sandbox-host decision (ADR-0004 revisit) that must not be smuggled into B v1.
- A native wrapper (Tauri/Electron) is a recorded follow-up once disk/toolchain constraints change; the daemon contract (below) is wrapper-agnostic so the shell survives that migration.

### Program C — Agent CLI (extend `packages/cli`, no parallel CLI)

ADR-0012 already arbitrates verbs (`agentstore test` = portal remote test; agent-authoring verbs under `agentstore agent …`). C adds, inside the existing CLI only:

- `agentstore local status [--json]` — probe the local core (health/status); honest "not running" state with the start command.
- `agentstore local pair --token-env <VAR> [--cloud-url <url>]` — pair the core with a portal token read from an environment variable (never from argv, never echoed).
- `agentstore doctor [--json] [--strict]` — node version, cloud API `/readyz`, local-core health, token-env presence; `--strict` makes an absent core a failure.

### Local Core contract v1 (frozen for B/C at CP1)

Loopback HTTP, JSON. Mutating routes require header `x-agentstore-core: 1` and `Content-Type: application/json`; all routes require `Host` ∈ {`127.0.0.1:<port>`, `localhost:<port>`} (DNS-rebinding guard) else 403. No CORS headers are ever emitted.

| Route | Behavior |
|---|---|
| `GET /v1/health` | `{status:"ok", service:"local-core", version, uptimeMs}` |
| `GET /v1/status` | `{paired, cloudBaseUrl, cloudReachable, localAgents}` — never includes the token |
| `POST /v1/pair` `{token, cloudBaseUrl?}` | stores token in the data-dir config (mode `0600` best-effort); returns `{paired:true, cloudBaseUrl}` |
| `GET /v1/agents` | 409 `{code:"not_paired"}` when unpaired; else proxies `GET {cloud}/v1/agents` with the paired Bearer token, 5 s timeout, 1 MiB body cap, status passthrough |
| `GET /v1/local-agents` | scans configured dirs (env `LOCAL_CORE_AGENTS_DIRS`, default `./agents` relative to cwd) depth ≤2, ≤200 entries, no symlink following; returns `{name, path, hasManifest}` per project dir containing `manifest.json` or `agentstore.toml` |
| `GET /`, `GET /app.js`, `GET /app.css` | desktop shell assets |

Config/data dir: env `LOCAL_CORE_DATA_DIR`, default `%LOCALAPPDATA%\AgentStore\local-core` (Windows) / `~/.local/share/agentstore-local-core`. Cloud base URL: env `LOCAL_CORE_CLOUD_URL`, default `http://127.0.0.1:8080`. Port: env `LOCAL_CORE_PORT`, default `4317`.

## Consequences

- Positive: B/C build in parallel with disjoint ownership (`services/local-core/**` vs `packages/cli/**`); no new deps; no toolchain installs; everything verifiable locally end-to-end (pair → status → catalog proxy → shell).
- Negative: v1 desktop is a browser-served shell, not a native app; local execution deferred. Both are stated on the shell itself — no fake "native app" claims.
- Reversibility: high. local-core is additive; removing it touches no existing routes, tables, or packages.
- Follow-ups: native-wrapper ADR (needs disk/toolchain decision); local-execution embedding ADR (needs sandbox-host decision); A-findings fix slices.

## How to revisit

Supersede by a new ADR when (a) disk/toolchain constraints change, (b) the sandbox-host decision lands, or (c) the commissioning pasted text is supplied and materially changes scope — in case (c), diff it against this ADR section-by-section and record deltas before coding.
