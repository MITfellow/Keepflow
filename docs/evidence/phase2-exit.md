# Phase 2 exit evidence — A (audit) + B (local core) + C (CLI) + audit fixes

- **Date:** 2026-12-11
- **Gate:** ADR-0017 scope; CP1 at `docs/evidence/phase2-cp1.md`.
- **Verified:** root `pnpm verify` **exit 0** after all Phase 2 changes (log retained in session temp as `root-verify-p2final.log`); `pnpm audit --prod` clean at CP1.

## Delivered

| Program | Deliverable | Evidence |
|---|---|---|
| A | `docs/excellence-audit.md` (A-01…A-18) + `docs/evidence/phase2-audit.md`; grades Security B+, Reliability B−, Performance C, Accessibility C+, Docs D+, Dependencies A−, Determinism B+; overall B− (Inferred). 0 critical, 2 high, 7 medium, 9 low. | audit docs; CP1 baseline re-checks |
| B | `@agentstore/local-core` (`services/local-core/**`): loopback daemon, token custody (never returned/logged), cloud catalog proxy (5 s timeout, 1 MiB cap, redirect-manual), local-agent discovery (no symlink follow), served desktop shell (strict CSP, Host allowlist, core-header guard). **21/21 tests.** | B agent report; coordinator live smoke (health 0.1.0, pair→status paired, proxy 200 vs real API, shell CSP exact) |
| C | `agentstore local status/pair`, extended `doctor [--json] [--strict]` in `packages/cli/**` (legacy `agent doctor` preserved). **81/81 CLI tests** (13 new). Live smoke: pair exit 0 (token absent from output), status human+json, `doctor --strict` exit 0 against running core+API. | C agent report; coordinator-integration smoke |

Coordinator integration fixes: root `verify` now includes local-core typecheck+test; CLI start-hint corrected to the real `build && start` commands (B ships no `dev` script); local-core version `0.0.0` → `0.1.0`; lockfile importer entry for the new package (typescript 5.9.3 / vitest 3.2.7 reused, no new versions).

## Audit fixes applied this round (coordinator, reproduce-first)

- **A-01 (High) — duplicate listings after second publish. Fixed + regression test.**
  Reproduced live before fix (`listCatalog total: expected 2 to be 1` with v1+v2 published). Root cause: `publishedRows` (`apps/api/src/catalog/service.ts`) and `searchAgents` (`apps/api/src/search/service.ts`) returned one row per published *version*; approve/scheduled-publish/rollback all leave prior versions `published`. Fix is read-side latest-per-agent (greatest `publishedAt`, then `createdAt`, then version; rollback re-stamps `publishedAt` so it becomes current again — history untouched), plus slug dedupe in `autocomplete`. Regression test in `catalog/service.test.ts` ("A-01: second published version…") asserts catalog total=1 with v2 tagline/version and search total=1 via a unique tagline token. Targeted suites 12/12, API typecheck clean, full verify exit 0.
- **A-08 (Medium, closes D3) + A-11 (Low, token part) — contrast tokens aligned (`packages/ui` + `apps/web` together, per tokens header rule).** Measured: light `--text-3 #6e6e73` = 5.07:1 white / 4.66:1 grouped (supersedes web `#767676` 4.54/4.17 — grouped failed AA); dark `--text-3 #9a9aa0` = 6.08:1 `#1c1c1e` / 4.98:1 `#2c2c2e`; ui `--warning #b25e00` → `#9a4e00`; `--line-strong` synced to web fixed values (light `rgba(0,0,0,0.45)`, dark `rgba(255,255,255,0.38)`). Developer inherits ui `--text-3` (no override) so portal placeholders now pass; review has no `--text-3` consumers of the old value (own globals unchanged except earlier border fix).
- **A-02 (High) — partial:** `TRACEABILITY.md` now carries a superseded-status banner (pre-M0 plan snapshot; status record is PROGRESS + `docs/evidence/`). Full 214 R + 217 P row expansion remains follow-up A-02 — not faked.

## Recorded follow-ups (not fixed here, not hidden)

From `docs/excellence-audit.md`: A-03 outbox poison-pill attempts/backoff/dead-letter; A-04 unique `(organization_id, outbox_event_id)` webhook dedupe constraint; A-05 multi-instance challenge/idempotency stores (decision before replicas); A-06 SQL-side catalog pagination; A-07 regenerate `docs/openapi.generated.json` + drift gate; A-09 clean load soak on a large synthetic catalog; A-10/A-12…A-18 low items; A-02 row expansion. Standing owner items unchanged: Render/provider launch actions (`docs/LAUNCH.md` §B/§C), physical FIDO2 pass, manual screen-reader pass, billing-hold integration, rollout-% install bucketing, machine-token membership edge.

## Honest limits

- Local Core v1 does not execute agents locally (cloud execution only; shell states this). Native desktop wrapper deferred (disk 7.6 GB free, no Rust — ADR-0017).
- Shell visual QA at 375/768/1280 not run (HTTP/header/content assertions only).
- Audit A-01…A-18 beyond A-01/A-02/A-08/A-11-token are findings, not fixes; severities are the auditor's, spot-verified by coordinator for the fixed items only.
