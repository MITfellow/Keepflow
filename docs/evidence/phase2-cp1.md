# Phase 2 Checkpoint 1 — as-built inventory, baseline, traceability (A0)

- **Date:** 2026-12-11
- **Commit at gate:** `34656af` (D13 follow-ups) on `main`, pushed to `MITfellow/Keepflow`.
- **Gate rule:** no B/C code before this checkpoint. Verdict below.

## Baseline (Verified 2026-12-11)

| Check | Command | Result |
|---|---|---|
| Full gate | `pnpm verify` (web, api serial incl. live-DB flows, contracts, ui, developer, review, arp-spec, codegen drift+snapshot, runtime-host, sdk-ts, sdk-py, lint-ts, agent-ui, tool-servers TS+Py, studio-interpreter, cli, test harnesses, flagships, portal clients) | **exit 0** |
| Pending-batch targeted | api typecheck + vitest `outboxConsumer` + `devEngagement` + `reportsDeadline` + `d13Chaos` (serial, DATABASE_URL set, API relay stopped) | **25/25 passed** |
| Prod dependencies | `pnpm audit --prod` | **clean** ("No known vulnerabilities found") |
| Live servers | API `/readyz`, web `:3100`, developer `:3300`, review `:3301`, marketing `:3200`, docs `:3201` | 200 (web cold-compile confirmed compiling; see recovery note) |

Session-restart recovery note: WSL2 Postgres 18 was restarted (`service postgresql start`, keepalive `sleep infinity`); TCP 5432 verified open from Windows. One wedged storefront dev server (`.next` had been cleared under it) was killed by process tree and restarted clean.

## As-built inventory (measured)

- **Apps (6):** `api` (Fastify), `web` (storefront), `developer` (portal), `review` (console), `marketing`, `docs`.
- **Services (1):** `runtime-host` (ARP durable execution host).
- **Packages (16):** agent-ui, arp-spec, cli, codegen, contracts, lint-ts, portal-client-py/ts, sdk-go, sdk-py, sdk-ts, test-py/ts, tool-server-py/ts, ui.
- **Agents:** `studio-interpreter` + `flagship/` (4 flagships).
- **Migrations:** 33 up files, `0000`–`0032` (`apps/api/drizzle/`), journal complete; runtime-host `0001`–`0004` auto-applied by test setup.
- **Developer API spec:** `docs/portal/openapi-dev-v1.yaml`, ~118 paths (117 at D12 + reports-deadline fields).
- **ADRs:** 0001–0016 accepted; 0017 added at this gate.
- **Demo login:** gated by `NEXT_PUBLIC_DEMO_LOGIN=1` (local `.env.local` only) — must stay unset in production (unchanged constraint).

## Environment constraints (Verified)

| Fact | Evidence |
|---|---|
| Disk free C: 7.6 GB | `Get-PSDrive C` 2026-12-11 |
| Node v22.22.1, pnpm 10.20.0 | `node --version`, `pnpm --version` |
| WSL2 Ubuntu: Node 22.22.1, Python 3.14.4, PostgreSQL 18 cluster | in-distro probes |
| No Rust (`cargo`/`rustc` absent Win+WSL); no Go on PATH (portable Go in `%TEMP%` lost on restart) | `which` probes |
| 4 vCPU, ~7.9 GB RAM in WSL | `nproc`, `free -m` |

Consequence: native-wrapper-first (Tauri/Electron) B is not credible on this machine today — see ADR-0017.

## Traceability status

- `TRACEABILITY.md` still carries the pre-M0 summary row (`R-001…R-214 planned`) at its head while PROGRESS records M0–M14 + SDK M0–M7 + Portal D0–D13 complete. **This is a known docs-accuracy defect** and is assigned to Program A (Excellence Audit) as a finding to repair with owner + evidence, not silently rewritten here.
- Portal/SDK requirement sets live in `docs/portal/01-requirements.md` and `docs/sdk/01-requirements.md` (S-001…S-150), each with evidence files under `docs/evidence/`. Phase 2 programs A/B/C have no R/S numbers yet; B/C acceptance is this ADR + CP1 contract + their test suites.

## Recorded open items entering Phase 2 (not hidden)

- Owner-only Render/provider actions (`docs/LAUNCH.md` §B/§C) — unchanged, still block public launch.
- Physical FIDO2 hardware-key pass; manual screen-reader pass.
- A11y residuals D2–D4 token sequels (D1/D5 fixed; input-border/placeholder/warning contrasts fixed in `34656af` — remaining items per `docs/evidence/d13-a11y.md`).
- Recorded code debts from earlier evidence files (billing-hold integration behind daily caps; rollout-% install bucketing; machine-token membership edge; `carry.memory=false` narrowing; artifact per-file SHA deferred).

## Checkpoint 1 verdict

**PROCEED to B + C builds and A audit in parallel**, under ADR-0017 and the Local Core contract v1 frozen above, with disjoint ownership:

- **A** owns `docs/excellence-audit.md`, `docs/evidence/phase2-audit.md` (read-only on code).
- **B** owns `services/local-core/**` (new package; coordinator adds workspace/root-verify wiring afterwards — B must not edit `pnpm-workspace.yaml`, root `package.json`, or any existing package).
- **C** owns `packages/cli/**` (existing package; additive verbs only).

Entry conditions checked: baseline green (above); contract frozen (ADR-0017); ownership disjoint; no new dependencies approved (B/C stdlib + existing deps only). Exit gate for Phase 2: root `pnpm verify` exit 0 with B/C suites included, live smoke (pair → status → agents proxy → shell 200; CLI doctor/local against the running core), PROGRESS updated.
