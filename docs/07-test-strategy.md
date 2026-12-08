# 07 — Test strategy

Tests define truth (build brief §1, §10). This document is written first and followed; changes to it are recorded here with reasons.

## 1. Principles

- Every layer runs by a documented command; every run saves a report under `docs/evidence/<milestone>/`.
- Deterministic only: controlled clock, seeded randomness, no real network in unit/contract layers, no sleeps (wait on conditions), no wall-clock races.
- Test doubles are allowed **only** in tests, never imported by product code; each is listed in §7. At least one e2e suite per milestone runs against a real model provider when a key is available (§7).
- Never weaken/skip/delete a test to go green. A wrong test is fixed with an explanation in the ledger. Flaky = bug with a root cause; no quarantine.
- A bug fix ships with a failing-first regression test (R-212).

## 2. Layers

| Layer | Tool | Scope | Gate |
|---|---|---|---|
| Unit | Vitest | domain logic everywhere; kernel packages deep (table + edge + negative) | every commit |
| Property-based | fast-check | ledger (R-127), run state machine (R-091), permission evaluation (R-079), search query parsing, idempotency (R-129) | every commit; seeds recorded on failure |
| Mutation | Stryker | kernel packages (`kernel`, `runstate`, `ledger`, `validator`, `vault`) | milestone gate: **≥80% score** |
| Integration | Vitest + **real PostgreSQL** | repositories, RLS (generated per-table cross-tenant test), migrations, outbox, queue, aggregate jobs — **database and queue are never mocked** (R-205) | every commit (see §4) |
| Contract | Vitest + `docs/openapi.yaml` | every endpoint's responses vs spec; fuzzed invalid inputs → schema-valid errors | every commit |
| E2E | Playwright | §5 journeys, fresh full stack, mobile + desktop viewports | milestone gate |
| Visual | Playwright screenshots | every screen × light/dark × 375/1280 | milestone gate |
| Accessibility | axe-core + scripted keyboard journeys | every screen/state; keyboard-only main journeys; SR walkthrough notes per milestone | milestone gate |
| Security | Vitest + scripts | injection corpus (≥30), role matrix, cross-tenant attempts, SSRF/egress suite, sandbox escape/exhaustion, redaction, package-validator fuzz (malicious corpus ≥20), webhook replay | milestone gate |
| Performance | k6 | budgets §6; soak ≥4h at M13 | M4+, M13 |
| Resilience | scripts | worker kill, DB drop, provider chaos (timeout/429/malformed), webhook out-of-order, double-submit, clock skew, disk-full, network partition | milestone gate |
| Migration | scripts | every migration forward on populated DB + promised rollbacks; row counts/checksums | every schema commit |
| Backup/restore | scripts | restore into clean env; ledger balance + hash chain + row counts | M13 (drill recorded) |
| Eval harness | Vitest | harness reproducibility: published scores recomputable from stored runs (R-152) | M10+ |

## 3. Coverage and quality floors

- **Kernel packages:** ≥90% line, ≥85% branch — enforced by CI coverage gate (R-202).
- **Elsewhere:** ≥80% line.
- **Mutation:** ≥80% on kernel (R-204).
- Coverage is a floor: assertions must be meaningful — review checks for assertion quality (branching, negatives, boundary cases), not just line hits.

## 4. Running integration tests without Docker (ADR-0003)

Testcontainers is unavailable (no Docker). The integration harness instead:

1. `scripts/test-services.ps1 verify` — checks WSL services are up (Postgres on `localhost:5432`, mail catcher if needed), with a **clear failure message** telling the operator the exact start command. It never silently falls back to a mock or embedded substitute for integration tests.
2. `scripts/test-services.ps1 up|down` — provisions/tears down a disposable database per test run (`agentstore_test_<pid>`) with migrations applied; runs are isolated by schema.
3. Unit tests that need a database use the same harness (never an in-memory fake).
4. If WSL services are unavailable on a machine, integration tests **fail loudly** — the gate is not weakenable. (Dev convenience alternative: an ephemeral native `postgres` process started by the script if configured — decided at M0 by experiment, recorded in ADR-0003.)

Real services list: PostgreSQL (+ pgvector, pg_trgm), mail catcher (SMTP sink), filesystem object store, local OAuth stand-in, fake clock. Redis is not used (pg-boss queue lives in Postgres).

## 5. Required e2e journeys (R-206)

Each has a Playwright spec against a freshly started full stack:

1. Browse a story → 2. search and filter → 3. open an agent → 4. try-it until trial limit → 5. add free agent → 6. add paid agent in each approval mode → 7. connect tool via OAuth (stand-in) → 8. run an agent → 9. approve / edit / deny an approval → 10. stop a run → 11. schedule a run → 12. read run history + open past run → 13. update agent requesting new permissions → 14. write/edit/vote reviews → 15. compare three agents → 16. subscribe + cancel → 17. redeem code → 18. export my data → 19. delete my account → 20. add team + run it → 21. kill switch → 22. lose and regain network → 23. switch language and theme → 24. whole app by keyboard only.

Browsers: Chromium always; Firefox + WebKit downloads added at M3 (disk permitting — recorded as a gate item, not silently skipped). Viewports: 375×812, 768×1024, 1280×900 (plus 320 and 1920 for responsive matrix).

## 6. Budgets (measured, not vibed)

| Budget | Value | How measured |
|---|---|---|
| Web LCP / INP / CLS | ≤2.5s / ≤200ms / ≤0.1 (mid-tier mobile profile) | Playwright metrics on key routes; recorded per milestone |
| Initial JS per route | ≤200 KB gzipped | build-size script fails on breach |
| API reads p95 | ≤200ms | k6 |
| Search p95 | ≤150ms @200 rps | k6 (M4) |
| Run start p95 | ≤3s (excl. model time) | k6/script |
| Kill switch | all runs stopped ≤5s | timing test |
| Autocomplete p95 | ≤150ms | k6/script (R-066) |

## 7. Test doubles inventory (exhaustive; additions listed here)

| Double | Used by | Never in |
|---|---|---|
| Fake model provider (deterministic, scripted responses, zero cost variance) | unit, contract, most e2e | product code; e2e-with-real-key runs use the real provider instead |
| Fake clock (injected time source) | expiry, schedules, retention, billing cycles | production paths (server time only) |
| Mail catcher (real SMTP sink, local) | integration/e2e for email flows | production (real SMTP or honest "not configured") |
| Local OAuth stand-in (real protocol, local issuer) | integration/e2e for Connect flows | production |
| Filesystem object store (S3-shaped interface) | dev/test | claims of "S3-compatible" in production until MinIO/S3 configured |
| Payment test-mode adapter | integration/e2e billing | production charges (provider test keys when supplied) |

Real-provider e2e: runs whenever `MODEL_PROVIDER_API_KEY` is set; suite tagged `@real-model` and reported separately (never silently skipped — absence is reported as "key not configured").

## 8. Red-team pass (every milestone gate)

Before the gate closes, attack your own work and log attempts in `docs/evidence/<milestone>/redteam.md`:

- malformed/hostile inputs (unicode, huge, deeply nested, wrong types, boundary ints)
- concurrency/race: duplicate submits, double-click, parallel approvals, interleaved ledger ops
- replayed requests (webhooks, approvals, idempotency keys, passkey assertions)
- permission bypass attempts: role escalation, cross-tenant ids, forged scopes, tampered JWT/cookie
- kill processes mid-operation; clock skew; disk-full; network partition (as applicable)
- prompt-injection corpus additions for any new content→model/tool path

Every finding fixed before moving on; unfixed findings are recorded with severity and reason (never hidden).

## 9. Evidence rules

- Report files: `test-runner.txt` (raw), `summary.md` (counts + surprises), `coverage/`, `mutation/`, `screenshots/`, `traces/`, `k6/`.
- Every number in milestone reports comes from these files — no estimated figures.
- Screenshot evidence: hash + dimensions recorded (the environment has a stale-frame read quirk — verify by hash/dimension, read twice if needed).
- The milestone is not done if evidence folders are missing (R-210).

## 10. CI (GitHub Actions definition written at M0)

Jobs: `lint+format+typecheck` → `unit+contract` → `integration (WSL services)` → `e2e (chromium)` → `coverage gate` → (milestone) `mutation`, `security suites`, `k6 smoke`, `SBOM+audit`. **Activation requires creating a GitHub repository — user approval needed** (recorded as pending, not silently done). Local equivalent: `pnpm ci` runs the same sequence.
