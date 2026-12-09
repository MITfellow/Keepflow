# 02 — Agent SDK / Runtime v2 architecture

- **Status:** Milestone 0 specification (proposed; decision-grade draft, not yet accepted — architectural choices needing an ADR are listed in §12)
- **Date:** 2026-12-09
- **Owner:** AgentStore platform
- **Binding inputs:** `docs/sdk/README.md` (canonical names, inherited decisions, honest-guarantee posture); owner-supplied Agent SDK Master Build Prompt §§5, 20.2, 20.3; `docs/portal/02-architecture.md` (existing platform architecture — Runtime v2 **layers onto it, it does not fork it**); ADR-0008 (run source vocabulary), ADR-0009 (money), ADR-0010 (org tenancy), ADR-0004 (WSL2 sandbox)
- **Companions:** `03-protocol.md` (ARP normative spec), `04-semantics.md` (durable execution model, state machine detail), `05-api-design.md` (Layer 0–3 surface), `06-security-model.md` (threat model, sandbox profiles), `07-test-strategy.md` (conformance/crash-fuzz), `09-patterns-cookbook.md` (Layers 2–3)

> **How to read this document.** §1 records the verified baseline and the layering rule. §§2–4 are the C4 views (context, containers, runtime-host components). §5 is repo topology. §6 is the strict layered SDK architecture. §7 is the §5.4 integration map (all 11 links). §8 is tenancy partitioning. §9 is the migration path from today's runtime. §§10–11 cover scale/SLO targets and local-dev deployment shape. §12 lists deferred ADR decisions. Claims are labelled **Verified** (observed in repo today), **Proposed** (this spec's target design), or **Unknown** (needs a decision or measurement).

---

## 1. Baseline and the layering rule

### 1.1 Verified baseline (today, do not re-litigate)

| Area | Verified current state |
|---|---|
| Monorepo | pnpm workspaces, TypeScript `strict`, Node 22.x pinned. Apps: `apps/web` (Next storefront), `apps/api` (Fastify), `apps/developer`, `apps/review`, `apps/marketing`, `apps/docs`. Packages today: **`packages/contracts`** and **`packages/ui` only** (directory listing, 2026-12-09). No `services/` directory exists yet. |
| API | `apps/api` is a **modular monolith** (portal §4, ADR-0002 posture): sibling modules `catalog/`, `kernel/`, `gateway/`, `runtime/`, `billing/`, `search/`, `reviews/`, `evals/`, `teams/`, `workspace/`, `orgs/`, `routes/`, `cli/`. Storefront API under `/v1`; portal adds `/dev/v1` behind `DevGateway` (portal §7.6). |
| Kernel | Pure policy engine `apps/api/src/kernel/policy.ts` (`decide()`: kill-switch → deny-by-default → frozen-grant → injection flags → always-approve/high-risk → spend cap → approval mode → allow) + `kernel/service.ts` (`evaluateForWorkspace`, grants CRUD, lazy-expiring approvals, audited). |
| Tool gateway | `apps/api/src/gateway/` (`service.ts` `executeTool`, `vault.ts` AES-256-GCM envelopes, `egress.ts` SSRF guard, `redact.ts`, `registry.ts`). Every tool call kernel-checked, vault credentials server-side only, results redacted. |
| Model provider | `apps/api/src/runtime/provider.ts`: `ModelProvider` interface, deterministic-fake when no key, OpenAI-compatible HTTP adapter (`AbortSignal.timeout(30_000)`, usage-metered integer cost) when configured. There is no separate `gateway/model` module today — this file **is** the model gateway integration point. |
| Runtime (today) | `apps/api/src/runtime/`: `service.ts` lifecycle executor (declarative runs in-process, bounded steps/wall-time, append-only `run_events`, approval pause/resume, stop), `lifecycle.ts` 8-state machine (`queued, starting, running, waiting_approval, completed, failed, stopped, expired`), `sandbox.ts` WSL2 runner for code agents (privilege-drop to `nobody`, mount/PID/network namespaces, scrubbed env, hard timeout, capped output, per-run temp dir always removed; documented "protocol v1 (subset of ARP)" — `./input.json` in, stdout JSON frames out; fails honestly `sandbox_unavailable`), `provider.ts` (above). Portal §1 confirms: code agents run **only** in the WSL2 sandbox; package code never executes in the API process. |
| Billing | Double-entry ledger `apps/api/src/billing/ledger.ts` (`holdCredits`/`captureHold`/`releaseHold`, integer minor units) + `service.ts` (topups, subscriptions, HMAC webhooks with replay dedupe, reconciliation). **Test-mode only** today (ADR-0009 governs the ledger boundary). |
| Catalog | Sole writer is the Release orchestrator in `apps/api` (portal §5); admin CLI is its client. Immutable published versions. |
| Evals | `apps/api/src/evals/service.ts`: `runEvalSuite`, `computeRunStats`, trust score (null <10 samples). Admin-gated today; portal §8.7 split-ownership model is proposed. |
| Audit | `apps/api/src/audit.ts`: append-only hash-chained `audit_events`, `hash = sha256(prev_hash ‖ canonical(event))`, safe summaries only, never payloads/secrets. Export exists; a verify function does **not** exist today (portal §8.10b). |
| Tenancy | Workspace is the consumer tenant; **no RLS policies exist in migrations 0000–0016** (verified, portal §1/§8.1). ADR-0010 + portal §8.1: organizations layer **beside** workspaces; migration 0017 (proposed) adds workspace + org RLS policies in one tested pass with per-request GUCs `app.workspace_id` / `app.org_id`. |

### 1.2 The layering rule (binding)

Runtime v2 is a **new execution substrate behind the existing platform boundaries**, not a parallel platform:

1. **Nothing forks.** Kernel stays the only policy authority; tool/model gateways stay the only egress to tools/models; billing ledger stays the only money writer; Release orchestrator stays the only catalog writer; audit chain stays the only audit record. Runtime v2 *calls* these through the ports in §7 — it never reimplements, bypasses, or caches-around them.
2. **`apps/api` stays a modular monolith for platform services** (portal §4 rationale retained): splitting kernel/gateways/billing/catalog into network services before measured need adds failure modes without buying anything. Module boundaries are drawn so they *can* be extracted later (§12 records extraction triggers).
3. **The one genuinely new deployable boundary is `services/runtime-host`** (§3): durable execution + sandbox hosting is a different scaling/failure domain from request/response API serving (long-lived parked runs, lease ownership, sandbox process pools), and today that work already runs out-of-process-shaped (WSL2 sandbox subprocesses) inside `apps/api`. Everything else in Runtime v2 starts as a module *inside* runtime-host behind a port, extracted to its own service only on a recorded trigger (§12).
4. **Agents run only in the sandbox** (FABLE §8, ADR-0004): no code path — SDK, emulator, inspector, eval — executes agent package code outside the sandbox boundary. WSL2 is today's profile; gVisor/Firecracker are target profiles behind the same ARP boundary (README; protocol must not depend on sandbox technology; detail in `06-security-model.md`).
5. **The SDK never grants authority** (§6): a `run_id`, a handle, or a protocol message is a *reference*, never a capability. Every effect re-enters through kernel + gateways, server-side, every time.

---

## 2. C4 Level 1 — System context

```mermaid
flowchart LR
    subgraph Actors["Actors"]
        DEV["Developer / publisher<br/>(org member, CI)"]
        CON["Storefront user<br/>(workspace member)"]
        REV["Reviewer / operator<br/>(internal staff)"]
        ORG["Publisher org<br/>(CI system, scheduled triggers)"]
    end

    subgraph AA["AgentStore platform (this system)"]
        WEB["apps/web<br/>storefront + S-UI Run Console"]
        HUB["apps/developer<br/>SDK Hub: inspector + profiler"]
        API["apps/api<br/>/v1 + /dev/v1 · kernel · gateways<br/>billing · catalog (modular monolith)"]
        RH["services/runtime-host<br/>Runtime v2: coordinator, sticky cache,<br/>sandbox pool, timer/signal router"]
        STORE[("history-store · memory<br/>artifacts · audit chain<br/>ledger · catalog (PostgreSQL)")]
    end

    subgraph Ext["External systems"]
        TOOLS["Tool servers<br/>(first-party + publisher MCP/HTTPS endpoints)"]
        MODELS["Model providers<br/>(OpenAI-compatible HTTP)"]
        PAY["Payment provider adapter<br/>(test-mode today)"]
        IDP["Identity provider<br/>(first-party session today;<br/>SSO/OIDC per portal §8.1b)"]
    end

    DEV -->|"HTTPS /dev/v1, CLI/SDK (|local| ARP emulator)"| HUB
    DEV -->|"runs, tests, evals (org tenant)"| API
    CON -->|"browse, install, run, approve<br/>(workspace tenant)"| WEB
    WEB -->|"run create/cancel, approvals,<br/>live run view"| API
    REV -->|"review runs, decisions<br/>(internal network)"| API
    ORG -->|"scheduled / CI-triggered runs"| API
    API -->|"enqueue · lease · signal · cancel (ARP host side)"| RH
    RH -->|"agent.call + step effects<br/>via gateways only"| API
    RH --> STORE
    API --> STORE
    API -->|"kernel-checked tool calls"| TOOLS
    API -->|"metered model calls"| MODELS
    API <-->|"signed webhooks"| PAY
    WEB --> IDP
    HUB --> IDP
    API --> IDP
```

**Caption — invariant protected:** *No actor and no component reaches tool servers, model providers, ledger, or catalog except through `apps/api`'s kernel/gateways/billing/catalog boundaries; runtime-host speaks effects only through those same boundaries, and agent code never appears in this diagram at all — it exists only inside the sandbox pool within runtime-host.*

| Actor | Authenticates as | May do | May never do |
|---|---|---|---|
| Developer / publisher | Org session / SSO-OIDC, or scoped token / CI OIDC (`runs:execute` scope, portal §8.1c) | Author agents with the SDK, run/test/eval them (org tenant), inspect own runs in SDK Hub | Reach another org's history/memory/artifacts; self-approve releases; hold provider/tool credentials |
| Storefront user | Workspace session (existing `apps/web`) | Install pinned versions, run (`production` source), approve waits, watch the S-UI Run Console | Reach `/dev/v1`, SDK Hub, or other workspaces' runs |
| Reviewer / operator | SSO + hardware key, internal network (portal §7.2) | Reviewer-source runs, publish/suspend decisions via Review Console | Act from public internet; self-approve own packages |
| CI / scheduled trigger | OIDC trusted publishing or scoped token bound to its org | Enqueue test/eval/scheduled runs against its budget account | Spend beyond its budget; read finance/other tenants |

**Reading notes.** External tool servers and model providers are *untrusted*: tool output is data (tainted, redacted, kernel-relevant — `06`), model output is untrusted text redacted before storage (today's `runtime/service.ts` posture, retained). The payment adapter is test-mode today; Runtime v2 adds no money surface of its own (§7, link 4).

---

## 3. C4 Level 2 — Containers

```mermaid
flowchart TB
    subgraph Browser["Browser tiers (Next.js, no DB access, no sandbox access)"]
        WEB["apps/web<br/>storefront + S-UI Run Console<br/>(@agentstore/agent-ui + packages/ui)"]
        HUB["apps/developer<br/>SDK Hub: run inspector<br/>+ profiler (+ portal docs)"]
        REV["apps/review<br/>Review Console (existing portal plan)<br/>INTERNAL NETWORK ONLY"]
    end

    subgraph ApiTier["apps/api — Fastify modular monolith (existing; modules stay in-process)"]
        DEVGW["DevGateway /dev/v1 + /v1 routes<br/>authN/Z · Zod · rate limits"]
        KERN["kernel module<br/>policy.ts decide() + approvals/grants"]
        TG["tool gateway module<br/>executeTool · vault · egress · redact"]
        MG["model gateway module<br/>runtime/provider.ts ModelProvider<br/>tiers · metering · timeouts"]
        BILL["billing module<br/>ledger holds/captures · reconcile"]
        CAT["catalog + Release orchestrator<br/>(sole catalog writer, portal §5)"]
        EV["evals module<br/>runEvalSuite · run stats"]
        AUD["audit module<br/>hash-chained audit_events"]
        NOTIF["notifications<br/>(outbox consumer sink, portal §9)"]
    end

    subgraph RhTier["services/runtime-host — Runtime v2 host (NEW deployable, §3.1)"]
        COORD["Execution Coordinator<br/>partition ownership + leases"]
        STICKY["Sticky Worker Cache<br/>(in-process, bounded)"]
        POOL["Sandbox Pool<br/>warm injection (WSL2 today)"]
        HIST["history-store module<br/>(port-first, §3.1)"]
        TIMER["timer-scheduler module"]
        SIG["signal / HITL router module"]
        MEM["memory service module"]
        ART["artifacts service module"]
    end

    subgraph Data["Data (one PostgreSQL today; ports allow extraction)"]
        PG[("PostgreSQL<br/>runs · history · audit · ledger<br/>catalog · outbox (portal §9)")]
        OBJ[("Object storage<br/>agent packages · artifacts · exports")]
    end

    WEB -->|"HTTPS /v1"| DEVGW
    HUB -->|"HTTPS /dev/v1 (BFF)"| DEVGW
    REV -->|"internal HTTPS"| DEVGW
    DEVGW --> KERN & BILL & CAT & EV & AUD & NOTIF
    KERN --> TG
    TG -->|"kernel-checked, vaulted"| EXTTOOLS["Tool servers (external)"]
    MG -->|"metered, timed out"| EXTMODELS["Model providers (external)"]
    DEVGW -->|"enqueue / signal / cancel<br/>(run API, tenant-scoped)"| COORD
    COORD --> HIST & TIMER & SIG
    COORD --> STICKY
    STICKY -->|"warm session resume"| POOL
    POOL -->|"ARP session (host side);<br/>agent code in sandbox only"| AGENT["Agent process<br/>(inside sandbox)"]
    HIST --> PG
    TIMER --> PG
    MEM --> PG
    ART --> OBJ
    BILL --> PG
    CAT --> PG
    CAT --> OBJ
    AUD --> PG
    SIG -->|"approval prompts / wakeups<br/>via apps/api notifications"| NOTIF
```

**Caption — invariant protected:** *Effects flow one way through authority: agent → (ARP) → runtime-host → kernel/gateways → outside world; money and catalog writes flow only through billing/catalog modules in `apps/api`; the browser tiers hold no credentials and touch no data tier directly.*

### 3.1 Container responsibilities and the service-vs-module decision

| Container | Type | Repo location | Responsibility | Explicit non-responsibility |
|---|---|---|---|---|
| `apps/web` + **S-UI Run Console** | Next.js app (existing); Run Console is a new surface inside it | `apps/web`; UI kit `@agentstore/agent-ui` in `packages/agent-ui`, primitives from `packages/ui` only (README) | Storefront; per-run live view: step timeline, waits (approval/input), signals, artifacts, cancel; plain-language trust copy | No execution, no direct runtime-host connection (all via `/v1`), no catalog writes |
| `apps/developer` **SDK Hub** | Next.js app (portal app, exists) | `apps/developer` | Inspector (per-run history projection, step/effect log) + profiler (timing, cache/replay/eval views) for own-org runs; emulator launch | Never executes agents; never reads history tables directly — BFF over `/dev/v1` (org-scoped) |
| `apps/api` **kernel** | **In-process module** (existing) | `apps/api/src/kernel/` | Sole policy authority: `decide()`, grants, approvals with expiry, kill switch | Never executes tools/models itself |
| `apps/api` **tool gateway** | **In-process module** (existing) | `apps/api/src/gateway/` | Kernel-checked `executeTool`, vault credentials, SSRF egress guard, redaction | Never trusts agent-supplied URLs/credentials |
| `apps/api` **model gateway** | **In-process module** (existing) | `apps/api/src/runtime/provider.ts` behind the gateway port (§7 link 3) | Tiered model calls, timeouts, usage → minor-unit metering to the run's source budget | Never lets agents hold provider keys; no silent tier downgrade |
| `apps/api` **billing** | **In-process module** (existing) | `apps/api/src/billing/` | Ledger holds/capture/release, reconciliation; `agent.call` revenue attribution (§7 link 10) | Test-mode only until live keys + owner approval (portal §11) |
| `apps/api` **catalog** | **In-process module** (existing + portal Release orchestrator) | `apps/api/src/catalog/` (+ `release/`, portal §7.6) | Sole catalog writer; pinned-version resolution for run creation | No execution |
| `apps/api` **evals** | **In-process module** (existing) + workers | `apps/api/src/evals/` | Suites, gating baselines (portal §8.7 split ownership) | LLM judge advisory-only until calibration gate |
| `apps/api` **audit** | **In-process module** (existing) | `apps/api/src/audit.ts` | Hash-chained append-only records | No payloads/secrets ever recorded |
| `services/runtime-host` **Execution Coordinator** | **New deployable service** (process) | `services/runtime-host/` | Owns run partitions via leases, drives steps, enforces fencing, applies §10 quotas/backpressure at admission | Never calls tools/models/ledger directly — only via `apps/api` ports (§7) |
| **Sticky Worker Cache** | In-process component of runtime-host | `services/runtime-host/` | Hot in-memory snapshot of quiescent run state for fast resume; eviction → replay (§4.2) | Never a source of truth; never survives as the only copy of anything |
| **Sandbox Pool** | In-process component of runtime-host (host side) | `services/runtime-host/`; wraps/port of `apps/api/src/runtime/sandbox.ts` during migration (§9) | Warm sandbox processes, sanitised injection, ARP session hosting, hard limits | Never runs payload as root; never reuses an unproven-clean sandbox (§4.3) |
| **history-store** | **Module inside runtime-host behind a repository port** (extractable service, §12) | `services/runtime-host/` (port in `packages/contracts`-adjacent host contracts) | Durable append-only per-run history keyed `(tenant_kind, tenant_id, run_id, event_id)` (§8); the replay authority | No tenant-crossing reads; no effect execution |
| **timer-scheduler** | **Module inside runtime-host** | `services/runtime-host/` | Dormant timers (`sleep`/`wait` durations) persisted durably; fires as history events, not in-process timers (§4.4) | Holds no run state beyond timer rows; scale = data problem, not process problem (§10) |
| **signal / HITL router** | **Module inside runtime-host**, fronted by `apps/api` | `services/runtime-host/` + `apps/api` routes | Routes inbound signals (approval decisions, external input, cancels) to parked runs; hands approval *decisions* to kernel (link 5) | Never decides approvals itself; routes only |
| **memory service** | **Module inside runtime-host behind a port** (extractable) | `services/runtime-host/` | Per-run/per-tenant durable memory objects with tenant-scoped keys (§8) | Tenant isolation enforced at the port, not by caller discipline |
| **artifacts service** | **Module inside runtime-host behind a port** (extractable) | `services/runtime-host/` | Content-addressed blobs in object storage, tenant-scoped refs, size caps | No execution of artifact content; no public URLs by default |

**Why runtime-host is a service but its stores start as modules (ADR-deferred split).** The coordinator/sandbox-pool half has a genuinely different failure and scaling domain from `apps/api`: it owns long-lived leases, warm OS processes, and parked runs that outlive any HTTP request — the shape today's out-of-process WSL2 sandbox already forces. History/timer/memory/artifacts, by contrast, are *data-boundary* modules: their correctness is "append durably under the right tenant key with fencing," which a port + PostgreSQL tables satisfy today with zero new infrastructure (the same reasoning as portal §13.1 rejecting a broker). Extracting each into a network service now would add RPC failure modes to the replay path — the one path that must be boring. **Extraction triggers are recorded in §12**; the ports are drawn so extraction is a relocation, not a rewrite. This matches portal §4's modular-monolith rationale extended by exactly one new deployable.

**Repo-topology rationale.** `services/*` (README canonical table) is for deployables that are not Next/Fastify apps; `apps/api` modules stay for platform domain logic already there. Putting coordinator/pool as `apps/api/src/runtime-*` modules in-process was rejected: sandbox process management, lease ownership, and sticky-cache memory bounds (§10) want an independently scalable/restartable process whose crash cannot take the storefront API down — and whose restart cannot lose runs (history is durable, §4.1).

---

## 4. C4 Level 3 — runtime-host components

```mermaid
flowchart TB
    subgraph In["Inbound (via apps/api run API, tenant-scoped)"]
        ENQ["run.create / cancel"]
        SIGIN["signal · approval decision · input"]
    end

    COORD["Execution Coordinator<br/>partition table · lease acquire/renew<br/>fencing epoch per partition"]
    STICKY["Sticky Worker Cache<br/>bounded LRU (bytes + entries)<br/>quiescent snapshots only"]
    POOL["Sandbox Pool<br/>warm processes per profile<br/>inject → handshake → run → scrub/discard"]
    ARP["ARP Session Manager<br/>one session per (run, epoch)<br/>seq + credits + resume offset"]
    HIST["History Store (port)<br/>append-only · (tenant, run, event)<br/>fenced appends"]
    TIMER["Timer Scheduler<br/>durable timer rows → fire events"]
    SIGR["Signal/HITL Router<br/>parked-run wakeup table"]
    FX["Effect Dispatcher (port)<br/>→ apps/api: kernel check → gateway<br/>tool / model / activity calls"]
    MEM["Memory + Artifacts (ports)"]

    ENQ --> COORD
    SIGIN --> SIGR --> COORD
    TIMER -->|"timer.fired history event"| HIST
    COORD -->|"lease + epoch"| HIST
    COORD --> STICKY
    STICKY -->|"hit: resume warm"| POOL
    STICKY -.->|"miss/evicted: replay"| HIST
    HIST -->|"replay to offset"| POOL
    POOL --> ARP
    ARP -->|"step/effect requests"| COORD
    COORD --> FX
    COORD --> MEM
    ARP -->|"history appends (fenced)"| HIST
```

**Caption — invariant protected:** *History is the only source of truth and the lease epoch is the only fencing authority: a worker that lost its lease, a stale sticky entry, or a duplicate ARP session can never append history, fire a timer, or dispatch an effect.*

### 4.1 Coordinator: partition ownership and leases

- **Partitioning (Proposed).** A run belongs to exactly one partition: `partition = hash(tenant_kind, tenant_id, run_id) mod P` for a configured partition count `P`. Partitioning by tenant+run (not run alone) keeps a hot tenant's runs spread while keeping tenant-scoped quota accounting (§10) local to the partitions that tenant occupies.
- **Ownership (Proposed).** Each runtime-host replica acquires a **lease per partition** from the history store (a lease row: `partition, holder_id, epoch, expires_at`, renewed by heartbeat well inside the TTL). Only the lease holder drives runs in that partition: dispatches steps, accepts ARP sessions, fires due effects.
- **Fencing (Proposed).** `epoch` increases monotonically on every lease takeover. Every history append, timer fire, and effect dispatch carries `(partition, epoch)`; the store/dispatcher **rejects stale epochs**. A partitioned or GC-paused ex-holder therefore cannot double-drive a run after a takeover — its writes are refused, and its in-flight sandbox sessions are torn down (§4.4). This is the interplay that makes sticky placement safe to lose (§4.2).
- **Admission (Proposed).** The coordinator checks per-tenant concurrency quota + budget-account state (§10, §7 link 4) before starting a run; beyond quota the run stays `queued` (durable history event) rather than failing — backpressure sheds *new starts*, never correctness events.
- **Kill switch (Verified existing behaviour, retained).** Platform kill switch propagates to coordinators and blocks new step/effect dispatch (portal §11.1: ≤5 s propagation, timing-tested today); in-flight steps finish or fail honestly, never silently continue.

### 4.2 Sticky Worker Cache: eviction → replay

- **What it is (Proposed).** An in-bounds in-memory snapshot (deserialised run state at a history offset) held by the worker that last drove the run, so a wakeup (signal, timer, approval) resumes without full replay. It is a **cache of history**, nothing more.
- **Bounds (Proposed; numbers in §10).** Global byte budget + per-tenant byte/entry caps + idle TTL; entries are admitted only for **quiescent** runs (parked on wait/signal/timer, or between steps) — never for a run with an unacknowledged in-flight effect.
- **Eviction (Proposed).** LRU/idle eviction drops the snapshot only. Correctness is unaffected: resume = replay history from the last durable event (or checkpoint, semantics in `04`) on whatever worker holds the lease. Eviction is therefore an *operator-tunable latency/memory trade*, never a durability event — no run is lost, duplicated, or re-ordered by eviction.
- **Forced eviction under memory pressure (Proposed).** Graceful drain for active entries: stop admitting new steps for that run, await history-append acknowledgements, then drop the entry; the run parks durably and resumes by replay elsewhere. If drain times out, the sandbox session is killed and the step is recorded as failed/retryable per `04` failure semantics — never half-applied.
- **Cross-tenant rule (binding).** Cache keys include `(tenant_kind, tenant_id, run_id)`; a hit for the wrong tenant is structurally impossible, and the §8 isolation suite includes cache-collision negative tests.

### 4.3 Sandbox Pool: warm injection

- **Today (Verified).** `sandbox.ts` spawns throwaway WSL2 processes per run: privilege-dropped payload, namespaces, scrubbed env, per-run temp dir always removed, capped output, hard timeout. There is no warm pool today.
- **Target (Proposed).** A pool of pre-warmed, idle sandbox processes per **sandbox profile** (WSL2 today; gVisor/Firecracker profiles in `06` behind the same port). On assignment the host **injects**: pinned agent bundle (immutable `agent_id+version`, portal §5) + scrubbed per-run environment + capability manifest (what kernel/grants allow — advisory inside; authority stays server-side, §6) + per-run temp workspace.
- **Reuse safety (binding).** A warm process is reused only if the previous run's teardown *proves* cleanliness (temp dir removed, process env scrubbed, no surviving children — PID-namespace property today). Unproven → discard and spawn fresh. Warmth is a latency optimisation; the security invariant ("throwaway or provably clean") outranks it, and pool metrics must never be optimisable by weakening teardown.
- **Isolation (binding).** One agent process per sandbox; no cross-run filesystem, env, or network sharing; egress blocked except via host-mediated ARP effect requests (today: network namespace loopback-only — retained). Pool exhaustion = admission backpressure (§10), never co-tenancy in one sandbox.

### 4.4 ARP session handling

Normative protocol detail is `03-protocol.md`; architecture-level obligations here:

- **One session per `(run_id, epoch)` (Proposed).** The coordinator mints the session at sandbox assignment and binds it to the lease epoch; handshake (`arp/1`, README) carries run id, tenant partition, pinned version, and resume offset. A session whose epoch is stale is refused at handshake and torn down if the lease is lost mid-run.
- **Resume by offset (Proposed).** On worker/sandbox death, a new session resumes from the last **durable history offset acknowledged by the host** — the agent's replay position is never trusted over history (history is authority, §4 caption). Duplicate/out-of-order frames are suppressed by `(event_id, seq)` at the host (idempotency keys per `03`/`04` matrices).
- **Flow control (Proposed, detail in `03`).** Streaming credits bound in-flight frames between agent and host; credit exhaustion parks the agent side, never buffers unboundedly host-side (§10 backpressure).
- **Teardown (binding).** Terminal state, lease loss, sandbox death, or kill switch ⇒ session closed, sandbox scrubbed/discarded (§4.3), history appends the terminal/retryable outcome before any effect acknowledgement is considered complete.

### 4.5 Timer scheduler and signal router (component notes)

- **Timer scheduler (Proposed).** Durable timers are rows `(tenant_kind, tenant_id, run_id, event_id, fire_at, epoch)` — *not* in-process `setTimeout`. The lease-holder for the partition fires due timers by appending `timer.fired` to history (fenced, §4.1), then wakes the run. Dormancy costs a row, not a process (§10 explains why this is the scale lever, and what is owed as evidence).
- **Signal/HITL router (Proposed).** A parked-run wakeup table keyed `(tenant_kind, tenant_id, run_id, wait_id)`. Inbound signals arrive via `apps/api` (authenticated, tenant-scoped, §7 link 5), are validated there, then routed host-side to the lease holder. Approval *decisions* are kernel objects (`apps/api/src/kernel/service.ts` today: lazy-expiring, idempotent decisions); the router only delivers the wakeup — it cannot forge an approval.

---

## 5. Repo topology (prompt §5.1, reconciled with README canonical names)

Status labels: **Existing** (in repo today) · **Planned-portal** (already decided in `docs/portal/02`, not yet built) · **New-M1+** (this build, per README milestone plan). The README canonical name table is normative (single source; `packages/arp-spec` will carry it machine-readably at M1).

| Location | Canonical name | Status | Contents / notes |
|---|---|---|---|
| `packages/contracts` | `@agentstore/contracts` | **Existing** | Zod source of truth (manifest/permissions/run-log). Portal §7.4: adopted as the portal contract package, no rename. Runtime v2 adds ARP-adjacent schemas additively here or in `arp-spec` (decision in `03`). |
| `packages/ui` | `@agentstore/ui` | **Existing** | Shared tokens + primitives (portal §7.3 staged extraction). **Only** source of shared UI primitives (README). |
| `packages/arp-spec` | ARP `arp/1` | New-M1 | Protocol spec + `names.json` (README canonical table, machine-readable) + codegen inputs. |
| `packages/codegen` | `@agentstore/codegen` | New-M1 | Per-language constants/types from `arp-spec`. |
| `packages/sdk-ts` | `@agentstore/agent` | New-M2 | TS SDK Layers 0–3 (§6). Note name reconciliation: portal §7.5 called the TS *client* `@agentstore/sdk`; README canonical name for the agent SDK is `@agentstore/agent` — README wins for M1 codegen; the portal `/dev/v1` client typing may live here or in `contracts`-generated types (open, §12). |
| `packages/sdk-py` | `agentstore-agent` | New-M2 | Python SDK, distribution `agentstore-agent`, import `agentstore_agent`. |
| `packages/sdk-go` | `github.com/agentstore/sdk-go` | New-M2 (proof client) | Go proof-of-portability client. Host is a placeholder (README) — §12. |
| `packages/test-ts` | `@agentstore/test` | New-M2 | TS test harness; **only** home of test doubles (README honest-guarantee posture). |
| `packages/test-py` | `agentstore_test` | New-M2 | Python test harness. |
| `packages/tool-server-ts` / `-py` | `@agentstore/tool-server` / `agentstore-tool-server` | New-M5 | Tool-server authoring kits (§7 link 2). |
| `packages/agent-ui` | `@agentstore/agent-ui` | New-M4 | S-UI kit (Run Console components) built on `packages/ui` primitives only. |
| `packages/lint-ts` / `lint-py` | `@agentstore/lint-ts` / `agentstore-lint-py` | New-M5 | Linters (`06`). |
| `packages/cli` | `agentstore` (`@agentstore/cli`) | **Planned-portal (D7)**, extended here §18.3 | Portal §7.5 already plans `packages/cli`. SDK build extends it (run/test/emulator commands); **one CLI**, not a second one. Operator admin CLI (`apps/api/src/cli/admin.ts`) remains separate (different trust level, portal §7.5). |
| `apps/web` | — | **Existing** | Storefront + new S-UI Run Console surface (§3.1). |
| `apps/developer` | — | **Existing** (portal app) | SDK Hub: inspector + profiler (§3.1), + portal docs. |
| `apps/review` | — | **Existing** (portal app) | Internal-only Review Console (portal §7.2). |
| `apps/api` | — | **Existing** | Modular monolith: kernel, gateways, billing, catalog, evals, audit modules (§3.1). Runtime v2 touches it via ports, migration §9. |
| `services/runtime-host/` | Runtime v2 host | New-M2+ | Coordinator, sticky cache, sandbox pool, ARP session manager (§4). History/timer/memory/artifacts/signal-router start as modules here (§3.1, §12 extraction triggers). Sub-paths per module decided at M2; README lists `history-store, timer-scheduler, memory, artifacts` as modules/services *per 02* — this document is that decision: **modules-first**. |
| `agents/studio-interpreter` | Studio interpreter | New-M6 | Dogfood SDK agent interpreting declarative manifests (§9.3). |
| `agents/reference/`, `agents/flagship/` | — | New-M8 | Reference/flagship agents (README). |

---

## 6. Strict layered architecture (prompt §5.2)

The SDK is four layers over the transport. Higher layers may use **only the public API** of the layer below; nothing may reach around a layer to transport, host internals, or platform authorities.

| Layer | Name | Contents | May depend on | Must never |
|---|---|---|---|---|
| **0** | Transport | ARP framing/envelope/streaming (§`03`): connection, handshake, credits, error envelope | ARP spec (`packages/arp-spec`) only | Know about tenants, kernel, tools, or money |
| **1** | Primitives | Language-neutral durable primitives (§`05`): activity/step, timer/sleep, signal/wait, saga, deterministic replay hooks — each with typed errors | Layer 0 public API | Name a tool, a model, a scope, or a currency |
| **2** | Patterns | Composable patterns (§`09`): approval-gated effect, budgeted model call, fan-out with structured concurrency, `continueAsNew` grooming… | Layer 1 public API | Call gateways/kernel directly; embed policy |
| **3** | Batteries / hybrid | Batteries-included templates + hybrid declarative/code mode (§`09`, §9.3): Studio interpreter, flagship compositions | Layer 2 (and 1) public API | Bypass Layer 2 patterns to hand-roll effects |

**Dependency rules (binding):**

1. **Downward-only, public-API-only.** Layer *n* imports Layer *n−1*'s published surface; no upward imports, no sibling-layer reach-around, no transport internals. Enforced by package boundaries + lint/import rules per language (`packages/lint-ts`, `lint-py`; Go proof client by review). A Layer-2 pattern that needs a new primitive proposes it *downward* into Layer 1 — this is the layering ratchet.
2. **The SDK never grants authority.** No layer issues, widens, or asserts a grant, scope, approval, budget, or credential. SDK values that *look* like authority (capability manifests injected into the sandbox, §4.3) are advisory copies; the kernel re-derives every decision server-side per effect (§7 links 1–2). Removing the SDK entirely must not weaken any platform check, and a hostile SDK/agent must gain nothing beyond what kernel+gateways would allow a raw tool request.
3. **Test doubles are not a layer.** `@agentstore/test`/`agentstore_test` (§5) may fake Layer 0/1 for tests; production paths never import them and never fabricate outputs (README honest-guarantee posture). The local emulator (§11) is built on the same rule.
4. **Determinism surface is Layer 1's contract.** Primitives that run under replay (`04`) expose their nondeterminism (clock, randomness, I/O) only through recorded history events — layers above consume the recorded values, never the live environment. (Semantics normative in `04`; architecture obligation stated here so §7 links can rely on it.)

**Caption — invariant protected:** *Authority lives in exactly one place (kernel/gateways/ledger, server-side in `apps/api`) and determinism lives in exactly one place (recorded history); the layered SDK can neither mint authority nor smuggle nondeterminism past replay, no matter which layer an agent author uses.*

---

## 7. Integration map (prompt §5.4 — all 11 links)

Runtime v2 connects to the existing platform at exactly these links. "Initiator" = the side that starts the exchange. Failure contracts are fail-closed throughout: **no silent success, no unmetered effect, no unaudited mutation** (portal §2 invariants retained). Effect idempotency keys are `(tenant_kind, tenant_id, run_id, event_id)` plus the per-link keys below; ordering is per-run history order (`04`), cross-run ordering is never promised.

| # | Link | Initiator | Data exchanged | Failure contract (downstream outage/timeout) | Idempotency / ordering |
|---|---|---|---|---|---|
| 1 | **Kernel (policy)** | Runtime-host effect dispatcher, per effect request | Effect intent `{scope, resourcePattern, risk, costMinor?, injectionFlagCount}` + tenant/run/step ids → decision `{allow‖deny‖needs_approval, code, reasons, matchedGrantId}` (today: `policy.ts` `decide()` via `kernel/service.ts` `evaluateForWorkspace`) | Kernel unreachable/timeout ⇒ **deny** (fail-closed, today’s precedence rule 1–2 extended to infra failure): effect not dispatched, run parks retryable or fails with `policy_unavailable`; never "allow tentatively". Kill switch on ⇒ deny everywhere (§4.1) | Pure decision = deterministic per input; dispatch carries idempotency key so a retried request after timeout cannot double-apply a grant-consuming effect. Decisions recorded as history events in run order |
| 2 | **Tool gateway** | Runtime-host (on behalf of agent step, post-kernel-allow) | Tool slug + args (size-capped, redacted) + idempotency key + tenant/run/step ids → result envelope (redacted; error codes stable) via `gateway/service.ts` `executeTool` (vault creds, egress guard server-side) | Gateway/tool timeout ⇒ bounded retries w/ backoff+jitter **only when the tool honors the idempotency key**; otherwise at-least-once is stated plainly to the run log/user (README posture) and the step fails retryable — never silently re-executed blind. Egress/SSRF block ⇒ denied + audited (existing) | Gateway dedupes on idempotency key where the downstream tool supports it; host records dispatch+outcome as two history events so crash-between ⇒ detectably-unknown box (§`04`), reconciled by key query, never assumed-applied |
| 3 | **Model gateway** | Runtime-host (budgeted model-call pattern, Layer 2) | `{system, task/input refs, tier}` + tenant/run/step ids + budget account → `{text, usage, costMinor, providerKind}` (today: `provider.ts`; honest `not_configured`/fake states retained) | Provider timeout/429/malformed ⇒ bounded retries w/ backoff; exhaustion ⇒ run step fails with plain-language reason, metered-to-failure tokens charged to source budget, **no silent tier downgrade** (existing posture). No key configured ⇒ deterministic-fake labelled `providerKind`, never presented as real | Usage events keyed `(run_id, event_id)`; a retried call that re-bills must carry the same key so metering dedupes. Token spend is not rolled back by replay — replay reads recorded completions (§6 rule 4) |
| 4 | **Billing / metering (incl. $0-wait states)** | Runtime-host → billing module (metered events); billing → host (hold verdicts) | At run create: budget-account hold check per `run.source` (portal §8.5). Per metered step: `{run, step, kind: tool‖model‖agent.call, costMinor}`. **$0-wait rule (Proposed): `sleeping`/`waiting_*`/`paused` states emit state events only — zero metering, holds not drawn down while parked**; on resume the next metered step re-checks balance first | Billing down at create ⇒ run creation refused `503` (no unmetered run starts). Billing down mid-run ⇒ effect dispatch pauses (fail-closed like link 1) until metering recovers; parked-by-billing is a visible run state, not a silent queue. Hold capture failure ⇒ reconciliation-visible, never absorbed silently | Ledger writes are append-only `postTransaction` with ids from `(run_id, event_id)`; capture/release keyed by hold id (existing `ledger.ts` discipline). Waits accrue nothing, so resume-after-long-park cannot surprise-bill — the billable surface is exactly the executed-step set |
| 5 | **Approvals / notifications** | Human (approval) via `apps/api`; runtime-host requests via link 1 `needs_approval` | Approval request `{tenant, run, step, scope/risk plain-language summary, costMinor?}` → decision `{approve‖deny, actor, expiresAt}` (kernel approvals, lazy-expire, existing) → signal-router wakeup (§4.5). Notifications: in-app sink = existing direct-insert table as outbox *consumer* (portal §9); email adapter honest `not_configured` when absent | Notification sink down ⇒ run stays parked `waiting_input(wait_kind=approval)`; approval object itself persists in kernel (not in the notification), a human can still decide from Run Console (§11 surfaces), expiry ⇒ deny-by-default on resume check (existing lazy-expire). Router down ⇒ decisions queue durably in `apps/api`/outbox, delivered at-least-once on recovery | Approval decisions idempotent (existing kernel behaviour: second decision on same approval is a no-op/conflict, never double-resume). Wakeup keyed `(run_id, wait_id, decision_id)`; duplicate wakeups deduped by history append check |
| 6 | **Audit log (signed records)** | Runtime-host + `apps/api` modules (both append) | Safe-summary records `{actor, action, target, tenant, run/step refs, result}` — **never payloads, secrets, prompts, or tool args** (existing `recordAudit` rule). Target: hash-chained records (today) **plus signed chain heads** — signing key story reuses publisher/KMS custody (portal §5/§7.5), never server-held env keys (README); field-level design in `06`/ADR (§12) | Audit write failure inside an `apps/api` transaction ⇒ transaction rolls back (existing: a mutation that cannot be audited does not happen). Across the host boundary: effect acknowledgement waits for audit append (outbox-backed); audit outage ⇒ effects pause fail-closed, runs park visibly — audit is never best-effort-skipped | Chain order = append order per global chain (existing); host records carry `(run_id, event_id)` inside the safe summary for joinability without payload leakage. Replay does not re-audit: replayed steps are reads of history, new audit rows only for new real-world effects/decisions |
| 7 | **S-UI Run Console** (`apps/web`) | Storefront user via `/v1` | Run projection: state, step timeline (plain-language), waits + approve/deny actions (link 5), cancel, artifacts list, cost-so-far (minor units, test-mode chip per portal §11.2) — all read from history/audit projections, **no direct host connection** | Host/API lag ⇒ console shows last durable state + "updating" honesty, never optimistic fake progress. Host down ⇒ runs continue/park durably; console shows unavailable-for-live-view, history intact on recovery. Write actions (cancel/approve) go through `apps/api` authz+CSRF (existing) and fail with plain errors, input preserved | Console writes are commands with idempotency keys (cancel/approve safe to double-click/double-send — server dedupes). Reads are eventually-consistent projections; the authoritative order is history `seq`/`event_id`, stated on the surface |
| 8 | **Portal inspector / profiler** (`apps/developer` SDK Hub) | Developer (org tenant) via `/dev/v1` BFF | Inspector: per-run history projection (steps, waits, effects, injections flags), replay position, cache hit/evict + sandbox profile metadata. Profiler: step timings, timer/signal latencies, replay-vs-sticky resume counts, eval linkage — **own-org runs only**, k-suppression where aggregates (portal §10) | Profiler/inspector data is derived: gaps/outage ⇒ "not available yet" states, never fabricated metrics (existing honest-empty pattern). Inspector never offers "re-run effect" actions — rerun = new run (new `run_id`), so debugging cannot double-apply effects | Reads keyed by `(tenant, run_id)`; profiler aggregates idempotent on `event_id` windows (portal §10.2 recompute rule). Cross-org inspector request ⇒ `404` (no existence leak, §8) |
| 9 | **Eval harness** | Scheduler/platform baselines + publisher (portal §8.7 split ownership) | Eval run = ordinary run with `run.source=eval` (§8 tenant mapping) against pinned version + suite version; results → `eval_results` with reproducibility flag; badges read records only (existing trust rules) | Eval infra down ⇒ scores absent ("Not evaluated yet"), badges absent — never inferred. Flaky suite ⇒ flagged, excluded from gating/badges until clean re-run (portal §8.7). Mandatory baselines uneditable by publishers (`403`) — host has no privileged eval backdoor | Eval runs idempotent on `(suite_version, agent_version, run_id)`; result rows append-only. Replay determinism exercised here first: same history ⇒ same step outcomes under deterministic provider (link 3) |
| 10 | **Catalog + revenue ledger (`agent.call`)** | Runtime-host emits `agent.call` at run acceptance; billing/catalog consume | `agent.call {agent_id, pinned version_id, tenant, run.source, run_id, event_id, costMinor}` → catalog/run-stats attribution + revenue-share accrual computed server-side from captures (portal §8.8a; ADR-0009 money boundary). Catalog supplies the pinned version the host injects (§4.3) — host never resolves "latest" | Catalog down at create ⇒ run refused (no unpinned runs, ever). Ledger attribution down ⇒ `agent.call` events queue in outbox (portal §9) and apply at-least-once on recovery; call itself was metered at link 4, attribution lag is visible, payable shows reconciliation-pending (existing §8.8a posture) | `agent.call` deduped on `(run_id, event_id)` at every consumer; revenue accrual idempotent per capture id. Ordering vs link-4 metering: same outbox transaction where in `apps/api`; host-emitted events carry the key so cross-process races dedupe, not double-count |
| 11 | **Privacy / lifecycle** | Tenant actors + platform lifecycle jobs (via `apps/api`) | Data-practices manifest (§`packages/contracts`) governs collection; retention/deletion/export commands scoped `(tenant_kind, tenant_id)`; analytics pseudonymisation `HMAC(workspace_id, per-publisher salt)` (portal §10.1) for any aggregate leaving the tenant boundary; redaction at gateway + before history storage (existing) | Deletion job failure ⇒ tombstone-first: data marked deleted (invisible to reads immediately), physical purge async + retryable; partial purge is reported, never claimed complete. Export failure ⇒ honest error, no partial file presented as full. Legal-hold/backup tension is **Unknown** (§12) — no retention promise made until decided | Lifecycle commands idempotent (repeat delete = already-deleted no-op). Pseudonymised analytics keyed `event_id` like portal §9/§10; raw workspace ids never enter OLAP/history-store analytics projections |

**Caption — invariant protected:** *Every link is fail-closed and keyed: a downstream outage anywhere degrades to deny/park/queue in the open — never to silent proceed, double-apply, or unmetered effect — and every retry carries the same idempotency key so recovery dedupes instead of duplicating.*

---

## 8. Tenancy partitioning (ADR-0010 continuation)

ADR-0010 (accepted): organizations are a new tenant layer **beside** workspaces; workspaces remain the consumer tenant; **no dual-read fallback** — an org check is never satisfied by a workspace check, nor vice versa. Runtime v2 partitions runs the same way (README inherited decision):

Tenant follows the **initiating actor** (ADR-0013); `run.source` records purpose only:

| Initiating actor | Tenant kind | Tenant id |
|---|---|---|
| Consumer session (workspace member) | `workspace` | `workspace_id` |
| Org-member session (publisher portal / Dev Console / CLI) | `organization` | `organization_id` |
| Internal reviewer executing a publisher agent | `organization` | the **agent publisher's** `organization_id` (actor_user_id recorded; internal roles are not org roles) |
| Local emulator (no credentials/network) | `local` | emulator-local id in local state dir; histories never ingested as platform history (attach sanitized bundles as artifacts; platform proof requires org-bound re-run) |

Platform-owned baseline evals run under the evaluating staff context or the evaluated publisher org (`run.source=eval` records purpose). Listing Preview (portal D2) mints no run; D12 preview-channel tester runs partition by the tester. No synthetic platform/reviewer organizations exist.

**History key (binding).** Every history, timer, memory, artifact-ref, and audit-join record is keyed:

```text
(tenant_kind, tenant_id, run_id, event_id)     -- event_id unique within run; run_id unique within tenant
```

README states the shorthand `(tenant_kind, tenant_id, run_id)`; the full primary key above adds `event_id` (the unit of append/ordering/replay). `continueAsNew` segment chains additionally carry an indexed `chain_id` (same tenant) for cross-segment console reads — segments have distinct `run_id`s (04 §8.2). Tenant kind is part of the key, never inferred from the id alone — a workspace id and an org id are different namespaces even if a future merger links them (ADR-0010 revisit trigger).

**RLS GUC continuation (0017/0018 landed 2026-12-09, lax-default).** Migrations 0017–0018 enable org/workspace RLS policies that bind only when `app.org_id`/`app.workspace_id` GUCs are set (service checks remain authoritative until legacy paths set GUCs). Runtime-host continues the pattern: every transaction sets both GUCs from the **server-resolved** tenant (`app.workspace_id`, `app.org_id` — exactly one non-null per operation, matching `tenant_kind`), set by the host/`apps/api` after auth, never from client input. History/timer/memory tables get equivalent policies keyed on `(tenant_kind, tenant_id)`; service-layer checks remain the first line, RLS the second (portal §2 invariant 5). Partitioning enforcement is labelled honestly per path: service checks everywhere today; RLS binds on paths that set GUCs — no document may claim RLS enforcement on a path until it sets GUCs and its cross-tenant suite passes (ADR-0010 §3 exit gate).

**Cross-tenant isolation suite obligation (binding).** Every runtime read/write path ships negative tests proving denial: history read/append, sticky-cache hit (§4.2), sandbox injection with another tenant's bundle, timer fire delivery, signal routing, memory/artifact access, inspector/profiler reads (link 8), eval result reads, and lifecycle ops (link 11). Cross-tenant id ⇒ `404` (existing no-existence-leak convention), never `403`-with-metadata. The suite is a milestone exit gate per surface (ADR-0010 §3), not a final-phase audit.

**Caption — invariant protected:** *Tenant is the first component of every key and every check; there is no code path — cache, pool, timer, profiler, or replay — where a run can be driven, read, or resumed under the wrong tenant, and no fallback ever lets one tenant kind stand in for the other.*

---

## 9. Existing-runtime migration path (no flag-day)

Principle: **additive at every step, each step independently shippable and reversible** (same posture as ADR-0010's staged migration). At every phase the storefront keeps working through `/v1`; declarative agents keep working (§9.3); the old executor remains the fallback until parity evidence (§9.4) says otherwise.

### 9.1 Phases

| Phase | Change | Reversible how |
|---|---|---|
| **P0 — Stabilise seams (today)** | Current `runtime/service.ts` executor + `sandbox.ts` WSL2 runner unchanged externally. Introduce host ports (history append/read, sandbox spawn, effect dispatch) *inside* `apps/api/src/runtime/` so the executor gains seams without behaviour change. `run_status` stays the 8-state enum | Ports are internal; drop them, behaviour identical |
| **P1 — Host extraction** | Coordinator + sandbox pool move to `services/runtime-host` as a new deployable; `sandbox.ts` logic is ported behind the pool port (§4.3 safety properties preserved verbatim: privilege-drop, namespaces, scrubbed env, per-run temp, caps, timeouts). `apps/api` calls the host over the run API (§7). Code agents are the first workload moved (they already ran out-of-process) | Host is additive: route code-agent runs back to in-API `runInWslSandbox` behind the same API |
| **P2 — Durable history + timers** | History-store module (§3.1) takes over `run_events` appends (same PostgreSQL; key extended per §8); timer-scheduler + signal router land; sticky cache starts empty/replay-only and warms as an optimisation. Declarative executor re-hosted as a *client* of these modules (its steps become history events) | History table is additive columns/keys; old append path retained until dual-read verification passes |
| **P3 — State-machine extension** | Additive `run_status` migration (§9.2); `waiting_input` canonical for new waits with legacy alias window. Runtime v2 run machine (full spec `04`) becomes authoritative for SDK runs; declarative runs map onto it | Enum additions are additive; alias window allows rolling back readers (see §9.2) |
| **P4 — Studio interpreter dogfood** | `agents/studio-interpreter` (an SDK agent) interprets declarative manifests (§9.3); parity suite vs old executor gates cutover of declarative traffic | Old executor stays deployed behind the run API until parity + soak evidence; cutover is a config/traffic switch, not a rewrite |

### 9.2 `run_status` extension mapping

Verified today (`lifecycle.ts`): `queued, starting, running, waiting_approval, completed, failed, stopped, expired` (terminal: `completed, failed, stopped, expired`). README's inherited decision: extend **additively** with `sleeping, waiting_signal, waiting_input, paused, continued_as_new, cancelling, completing, timed_out`.

| Decision / mapping | Rule |
|---|---|
| **Additive migration only** | New enum values added by migration; no value renamed or removed in the DB (PostgreSQL enum hygiene + reversible down-migration while new values unused). `lifecycle.ts` `ALLOWED_RUN_TRANSITIONS` extends additively; terminal set grows only as `04` specifies |
| **`waiting_approval → waiting_input` transition (README default, adopted)** | `waiting_input` is the **canonical** new name for all waits-for-human, discriminated by `wait_kind` (`approval‖input‖signal` detail in `04`). During the transition window `apps/api` **alias-emits** `waiting_approval` to legacy consumers for approval-kind waits; new consumers read `waiting_input`. Existing rows stay `waiting_approval` until their next transition, then follow `04` rules — no bulk rewrite, no flag-day |
| **Flip-off criteria (ADR-0013; owner `04`)** | Alias emission ends at the later of (a) 12 months after first authoring-SDK GA and (b) the first ARP major bump after GA, provided ≥99% of active clients report `arp/1` conformance. `wait_kind` final shape is normative in `04` §1.8 (single enum: `approval|input|signal|child|trigger`) |
| **Terminal-state caution** | `timed_out`, `continued_as_new`, `completing`, `cancelling` semantics (terminal vs transitional) are normative in `04`; architecture requires only that no migration makes a currently-terminal state non-terminal or vice versa without a data-migration plan |

This is the **run execution** machine. It is a different machine from the 18-state **publication/release lifecycle** on `agent_versions` (README) — neither machine's states may be borrowed for the other.

### 9.3 Declarative agents keep working (Studio interpreter dogfood)

Today declarative manifests execute in-process in `runtime/service.ts` (bounded, policy-gated via gateway). Target: the **Studio interpreter** (`agents/studio-interpreter`, README) is an ordinary SDK agent (Layer 3 battery, §6) that reads the same declarative manifest and drives the same kernel/gateway effects through ARP — dogfooding the SDK on the platform's own workload before external code agents depend on it (prompt §5.3). Consequences:

- Declarative manifests, pricing, permissions, and data-practices contracts are **unchanged** (`packages/contracts`); no publisher migration.
- Cutover gate = parity suite (same manifest+task ⇒ same kernel-checked effects, same audit shape) + soak under P2/P3, with the in-process executor retained as fallback (§9.1 P4). If parity fails, declarative traffic stays on the old executor — that is a supported end-state, not a failed migration.

### 9.4 Sandbox seam (ADR-0004 continuity)

`apps/api/src/runtime/sandbox.ts` is the M2 integration point (README). Its header documents "protocol v1 (documented subset of ARP)" — P1 formalises that subset into `arp/1` sessions (§4.4) without changing the isolation properties. WSL2 remains the only production profile until a gVisor/Firecracker ADR lands (`06`); the pool port (§4.3) is profile-shaped so the swap is behind the port. Honest failure retained: sandbox unavailable ⇒ `sandbox_unavailable`, run fails visibly — never falls back to in-process execution of package code (that fallback would break the sandbox invariant, §1.2 rule 4).

**Caption — invariant protected:** *Every phase is additive and reversible, the run machine extends without renaming history, and no phase ever executes package code outside the sandbox or breaks a declarative agent — cutover is earned by parity evidence, never declared.*

---

## 10. Scale and SLO targets (prompt §20.3)

> **Honest-guarantee posture (binding).** Everything in this section is a **Proposed design target, currently Unmeasured**. No number below is a promise, a capacity claim, or evidence. Each target names its measurement method; load evidence is owed at M3 (engine/crash-fuzz) and M6 (emulator/load) per `07-test-strategy.md`, and targets are revised or withdrawn based on that evidence. In particular, **no billion-scale claim is made anywhere in this document**: dormant-timer scale is argued structurally (§10.3) and bounded by a measurement plan, per the workspace rule that scale claims require load evidence + capacity model + failure-mode analysis.

### 10.1 Per-tenant quotas and fair sharing (Proposed)

| Knob | Target behaviour | Measurement |
|---|---|---|
| Concurrent active runs per tenant | Configurable cap per `(tenant_kind, tenant_id)` (plan-tiered defaults TBD, §12); excess creates queue durably (`queued`), never errors the tenant's existing runs | Admission metrics: queued depth, wait-to-start p95 per tenant |
| New run starts per minute per tenant | Token bucket; burst allowance bounded; sustained excess queues with visible position | Start-rate histograms; noisy-neighbor test (§10.2) |
| Sticky cache memory per tenant | Hard byte + entry caps inside the global budget (§10.1 bounds below); a tenant at cap evicts *its own* entries first (replay cost, not correctness) | Cache bytes/entries per tenant; eviction counts |
| Dormant timers per tenant | Count cap per tenant (timers are rows; cap prevents one tenant monopolising the timer table scan) | Timer-table rows per tenant; scan latency (§10.3) |
| Inbound signals per run | Rate cap per `(run, wait)`; excess signals rejected with plain error to sender (never silently dropped — drop = lost wakeup = stuck run) | Signal reject counts; wakeup latency (§10.4) |

### 10.2 Noisy-neighbour fair sharing (Proposed)

- **Guarantee floor + borrowable excess.** Each active tenant is guaranteed a minimum share of coordinator step dispatches and sandbox-pool slots (weighted by plan tier); idle capacity is borrowable. A tenant bursting above its share consumes only *borrowed* capacity and is throttled first when pressure rises — it can never starve another tenant below its floor.
- **Mechanism shape (design target).** Per-partition dispatch queues with deficit-round-robin style accounting across tenants sharing a partition/coordinator; pool slots allocated per profile with per-tenant ceilings. Exact algorithm is an implementation decision owed with load evidence (§12), but the *invariant* — floors are hard, excess is borrowable, throttling order is by over-share — is architectural and testable (`07` chaos/load plan).
- **Failure mode stated plainly:** under extreme pressure the visible symptom is queueing delay for the over-share tenant, plus admission shedding (§10.4) — never cross-tenant interference, never dropped correctness events.

### 10.3 Sticky cache bounds and dormant-timer scale

- **Sticky cache (Proposed bounds, tuning owed to evidence).** Global byte budget per runtime-host replica (config, validated at boot — no hidden globals, FABLE §3), per-tenant sub-caps as a fraction of global, max entries, idle TTL. Sizing rule: cache is sized for *working set of recently-active parked runs*, not for all parked runs — the long tail lives in history and replays. Memory bound is enforced by admission (entries denied when full → replay path), never by unbounded growth or OOM-kill of the host (which would at least be safe via leases, but must not be the design).
- **Dormant timers (structural argument + evidence owed).** A parked run on a timer costs one durable row `(tenant, run, event, fire_at)`, zero processes, zero cache entries (cache eviction is free, §4.2). Timer firing is a partitioned scan over due rows by the lease holder (§4.5). **Design target (Proposed, Unmeasured):** the scheduler sustains ≥1M dormant timers per deployment with fire-time accuracy in §10.4 — stated as a target to be *tested*, with the method: (a) load harness seeds N dormant timers across tenants/partitions, (b) measures scan+fire latency and accuracy drift vs N, (c) crash-fuzz kills holders mid-scan to prove no lost/duplicated fires (fenced, §4.1). If partitioned-PG scan fails the target, the recorded escalation is dedicated timer storage/indexing behind the same port (§3.1) — the target is revisited with numbers, not asserted past evidence. No larger figure is claimed.

### 10.4 Latency/accuracy targets and backpressure (Proposed, Unmeasured)

| Surface | Design target | Backpressure behaviour when exceeded |
|---|---|---|
| Signal → runnable-run resume (sticky hit) | p95 ≤ 1 s from validated signal to first next step | Queue wakeups durably; latency degrades visibly in profiler (link 8), never drops wakeups |
| Signal → resume (post-eviction replay) | p95 ≤ 5 s incremental over sticky hit (replay-cost bound) | Same queueing; replay cost itself is the §10.3 measurement subject |
| Timer fire accuracy | p95 within ±2 s of `fire_at` at target scale (§10.3) | Late fires append `timer.fired` with actual time recorded — runs observe recorded time, never assumed time (§6 rule 4) |
| History append (local PG) | p99 ≤ 50 ms per append under quota | Append backpressure parks step acknowledgement (agent sees credit stall, §4.4); history is never shed or sampled |
| Run-create admission | Beyond quota ⇒ durable `queued` + `429`-style admission response at the API with retry guidance (existing envelope style) | Shed **new starts first**, then borrowable excess (§10.2); signals, timers, audit, metering are **never shed** — they queue durably or pause effects fail-closed (§7) |
| Tool/model effect concurrency | Bounded per tenant + global per gateway (gateway-side limits retained) | Excess steps wait in history-ordered queue; kernel decisions re-checked at dispatch, not at enqueue (grants may have been revoked meanwhile — deny-by-default, §7 link 1) |

**Caption — invariant protected:** *Load degrades latency and admission — visibly, per tenant, over-share first — and can never degrade correctness: no dropped wakeups, no unmetered effects, no cross-tenant starvation below the guaranteed floor, no correctness event shed at any pressure.*

---

## 11. Deployment shape — local development (boundary level)

Detail (exact commands, harness internals) lives in `07-test-strategy.md` and `09-patterns-cookbook.md` (emulator §18.1); this section fixes only the architectural boundary so local and hosted shapes cannot drift apart.

- **Local emulator (Proposed).** A developer runs: `services/runtime-host` (local profile) + local PostgreSQL + the deterministic-fake model provider and stand-in tools (today's honest fake modes, `provider.ts`/`gateway/`) + WSL2 sandbox profile where available. The emulator speaks the **same ARP** and the **same `apps/api` ports** as hosted — it is a deployment profile, not a protocol variant. Test doubles live only in `@agentstore/test`/`agentstore_test` and test dirs (README); emulator fakes are labelled (`providerKind=fake`, test-mode money chip where money shows, portal §11.2) and cannot be pointed at production effects — credentials for real gateways are simply absent locally, so accidental real effects are structurally impossible, not merely discouraged.
- **Hosted shape (inherits portal §12).** Public tier (`apps/web`, `apps/developer`, `apps/api` edge) → private tier (runtime-host replicas, workers, PostgreSQL, object storage, sandbox hosts). Runtime-host has **no public ingress**: reachable only from `apps/api` (private network, authenticated service-to-service — mechanism in `06`/ADR §12). Sandbox hosts sit deepest: egress only via host-mediated effect requests (§4.3); review console path unchanged (`apps/review`, internal only).
- **Dev Console / emulator UI** surfaces in SDK Hub (`apps/developer`, §3.1) and Run Console (§7 link 7) — same projections, same tenant scoping; local emulator runs carry `run.source=developer_test` under the developer's org (§8), so local and hosted telemetry shapes match.

**Caption — invariant protected:** *Local is a profile of the same architecture, not a fork of it: identical protocol, identical ports, identical tenancy keys, identically-labelled fakes — anything that works locally but not hosted (or vice versa) is a defect in the port, discoverable before production.*

---

## 12. Decisions made here, and open questions for ADRs

### 12.1 Decisions taken by this document (service-vs-module splits)

1. **Runtime-host is one new deployable service** (`services/runtime-host`); coordinator, sticky cache, and sandbox pool are its in-process components (§4). Rationale §3.1: distinct failure/scaling domain, today already out-of-process-shaped via WSL2 subprocesses.
2. **History-store, timer-scheduler, memory, artifacts, signal/HITL router start as modules inside runtime-host behind ports** — not separate network services. Extraction triggers (any one suffices to open the extraction ADR): history append p99 breaching §10.4 under measured load; timer scan failing §10.3 target; memory/artifacts needing independent scaling or retention regimes a shared module cannot express; a compliance boundary requiring separate deployment. Ports are relocation-shaped so extraction is not a rewrite.
3. **`apps/api` platform modules (kernel, gateways, billing, catalog, evals, audit) stay in-process in the modular monolith** — no extraction proposed by this build (portal §4 rationale retained; revisit only on recorded trigger: independent scaling need measured, or blast-radius incident).
4. **Run state machine extends additively; `waiting_input` canonical with alias-emit window** (§9.2); publication lifecycle untouched.
5. **S-UI Run Console lives in `apps/web`** (not a new app); inspector/profiler in `apps/developer` (SDK Hub); shared primitives solely from `packages/ui` + `packages/agent-ui` kit.
6. **One CLI**: `packages/cli` (portal-planned) extended, not duplicated; operator admin CLI stays separate.

### 12.2 Open questions requiring ADRs (not decided here)

| # | Question | Why deferred / what evidence decides it |
|---|---|---|
| Q1 | History-store physical tech: PostgreSQL tables (initial) vs dedicated append store; partition count `P` and rebalancing when `P` changes | PG-first is the portal §13.1 posture; revisit on §10.4 append-latency evidence |
| Q2 | Lease store mechanism: PG row leases vs advisory locks vs external coordination; heartbeat/TTL tuning | Needs M3 crash-fuzz failure data (false-takeover rate vs detection latency) |
| Q3 | Sandbox-pool reuse proof bar: what evidence (teardown checks) makes a warm process “provably clean” (§4.3) per profile, incl. future gVisor/Firecracker profiles | Security review (`06`); WSL2 profile today is spawn-per-run, so pool ships only with its proof |
| Q4 | Audit signing: signed chain heads — key custody (publisher/KMS reuse per portal §5), signature cadence, verify-job ownership | Existing chain is unsigned hash-chain; verify function itself is still unbuilt platform work (portal §8.10b) |
| Q5 | `waiting_approval` alias-emit flip-off date/criteria; `wait_kind` final shape | **RESOLVED by ADR-0013**: owner `04`; criteria = later of 12mo post-GA / first ARP major post-GA at ≥99% arp/1 client conformance; single `wait_kind` enum in 04 §1.8 |
| Q6 | Initial quota numbers (plan tiers for §10.1 caps/floors) and fair-sharing algorithm choice | Owner pricing/plan decision + M6 load evidence; this doc fixes only the invariant shape |
| Q7 | Go proof-client module host placeholder (`github.com/agentstore/sdk-go`, README) — real host or internal-only | Owner/infra decision; blocks nothing at M2 if internal |
| Q8 | Portal `sdk-ts` naming reconciliation | **RESOLVED by ADR-0012**: authoring SDKs keep `packages/sdk-ts|sdk-py`; portal clients keep published names `@agentstore/sdk`/`agentstore-sdk` in `packages/portal-client-ts|py`; CLI verbs arbitrated |
| Q9 | Privacy/lifecycle vs backups: retention windows, legal-hold behaviour, purge-vs-backup interaction (link 11) | Owner/legal decision; no retention promise made until then |
| Q10 | Service-to-service auth between `apps/api` and runtime-host (mTLS vs token) and per-port timeouts/retries budgets | Security design in `06`; architecture requires only: authenticated, private-network, fail-closed (§11) |

---

*End of 02-architecture.md. Companion normative detail: `03-protocol.md` (ARP wire), `04-semantics.md` (durable execution + run state machine), `05-api-design.md` (Layers 0–3 surface), `06-security-model.md` (sandbox profiles, taint, redaction), `07-test-strategy.md` (evidence owed for every §10 target).*


---

## 13. Combined SDK-M ↔ portal-D sequence (Checkpoint 1 reconciliation)

The SDK milestones must not be scheduled ahead of the portal prerequisites
they consume. Binding order:

| Step | SDK | Portal dependency | Honest scope |
|---|---|---|---|
| 1 | M0 specs (this suite) | D0/D1 identity landed (0017/0018, orgs, tokens) | Specs only |
| 2 | M1 arp-spec + codegen + conformance harness | D2 listings/editor (parallel ok — protocol is independent) | Schemas, generators, simulators; **no platform claims** |
| 3 | M1 entry gates (ADR-0016 canonical encoding + PRNG; remote-token ADR) | — | Must land before `arp/1` freeze |
| 4 | M2 Layer 0/1 hello-world (TS/Py; Go when toolchain in CI) | D3 signing registry (publisher public keys) for S-006 platform proof; stub verifier + key-scan prove the *format* at M1, platform proof at D3/M2 joint gate | S-006/S-007 ACs labelled stub-proof vs platform-proof accordingly |
| 5 | M3 durable engine | D1 RLS/orgs (done) | Crash-fuzz against real history store |
| 6+ | M4–M8 per prompt §25.2 | D4–D13 as each surface requires | Per-surface joint gates recorded in PROGRESS.md |

**Signing custody (single story).** Publisher-held keys or managed KMS;
the platform stores public keys and verifies; no server-custodied env
private keys (portal 05 §signature + ADR-0008). Portal roadmap D3 wording
("server-custodied Ed25519 keys behind a SigningService") is superseded —
correction tracked as a portal-docs erratum, not silently forked here.

**"Zero compute" honesty.** Parked runs (`sleeping`, `waiting_*`, `paused`)
consume zero *worker* compute and incur zero compute charges. Platform
overhead (partition lease heartbeats, due-timer scans) is real, is metered
as platform cost (never billed to the parked run), and is measured
separately in the staging sleep-efficiency counter (07). Holds: compute
holds are released on park and re-reserved on wake (insufficient balance
on wake → `paused` + user notification, never silent drop); small storage
charges for retained history/artifacts accrue per ADR-0009 accounts.
