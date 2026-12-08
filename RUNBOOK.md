# RUNBOOK — operating AgentStore

Status: **pre-M0** — commands marked "planned" do not exist yet; they land with M0 and this file is updated then (nothing here is claimed working unless it says Verified).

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

## 5. Backup and restore (drill scheduled M13)

- Database backup/restore procedure: to be written at M0 with the actual tooling (`pg_dump`/`pg_restore` against WSL Postgres) and rehearsed at M13 — **not yet written, not yet tested** (honest placeholder; do not trust as working).

## 6. Emergency stops (planned)

- Kill switch (product feature, R-081): workspace setting stops all runs ≤5s — lands M5.
- Process stops: api/web/worker are foreground `pnpm dev` processes; Ctrl+C each. Sandbox processes are owned by `sandbox-agent` (M7) with a documented `sandbox-agent stop-all`.
