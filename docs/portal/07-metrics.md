# 07 — Metrics (Developer Portal)

Status: planning specification for the Developer Portal. It describes the
target metric system, not a claim that it is built. Sections marked
**Today** describe verified behaviour in this repo as of 2026-12-09;
sections marked **Proposed** require implementation before any number
under them may be shown to a publisher.

Companion documents: `08-finance.md` (all money metrics — the ledger is
the only source), portal doc 02 (architecture / OLAP store detail),
portal doc on pricing (editor UX; price-change rules are summarised in
`08-finance.md` §10).

---

## 1. Principles

1. **Ledger is the only money source.** Revenue, fees, COGS, refunds,
   reserves and earnings are computed from `ledger_entries` (plus the
   finance subledgers in `08-finance.md`), never from analytics events.
   An analytics event may *link* to a ledger transaction (`txId`), but
   if the two disagree, the ledger wins and the discrepancy is a bug
   (see §9 and `08-finance.md` §7).
2. **One computation, two surfaces.** Storefront stats and portal stats
   call the same shared computation library (`packages/metrics`,
   proposed). Configuration may differ (windows, audiences) but the
   arithmetic may not. Metric-equality is test-enforced (§11).
3. **No number without its denominator.** Every rate shows its sample
   size and "data as of" time. Below the minimum sample, show
   "Not enough data yet" — never `0%`, never an estimate.
4. **Privacy by suppression, not by trust.** Breakdowns are suppressed
   below 10 distinct workspaces (k-anonymity, §10). Raw workspace ids
   are never exposed to publishers; internal joins use per-publisher
   pseudonymised ids (§10.2).
5. **Non-production work never contaminates production metrics.**
   Runs carry a `source` (§3.2). Trial/preview, developer-test, eval
   and reviewer runs are measured separately and excluded from production
   **denominators** (success, cost and revenue). Two explicit, narrow
   funnel exceptions do not breach this rule: `trial.started` is an explicit
   funnel-entry stage (§7.3 step 3) and a qualifying action for active
   workspaces (§5.5), while preview-**channel** runs (`source=preview` from
   named-tester channels, 05 §12) are never in the public funnel at all.
6. **Every metric has exactly one owner module** (§5–§8). A definition
   change is a versioned change to that module's code + this dictionary,
   reviewed like a schema change.

### 1.1 Verified baseline (today)

| Capability | State today |
|---|---|
| Runs + append-only `run_events`, `costMinor`, statuses incl. `stopped` (user-stopped) | Exists (`apps/api/src/db/schema.ts:179-207`, lifecycle in `apps/api/src/runtime/lifecycle.ts`) |
| `source` field on runs | **Does not exist yet** — proposed in §3.2 |
| Reviews, `verifiedRun` from completed runs | Exists (`apps/api/src/reviews/service.ts:75-78`) |
| Trust score (pure function) | Exists (`apps/api/src/evals/service.ts:64-85`); null below 10 terminal samples |
| Run success stats | Exists (`apps/api/src/evals/service.ts:24-42`) — **source-blind today: filters only by `agentSlug`; denominator = `completed + failed` (`stopped`/`expired` excluded from the rate but included in the total); eval dry-runs count**; must migrate to §6.4 semantics |
| Search | Exists; **no impression logging yet** |
| Analytics event pipeline / rollups / OLAP | **None** — everything in §4 and §9–§12 is proposed |
| Money | Double-entry ledger, test-mode provider (see `08-finance.md` §2) |

Two consequences of the baseline that implementers must not paper over:

- Today's `computeRunStats` (§1.1) filters only by `agentSlug` and is
  source-blind: its denominator is `completed + failed` (`stopped`/`expired`
  are excluded from the rate but included in the total), and eval dry-runs
  count. The portal definition (§6.4) is stricter — production-source only,
  same completed/(completed+failed) rate excluding `stopped`/`expired` from
  numerator and denominator alike. Until the migration in §11 lands,
  storefront and portal numbers **will** differ; the portal must not
  ship a success-rate chart until they converge.
- Today's `verifiedRun` counts any completed run for the slug in any of
  the reviewer's workspaces, regardless of source. Once `source`
  exists, only `production` completions count toward the headline
  rating aggregate (§7.1) — **sandbox-inclusive**: a completed production
  run of a code agent counts exactly like a declarative one (code agents
  execute only inside the sandbox, so the run is still a real production
  run). Reviews written before the change keep their badge history;
  aggregates are restated by backfill (§9.5).

---

## 2. Audiences and visibility

| Audience | Sees | Never sees |
|---|---|---|
| Publisher (own agents only) | Metrics for agents owned by their publisher org, sliced per §5–§8, subject to k≥10 suppression; exact own earnings from the ledger (`08-finance.md`) | Other publishers' agents, other workspaces' identities or per-workspace drill-down, raw events, other publishers' money |
| Storefront visitor | Public aggregates only: success rate, rating, trust score — each with sample size + date, only at/above minimum sample (§7) | Funnel, cost/run distribution detail, search terms, denial insights |
| Operator (internal) | All metrics, discrepancy view (`08-finance.md` §7), alert signals (§8.1) | — (internal tooling, audited) |

A publisher is defined by publisher-org membership resolved
server-side. Client-supplied ids never widen visibility.

---

## 3. Event taxonomy (proposed ingestion contract)

Analytics consumes **events**, not screen scrapes. Each event is
emitted through the transactional outbox (§9.2) by the owning service
in the same database transaction as the state change it describes, so
an event can never describe a change that was rolled back.

### 3.1 Event envelope (every event)

| Field | Meaning |
|---|---|
| `eventId` | UUID, globally unique; ingestion dedupe key |
| `eventType` | From the closed taxonomy in §3.3; unknown types are dropped + counted, never stored ad hoc |
| `schemaVersion` | Integer ≥1 per type; consumers support current and previous version (§9.3) |
| `occurredAt` | Server time of the underlying state change (UTC ISO-8601), not client time |
| `receivedAt` | Ingestion time; `occurredAt` drives bucketing, lag uses both |
| `actorWorkspaceId` | Internal only; never returned by the query API (§10) |
| `publisherOrgId` (attribution) | Resolved server-side from the agent/installation; absent on platform-level events |
| `agentId`, `agentVersionId` | Pinned snapshot at event time (versions are immutable) |
| `runId` / `installationId` / `approvalId` / `txId` | Links where applicable; `txId` links money events to the ledger without making the event authoritative |
| `source` | Run source (§3.2) where a run is involved |
| `currency`, `amountMinor` | Only on money-adjacent events, for joining; never summed for reporting (§1.1 of `08-finance.md`) |

Envelope fields are validated at publish (Zod, in `packages/contracts`)
and again at ingestion. Malformed events go to a dead-letter counter
with the reason code; they never partially apply.

### 3.2 Run source (proposed column)

`runs.source ∈ {production, developer_test, preview, eval, reviewer}`,
defaulting to `production` only for runs started from an active
installation by a workspace member.

| Source | Set when | Counts toward production metrics? |
|---|---|---|
| `production` | Member runs an installed agent (manual or scheduled) | Yes — the only source that does |
| `developer_test` | Publisher/developer tests own agent in a dev workspace | No (measured for §8.4 dev-tooling metrics) |
| `preview` | (a) Named-tester preview channels only (05 §12: ≤100 named testers, no public access) — never in the public funnel; (b) storefront Try-It / trial dry-run on sample data — the `trial.started` funnel-entry event (§7.3 step 3) only. The two are distinguished at ingestion by channel/trial origin; both are excluded from every production denominator | No — (a) never in public funnel; (b) funnel step only (§7.3) |
| `eval` | Eval harness dry-runs | No (eval scores are a separate, labelled input to trust) |
| `reviewer` | Review/moderation verification runs | No |

Existing rows backfill to `production` **except** rows provably created
by the eval harness or trial path (identifiable via `run_events`
payloads / dry-run markers); anything ambiguous is backfilled
`reviewer`-excluded as `preview` and flagged in the backfill report
(§9.5) rather than silently promoted.

### 3.3 Event types

| Event | Emitted by (owner) | Today? |
|---|---|---|
| `catalog.search_performed` (query terms hashed/normalised per §7.2, result count, filters) | Search | Proposed — search exists, logging does not |
| `catalog.impression` (agent card shown, surface, position) | Catalog/Search | Proposed |
| `agent.viewed` (detail page or sheet opened) | Catalog | Proposed |
| `trial.started`, `trial.completed`, `trial.limit_reached` | Runtime (trials) | Proposed (trial runs exist) |
| `installation.add_started`, `installation.add_step_completed` (step id), `installation.add_completed`, `installation.add_failed` (reason code) | Catalog/installations | Proposed (installations exist) |
| `installation.removed` | Catalog/installations | Proposed (removal exists) |
| `run.started`, `run.completed`, `run.failed`, `run.stopped`, `run.expired` | Runtime | Derivable today from `runs`/`run_events`; emit going forward |
| `approval.requested`, `approval.approved`, `approval.denied`, `approval.edited`, `approval.expired` | Kernel/approvals | Derivable today from `approvals` table; emit going forward |
| `kernel.decision` (allow/deny/require_approval + reason code, action/scope/risk/tool) | Kernel | Proposed — no `kernel.decision` rows are persisted today; only indirect approval/audit traces exist; denial-by-action (§8.3) needs this |
| `review.submitted`, `review.updated` | Reviews | Proposed (reviews exist) |
| `tool.call_completed`, `tool.call_failed` (error class) | Tool gateway | Proposed (gateway exists) |
| `report.problem_submitted` (controlled reason enum) | Catalog/reports | Proposed — no problem-report entity exists in this repo today; see §8.1 |
| `metrics.alert_evaluated` | Metrics worker | Proposed (internal) |

Money-moving state changes emit **no** analytics event of their own;
finance reads the ledger directly (`08-finance.md`).

---

## 4. Windows, buckets and defaults

- All buckets are UTC. Day/week/month boundaries are UTC calendar
  periods unless a metric says otherwise.
- Default portal window: **last 30 days**; allowed windows: 24h, 7d,
  30d, 90d, and custom ranges clamped to retained data (§9.4). The
  query API (§10.3) whitelists windows — arbitrary windows are a
  differencing hole.
- Cohort metrics (retention, §7.4) use ISO weeks.
- Every response carries `dataAsOf` (the `occurredAt` watermark of the
  newest applied event) and `computedAt`. UI renders "Data as of …"
  from `dataAsOf`, never from wall-clock now.

Owner-module codes used in §5–§8: **METRICS** (`packages/metrics`),
**RUNTIME**, **CATALOG**, **KERNEL**, **REVIEWS**, **SEARCH**,
**LEDGER** (billing). The owner is the module that must change + test
when a definition changes.

Privacy codes: **K10** = cell suppressed when distinct workspaces
underlying it < 10; **IMP10** = shown only at ≥10 impressions;
**OWN** = exact values only to the owning publisher (money, own-agent
totals), slices still K10; **PUB10** = public aggregate shown only at
≥10 terminal samples (matches the existing trust-score floor).

---

## 5. Metric dictionary — adoption and activity

Metric IDs in §5–§8 (snake_case, in backticks in the Metric column) are a
**clean closed list**: these IDs — and no others — are accepted by the
query API (§10.3) and mirrored into the OpenAPI contract. Canonical IDs
include `installs_completed`, `uninstalls`, `active_workspaces`,
`runs_completed`, `runs_failed`, `success_rate`, `approval_denied`,
`rating_avg`, `search_terms_top`, `revenue_gross`, `refunds`.

| # | Metric | Formula | Source events / tables | Window | Exclusions | Caveats | Privacy | Owner |
|---|---|---|---|---|---|---|---|---|
| 5.1 | Installs completed (`installs_completed`) | count(`installation.add_completed`) | Installations; event §3.3 | 30d default | `developer_test` workspaces; re-adds after removal count as new installs (stated on chart) | Counts the add transaction, not "active now" — see 5.2/5.5 | K10 slices; OWN totals | CATALOG |
| 5.2 | Net active installs | installs active at T = 5.1 cumulative − removals cumulative, per agent version pinned | `installations` state | Point-in-time | Removed installations; suspended agents excluded from public sum, flagged internally | An install pinned to an old version is still active; version split is a dimension | K10 | CATALOG |
| 5.3 | Uninstalls (`uninstalls`) — removals | count(`installation.removed`) | Installations | 30d | Removals by account/workspace deletion (counted separately as `removed.account_deleted`) | Deleting a workspace is not productfeedback; never merge the two | K10 | CATALOG |
| 5.4 | Uninstall rate | 5.3 ÷ installs active at window start | Derived from 5.2/5.3 | 30d | As above | Small bases explode; suppress below PUB10-equivalent (≥10 active installs) | K10 | CATALOG |
| 5.5 | Active workspaces (`active_workspaces`) — DAU | distinct workspaces with ≥1 qualifying action on a given UTC day | Qualifying actions: production `run.started`, `installation.add_completed`, `trial.started` (see note) | Per day | `developer_test`/`eval`/`reviewer` actions; preview-channel runs (05 §12, never public-funnel/DAU); preview-only browsing (that is reach, §7.3) — storefront `trial.started` is the sole trial exception (§1.5/§7.3) | "Active" is action-defined, not login-defined; login-only days do not count. State the definition on the chart | K10 (publisher slices = workspaces active on *their* agents) | METRICS |
| 5.6 | Active workspaces — WAU / MAU | Same definition over ISO week / calendar month | As 5.5 | Week / month | As 5.5 | WAU/MAU are not sums of DAU | K10 | METRICS |
| 5.7 | Active-workspace ratio | DAU÷MAU (stickiness), WAU÷MAU | 5.5/5.6 | Month | As 5.5 | Report with both inputs; meaningless <10 MAU | K10 | METRICS |

Note on 5.5: browsing (`agent.viewed`) is deliberately **not** a
qualifying action — it is top-of-funnel reach (§7.3), and counting it
would inflate "active" with people who never ran anything.

## 6. Metric dictionary — runs, cost, latency, approvals

| # | Metric | Formula | Source | Window | Exclusions | Caveats | Privacy | Owner |
|---|---|---|---|---|---|---|---|---|
| 6.1 | Runs started | count(`run.started`) | `runs` + events | 30d | Non-production sources (shown separately per source, K10) | Includes runs that later expire/stop | K10 | RUNTIME |
| 6.2 | Runs completed (`runs_completed`) | count(`run.completed`) | §6.1 | 30d | As 6.1 | Terminal | K10 | RUNTIME |
| 6.3 | Runs failed (`runs_failed`) | count(`run.failed`) | §6.1 (+ failure class breakdown dimension) | 30d | As 6.1 | `expired` is **not** failed; see 6.4 note | K10 | RUNTIME |
| 6.4 | Success rate (`success_rate`) | completed ÷ (completed + failed) | §6.2/6.3 | 30d + lifetime | `stopped` (user-stopped) and `expired` excluded from numerator **and** denominator; non-production sources excluded; shown with sample size = denominator | A user stopping a hung run is not an agent failure and not a success. Minimum sample 10 (PUB10) before a public/storefront value; portal shows "Not enough data yet" below it. This replaces today's source-blind `computeRunStats` (§1.1) | PUB10 public; K10 slices | RUNTIME + METRICS |
| 6.5 | Stopped rate | stopped ÷ started | Events | 30d | Non-production | Early-warning signal; a spike is an alert input (§8.1) | K10 | RUNTIME |
| 6.6 | Expired rate | expired ÷ started | Events | 30d | Non-production | Expiry (approval timeout / queue TTL) reported separately, never folded into failures | K10 | RUNTIME |
| 6.7 | Cost per run — mean | Σ`runs.costMinor` (completed production runs) ÷ count | `runs.costMinor`, per currency | 30d | Failed/stopped/expired excluded from headline (available as dimension); non-production excluded; **never averaged across currencies** | `costMinor` semantics must be pinned at ingestion: consumer charge captured vs provider COGS are different fields going forward (§4 of `08-finance.md`); until pinned, label which one is shown. Capture happens on completion; failed runs may still capture partial cost in the ledger — that money is in §8.2 metrics, not here | K10; OWN | RUNTIME |
| 6.8 | Cost per run — median | Median of same distribution as 6.7 | As 6.7 | 30d | As 6.7 | Median is the headline (means are skewed by long runs); always show mean + median + n together. Also the input to the margin calculator (`08-finance.md` §9.3) — there the source is eval runs, labelled as such | K10; OWN | METRICS |
| 6.9 | Latency p50 / p95 | Percentiles of `finishedAt − startedAt` over terminal (completed+failed) production runs | `runs` timestamps | 30d | `stopped`/`expired`; queued-not-started | Includes time waiting_approval — approval latency inflates both percentiles; publish the caveat and, as a dimension, median approval-wait (§8.3). Percentiles need n≥20 to show p95 | K10 | RUNTIME |
| 6.10 | Approval request rate | `approval.requested` ÷ production runs started | `approvals` | 30d | Non-production | High rate = friction or risky agent; interpret with 6.11/6.12, never alone | K10 | KERNEL |
| 6.11 | Approval approve rate | approved ÷ decided (approved+denied+edited) | `approvals` | 30d | `expired` excluded from denominator (shown in 6.13) | "Edited" counts as decided-not-approved-as-shown; breakdown by decision is a dimension | K10 | KERNEL |
| 6.12 | Approval denied (`approval_denied`) — deny rate | denied ÷ decided | `approvals` | 30d | As 6.11 | Denial of a *specific action* is insight (§8.3); overall deny rate is an alert input (§8.1) | K10 | KERNEL |
| 6.13 | Approval expiry rate | expired ÷ requested | `approvals` | 30d | — | Expiry = nobody decided (lazy expiry exists today); high expiry usually means notification/UX failure, not agent failure | K10 | KERNEL |
| 6.14 | Approval median decision time | Median(`decidedAt − requestedAt`) over decided | `approvals` | 30d | Expired excluded | Pairs with 6.13 | K10 | KERNEL |

## 7. Metric dictionary — funnel, retention, ratings, search

### 7.1 Rating aggregates

| # | Metric | Formula | Source | Window | Exclusions | Caveats | Privacy | Owner |
|---|---|---|---|---|---|---|---|---|
| 7.1 | Headline rating (`rating_avg`) | Mean stars over reviews with `verifiedRun = true` **from a completed production run (sandbox-inclusive — code-agent production runs count; they execute only in the sandbox)** | `reviews` + runs (source-aware, §1.1) | Lifetime + 90d rolling variant | Non-verified reviews excluded from headline (count shown separately); one review per user per agent (upsert exists today) | Always shown with verified-review count. Unverified reviews remain visible individually, marked unverified | PUB10-equivalent: suppress headline below 10 verified reviews, show count only | REVIEWS |
| 7.2 | Verified-review share | verified reviews ÷ all reviews | `reviews` | 30d | — | Health signal for review integrity | K10 | REVIEWS |
| 7.3 | Trust score | Existing pure function: 40% success (§6.4) + 30% rating (§7.1) + 20% best eval + 10% log-confidence; null <10 terminal samples | `evals/service.computeTrustScore` today; moves to METRICS with identical weights | Point-in-time | — | Weights are part of the definition; changing them is a dictionary change + storefront/portal equality test (§11). Never display a score with null components as a number | PUB10 | METRICS (from REVIEWS/evals) |

### 7.2 Search terms

Search logging is proposed (§3.3). Terms are normalised (lowercase,
trimmed, capped length) and bucketed; raw query text is stored only in
the 90-day raw tier (§9.4) and never shown below threshold.

| # | Metric | Formula | Source | Window | Exclusions | Caveats | Privacy | Owner |
|---|---|---|---|---|---|---|---|---|
| 7.4 | Search impressions | count of `catalog.search_performed` returning ≥1 result mentioning the agent's publisher catalogue scope | Search events | 30d | Empty queries (never fire today); bot/self traffic from publisher's own workspace excluded | "Impression" for search = result set contained the agent, not that a human saw the card at a given position — position is a dimension, not a guarantee of visibility | IMP10: term shown only if ≥10 impressions in window across the catalogue; per-agent slices K10 | SEARCH |
| 7.5 | Top search terms (`search_terms_top`) | Terms ranked by impressions (7.4) with click/view-through per term | Search + `agent.viewed` join on session-less event chain | 30d | Terms <10 impressions suppressed entirely (no "other" bucket that leaks the tail) | Terms are user text: display escaped plain text only; never render as HTML; profanity/PII trimming is an ingestion rule, not a display filter | IMP10 | SEARCH |
| 7.6 | Search CTR | `agent.viewed` attributed to a search ÷ impressions for that agent | Events | 30d | Direct navigation | Attribution window: view within the same search session/sequence; otherwise unattributed | K10 | SEARCH |

### 7.3 Funnel (impression → active)

One canonical funnel per agent (and per publisher portfolio). Steps
are distinct-workspace counts (a workspace counts once per step) —
event counts are a secondary, labelled view.

| Step | Definition | Source |
|---|---|---|
| 1. Impression | Workspace saw the agent in search/catalogue results | `catalog.impression` (§7.2 caveat) |
| 2. View | Opened agent detail | `agent.viewed` |
| 3. Try started | Started a storefront Try-It/trial run on sample data (**not** a 05 §12 preview-channel run — preview-channel runs never enter this funnel) | `trial.started` (`source=preview`, trial origin; §3.2) |
| 4. Add started | Began the add flow (first step event or `add_started`) | `installation.add_started` |
| 5. Add completed | Installation committed | `installation.add_completed` = §5.1 |
| 6. First run | First completed **or failed** production run (a failed first run still proves activation intent; success is §6.4) — also publish completed-only variant as dimension | `run.started` production, first per workspace×agent |
| 7a. Active 7d | Ran (production, any agent of this publisher for portfolio view; this agent for agent view) within 7 days after add-completed | Runs joined to cohort |
| 7b. Active 30d | Same at 30 days | Runs joined to cohort |

**Drop-off** is reported per step as `1 − step(n+1)/step(n)` and
cumulative from step 1, always with the step counts and n. Steps are
**not** required to be strictly sequential in behaviour (a workspace
may add without trying — step 3→5 directly); the funnel therefore
reports both the canonical path and the direct-add share
(`add_completed` with no prior `trial.started` for that
workspace×agent). Forcing non-sequential behaviour into a single path
would fabricate drop-off. **Add-flow drop-off by step** (§8.5) is the
per-step view inside step 4→5.

Window: trailing 30 days of step-1 entry, cohorts followed to 7/30d
maturity (immature cohorts labelled, never extrapolated). Privacy:
K10 per step slice; a step below 10 distinct workspaces suppresses
that step and everything downstream of it in that slice.

### 7.4 Retention cohorts

| # | Metric | Formula | Notes |
|---|---|---|---|
| 7.7 | Cohort retention (week of first add) | Cohort = workspaces whose first `add_completed` for this publisher's agents falls in ISO week W. Retained at week W+k = share with ≥1 production run on any of the publisher's agents in W+k | Also publish per-agent cohorts (first add of that agent). Cohort week is by **first** add; later adds of other agents join the original cohort at portfolio level. Account-deleted workspaces exit the denominator from deletion week (labelled). Cells with cohort size <10 suppressed (K10); retention cells for mature cohorts only — immature weeks shown as "pending", never 0% |
| 7.8 | Cohort active-7d / active-30d | §7.3 steps 7a/7b restated as cohort summaries | Same cohort definition as 7.7 |

---

## 8. Metric dictionary — tools, tokens, alerts, money-adjacent

### 8.1 Alerts (publisher/operator signals — NOT rollout guardrails)

> **Rollout safety thresholds live in `05-release-pipeline.md` §10.4**
> (guardrails that auto-pause/auto-suspend a rollout). The items below are
> distinct **alerts** — publisher/operator notifications only (config keys
> `alert_*`); an alert never pauses, suspends, or rolls back a rollout.

Alerts are computed in the metrics worker (owner METRICS), evaluated
on each rollup, and surfaced to the publisher in plain language
("More runs failed this week than usual") plus internally for
operators. Thresholds below are **proposed starting values to be
tuned with data**, labelled as such in UI/config — they are not
measured facts.

| Alert | Definition | Proposed trigger (config) | Source |
|---|---|---|---|
| Failure-rate delta | §6.4 over trailing 7d minus prior 7d (percentage points), requires ≥10 terminal runs in each window | ≥ +10pp with both windows ≥10, or config `alert_failure_delta_pp` | Runs |
| Denial spike | §6.12 deny rate vs 28-day baseline median | ≥ 2× baseline and ≥ config count floor (`alert_denial_spike_count`) | Approvals + `kernel.decision` |
| Problem reports | `report.problem_submitted` count, 7d vs 28d baseline | ≥ config count (`alert_problem_reports_count`, e.g. 3) **or** any single report with a safety-class reason (immediate, no threshold) | Proposed report events (§3.3) |
| Cost spike | Mean §6.7 trailing 7d vs prior 7d, per currency | ≥ +25% (config `alert_cost_spike_pct`) with n≥10 each side | Runs.costMinor |
| Stopped-rate spike | §6.5, same pattern | ≥ 2× baseline (config `alert_stopped_spike_factor`) | Runs |

A triggered alert never changes a public number by itself and never
acts on a rollout; it creates a reviewable notice. Repeated alerts can
feed the trust pipeline only through the defined inputs (§7.3) — no
silent score penalties.

### 8.2 Money metrics (ledger only)

All rows below are computed **from the ledger/finance subledgers**
(`08-finance.md` §3–§5) grouped by publisher org, agent, version,
currency and ledger `kind`. Analytics events may link to a `txId`
for drill-down but contribute **zero** to these totals. Amounts are
integer minor units + currency; cross-currency sums are forbidden —
report per currency or not at all.

| # | Metric | Formula (ledger terms) | Caveats | Privacy | Owner |
|---|---|---|---|---|---|
| 8.1 | Revenue gross (`revenue_gross`) — gross consumer spend | Σ capture legs (credits→split) over window, by `kind` = run_capture / subscription / plan purchase | Includes failed-run partial captures where the ledger captured them (§6.7 caveat) — labelled | OWN exact; slices K10 | LEDGER |
| 8.2 | Platform fees | Σ legs to platform revenue (fee account) | Fee defined in `08-finance.md` §9 config; shown with the config values in force at transaction time, not today's values | OWN | LEDGER |
| 8.3 | Pass-through COGS | Σ legs to COGS pass-through accounts (model + tool separately) | Money the platform collected to pay vendors on the publisher's behalf; **not** publisher earnings, **not** platform revenue. Bundled pricing has no pass-through leg (§4.3/§4.4 of finance doc) | OWN | LEDGER |
| 8.4 | Publisher gross earnings | Σ legs credited to publisher payable + reserve (pre-payout, pre-refund-adjustment) | Gross means before reserve release timing and before refunds/chargebacks that land later | OWN | LEDGER |
| 8.5 | Refunds (`refunds`) | Σ refund legs (consumer credits restored / payable reversed), split by refunded component (fee, payable, COGS, reserve) | A refund reduces the component it reverses; never netted silently against this period's gross (§8 finance doc statement rules) | OWN | LEDGER |
| 8.6 | Reserve movements | Σ legs into rolling reserve; Σ legs released to payable; reserve balance at T | Balance must tie to §8.4 − payouts − refunds component (§8 reconciliation) | OWN | LEDGER |
| 8.7 | Trial subsidy cost | Σ trial-funding legs charged to publisher trial budget | Publisher-funded trials (`08-finance.md` §4.5); consumer charge is 0 by construction | OWN | LEDGER |
| 8.8 | Net earnings (cash-basis to date) | Gross earnings − refunds − chargeback reversals − reserve still held − trial subsidy accrued | The honest "what you've banked or will bank" number; always shown beside 8.4 (accrual) with the bridge items listed, never alone | OWN | LEDGER |

### 8.3 Tools, tokens, denials

| # | Metric | Formula | Source | Window | Exclusions | Caveats | Privacy | Owner |
|---|---|---|---|---|---|---|---|---|
| 8.9 | Tool usage | count(`tool.call_completed`) + count(`tool.call_failed`) per tool slug × action | Gateway events | 30d | Non-production runs | Completion without error-class detail goes to `unknown` bucket, labelled | K10 | KERNEL (gateway) |
| 8.10 | Tool error rate | failed ÷ (completed+failed) per tool/action | As 8.9 | 30d | As 8.9 | A denied-by-policy call is **not** a tool error (it is §8.12); gateway 5xx/timeout/auth errors are. Misclassifying denials as errors punishes publishers for correct enforcement | K10 | KERNEL |
| 8.11 | Token use | Σ prompt + Σ completion tokens per run/agent; mean tokens per completed production run | Model gateway usage in `run_events` payloads | 30d | Simulator/fake-provider runs excluded from publisher-facing token metrics (labelled "simulated" internally only) | Providers that don't report usage → tokens = unknown, excluded from mean with the exclusion count shown. Never estimate silently. Real-provider usage fields exist today (`usage.promptTokens/completionTokens`); percentages derived from fake-provider arithmetic must not be presented as measured usage | K10 | RUNTIME |
| 8.12 | Denial-by-action insights | Denials (`approval.denied` + `kernel.decision=deny`) grouped by action/scope, risk, tool; each with §6.10–6.12 denominators for that action | Approvals + proposed `kernel.decision` events | 30d | Non-production | The deliverable is "users keep denying `calendar.write`" with counts, not a leaderboard of users. Reason codes come from the kernel; free-text previews are never aggregated/shown here | K10 per action cell | KERNEL |
| 8.13 | Median approval wait | §6.14 restated as latency context for §6.9 | Approvals | 30d | — | Shown next to latency so approval wait isn't blamed on the agent | K10 | KERNEL |

### 8.4 Developer-tooling metrics (source-segregated)

| # | Metric | Formula | Notes |
|---|---|---|---|
| 8.14 | Developer-test runs | count `run.started` where `source=developer_test`, per agent | Publisher's own testing volume; feeds `dev_test` metering visibility (`08-finance.md` §4.11). Never in §6 denominators |
| 8.15 | Eval pass trend | Eval suite scores over time per agent version (existing eval results) | Labelled by suite + sample size + date (existing shape); eval runs are dry-runs on a deterministic provider where configured — say so |

### 8.5 Conversion metrics

| # | Metric | Formula | Source | Window | Exclusions | Caveats | Privacy | Owner |
|---|---|---|---|---|---|---|---|---|
| 8.16 | Trial-to-add conversion | Workspaces with `add_completed` within 30d after first `trial.started` (that had no prior install) ÷ workspaces with `trial.started` | Trials + installations | 30d entry cohort, matured | Reinstalls; `developer_test` | Direct-adders (§7.3) are **not** in either side — this measures trial→add only. Immature cohorts labelled | K10 | METRICS |
| 8.17 | Add-flow drop-off by step | Per add-flow step s: started s − completed s, and step conversion completed÷started | `installation.add_step_completed` events | 30d | Flow restarts by same workspace collapsed to the furthest step reached per attempt | Steps are defined by the add UX (permission review → pricing/plan → confirm). A step that doesn't exist yet has no metric — inventing steps in analytics before they exist in UX is forbidden | K10 | CATALOG + METRICS |
| 8.18 | Impression→add (overall) | Distinct workspaces reaching `add_completed` ÷ distinct workspaces at impression, 30d entry cohort | Funnel §7.3 | 30d entry | As funnel | Headline funnel health; always with the step table, never alone | K10 | METRICS |

---

## 9. Freshness, ingestion, retention, storage

### 9.1 Freshness contract

- Every metric response and chart carries `dataAsOf` (§4). UI copy:
  "Data as of [time]". A chart without a visible data-as-of is a bug.
- **Rollup lag target:** a rollup covering events with
  `occurredAt ≤ T` is queryable within **15 minutes** of T under normal
  operation (measured as p95 over 7 days; breaches page the operator
  and stamp affected charts "updating — data may be incomplete").
  The 15-minute figure is a target/SLO to be validated once the
  pipeline exists; until it is measured, charts must say "updates
  approximately every 15 minutes" rather than implying real-time.
- Money metrics are **not** subject to analytics lag: they read the
  ledger at query time (statement/payout reads are always exact).
  If a money chart and the ledger disagree, the chart is wrong by
  definition (§1) and the reconciliation job (§7 of finance doc)
  must catch it.

### 9.2 Idempotent ingestion via outbox

1. Domain service writes state change + outbox row in one transaction.
2. Relay publishes outbox rows at-least-once; consumers dedupe on
   `eventId` (unique constraint) — replay of any event is a no-op.
3. Rollup jobs apply events idempotently per bucket: applying the
   same `eventId` twice changes nothing (enforced by an applied-events
   table keyed on `eventId`, tested by replay tests).
4. Ledger-linked events dedupe on `txId` the same way; a second event
   for the same `txId` with different amounts is a discrepancy (§1),
   logged and alerted, never summed.

### 9.3 Schema versioning

- Each event type has `schemaVersion`. Consumers accept current and
  previous version simultaneously; producers emit current only.
- A breaking change = new version + dual-read window ≥ one raw
  retention period (§9.4), then the old version is retired by
  migration. Old rollup buckets are **restated by backfill** (§9.5)
  under the new definition, with `definitionVersion` stamped on the
  bucket row so a restated series is distinguishable from a native one.
- Metric definitions themselves are versioned (`metric@version`);
  the dictionary in §5–§8 is the human-readable record. Changing a
  formula without bumping the version is a release-blocking defect.

### 9.4 Retention

| Tier | Retention | Config |
|---|---|---|
| Raw events | **90 days** (configurable, `ANALYTICS_RAW_RETENTION_DAYS`) | After expiry, raw rows are deleted; rollups beyond the window remain recomputable only from longer tiers |
| Daily rollups | **25 months** (`ANALYTICS_ROLLUP_RETENTION_MONTHS`) | Covers ≥24 month-over-month comparisons |
| Cohort tables | With rollups (25 months), then archived aggregates only | Cohort membership lists (pseudonymised, §10.2) expire with raw tier; cohort *counts* persist in rollups |

Deletion honours workspace/account deletion: personal identifiers in
raw events are pseudonymised at ingestion (§10.2) and raw rows for a
deleted workspace are purged within the raw tier window; rollup
counts are adjusted only where the deletion workflow mandates it
(account-deletion erasure already exists for operational tables —
analytics must not become a back-door copy of erased data).

### 9.5 Late events and backfill

- **Watermark:** rollups complete a bucket when `occurredAt` passes
  bucket end + allowed lateness (default: bucket + 15 min, matching
  §9.1). Events arriving after completion restate the affected
  buckets (upsert) and set `restatedAt`; UI may show "updated" but
  never needs to explain restatement to publishers.
- **Late beyond raw retention:** dropped + counted in a
  `late_dropped` operator metric; never force-fit into a later bucket.
- **Backfill** (initial load and definition changes): replay from
  source tables (`runs`, `run_events`, `approvals`, `installations`,
  `reviews`, `ledger_entries`) in `occurredAt` order through the same
  dedupe path as live ingestion. Backfills run as dry-run first
  (counts + checksum per bucket vs direct SQL), then apply. A backfill
  that cannot reconcile a bucket to source SQL does not ship.
- Backfill of `source` (§3.2) and of the §6.4 success-rate restatement
  (§1.1) are the first two mandatory backfills; both emit a report
  of reclassified rows.

### 9.6 OLAP store — summary (detail in portal doc 02)

Recommendation (portal doc 02 §10.3, summarised here so this doc
stands alone): **partitioned PostgreSQL tables first** — day-range
partitions in the existing cluster, separate schema so the store can
be extracted later; raw stream partitions move to object storage
after the 90-day raw window (§9.4). **TimescaleDB only on measured
pain** (rollup query p95 over budget on partitioned PG); **ClickHouse
deferred** until publishers must query raw events rather than
pre-aggregated rollups, which is not the portal's access pattern
(publishers query agent×day×metric aggregates, a small cardinality).
Rationale: zero new infrastructure, one backup/SQL story, joins to
the system of record for reconciliation; a new store now would be
unmeasured operational surface. Revisit triggers (any one sustained
over 2 weeks, per doc 02): rollup lag SLO (§9.1) breached despite
tuning; portal query p95 above budget at 30d windows. Full option
analysis, partitioning, and migration path live in portal doc 02
§10.3/§13.2 — this section is the decision summary only and must not
drift from it.

---

## 10. Privacy: k-anonymity, pseudonymisation, query API

### 10.1 Suppression rule

- Any cell (metric × slice) whose underlying distinct-workspace count
  is **< 10 is suppressed**: the API returns `suppressed: true` with
  no value (not 0, not "<10" as a number that enables arithmetic —
  UI may render the words "Fewer than 10 workspaces" as static text).
- Suppression is computed on distinct workspaces, not event counts:
  1 workspace × 1,000 runs is still suppressed.
- Portfolio totals for a publisher's own agents follow the same rule
  for workspace-count denominators; the publisher's **own money**
  (ledger, `08-finance.md`) is exact and exempt — it reveals nothing
  about other tenants.
- Complementary suppression: if a slice is suppressed but its
  complement (total − other slices) would reveal it, suppress the
  next-smallest slice too (§10.3 differencing).

### 10.2 Pseudonymised workspace ids

- Raw `workspaceId` never leaves the operational database into
  analytics rollups. Rollup/cohort joins use
  `workspacePseudoId = HMAC-SHA256(publisherSalt, workspaceId)`
  truncated, where `publisherSalt` is a per-publisher secret from
  configuration/secret store (never in the repo, never logged).
- Salts differ per publisher so the same workspace is unlinkable
  across publishers. Per portal doc 02 §10, salts are generated per
  publisher org, stored via the vault envelope system, and tagged by
  salt version on each row; rotation **re-pseudonymises** stream
  partitions (old partitions keep their old salt version), preserving
  cohort continuity. Rotation is still an operator action, not a
  routine config change, because re-pseudonymisation is a backfill
  (§9.5) that must be verified before the old salt is retired.
- Pseudonymised ids are **join keys for counting only**. They are not
  a queryable dimension (§10.3) and are never returned in API
  responses.

### 10.3 Query API contract (proposed `/dev/v1/analytics/*`, per portal doc 02 §8.10d)

Whitelist model — anything not listed is rejected, not ignored:

- **Metrics:** the closed set in §5–§8 by id (`installs_completed`,
  `success_rate`, `runs_completed`, `runs_failed`, `active_workspaces`,
  `uninstalls`, `approval_denied`, `revenue_gross`, `refunds`, `rating_avg`,
  `search_terms_top`, plus the remaining §5–§8 row IDs). No arbitrary
  expressions, no raw event access. This list is mirrored into OpenAPI.
- **Dimensions:** `date` (whitelisted granularities: day, ISO week,
  month), `agent`, `agentVersion`, `tool`, `action`, `scope`, `risk`,
  `source`, `status`, `failureClass`, `currency` (money metrics),
  `planId` (agent pricing plan). **Not** dimensions: workspace (raw or
  pseudonymised), user, IP, query text (except the aggregated,
  thresholded §7.2 terms view), free-text anything.
- **Windows:** §4 whitelist only.
- **AuthZ:** publisher-org membership resolved server-side; queries
  are implicitly scoped to the caller's publisher org — a query
  naming another org's agent returns the same shape as non-existent
  (no existence oracle).
- **Every response:** `metric`, `definitionVersion`, `window`,
  `dataAsOf`, `computedAt`, per-cell `n` (sample size) and
  `suppressed` flags (§10.1). A cell without `n` is a contract breach.

### 10.4 Differencing protections

Holding the whitelist is necessary but not sufficient: overlapping
legitimate queries can still isolate a small group
(`total − (total − group)`). Defences, all required:

1. **Rounding:** distinct-workspace counts in publisher-facing slices
   are rounded to the nearest 5 (counts ≥10); rates are computed from
   unrounded internals but returned rounded to 1 decimal place with
   `n` also rounded per this rule. (Rounding parameters are config;
   the *existence* of rounding is not optional.)
2. **Per-org query budgets:** each publisher org has a query budget
   (queries/hour + distinct-metric×slice combinations/day, config
   `METRICS_QUERY_BUDGET_*`); exceeding it returns 429 with
   `Retry-After`. Budgets are per-org, never global-bucket-shared.
3. **Window/granularity discipline:** only whitelisted windows and
   granularities (§10.3), so "shift by one day" differencing has no
   legal query pair.
4. **Complementary suppression** (§10.1).
5. **Query audit log:** every portal metrics query (org, metric,
   slices, window, response suppressed-cell count) is audit-logged
   internally; anomalous patterns (systematic complement probing)
   alert operators. Audit rows contain no workspace ids.

### 10.5 Adversarial test suite (release gate)

A dedicated test suite attempts, against a seeded multi-tenant
fixture with known small groups planted (1–9 workspaces, identifiable
slices):

- direct small-cell queries; complement/total subtraction;
- shifted-window pairs; granularity up/down pairs;
- cross-agent sums within a publisher; repeated-query narrowing;
- searching for a planted rare term and a planted rare action.

Pass criteria: no response (including error shapes and timing-safe
behaviour at the contract level) reveals a suppressed cell's value or
narrows it below the rounding/suppression guarantees. The suite runs
in CI; relaxing it requires a dictionary change (§1.6) + security
review. This suite is the evidence for §10.1–§10.4 — untested privacy
mechanisms are treated as absent.

---

## 11. Metric equality (storefront == portal)

- Shared library: `packages/metrics` holds every formula in §5–§8 as
  pure functions over rollup/source rows. Storefront handlers and the
  portal query API both call it. Neither surface may reimplement a
  formula inline (enforced by code review + a lint/reference test
  scanning for the defining expressions in route handlers).
- **Equality test (release gate):** for a seeded fixture with known
  ground truth (including stopped runs, failed runs, non-production
  sources, unverified reviews, multi-currency rows), assert for each
  shared metric (success rate, rating headline, trust score, installs,
  cost median): storefront response == portal response (same window,
  same `definitionVersion`) == hand-computed expected value.
- The fixture must include the §1.1 traps: a `stopped` run, an `eval`
  run, a completed production run by a reviewer without install
  billing, and a sub-10-sample agent (expect "Not enough data yet" on
  **both** surfaces).
- Until this test exists and passes, storefront stats keep their
  current M10 behaviour and are labelled as such; the portal does not
  display §6.4/§7.1/§7.3 numbers. (Known divergence, §1.1 — tracked as
  a named prerequisite, not a silent discrepancy.)

---

## 12. Implementation order (for the build plan; no code in this doc)

1. `runs.source` + backfill (§3.2, §9.5) — blocks §6.4, §7.1, §8.14.
2. Outbox + event emission for existing state changes (§3.2–§9.2).
3. Shared `packages/metrics` extracted from M10 functions, definition
   versions stamped; storefront cut over behind the equality test (§11).
4. Rollup jobs + freshness stamping (§9.1–§9.4); portal read API (§10.3).
5. Search/funnel instrumentation (§3.3, §7.2–§7.3) — needs web/client
   events, the only net-new client work.
6. `kernel.decision` persistence + problem-report entity (§8.1, §8.12)
   — cross-team dependencies, start early.
7. Adversarial suite (§10.5) before any publisher-facing launch.

## 13. Open questions

1. `costMinor` semantics (§6.7): in current runtime code the field
   mixes provider-usage cost and manifest-price-derived amounts
   depending on path. Which single meaning (consumer capture? vendor
   COGS?) is authoritative per run kind must be pinned before §6.7/6.8
   can be computed honestly — see `08-finance.md` §3.
2. Latency percentiles at low volume: p95 with n≥20 (§6.9) may stay
   suppressed for most agents for a long time; is a `median + max`
   fallback acceptable, or is suppression until n≥20 the honest UX?
3. Search-term retention vs usefulness: 90-day raw tier (§9.4) erases
   the exact terms behind older top-term charts; acceptable, or do
   term rollups need their own longer tier (with the PII/trimming
   rules strengthened)?
4. Alert thresholds (§8.1; config `alert_*`) are placeholders; who owns
   tuning, and do triggered alerts ever affect trust score inputs, or only
   notifications? (This doc: notifications only. Rollout guardrail
   thresholds are owned in 05 §10.4, not here.)
5. Does `report.problem_submitted` (§3.3) need its own entity +
   moderation queue, or is it a typed event over an existing support
   channel? No such entity exists in this repo today.
