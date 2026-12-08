# PROGRESS — AgentStore (master build)

Read this first at the start of every session. Updated after every meaningful unit of work.

## Current state

- **Phase:** Planning complete; hostile review complete and fixed. **Frontend track started** (owner supplied the Frontend/UI Master Build Prompt and said "continue"). Backend M0 still awaits the earlier go-ahead checkpoint — the one-page summary below stands; frontend P0/P1 proceeds per the new brief, stopping at its Checkpoint 1.
- **Milestone:** pre-M0 (backend). Frontend: P0 foundations in progress.
- **Date:** 2026-12-08.

## Done

- Environment inspected (brief §15.2): Windows 11 Pro, i3-7100 2c, 15.9 GB RAM, **13.3 GB free disk (only drive)**, Node 22.22.1, pnpm 10.20.0, git 2.51.0, **no Docker** (owner decision: proceed without), **WSL2 v3 + two Ubuntu distros** (chosen service host + sandbox, ADR-0003/0004), Playwright chromium present (Firefox/WebKit pending download), no Postgres/Redis binaries on Windows side.
- Ambiguity/contradiction/risk list produced (legacy-surface conflict, stack conflict, design-spec conflict, memory-file duplication, git absence, disk/CPU/scope risks) — resolved via checkpoint questions + ADRs.
- Planning docs written: `docs/00-vision.md` … `docs/09-roadmap.md` + `docs/openapi.yaml`.
- ADRs: 0001 location/legacy, 0002 stack, 0003 infra-without-Docker, 0004 sandbox-WSL2, 0005 scope boundaries, 0006 remote agents deferred.
- Legacy repo (`C:\Users\DELL\Desktop\App Store`) Phase-1 UI mechanism finished and verified there (179 tests green, screenshots at 375/768/1280); Phase-2 skipped per owner. Its `docs/progress.md` records the pivot.
- **Hostile self-review complete** (fresh-context subagent, all 22 planning files): 13 blockers, 14 majors, 9 minors — **all fixed and committed** (`docs: hostile review fixes`). Verified clean after fixes: `openapi.yaml` parses (PyYAML, 90 paths, all `$ref`s resolve), 214 unique R-xxx with 214 ACs, no leftover contradiction strings (grep scan empty). One reviewer finding (m7 healthz/readyz "missing") was incorrect — both were already in the spec; verified present.
- **One-page summary to owner** (architecture / top risks / decisions needing input): planning docs committed; stack Next.js+Fastify+Drizzle+pg-boss (ADR-0002), WSL2 services+sandbox (no Docker, owner decision), declarative+code agents only (remote deferred, ADR-0006). Top risks: pg-boss outbox + gVisor/Firecracker availability unverified until M0; disk 13.3 GB free; no GitHub repo yet (CI activation needs owner approval); no model/payment keys (honest not-configured states designed); taxonomy/pricing canonicalization at M2. Decisions needing input: approve GitHub repo creation; approve M0 backend start. Frontend brief (below) now leads until its Checkpoint 1.
- **Frontend P0+P1 built** (`apps/web`, pnpm workspace): exact brief §5 tokens (light+dark), type scale, Tailwind v4 token-only enforcement (custom ESLint rules ban raw hex + arbitrary values — both verified firing), primitives (Button, AddButton + shared zustand install-state, TextField/TextArea/SearchField, Switch/Slider/Chip/Segmented/Checkbox/Radio, Sheet via Radix, Toast/Tooltip, Skeleton, progress), deterministic avatar generator (8 OKLCH tints × 16 glyphs), shell (240px sidebar / 64px rail / 49px tab bar, collapsing Large Title), EN+HI strings for shipped UI, `/design` specimen. `pnpm verify` green (lint, typecheck strict+noUncheckedIndexedAccess, tests passWithNoTests, build; First Load JS 148KB shell routes). Two critique rounds at 390/768/1280/1536 light+dark (20 captures + sheet-open shots in `docs/design/review/`). Decisions recorded in `docs/design/decisions.md` (D-F1…D-F9). **Checkpoint 1: awaiting go-ahead before P2.**
- **Frontend P2–P9 built** (owner: "continue complete all"): typed contract + seeded MSW mock catalog (86 agents/30 teams/40 tools/15 publishers/20 stories/210 reviews, content-QA tests green), run simulator + pure reducer (unit-tested), Discover/Agents/Stories (P3), Agent detail with Try-It + InstallSheet + permissions/versions/reviews (P4), Tools + connect flow + Configure (P5), Run Console + Runs list (P6), Search/Charts/Leaderboards/Publisher/Compare (P7), Teams + WorkflowDiagram (P8), Workspace hub + billing/team/audit/privacy/settings/Plus/auth/utility screens (P9). Application logo integrated per owner direction (boot splash on open, loading mark, sidebar brand, favicon — D-F10). Per-phase critique notes + screenshots in `docs/design/review/`. `pnpm verify` green at the end (lint/typecheck/15 tests/build). README + feature checklist written. Deferred honestly: Storybook install, Playwright E2E suite, Lighthouse CI, full string externalization, vaul gestures, workspace-route JS budget (210–224KB vs 180KB target).
- **P10 completed** (owner: "complete all"): vaul mobile sheets (single-detent, D-F11), Storybook (config + stories for Button/AddButton/Controls/Feedback/Avatar, build verified), Playwright E2E green **24/24** (Chromium desktop/mobile, Firefox, WebKit — browse/try/search/add-agent/keyboard/run-console journeys; suite found+fixed dead row/card AddButtons and a desktop-sheet overflow bug), JS-budget code-splitting (auth ≤180KB; data routes 186–235KB honestly over), Lighthouse local (A11y 100, BP 100, SEO 90, Perf 48 under mock+throttle), contrast/label fixes from audit findings, i18n sweep (detail + hub + try-it externalized EN/HI), sidebar icons modernized (Cpu/PuzzlePiece 24px accent — D-F12), loading logo plain/no-tile per owner (soft shadow in light mode). Root `pnpm verify` green.

## In progress

- **Frontend P0–P9 complete; P10 wrap-up done** (dark audit, Hindi spot-check, README, feature checklist in `docs/design/feature-checklist.md`). Deferred with reasons recorded: Lighthouse CI activation (needs GitHub remote — owner approval), full string externalization beyond detail/hub, pseudo-locale run, workspace-route JS budget (186–235KB vs 180KB target).
- **Backend M0 started** (owner: "continue without stop"): `@agentstore/contracts` extracted (web consumes via shim, zero app churn), `apps/api` Fastify skeleton (`/healthz` ok, `/readyz` 503 fail-closed until DB, `/v1/meta` honest `not_configured` states; 5 inject tests green; runtime smoke verified), `scripts/up.ps1` diagnostic scaffold (report-only unless `-Apply`), CI workflow file written (activation pending remote), `docs/evidence/` layout. Root `pnpm verify` = web (lint/typecheck/14 tests/build) + api (typecheck/5 tests) — green. Next in M0: Drizzle+Postgres wiring in WSL, OpenAPI generation pipeline, seed pipeline.
- **Backend M0 database wired** (owner: "complete all"): PostgreSQL 18 installed in WSL2 Ubuntu (sentinel keeps distro up for localhost forwarding), `agentstore` DB/user created, Drizzle schema (users/workspaces/members/publishers/agents/versions/installations/runs/approvals/audit/subscriptions/payment_methods/ledger), migration generated + applied, `/readyz` does a real timed ping (200 with DB up), DB roundtrip test green against the live database, API lint added. Root verify includes API lint+tests. Next: OpenAPI generation from routes, seed pipeline, then M1 (auth/workspaces).
- **Backend M1 identity done (owner: "go")**: scrypt password hashing, opaque hashed session cookies, signup (user + personal workspace), login/logout/session, `/v1/me`; workspaces CRUD + members + invites (cross-tenant ids → 404, no leaks); append-only hash-chained audit log; sessions + invites tables migrated. Live-DB flow tests: signup→me→generic-401→cross-tenant-404→member-add→logout-invalidation, FK-safe cleanup verified idempotent (0 rows left).
- **Backend M0 finish done**: OpenAPI pipeline — `@fastify/swagger` + Zod→JSON Schema from route schemas, served at `/openapi.json` (13 paths), `pnpm --filter @agentstore/api openapi:generate` writes `docs/openapi.generated.json` (CI no-diff enforcement pending GitHub remote); seed pipeline — `db:seed` idempotent reference catalog (3 publishers, 6 agents, 6 published versions, contract-validated manifests), double-run = no-op proven by test + CLI. API suite 14/14. Next: M2 catalog/package pipeline (validator/scanner, admin import CLI, public catalog API), then marketing + docs sites and GitHub push (MITfellow/Keepflow) per owner sequence.
- **Marketing + docs sites built (owner sequence)**: `apps/marketing` (keepflow.in) and `apps/docs` (docs.keepflow.in) — Next static exports with the product design tokens and owner logo; previous site's analytics preserved exactly (GTM-W465H4F7 published container containing GA4 G-11DHLHNSE7, env-overridable; Search Console token was empty on the old site → `NEXT_PUBLIC_GSC_TOKEN` env wired, awaiting owner value). Old site snapshot preserved at `legacy/keepflow-site/` (backend-credential files excluded). Root `render.yaml` blueprint: marketing + docs static services, app web service. Both apps lint/typecheck/build green; root verify now includes them. Push to MITfellow/Keepflow per owner instruction (force — unrelated histories; snapshot keeps old site recoverable).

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
