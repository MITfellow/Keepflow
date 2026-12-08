# ADR-0003: Infrastructure without Docker — WSL2 as the service host

- **Status:** accepted
- **Date:** 2026-12-08
- **Owner:** project owner (explicitly chose "proceed without Docker")
- **Related:** build brief §4/§10 (Compose, Testcontainers); `docs/07-test-strategy.md` §4; `docs/09-roadmap.md` gate adaptations

## Context

The brief assumes Docker Compose ("fresh clone + one command") and Testcontainers ("never mock the database"). This machine has **no Docker** (user decision: proceed without), but **WSL2 v3 with two Ubuntu distros** is installed and working. Other services needed: PostgreSQL (+ pgvector, pg_trgm), an SMTP catcher, object storage, an OAuth stand-in. Disk headroom is 13.3 GB.

## Options considered

1. **Chosen: WSL2 Ubuntu distros as the service host.** Real Linux services (apt-installed Postgres with pgvector/pg_trgm, mail catcher, MinIO if needed) run inside the existing distro; Windows-side Node processes connect over WSL localhost forwarding. Integration tests use a disposable database per run, provisioned by `scripts/test-services.ps1` (verify/up/down). The one-command gate becomes `scripts/up.ps1`.
2. Embedded-postgres npm package + in-process substitutes — real-ish Postgres but uncertain pgvector availability, no service realism, extra dependency class; kept only as a documented fallback if WSL proves unstable (experiment recorded at M0).
3. Native Windows installs per service — several installers (approval burden), service management friction, weaker fidelity to production Linux.
4. Docker Desktop — rejected by explicit user decision.

## Decision

Option 1. Concretely:

- `scripts/up.ps1` = install deps (pnpm) → ensure WSL services up → create/migrate DB → seed → start api+web+worker. This is the documented "one command" for gates (recorded adaptation, gates themselves unchanged).
- Integration tests **never** fall back to a mock/embedded DB: if WSL services are unreachable they fail with an explicit message (R-205 stays honest).
- CI: GitHub Actions workflow **file** is written at M0; **activation requires owner approval to create the remote repository** — until then `pnpm ci` is the local equivalent. Not silently skipped: listed as pending in PROGRESS.md.
- Object storage: filesystem adapter behind an S3-shaped interface for dev/test; MinIO (standalone Windows/Linux binary) when uploads land (M9); the adapter boundary keeps production S3 a config change.
- Mail: mail catcher in WSL for dev/test; real SMTP via env; absent → honest "email not configured" state (R-005).

## Decision consequences

- Positive: zero Docker footprint; real Postgres/RLS/vector fidelity in tests; services match production OS.
- Negative: machine-specific setup (documented step-by-step in RUNBOOK, including exact apt packages); service health depends on WSL (mitigation: `verify` command with actionable errors; fallback option 2 if unstable).
- Reversibility: high for dev scripts; the test harness shape (real services, no mocks) is kept regardless of host.
- Follow-up at M0: record whether systemd is enabled in the distro (affects service start approach); pin exact package versions in RUNBOOK; verify pgvector + pg_trgm availability and record output as evidence.
