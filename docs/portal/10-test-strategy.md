# 10 — Developer Portal test strategy

> **Status:** Specification for the portal build (not yet implemented). Platform M0–M14 is done and verified; nothing below claims portal code exists. This document extends `docs/07-test-strategy.md`, which remains authoritative for the storefront/kernel/run/billing layers. Where the two disagree, this file wins **for portal scope only** and the change is recorded in §16.
>
> **Scope:** `apps/developer`, `apps/review`, `packages/ui` (extracted from `apps/web`), `packages/contracts` (adopted name), `packages/cli`, `packages/sdk-ts`, `packages/sdk-py`, and the `/dev/v1` API surface. New platform capabilities with no predecessor — organizations, 2FA/step-up auth, transactional outbox, analytics ingestion/rollups — are portal-build items; each carries its own tests here. Redis, a queue service, or object storage enter this strategy **only if adopted** by ADR (§4.2).

## 1. Principles and gates

1. **Tests define truth.** No portal milestone closes on screenshots or prose alone. Every claim in a milestone report traces to a file under `docs/portal/evidence/<milestone>/` (§14).
2. **Failing-test-first for bugs.** Every bug fix ships a regression test that was observed failing before the fix. A wrong test is fixed with a recorded reason — never weakened, skipped, quarantined, or mocked away to reach green.
3. **Real infrastructure where the contract is the infrastructure.** Integration tests run against real PostgreSQL (existing harness, `docs/07-test-strategy.md` §4). The database, queue/outbox, and storage adapters are never replaced by fakes in integration/e2e layers. Test doubles live only in unit/contract layers and are inventoried in §15.
4. **Deterministic.** Controlled clock, seeded randomness (fast-check seeds recorded on failure), no sleeps (wait on conditions/poll with timeout), no real network in unit/contract layers, no wall-clock races. Time-dependent finance rules (statement close, payout windows, trial caps) are tested at boundaries with the fake clock, including timezone edges (§9).
5. **Every layer has a command; every run saves evidence.** Portal gates fold into the existing root `pnpm verify` as new filtered jobs (§13). Until a portal app/package exists, its job is reported as **not run — app not created**, never silently omitted.
6. **Numbers are measured or labelled.** Performance budgets (§12) are pass/fail gates with recorded measurements. Unmeasured figures may appear only as *targets*, explicitly labelled as such.

### Gate summary

| Gate | Command (planned additions) | When |
|---|---|---|
| Lint + typecheck (all portal packages) | `pnpm verify` (existing) extended per package | Every commit |
| Unit + property + contract + integration (live DB) | Vitest per package; live-DB suites unchanged in shape | Every commit |
| Mutation (portal kernel list, §5) | Stryker per package | Milestone gate |
| E2E cross-app (14 scenarios, §7) | Playwright, 3 browsers + mobile | Milestone gate |
| Visual + a11y (§11) | Playwright baselines + axe | Milestone gate |
| Load/perf smoke (§12) | Existing probe scripts + new dashboard/pipeline probes | Milestone gate; soak at launch milestone |
| Backup/restore + fresh-clone | Existing drills re-run with portal schema | Launch milestone |

## 2. Layer map

| Layer | Tool | Portal scope | Gate |
|---|---|---|---|
| Unit | Vitest | Domain logic: org/role checks, release state machine, pricing/payout math, k-anonymity suppression, rollout assignment, scope linter, webhook signing, manifest validation glue | Every commit |
| Property-based | fast-check | §3 invariants (15 properties) | Every commit |
| Mutation | Stryker | §5 target modules, **≥80% each** | Milestone |
| Integration | Vitest + real PostgreSQL | Repositories, RLS/tenant isolation per table, migrations up/down, outbox atomicity, pg-boss jobs, aggregates | Every commit |
| Contract | Vitest + `/dev/v1` OpenAPI | §6 suite (conformance, fuzz, cross-surface parity) | Every commit |
| E2E | Playwright | §7 golden-path scenarios, cross-app (developer ↔ review ↔ storefront ↔ consumer) | Milestone |
| Visual | Playwright screenshots | Every route × light/dark × Comfortable/Compact × 375/768/1280 (§11) | Milestone |
| Accessibility | axe-core + keyboard journeys + SR notes | Every page/state (§11) | Milestone |
| Security | Vitest + scripts | Role×endpoint matrix, SSRF/egress, webhook replay, injection corpus extension, token/key lifecycle | Milestone |
| Data pipeline | Vitest + scripts (§8) | Ingestion idempotency, rollups, backfill, lag | Every commit (unit/integration); adversarial quarterly |
| Finance | Vitest + fast-check (§9) | Postings, reconciliation, payout idempotency, statement close | Every commit |
| Resilience | Scripts (§10) | Kill/partition/race drills with named expected behaviour | Milestone |
| Performance | k6 + probe scripts (§12) | Budgets table; synthetic 1B-event set for dashboards | Milestone |
| Migration | Scripts | Every migration forward on populated DB + rollback; row counts/checksums | Every schema commit |
| Backup/restore | Existing drill | Re-run including portal tables + object storage | Launch milestone |

Coverage floors carry over from `docs/07-test-strategy.md` §3: kernel packages ≥90% line / ≥85% branch; elsewhere ≥80% line. Portal additions inherit the same floors; the release state machine, finance postings, and authorization checks are classified as kernel for coverage purposes regardless of where they live.

## 3. Property-based tests (fast-check)

Each property is a contract; a counterexample is a bug report with the seed attached. Minimum set:

| # | Property | Invariant |
|---|---|---|
| P1 | Release state machine | For any sequence of legal/illegal transition attempts, only `ALLOWED_TRANSITIONS` edges succeed; terminal states never exit; published content never mutates |
| P2 | Ledger postings | Any interleaving/retry sequence: every transaction balances (Σ debits = Σ credits, integer minor units), no duplicate posting for a repeated idempotency key |
| P3 | Reconciliation | Injecting any discrepancy class (§9) yields exactly the expected break list — no false positives on clean books, no silent absorption |
| P4 | k-anonymity + rounding | No published aggregate cell with count < k (k per analytics config) is ever emitted; rounded percentages/money sum to totals within the documented rounding rule |
| P5 | Rollout assignment | Hash(org/agent/version/cohort) assignment is stable, monotonic under cohort-size increases (users never move *out* of a rollout they were in), and disjoint across percentage buckets |
| P6 | Role/capability checks | For all (role, capability, resource-owner) triples in the generated matrix: allow ⇔ matrix says allow; deny-by-default holds for unknown roles/capabilities |
| P7 | Scope linter | Any manifest scope string: linter verdict is deterministic and conservative — widening never passes as equal/narrower; unknown scopes are rejected, never normalized away |
| P8 | Idempotent ingestion | Replaying any event stream (any order, any duplication) converges to the same rollup state |
| P9 | Payout idempotency | Retrying a payout instruction any number of times produces exactly one provider transfer and one ledger posting |
| P10 | Webhook handling | Replayed or out-of-order events converge to the same final state as in-order delivery |
| P11 | Pricing math | Grandfathering/promo/trial-cap arithmetic: charges never exceed the effective-price ceiling for the subscription's cohort; integer minor units throughout (no float drift) |
| P12 | Manifest schema | Any generated manifest: CLI, portal, backend, review validators agree (accept/reject identical) — see also §6 C3 |
| P13 | Pagination/filtering | Cursor pagination over any dataset visits each matching row exactly once, regardless of concurrent inserts before the cursor |
| P14 | Search-query parity (existing) | Facets/counts invariant under filter permutation (existing platform property, extended to portal-filtered storefront queries) |
| P15 | Audit chain verification **(proposed — unbuilt today)** | Hash-chain verification holds after any sequence of appends; tampering with any historical row breaks verification at that row. No verify implementation exists today (09-threat-model §0); this property gates the portal verify-integrity job once built |

## 4. Integration on real PostgreSQL

### 4.1 Rules (unchanged from platform)

- Live-DB harness per `docs/07-test-strategy.md` §4: disposable database per run, migrations applied, isolated by schema/run; integration tests **fail loudly** if services are unavailable — no mock fallback. Each new portal table gets a generated per-table cross-tenant test (tenant A's ids → 404/403 for tenant B, never data).
- Migrations: forward on a populated database + promised rollback, row counts and checksums before/after. New portal migrations (orgs, memberships, SSO config, 2FA, outbox, analytics raw/rollup tables, release/rollout tables) each ship with both directions tested.
- Outbox (new): enqueue-in-transaction atomicity test — commit rolls back the outbox row too; relay crash between publish and mark-sent produces at-least-once delivery with consumer-side dedupe proven by test.
- There is **no pg-boss dependency today**; portal jobs (aggregation, reconciliation, notification) are **portal-new**, delivered via the PostgreSQL outbox relay (portal doc 02) and covered by the same live-DB suites once built.

### 4.2 Conditional services — adoption rule

Redis, object storage, or an external queue enter the integration suite **only when an ADR adopts them**. The day an ADR lands, the same commit adds: (a) a live-service suite for the adopted component (never mocked in integration), (b) the service to the test harness (`scripts/test-services.ps1` or successor), and (c) a resilience drill (§10). Until then, tests assert the Postgres/filesystem-backed behaviour that actually ships. No test may claim Redis/S3/queue coverage that was not run.

Consistency note: **no object store exists today** (no S3-shaped store in existing tests). Portal upload work is portal-new behind an adapter interface; portal upload tests (§10) run against the real adapter once it lands, and a future S3/MinIO adoption extends those suites under the rule above.

## 5. Mutation testing — targets ≥80%

Existing result to preserve: **91.7%** on kernel policy (Stryker). Portal milestone gates add these modules at **≥80% mutation score each** (survivors reviewed; equivalent mutants documented, not silently accepted):

| Module | Why it is on the list | Representative mutants that must die |
|---|---|---|
| Release state machine | Wrong transition = wrong thing live | `<`/`>` on version/state comparisons, dropped guard, inverted terminal check |
| Ledger/finance postings | Money correctness | Sign flips, amount ±1 minor unit, idempotency-key scope narrowing, balance-check removal |
| Reconciliation | Discrepancies must surface | Tolerance widened, break-class branches swapped, suppressed-break path |
| k-anonymity / rounding | Privacy + honest numbers | Threshold `< k` → `<= k`, suppression removed, rounding-mode swaps |
| Rollout hash assignment | Cohort integrity | Hash input truncation, bucket-boundary off-by-one, monotonicity break |
| Role/capability checks | Authorization | `&&`→`||`, allow/deny inversion, owner-check removal |
| Scope linter | Permission-widening detection | Widening classified as equal, unknown-scope pass-through |

New survivors found during a milestone are fixed with a test that kills them, or recorded in the milestone evidence with a reason. Mutation runs are milestone gates, not per-commit (runtime), but unit tests must keep the modules mutation-ready at all times.

## 6. Contract tests — `/dev/v1`

| # | Test | Asserts |
|---|---|---|
| C1 | OpenAPI conformance | Every `/dev/v1` response validates against the published spec (pipeline: routes → Zod → generated OpenAPI → **planned gate, no such CI step today**). Request validation rejects unknown fields |
| C2 | Fuzzing | Fuzzed invalid inputs (types, unicode, huge/deep payloads, boundary ints) → schema-valid 4xx error envelope, never 500, never partial writes |
| C3 | One manifest schema | Identical fixture corpus (valid + invalid, incl. the malicious corpus) run through CLI (`packages/cli`), portal (`apps/developer`), backend validator, and review console (`apps/review`): accept/reject verdicts identical everywhere. Schema lives once in `packages/contracts` (adopted name); no surface may fork it |
| C4 | Every UI action has an API route | Inventory test: every mutating control in developer/review apps maps to a `/dev/v1` (or shared `/v1`) route; clicking each in e2e produces the network call. Dead buttons fail the suite (no UI-only success) |
| C5 | Storefront == portal metrics | On a synthetic dataset, every metric shown in portal analytics equals the storefront-computed value for the same agent/version/window (success rate with sample size + date per FABLE invariants) |
| C6 | Preview == published rendering | Listing preview (§9.5 of UX spec) renders byte-identical user-visible content to the published storefront page for the same version (modulo labelled preview-only chrome) |
| C7 | Draft unreachable without token | Draft/preview URLs return 404 (not 403-with-content) to unauthenticated and non-authorized requests; preview tokens are scoped, expiring, revocable — tested for expiry, wrong-agent, wrong-version, and revoked cases |

SDK parity: `packages/sdk-ts` and `packages/sdk-py` get generated-fixture contract tests against the same OpenAPI (parity of request/response shapes; Py SDK has no UI). SDKs are consumers of C1–C2, never alternate sources of truth.

## 7. E2E cross-app golden paths (brief §19.2)

Fourteen scenarios run against a freshly started full stack (web storefront + API + developer + review + worker + live DB). Each is a Playwright spec (all browsers per §11). Milestone column uses roadmap D-numbers (canonical mapping: **D0** ui/contracts foundations, **D1** identity, **D3** pipeline, **D6** review, **D7** CLI/SDK, **D9** finance, **D10** analytics, **D11** engagement, **D13** hardening); sequencing rule: a scenario enters the gate the milestone its first new capability lands.

| # | Scenario | Milestones covered | Key assertions |
|---|---|---|---|
| G1 | **Golden path:** signup → org → create agent → submit → approve → live → searchable ≤60s → consumer run → identical analytics in portal & storefront → test payout → reconciliation clean | D0+D1 orgs/auth foundations, D6 releases/review, D10 analytics, D9 finance | Searchable within 60s of publish (timed); run succeeds as consumer; portal txn counts, success rate (±sample/date), revenue equal storefront/ledger values; test-mode payout posts balanced ledger entries; reconciliation report = zero breaks |
| G2 | **Changes-requested loop:** submit → reviewer requests changes → developer revises (new version) → resubmit → approve → live | D6 review | Requested-changes state blocks publish; revision is a new immutable version; resubmission re-enters review queue; prior version unchanged; public listing never shows the unpublished revision |
| G3 | **Permission-widening re-approval:** published agent ships update widening scopes → automatic re-review → approval → rollout | D6 review | Diff names every widened permission (semantic manifest diff, UX §9); widening cannot auto-publish; consumers on old version unaffected until they accept the update |
| G4 | **Guardrail pause:** runaway-spend / abuse guardrail trips → agent auto-paused → developer notified → appeal/restore path | D6 review / D13 hardening | Pause effective on next policy evaluation (timing assertion); runs in flight stop/start-denied per kernel rules; listing shows paused state, not silent disappearance; audit trail complete |
| G5 | **Revoke ≤30s / takedown ≤10s:** developer revokes a version; admin takedown of a live listing | D6 review | Measured: revoke removes installability ≤30s end-to-end; takedown removes from public catalog ≤10s; existing installations' behaviour matches spec (pinned versions handling explicit, not accidental) |
| G6 | **Strike + appeal:** policy strike issued → developer notified with plain-language reason → appeal submitted → reviewer sees appeal → outcome recorded | D6 review / D13 hardening | Strike, notice, appeal, decision all audit-logged; listing state during appeal matches spec; appeal cannot be decided by the striking reviewer alone if separation-of-duties is adopted (asserted either way per ADR) |
| G7 | **Pricing:** price change with notice period → grandfathering for existing subscribers; promo code; trial cap enforcement | D9 finance | Existing subscribers keep grandfathered price (property P11); promo redemption idempotent; trial-exhausted run returns 403 with plain-language reason; price shown before commitment everywhere |
| G8 | **Money failures:** refund, chargeback, payout failure/hold, statement immutability, webhook replay + out-of-order delivery | D9 finance | Each failure posts correct reversal/hold entries and converges under replay/reorder (P2/P9/P10); closed statements immutable (attempted amendment rejected + audited); payout hold releases only via the specified path |
| G9 | **Shared-run consent:** run shared for support/review → contents redacted per consent scope → consent revoked mid-sharing | D10 analytics / D11 engagement | Redaction proves secrets/PII absent in shared view (string-scan assertion); revocation cuts access ≤ specified bound and is audit-logged; shared link dies with revocation |
| G10 | **CI trusted publishing:** OIDC token from CI → release published → provenance recorded → non-CI key misuse rejected | D7 CLI/SDK | OIDC subject/audience/issuer validated; provenance (workflow, commit, run id) attached to the published version and visible in review console; expired/wrong-audience tokens rejected |
| G11 | **Keys, roles, SSO:** key rotation + revocation; endpoint×role matrix sweep; SSO JIT provisioning vs local IdP login | D1 identity | Old key stops working at rotation boundary exactly as specified; every `/dev/v1` endpoint × role cell matches the matrix (allow and deny both asserted); JIT-provisioned user lands with correct default role and no accidental org ownership; local-IdP path unaffected |
| G12 | **Preview channel:** invite-only preview install → feedback submitted → preview metrics excluded from public stats | D6 review / D10 analytics | Invited user installs pinned preview version; feedback lands in developer inbox + audit; preview runs carry a channel flag excluded from public success-rate/revenue aggregates (C5 still holds on the public set) |
| G13 | **Webhooks (outbound):** delivery, signature verification by receiver, retry/backoff, auto-disable after sustained failure, SSRF defence | D13 hardening | Receiver-verified HMAC signature; retries follow documented schedule with jitter, capped attempts; auto-disable fires and notifies; private/metadata/rebinding targets rejected at save *and* at send time |
| G14 | **Data-deletion request:** consumer requests deletion → developer-side data handled per policy → deadline tracked → completion receipt | D13 hardening | Request enters tracked queue with deadline clock visible; deadline breach alerts (not just logs); completion is idempotent and audited; tenant isolation holds throughout (deletion never crosses orgs) |

Plus the existing 24 storefront journeys (`docs/07-test-strategy.md` §5) — **required list; implemented subset (7+6 specs); not CI-gated today**. New portal journeys join `pnpm verify` as additional Playwright projects as they are implemented; neither suite may be skipped because the other ran.

## 8. Data-pipeline tests (analytics ingestion & rollups)

Analytics is new (no predecessor). Tests:

- **Idempotent ingestion:** same event (same event id) delivered twice → counted once (P8). Late events (arriving after rollup close for their window) either land in the specified late-data path or are rejected with a metric — never silently dropped, never double-counted.
- **Duplicate/out-of-order:** shuffled+duplicated stream converges to the in-order result (property test over the ingestor).
- **Schema evolution:** v(n−1) and v(n) events coexist during deploy; unknown fields are preserved-or-dropped per spec (asserted, not assumed); a breaking schema change without a version bump fails ingestion loudly with a dead-letter entry, not silent loss.
- **Backfill:** reprocessing a historical window reproduces identical rollups (checksum equality); backfill is resumable after interruption and idempotent on re-run.
- **Rollup-vs-raw reconciliation:** nightly (test: on-demand) job compares rollups against raw events — counts, money sums, distinct-user counts within k-anonymity rules; any drift files a break. This job's output is evidence, not a log line nobody reads.
- **Lag behaviour:** dashboard data carries "Data as of <time>"; when ingestion lags beyond the specified bound, UI shows staleness warning (UX §9) — tested by injecting lag with the fake clock. No silent staleness.
- **Adversarial analytics queries:** query-time injection attempts (filter strings, group-bys, sort keys), tenant-escape attempts (other org's ids), huge-range/full-scan requests (must be bounded/rejected), and k-anonymity probing (repeated narrow queries to isolate <k cells — suppression must hold across query shapes, P4).

## 9. Finance tests

- **Property-based postings under interleavings/retries (P2):** randomized operation sequences (holds, captures, releases, refunds, reversals, payouts) with duplicate deliveries — ledger always balances, no negative-by-accident accounts, idempotency keys never double-post.
- **Reconciliation discrepancy injection:** each break class injected deliberately (missing leg, amount mismatch, duplicate posting, wrong account, FX/rounding drift, orphan payout) → break report lists exactly the injected breaks (P3), classified correctly, with amounts in integer minor units.
- **Payout idempotency (P9):** crash between provider call and ledger post → retry converges to exactly one transfer + one posting; duplicate provider webhook for the same payout is a no-op.
- **Webhook replay + out-of-order (P10):** depends-on orderings (e.g. `charge.refunded` before `charge.succeeded` resolution) converge; replayed signature-valid events never double-apply.
- **Reversal math:** full and partial refunds/chargebacks reverse holds/captures correctly at every partial amount (property over amounts 0…total).
- **Rounding/currency:** integer minor units everywhere; currency conversion (if adopted) uses documented rounding, tested at .5 boundaries; mixed-currency statements never sum across currencies.
- **Statement-close clock/timezone boundaries:** close instant tested at 23:59:59/00:00:00 in statement timezone, DST transitions, and leap dates; events after close land in the next statement; closed statements immutable (G8); backdated postings to a closed statement are rejected and audited.

## 10. Resilience drills — scenario → expected behaviour

Each drill is a scripted, repeatable test (not a manual anecdote). "Expected" is the pass condition.

| Scenario | Expected behaviour |
|---|---|
| Kill scanner/eval worker mid-run | Job returns to queue (visible in job state, not lost); re-run completes; partial artifacts discarded or resumed per spec — asserted either way; no half-published version |
| Reviewer double-submit race | Two concurrent decisions on one submission: exactly one wins; loser gets 409 with plain-language reason; audit shows one decision, one rejected attempt |
| Simultaneous transitions (suspend vs publish vs archive) | State machine admits exactly the legal winner; version ends in exactly one state; public visibility matches final state at every observable instant |
| Event-stream (ingestion) outage and recovery | Ingestion buffers/dedupes on recovery; dashboards show "Data as of" staleness during outage, fresh data after; no double-count (P8 re-verified post-recovery) |
| Payment-provider outage (timeout/5xx/malformed) | Payouts/subscriptions fail to a defined retryable state with user-visible honest messaging; no ledger posting without provider confirmation; recovery completes pending items exactly once |
| Hostile/slow webhook endpoints (hangs, trickle responses, 500s) | Per-attempt timeout enforced; retries back off with jitter and cap out; endpoint auto-disables per policy (G13); other orgs' deliveries unaffected |
| DB failover / connection drop mid-transaction | In-flight transaction rolls back atomically (outbox included); clients get retryable errors, never partial writes; health/readiness reflects reality (existing `/readyz` semantics extended) |
| Object-storage errors mid-upload | Upload fails cleanly: no orphan visible artifact, no dangling DB reference; retry resumes or restarts per spec (next row) |
| Half-finished resumable upload (session abandoned) | Incomplete upload is never promoted to a release artifact; abandoned sessions expire and are garbage-collected (asserted by sweep test); storage quota accounting stays correct |
| Clock skew (client fast/slow, server step) | Token/session expiry decisions use server time; skewed-client requests get corrected-time errors, not silent acceptance; finance boundaries (§9) unaffected; skew beyond tolerance is rejected and logged |

Red-team additions at each milestone gate (extending `docs/07-test-strategy.md` §8): portal-specific attacks — cross-org id guessing against every `/dev/v1` route, preview-token replay across agents, OIDC audience confusion, webhook SSRF via redirect/DNS-rebinding, analytics k-anonymity probing (§8), export formula-injection payloads in CSV (§11/UX §6), and prompt-injection corpus entries for any new content→model path (e.g. listing copy, support messages).

## 11. UI, visual, and accessibility testing

- **Browsers/devices:** Playwright Chromium + Firefox + WebKit, desktop and mobile projects (existing matrix), viewports 320/375/768/1280/1920 spot-checked; portal heavy screens additionally at tablet width (UX §1 rail breakpoint).
- **Visual baselines:** every developer/review route × **light + dark** × **Comfortable + Compact** density. Baselines are diffed in CI; a baseline change requires a recorded reason (layout-affecting change), never a blind `--update-snapshots`.
- **Storefront protection:** the `packages/ui` extraction must leave storefront baselines **byte-identical** (or diffs individually justified in the milestone evidence). A dedicated extraction gate re-runs the full storefront visual suite before/after and reports the diff count. "Unchanged" is measured, not asserted.
- **axe:** every page × every state (loading skeleton, empty, error, offline, permission-denied/403, success) with zero critical/serious violations as the gate. States enumerated per screen in the UX inventory (UX §12).
- **Keyboard-only journeys:** main journeys completable without a pointer — sign-up/org create, agent create→submit, release publish, review decision, finance export. Scripted tab-order walk plus manual keyboard pass recorded per milestone. Includes: command palette (⌘K), data-table kebab menus, editor Esc-then-Tab behaviour, focus trap/restore in dialogs.
- **Screen-reader walkthrough notes:** recorded per milestone for three named surfaces — **Studio** (agent editor/test run), **release page** (publish flow), **Review Console** (decision flow). Notes follow the existing honest-coverage convention (environment-performed, gaps named). SSE progress announcements and toast behaviour are verified against UX §10 announcements rules.
- **Performance-in-UI states:** skeletons match final layout (CLS budget, §12); offline banner; slow-network throttled run of the golden path (G1) still completes with correct data.

### 11.1 Cross-OS / golden-file / doc-sample layer tests

- **Cross-OS CLI e2e:** the CLI golden path (init → validate → pack → publish to a test endpoint) runs on Windows, macOS, and Linux runners; path-separator, line-ending, and permission-bit differences are failures, not skips.
- **Golden-file outputs:** CLI/portal machine-readable outputs (manifest validation reports, pack listings, export files) have committed golden files; any diff requires a recorded reason and golden regeneration in the same change — never a blind update.
- **Reproducible-pack cross-OS test:** packing the same fixture package on Windows and on Linux CI produces byte-identical artifacts (same content hashes / signature), proven by comparing hashes across runners.
- **Doc samples compiled in CI:** code samples in portal docs/SDK READMEs are extracted and typechecked/executed against the real packages in CI; a sample that no longer compiles fails the gate instead of misleading publishers.

## 12. Performance budgets (measured gates)

Targets from the portal brief; each is measured by the named method and recorded in evidence. Breach = milestone gate failure, recorded honestly — not waived quietly.

| Budget | Value | Measured by |
|---|---|---|
| LCP / INP (mid-tier mobile profile) | ≤2.5s / ≤200ms | Playwright metrics on key developer/review routes (existing harness) |
| Initial JS per route | ≤220KB gzipped; Studio lazy-loaded (not in initial bundle of other routes) | Build-size script (existing; portal routes added) |
| Dashboards (90-day window) | p95 ≤1.5s on the synthetic 1B-event dataset | Load probe against seeded synthetic set; dataset generator committed, seed recorded |
| Pipeline SSE freshness | Event → dashboard-visible <2s (p95) | Timed ingestion-to-render probe on the synthetic pipeline |
| Package validation | <10s for a 50MB package | Timed validator run on the largest fixture class + fuzz corpus ceiling |
| Load envelope | 1,000 publishers / 50k listings / 500k releases seeded and served | k6-style probe (existing scripts); soak ≥4h at launch milestone, short-run evidence recorded honestly until then (existing M13 convention) |

Existing platform budgets (search p95, API reads, run start, autocomplete, kill switch) remain in force and are re-measured each portal milestone that touches shared paths — portal changes must not regress them silently.

## 13. CI integration

Existing jobs (`lint+format+typecheck → unit+contract → integration (live services) → e2e (chromium) → coverage gate → mutation/security/load/SBOM at milestones`) gain portal projects rather than parallel pipelines:

1. `pnpm --filter @agentstore/developer …`, `…/review`, `…/ui`, `…/contracts`, `…/cli`, `…/sdk-ts`, `…/sdk-py` jobs added to root `pnpm verify` as each package is created.
2. Contract suite (§6) runs per-commit; C3 (one-schema) runs whenever any surface's manifest handling changes.
3. E2E/visual/axe portal projects run at milestone gates (chromium per-commit smoke subset: G1 + sign-in + one review decision).
4. **Activation note:** the remote `MITfellow/Keepflow` **exists** and the workflow runs a subset today (web verify + API typecheck/test + storybook; **no lint, no DB integration, no e2e**). Portal jobs must not be reported as CI-run until they are added to that workflow; local `pnpm verify` remains the operative gate for everything outside the subset — never reported as running when it is not.

## 14. Evidence rules

- **Location:** `docs/portal/evidence/<milestone>/` containing `test-runner.txt` (raw), `summary.md` (counts + surprises), `coverage/`, `mutation/`, `screenshots/` (with hash + dimensions, per existing stale-frame convention), `traces/`, `k6/`/probe outputs, `redteam.md`.
- **No unmeasured numbers.** Every figure in a milestone report cites its evidence file. Targets may be quoted only labelled as targets.
- **Failing-test-first:** bug-fix evidence includes the pre-fix failing run (or a recorded reason it could not be captured, e.g. production-only condition — then the regression test's post-fix pass plus reproduction notes).
- **Missing evidence = not done.** A milestone without its evidence folder is incomplete regardless of green local runs (existing R-210 convention).
- **Honest absence:** suites not run (service down, key absent, browser not downloaded) are reported as **not run** with the reason — the existing `@real-model` and sandbox-skip conventions are the model. Skipped-due-to-environment is never reported as passed.

## 15. Test doubles inventory (portal additions)

Existing doubles (`docs/07-test-strategy.md` §7) carry over unchanged. Portal additions — tests only, never imported by product code:

| Double | Used by | Never in |
|---|---|---|
| Local IdP stand-in (real OIDC protocol, local issuer) | Integration/e2e SSO tests (G11) | Production auth |
| Fake clock (existing) | Statement close, payout windows, trial caps, preview-token expiry | Production paths |
| Payment test-mode adapter (existing) | Finance e2e (G1/G8) with test keys | Production charges |
| Synthetic analytics generator (seeded, committed) | Pipeline/a11y/perf suites (§8, §12) | Any claim about real user data |
| Receiver app for webhook tests (verifies HMAC, scripts failure modes) | G13, §10 hostile-endpoint drills | Product code |
| CI OIDC stand-in (minted tokens with controllable aud/sub/exp) | G10 negatives (expiry, wrong audience) | Real CI trust decisions outside tests |

## 16. Relationship to `docs/07-test-strategy.md` and change log

| Change from platform strategy | Reason |
|---|---|
| Mutation target list extended (§5) vs kernel-only | Portal adds new money/privacy/authorization-bearing pure modules |
| Contract suite gains cross-surface parity tests C3–C7 | The same manifest/metric must mean one thing on four surfaces — new failure mode the platform did not have |
| Data-pipeline + finance sections (§8–§9) are new | Analytics ingestion and developer payouts did not exist pre-portal |
| "Redis/object storage/queue only if adopted" (§4.2) | Prevents testing against infrastructure the product does not run |
| Visual baselines ×density (§11) | Density modes are a portal UX feature; storefront has none — and extraction must not perturb storefront baselines |

Any future deviation from this document is recorded here with date + reason before it takes effect.
