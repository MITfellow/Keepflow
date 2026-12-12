# AgentStore — production runbook (operator)

Operator companion to the existing `RUNBOOK.md`. Where this file and
`RUNBOOK.md` / `docs/LAUNCH.md` disagree, the code wins; discrepancies
found while writing this file are flagged inline as **stale-doc**
notes. Labels: **Verified** = read in code/config or run `--help`/
status commands during documentation (2026-12-12, this machine);
**Unverified** = claimed in a README/older doc but not re-checked in
code here. No secrets belong in this file, in tickets, or in chat —
ever (see §8).

PowerShell 5.1 note: every PowerShell block below is copy-pasteable as
written (one command per line, no `&&` chains). Two blocks are
explicitly **not** PowerShell: the Render blueprint commands (§2,
run by Render's Linux shell) and the WSL `bash` backup commands (§6).

## 1. Service map and ports

### 1.1 Local development defaults (Verified in `package.json` files)

| Service | Package | Dev start | Port | Notes |
|---|---|---|---|---|
| API | `apps/api` (`@agentstore/api`) | `pnpm dev:api` or `pnpm --filter @agentstore/api dev` | `8080` (`PORT`, `HOST` default loopback) | `apps/api/.env.example`: `PORT=8080`, `HOST=127.0.0.1`. |
| Web storefront | `apps/web` (`@agentstore/web`) | `pnpm dev` | **3000 by Next default** — the script is bare `next dev` | **Stale-doc trap:** the API's default CORS origins expect the web app on **3100** (`http://127.0.0.1:3100`, `http://localhost:3100` in `apps/api/src/index.ts:92`). Either run web with `-p 3100` or set `CORS_ORIGIN` (§4). `RUNBOOK.md` §7 says the same. |
| Developer Portal | `apps/developer` | `pnpm --filter @agentstore/developer dev` | `3300` (`next dev -p 3300`) | Its bare `start` script is `next start`, which defaults to 3000 — use `next start -p 3300` for prod-equivalent local runs (RUNBOOK §7). |
| Review Console | `apps/review` | `pnpm --filter @agentstore/review dev` | `3301` (`next dev -p 3301`) | **No `start` script exists.** Prod-equivalent: `next start -p 3301`. Internal-only; never give it public ingress (§2). |
| Local Core | `services/local-core` | `pnpm --filter @agentstore/local-core start` | `4317` loopback (`LOCAL_CORE_PORT`, 1–65535) | Companion daemon on the user's machine; not a cloud service. |
| Marketing | `apps/marketing` | `pnpm --filter @agentstore/marketing dev` | `3200` (`next dev -p 3200`) | Dev only; production is a static export (§2). |
| Docs site | `apps/docs` | `pnpm --filter @agentstore/docs dev` | `3201` (`next dev -p 3201`) | Dev only; production is a static export (§2). |

Root scripts (Verified, `package.json`): `dev` = web only,
`dev:api` = API, `build`/`start`/`lint`/`typecheck`/`test` =
`@agentstore/web` only — do not mistake them for repo-wide gates;
repo-wide is `pnpm verify` (§5).

### 1.2 Production mapping (Render blueprint — Verified in `render.yaml`)

| Render service | Type | Source | Notes |
|---|---|---|---|
| `keepflow-marketing` | static | `@agentstore/marketing` build, publish `apps/marketing/out` | Serves from its onrender URL for now (`www.keepflow.in` redirect is a dashboard decision, per `render.yaml` header). |
| `keepflow-docs` | static | `@agentstore/docs` build, publish `apps/docs/out` | Attach `docs.keepflow.in` when ready. |
| `agentstore-app` | web (node) | `@agentstore/web` | Storefront. Attach `keepflow.in` → this service. |
| `agentstore-api` | web (node) | `@agentstore/api` build; start runs `db:migrate` then `node apps/api/dist/index.js` | Secrets `DATABASE_URL`, `VAULT_MASTER_KEY`, `PAYMENT_WEBHOOK_SECRET` are `sync: false` (dashboard-only). `CORS_ORIGIN` preset in blueprint. |
| `agentstore-developer` | web (node) | `@agentstore/developer` | Attach `dev.keepflow.in` when ready. `NEXT_PUBLIC_DEV_API_BASE_URL` is build-time (`sync: false`). |
| *(none)* | — | `apps/review` | **Intentionally absent** from the blueprint: internal-only (SSO + hardware-key gate), must never get a public ingress. |

Blueprint commands verbatim (Render's own shell — **do not paste
into PowerShell**):

```bash
# marketing / docs / web builds follow this shape (see render.yaml):
corepack enable && corepack prepare pnpm@10.20.0 --activate && pnpm install --frozen-lockfile --prod=false && pnpm --filter @agentstore/marketing exec next build
# api start:
corepack enable && pnpm --filter @agentstore/api db:migrate && node apps/api/dist/index.js
```

The old static service named `keepflow` (publish path `.`) must be
deleted or repointed — its root files no longer exist (`render.yaml`
header, `docs/LAUNCH.md` §B). Node is pinned `NODE_VERSION=22`.

**Stale-doc note:** the `render.yaml` header says “migrations
0000–0031” and `docs/LAUNCH.md` §B.5 repeats that. The journal on
disk now covers **0000–0034** (Verified: `apps/api/drizzle/meta/_journal.json`
entries idx 0–34 ending `0034_devices`, matching `.sql` files in
`apps/api/drizzle/`). Treat the journal file as truth at deploy
time; re-check it before every production migration.

## 2. Bring-up order

### 2.1 Database first (development: WSL Postgres)

There is **no Docker** on the dev machine (Verified: `RUNBOOK.md`
§0 machine facts; PostgreSQL runs in WSL2 Ubuntu).

**Stale-doc note:** `RUNBOOK.md` §2 references
`scripts/test-services.ps1`, which does **not** exist in the tree
(Verified: `scripts/` contains only `up.ps1`,
`backup-restore-drill.sh`, `gen-error-catalog.mjs`, `load-probe.mjs`,
`load-test.mjs`). Use `scripts/up.ps1` instead — report-only by
default, `-Apply` actually starts Postgres:

```powershell
powershell -File scripts/up.ps1
powershell -File scripts/up.ps1 -Apply
```

Production uses a managed/external Postgres set via `DATABASE_URL`
on the API service (Render blueprint). Provider-specific provisioning
steps are **Unverified** — no provider procedure exists in this repo;
follow your provider's docs, then continue at §2.2.

### 2.2 Fresh-database prerequisite (pgvector)

Migration `0013_vectors_ratelimit` needs the `vector` extension,
which the app user cannot create. On a **fresh** database a
superuser must pre-create it once (Verified: `RUNBOOK.md` §5 snippet,
`docs/LAUNCH.md` §D.1). Inside WSL (bash, not PowerShell):

```bash
runuser -u postgres -- /usr/lib/postgresql/18/bin/createdb -O agentstore agentstore_fresh
runuser -u postgres -- psql -d agentstore_fresh -c 'CREATE EXTENSION vector;'
```

Adjust names/versions to your install (**Unverified** for other
Postgres versions; the snippet above is the repo's 18/WSL shape).

### 2.3 Environment, migrate, (optional) seed, start

Order matters. `NEXT_PUBLIC_*` web variables are **build-time**:
set them on the service *before its first build* or the build bakes
in the wrong/absent values (`render.yaml` header, `docs/LAUNCH.md`
§B.5).

```powershell
# 1. Point the API at the database (same terminal; never commit this file):
$env:DATABASE_URL = "postgres://USER:PASSWORD@HOST:5432/DATABASE"
$env:NODE_ENV = "production"
$env:VAULT_MASTER_KEY = "base64-encoded-32-byte-key"
$env:PAYMENT_WEBHOOK_SECRET = "choose-a-long-random-secret"

# 2. Apply migrations (forward only; journal currently 0000-0034):
pnpm --filter @agentstore/api db:migrate

# 3. DEV/DEMO DATABASES ONLY — production refuses without the exact opt-in:
pnpm --filter @agentstore/api db:seed
```

Seed guard (Verified: `apps/api/src/db/seed.ts`,
`apps/api/.env.example:15`): with `NODE_ENV=production`, `db:seed`
exits 1 and writes nothing unless `ALLOW_DEMO_SEED` is exactly `1`.
Seeding writes no user accounts or credentials. A launch database
must stay empty until real content arrives via the signed admin
import pipeline (`pnpm --filter @agentstore/api admin import`,
per `docs/LAUNCH.md` §D.1) — never promote demo seeds by accident.

Then build/start per service (§1.1 local commands, or the Render
blueprint in production). The API start command runs migrations
itself on Render, so manual `db:migrate` is the local/self-host path.

### 2.4 Smoke after bring-up

```powershell
Invoke-RestMethod http://127.0.0.1:8080/healthz
Invoke-RestMethod http://127.0.0.1:8080/readyz
Invoke-RestMethod http://127.0.0.1:8080/v1/meta
```

Expected (Verified: `docs/LAUNCH.md` §D.3): `/healthz` 200,
`/readyz` 200 only when the DB answers (503 fail-closed otherwise),
`/v1/meta` honestly reports each subsystem `configured` /
`not_configured` — it must not claim configured for things nobody
set. Also check `GET /openapi.json` returns 200. With
`NEXT_PUBLIC_API_BASE_URL` set on the web build, the storefront must
show real API data with no mock banner/worker (`docs/LAUNCH.md` §A/D.4).

## 3. Workers (inside the API process)

Verified: `RUNBOOK.md` §7 “Background workers” — outbox relay (2s),
scheduled-publish sweep (30s), webhook worker (30s default), upload
sweeper (10 min). All start only when `DATABASE_URL` is configured,
run on unref'd timers, and stop on app close. Without a database the
API still serves honest `not_configured`/503 surfaces.

## 4. Environment variable table

Sources: `apps/api/.env.example`, `apps/web/.env.example`,
`render.yaml`, `docs/LAUNCH.md` §C, and code greps noted per row.
“Required” means required for that feature/production mode, not
necessarily for boot.

| Variable | Where | Required / notes | Status |
|---|---|---|---|
| `DATABASE_URL` | API (all DB access) | Required for any real data path; `/readyz` stays 503 without a reachable DB. | Verified (`apps/api/.env.example:2`; `docs/LAUNCH.md` §C) |
| `VAULT_MASTER_KEY` | API vault | **Required in production** (base64, 32 bytes / 44 chars). Unset in production throws — no dev-key fallback. | Verified (`apps/api/.env.example:13`; `docs/LAUNCH.md` §A/C) |
| `PAYMENT_WEBHOOK_SECRET` | API billing | **Required in production** for the test-mode webhook signer; unset throws. | Verified (`apps/api/.env.example:11`; `docs/LAUNCH.md` §A/C) |
| `HOST`, `PORT` | API | Defaults `127.0.0.1` / `8080` locally. | Verified (`apps/api/.env.example:3-4`) |
| `NODE_ENV=production` | API + seed CLI | Enables production-secret requirements and the seed guard. | Verified (`apps/api/.env.example:5`; `render.yaml`) |
| `ALLOW_DEMO_SEED` | API seed CLI only | Leave **unset** for a real launch DB. Only exact value `1` permits production seeding, with a warning. | Verified (`apps/api/src/db/seed.ts:33`; `.env.example:15`) |
| `CORS_ORIGIN` | API | Comma-separated explicit web origins (credentials used); `*` is refused. Defaults to local dev origins incl. `:3100`. Blueprint presets `https://keepflow.in,https://agentstore-developer.onrender.com`. | Verified (`apps/api/src/index.ts:92`; `render.yaml:115-116`; `docs/LAUNCH.md` §C) |
| `MODEL_API_KEY`, `MODEL_BASE_URL` (+ opt. `MODEL_NAME`) | API runtime provider | Both key and base URL enable the real OpenAI-compatible provider. Without them runs are labelled deterministic fakes. | Verified (`apps/api/.env.example:7-9`; `docs/LAUNCH.md` §C/E) |
| `PAYMENT_PROVIDER_KEY` | API `/v1/meta` only | Flips the meta flag only. Only `TestModeProvider` exists — setting this does **not** enable real charging. | Verified (`docs/LAUNCH.md` §C/E) |
| `SMTP_URL` | API `/v1/meta` only | Flips the meta flag only; **no mail-sending code exists**. Setting it sends nothing. | Verified (`docs/LAUNCH.md` §C/E) |
| `SSO_ISSUER_URL`, `SSO_CLIENT_ID`, `SSO_CLIENT_SECRET`, `SSO_REDIRECT_URI` (+ opt. `SSO_REQUIRE_VERIFIED_EMAIL`) | API OIDC | All four required together, else SSO answers 503 `not_configured`. | Verified (`apps/api/.env.example:16-21`; `docs/LAUNCH.md` §C) |
| `SIGNING_KEYS_JSON` | Admin CLI only | JSON map keyId → trusted public PEM for signed package imports. Not an API-server secret. | Verified (`apps/api/.env.example:14`; `docs/LAUNCH.md` §C) |
| `NEXT_PUBLIC_API_BASE_URL` | Web app | **Build-time.** Setting it switches classified paths to real mode and disables the mock worker entirely. Set on `agentstore-app` before first build. | Verified (`apps/web/.env.example:6`; `render.yaml:101-103`; `docs/LAUNCH.md` §A) |
| `NEXT_PUBLIC_API_MODE` | Web app | `mock` (default in `.env.example`) vs `real`. Only matters when no base URL is set; a set base URL wins. | Verified (`apps/web/.env.example:3-5`; `docs/LAUNCH.md` §A) |
| `NEXT_PUBLIC_DEV_API_BASE_URL` | Developer Portal + Review Console | **Build-time.** Defaults to `http://127.0.0.1:8080` when unset. Set on `agentstore-developer` before first build. | Verified (`apps/developer/src/lib/devApi.ts:115`; `apps/review/src/lib/reviewApi.ts:87`; `render.yaml:135-137`) |
| `NEXT_PUBLIC_DEMO_LOGIN` | Developer Portal + web sign-in | **Must stay unset in production.** Only exact value `1` shows the demo login. Local `.env.local` only. | Verified (`apps/developer/src/lib/demoLogin.ts:13`; `apps/web/src/app/sign-in/page.tsx:64`; `docs/evidence/phase2-cp1.md`) |
| `NEXT_PUBLIC_GSC_TOKEN`, `NEXT_PUBLIC_GTM_ID`, `NEXT_PUBLIC_GA_ID` | Marketing/docs sites | Analytics/Search Console. GTM/GA4 ids preserved as defaults in site.ts; GSC token awaits owner value. | Blueprint/LAUNCH-sourced (`render.yaml:29-32`; `docs/LAUNCH.md` §C) — not code-grepped here |
| `LOCAL_CORE_PORT` | Local Core | `4317`, integer 1–65535. | Verified (`services/local-core/README.md:29`; `config.ts` parse) |
| `LOCAL_CORE_CLOUD_URL` | Local Core | Default `http://127.0.0.1:8080`. | Verified (`services/local-core/README.md:30`; `config.ts:107`) |
| `LOCAL_CORE_DATA_DIR` | Local Core | Default `%LOCALAPPDATA%\AgentStore\local-core` (Windows). Holds paired-token `config.json`, `device-key.pem`, `device.json`. | Verified (`services/local-core/README.md:31,37`; `config.ts:72-74`) |
| `LOCAL_CORE_AGENTS_DIRS` | Local Core | Default `./agents`; path-list separated by `;` on Windows. | Verified (`services/local-core/README.md:32`; `config.ts:112`) |
| `LOCAL_CORE_TASK_CWD` | Local Core tasks | Working directory for spawned CLI tasks; default core process cwd. | Verified (`services/local-core/README.md:35`; `tasks.ts:441`) |
| `LOCAL_CORE_URL` | Python + TS CLIs | Local Core base URL for `local status`/`local pair`; default `http://127.0.0.1:4317`. | Verified (`packages/portal-client-py/README.md:71`; `packages/cli/src/args.ts` HELP_LOCAL) |
| `AGENTSTORE_HOME` | CLI + Local Core | Session/journal home; default `~/.agentstore`. Threads are read from `<home>/sessions`. | Verified (`services/local-core/README.md:33`; `packages/cli/src/repl.ts:108-116`; `services/local-core/src/config.ts:64`) |
| `AGENTSTORE_CLI_DIST` | Local Core tasks | Path to `packages/cli/dist/cli.js`; missing dist = `503 cli_unavailable`, never silent fallback. | Verified (`services/local-core/README.md:34`; `tasks.ts:172`) |
| `AGENTSTORE_TOKEN` | Python/TS CLIs | Portal bearer token, read from env (or `--token-env`), never printed. PowerShell: set with `$env:` in the same terminal. | Verified (`packages/portal-client-py/README.md:70-73`; `cli.py:178-180`) |
| `AGENTSTORE_API_URL` | CLIs | Cloud API base URL; default `http://127.0.0.1:8080`; `--api-url` overrides. | Verified (`packages/portal-client-py/README.md:69`; `cli.py:120-123`) |
| `AGENTSTORE_NO_PERSIST=1` | TS CLI | Disables session saving **and** the file journal. | Verified (`packages/cli/src/cli.ts:813`); not in user-facing README help |
| `AGENTSTORE_DESKTOP_CORE_URL` | Desktop app | Loopback core-origin override; validated (`http:`, `127.0.0.1`/`localhost`, no credentials/query/path), wins over `LOCAL_CORE_PORT`. | Verified in code (`apps/desktop/src/lib.ts:19,135`); semantics from `apps/desktop/README.md:74` |
| `AGENTSTORE_DESKTOP_DEVTOOLS=1` | Desktop app | Enables View → Toggle Developer Tools. Unset otherwise. | Verified in code (`apps/desktop/src/lib.ts:22`); semantics from `apps/desktop/README.md:76` |

Anything not in this table is **Unverified** — check `.env.example`
files and code before setting it in production.

## 5. Verify gates

Run at the release commit, in order (`docs/LAUNCH.md` §D):

```powershell
# Repo gate (root package.json "verify": web verify + api typecheck/lint/test
# + marketing/docs/contracts/ui/developer/review/arp-spec/codegen/runtime-host/
# agent/sdk-py/lint-ts/agent-ui/tool-server/studio-interpreter/cli builds etc.):
pnpm verify

# Dependency audit (pnpm built-in; there is NO audit script in any package.json):
pnpm audit

# Python portal-client tests (stdlib only, no install needed):
python -m unittest discover -s packages/portal-client-py/tests

# Local Core targeted checks:
pnpm --filter @agentstore/local-core test
pnpm --filter @agentstore/local-core typecheck
```

Status of these gates at documentation time: `pnpm verify` and
`pnpm audit` were **not run** while writing this file (audit's
`--help` was verified only: pnpm 10.20.0 `Usage: pnpm audit
[options]` — “Checks for known security issues”). `docs/LAUNCH.md`
§A records `pnpm verify` exit 0 at the 2026-12-10 launch commit;
re-run it — do not treat the recorded result as a substitute.

## 6. Backup and restore (PostgreSQL)

Verified drill (WSL dev): `scripts/backup-restore-drill.sh` dumps,
restores to a scratch DB, compares counts, drops scratch; evidence
in `docs/evidence/m13-backup-drill.json` (`RUNBOOK.md` §5). Run it
inside WSL (bash, not PowerShell):

```bash
wsl -d Ubuntu -u root -- bash /mnt/c/Users/DELL/Desktop/AgentStore/scripts/backup-restore-drill.sh
```

Manual equivalent (inside WSL, bash):

```bash
# Backup (custom format):
pg_dump -h 127.0.0.1 -U agentstore -d agentstore -Fc -f /tmp/agentstore-backup.dump

# Restore into an EXISTING EMPTY database (destructive — confirm target first):
pg_restore -h 127.0.0.1 -U agentstore -d <target-db> --clean --if-exists /tmp/agentstore-backup.dump
```

Production rules (`docs/LAUNCH.md` §D.5, `RUNBOOK.md` §7):

- Take a `pg_dump` backup **before any production migration** and
  keep the pre-launch dump until launch is accepted.
- A Render redeploy does **not** roll back the database. Restoring
  the pre-migration dump into a confirmed empty target **is** the
  database rollback path.
- Managed-Postgres provider snapshots/automated backups: procedure
  **Unverified** in this repo — use your provider's tooling in
  addition to (not instead of) a tested `pg_dump`.

## 7. PyPI publish procedure — `agentstore-sdk`

Current package state (Verified): `packages/portal-client-py/pyproject.toml`
name `agentstore-sdk`, version `0.2.0`, `requires-python >=3.9`,
zero runtime dependencies, console script `agentstore`. Built
artifacts `agentstore_sdk-0.2.0.tar.gz` and
`agentstore_sdk-0.2.0-py3-none-any.whl` exist under
`packages/portal-client-py/dist/` (gitignored). `PROGRESS.md`
records 0.1.0 and 0.2.0 published to PyPI on 2026-12-11 via
`twine upload` with `twine check` passing — recorded history, not
re-verified live here (no network check performed).

Release steps (PowerShell 5.1; `python -m build` and `twine`
module presence verified via `--help` on this machine):

```powershell
# 1. Bump version in packages/portal-client-py/pyproject.toml (edit the file; versions are immutable on PyPI).

# 2. Tests first:
python -m unittest discover -s packages/portal-client-py/tests

# 3. Build sdist + wheel into dist/:
python -m build packages/portal-client-py

# 4. Validate artifacts:
python -m twine check packages/portal-client-py/dist/*

# 5. Upload — token set by the owner in their OWN terminal only:
$env:TWINE_USERNAME = "__token__"
$env:TWINE_PASSWORD = "set-this-interactively-never-in-chat"
python -m twine upload packages/portal-client-py/dist/*
```

Security rules (learned the hard way; `PROGRESS.md` records a
past incident where an upload token was pasted in chat and had to
be revoked after one use):

- **Never paste tokens/secrets in chat, tickets, screenshots, or
  commits.** Set them interactively in your own terminal.
- Revoke any token that was ever exposed; clear it from the
  environment after upload (`Remove-Item Env:TWINE_PASSWORD`).
- PyPI **trusted publishing** (OIDC from CI) for this package is a
  **TODO**: `.github/workflows/` currently contains only `ci.yml`
  (Verified) and no PyPI publish workflow exists. Do not confuse
  this with the API-side OIDC trusted-publishing *token exchange*
  for portal CI (`apps/api/src/routes/devOidcExchange.ts`), which
  is a different system that already exists in code.

## 8. Upgrade and rollback

- **Apps (Render blueprint services):** Render “previous deploy”
  redeploy per service (marketing, docs, web, api, developer) —
  `docs/LAUNCH.md` §D.5.
- **Apps (local/self-host, incl. API/portal builds):** rebuild the
  previous commit and restart with the §1.1 commands
  (`RUNBOOK.md` §7 rollback).
- **Code rollback:** `git revert` the release commit(s), re-run
  `pnpm verify`, redeploy. Keep changes small and revertable.
- **Database:** migrations are **forward-only** via
  `db:migrate`. `.down.sql` companions exist from `0017` onward
  (Verified file listing in `apps/api/drizzle/`), but applying
  them backwards is manual — rehearse on a copy first
  (`RUNBOOK.md` §5/§7). **Caution:** a down-migration plus a
  redeploy can strand data written by the newer schema; the
  supported database rollback is restoring the pre-migration
  `pg_dump` (§6). Never run down migrations against production
  data without a verified restore point and explicit approval.
- **Journal check at deploy:** confirm
  `apps/api/drizzle/meta/_journal.json` still matches the `.sql`
  files before first boot. (The “journal gap” in `RUNBOOK.md` §7.3,
  observed 2026-12-10, is **stale**: the journal now lists
  0019–0034. Treat any such note as a prompt to re-verify, not as
  current fact.)

## 9. Incident basics

**Never paste secrets in chat or tickets.** Describe the symptom,
the service, timestamps, and error codes — not values. Rotate
anything that may have leaked; do not wait to see if it is abused.

| Situation | Action | Source |
|---|---|---|
| Stop all workspace agent/policy activity now | `PATCH /v1/workspaces/{id}/kill-switch` with `{"enabled": true}` (owner/admin only). Every subsequent policy evaluation denies (`kill_switch_active`), measured well under the 5s bound. Local Core then refuses pairing/agents/tasks with `403 kill_switch_active`. | Verified route `apps/api/src/routes/kernel.ts:228`; `RUNBOOK.md` §6 |
| Revoke one device | `POST /v1/devices/:id/revoke` (authenticated). Idempotent (re-revoke returns 200). The device gets `403 device_revoked` from Local Core policy; re-registering the *same* fingerprint stays revoked — a new device identity or cloud-side un-revoke is required. | Verified route `apps/api/src/routes/devices.ts:214`; `services/local-core/README.md:151-156`; `apps/api/src/devices/service.ts` |
| Stop local processes | Ctrl-C in each dev terminal, or stop the listening PID: `Get-NetTCPConnection -LocalPort 8080 -State Listen` (repeat per port: 3100/3000, 3300, 3301, 4317). WSL Postgres: `wsl -d Ubuntu -u root -- service postgresql stop` (data kept). | `RUNBOOK.md` §6/§7 (commands as documented there; PID lookup not re-run here) |
| Suspected vault compromise | Rotate `VAULT_MASTER_KEY` — requires re-wrapping envelopes per connection (`rotateEnvelope` in `apps/api/src/gateway/vault.ts`). | RUNBOOK-sourced (`RUNBOOK.md` §6); vault file not re-read here — **Unverified in this pass** |
| Suspected webhook-signing compromise | Rotate `PAYMENT_WEBHOOK_SECRET`; old signatures become invalid. | RUNBOOK-sourced (`RUNBOOK.md` §6); fail-loud requirement Verified in `docs/LAUNCH.md` §A |
| Portal token compromise | Revoke/reissue the token in the Developer Portal, then re-pair affected machines (`agentstore local pair --token-env …`). Exact portal UI path: **Unverified** — no click path is documented in the sources read. | Procedure shape Verified (`packages/portal-client-py/src/agentstore_sdk/cli.py` local verbs); UI path unverified |
| Database unreachable | `/readyz` returns 503 fail-closed; workers do not start without `DATABASE_URL`. Check Postgres is up (§2.1), `DATABASE_URL` correctness, then `/v1/meta`. Do not “fix” by seeding. | Verified (`docs/LAUNCH.md` §A/D.3) |

## 10. Known limits (honest production scope)

- **Local testing is Windows-only.** Dev machine facts (Windows 11,
  Node 22.22.1, pnpm 10.20.0, no Docker, WSL2 Postgres) are recorded
  in `RUNBOOK.md` §0. Desktop is Windows-first; Linux/macOS tray/menu
  behaviour is implemented on the same Electron APIs but **not
  exercised** (`apps/desktop/README.md` honest limits).
- **Desktop is not packaged.** No installer, code-signing
  certificate, auto-update, or uninstaller exists; packaged runs are
  not implemented. Console/dev-repo runs only
  (`apps/desktop/README.md:121-126`). Do not promise signed builds.
- **No production sandbox on Render.** Code-kind agents execute
  only in the WSL2 sandbox (`apps/api/src/runtime/sandbox.ts`,
  ADR-0004, per `docs/LAUNCH.md` §E); Render Linux hosts have no
  `wsl.exe`, so production code-agent runs fail
  `sandbox_unavailable` honestly. Launch scope = declarative agents
  + catalog/storefront until a production sandbox-host decision lands.
- **Payments are test-mode.** `TestModeProvider` signs webhooks and
  creates no real charges; `PAYMENT_PROVIDER_KEY` affects only
  `/v1/meta` (`docs/LAUNCH.md` §C/E).
- **Model runs without keys are labelled fakes.** Supplying
  `MODEL_API_KEY` + `MODEL_BASE_URL` enables real calls.
- **SMTP is a meta flag only** — no password-reset/invite mail is
  sent by the API today.
- **Auth scope:** email/password sessions + optional SSO (all four
  `SSO_*` together). Several web sections are not yet classified as
  real-mode paths and fail honestly with “not connected” errors
  rather than serving demo data (`docs/LAUNCH.md` §E). The demo
  `ReauthSheet` is mock-only behaviour, not real re-authentication.
- **Review Console has no production hosting** by design (§1.2):
  internal-only, no public ingress, no Render rollback path.
- **In-flight chat/harness work:** at first verification neither
  existed; during documentation, uncommitted sibling files appeared:
  `packages/cli/src/harness-server.ts` (newline-JSON protocol over
  stdin/stdout), `services/local-core/src/chat.ts` (chat records
  spawning `node <cliDist> harness-server`), and `/v1/chat` routes
  in the modified `services/local-core/src/server.ts`. The served
  shell (`services/local-core/src/ui.ts`) still has no
  `new-chat`/`focus-composer` handler (preload forwards both
  actions), so in-window chat/shortcut behaviour remains
  **Unverified**. Documented as “coming” in
  `docs/desktop-user-guide.md` with no invented flags. Re-verify
  (committed? shell handler present? smoke-tested?) before
  documenting either as available.

## 11. Document maintenance

This runbook was verified against the tree on 2026-12-12. Before
relying on any command after a milestone merge, re-check:
`git status` clean tree, `apps/api/drizzle/meta/_journal.json`
range, `render.yaml` service list, each app's `package.json`
scripts, and `--help` output for any CLI named. When reality and
`RUNBOOK.md`/`docs/LAUNCH.md` disagree, fix the older doc in the
same change — stale runbooks cause incidents.
