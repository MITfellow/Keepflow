# 00 — Vision

**Product name:** AgentStore (placeholder; defined once as the `APP_NAME` constant — will live in `packages/config` — and referenced everywhere else; renaming is a one-line change).

**Status:** Planning baseline, written before any production code. Hostile self-review completed 2026-12-08 (13 blockers, 14 majors, 9 minors — all fixed and re-validated).

## 1. What this is

AgentStore is a marketplace where people discover, try, add, run, supervise and pay for AI agents that act on their behalf — the App Store model applied to agents. Trust is the product: before adding an agent, a person must be able to see exactly what it can access, what it can spend, and what it has actually done.

## 2. Users and jobs to be done

| User | Job to be done |
|---|---|
| Individual professional | "Find an agent that does real work for me, try it safely, and know it can't do more than I allowed." |
| Team / organization lead | "Give my team agents with auditability, caps, and approvals I control." |
| Operations operator (internal) | "Keep the store healthy: import vetted agents, handle reports, suspend bad actors." |

Publisher/developer self-service is explicitly **not** a user of this product (see §5).

## 3. Principles (non-negotiable)

1. **Real, not fake.** Every control is backed by real code. No invented results, scores, reviews, benchmarks or progress. Missing external configuration produces an honest "not configured" state with setup guidance.
2. **Evidence over claims.** Nothing is done until it has been run and observed. Reports contain command output, test results and screenshots — never "should work".
3. **Tests define truth.** No test is weakened, skipped or deleted to go green. Flaky tests are bugs with root causes.
4. **Security and safety first-class.** Agents act for people: assume agents, tools, publishers, users and web content are untrusted. Deny by default; enforce permissions server-side at runtime, never only in the UI.
5. **Honest reporting.** Known gaps live in the ledger; hidden gaps are failures.
6. **Originality and license cleanliness.** Only original artwork, names and icons — no third-party logos or trademarks (including Apple's and any AI company's). Every dependency's license is tracked.
7. **Slow and correct beats fast and plausible.** One verified unit beats five plausible ones.

## 4. The promise (user-facing)

Discover trustworthy agents; see exactly what each can access and spend before adding it; try it safely in a sandbox; supervise it with approvals; cap its spending; audit everything it did.

## 5. Non-goals (explicitly out of scope)

- **Publisher-facing and developer-facing surfaces:** publish/submit screens, agent builder/studio, publisher dashboards and analytics, payouts, publisher sign-up, listing-review workflow UI.
- **Graphical admin console.** Operations run through the internal admin CLI and API (`agentstore-admin ...`). The CLI must run the same validation, scanning and signing pipeline a future publisher portal would use, so adding publishing later needs only UI.
- **Remote (kind c) agent runtime** in this phase — deferred by ADR-0006; declarative and code agents are required and must be fully real.
- Kubernetes / production cloud deployment. This phase builds a production-grade system that runs locally with honest, documented operation.
- Social features beyond reviews (no feeds, follows, comments on reviews).

## 6. Success criteria for the whole project

- A fresh clone plus one documented command brings up the full system and the end-to-end suite passes against it.
- Every published number (rating, success rate, speed, cost, rank) is computed from real stored events with sample size and date; insufficient data shows "Not enough runs yet".
- Ten reference agents, three teams and twelve tools exist as real, working, first-party content.
- Kernel packages (policy engine, ledger, run state machine, vault, package validator) meet 90% line / 85% branch coverage and ≥80% mutation score.
- No open critical or high security findings at release candidate.
