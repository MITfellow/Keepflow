# DECISIONS — index of ADRs

One ADR per significant decision: context, options, decision, consequences. Full records in `docs/adr/`.

| ADR | Title | Status | Date | Revisit trigger |
|---|---|---|---|---|
| [0001](docs/adr/ADR-0001-location-and-legacy.md) | Build location and relationship to the legacy repository | accepted | 2026-12-08 | legacy repo retired or merged |
| [0002](docs/adr/ADR-0002-stack.md) | Default stack (TS pnpm monorepo: Next.js, Fastify, Drizzle, pg-boss) | accepted | 2026-12-08 | >3 long-wait workflow types (revisit Temporal); DB/queue pain measured |
| [0003](docs/adr/ADR-0003-infrastructure-without-docker.md) | Infrastructure without Docker — WSL2 service host | accepted | 2026-12-08 | WSL instability (fallback: embedded/native PG); Docker later approved |
| [0004](docs/adr/ADR-0004-sandbox-wsl2.md) | Sandbox isolation via WSL2 process isolation | accepted | 2026-12-08 | Docker/gVisor available later; escape finding in red-team |
| [0005](docs/adr/ADR-0005-scope-boundaries.md) | Scope: publisher surfaces out, admin CLI-only, design supersession | accepted | 2026-12-08 | publisher portal requested |
| [0006](docs/adr/ADR-0006-remote-agents-deferred.md) | Remote (kind c) agent runtime deferred | accepted | 2026-12-08 | concrete remote-agent use case |

Rules: reversible decisions are made fast and recorded; irreversible/expensive/external ones go to the owner with a recommendation. Any change to these records requires a new ADR (no silent edits to accepted decisions).
