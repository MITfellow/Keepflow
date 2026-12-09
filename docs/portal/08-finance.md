# 08 — Finance (Developer Portal)

Status: planning specification for the Developer Portal. It designs
the publisher money system on top of the existing test-mode billing
ledger. **No publisher payable, statements, payouts or live payments
exist today**; everything beyond §2 is proposed and must not be
described to publishers as available until built and reconciled.

Companion documents: `07-metrics.md` (§8.2 — money metrics are read
from this ledger, never from analytics events), portal doc 02
(architecture/schema detail), portal pricing doc (editor UX; the
price-change rules themselves are in §10 here).

## 1. Non-negotiables

1. **Integer minor units + currency on every amount, everywhere.**
   No floats, no implicit currency conversion in any posting. Sums
   are per currency; cross-currency totals are never computed.
2. **Double-entry, always.** Every money movement is one balanced
   transaction (Σ legs = 0 per `txId`), posted atomically. There is
   no code path that moves money by updating a balance column.
3. **Idempotent by construction.** Every operation carries an
   idempotency key (§6); retries return the original transaction.
   Partial-unique indexes on `(idempotency_key, account)` guard the
   race (this index shape is already in the database — migration
   0016 fixed the earlier single-column defect).
4. **The ledger is the only money truth.** Statements, payouts,
   portal earnings screens and metric §8.2 all derive from ledger
   legs. If a screen disagrees with the ledger, the screen is wrong.
5. **Test mode stays labelled.** Until a live provider is connected
   by an operator task (§11), every finance surface shows a
   persistent "Test mode" chip and every number is a simulation.

## 2. Verified baseline (today)

| Capability | State today (verified in repo) |
|---|---|
| Double-entry ledger: `credits` / `revenue` / `clearing` accounts, balanced pairs per `txId`, idempotency keys | Exists — `apps/api/src/billing/ledger.ts:18,50-129` |
| Credit holds: reserve / capture / release, advisory-locked per workspace, atomic capture/release | Exists — `ledger.ts:157-309` |
| Test-mode payment provider: deterministic sessions, HMAC webhooks, replay dedupe on `(provider, eventId)`, subscriptions `pending` until paid webhook, invoice-bound | Exists — `apps/api/src/billing/provider.ts`, `apps/api/src/billing/service.ts` |
| Reconciliation endpoint (per workspace: balance check, hold checks, paid-invoice↔revenue matching) | Exists — `service.ts:416-449` |
| Money representation | Integer minor units + `currency` column on every entry (`apps/api/src/db/schema.ts:266-281`) |
| Publisher payable / statements / payouts / reserves / COGS split | **Do not exist** — designed in §3–§9 below |
| Live payments | **Test-mode only.** `/v1/meta` reports `not_configured` without a key; artifacts are labelled `test_mode` (`provider.ts:20-24`) |

Two naming collisions the portal design must resolve before building
(see §13, Q1): (a) current workspace subscription plans are
Free/Plus/Pro/Team (`apps/api/src/billing/plans.ts`), while agent
pricing plans in §10 are Free/per-run/Pro/Team — "Pro"/"Team" mean
different things; (b) the current posting helper posts exactly two
legs (`ledger.ts:82-103`) while §5 needs multi-leg splits.

## 3. Chart of accounts (proposed extension)

Existing accounts (`credits`, `revenue`, `clearing`) are per-workspace
today, with the account held in the existing `ledger_entries.account`
text column. The portal extends that column with **governed canonical
account keys** recorded in a registry (data-model doc 03 §7:
`publisher_ledger_accounts`), unique on `(account_key, currency)`:
`platform_fee_revenue`, `publisher_payable:<orgId>`,
`publisher_reserve:<orgId>`, `cogs_pass_through`,
`trial_subsidy:<orgId>` (publisher-owned), `devtest_allowance:<orgId>`,
`statement_payable:<orgId>:<period>`, and
`consumer_funds:<workspaceId>` (the registry key for the existing
per-workspace `credits` balance) — rather than renaming existing
accounts or adding scope columns to every entry. A transaction may
then have legs owned by different parties (that is where the split
happens), still balancing per `txId` per currency. Account strings
are written only by the posting templates in §4 — never from client
input.

Sign convention (ADR-0009): **debit-positive stored signs** — `Dr +`,
`Cr −`; each leg is one signed entry sharing a `txId` with Σ = 0.
Per-account normal-balance checks validate that each account's
balance moves in its normal direction (asset/expense/revenue normal
balances as in the table below). The existing two-leg pair helper
(`ledger.ts:82-103`, `+to/−from`) is re-expressed under the §4
posting templates so multi-leg splits use the same stored signs —
debit-positive stored signs pinned by ADR-0009; money migrations
frozen until implemented.

| Account | Owner | Normal balance | Purpose |
|---|---|---|---|
| `consumer_funds:<workspaceId>` (existing `credits`) | Workspace | Liability (owed to workspace) | Spendable balance funded by top-ups/redemptions; drawn by holds/captures. **Exists today** as `credits`. |
| `clearing` (payment clearing) | Platform | Asset (in transit at provider) | Money at the payment provider before settlement to credits, and the contra for outbound vendor/payout legs. **Exists today** as the funding source for top-ups. |
| `platform_fee_revenue` | Platform | Revenue | The platform's fee share of each charge. Today fee and other revenue are one `revenue` account; portal splits by `kind`/account dimension. |
| `publisher_payable:<orgId>` | Publisher org | Liability (owed to publisher) | Accrued, statement-eligible earnings. One subledger per publisher org. **New.** |
| `publisher_reserve:<orgId>` (rolling reserve; registry kind `reserve`) | Publisher org | Liability (withheld from payable) | Percentage of earnings held back for a rolling window against refunds/chargebacks, then released to payable. **New.** |
| `cogs_pass_through` (model + tool, separate kinds) | Platform (per agent/run dimension) | Contra/clearing | Consumer-paid model/tool costs collected and remitted to vendors on the publisher's behalf. Never earnings, never fee revenue. **New.** |
| `trial_subsidy:<orgId>` | Publisher org | Expense/contra-payable | Publisher-funded cost of trial/preview runs (§4.5). Accrues against payable. **New.** |
| `devtest_allowance:<orgId>` | Platform → dev org | Expense | Platform-funded test credits for `developer_test` runs (§4.11); metered separately, creates no earnings. **New.** |
| `statement_payable:<orgId>:<period>` | Publisher org | Liability (locked at statement close) | Accrued payable reclassified into a closed, immutable statement period (§4.8). **New.** |
| `payout_clearing` | Platform | Asset in transit | Payable → payout provider → publisher bank account (§4.9). **New.** |
| `chargeback_receivable` | Platform | Asset (claimed back from provider) | Chargeback reversals pending provider settlement (§4.7). **New.** |

Rules:

- `publisher_payable` and `publisher_reserve` balances are **never
  negative by posting** except chargeback clawback, which is allowed
  to drive payable negative (§4.7) and is then visible as a negative
  carried balance — never silently zeroed.
- Every entry carries dimension columns needed for statements
  without joins to mutable state: `agentId`, `agentVersionId`
  (snapshot), `runId` where run-caused, `statementPeriod` once
  closed (§6). Dimensions are written at posting time; later edits
  to agent metadata never rewrite history.
- Rounding (the single rule, used by postings and previews alike):
  splits are computed in integer minor units on the **publisher price
  leg** (see §4.3/§4.4 for bundled vs pass-through). Fee = `round_half_up(feePct × publisherPriceLeg)`;
  reserve = `round_half_up(reservePct × (publisherPriceLeg − fee))`
  (reserve on the post-fee publisher share); payable is the **integer
  remainder** `publisherPriceLeg − fee − reserve`, so legs always sum
  exactly. Separately-collected COGS under pass-through pricing is
  never part of the publisher price leg and never deducted from it.
  The rounding rule is part of the posting code and covered by
  property tests (§7).

## 4. Money flows — posting rules

All amounts `X`, `F` (fee), `R` (reserve), `C` (COGS) are integer
minor units in one currency per transaction. Percentages are config
values (§9.1) read **at posting time** and stamped on the legs
(`feePctApplied`, `reservePctApplied` in entry metadata) so history
never changes when config changes.

### 4.1 Top-up (consumer funds credits) — exists today, extended

On a paid invoice webhook (existing flow; posting only on
`paid`, idempotency key `topup:{providerEventId}`):

```
Dr clearing                     X
  Cr credits (workspace)        X
```

Today this posts as the balanced pair credits+/clearing−; the
portal mapping (§3) must preserve the invariant that Σcredits =
spendable balance. A top-up creates **no** fee, payable or COGS.

### 4.2 Agent plan purchase (per-run plan activation / Pro / Team subscription)

Consumer pays price `P` for an agent plan. Split at purchase
(idempotency `plan:{invoiceId}`):

```
Dr clearing                     P
  Cr cogs_pass_through (if pass-through)      C_plan   (estimated COGS component, §10 plans)
  Cr platform_fee_revenue                     F = feePct × (P − C_plan)
  Cr publisher_reserve (publisher org)        R = reservePct × (P − C_plan − F)
  Cr publisher_payable (publisher org)        P − C_plan − F − R
```

If the plan is bundled (no COGS component), `C_plan = 0` and the fee
base is the full price. Estimated `C_plan` is trued up against actual
metered COGS as runs occur; true-up differences post as adjusting
entries on the **next** statement (§6.4), never by editing this
transaction.

### 4.3 Per-run charge — bundled pricing

Hold placed at run start (existing advisory-locked hold); on
completion, capture actual consumer charge `X` (idempotency
`capture:{holdId}` — existing key shape):

```
Dr credits (workspace)          X
  Cr platform_fee_revenue       F = feePct × X
  Cr publisher_reserve          R = reservePct × (X − F)
  Cr publisher_payable          X − F − R
```

Vendor COGS under bundled pricing is the platform's cost, borne
inside the price:

```
Dr cogs_expense (internal, per agent/run)   C_actual (from provider usage)
  Cr clearing (vendor payable)              C_actual
```

`cogs_expense` is reported for margin visibility (`07-metrics.md`
§8.2 note / §9.3 calculator) but is **not** deducted from the
publisher. The publisher's risk is the fee/reserve split; the COGS
risk is the platform's — which is why bundled prices are reviewed
against measured median cost before approval (§9.3).

### 4.4 Per-run charge — pass-through pricing

Consumer is charged publisher price `X` plus actual COGS `C`
(itemised on the run receipt). Capture (idempotency
`capture:{holdId}`):

```
Dr credits (workspace)          X + C
  Cr platform_fee_revenue       F = feePct × X
  Cr publisher_reserve          R = reservePct × (X − F)
  Cr publisher_payable          X − F − R
  Cr cogs_pass_through          C
Dr cogs_pass_through            C
  Cr clearing (vendor payable)  C     (remitted when vendor invoice settles)
```

Failed/stopped runs: holds capture only on completed runs;
failed/stopped runs release the hold (`routes/runs.ts` `settleHold`)
and capture nothing — no split posts for them. A failed run's
metered actuals are therefore never captured against the consumer
under v1.

### 4.5 Trial / preview run funding (publisher-funded)

Trial runs (`source=preview`) charge the consumer **0**. Their
actual COGS `C` is funded by the publisher's trial budget, accrued
at run completion (idempotency `trial:{runId}`):

```
Dr trial_subsidy (publisher org)     C
  Cr cogs_pass_through               C
Dr cogs_pass_through                 C
  Cr clearing (vendor payable)       C
```

Trial caps (count and/or subsidy minor units, per agent version —
publisher-configured within platform maxima) are enforced at hold
time: when the cap is exhausted the trial stops with a plain
explanation ("The publisher's free trial for this agent has ended").
A consumer is **never** silently charged when a trial cap trips, and
a publisher is never charged beyond its configured cap. **v1 trials
are publisher-funded only** (§13, Q4 — decided): if no trial budget
is configured for an agent, trials do not run. There is no
platform-funded sample allowance in v1.

### 4.6 Refund

On provider refund confirmation (idempotency `refund:{providerRefundId}`),
reverse the components of the original transaction **proportionately
as posted**, referencing the original `txId`:

```
Dr publisher_payable / publisher_reserve / platform_fee_revenue / cogs_pass_through
        (each leg = its original amount × refunded share)
  Cr credits (workspace)  — or Cr clearing if cash leaves the platform to the consumer's instrument
```

Rules: (a) a refund never exceeds the original captured amount;
(b) if the original statement already closed and paid out, the
reversal lands as a payable adjustment on the **next** statement
(§6.4) — closed statements are never edited; (c) reserve-portion
reversals come out of reserve if still held, else out of payable.

### 4.7 Chargeback reversal

On provider chargeback notification (idempotency
`chargeback:{providerEventId}`), the platform claws back the full
disputed amount from the earnings it funded:

```
Dr publisher_payable (or publisher_reserve first, if held)   publisher share
Dr platform_fee_revenue                                      fee share
Dr cogs_pass_through                                         COGS share
  Cr chargeback_receivable                                   total disputed
```

Payable may go negative; the negative balance offsets future
earnings and is shown on the next statement with a plain-language
cause ("Chargeback for run … on [date]"). Consumer credits are
**not** re-credited by this posting (the consumer already extracted
the money via their bank; re-crediting would double-pay). Dispute
evidence handling is an operator task; the ledger records only the
money. Repeated chargebacks feed the fraud rules (§8).

### 4.8 Statement close

Monthly close (§6.1) reclassifies accrued payable into the locked
statement; no cash moves:

```
Dr publisher_payable (accrued, period)        S
  Cr statement_payable (publisher, period)    S
```

Idempotency `statement:{publisherOrgId}:{period}:{currency}`.
After close, `statement_payable` for that period is immutable;
adjustments post to the next period (§6.4).

### 4.9 Payout

On payout instruction (idempotency `payout:{payoutId}`) and again on
provider settlement confirmation:

```
Dr statement_payable (publisher, period)      Amt
  Cr payout_clearing                          Amt     (instruction)
Dr payout_clearing                            Amt
  Cr clearing (settlement account)            Amt     (provider confirms paid)
```

Test-mode adapter: both legs post against the test provider's
settlement log; the second leg is labelled simulated (§11). A
failed/returned payout reverses the second leg only (§6.2) — the
statement remains paid-obligation, the money returns to payable.

### 4.10 Reserve release

When a reserve tranche ages past the rolling hold window (config
`reserve_hold_days`, §9.1) net of chargebacks against it
(idempotency `reserve-release:{publisherOrgId}:{period}:{currency}:{trancheDate}`):

```
Dr publisher_reserve (publisher org)   R_tranche
  Cr publisher_payable (publisher org) R_tranche
```

Released reserve joins the next statement close like any payable.

### 4.11 Developer-test metering

`developer_test` runs create **no consumer charge and no publisher
earnings**, even when the tester is the publisher testing their own
agent (self-dealing guard, §8). Metering accrues against the
platform-funded allowance (idempotency `devtest:{runId}`):

```
Dr devtest_allowance (platform, per workspace)   C_actual
  Cr clearing (vendor payable)                   C_actual
```

Allowance is capped per workspace per period (config); exhaustion
stops developer-test runs with a plain explanation. Metered dev-test
COGS is visible to the publisher as usage (§8.4 of metrics doc) so
costly test loops are visible, but it is never invoiced and never
earns.

## 5. Idempotency key catalogue

| Operation | Key | Dedupe guarantee |
|---|---|---|
| Top-up | `topup:{providerEventId}` | Replay webhook = no-op (existing `(provider,eventId)` unique) |
| Plan purchase | `plan:{invoiceId}` | One split per invoice, ever |
| Run capture | `capture:{holdId}` | Existing key; atomic hold claim prevents double capture |
| Trial accrual | `trial:{runId}` | One accrual per run |
| Refund | `refund:{providerRefundId}` | One reversal per provider refund |
| Chargeback | `chargeback:{providerEventId}` | One clawback per provider event |
| Statement close | `statement:{org}:{period}:{currency}` | One close per org/period/currency |
| Payout | `payout:{payoutId}` | Retries reuse the same payout row; provider call deduped on the same key |
| Reserve release | `reserve-release:{org}:{period}:{currency}:{tranche}` | One release per tranche |
| Dev-test meter | `devtest:{runId}` | One accrual per run |

Every key is additionally protected by the `(idempotency_key,
account)` partial-unique index, so even a bug that retries with a
fresh `txId` cannot double-post a leg.

## 6. Statements and payouts

### 6.1 Monthly close process

For each publisher org × currency, in order:

1. **Cutoff:** period is a UTC calendar month (configurable boundary,
   §13 Q5); events after cutoff belong to the next period even if
   they describe earlier runs (late-event rule mirrors metrics §9.5).
2. **Freeze check:** no `held → captured` transitions for runs in the
   period may be in flight; in-flight holds settle into next period.
3. **Accrual snapshot:** Σ payable legs in period, grouped by agent
   version / kind (§6.3), hashed into the statement record.
4. **Adjustments applied:** refunds, chargebacks, reserve releases
   and COGS true-ups that posted in the period (§6.4).
5. **Close posting** (§4.8) + statement row created `closed`,
   immutable. Hash-chained to the previous statement for the org.
6. **Payout scheduling** (§6.2) if statement payable ≥ threshold.

Close is a recorded, auditable job run (PG outbox relay worker per portal
doc 02); a failed close leaves the period `closing` and retries with
the same idempotency key — publishers see "statement processing",
never a half-closed period.

### 6.2 Payouts

Config (`§9.1`): schedule (default monthly), threshold
(`payout_threshold_minor`, per currency — a config placeholder, §9.1),
reserve hold days.

Payouts are **auto-scheduled at statement close** when the closed
statement's payable meets the threshold — there is no manual payout
request in v1 (§11-ux primary action is "View payout schedule").
Statement lifecycle is `open → closed` only: a closed statement is
immutable and corrections post to the next period (§6.4); there are
no `issued`/`paid` statement states — payment state lives on the
payout, not the statement.

Canonical payout lifecycle:
`scheduled → processing → paid | failed | returned`, plus `cancelled`.

| Status | Meaning | Publisher sees |
|---|---|---|
| `scheduled` | Auto-scheduled at statement close (amount ≥ threshold), payout date set | Amount + expected date |
| `processing` | Instruction sent to provider | "On its way" |
| `paid` | Provider settlement confirmed | Amount + settlement date + reference |
| `failed` | Provider rejected (account invalid, provider error) | Plain reason + exactly what to fix; retry with same payout id after fix |
| `returned` | Bank returned the funds | Same guidance; money back in payable, statement annotated (not edited) |
| `cancelled` | Payout cancelled before processing (e.g. destination change hold, operator action) | Plain reason; amount returns to payable for the next close |
| `held` | Earnings hold active (§8) — not scheduled | Reason in plain language + appeal path; never a bare `held` |

Below-threshold balances roll forward automatically (labelled
"carrying forward — threshold is …"). Failed/returned guidance must
name the failing field (e.g. "account number"), never echo full
account details back.

**Payout-account change:** requires step-up authentication (fresh
password + MFA re-auth if enrolled), notifies **all** Owners and
Billing-role members of the publisher org by email + in-app, records
an audit event, and imposes a **7-day hold**: payouts scheduled to
the new account do not execute until 7 days after the change. A
payout already `processing` to the old account proceeds (recall, if
needed, is the provider's process); a `scheduled` payout to the old
account is re-pointed only after the hold, with notice. This is the
single most abused payout pattern in marketplaces; every step is
audited and none is skippable in the UI.

### 6.3 Statement contents (line items)

Per statement, per currency:

- Opening payable balance; gross earnings by agent + version +
  pricing kind (per-run bundled, per-run pass-through price leg,
  plan purchases) — **from ledger legs, each line carrying its
  `txId` range**.
- Platform fees (amount + `feePctApplied` in force).
- Pass-through COGS collected (model / tool split) — shown for
  transparency, clearly outside earnings.
- Reserve withheld this period; reserve released this period;
  reserve balance at close.
- Refunds and chargeback reversals (each with date + original
  transaction reference).
- Trial subsidy accrued.
- Adjustments carried from prior periods (each referencing the
  original statement).
- Closing payable; payout reference/status; threshold
  carry-forward note if below threshold.

Publishers can download the statement (CSV/PDF rendering of the same
rows). There is exactly one rendering of the numbers — the download
is generated from the statement rows, not recomputed.

### 6.4 Adjustments rule

Closed statements are **immutable**. Every correction — refund after
close, COGS true-up, chargeback, reserve release timing — posts as a
new ledger transaction in the current open period and appears as an
adjusting line on the next statement, referencing the original
`txId` and the original statement id. "We fixed last month's
statement" is a sentence this system cannot make true.

## 7. Reconciliation

### 7.1 Invariants proven continuously

A scheduled job (worker, portal doc 02) plus the existing on-demand
per-workspace endpoint (`service.ts:416-449`) together prove, per
currency, continuously — not just at close:

1. **Balanced:** Σ legs per `txId` = 0 (existing `isBalanced`).
2. **Global zero:** Σ all ledger legs per currency = 0.
3. **Payable identity:** per publisher org,
   `payable + reserveHeld + paidOut + refundedComponents
   = grossEarnings − chargebackClawbacks` (component-wise).
4. **Payouts == settlements:** Σ `paid` payouts per period equals
   provider settlement log totals for that period (test adapter:
   its settlement log; live: provider reports — operator task).
5. **Portal == ledger:** every money metric (`07-metrics.md` §8.2)
   recomputed by independent SQL from ledger legs equals the value
   the portal API serves; checked per rollup cycle.
6. **Holds integrity:** no hold captured > held. (Existing check —
   one of the three actual checks in `billing/service.ts` today:
   balanced-per-tx, captured≤held, and aggregate subscription revenue
   < paid subscription invoices. Hold-age escalation — a `held` hold
   older than the config bound without escalation — is **portal-new**,
   not an existing check.)
7. **Invoice integrity:** every `paid` invoice has its revenue legs;
   every subscription `active` traces to a paid webhook. (Webhook-trace
   verification is **portal-new**; today only the aggregate
   subscription-revenue-vs-paid-invoices check above exists.)

### 7.2 On discrepancy

- **Alert** operators (p1 for invariants 1–4) with the offending
  `txId`s/orgs; the discrepancy rows are pinned in the internal view.
- **Block payouts** for affected orgs (and, for global invariants
  1–2, all orgs) until resolved. Blocking is automatic; unblocking
  requires an operator action recorded in audit — never a timeout.
- **Internal discrepancy view:** per-org drill-down of expected vs
  actual per invariant, with the exact legs involved. Publishers see
  only the §6.2 `held` explanation for their own org — never other
  orgs' discrepancies, never raw ledger internals of others.
- Resolution is by **correcting entry** (new balanced transaction
  referencing the bad one) or by fixing the posting code + restating
  via compensating entries. Editing posted legs is forbidden by
  construction (append-only table).

## 8. Fraud and abuse

### 8.1 Threats and detection signals

| Abuse | Signal (computed from ledger + identity data) | Response |
|---|---|---|
| Self-dealing: org members / same payment instrument buying or running own agents to farm earnings | Buyer workspace membership ∩ publisher org membership; same payment-instrument hash buying + selling; earnings concentrated in ≤2 workspaces that share members/instrument | Earnings hold (§8.2) + review; self-purchases produce no payable (posting-time exclusion, stronger than detection) |
| Wash trading: circular charges to inflate volume/rankings | Circular tx graph within short windows; charge→refund churn; runs with no tool/model substance billing full price | Hold + rank-signal exclusion; review |
| Artificial inflation: fake runs (incl. `developer_test` relabelled), bot installs | Run-source anomalies; install bursts from new workspaces with no retention; install→instant-remove churn | Hold; metrics-integrity exclusion in §7 metrics (labelled internally) |
| Refund/chargeback farming | Refund or chargeback rate per agent/org above config thresholds, esp. post-payout | Hold future payouts; reserve % may be raised per-org by operator action (audited, notified) |
| Payout redirection | Payout-account change + immediate large payout; credential resets before account change | 7-day hold (§6.2) + step-up auth + notifications |

Payment-instrument signals use **hashes of provider instrument ids**
only — this system never stores card numbers (today it stores
brand/last4 on payment methods; the hash joins to the provider's
own token id).

### 8.2 Earnings holds: procedure

1. Hold = payable frozen (no statement close payout for the held
   amount), flagged `held` with a **plain-language reason**
   ("We paused payouts while we check recent purchases of your
   agents. This does not affect your listings.").
2. The publisher can **appeal** from the finance page; appeal →
   operator review queue with the signal evidence attached.
3. SLA: review within config `fraud_review_sla_days` (proposed 5
   business days); on expiry without a decision the hold escalates,
   it does **not** silently auto-release money linked to proven
   fraud — auto-release applies only to signal-only holds where
   review finds no abuse.
4. Outcomes: release (with audit note), or conversion to clawback
   entries (§4.6/4.7 mechanics) + statement-visible explanation.
5. **Never silent removal.** A hold never deletes earnings lines,
   never hides statement rows, and is never used as a moderation
   shortcut. Listing suspension (a safety action) is a separate
   process with its own notice; money holds do not suspend listings
   and listing actions do not seize money.

## 9. Fee transparency

### 9.1 Configuration (placeholder defaults — read carefully)

| Config | Placeholder default in this doc | Status |
|---|---|---|
| `platform_fee_pct` | 20 (i.e. 20%) | **PLACEHOLDER ONLY — not a commercial decision.** Must be set by the owner/operator before any live money; shown in UI as the configured value with its effective date |
| `reserve_pct` | 5 (i.e. 5% of publisher share) | **PLACEHOLDER ONLY** |
| `reserve_hold_days` | 90 | Proposed; placeholder |
| `payout_threshold_minor` | e.g. 5000 (=$50.00 USD) per currency | Proposed; placeholder |
| `payout_schedule` | monthly | Proposed |
| `payout_account_change_hold_days` | 7 | Fixed by §6.2 policy (not a fee) |
| `large_increase_pct` (consent threshold, §10) | e.g. 25% | Proposed; placeholder |

Every fee/reserve change is prospective only: legs already posted
keep `feePctApplied`/`reservePctApplied` stamped at posting (§4).
UI must show "fees in force when each sale happened" on statements —
a single current % over historical lines is a misrepresentation.

### 9.2 "You receive" preview

On every pricing surface, next to the consumer price. The preview
branches **exactly like the postings** (§4.3 bundled vs §4.4
pass-through); the fee base is always the **publisher price leg**,
excluding any separately-collected COGS:

- **Bundled** (§4.3): consumer price `P` is the publisher price leg
  (COGS is the platform's cost inside the price). Fee
  `F = feePct × P`; reserve `R = reservePct × (P − F)` on the post-fee
  publisher share; payable now = `P − F − R` (integer remainder, §3).
- **Pass-through** (§4.4): consumer pays publisher price `X` **plus**
  actual COGS `C`, itemised. Fee `F = feePct × X`; reserve
  `R = reservePct × (X − F)` on the post-fee publisher share; payable
  now = `X − F − R` (integer remainder, §3); `C` is collected and
  remitted separately and never enters the fee/reserve/payable math.

Worked example (placeholder config above; illustrative only —
pass-through): publisher price `X = 2600`, COGS `C = 300` (consumer
total 2900), feePct 20%, reservePct 5% →
fee `F = 520`, publisher share `2600 − 520 = 2080`,
reserve `R = 104`, payable now `1976`, reserve `104` released later.
The same numbers with bundled pricing and `P = 2600` produce the
same split; only the COGS treatment differs.
The preview shows the configured percentages it used, in plain
words ("Platform fee 20%. Temporary reserve 5% (released after
90 days)."), and links to the full fee page. Preview numbers are
computed by the same split function that posts money — one formula,
two callers (same rule as metrics §11).

### 9.3 Margin calculator

Inputs: agent price (bundled or pass-through), pricing model,
**median measured cost per run from evals** (source labelled: eval
suite, provider kind, sample size, date — `07-metrics.md` §8.15;
if p25/p75 available show a range, else median single point labelled
as such), expected runs/month, assumed refund rate (default 0%,
labelled as user assumption).

Outputs: expected fee/COGS/payable/reserve per run and per month.
Under bundled pricing the calculator's explicit warning is the main
product: "If your median run costs more than this, each sale loses
money before fees" when `C_median × (1 + margin buffer) ≥ P × (1 −
feePct)`. Eval costs are dry-run costs on a configured provider —
the calculator must say so, and must never present eval-median as a
guarantee of production cost.

## 10. Pricing plans and price-change rules

### 10.1 Agent pricing plans (what drives storefront price)

| Plan | Consumer pays | Publisher earnings | COGS |
|---|---|---|---|
| Free | 0 | None (no payable legs) | Publisher-funded up to configured cap via trial-subsidy mechanics (§4.5), else not run; consumer never charged silently |
| Per-run | Price per production run (bundled **or** pass-through, chosen per listing) | Split per §4.3/§4.4 at capture | Bundled: inside price. Pass-through: itemised actuals |
| Pro | Subscription per workspace to this agent (per period) | Split at purchase (§4.2); runs draw against entitlement, no per-run consumer charge | As chosen per listing; trued up per §4.2 |
| Team | Subscription per workspace (multi-seat, one price per workspace unless config says per-seat) | Split at purchase (§4.2) | As Pro |

These are **agent** plans. They are distinct from the workspace
subscription plans (Free/Plus/Pro/Team) that fund consumer credits —
the naming collision is §13 Q1. Storefront price display, the split
function, and statements all read the one plan definition on the
pinned agent version; changing plan creates a new version (§10
price rules apply to the change).

### 10.2 Price-change notice rules (summary; editor UX elsewhere)

- **Decreases:** effective immediately for new charges; existing
  subscribers move to the lower price at next renewal (never
  mid-period repricing either way).
- **Increases:** ≥ **7 days' notice** to affected workspaces
  (email + in-app + portal/publisher record) before the effective
  date; for subscribers, effective only at **next renewal** —
  never mid-period, never retroactively.
- **Large increases** (> `large_increase_pct`, §9.1 placeholder):
  explicit subscriber consent required before renewal at the new
  price; without consent the subscription does not renew at the new
  price (workspace keeps access until period end, then lapses —
  never auto-charged).
- **Grandfathering:** subscribers keep their purchase price until
  their renewal date; installs pinned to an older agent version keep
  that version's price until the workspace upgrades the version
  (versions are immutable, so the old price literally cannot change
  under them).
- A price change can be cancelled any time before its effective
  date; cancellation itself is announced. Every change is recorded
  with old/new price, notice dates and affected-workspace count —
  this record is the evidence if a consumer disputes a charge.
- **Canonical notice rule:** ≥7 days for increases, effective at
  next renewal for subscribers (§10.2 above, stated here once).
  **This supersedes the 03-data-model 30d rule** (03 §6
  `price_changes`, invariant I5) — the 30-day figure in 03 is
  superseded by this section and must not be quoted to publishers.

### 10.3 Promos / offers — deferred from v1 money path

Promo codes and offers are **deferred from the v1 money path** until
a discount-funding posting template + idempotency key exists
(who funds the discount — publisher, platform, or split — must be a
posted, balanced, idempotent rule before any promo touches money).
Tables for promos/offers may exist in 03 as planned schema only;
no v1 posting, preview, or checkout surface may redeem a promo
until that template lands.

## 11. Test-mode operation and honesty

- `payments_mode` (proposed explicit flag, surfaced on `/v1/meta`):
  **`test | live` only**. `not_configured` is an adapter status only
  (no provider key configured), never a `payments_mode` value; the
  current `test_mode` session/status strings and meta
  `not_configured` reporting map onto this flag at the adapter
  boundary (`provider.kind = "test-mode"` ⇒ `payments_mode: test`
  with adapter status `not_configured` when no key is set). The
  portal must render one consistent label from this flag on **every**
  finance surface: persistent chip "Test mode — no real money moves",
  plus per-statement footer text.
- Test-mode payouts settle against the test adapter's log (§4.9);
  they are labelled simulated in the statement PDF/CSV export
  (watermark/column), so a test statement can never be mistaken for
  a bank document.
- **Known limitations (must be stated wherever finance is described):**
  no real payouts, no tax documents or withholding, no KYC/AML or
  sanctions checks, no banking details beyond placeholders, fee and
  reserve percentages are unapproved placeholders (§9.1), and
  chargeback mechanics are simulated against test webhooks. Going
  live is an **operator task** (provider credentials, legal/tax
  review, payout-rail integration) explicitly out of scope for the
  portal build; the portal code must make that transition a config +
  adapter change, never a rewrite of posting logic.
- Subscriptions remain `pending` until a paid webhook (§2) in all
  modes; there is no mode in which unpaid ⇒ active.

## 12. Implementation order (build plan input; no code in this doc)

1. ADR-0009 (pinned: debit-positive stored signs, §3) + multi-leg
   posting shape — blocks everything; money migrations frozen until
   the ADR-0009 templates are implemented (§13, Q2).
2. Owner dimension + new accounts (§3) as additive migration;
   existing three-account flows re-expressed, reconciliation §7.1
   invariants 1–2 green on old + new data.
3. Split function shared by posting + previews (§9.2); property
   tests for Σ=0 and remainder rounding.
4. Payable/reserve/COGS/trial/devtest postings (§4) behind per-workspace
   test-mode flows; self-dealing posting-time exclusion (§8.1).
5. Statements + payouts + account-change flow (§6), test adapter
   settlements (§11).
6. Continuous reconciliation job + discrepancy view + payout
   blocking (§7); fraud signals + hold/appeal workflow (§8).

## 13. Open questions

1. **Plan naming collision:** workspace plans (Free/Plus/Pro/Team,
   live in `plans.ts`) vs agent plans (Free/per-run/Pro/Team, §10).
   Rename agent tiers (e.g. "Agent subscription") before any UI
   copy is written — "Pro" meaning two prices on one site is a
   support incident waiting to happen. Owner decision needed.
2. **Sign convention — decided (ADR-0009):** debit-positive stored
   signs (`Dr +`, `Cr −`), per-account normal-balance checks, existing
   pair helper re-expressed under the §4 posting templates (§3).
   Money migrations remain frozen until those templates are
   implemented.
3. **Fee base and percentages:** is `feePct` on net-of-COGS (§9.2)
   the intended commercial shape, and what are the real approved
   values for fee %, reserve %, hold days, payout threshold?
   Placeholders in §9.1 must not drift into being treated as decided.
4. **Free-plan COGS funding — decided:** v1 is **publisher-funded
   only** (§4.5, §10.1): free/trial runs draw on the publisher's
   `trial_subsidy:<orgId>` cap and stop at exhaustion. A platform
   sample allowance is **NOT in v1**. (A future platform-funded
   allowance needs its own funding decision and posting rule.)
5. **Statement period/currency edge cases:** fiscal month boundary
   timezone, single-currency-per-publisher-org constraint (v1
   recommended) vs multi-currency statements, and leap/month-end
   cutoff behaviour.
6. **Chargeback evidence flow:** who handles provider dispute
   evidence (operator? publisher-supplied?) and does a won dispute
   reverse the clawback into payable (proposed: yes, same mechanics
   as §4.10) — needs an operator-process decision before live mode.
7. **Sibling-doc discrepancies — resolved in this doc:** §10.2's
   ≥7-days + next-renewal notice rule **supersedes** the 03-data-model
   30d rule (03 §6 `price_changes`, invariant I5), and v1 trials are
   publisher-funded only (§4.5), superseding 03's platform-funded
   `trial_subsidy` description. Doc 03 must be amended to match;
   until it is, cite this doc (§10.2, §4.5) as canonical and do not
   quote the superseded 03 figures to publishers.
