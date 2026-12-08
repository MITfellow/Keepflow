# 02 — Architecture

C4-style decomposition. Deployment target for this phase: local development on Windows 11 + WSL2 (see ADR-0003 for services, ADR-0004 for sandbox). A future Linux-container deployment is out of scope but the shapes below do not depend on the host OS.

## 1. System context (C4 Level 1)

```mermaid
flowchart LR
    U["Buyer (web browser)"] -->|HTTPS /v1 + SSE| AS["AgentStore"]
    OP["Operator (admin CLI)"] -->|local process| AS
    AS -->|provider API (chat/completions)| MP["Model provider(s)"]
    AS -->|hosted payment pages, webhooks| PP["Payment provider (test mode)"]
    AS -->|SMTP| SM["Mail server / catcher"]
    AS -->|OAuth code+PKCE| IDP["Tool OAuth providers (or local stand-in)"]
    AG["Agent packages (signed archives)"] -->|import| AS
    SBX["Sandbox (WSL2)"] <-->|mediated tool + model calls| AS
    SBX -->|egress via policy proxy| WEB["Public web (allowlisted)"]
    AS --> PG[("PostgreSQL + pgvector")]
    AS --> OBJ[("Object storage (FS / MinIO)")]
```

Actors and external systems:

- **Buyer** — discovers, tries, adds, runs, approves, reviews, pays.
- **Operator** — internal admin CLI only; no graphical admin console (ADR-0005).
- **Model providers** — reached only through the model gateway; absent key ⇒ honest "not configured" state.
- **Payment provider** — test-mode adapter; absent key ⇒ honest "not configured" state.
- **SMTP** — absent ⇒ honest "email not configured" state (dev: mail catcher).
- **OAuth providers** — real flows; tests/dev use a local stand-in provider.
- **Sandbox** — where all agent code runs; never in the API/worker process.

## 2. Containers (C4 Level 2)

```mermaid
flowchart TB
    subgraph Host Windows
        WEBAPP["apps/web — Next.js storefront/workspace UI (SSR + client)"]
        API["apps/api — Fastify HTTP API /v1 (BFF + domain services)"]
        WORKER["apps/worker — durable jobs (scheduler, metering, evals, notifications, reconciliation)"]
        CLI["apps/admin-cli — operator tooling (import, suspend, reports, editorial)"]
    end
    subgraph WSL2 Ubuntu
        SANSAgent["sandbox-agent — spawn/limit/kill sandbox processes"]
        EGRESS["egress proxy — allowlists, SSRF defense"]
        PG[("PostgreSQL 16/17 + pgvector + pg_trgm")]
        OBJ[("Object storage: filesystem adapter, MinIO when needed")]
        MAIL["mail catcher (dev/test)"]
        SBXRUN["runnable agent processes (non-root, cgroups, no direct net)"]
    end
    WEBAPP -->|server-side fetch, same origin| API
    API --> PG
    API --> OBJ
    API -->|SSE| WEBAPP
    WORKER --> PG
    WORKER -->|job claim (pg-boss in PG)| PG
    WORKER --> SANSAgent
    API --> SANSAgent
    CLI -->|same domain packages, direct DB (audited)| PG
    SANSAgent --> SBXRUN
    SBXRUN --> EGRESS --> WEB
    API --> MP["Model gateway → providers"]
    API --> PP["Payment adapter"]
    API --> SM["SMTP / catcher"]
```

| Container | Responsibility | Notes |
|---|---|---|
| `apps/web` | Storefront + workspace UI, SSR for catalog/story pages, client for sheets/console | Never talks to DB or sandbox directly — API only |
| `apps/api` | Versioned `/v1` REST + SSE; auth, CSRF, rate limits; domain services; policy enforcement point | Modular monolith (ADR-0002) |
| `apps/worker` | Durable jobs: scheduled runs, metering aggregation, eval runs, notifications outbox, reconciliation, audit verification | Shares domain packages with api; same codebase, separate process |
| `apps/admin-cli` | `agentstore-admin catalog import|suspend|takedown|reports|editorial ...` | Same pipeline packages as a future publisher portal; local trust, audited |
| `sandbox-agent` | Starts/stops sandboxed processes with CPU/mem/pid/time limits inside WSL2 | Authenticated localhost API; owns all process lifecycle |
| `egress proxy` | Sole network path for sandbox: domain allowlists, private-range/metadata/DNS-rebinding defense | Deny by default |
| PostgreSQL | System of record; RLS tenancy; pgvector/pg_trgm/fts for search; pg-boss queue | Real DB in all integration tests |
| Object storage | Uploads, exports, eval artifacts, screenshots | Filesystem adapter now; S3 API later (interface-shaped) |

Shared packages (`packages/`):

```text
packages/kernel      policy engine (pure, no I/O) — R-075..R-090
packages/runstate    run state machine (pure)
packages/ledger      double-entry ledger math (pure)
packages/validator   package validation + scanning (pure w.r.t. filesystem via injected reader)
packages/contracts   Zod schemas shared by api/web/worker/cli + OpenAPI generation
packages/db          Drizzle schema, migrations, RLS policies, repositories
packages/i18n        EN/HI message catalogs
packages/design      design tokens (colors/typography/motion) shared web↔gallery
```

**Boundary enforcement (code, not convention):** ESLint `no-restricted-imports` — `apps/*` may not import other `apps/*`; `packages/kernel|runstate|ledger` may import nothing with I/O (no `node:` fs/net, no db); `apps/web` may not import `packages/db`; agent-facing code may not import gateway internals. An architecture test asserts these rules fail CI when violated.

## 3. Key components inside `apps/api`

```mermaid
flowchart LR
    subgraph api
        AUTH[auth & sessions] --- CAT[catalog] --- SRCH[search]
        CAT --- INST[installations/entitlements]
        INST --- RUN[runs service]
        RUN --- KERNEL[(kernel decision)]
        RUN --- APPR[approvals]
        RUN --- MGW[model gateway]
        RUN --- TGW[tool gateway]
        TGW --- VAULT[vault]
        TGW --- EG[egress proxy client]
        RUN --- BILL[billing: hold/capture]
        BILL --- LED[(ledger)]
        REV[reviews & stats] --- EV[eval aggregation]
        AUDIT[audit log (hash chain)] -.-> ALL
        NOTIF[notifications outbox] --- MAIL2[smtp adapter]
    end
```

- Every mutating handler: Zod validation → authn → authz (role matrix) → domain service → audit → response shaped by contract schema.
- The **kernel** is called by the run/tool gateway on every hop; it is a pure function `(policy, request, context) → decision` with reason codes.
- **Audit** is a write-through concern of the services layer, not of individual routes.

## 4. Core data flows

### 4.1 Run execution (happy path)

```mermaid
sequenceDiagram
    participant W as Web (Run Console)
    participant A as API
    participant K as Kernel
    participant B as Worker/Sandbox
    participant M as Model gateway
    participant L as Ledger
    W->>A: POST /v1/runs (installationId, input) + Idempotency-Key header
    A->>K: policy check (scopes, caps, approval mode)
    K-->>A: allow | require_approval | deny
    A->>L: hold credits (idempotent)
    A->>B: enqueue run
    B->>B: starting → running (checkpointed steps)
    loop each step
        B->>M: model call (budget, retry/backoff)
        B->>K: tool call pre-check
        alt approval required
            B->>A: run → waiting_approval + approval created
            W->>A: POST /v1/approvals/:id/decide (approve|edit|deny)
            A-->>B: decision (audited)
        else allowed
            B->>B: execute via egress/tool gateway → audit → meter
        end
    end
    B->>L: capture actual cost, release remainder
    B->>A: run terminal state (SSE push)
    W->>A: GET /v1/runs/:id (final, redacted)
```

### 4.2 Add / permission review

1. `GET /v1/agents/:id/installation-draft` → server-computed scope list (manifest + scan), risk levels, required vs optional.
2. User submits selected scopes, cap, domains, approval mode → `POST /v1/installations` (Zod, CSRF, role check).
3. Kernel grant stored (workspace × agent, exact scopes); paid agents: purchase step (hold/charge) before provisioning completes.
4. Provisioning progress comes from real job steps; stop/cancel rolls back partial state (idempotent install).

### 4.3 Package import (admin CLI)

`agentstore-admin catalog import ./pkg` → local process → same `packages/validator` + scanner + signer as future portal → DB insert (idempotent by content hash + version) → search reindex job → audit (`admin-cli`). No network listener; operator trust is host-level.

### 4.4 Kill switch (R-081)

`workspace.kill_switch_enabled` checked at: run enqueue, every gateway hop, scheduler tick, SSE keepalive. Enabling it signals running runs to stop; sandbox-agent kills processes on a ≤5s bound; credit holds released; state `stopped`, audited. Timing test proves the bound.

### 4.5 Billing webhook

Provider webhook → signature verify → replay check → idempotency key → ledger entry → outbox notification. Out-of-order tolerated by event-version guard; duplicates are no-ops (R-129, R-136).

## 5. Failure modes and designed behavior

| Failure | Behavior (honest, tested) |
|---|---|
| Model key missing | Runs/trials show "model provider not configured" + setup guidance; no fabricated output |
| Payment key missing | Purchase UI shows "payments not configured"; catalog browsing unaffected |
| SMTP missing | Recovery/notification UI shows "email not configured"; token never claimed sent |
| Provider timeout / 429 / malformed stream | Bounded retries with backoff+jitter; run fails with friendly explanation or degrades per policy; tokens metered up to failure point |
| Worker crash mid-run | Checkpoint resume, or clean `failed` + hold released (R-092, chaos-tested) |
| Sandbox hang / resource exhaustion | cgroup/time limits kill it; run → `failed` with explanation; holds released |
| DB unavailable | API returns 503 with stable error envelope; queue backs up; no partial writes (transactions) |
| Queue lag | Runs stay `queued` with visible position; alerts on depth threshold |
| Webhook replay / out-of-order | Signature + replay cache + version guard → idempotent no-op |
| Clock skew | Server-authoritative time; expiry evaluated server-side (R-017) |
| Disk full (uploads/evidence) | Write fails loudly; no silent truncation; run/ uploads report error with retry guidance |
| Offline client | Banner + failed actions surface errors; no false success (R-184) |
| Partial provider outage (multi-provider) | Gateway routes to healthy tier or fails honestly; never fake a fallback result |

## 6. Trust boundaries (summary; full treatment in `06-threat-model.md`)

1. **Untrusted input everywhere** — user text, agent output, tool output, web content, package archives, webhooks.
2. **Tenant boundary** — enforced twice: service layer + Postgres RLS (R-010).
3. **Sandbox boundary** — agent code only ever executes in WSL2 sandbox processes with no ambient credentials (ADR-0004).
4. **Egress boundary** — sandbox has no direct network; policy proxy is the only path.
5. **Operator boundary** — admin CLI is host-trusted but fully audited; no network listener.
6. **Secret boundary** — vault envelope encryption; keys from env only; redaction in logs/transcripts.

## 7. Consistency, transactions, idempotency rules

- Multi-row writes use DB transactions; cross-service effects use the transactional outbox (jobs in pg-boss written in the same transaction as state).
- Every mutation endpoint accepts/derives an idempotency key; duplicates return the original result (R-129).
- Derived data (aggregates, search index, stats) is recomputed by documented jobs from source rows — never hand-written.
- Append-only: ledger entries, audit events, run steps (corrections are new rows).
