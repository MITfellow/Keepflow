# 09 — Roadmap

Vertical slices: backend + UI + tests together. Milestone order per build brief §11; reordering requires an ADR. Each milestone ends with: gates (§2.4) → red-team pass → evidence folder → report to the owner → next milestone (automatic unless told to stop).

**Gate adaptations for this environment (no Docker):** "one documented command" = `powershell -File scripts/up.ps1` (installs deps, provisions WSL services, migrates, seeds, starts api+web+worker); CI definition written at M0, **activation pending owner approval to create a GitHub repository**; Testcontainers → WSL service harness (`07-test-strategy.md` §4). Recorded in ADR-0003; the gates themselves are not weakened.

## M0 — Foundations

**Build:** pnpm workspace monorepo (apps/web, apps/api, apps/worker, apps/admin-cli; packages/*), TS strict everywhere, ESLint + Prettier + typecheck gates, Vitest harness, Next.js + Fastify + Drizzle skeletons, Zod env validation, pino structured logs + request ids, health/ready endpoints, `packages/design` tokens, OpenAPI generation pipeline, WSL service scripts, `scripts/up.ps1`, CI workflow file, evidence folder layout, memory files (PROGRESS/TRACEABILITY/RUNBOOK/DECISIONS) live.
**Exit:** fresh clone + `scripts/up.ps1` brings the stack up (health checks green); `pnpm ci` passes locally; planning docs + ADRs committed.

## M1 — Identity and workspaces

Sign-up/login (Argon2id), sessions + rotation, passkeys, TOTP, recovery (honest SMTP state), workspaces/roles/members/invites, API tokens, RLS tenancy + generated cross-tenant suite, audit log foundation (hash chain), auth screens, Workspace sheet shell, rate limits.
**Exit:** authorization matrix + tenant-isolation suites pass; e2e journeys for login/passkey/recovery by keyboard.

## M2 — Catalog and package pipeline

Package spec frozen (`05`), validator + scanner + signer, malicious corpus (≥20 fixtures), admin import CLI (idempotent), versioning/immutability + lifecycle transitions, public catalog API + OpenAPI baseline, categories, publisher read-only pages, first **3 reference agents** imported (declarative), editorial CLI authoring.
**Exit:** malicious corpus fully rejected; double-import = no-op; contract tests green; seed import reproducible from scratch.

## M3 — Storefront discovery

Discover (editorial from DB), Agents tab (hero, sections, use-case browse, chips), Teams tab (static from data), Tools tab (static), charts (from stored data), agent detail static parts (header, stats with sample-size rules, permissions from manifest+scan, versions, publisher), component gallery (`/gallery`), design-system build-out (light/dark, squircle art), responsive 320–1920.
**Exit:** discovery + detail journeys, axe + keyboard + visual baselines pass, web budgets measured and within limits, EN+HI complete for strings shipped by this milestone (R-193 progressive completeness; HI tracks with each milestone).

## M4 — Search

Indexing (fts + pgvector + pg_trgm), hybrid ranking, autocomplete, filters/facets, natural-language queries, Search tab UI, labeled query set (≥200 EN+HI), NDCG/recall job, typo tolerance.
**Exit:** NDCG and latency targets met on the labeled set (measured, recorded); facets consistent (property test).

## M5 — Kernel

Permission/policy engine (pure), grants CRUD, precedence, frozen-grant re-approval, approvals service (expiry, delivery), Permission Review sheet, Permissions Details page, kill switch (timing test), property + mutation targets met, prompt-injection corpus v1.
**Exit:** mutation ≥80% on kernel; property tests green; kill switch ≤5s proven; corpus all pass.

## M6 — Tool gateway and vault

OAuth connections (stand-in provider), vault envelope encryption + rotation, egress proxy (SSRF suite), MCP-compatible tool servers, Connect/Manage UI, 12 first-party tools registered (generic names/icons; remaining tool types' connection flows land in M9).
**Exit:** SSRF/egress/redaction suites pass; connect→manage→revoke e2e green; vault dump test shows no plaintext.

## M7 — Model gateway and runtime

Provider abstraction (honest not-configured), ARP + sandbox (WSL2 limits, ADR-0004), run lifecycle + checkpoints + resume, SSE streaming, cancellation bounds, budgets/holds, Run Console + Runs list, chaos tests, reference agents **1, 2, 5** runnable end-to-end (real provider when key present; deterministic fake otherwise, reported separately).
**Exit:** chaos suite passes; kill/stop bounds proven; real e2e run evidence (or explicit "key not configured" report).

## M8 — Billing

Double-entry ledger (property tests), credits hold/capture/release, plans/subscriptions/Plus, invoices, caps, payment adapter test-mode + webhooks (replay suite), purchase flow, Usage and Billing UI, redemption codes, reconciliation job.
**Exit:** ledger properties hold; reconciliation passes; webhook replay/out-of-order green; purchase journeys e2e.

## M9 — Full add/hire lifecycle

Try-It sandbox (dry-run recorder, trial limits), Add/Hire flow (permission review → connect → purchase → provisioning), Configure (instructions, knowledge files upload+scan+index, schedules via durable scheduler, pause/resume, updates with permission re-approval), waitlists, remaining reference agents **3, 4, 6, 7, 8, 9, 10**.
**Exit:** journeys 4–7, 11, 13 pass; trial limits bypass-proof; scheduler DST/clock tests green.

## M10 — Reviews, evals, comparison

Evaluation harness (real suites, reproducibility test), benchmark charts + leaderboards + methodology, reviews (verified-run, votes, abuse controls, sorting), Compare, related rows (computed), trust score function.
**Exit:** every published score reproducible from stored runs; review journeys green; "Not enough runs yet" boundaries tested.

## M11 — Teams

DAG runtime (cycle/fan-out/budget impossible by construction), team pages + interactive workflow diagram, combined permission review, shared budgets, per-node traces, **3 first-party teams**.
**Exit:** cycle/fan-out/budget property tests green; team journeys pass.

## M12 — Workspace completeness and privacy

Audit log UI + export, members, data export/deletion, notifications (outbox, preferences), settings (theme/language/approval/auto-update/reduced-motion), **Hindi localization complete for the whole app** (final confirmation; per-milestone completeness is R-193), offline behavior, command palette, wishlist/compare polish, content-rating gate, warning banners.
**Exit:** privacy + localization suites pass; EN/HI completeness check green; offline e2e green.

## M13 — Hardening

Full self-conducted security review (against threat model), k6 load + ≥4h soak, full chaos suite, backup/restore drill, full accessibility audit (incl. SR walkthrough notes), visual regression full matrix, dependency audit + SBOM, runbook completion, docs/traceability reconciliation.
**Exit:** no open critical/high findings; all budgets measured and met; drill recorded.

## M14 — Release candidate

Fresh-clone install on a clean machine (documented, timed), full cross-browser regression (Chromium/Firefox/WebKit), final audit report with evidence index, candid known-limitations list, handoff documentation.
**Exit:** everything in `13. Global definition of done` verified; limitations listed without spin.

## Seed catalog placement

| Content | Milestone |
|---|---|
| Reference agents 1 (web researcher), 2 (doc summarizer), 5 (SQL assistant) — imported | M2 (runnable M7) |
| Reference agents 3, 4, 6, 7, 8, 9, 10 | M9 |
| Eval suites for all 10 | M10 (definitions land with each agent) |
| 12 tools (generic names, original icons) | M6 (connections) + M9 (remaining types) |
| 3 teams | M11 |
| Editorial content (stories/collections) | M3 (authoring CLI M2) |

## Cross-milestone risks (watchlist)

1. **Disk space (13.3 GB free):** monitor before each milestone that downloads (Firefox/WebKit ~0.5 GB, deps, evidence artifacts); prune Playwright browsers/caches if critical; record actual numbers in reports.
2. **WSL service reliability on this machine:** verified working at M0; if unstable, fall back to native Postgres process (decision point recorded in ADR-0003, experiment at M0).
3. **Real model key availability:** without it, M7/M9/M10 evidence uses the deterministic fake + explicit "real provider not configured" report; journeys tagged `@real-model` run when the key appears.
4. **Two-core CPU:** parallel test sharding limited; budget extra time for e2e/mutation/soak; keep suites fast (unit <10s target).
5. **Scope pressure:** 14 milestones × gates is the plan; if a gate cannot be met honestly, report and stop — never skip a gate (§2.4).
