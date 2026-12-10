# Portal D5 — Evaluations (2026-12-10)

Root `pnpm verify` **exit 0**; live coordinator smoke reproduced mandatory-suite listing, tamper rejections, custom suite creation, recorder-path run on a draft, and baseline over HTTP.

## Delivered

- **Migration 0022**: `eval_suites` (org-null = platform; composite + partial-unique platform slug) and `eval_runs`, lax-default RLS; platform mandatory suites seeded — `core-tasks-v1` (5 cases) and `safety-baseline-v1` (3 cases).
- **Suite registry** (`catalog/evalSuites.ts`): list (platform + own), create custom (strict body — score-like fields → 422 `unknown_field`), update custom (mandatory → 403 `mandatory_suite_immutable`, cross-org → 404). Cases 1–20 validated.
- **Platform-run execution**: published versions run through the generalized `runEvalSuiteCore` (real dry-run executor, `contains`/`completes` graders); submitted/draft versions run the recorded playground path per case. Every run persists an `eval_runs` row (score, sample size, reproducibility, detail); deterministic runs also write `eval_results`. Flaky (real-provider) runs are stored but excluded from storefront scores.
- **Baselines**: per-suite latest vs previous deterministic run with regression flag (drop >1000 bp).
- **Storefront scores**: `getAgentDetail` now overrides manifest-claimed `evalSuites` with latest-per-suite platform results for the exact version (name/version/score/date + sample size via the existing latest-evals endpoint shape) — publisher-claimed scores no longer surface once platform results exist.
- **Frontend**: `/build/evals` — grouped suites (mandatory badge, no edit), builder with dynamic cases, run panel (score %, sample, reproducibility; flaky exclusion explained), history, baseline/regression view.
- **Spec**: planned release-nested tests/evals replaced with implemented org-level routes (59 paths, YAML valid).

## Verified

- `devEvals.flow.test.ts` 6/6 (live DB): mandatory PATCH → 403, `{score:1}` → 422, custom suite executor run (sampleSize 2, deterministic), storefront detail override carries suite slug + date, draft recorder run (sampleSize 5), baseline no-regression, cross-org 404s. Regression: catalog service + trust suites green.
- Coordinator live smoke: suites list shows both mandatory suites → PATCH mandatory 403 `mandatory_suite_immutable` → score-field create 422 `unknown_field` → custom suite 201 → mandatory run on draft 201 (score 1, sample 5, deterministic) → baseline latest present.
- Root `pnpm verify` exit 0.

## Known limits (honest)

- Flaky path (real model provider) logic-implemented but untested live (no model config in dev env); deterministic-fake + recorder paths are the tested ones.
- Requesting an older published version still executes the latest published via `createRun` while recording the requested version (known edge, flagged by backend agent).
- Submitted-version execution uses the recorder (recorded plan text graded), not the real executor — full submitted execution arrives with D6 review wiring.
- Manifest-claimed `evalSuites` still render for versions with no platform results yet (back-compat with seeded catalog); D6 review should require platform scores before publish.
