# Portal D6 — Review and rollout, CP4 (2026-12-10)

Golden path proven live: publisher draft → mandatory evals → signed submit → reviewer queue → hardware-gated approve → published → public detail 200 → publisher thread. Flow suite (live DB) covers the negative matrix.

## Delivered

- **Gate** (`catalog/reviewGate.ts`): reviewer enrollment (admin-provisioned bootstrap), WebAuthn `none`-attestation registration (ES256 COSE→SPKI, rpIdHash + UP verified), per-mutation assertion verification (single-use 5-min challenges, sign-count replay protection, generic 403s). `requireReviewer` fails closed in production without OIDC; SSO subject required when OIDC configured.
- **Decisions**: approve (widening → senior + `requiresReapproval`; missing deterministic mandatory evals → 422), changes_requested, reject, suspend — transition + decision row + outbox + audit in one transaction; double-approve idempotent; scheduled approve + 30 s sweep publish.
- **Rollout**: percent staging with guardrail auto-pause (error-rate >50% over ≥5 terminal runs/60m, or spend >10000 minor), pause, rollback (re-stamps `publishedAt` — documented model fit), revoke, takedown (same-tx).
- **Messaging/strikes/appeals**: publisher↔reviewer threads (internal notes never publisher-visible), strikes (senior), appeals with separation-of-duties (decider ≠ striker).
- **New-version loop**: `POST .../agents/:slug/versions` clones latest into a fresh draft after `changes_requested`.
- **UI**: Review Console (queue with widening/missing-eval flags, hardware step-up per decision, rollout controls, strikes/appeals/reports) + publisher Submissions (threads, replies, new-version form, strike appeals).
- **Reports triage: not built** — no consumer reports table exists; UI shows an honest not-connected state. Recorded gap for D11.

## Verified

- `devReview.flow.test.ts` 14/14 (live DB, software authenticator incl. hand-rolled CBOR): non-reviewer 403, no-assertion 403, credential register, approve+outbox+live detail, idempotent re-approve, thread privacy, changes_requested→new version→widening senior gate, mandatory-evals 422, scheduled sweep, guardrail pause, rollback, revoke 404, takedown <10 s, strike→appeal→separation-of-duties→overturn.
- Coordinator live smoke: admin bootstrap → reviewer provisioned → credential registered → publisher draft + both mandatory evals (recorder) → signed submit → queue shows slug with `missingEvals: []` → approve without assertion 403 `hardware_key_invalid` → with assertion 200 `published` → public detail 200 → publisher thread lists the decision.
- Root `pnpm verify` exit 0 (batch gate; see D7/D8/D10 wiring commit).

## Known limits

- Rollout percent is recorded/staged; public detail does not yet bucket installs by percent (no install-path consumer wired).
- Recorder-path eval results no longer appear as storefront platform scores (security H-4 fix) — the mandatory gate accepts deterministic `eval_results` rows; after the H-4 fix the gate should prefer executor-path rows (coordinator follow-up: gate on `eval_runs` join like the storefront override).
- Browser authenticator behavior is exercised via software authenticator (flow + smoke), not a physical key (D13 adds the physical pass).
