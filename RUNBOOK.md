# RUNBOOK — operating AgentStore

Status: **M13 hardening complete (2026-12-09).** Commands below are Verified against the current tree unless marked otherwise. Full verification: `pnpm verify` (web lint/typecheck/tests/build + API typecheck/lint/tests + marketing/docs lint/typecheck).

## 0. Machine facts (Verified 2026-12-08)

- Windows 11 Pro 10.0.26200, Intel i3-7100 (2 cores), 15.9 GB RAM, **13.3 GB free on C: (only drive)**.
- Node 22.22.1, npm 10.9.4, pnpm 10.20.0, git 2.51.0, Python 3.11/3.13. **No Docker.**
- WSL2 v3.0.5.0 (kernel 6.18.58.1), distros: `Ubuntu`, `PaxelUbuntu` (both WSL2, usually stopped).
- Playwright browsers: chromium-1254 + headless shell only (Firefox/WebKit not downloaded).
- Image **read** tool intermittently serves stale frames — verify screenshots by SHA-256 + dimensions, read twice if needed.

## 1. This repository (planned at M0)

```powershell
# first-time setup (installs deps, provisions WSL services, migrates, seeds)
powershell -File scripts/up.ps1

# daily development (starts api + web + worker with health checks)
pnpm dev

# verification (same sequence CI will run)
pnpm ci          # lint + format + typecheck → unit + contract → integration → e2e (chromium) → coverage gate
pnpm test        # unit + contract
pnpm test:integration   # requires WSL services (scripts/test-services.ps1 verify)
pnpm test:e2e    # Playwright against a freshly started full stack
pnpm openapi:gen # regenerate docs/openapi.yaml from Zod (CI fails on diff)
```

Port plan: web 3000, api 8080 (loopback only by default).

## 2. WSL services (planned at M0; ADR-0003)

```powershell
scripts/test-services.ps1 up       # start Postgres (+pgvector/pg_trgm), mail catcher in WSL
scripts/test-services.ps1 verify   # actionable error if not reachable
scripts/test-services.ps1 down
```

Planned packages inside the WSL distro (exact versions pinned here after M0 evidence): `postgresql-16|17`, `postgresql-XX-pgvector`, `postgresql-contrib` (pg_trgm), an SMTP catcher (e.g. smtp4dev/mailpit binary). Setup is idempotent and logged.

## 3. Admin CLI (planned M2; ADR-0005)

```powershell
agentstore-admin catalog import ./package     # validate → scan → sign → insert (idempotent)
agentstore-admin catalog suspend <agentId>    # takedown, audited
agentstore-admin editorial publish ./story.md # markdown + front matter
agentstore-admin reports list|triage|resolve
agentstore-admin audit verify                 # hash-chain check
agentstore-admin keys trust|revoke <key>
```

All actions write audit events as actor `admin-cli`. No network listener by default.

## 4. Common failures and recovery (grow with milestones; only real entries here)

| Symptom | Cause | Fix |
|---|---|---|
| `test-services.ps1 verify` fails with "Postgres not reachable" | WSL distro stopped / not provisioned | `wsl -d Ubuntu` then `scripts/test-services.ps1 up`; if first time, run `scripts/up.ps1` |
| Port already in use (M0+) | stale dev process | `Get-NetTCPConnection -LocalPort <port> -State Listen` → stop the owning PID |
| Legacy demo server occupies port 4174 | reference UI from `C:\Users\DELL\Desktop\App Store` | stop PID from `Get-NetTCPConnection -LocalPort 4174`; restart later per its `docs/progress.md` |
| Playwright screenshot looks wrong | stale-frame quirk (see §0) | verify file hash/dimensions; re-read or re-capture in a separate call |
| Disk below ~5 GB before a milestone | deps/browsers/evidence growth | remove `node_modules` caches of inactive repos, Playwright browser cache, report actual numbers before proceeding |

## 5. Backup and restore (Verified M13 drill)

Database: PostgreSQL 18 in WSL2 Ubuntu (`agentstore` DB).

```bash
# Drill (dump → restore to scratch DB → compare counts → drop scratch):
wsl -d Ubuntu -u root -- bash /mnt/c/Users/DELL/Desktop/AgentStore/scripts/backup-restore-drill.sh
# → prints one JSON line; countsMatch:true required
# Evidence: docs/evidence/m13-backup-drill.json
```

Manual backup / restore:

```bash
# Backup (custom format):
pg_dump -h 127.0.0.1 -U agentstore -d agentstore -Fc -f /tmp/agentstore-backup.dump

# Restore into an EXISTING empty database (destructive — confirm target first):
pg_restore -h 127.0.0.1 -U agentstore -d <target-db> --clean --if-exists /tmp/agentstore-backup.dump
```

Migrations are reversible via Drizzle (`pnpm --filter @agentstore/api db:migrate` applies forward; down files are generated alongside but applying backwards is manual — rehearse on a copy first).

**pgvector (migration 0013):** on a fresh database, a superuser must
pre-create the extension once (the app user cannot):

```bash
runuser -u postgres -- /usr/lib/postgresql/18/bin/createdb -O agentstore agentstore_fresh  # if new
runuser -u postgres -- psql -d agentstore_fresh -c 'CREATE EXTENSION vector;'
```

## 6. Emergency stops (Verified)

- **Workspace kill switch (product):** `PATCH /v1/workspaces/{id}/kill-switch` `{enabled:true}` (owner/admin) — every subsequent policy evaluation denies immediately (kernel checks it first). Measured effect: next evaluation, well under the 5s bound (timing-tested in kernel suite).
- **Process stops:** API/web dev servers are `pnpm dev` processes — stop the listening PID (`Get-NetTCPConnection -LocalPort 8080|3100`). WSL Postgres: `wsl -d Ubuntu -u root -- service postgresql stop` (keeps data; restart with `start`).
- **Revoking access:** `DELETE /v1/workspaces/{id}/grants/{grantId}` per grant, or remove an installation (revokes all its grants) `DELETE /v1/workspaces/{id}/installations/{installationId}`.
- **Compromised credentials:** rotating `VAULT_MASTER_KEY` requires re-wrapping envelopes (`rotateEnvelope` in gateway/vault.ts) per connection; rotating `PAYMENT_WEBHOOK_SECRET` invalidates old signatures.

## 7. Developer Portal operations (D13) (appended 2026-12-10)

Portal surface = `apps/developer` (public Developer Portal), `apps/review`
(internal-only Review Console), and the `/dev/v1` API in `apps/api`. Honest
scope note: `render.yaml` defines **no** service for the API or either portal
app (only marketing/docs/web — see `docs/LAUNCH.md` §B.5), so there is no
blueprint deploy or Render rollback for the portal yet; the commands below
are the local/self-host equivalents the owner runs until hosting is decided.
Error codes for the portal API: `docs/portal/error-catalog.md` (regenerate
with `node scripts/gen-error-catalog.mjs`).

### Start / stop (per app)

| App | Dev | Production-equivalent start | Port |
|---|---|---|---|
| API (`apps/api`) | `pnpm --filter @agentstore/api dev` (root shortcut `pnpm dev:api`) | `pnpm --filter @agentstore/api build` then `pnpm --filter @agentstore/api start` | `8080` (`PORT` env; `HOST` default loopback) |
| Web storefront (`apps/web`) | `pnpm --filter @agentstore/web dev` (root `pnpm dev`) | `pnpm --filter @agentstore/web build` then `pnpm --filter @agentstore/web start` | `3000` (Next default) — note the API CORS defaults expect the web app on `3100` (`apps/api/src/index.ts` `configFromEnv`); set `CORS_ORIGIN` or run web with `-p 3100` for credentialed local calls |
| Developer Portal (`apps/developer`) | `pnpm --filter @agentstore/developer dev` | `pnpm --filter @agentstore/developer build` then `pnpm --filter @agentstore/developer exec next start -p 3300` (its bare `start` script defaults to port 3000) | `3300` |
| Review Console (`apps/review`) | `pnpm --filter @agentstore/review dev` | `pnpm --filter @agentstore/review build` then `pnpm --filter @agentstore/review exec next start -p 3301` (review defines **no** `start` script) | `3301` |

Stop: Ctrl+C in each terminal, or stop the listening PID
(`Get-NetTCPConnection -LocalPort 3300|3301|8080|3000 -State Listen`).
`apps/review` must stay internal-only (no public ingress; reviewer SSO +
hardware-key gate is enforced server-side per `/dev/v1` review call).

### Migrate a fresh database

1. Provision PostgreSQL (+ pgvector/pg_trgm) per §2. On a **fresh** database a
   superuser must pre-create the extension once (migration `0013` needs it;
   the app user cannot) — see the pgvector snippet in §5.
2. Apply migrations with Drizzle (requires `DATABASE_URL`, fails loudly
   otherwise — `apps/api/src/db/migrate.ts`):
   `pnpm --filter @agentstore/api db:migrate`
3. **Journal gap (observed 2026-12-10 — verify before first boot):**
   `apps/api/drizzle/meta/_journal.json` currently lists only
   `0000_certain_white_queen` … `0018_blue_gamora`, while SQL files
   `0019_d2_listings` … `0031_d9_disputes` (with `.down.sql` companions from
   `0017`) also exist in `apps/api/drizzle/` but are **not journaled**, so the
   Drizzle migrator does not apply them. After `db:migrate`, verify the portal
   tables exist (organizations/outbox/rollups from `0019`+); if they are
   missing, apply the remaining `*.sql` files (excluding `*.down.sql`) in
   filename order with `psql` as the app owner before starting the API.
   Reconciling the journal is an open follow-up; it was not done in D13
   slice D.
4. Seed only for dev/demo databases: `pnpm --filter @agentstore/api db:seed`
   (production is refused unless `ALLOW_DEMO_SEED=1` — `docs/LAUNCH.md` §A/D).

### Backup / restore

Full-database drill in §5 (`scripts/backup-restore-drill.sh` → scratch DB →
count compare; evidence `docs/evidence/m13-backup-drill.json`). The dump
covers portal tables (same database). Restore only into an **existing empty**
database after confirming the target name (§5 manual commands).

### Rollback

- **Apps:** Render "previous deploy" redeploy per blueprint service
  (`docs/LAUNCH.md` §D.5) covers marketing/docs/web **only**. For the API and
  portal apps, roll back by rebuilding the previous commit and restarting
  with the commands above.
- **Database:** a Render redeploy does **not** roll back the database.
  `db:migrate` is forward-only; `.down.sql` files exist from `0017` but
  applying them backwards is manual (rehearse on a copy first, §5). Take a
  `pg_dump` backup (§5) before any production migration — restoring that
  backup is the database rollback path.

### Background workers (inside the API process)

All four start only when `DATABASE_URL` is configured (`apps/api/src/index.ts`
buildApp wiring), run on unref'd timers, stop on app close, and log failures
without failing startup:

| Worker | Interval | Behaviour |
|---|---|---|
| Outbox relay | every 2s (`catalog/outbox.ts` `startOutboxRelay`) | Drains the transactional outbox (release/review events) committed atomically with catalog transitions |
| Scheduled-publish sweep | every 30s (`publishDueScheduled` in `apps/api/src/index.ts`) | Publishes due scheduled submissions |
| Webhook worker | every 30s default (`startWebhookWorker`, `engagement/service.ts`) | Delivers due publisher webhooks with the service's retry/backoff + auto-disable rules |
| Upload sweeper | every 10 min (`catalog/uploads.ts` `startUploadSweeper`) | Expires abandoned resumable-upload sessions and orphan parts |

Without `DATABASE_URL` none of them start; the API still serves honest
`not_configured` / 503 surfaces instead of faking success.

### Environment variables

Canonical inventory: `apps/api/.env.example` (every API var) and
`apps/web/.env.example` (web `NEXT_PUBLIC_*`), tabulated with notes in
`docs/LAUNCH.md` §C. Portal-relevant highlights: `DATABASE_URL` (required for
any real data path), `CORS_ORIGIN` (explicit allowlist; `*` refused),
`SSO_ISSUER_URL`/`SSO_CLIENT_ID`/`SSO_CLIENT_SECRET`/`SSO_REDIRECT_URI` (all
four together, else SSO answers 503 `not_configured`), `VAULT_MASTER_KEY`
and `PAYMENT_WEBHOOK_SECRET` (required in production, fail-loud),
`MODEL_API_KEY`+`MODEL_BASE_URL`, `SIGNING_KEYS_JSON` (admin CLI only).
