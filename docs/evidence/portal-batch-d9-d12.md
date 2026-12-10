# Batch D9 + D11 + D12 (2026-12-10)

Parallel build-out integrated by coordinator. Root `pnpm verify` **exit 0** (`root-verify-wave3.log`); live smoke covered finance statement/dispute/holds, webhook SSRF, and preview invite→redeem→run over HTTP.

## D9 Finance

- Migrations `0028` (statements/payouts/holds) + `0031` (disputes). Payable derivation is run-cost attribution (M8 ledger is workspace-scoped and has no org posting path — stated in service comments): gross = Σ completed production `runs.costMinor` for the org's agents in period; fee 30% default (`PLATFORM_FEE_BPS`); statements idempotent per (org, period, currency), finalized immutable (409 on regenerate).
- Payouts via labelled **test-mode** provider (no real money; row status paid/held/failed; `FINANCE_TEST_FAIL_PAYOUTS=1` exercises failure → failed payout + auto-opened `payout_failure` dispute). KYB gate reads `organizations.verificationState`; `kyb-status` honestly reports `configured:false, provider:"not_configured"`.
- Disputes: refund/chargeback/payout_failure; resolution records labelled test reversals (`test_reversal_*`, note "no real money moved") because no org-scoped ledger posting path exists — real reversals need governed posting templates (ADR-0009 follow-up, recorded).
- Reconciliation: ledger per-tx balance scan + statement/payout checks, `balanced:true, breaks:[]` in tests.
- UI: finance hub/earnings/payouts/tax (tax page states forms are not collected; KYB blocked copy exact).

## D11 Engagement

- Migration `0029`: reports, review_responses (unique per review), support threads/messages, run_shares, webhook endpoints/deliveries. RLS lax-default; reports reviewer-gated.
- Consumer reports (`POST /v1/agents/:slug/reports`) now real (previously blocked real-mode paths resolved for reports/flow); reviewer triage list/patch (session-level `requireReviewer`; WebAuthn assertion not required for reports — coordinator-noted weaker tier).
- Review responses attributed to org, one per review (409 dup), storefront `publisherResponse` synced.
- Support inbox consumer↔publisher round-trip with workspace/org scoping.
- Run shares: consent-scoped, token hashed at rest, redacted view (canary/secret scrub proven by seeded-secret test), revoke cut-off, access-audited.
- Webhooks: secret shown once (vault envelope at rest), HMAC-SHA256 over raw body with receiver-verifiable key, SSRF rechecked at save **and** send with IP pinning, backoff 2^attempts min × jitter, dead after 5, auto-disable after 10 consecutive failures + audit, worker started in `index.ts`. Outbox→webhook consumer hook exported (`consumeEngagementEvent`) but relay dedupe wiring remains follow-up (relay currently stamps `published_at` only).
- UI: support inbox, review responses, webhook manager, Review Console reports wired.

## D12 Preview channels + editorial

- Migration `0030`: channels/invites_invites/editorial_picks. Invite tokens 32B hashed, ≤ channel close/expiry enforced atomically at redeem; redeem installs pinned version (published via `installAgent`, other states via mirrored preview install — both tested); preview runs recorder-only with `source='preview'` (excluded from public stats/`computeRunStats`, asserted).
- Editorial picks (admin-only service+route assertion): contracts `AgentDetailSchema` now carries optional `editorial{placement,label}` (coordinator change), service attaches, storefront detail renders a labelled "Editorial pick — not a rating or ranking" badge. HTTP assertion flipped in flow test.
- UI: channel manager with one-time token panel.

## Coordinator integration fixes in this batch

- Duplicate-registration test artifact: D9/D12 flow tests self-registered routes that `index.ts` now owns centrally — removed (finance/preview tests + unused imports). Engagement test needs injected webhook deps, so `registerDevEngagementRoutes` gained a process-global first-registration guard (documented in code).
- `GET /finance/holds` added (service + route) for the payouts UI list.
- Spec: D9/D11/D12 paths added (117 paths, 246 operations; YAML valid, duplicate planned webhook paths removed).

## Verified

- D9: pure 6 + flow 7 + disputes 7. D11: pure 10 + flow 8 (signed delivery verified with shown secret, backoff/dead/auto-disable, share redaction with seeded canaries). D12: flow 6 (redeem replay/expired 404, stats exclusion, editorial service+HTTP after contracts change).
- Live smoke (coordinator): statement generate → dispute open/resolve with labelled test reversal → hold create/list → webhook loopback 422 `ssrf_blocked` → channel → invite → redeem → preview run listed.
- **Root `pnpm verify` exit 0** (first run: 16 failures all from the duplicate-registration artifact; fixed centrally, re-run green).

## Known limits

- Real payouts/KYB/tax providers absent by design (`not_configured`); refunds are labelled test reversals until governed ledger templates exist.
- Webhook relay consumer (`consumeEngagementEvent`) not yet hooked into the outbox relay loop; deliveries today originate from the test endpoint and direct dispatch calls in tests/worker.
- Reports PATCH uses session-level reviewer gate (no WebAuthn assertion) — weaker than decision mutations; strengthen if triage becomes sensitive.
- Feature-local drizzle tables (D8–D12) still pending fold-in to `db/schema.ts` (mechanical; D13).
- Preview runs are recorder dry-runs (no real execution for invitees); published-pin preview installs use the real installation path.
