# Monetization Addendum

> **⚠ DRAFT — NEEDS PROFESSIONAL / LEGAL REVIEW BEFORE ANY USE.** This document is a working draft for product planning. It is not legal advice, has not been reviewed by a lawyer or other qualified professional, and must not be relied on as such. Nothing in this document is a claim that AgentStore, any listing, or any publisher complies — or does not comply — with any law, regulation, platform policy (including other stores' rules), accessibility standard, or contractual obligation. **Never claim compliance** in storefront copy, badges, or publisher communications based on this draft.

| Field | Value |
|---|---|
| Agreement kind | `monetization_addendum` (P-016) |
| Version | 0.1.0-draft |
| Date | 2026-12-09 |
| Status | **Draft — requires lawyer review.** Not binding until reviewed and published as a non-draft version. Draft text is labelled `isDraft` in API responses and never renders as binding terms (P-018). |
| Supersedes | — (initial draft) |
| Companion | `publisher-agreement.md` §6 (charges) |

> **Status note for readers:** This addendum describes how money is
> intended to flow. All amounts, percentages, thresholds, and schedules
> below are placeholders. **Values are set by operator config; placeholders
> are not commercial offers.** Nothing here promises any fee, rate,
> reserve, or payout term.

## 1. How pricing works

- The price a user sees comes only from the published version's manifest:
  model (`free`, `per_run`, `subscription`, or `usage`), amount in integer
  minor units, currency, trial allowance, and any maximum cost per run
  (P-100, P-101). There is no floating-point money anywhere in the system.
- A price change only takes effect through a new published version, and
  only for later transactions. Past transactions and issued statements
  keep the terms they were made under (P-116, G-5.5).
- The same derived price is shown identically in preview, storefront, API,
  and CLI (P-101). If a listing implies a cost, the experience must match
  the metering (G-2.4, G-5.2, G-5.3).

## 2. Platform fee and reserve (placeholders)

- **Platform fee:** `[OPERATOR CONFIG — percentage or fixed schedule TO BE
  SET BY OPERATOR; not a commercial offer.]` The fee schedule is versioned
  and the version effective at transaction time applies (P-102). Split
  rounding is a deterministic integer rule so that fee + costs + your
  payable always sum exactly to the gross charge (P-103).
- **Reserve:** a percentage of payable may be held back and released only
  by new ledger entries on a schedule. Percentage and schedule:
  `[OPERATOR CONFIG — TO BE SET BY OPERATOR; not a commercial offer]`
  (P-105). A held reserve always shows its amount and release date; it is
  never silently retained.
- **Payout terms:** minimum threshold, payout schedule, currencies, and
  methods are server-configured and shown to your organisation before its
  first payout. `[OPERATOR CONFIG — TO BE SET BY OPERATOR; not a
  commercial offer]` (P-111).

## 3. Statements and payouts — test mode

Until a live-payment decision exists, **all money surfaces are test mode**:
statements, balances, exports, and payout screens are labelled as such,
and test balances are never presented as real funds (P-109). Monthly
statements per organisation, currency, and period are immutable once
issued; every line links the listing, release, ledger transaction, gross,
fee, costs, payable, and reserve, and totals reconcile (P-107). Corrections
after issuance appear as adjusting lines in the next period, never by
rewriting an issued statement (P-108). Payouts run only through a test
adapter with explicit states; changing the payout destination requires
step-up authentication and re-verification, and the person who changes the
destination cannot alone release the first payout to it (P-110, P-005).

## 4. Refunds and chargebacks

Refunds, chargebacks, adjustments, and cost corrections post as **new**
ledger entries with reason codes linked to the original transaction; the
original entry is never edited (P-106). Money-moving operations are
idempotent under retries and replayed webhooks — exactly one ledger effect
per operation (P-115). As a publisher you must not obstruct platform
refunds for failed or revoked versions or interfere with billing records
(G-5.6). `[COUNSEL TO COMPLETE: refund windows, who bears chargeback fees,
and the published refund policy for users.]`

## 5. Tax forms

Payout readiness may require tax-form status through a future provider
adapter (P-112). Until a provider is adopted, the status shows honestly as
`not_configured` and blocks real payout while test earnings remain visible.
We store only the form **status** (e.g. received / missing / accepted by
the provider), never the underlying tax documents or identifiers, in
platform records. `[COUNSEL TO COMPLETE: which forms, which jurisdictions,
withholding duties, and when status-only storage stops being sufficient.]`

## 6. Fraud holds and appeal

Where the platform detects suspected fraud — for example fake billing,
counterfeit identity, or abuse patterns — it may place a hold on affected
payouts and notify the organisation through the billing role with a reason
code and the evidence pointer. Holds block payout release, not visibility:
balances and statements remain readable (P-113, P-139). The organisation
may appeal a hold with evidence; appeals are decided by someone other than
the person who placed the hold, and the outcome, reasons, and timestamps
are recorded. `[COUNSEL TO COMPLETE: hold duration limits, evidence
standard, funds-return mechanics, and appeal deadlines.]` A daily
reconciliation job compares ledger, provider test events, usage, and
statements; any discrepancy opens a case and blocks affected payouts until
resolved (P-114).

## 7. Price-change notice rules (draft intent)

- **Per-run price increases:** a new version raising per-run amounts takes
  effect only for transactions after publish, and the storefront diff must
  show the increase before anyone installs or updates (G-5.5). Draft
  intent: the operator configures a minimum notice period of at least
  7 days between publish and effect for per-run increases, shown to users
  before they commit. `[COUNSEL TO CONFIRM whether a notice period is
  contractual, and its length.]`
- **Subscriptions:** a price increase for a subscription model applies to
  subscribers only from their next renewal, never mid-period, and the
  renewal price is shown before renewal. `[COUNSEL TO COMPLETE: notice
  window (e.g. 30 days), cancellation rights on increase, and grandfathering
  rules.]`
- Existing installations stay pinned to their exact version; publishing a
  higher-priced version never silently upgrades or reprices a pinned
  installation (P-058). Permission widening bundled with a price change
  additionally requires explicit re-approval per installation (P-057).

## 8. Versions and acceptance

This addendum is versioned like the Publisher Agreement (see `README.md`
§Versioning). On publish of a new version, a 30-day grace period runs;
live listings stay live during grace, and after grace expires submissions
are blocked until the new version is accepted (P-017). Acceptance is
recorded immutably with kind + version + typed name + checkbox + timestamp
+ IP + person (P-017), behind step-up authentication (P-005). Finance data
(bank, tax, payout destination, and finance reads generally) is visible
only to `owner`/`admin`/`billing` roles (P-113).

## 9. Status of this draft

Not reviewed by a lawyer; creates no binding terms and no fee, reserve, or
payout promises. Every `[OPERATOR CONFIG]` and `[COUNSEL TO COMPLETE]`
placeholder must be resolved before a non-draft version is published.
