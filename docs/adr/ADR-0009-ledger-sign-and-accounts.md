# ADR-0009: Ledger stored-sign convention and governed account registry

- **Status:** accepted
- **Date:** 2026-12-09
- **Owner:** project owner (delegated)
- **Related:** `docs/portal/08-finance.md` §3/§4, `03-data-model.md` §7; `apps/api/src/billing/ledger.ts`

## Context

Today's ledger posts two-leg pairs (`+amount` to `to`, `−amount` from `from`) over three account strings (`credits|revenue|clearing`), balanced per transaction by construction. The portal finance design needs per-organization payable/reserve/COGS/trial accounts and multi-leg splits (fee + payable + COGS + reserve). Without a pinned stored-sign rule, a payable account can silently invert (a negative payable reading as money owed *by* the publisher). The hostile review also found three different account-name sets across the drafts.

## Decision

1. **Stored signs are debit-positive:** debit legs store `+amount`, credit legs store `−amount`. Every account has a declared normal balance (debit-normal: consumer funds clearing, COGS pass-through clearing, dev-test allowance clearing; credit-normal: platform fee revenue, publisher payable, publisher reserve, statement payable). Posting templates declare (debit account, credit account, amount expression); the poster refuses unbalanced or wrong-normal-balance templates.
2. **Governed account-key registry** (single source, `docs/portal/08-finance.md` §3): `consumer_funds:<workspaceId>`, `platform_fee_revenue`, `publisher_payable:<orgId>`, `publisher_reserve:<orgId>`, `cogs_pass_through`, `statement_payable:<orgId>:<period>`, `trial_subsidy:<orgId>`, `devtest_allowance:<orgId>`. Uniqueness is `(account_key, currency)`. No other account strings may be posted; the existing three platform accounts map into templates unchanged in effect.
3. **Split math (14/08 templates):** fee is charged on the publisher price leg excluding separately-collected COGS; reserve is held on the post-fee publisher share; publisher payable is the integer remainder (round-half-up). Bundled vs pass-through branch exactly as the posting templates do — the "you receive" preview must use the same function as the poster (one shared split function, property-tested).
4. **Reversals:** refunds reverse legs proportionately to the original posting; chargebacks claw reserve first, then payable.
5. **Freeze:** no new money migrations or payout code until posting templates implementing this ADR exist with property tests (ledger postings under random interleavings/retries, Σdebits=Σcredits, normal-balance checks).

## Consequences

- Positive: payable balances cannot silently invert; one registry ends the three-vocabulary drift; existing consumer flows keep identical stored results (templates reproduce today's pairs).
- Negative: existing `postTransaction` helper must be re-expressed under templates (behavior-preserving, test-covered); account-key migration touches ledger readers.
- Reversibility: low after live postings exist — hence pinned now, before any publisher money code.
- Trigger to revisit: a second currency or a provider settlement format that cannot map onto debit-positive stored signs (would require ADR + migration).
