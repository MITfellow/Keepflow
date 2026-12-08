# AgentStore

An App Store for AI agents: discover, try, add, run, supervise and pay for agents that act on your behalf — with permissions, spending caps, approvals and audit as first-class product surfaces.

**Status: planning complete, awaiting owner go-ahead before M0.** Start with [`PROGRESS.md`](PROGRESS.md).

## Repository guide

| File | Purpose |
|---|---|
| `PROGRESS.md` | current state, how to run/test, known issues — read first every session |
| `TRACEABILITY.md` | requirement → code → test → evidence |
| `RUNBOOK.md` | operating the system, failures, recovery |
| `DECISIONS.md` | ADR index |
| `docs/00-vision.md` … `docs/09-roadmap.md` | planning documents (source requirements: `01-requirements.md`) |
| `docs/openapi.yaml` | API source of truth |
| `docs/adr/` | full decision records |
| `docs/evidence/<milestone>/` | test reports, screenshots, traces, benchmark output per milestone |

## Ground rules (from the build brief)

Real, not fake · evidence over claims · tests define truth · no stubs or placeholders · security first-class · honest reporting · originality (no third-party logos or trademarks). Full principles: `docs/00-vision.md` §3.

## Legacy reference

The earlier prototype (server-rendered marketplace + Publisher Studio + Admin console, 179 tests) lives untouched at `C:\Users\DELL\Desktop\App Store` and is documented in its `docs/progress.md`. It is reference material only; this repository supersedes it.
