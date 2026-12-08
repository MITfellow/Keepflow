# PROGRESS — AgentStore (master build)

Read this first at the start of every session. Updated after every meaningful unit of work.

## Current state

- **Phase:** Planning complete — **AWAITING OWNER GO-AHEAD** (brief §2.5 checkpoint 1). No production code written yet; nothing to run in this repo yet.
- **Milestone:** pre-M0. Next milestone after go-ahead: **M0 Foundations** (`docs/09-roadmap.md`).
- **Date:** 2026-12-08.

## Done

- Environment inspected (brief §15.2): Windows 11 Pro, i3-7100 2c, 15.9 GB RAM, **13.3 GB free disk (only drive)**, Node 22.22.1, pnpm 10.20.0, git 2.51.0, **no Docker** (owner decision: proceed without), **WSL2 v3 + two Ubuntu distros** (chosen service host + sandbox, ADR-0003/0004), Playwright chromium present (Firefox/WebKit pending download), no Postgres/Redis binaries on Windows side.
- Ambiguity/contradiction/risk list produced (legacy-surface conflict, stack conflict, design-spec conflict, memory-file duplication, git absence, disk/CPU/scope risks) — resolved via checkpoint questions + ADRs.
- Planning docs written: `docs/00-vision.md` … `docs/09-roadmap.md` + `docs/openapi.yaml`.
- ADRs: 0001 location/legacy, 0002 stack, 0003 infra-without-Docker, 0004 sandbox-WSL2, 0005 scope boundaries, 0006 remote agents deferred.
- Legacy repo (`C:\Users\DELL\Desktop\App Store`) Phase-1 UI mechanism finished and verified there (179 tests green, screenshots at 375/768/1280); Phase-2 skipped per owner. Its `docs/progress.md` records the pivot.

## In progress

- Hostile self-review of planning docs (brief §15.4) → findings fixed → final one-page summary to owner → **wait for go-ahead**.

## Next (after go-ahead)

1. M0: pnpm workspace, TS strict, lint/format/typecheck gates, Vitest, Next+Fastify+Drizzle skeletons, WSL service scripts + `scripts/up.ps1`, CI workflow file, OpenAPI pipeline, design tokens package, evidence layout.
2. Then M1…M14 in order (reorder only via ADR), milestone report after each, continue automatically unless told otherwise.

## How to run / test (verified vs planned)

| Thing | State | Command |
|---|---|---|
| This repo | **nothing to run yet (pre-M0)** | — |
| Legacy reference UI | **Verified running** | in `C:\Users\DELL\Desktop\App Store`: `npm test`, `npm run typecheck`, `npm run build`; demo server `node dist/src/server.js` with `PORT=4174`, `AGENTSTORE_DEMO_DATA=true`, `AGENTSTORE_DEMO_AUTH=true` → http://127.0.0.1:4174 |
| WSL services (planned M0) | not built yet | `scripts/up.ps1`, `scripts/test-services.ps1 verify` |

## Known issues / open items

- **No CI activation:** workflow file lands at M0; pushing to GitHub requires owner approval (not yet requested).
- **No API keys yet** (model/payment/SMTP): adapters + honest "not configured" states per brief §14; e2e suites tagged `@real-model` run when a key appears.
- **Disk pressure:** 13.3 GB free; before any milestone that downloads (Firefox/WebKit ≈0.5 GB, deps), check and report actual free space.
- **Design copy:** trust UI must use plain language; every displayed number needs sample size + date or "Not enough runs yet".
- Legacy demo server currently occupies port 4174 (reference only); stop it if M0 needs the port (see RUNBOOK).

## Decisions needing owner (current)

- None pending. (GitHub repo creation will be requested at M0; dependency approvals beyond the brief's default stack will be requested as they arise.)
