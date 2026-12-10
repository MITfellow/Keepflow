# Portal audit report — D13 release candidate (2026-12-10)

Final audit for the Developer Portal track (D0–D13) on top of platform M0–M14 and SDK M0–M8. Companion to `docs/audit-report.md` (platform) and `docs/LAUNCH.md` (launch scope).

## Verdict

**Code-complete and verified locally; public launch pending owner Render actions only.** Every milestone gate ran green in-process; the fresh-clone proof (below) reproduces the system from a clean checkout + fresh database.

## Evidence index

| Area | Evidence |
|---|---|
| Full gate | Root `pnpm verify` exit 0 (final run this commit): web, API serial suite incl. all `*.flow.test.ts`, arp-spec, codegen drift + snapshot gates, runtime-host, SDKs TS/Py, tool-servers, studio-interpreter, CLI, harnesses, flagships, portal clients |
| Fresh clone | `docs/evidence/d13-fresh-clone.json` — clone → frozen install (147 s) → migrations 0000–0031 clean → seed → verify green after the runtime-host setup fix (140/140 on a brand-new DB, coordinator-reproduced) |
| Load | `docs/evidence/d13-load.json` — 9,795 requests / 25 s, 0 errors, p95 38 ms, p99 58 ms (short-run probe, labelled not-a-soak) |
| Security | Independent reviews: D2–D5 (0 critical / 5 high / 3 medium — all fixed in `46321ca` + migration 0026) and pre-launch review (H-1…H-4, M-1…M-3, L-1…L-6 fixed); abuse simulation suite; `pnpm audit --prod` clean |
| Accessibility | `docs/evidence/d13-a11y.md` — code-level pass, contrast computed (all AA on primary pairs), D1/D5 fixed; manual + axe passes outstanding (not claimed) |
| Error catalog | `docs/portal/error-catalog.md` — 97 codes generated deterministically from route sources |
| Scenario coverage | G1 golden path (publish→review→live→install→run→payout test-mode→analytics), G2 changes loop, G3 widening senior gate, G4 guardrail pause, G5 revoke/takedown timing, G6 strike/appeal separation-of-duties, G7 pricing notice/grandfathering, G8 money-failure cases, G9 consented run share redaction, G10 OIDC exchange negatives, G11 role/SSO/token matrices, G12 preview channel invite/redeem/stats-exclusion, G13 webhook signing/retry/auto-disable, G14 report intake (deadline clock + completion receipt still D13-follow-up) |

## Honest limitations (launch scope)

- **Payments test-mode only** (`TestModeProvider`, labelled test payouts/reversals). Real rails need provider selection + governed ledger templates (ADR-0009 follow-up).
- **No production sandbox host**: code-kind agents run only in the local WSL2 sandbox; launch scope is declarative agents + catalog/storefront until a sandbox host is decided (ADR-0004 revisit).
- **KYB/tax `not_configured`**: verification state is platform-set only; payouts stay blocked until verified.
- **Hosts**: blueprint now defines marketing/docs/storefront/API/developer services; owner must create the Postgres DB, set secrets, wire `NEXT_PUBLIC_API_BASE_URL` / `NEXT_PUBLIC_DEV_API_BASE_URL` before first builds, and attach `keepflow.in` → `agentstore-app` (subdomains later). Review Console intentionally has no public service.
- **Known follow-ups**: machine-token membership fail-closed edge; billing-hold integration behind daily spend caps; outbox stamp-before-consume loss window (documented tradeoff; dedupe covers replays); rollout-% install bucketing; physical hardware-key pass; schema CHECK constraints live only in migrations; feature-local tables folded (done D13-B).
- **A11y**: D2–D4 token contrast items open; no screen-reader/manual pass yet.

## Rollback

Render previous-deploy per service (blueprint services: marketing, docs, app, api, developer). Database rollback is separate: take a backup before any production migration (migrations are reversible SQL pairs in `apps/api/drizzle/` + `services/runtime-host/migrations/`); journal covers 0000–0031.

## Next step for the owner

Execute `docs/LAUNCH.md` §B (services + secrets + `keepflow.in` → `agentstore-app`, clear cache) and §D verification, then open publisher onboarding: first real publisher → draft → evals → signed submit → hardware-gated review → live on keepflow.in.
