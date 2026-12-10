# Batch D6–D8/D10 + D7 + security fixes (2026-12-10)

Parallel build-out integrated by coordinator. Root `pnpm verify` **exit 0** (`root-verify-batch2.log`); live smokes for the golden path (D6) and token auth (D7).

## Commits in batch

- `53d7c06` Portal D6 (CP4) — evidence `portal-d6.md`.
- `46321ca` Security fixes (independent D2–D5 review: 0 critical, 5 high, 3 medium — all fixed): upload quotas/sweeper, archive delete-before-insert + trust-field normalization at submit, per-org daily spend caps + eval kill-switch, eval slug reservation + executor-only storefront scores, run `source` audience separation (consumer routes + stats filter production-only), insert-time tagging, zip/manifest size pre-checks. New suite `securityFixes.flow.test.ts` 8/8 + 30-test regression.
- `5df0730` D8 pricing backend (coordinator-wired in this batch): immutable price versions, ≥7d increase notice (`price_notice_required`), promo codes (hashed, idempotent redeem), grandfathering pure helpers, storefront effective-price override in `getAgentDetail`.
- `aa56c7d` D10 analytics backend (wired here): metric rollups (24h), k≥10 suppression (values null + reason, distinct count never published), JSON/CSV export equality (`assertMetricEquality`), recompute-on-read.
- `a43889b` D7 slice: CLI portal verbs + `@agentstore/sdk` TS/Python clients (tests 68 CLI incl. 19 portal, ZIP interop with server fflate proven).
- This commit: D7 backend (Bearer token auth `devTokenPreHandler` wired per-route into devAgents/devReleases/devEvals/devStudio/devPricing/devAnalytics, `requireAuth` skip, OIDC RS256 exchange + CI allowlist migration `0027`), coordinator wiring (pricing/analytics registration, upload sweeper start, migration `0026` archive-hash + eval provenance columns wired into submit/eval code, devListings draft normalization), spec alignment to 88 paths with single-scope table (`releases:submit`-only submits, `runs:execute`-only eval runs).

## Verified (batch)

- D6 flow 14/14 + live golden-path smoke (403 `hardware_key_invalid` without assertion → 200 approve → public detail → publisher thread).
- D7 token smoke live: mint `agents:read` → Bearer GET releases 200 → POST uploads 403 `token_scope_insufficient` → POST complete 403 → invalid token 401 → session unaffected. OIDC exchange flow 7/7 (local JWKS server) + token-auth 16/16.
- D8 flow 7/7 + pure 14/14; D10 flow 5/5 + pure 7/7 (post-wiring duplicate-registration fix in both test files).
- Security regression: devReleases 6, devEvals 6, devStudio 5, runtime 10, trust 3, devListings 4 — all green.
- **Root `pnpm verify` exit 0** after wiring (first batch run failed only on the duplicate-registration test artifact, fixed centrally).

## Known limits / debt (recorded, not hidden)

- Machine-token downstream membership: handlers assert membership by token creator id (fail-closed if creator left the org); per-route `req.devToken` skip is the follow-up.
- Full billing-hold integration for live-test/eval spend deferred behind daily caps (documented in `playground.ts`).
- Per-file SHA-256 in `agent_files` deferred; `archive_hash` column + delete-before-insert bind the file set today.
- Feature-local drizzle tables (D8 pricing, D10 rollups, D7 CI allowlist) not yet folded into `db/schema.ts` — DB tables identical; consolidation is mechanical follow-up.
- Rollout percent recorded but not yet enforced at install-time bucketing; reports triage awaits a reports table (D11).
- Recorder-path eval results excluded from storefront scores (H-4); mandatory gate in `reviewDecisions` reads `eval_results` — aligning it to the executor-join is a small follow-up.
