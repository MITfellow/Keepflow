# Launch checklist — AgentStore

Launch hardening pass (SDK M7-adjacent). Owner directive: no sample data
served as real at launch; demo paths must be impossible to enable
accidentally in production. This file separates what the code already
does today, what only the owner can do in Render, which keys to supply,
how to verify, and what is honestly out of scope. Nothing below
invents URLs, prices, or provider capabilities.

## A. Code-complete in this repo today

Verified in source during the launch-hardening pass:

- **Seed guard** (`apps/api/src/db/seed.ts`): `pnpm db:seed` refuses to
  run with `NODE_ENV=production` unless `ALLOW_DEMO_SEED=1` (exact
  value; anything else refuses) — clear error, exit 1, before any DB
  write. When production seeding is explicitly allowed it logs a
  warning listing the seeded publisher/agent slugs. `runSeed` seeds
  **no user accounts and no credentials** (publishers, agents,
  versions, tools, teams only); test suites call `runSeed`
  programmatically as fixtures and are not gated — the guard is the
  CLI entrypoint (`assertSeedAllowed`, unit-tested in
  `apps/api/src/db/seed.guard.test.ts`).
- **No demo/backdoor auth in the API**: grep over `apps/api/src` for
  `DEMO`, `demo@`, `password123`, `AGENTSTORE_DEMO*`, backdoor bypasses
  found none in production code (only test fixtures using
  `@example.invalid` addresses with unique stamps, and a
  prompt-injection corpus string). Auth is scrypt passwords + opaque
  session cookies (`apps/api/src/auth.ts`, `apps/api/src/routes/auth.ts`);
  unknown emails verify against a dummy hash so timing does not reveal
  account existence. There is no hardcoded user/password to gate.
- **Web mock cannot leak into real mode**:
  `apps/web/src/mocks/MockProvider.tsx` never starts the MSW worker
  when `NEXT_PUBLIC_API_BASE_URL` is set (regardless of
  `NEXT_PUBLIC_API_MODE`). `apps/web/src/lib/api/client.ts` now also
  blocks every path that `isRealPath` does not classify as real with
  an honest `503` error (`isBlockedInRealMode`, unit-tested in
  `client.test.ts`) instead of falling back to mock data or a
  same-origin fetch (the web app has no `/v1` API routes, so a
  same-origin call would surface its own 404 as if it were API data).
  Mock mode itself stays labelled demo data where it renders
  simulated content (Run Console; ReauthSheet demo copy — see E).
- **Honest not-configured states exist for every external subsystem**:
  `GET /v1/meta` (`apps/api/src/index.ts`) reports database, model
  provider, payments, and SMTP as `configured`/`not_configured`;
  `/readyz` fails closed (503) until the database answers;
  SSO endpoints are registered unconditionally and answer 503
  `not_configured` until all four `SSO_*` values are set.
- **Production-secret requirements fail loud, not fallback**:
  `VAULT_MASTER_KEY` unset with `NODE_ENV=production` throws in
  `apps/api/src/gateway/vault.ts` (no dev-key fallback), and
  `PAYMENT_WEBHOOK_SECRET` unset in production throws in
  `apps/api/src/billing/provider.ts`.
- **Env inventory complete**: every operator env var read in
  `apps/api/src` and every `NEXT_PUBLIC_*` var read in `apps/web/src`
  is listed in `apps/api/.env.example` / `apps/web/.env.example`
  (see section C). Test-runner internals (`VITEST`,
  `AGENTSTORE_SENTINEL_SECRET` sandbox fixture) are not deployment
  configuration and are intentionally unlisted.
- **Repo gate**: root `pnpm verify` exit 0 at the SDK M6+M7 / launch
  commit (2026-12-10; evidence `docs/evidence/sdk-m6.md`). Re-run it
  at launch per section D — do not treat the recorded result as a
  substitute.

## B. Owner-only Render actions

From the header comments in `render.yaml` (verified against the file)
and the owner instruction recorded in `PROGRESS.md` (2026-12-09
"Render deploy fixes" entry: set blueprint commands + clear build
cache):

1. Attach custom domains exactly as the blueprint header states
   (owner direction 2026-12-10: root domain serves the storefront;
   subdomains come later):
   - `keepflow.in` → `agentstore-app`
   - `docs.keepflow.in` → `keepflow-docs` (when ready)
   - `dev.keepflow.in` → `agentstore-developer` (when ready)
2. The previous static service named `keepflow` (publish path `.`)
   must be deleted or repointed — its root files no longer exist in
   this repo (`render.yaml` header).
3. Use the blueprint build/start commands verbatim (the observed
   earlier failure was a manual `npm install && npm run build`
   service command bypassing the blueprint; Node is pinned via
   `NODE_VERSION=22` and root `engines`):
   - marketing: `corepack enable && corepack prepare pnpm@10.20.0 --activate && pnpm install --frozen-lockfile --prod=false && pnpm --filter @agentstore/marketing exec next build`
   - docs: `corepack enable && corepack prepare pnpm@10.20.0 --activate && pnpm install --frozen-lockfile --prod=false && pnpm --filter @agentstore/docs exec next build`
   - web app: `corepack enable && corepack prepare pnpm@10.20.0 --activate && pnpm install --frozen-lockfile --prod=false && pnpm --filter @agentstore/web exec next build`, start `corepack enable && pnpm --filter @agentstore/web start`
4. Clear the build cache on the affected services before the launch
   deploy (owner instruction, `PROGRESS.md` 2026-12-09).
5. **API hosting is now in the blueprint** (added D13): service
   `agentstore-api` (build `pnpm --filter @agentstore/api build`, start
   runs `db:migrate` then `node apps/api/dist/index.js`; journal covers
   migrations 0000–0031). Owner still must: create a Postgres database,
   set `DATABASE_URL` + production secrets on the API service, set
   `NEXT_PUBLIC_API_BASE_URL` on `agentstore-app` **before its first
   build** (build-time var), and confirm `CORS_ORIGIN` matches the
   deployed app origin. Until the API service URL is wired into the web
   build, the deployed web app stays in mock mode and is **not**
   launch-ready as a real storefront. Developer Portal (`apps/developer`)
   and Review Console (`apps/review`) are not in this blueprint yet —
   add services for them when opening publisher onboarding publicly.

## C. Provider keys to supply

All are env vars; placeholders and notes live in
`apps/api/.env.example` (nothing is hardcoded in code):

| Var | Where read | Notes |
|---|---|---|
| `DATABASE_URL` | API (all DB access) | Required for any real data path; `/readyz` stays 503 without a reachable DB. |
| `VAULT_MASTER_KEY` | `apps/api/src/gateway/vault.ts` | **Required in production** — base64-encoded 32 bytes (44 chars). Unset in production throws; there is no fallback. |
| `PAYMENT_WEBHOOK_SECRET` | `apps/api/src/billing/provider.ts` | **Required in production** for the test-mode webhook signer/verifier; unset throws. |
| `MODEL_API_KEY` + `MODEL_BASE_URL` (+ optional `MODEL_NAME`) | `apps/api/src/index.ts` config, `apps/api/src/runtime/provider.ts` | Both key and base URL required for the OpenAI-compatible provider. Without them the deterministic-fake provider answers and runs are labelled as such — never presented as a real model. |
| `PAYMENT_PROVIDER_KEY` | `apps/api/src/index.ts` (`/v1/meta` only) | Flips the meta flag only. The only implemented adapter is `TestModeProvider` (`apps/api/src/billing/provider.ts`) — setting this key does **not** enable real charging. |
| `SMTP_URL` | `apps/api/src/index.ts` (`/v1/meta` only) | Flips the meta flag only; no mail-sending code exists yet (invites note SMTP is not configured). Setting it does not send mail. |
| `SSO_ISSUER_URL`, `SSO_CLIENT_ID`, `SSO_CLIENT_SECRET`, `SSO_REDIRECT_URI` (+ optional `SSO_REQUIRE_VERIFIED_EMAIL`) | `apps/api/src/auth/oidc.ts` | All four required together; otherwise SSO honestly answers 503 `not_configured`. Optional for launch. |
| `SIGNING_KEYS_JSON` | `apps/api/src/cli/admin.ts` | Admin CLI only: JSON map of keyId → trusted public PEM for signed package imports. |
| `CORS_ORIGIN` | `apps/api/src/index.ts` | Comma-separated explicit web origins (credentials are used). `*` is refused. Defaults to local dev origins only. |
| `NEXT_PUBLIC_API_BASE_URL`, `NEXT_PUBLIC_API_MODE` | `apps/web` | Setting the base URL switches classified paths real and disables the mock worker entirely (section A). |
| `NEXT_PUBLIC_GSC_TOKEN` | marketing/docs sites (`render.yaml` header) | Search Console token, awaiting owner value; analytics defaults (`NEXT_PUBLIC_GTM_ID` / `NEXT_PUBLIC_GA_ID`) already preserve the previous site's GTM/GA4 ids. |
| `NODE_ENV=production`, `ALLOW_DEMO_SEED` | API + seed CLI | `ALLOW_DEMO_SEED=1` is the only production seed opt-in (section A/D). Leave unset for a real launch database. |

## D. Pre-launch verification

Run in order; every step must pass before switching domains:

1. **Fresh-database migrate + seed-guard proof** (disposable DB,
   never the launch DB): a superuser pre-creates the `vector`
   extension on a fresh Postgres before migration 0013
   (`RUNBOOK.md` pgvector note). Then:
   - `NODE_ENV=production pnpm --filter @agentstore/api db:seed`
     without the flag → must exit 1 with the refusal message and
     write nothing.
   - `ALLOW_DEMO_SEED=1 NODE_ENV=production pnpm --filter @agentstore/api db:seed`
     → must print the demo-catalog warning and seed only the
     disposable DB. Discard or wipe that database afterwards; do
     not promote seeded demo content to launch by accident.
   - Production launch content, when decided, enters through the
     signed admin import pipeline (`pnpm --filter @agentstore/api admin import`), not by leaving demo seeds in place.
2. **Repo gate**: `pnpm verify` at the launch commit — exit 0.
3. **API smoke** against the deployed API: `GET /healthz` 200,
   `GET /readyz` 200 (DB reachable), `GET /v1/meta` shows each
   subsystem in the state the owner actually configured in
   section C (no silent `configured` claims), `GET /openapi.json` 200.
4. **Real-mode storefront smoke**: with `NEXT_PUBLIC_API_BASE_URL`
   set on the web service, catalog/search/detail/install paths load
   real API data; unclassified sections show the honest "not
   connected" error, not demo content; confirm no mock banner/data
   appears and the mock worker never starts.
5. **Rollback**: Render "previous deploy" redeploy per service
   (marketing, docs, web). Database rollback is **not** covered by
   a Render redeploy — take a backup before any production
   migration and keep the pre-launch dump until launch is accepted.

## E. Known non-goals and limits (honest launch scope)

- **Payments are test-mode.** `TestModeProvider` signs webhooks with
  `PAYMENT_WEBHOOK_SECRET` and creates no real charges;
  `PAYMENT_PROVIDER_KEY` only affects `/v1/meta`. Real money movement
  needs a provider integration that does not exist yet.
- **Auth is email/password sessions + optional SSO.** No other
  production auth provider is wired. Web sections that the client
  does not classify as real (`/v1/me`, `/v1/tools`, `/v1/editorial`,
  `/v1/wishlist`, approvals/runs lists, `/v1/auth/*` via the web
  client) fail honestly in real mode until routed; in particular
  the demo `ReauthSheet` (hardcoded demo email/password copy) is
  mock-only behaviour and must not be presented as real
  re-authentication — a real re-auth flow is a follow-up, not a
  launch claim.
- **Production sandbox does not exist on Render.** Code-kind agents
  execute only in the WSL2 sandbox (`apps/api/src/runtime/sandbox.ts`,
  ADR-0004); Render Linux hosts have no `wsl.exe`, so code-agent runs
  fail `sandbox_unavailable` honestly. A production sandbox host
  decision (revisit ADR-0004) is required before code agents can run
  in production. **Launch scope = declarative agents + catalog /
  storefront** until that decision lands.
- **Model runs without keys are deterministic fakes**, labelled as
  such; supplying `MODEL_API_KEY`+`MODEL_BASE_URL` is what enables
  real model calls (timeouts and usage-based minor-unit cost are
  implemented in `runtime/provider.ts`).
- **SMTP is a meta flag only** (section C) — no password-reset or
  invite mail is sent by the API today.
- **Demo catalog remains in the repo** as test/dev reference data
  behind the seed guard. A launch database must either stay empty
  until real signed imports land or be seeded only via the explicit
  production opt-in with the warning understood — it must never be
  mistaken for real publisher content.
