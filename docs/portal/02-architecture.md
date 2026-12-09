# 02 — Developer Portal Architecture

- **Status:** proposed (decision-grade draft for owner review; not yet accepted — supersedes the publisher-out-of-scope part of ADR-0005 once accepted)
- **Date:** 2026-12-09
- **Owner:** AgentStore platform (see `DECISIONS.md`)
- **Related:** `docs/00-vision.md` … `docs/09-roadmap.md`, `docs/adr/ADR-0001…0006`, `docs/06-threat-model.md`, portal brief §§5.2/5.5, this folder `01-*` / `03-*` / `09-*`
- **Companions note:** brief companion inputs are missing from `docs/inputs/`; ADR-0007 records this (companions missing; in-repo record adopted as the evidence base). Every fact below either cites the in-repo record (docs 00–09, ADRs 0001–0006, `PROGRESS.md`) or is labelled **Proposed** / **Unknown**.

> **How to read this document.** §1 states the verified baseline. §§3–6 are the C4 views you can review without reading code. §7 records placement decisions. §8 is the complete integration map (brief §5.2). §§9–10 design the two new pipelines (outbox, analytics). §§11–12 cover environments and deployment. §13 is the alternatives record for the four biggest choices — read that first if you only have five minutes.

---

## 1. Verified baseline (what already exists — do not re-litigate)

These facts come from the repository at `0da6ac2` (M0–M14 + completion batch, pushed). They are the ground the portal builds on, not aspirations.

| Area | Verified current state |
|---|---|
| Monorepo | pnpm workspaces, TypeScript `strict`, Node 22.x pinned (`package.json engines`, `pnpm@10.20.0`). Apps: `apps/web` (Next storefront), `apps/api` (Fastify), `apps/marketing`, `apps/docs`. Package: `packages/contracts` (Zod schemas: manifest/permissions/run-log, currently one `src/index.ts` of ~415 lines). |
| API | Fastify 5 + Drizzle ORM over PostgreSQL 18 in WSL2 (`apps/api/package.json`). Storefront API is versioned under `/v1`. OpenAPI generated from Zod (`docs/openapi.generated.json`, 87 paths). |
| Migrations | Through `0016` (`apps/api/drizzle/`). Fresh-DB proof: 0001–0016 apply clean from scratch. |
| Identity | Auth + **workspaces** (members, invites, roles owner\|admin\|member — no `viewer` role, sessions, scrypt, passkeys/TOTP *designed* in docs 03/04). **No organizations table, no `org_id` tenant yet. Verified: NO RLS policies exist today (no `CREATE POLICY` in migrations 0000–0016)** (docs/03 describes the intent; code has workspace-scoped service checks only). Migration 0017 (proposed, §8.1) adds workspace + org RLS policies in one tested pass. **No SSO/OIDC, no 2FA provider, no scoped API tokens for publishers yet.** |
| Catalog + packages | JSON + ZIP import pipeline, strict manifest validator/scanner (31-fixture malicious corpus), Ed25519 signing over canonical JSON, immutable published versions, lifecycle `draft→submitted→published⇄suspended`, plus direct `published→archived` and `suspended→archived`. Sole catalog writer today is the **admin CLI** (`apps/api/src/cli/admin.ts`: `sign|import|verify|publish|suspend|…`), **except local seed/demo seeding paths**, which are not the production catalog writer. Idempotent import keyed by `(agent, version, content_hash)`. |
| Search | FTS (`tsvector`) + `pg_trgm` + pgvector hashing embeddings (HNSW, migration 0013). Labeled set 237 queries: recall@10 0.938, NDCG@10 0.824, p95 ≈31 ms. Reindex today is a **direct synchronous/scanner-path write**, not an outbox consumer. |
| Kernel | Pure policy engine (`apps/api/src/kernel/policy.ts`): kill-switch → deny-by-default → frozen-grant re-approval → injection flags → always-approve/high-risk → spend cap → approval mode → allow. Grants frozen per workspace×agent. Approvals lazy-expire to deny. Mutation score 91.72%. |
| Gateways | Tool gateway + vault (AES-256-GCM envelopes, SSRF egress guard, secret redaction, audited; 12 first-party tools seeded). Model gateway (deterministic-fake when no key; OpenAI-compatible HTTP adapter with timeout + usage metering when configured). |
| Runtime | Run lifecycle + `run_events` append-only log; declarative execution in-process (bounded); **code agents in WSL2 sandbox** (`apps/api/src/runtime/sandbox.ts`, namespaces, egress blocked, privilege-drop — proven by tests). Trials are dry-run recordings, server-counted (default 3). |
| Billing | Double-entry ledger (test-mode payment provider, HMAC webhooks, replay dedupe, credit holds reserve/capture/release, plans free/plus/pro/team). Migrations 0015/0016 closed idempotency races. **Test-mode only** — no live provider keys. |
| Installs/reviews/trust | Installs pin exact published versions; updates compute new scopes server-side and require approval **only when the new version adds scopes** (otherwise the update applies without re-approval). Reviews are unique per `(userId, agentId)` — **not** per-workspace (verified-run computed server-side), eval harness (dry-run suites → `eval_results`, admin-gated today; portal split-owner model proposed in §8.7), trust score (40/30/20/10 blend, null <10 samples). |
| Audit | Hash-chained append-only `audit_events` (`hash = sha256(prev_hash \|\| canonical(event))`), one global chain; workspace **export only today — an audit verify function does NOT exist today** (chain verification is proposed new work, §8.10b). Notifications today are a **direct-insert table** for workspace notifications — **no outbox, no dedupe key** (the portal transactional outbox in §9 is new, and the existing notifications table becomes only its consumer sink). |
| **Missing (confirmed)** | **No transactional outbox/event pipeline** (only the direct-insert notifications table; no notifications outbox/dedupe key today), **no analytics rollups / OLAP store**, **no `org_id`, and no RLS policies** (verified: no `CREATE POLICY` in migrations 0000–0016; migration 0017 is proposed), **no 2FA/SSO**, no publisher portal, no review console UI, no `/dev/v1` API, no CLI/SDK packages, no `packages/ui`. |

**Consequences for this design:** the portal is *additive*. Nothing in §§3–12 requires rewriting the catalog, kernel, runtime, or ledger. The four genuine platform gaps to close are: (1) org tenancy + RLS, (2) transactional outbox, (3) analytics pipeline + OLAP store, (4) identity federation (SSO/OIDC + scoped tokens + trusted publishing). Everything else is a new client of existing services behind a new API namespace (`/dev/v1`).

---

## 2. Principles and invariants (non-negotiable)

Inherited from FABLE-STANDARD §8 and docs 02/03/06; restated because the portal touches all of them:

1. **Catalog has exactly one writer.** Only the Release orchestrator (in `apps/api`) writes catalog tables. Portal, CLI, SDK, CI, and the admin import command are all *clients* of it. No exceptions, no direct DB writes from a UI tier.
2. **Agents run only in the sandbox.** Portal live-tests and CI tests enqueue *runs*; they never execute package code in the API or portal process.
3. **Deny by default, scoped, revocable.** Every new token, preview link, MCP registration, and live-test opt-in is deny-by-default, expiring, and revocable in one action.
4. **Every agent action is logged and visible.** Portal-originated runs carry `run.source` and appear in the requesting workspace's run history and audit chain.
5. **Tenant isolation is defence-in-depth.** Service-layer authz *plus* Postgres RLS (once migration 0017 lands both workspace and org policies — verified: no RLS policies exist today). Portal queries are always scoped by the server-resolved org/workspace — never by a client-supplied id. Orgs are layered **beside** workspaces (workspaces stay the consumer tenant); org checks are **never** satisfied by workspace checks — there is no dual-read workspace-owner fallback for org data (§8.1).
6. **Scores and badges come from records, never from clients.** Trust badges, success rates, eval scores, and payout amounts are computed server-side from ledger/run/eval rows and always display sample size + date.
7. **Money is integer minor units; anything retryable is idempotent.** Outbox consumers, webhook handlers, payout jobs, and rollup writers all key on idempotency keys and on `event_id` dedupe.
8. **Published versions are immutable.** A fix is a new version through the same review path.
9. **Test mode is unmistakable.** When `payments_mode=test`, every money surface shows a Test-mode chip (§11). No UI may imply real charges or real payouts in test mode.
10. **Plain-language trust copy.** Permissions, widening, budget charges, and takedowns are explained in user words, with the concrete effect and the undo path.

---

## 3. C4 Level 1 — System context

```mermaid
flowchart LR
    subgraph Actors["Actors"]
        PUB["Publisher person<br/>(org owner / developer)"]
        CI["CI system<br/>(GitHub Actions etc.)"]
        CON["Consumer<br/>(workspace user on storefront)"]
        REV["Reviewer / operator<br/>(internal staff)"]
        OPS["Operator<br/>(admin CLI, on-call)"]
    end

    PORTAL["Developer Portal<br/>apps/developer + portal docs"]
    REVIEW["Review Console<br/>apps/review (internal only)"]
    CLISDK["CLI / SDKs<br/>agentstore cli, sdk-ts, sdk-py"]
    DEVAPI["Dev API /dev/v1<br/>(in apps/api)"]
    BACKEND["Platform Backend /v1<br/>(apps/api domain services)"]
    CATALOG[("Catalog<br/>agents, versions, manifests")]
    RUNTIME["Runtime + Sandbox<br/>kernel, gateways, WSL2 sandbox"]
    LEDGER[("Billing Ledger<br/>double-entry, invoices")]
    PAYADAPT["Payment Provider Adapter<br/>(test-mode today)"]
    IDP["Identity Provider<br/>(session auth today;<br/>SSO/OIDC next)"]

    PUB -->|"HTTPS, session/OIDC"| PORTAL
    PUB -->|"local process"| CLISDK
    CI -->|"OIDC trusted publishing<br/>+ scoped token fallback"| DEVAPI
    CLISDK -->|"HTTPS /dev/v1"| DEVAPI
    PORTAL -->|"HTTPS /dev/v1 (BFF)"| DEVAPI
    DEVAPI -->|"Release orchestrator only"| CATALOG
    DEVAPI --> BACKEND
    PORTAL -.->|"Listing Preview<br/>signed expiring token<br/>org members only, session-bound"| PORTAL
    REV -->|"SSO + hardware key,<br/>private network"| REVIEW
    REVIEW -->|"HTTPS /v1 internal"| BACKEND
    REVIEW -->|"decision<br/>(publish / changes / reject)"| DEVAPI
    CON -->|"HTTPS /v1"| BACKEND
    BACKEND --> CATALOG
    BACKEND --> RUNTIME
    BACKEND --> LEDGER
    LEDGER <-->|"webhooks (signed)"| PAYADAPT
    PORTAL --> IDP
    REVIEW --> IDP
    DEVAPI --> IDP
    BACKEND --> IDP
    OPS -->|"admin import command<br/>(now a /dev/v1 client)"| DEVAPI
    RUNTIME -->|"metered usage events"| LEDGER
```

**Reading notes**

- **Publisher person** is a *user* (login identity) who belongs to one or more **organizations** (tenancy, §8.1). The portal never treats the person as the tenant for catalog data; the org does.
- **CI** is a first-class actor, not an afterthought: it authenticates by OIDC trusted publishing where possible, spends from its own budget account (§8.5), and can only submit releases — never approve its own work.
- **Reviewer** is internal staff using the Review Console. The console is a *separate deployable* with a separate network policy (§7.2) — it is not a route inside the public portal.
- **Consumer** does not touch the portal at all. The storefront (`apps/web`) is a read-only consumer of `PublishedSnapshot` (§8.2).
- The **Identity Provider** box is deliberately one box: today it is first-party session auth (scrypt + hashed session cookies, `apps/api/src/auth.ts`); SSO/OIDC federation (§8.1) makes it an external IdP without changing portal callers.

| Actor | Authenticates as | May do | May never do |
|---|---|---|---|
| Publisher person | Session / SSO-OIDC; org role decides scope | Manage own org's listings, releases, previews, live-tests, finance (read + payout setup) | Write catalog tables directly; approve own releases; see other orgs' data |
| CI | OIDC trusted publishing (preferred) or scoped token | Validate, submit a release for review, run dry-run tests | Publish without review; spend beyond its budget account; read finance |
| Consumer | Workspace session (existing `apps/web`) | Browse snapshot, install, run, review | Reach `/dev/v1` or the portal |
| Reviewer | SSO + hardware key, internal network only | Approve / request changes / reject / suspend; view scans + evals | Act from the public internet; self-approve own packages |
| Operator | Host-trusted admin CLI (existing) | Import as a `/dev/v1` client, break-glass takedown | Bypass audit; mint owners (already guarded) |

---

## 4. C4 Level 2 — Containers

```mermaid
flowchart TB
    subgraph BrowserTier["Browser tiers (Next.js, no DB access)"]
        DEV["apps/developer<br/>Public Developer Portal<br/>+ embedded portal docs"]
        RVW["apps/review<br/>Review Console<br/>INTERNAL NETWORK ONLY"]
        WEB["apps/web<br/>Storefront (existing)<br/>read-only consumer"]
        MKT["apps/marketing + apps/docs<br/>(existing static sites)"]
    end

    subgraph ApiTier["apps/api — Fastify modular monolith"]
        PUBM["Publisher module<br/>orgs, members, roles"]
        LISTM["Listing module<br/>draft metadata, preview"]
        RELM["Release orchestrator<br/>SOLE catalog writer"]
        REVM["Review module<br/>decisions, suspensions"]
        ANAM["Analytics module<br/>rollups, publisher aggregates"]
        FINM["Finance module<br/>payable, statements, payouts"]
        SUPM["Support module<br/>reports, responses, appeals"]
        WHM["WebhookDelivery<br/>publisher webhooks"]
        DEVGW["DevGateway /dev/v1<br/>authN/Z, validation, shaping"]
        CATM["Catalog read services<br/>(existing)"]
        RUNM["Kernel + Runtime<br/>+ Gateways (existing)"]
        BILLM["Billing ledger services<br/>(existing)"]
    end

    subgraph Workers["Workers (same codebase, separate processes)"]
        OUTBOX["Outbox relay"]
        ROLLU["Rollup jobs<br/>(hourly / daily)"]
        WHD["Webhook delivery worker"]
        RECON["Reconciliation job"]
        EVALJ["Eval harness jobs"]
    end

    subgraph Packages["Monorepo packages"]
        UI["packages/ui<br/>tokens + primitives (extracted)"]
        CONTRACT["packages/contracts<br/>(adopted as packages/contract alias — §7.4)"]
        CLI["packages/cli<br/>agentstore CLI"]
        SDKTS["packages/sdk-ts"]
        SDKPY["packages/sdk-py"]
    end

    subgraph Data["Data"]
        PG[("PostgreSQL 18<br/>system of record + outbox + RLS (0017)")]
        OLAP[("OLAP store<br/>partitioned PG / Timescale<br/>or ClickHouse (§10)")]
        OBJ[("Object storage<br/>packages, artifacts, exports")]
        SBX["WSL2 Sandbox<br/>(code agents only)"]
    end

    DEV -->|"BFF fetch"| DEVGW
    RVW -->|"internal fetch"| DEVGW
    WEB -->|"GET /v1, snapshot reads"| CATM
    DEVGW --> PUBM & LISTM & RELM & REVM & ANAM & FINM & SUPM & WHM
    RELM --> PG
    RELM --> OBJ
    CATM --> PG
    PUBM --> PG
    LISTM --> PG
    REVM --> PG
    FINM --> BILLM
    FINM --> PG
    SUPM --> PG
    ANAM --> OLAP
    ANAM --> PG
    BILLM --> PG
    RUNM --> PG
    RUNM --> SBX
    WHM --> WHD
    OUTBOX --> PG
    OUTBOX -->|"events"| ANAM
    OUTBOX -->|"events"| WHD
    ROLLU --> OLAP
    RECON --> PG
    EVALJ --> RUNM
    DEV -.->|"imports"| UI
    RVW -.->|"imports"| UI
    WEB -.->|"imports (staged)"| UI
    CLI -.->|"imports"| CONTRACT
    SDKTS -.->|"imports (types)"| CONTRACT
    DEVGW -.->|"validates with"| CONTRACT
```

**Container responsibilities**

| Container | Responsibility | Explicit non-responsibility |
|---|---|---|
| `apps/developer` | Public portal Next.js app: org/publisher onboarding, listing editor, release submission, preview, live-test console, analytics (own-agent), finance (statements, payout setup), support, settings/tokens. Embeds or links portal docs. | Never talks to Postgres or the sandbox; never writes catalog tables; holds no provider secrets. |
| `apps/review` | Internal review console: submission queue, scan/eval evidence, approve/changes/reject/suspend, reports triage. | **Internal-network-only deployable**, SSO + hardware key (§7.2). Not reachable from the public internet. |
| `apps/api` modules | All domain logic server-side. `DevGateway` fronts `/dev/v1` (auth, Zod validation, rate limits, output shaping). Module boundaries are enforceable in code (no cross-module table writes except via the owning module). | No module executes agent code (runtime/sandbox owns that). |
| Workers | Outbox relay, rollups, webhook delivery, reconciliation, evals — durable, idempotent, restartable. | No request/response handling; no UI. |
| `apps/web` (existing) | Storefront. Becomes a **read-only consumer** of `PublishedSnapshot` (§8.2). Unchanged visually during UI extraction (§7.3). | No portal features; no catalog writes. |
| Packages | `ui` (shared visual system), `contracts` (Zod source of truth), `cli`, `sdk-ts`, `sdk-py`. See §7. | Packages must not import `apps/*` (proposed ESLint `no-restricted-imports` boundary to be added — **not** an existing enforced convention today, §7.6). |

**Why one API process for all these modules (for now):** the current `apps/api` is a proven modular monolith (ADR-0002). Splitting Publisher/Listing/Analytics/Finance into separate services before the outbox and OLAP store exist would add network failure modes without buying anything. Module boundaries are drawn so they *can* be extracted later (the revisit trigger is recorded in §13).

---

## 5. C4 Level 3a — Release orchestrator (the only catalog writer)

```mermaid
flowchart TB
    subgraph Callers["Callers (all are /dev/v1 clients)"]
        PORT["Portal BFF"]
        CLI["CLI / SDK / CI"]
        ADM["Admin import command<br/>(refactored client)"]
        REV["Review Console<br/>(decision only)"]
    end

    subgraph Orch["Release orchestrator (apps/api)"]
        GW["DevGateway<br/>authN/Z · org+role · Zod · rate-limit"]
        VAL["Validator + scanner<br/>manifest, ZIP, secrets, scopes"]
        SIGN["Verifier + import-signing<br/>Ed25519, canonical JSON<br/>publisher/KMS signature verified;<br/>platform import-signing = named operator act only"]
        STORE["Version store<br/>idempotent by (agent,version,hash)"]
        LIFE["Lifecycle<br/>draft→submitted→published⇄suspended<br/>published→archived, suspended→archived"]
        SNAP["Snapshot projector<br/>PublishedSnapshot rows"]
        BUS["Outbox writer<br/>(same transaction)"]
    end

    SEED[("External evidence<br/>scans, eval scores")]
    PG2[("Catalog tables")]
    OBJ2[("Package objects")]
    OUT2[("outbox table")]

    PORT & CLI & ADM --> GW
    REV -->|"approve / changes / reject"| LIFE
    GW --> VAL --> SIGN --> STORE
    STORE --> PG2
    STORE --> OBJ2
    LIFE --> PG2
    LIFE --> SNAP --> PG2
    VAL -.->|"findings"| SEED
    STORE -.-> BUS
    LIFE -.-> BUS
    BUS --> OUT2
```

**Invariants enforced here (single place, tested once):**

- Idempotent create: same `(agent, version, content_hash)` → no-op returning the existing version; same version with different hash → `409 conflict`.
- Published immutability: DB trigger rejects content UPDATEs after `published`; lifecycle transitions are separate, audited operations.
- Review binding: `submitted→published` requires a reviewer decision by a *different* user than the submitter (existing self-approval guard, completion batch). CI-submitted releases are reviewable; they are never auto-published.
- Scope widening detection: new version's permission scopes are diffed (kernel taxonomy, §8.4) against the currently published version; widening sets a flag that (a) forces the stricter review tier and (b) requires storefront re-approval at install/update time. Updates with **no new scopes** apply without re-approval (§1, §8.4 detail).
- Snapshot projection is *derived*: `PublishedSnapshot` rows are rebuilt from catalog state inside the lifecycle transaction (outbox event emitted in the same commit). The storefront reads only the snapshot (§8.2).
- Every transition writes an audit row (hash-chained, shared chain) and an outbox event. Neither can be skipped by a caller.

- **Signing custody:** publisher releases are signed with **publisher-held private keys** (the publisher's own key; the CLI signs locally) **OR** a **managed KMS key** (the private key never leaves KMS). The platform stores only public keys + trust state for publisher releases and **verifies** signatures in the orchestrator; it does not hold publisher private keys. **Platform import-signing is a separate named operator act** (distinct from publisher release signing), performed only by the operator admin import command below and audited as such. The server holds no publisher signing private key.

**Admin import command:** today `pnpm --filter @agentstore/api admin import` writes via the same validator/signer packages directly. In the portal world it keeps its CLI ergonomics but becomes a `/dev/v1` client (operator token, actor `admin-cli` in audit). The *pipeline* (validator → scanner → verify / named import-signing → store) is unchanged; only the transport changes. Where the operator import path signs, that is the separate named **platform import-signing** operator act above — not publisher release signing, and never via a server-held publisher private key. This is the proof that "portal/CLI never write catalog tables" is testable: a test can revoke direct DB credentials from the CLI path and imports still work.

---

## 6. C4 Level 3b — Analytics pipeline

```mermaid
flowchart LR
    subgraph Sources["Event sources (apps/api)"]
        RUN["Runs<br/>run.source, cost, outcome"]
        INST["Installs / updates"]
        REV2["Reviews, reports"]
        EVAL2["Eval runs"]
        FIN2["Ledger holds/captures"]
    end

    subgraph Pipe["Pipeline"]
        OBX[("outbox<br/>Postgres, transactional")]
        RELAY["Outbox relay<br/>(worker)"]
        STRM["Event stream<br/>(append-only log)"]
        ROLLH["Hourly rollups"]
        ROLLD["Daily rollups"]
    end

    subgraph Stores["Stores & surfaces"]
        OLAP2[("OLAP store<br/>(§10 decision)")]
        PAGG["Publisher aggregates<br/>own-agent only, k≥10"]
        OAGG["Operator dashboards<br/>platform aggregates"]
    end

    RUN & INST & REV2 & EVAL2 & FIN2 -->|"same-tx write"| OBX
    OBX --> RELAY --> STRM
    STRM --> ROLLH --> OLAP2
    STRM --> ROLLD --> OLAP2
    OLAP2 --> PAGG
    OLAP2 --> OAGG
    STRM -.->|"takedown fast-path<br/>(≤10 s)"| PAGG
```

**Invariants:**

- Events are written *inside* the originating transaction (the outbox row commits or the domain change rolls back). The relay is at-least-once; every consumer is idempotent on `event_id` (§9).
- Raw events carry a **pseudonymized workspace id** (HMAC with per-publisher salt, §10) — the OLAP store never holds raw workspace ids.
- Rollups apply **k≥10 suppression**: any cell aggregating fewer than 10 distinct workspaces is suppressed (not zero-filled, not shown as "0").
- **Publisher sees only own-agent aggregates**, computed by the Analytics module with an org-scoped query. Operator dashboards query platform aggregates. The two surfaces share rollup tables but never share a query path that could leak across orgs.
- Takedown/suspension events take a **fast path** (≤10 s to storefront-visible removal, §8.3) that bypasses rollup cadence; rollups are for reporting, not for visibility.

---

## 7. Placement and structure decisions

### 7.1 `apps/developer` — the portal app (Next.js)

**Decision:** new app `apps/developer`, server components + BFF-style server fetch to `/dev/v1`, following the proven `apps/web` pattern (SSR for discoverable pages, client islands for interactive consoles). Portal docs live at `apps/developer` routes *and* remain mirrored in `apps/docs` static export for SEO; the canonical source is markdown in `docs/portal/` rendered by both.

**Rationale:** matches ADR-0002 stack; reuses the typed-client + hybrid mock/real routing already proven in `apps/web`; keeps the portal deployable and scalable independently of the storefront. **Alternatives rejected:** SPA/PWA (no SSR deep links for listings/previews — previews need server-rendered storefront components, §8.10); routes inside `apps/web` (mixes consumer and publisher auth surfaces, doubles the storefront bundle, and blurs the read-only-consumer boundary).

### 7.2 `apps/review` — internal-only deployment, separate network policy, SSO + hardware key

**Decision:** separate Next app `apps/review`, deployed behind an internal-only network policy (no public ingress; reachable only from operator VPN / private subnet), requiring **SSO/OIDC + hardware key (WebAuthn passkey with attestation, or FIDO2 token)** for every session. The API enforces the same check server-side (`requireReviewer`): a stolen public-internet session cookie must not work here even if somehow presented, because (a) the app is unreachable publicly, and (b) the API checks the reviewer's IdP group + hardware-key enrollment claim on every `/dev/v1` review call.

**Rationale:** the review console can publish/suspend catalog content for the whole marketplace — it is the highest-value target in the system. Isolation must be *deployment* isolation, not just a hidden route. **Alternatives rejected:** route in `apps/developer` behind a role flag (one misconfigured flag exposes publishing); IP allowlist alone (brittle behind NAT/VPN churn); TOTP-only second factor (phishable — hardware key is the point).

**Break-glass:** operator admin CLI retains a takedown path (audited, actor `admin-cli`) for when the console or IdP is down. Break-glass is loud (alert + audit), never silent.

### 7.3 `packages/ui` extraction from `apps/web` — staged, zero visual change

**Decision:** extract a shared `packages/ui` from `apps/web` in **stages**, with visual-regression baselines byte-identical at each stage:

1. **Stage 1 — tokens + primitives.** Design tokens (CSS variables from brief §5 / `docs/08-design-system.md`), Button, TextField, Chip, Sheet, `useToast`/`ToastProvider` (there is no `Toast` component today — align to the existing hook/provider names, or mark any extracted name as renamed-on-extract), Skeleton, `AgentAvatar` (not `Avatar`) — the components with no page-level logic. `apps/web` imports them via a re-export shim (the same trick used for `packages/contracts` at M0: zero app churn).
2. **Stage 2 — console components.** Run console pieces, install sheet, permission review — only after Stage 1 baselines pass in both apps.
3. **Stage 3 — (only if needed) layout shells.** Header/sidebar — probably never; shells differ enough between storefront and portal to keep separate.

Gate per stage: existing Playwright visual baselines in `apps/web` must pass **unchanged** (identical screenshots), plus the same components rendered in `apps/developer` must match the token spec. A stage that changes a pixel in `apps/web` is rejected and split further.

**Rationale:** the storefront's visual system is verified (P0–P10 + critique rounds). A big-bang extraction risks silently regressing it; staging makes each step a no-op visually. **Alternative rejected:** copy-paste components into `apps/developer` (diverges within a month; two token systems = two trust dialects). Full alternatives analysis in §13.3.

### 7.4 `packages/contract` = existing `packages/contracts`, adopted (no rename churn)

**Decision:** the portal's contract package **is** the existing `packages/contracts` (Zod source of truth: manifest, permissions, run log, pricing, reviews). It is *adopted*, not renamed. An ADR records: (a) `/dev/v1` schemas are added to the same package (additive, strict objects); (b) the directory keeps the plural name `contracts` to avoid import churn across `apps/web`/`apps/api`; (c) `packages/contract` in brief language maps 1:1 to this package. A re-export alias file may satisfy brief wording without a move.

**Rationale:** renaming a package consumed by two apps buys nothing and would invalidate a **planned** OpenAPI no-diff CI gate (no such CI step exists today; the gate is planned, §15). **Alternative rejected:** new `packages/contract` duplicating schemas (two sources of truth — the exact failure the M0 extraction fixed).

### 7.5 CLI / SDK packaging in the monorepo

**Decision:**

| Package | Contents | Published as |
|---|---|---|
| `packages/cli` | `agentstore` CLI (validate, pack, submit, status, preview link, test). Thin client over `/dev/v1`. | npm package `@agentstore/cli` (bin `agentstore`), versioned independently, built from the workspace. |
| `packages/sdk-ts` | Typed `/dev/v1` + `/v1` client, generated types from `packages/contracts`. | `@agentstore/sdk` (npm). **Superseded directory (ADR-0012, 2026-12-09):** portal clients live at `packages/portal-client-ts` / `packages/portal-client-py`; `packages/sdk-ts|sdk-py` are the agent-authoring SDKs (`@agentstore/agent`). Published client names unchanged. |
| `packages/sdk-py` | Python client mirroring the same operations (pack/validate/submit/status). | PyPI `agentstore-sdk`. |

All three live in the monorepo, consume `packages/contracts` (TS directly; Python via the generated JSON Schema → codegen or a checked-in mirror with a contract test). The existing admin CLI (`apps/api/src/cli/admin.ts`) remains the operator tool and is refactored to call `/dev/v1` (§5); it is **not** merged into `packages/cli` (different trust level: operator vs publisher).

**Signing custody in CLI/SDK:** the publisher CLI signs release payloads **locally** with the publisher's own (publisher-held) private key, **or** requests signing via a **managed KMS key** (private key never leaves KMS). The platform stores public keys + trust state only and **verifies** (§5); the CLI/SDK never send a private key to the server. Platform import-signing remains the separate named operator act in §5, distinct from publisher CLI signing.

**Rationale:** one repo, one contract source, one CI. **Alternative rejected:** separate SDK repos (schema drift, release coordination pain with no benefit at this scale).

### 7.6 API module boundaries inside `apps/api`

Existing code stays where it is (`catalog/`, `kernel/`, `gateway/`, `runtime/`, `billing/`, `search/`, `reviews/`, `evals/`, `teams/`, `workspace/`, `routes/`). New portal modules are added as siblings: `publisher/` (orgs, membership), `listing/` (drafts, preview tokens), `release/` (orchestrator, §5), `review/` (decisions), `analytics/` (rollup readers/writers), `finance/` (payable/statements/payouts), `support/` (reports/responses/appeals), `webhooks/` (publisher webhook delivery), `devgateway/` (`/dev/v1` routing, auth, shaping). Boundary rule (proposed ESLint `no-restricted-imports` rule **to be added** — not an existing enforced convention today): a module may not write another module's tables; cross-module effects go through service calls or outbox events.

---

## 8. Integration map (brief §5.2) — every connection

One row per connection. *Contract* names the versioned schema/endpoint; *Failure* states the designed behaviour (no silent success anywhere).

| # | Pair | Mechanism | Contract | Failure behaviour |
|---|---|---|---|---|
| 8.1a | Portal / Review / API ↔ Identity (users, org tenancy) | Session cookie today → OIDC session after federation; server-resolved `AuthenticatedUser { userId, orgIds, roles }`. **New org tenant layered BESIDE workspaces** (§8.1 detail below; workspaces stay the consumer tenant): `organizations` + `org_members` (docs/03 design), optional consumer-linkage `workspaces.organization_id`. Backfill (consumer linkage only): each existing personal workspace gets a 1:1 org; **pre-existing publisher-owned agents/listings keep `organization_id` NULL = platform-operated until claimed by an Owner action in the D1 migration**. **NO dual-read workspace-owner fallback for org data — org checks are never satisfied by workspace checks.** RLS: **verified no RLS policies exist today (no `CREATE POLICY` in migrations 0000–0016); migration 0017 adds workspace + org policies in one tested pass** — org-scoped tables: `organization_id = current_setting('app.org_id')`, plus the new workspace policy in the same migration. | `/v1/workspaces*` (existing) + new `/dev/v1/organizations` and `/dev/v1/organizations/{orgId}` (org CRUD, members, roles). Zod in `packages/contracts`. | Cross-org id → `404` (no existence leak, existing convention). RLS denial → `404`. Migration is additive/reversible (§13.4); no workspace-owner fallback ever satisfies an org check. |
| 8.1b | Portal ↔ SSO/OIDC provider | Authorization Code + PKCE; IdP issues tokens; API validates JWKS on every `/dev/v1` call; portal is a confidential client. Groups/claims map to the canonical org roles (`owner`, `admin`, `developer`, `analyst`, `support`, `billing`, `readonly`). Internal roles are **separate** and are not org roles: `reviewer`, `senior_reviewer`, `trust_safety_admin`, `editor` (Review Console only). | OIDC discovery doc; `/dev/v1/auth/oidc/*` callbacks. OIDC access/exchange token lifetime **≤10 min**, rotating refresh. | IdP down → existing first-party session login still works for consumers; publisher actions requiring SSO (review console) fail closed with a plain-language unavailable state. Clock skew tolerance ≤60 s; expired token → `401` with re-auth URL. |
| 8.1c | CLI/SDK/CI ↔ Scoped tokens | API tokens scoped to `{ orgId, scopes[] }` from the **canonical closed scope list**: `agents:read`, `agents:write`, `releases:submit`, `analytics:read`, `finance:read`, `support:write`, `webhooks:manage`, `audit:read`, `runs:execute` (`runs:execute` is the portal addition for Studio/CLI test runs). No scope outside this list exists. Hashed at rest (`api_tokens.token_hash`, docs/03), expiring, individually revocable. **Human API-token expiry: default 90 d, maximum 365 d.** Server derives org from the token — client-supplied ids ignored. **Token creation requires the Admin+ org role** (`admin`, `owner`); creating a token with the `finance:read` scope additionally requires **Owner + step-up**; in all cases **requested scope ⊆ grantor's own scope/authority** (a grantor cannot mint scopes they do not hold). | `POST/GET/DELETE /dev/v1/organizations/{orgId}/tokens`; `Authorization: Bearer`. | Unknown/revoked/expired token → `401`; insufficient scope, insufficient grantor role, or scope ⊄ grantor → `403` with required-scope list. `finance:read` creation without Owner + step-up → `403`. Token create/rotate/revoke audited. The closed list contains no review-decision scope: review decisions require an internal Review Console session (§7.2), never a publisher API token. |
| 8.1d | CI ↔ OIDC trusted publishing | CI presents its OIDC ID token; API exchanges for a short-lived (≤10 min) scoped token bound to `{ repo, ref, workflow }` allowlist configured per org. No long-lived secret in CI. | `POST /dev/v1/auth/oidc-exchange` (token in → scoped token out). | Audience/issuer/subject mismatch → `401`, exchange audited. No allowlist entry → exchange denied (fallback: scoped PAT, flagged in UI as legacy). |
| 8.2a | Portal/CLI/SDK/CI/admin ↔ Catalog | **Release orchestrator ONLY** (§5). Callers submit a packed release (JSON/ZIP) + metadata to `/dev/v1`; orchestrator validates, scans, **verifies the publisher/KMS signature** (publisher-held key signed locally by the CLI, or managed-KMS signature — §5/§7.5; platform import-signing is a separate named operator act only), stores, transitions lifecycle, projects snapshot, emits outbox — in one DB transaction where atomic. Portal and CLI never hold catalog DB credentials or publisher private keys. | `POST /dev/v1/organizations/{orgId}/listings/{listingId}/releases`, `POST /dev/v1/organizations/{orgId}/listings/{listingId}/releases/{releaseId}/submit`, `GET /dev/v1/organizations/{orgId}/listings/{listingId}/releases/{releaseId}`, `GET /dev/v1/organizations/{orgId}/listings/{listingId}/releases/{releaseId}/events` (+ OpenAPI from Zod). Idempotency-Key required. | Validation/scan failure → stable error codes (existing validator codes), nothing written except an audit row recording the attempt. Signature verification failure → `422` with stable code, nothing written except audit. Duplicate `(agent,version,hash)` → no-op `200` with existing version. Same version/different hash → `409`. DB down → `503`, no partial write. |
| 8.2b | Storefront (`apps/web`) ↔ Catalog | **Read-only** via `PublishedSnapshot`: a projected read model (one row per published version: summary fields, manifest subset, publisher, price, trust inputs). Storefront BFF reads snapshot; `GET /v1/agents*` shapes from it. Suspension/takedown flips snapshot visibility in the same transaction that suspends (§8.3 fast path). | Existing `/v1/agents`, `/v1/agents/:slug`, `/v1/publishers/:id` contracts, unchanged. | Snapshot projector lag is impossible by construction (same-tx projection); if projection row is missing for a published version, storefront returns `404` and an alert fires (projector invariant test). Storefront never falls back to draft/internal rows. |
| 8.3 | Catalog ↔ Search | **Transactional outbox → relay → search indexer.** Events: `version.published`, `version.suspended`, `version.archived`, `publisher.updated`. Targets: **live ≤60 s** of publish commit; **takedown ≤10 s** of suspend commit (fast-path priority queue). Indexer is an idempotent consumer keyed by `event_id`; replays are no-ops. | Outbox event schema in `packages/contracts` (`{eventId, type, aggregateId, orgId?, occurredAt, payload}`); indexer contract internal. | Relay down → outbox accumulates (bounded alert at depth threshold); publish still succeeds (search is derived data, docs/02 §7). Indexer crash → resume from last `event_id` (at-least-once + dedupe on `event_id`). Takedown fast-path failure → alert + snapshot already hides the version, so exposure window is search-only and alarmed. Stale-index symptom is honest: search may lag ≤60 s; detail pages are snapshot-accurate immediately. |
| 8.4 | Kernel ↔ Portal/manifests | **Scope taxonomy** (existing `PermissionScope {scope, resourcePattern, risk, justification, alwaysRequiresApproval}`) is the canonical taxonomy; portal renders declare-scope UI from it. **Widening flag:** orchestrator diffs new version scopes vs published; any added scope, raised risk, or removed `alwaysRequiresApproval` sets `widening=true` → (a) stricter review tier (senior reviewer + hardware key already required), (b) storefront install/update flows must re-approve (existing frozen-grant mechanism: `frozen_until_reapproved`). | `PermissionScopeSchema` (existing) + `scopeDiff` output in release status. | Taxonomy change mid-flight → releases pinned to taxonomy version at submit; widening computed against published version's taxonomy. Client cannot claim "no widening" — flag is server-computed, ignorable neither by portal nor CLI. |
| 8.5a | Runtime ↔ Portal tests | `run.source` enum (new column, additive) — **canonical closed set of 5**: `production` \| `developer_test` \| `preview` \| `eval` \| `reviewer`. Definitions: `production` = consumer runs including storefront trial dry-runs flagged `trial` (excluded from public denominators; funnel entry); `preview` = named-tester preview-channel runs; `developer_test` = Studio/CLI/CI test runs (dry-run recorders by default; live-test opt-in is a `live_test=true` **flag on `developer_test`**, not a source); `eval` = platform/publisher evaluation runs; `reviewer` = Review Console sandbox runs. Legacy-name mapping is tabled immediately after this integration table. Each source maps to a **budget account** (ledger sub-account per org per source); dry-run recorders are recorder-only (existing trial machinery: no real tool/model calls, recorded outcomes). | `runs.source` + `POST/GET /dev/v1/organizations/{orgId}/listings/{listingId}/tests`, `GET /dev/v1/organizations/{orgId}/listings/{listingId}/tests/{testId}` (create/list/get). | Budget exhausted → run creation `402` with per-source balance (existing envelope). Dry-run recorder failure → run `failed` with `recorder_error`, no charge (dry-runs are free or test-credit only, §11). Unknown `run.source` value → rejected at Zod boundary (closed set). |
| 8.5b | Publisher ↔ Live-test opt-in | **Opt-in flag per org + per test run**: a live test is a `developer_test` run with **`live_test=true`** (a flag on `developer_test`, not a separate source) and spends real (test-mode) credits from the org's `developer_test` budget; requires explicit confirmation showing estimated cost; kill-switch checked at enqueue and every hop (existing). | `POST /dev/v1/organizations/{orgId}/listings/{listingId}/tests` with `{source: developer_test, live_test, confirmCostMinor}`; org setting `live_tests_enabled`. | Opt-in off → live-test create `403` with link to settings. Hold fails (insufficient) → `402`, no run created. Kill switch on → `409 kill_switch_active`. Every live-test run is visible in run history labelled `developer_test` + `live_test=true`. |
| 8.6a | Tool gateway ↔ Publisher private tools | Publisher registers a **private MCP/tool endpoint** (HTTPS URL + scopes). Registration is SSRF-checked with the existing egress guard (https-only, private/metadata ranges blocked, DNS-rebinding defense, injected-resolver tests) *before* the endpoint is stored as usable. Execution goes through the gateway + vault (existing), kernel-checked per call. | `POST /dev/v1/organizations/{orgId}/private-tools` (register), `POST /dev/v1/organizations/{orgId}/private-tools/{toolId}/test`. | SSRF check fail → `422 ssrf_rejected` with plain-language reason, endpoint stored disabled (reason shown). Runtime egress block → tool call denied by policy, audited. Publisher cannot register endpoints reachable only via redirect-to-private (redirects re-validated per hop). |
| 8.6b | Model gateway ↔ Portal/metadata | Capability tiers (existing `CapabilityTierSchema`: `fast-small`, `balanced`, `deep-reasoning`) declared per agent version; gateway meters tokens → minor units per run (existing usage-based costing), attributed to the run's source budget account (§8.5). Absent provider key → honest `not_configured` (existing `/v1/meta` pattern). | `modelTier` in manifest (existing); usage events on runs (§6). | Provider timeout/429/malformed → bounded retries with backoff+jitter, run fails with friendly explanation; metered-to-failure tokens charged to source budget (dry-run: nothing). Tier unavailable → run fails, never silently downgrades tier without recording it. |
| 8.7 | Eval harness ↔ Portal/storefront | **Split ownership.** **Mandatory baselines are platform-owned, uneditable, and gating**: the platform runs baseline suites (dry-run through runtime, existing harness) on submitted/published versions; publishers cannot edit, disable, or cherry-pick baselines. **Publisher suites are publisher-owned**: publishers may author suites and **run them in Studio**, and publisher suites are **gating at `evaluating`** (their pass/fail participates in the evaluating gate alongside the mandatory baselines). Scores stored in `eval_results` with suite version + reproducibility note. An **LLM judge is advisory-only** — it never gates and never publishes scores — until the calibration gate passes. Storefront badges read from records only (§8.9). | `GET /dev/v1/organizations/{orgId}/listings/{listingId}/evals` (read); `POST /dev/v1/organizations/{orgId}/listings/{listingId}/evals` (run publisher suite in Studio); platform baseline run endpoint remains internal/admin-gated (existing). | Eval infra down → scores absent (UI shows "Not evaluated yet", never a fabricated score). Non-reproducible suite (deterministic provider) → flagged `reproducibility: flaky`, excluded from badges until re-run passes. Publisher attempt to edit/disable a mandatory baseline → `403`. LLM-judge output shown only as advisory, never as a gating score or published badge input, until calibration gate passes. |
| 8.8a | Billing ledger ↔ Finance module | Ledger (existing double-entry) → **publisher payable** (accrued revenue share per org, computed server-side from capture/refund rows) → **statements** (immutable monthly documents) → **test payouts** (test-mode only until live keys; §11). | `/dev/v1/organizations/{orgId}/earnings` (payable/accrued), `/dev/v1/organizations/{orgId}/statements`, `/dev/v1/organizations/{orgId}/payouts`. Amounts integer minor units. | Ledger imbalance → reconciliation job (§8.8b) halts payout and alerts; payable shows "reconciliation pending", never a guessed number. Statement generation is idempotent per `(org, period)`. |
| 8.8b | Finance ↔ Reconciliation job | Nightly (and on-demand) job: ledger sums = 0 per tx, payable = sum(captures) − refunds − fees, provider events ⊆ ledger. Mismatches → hold payouts, create operator task, audit. | Internal job + operator dashboard surface. | Mismatch → payouts paused automatically (fail-closed), alert with the offending tx ids. No auto-"fix" entries: corrections are new `adjust` transactions (existing rule). |
| 8.9a | Reviews ↔ Portal | Consumers review installed agents (existing: **unique per `(userId, agentId)`**, not per-workspace; verified-run computed server-side). Publishers respond via `/dev/v1` (one response per review, editable within window, attributed to org). Responses are plain-text (sanitized markdown policy as storefront). | Existing `/v1/agents/:slug/reviews` + new `POST /dev/v1/organizations/{orgId}/listings/{listingId}/reviews/{reviewId}/response`. | Response on other's agent/listing → `404`. Review deleted by author → response hidden with it, aggregates recomputed (existing). Spam/abuse → rate limits + triage (existing A12 controls). |
| 8.9b | Trust badges ↔ Records | Badges (Verified publisher, Evaluated, Success rate) derive **only** from records: publisher verification state, eval results, run-derived stats with sample size + date (existing trust-score rules: null <10 samples). Portal preview and storefront render the same derivation function. | `packages/contracts` trust schemas; server-computed fields. | Missing data → badge absent with "Not enough data yet" copy path; never defaults to a positive claim. Client-supplied badge fields rejected at the boundary (strict Zod). |
| 8.10a | Notifications ↔ Portal/Email/Webhooks | One notification service, three sinks: in-app (existing per-member notifications — today a **direct-insert table with no outbox/dedupe key**; under the portal it becomes only a consumer sink of the new transactional outbox, §9 — the notifications table is **not** the transactional outbox), email (SMTP adapter; absent ⇒ honest `not_configured` **adapter** state, existing pattern — `not_configured` is a provider-adapter state, not a `payments_mode` value), publisher webhooks (new `WebhookDelivery`: signed, retry with backoff, dedupe on `event_id`). Events enter via the PG transactional outbox (§9). | `NotificationSchema` (existing) + webhook envelope `{eventId, type, …}` with HMAC signature. | Email unconfigured → in-app still delivered; UI states email not configured (never claims sent). Webhook endpoint down → retries (bounded, exponential backoff + jitter) then dead-letter with publisher-visible delivery log. Duplicate events → dedupe on `event_id` at every sink. |
| 8.10b | Audit ↔ All modules | Shared hash-chained `audit_events` (existing). Portal, review, finance, token, preview, and live-test actions all write rows in their module transactions. **Audit export exists today; an audit verify function does NOT exist today.** Chain verification (proposed new job/function) will cover portal rows too once built. | Existing `/v1/audit` + `/dev/v1/organizations/{orgId}/audit` (org-scoped read). | Audit write failure → domain transaction rolls back (audit is in-tx, not best-effort) — a mutation that cannot be audited does not happen. Once chain verification exists: verification failure → alert + operator runbook. Until then, verification is unavailable and must not be claimed. |
| 8.10c | Preview ↔ Storefront components | **Listing Preview**: portal mints a **signed, expiring token** (`{listingId, versionId, orgId, exp ≤15 min}`, HMAC with server secret) encoding a draft listing; the preview URL renders the **real storefront detail components** (`packages/ui` Stage 2) against draft data via `/dev/v1/preview/:token` (BFF). Token is revocable (org-level kill), single-listing, session-bound to an **organization member**, never grants install/run. **Decision: Editor preview is signed expiring token, ORGANIZATION MEMBERS ONLY (session-bound); anonymous-with-token is REJECTED.** | Preview token (JWT-shaped, HMAC-SHA256); preview render = storefront `AgentDetail` components. | Expired/revoked/malformed token → `410`/`401` with plain-language expiry copy. Token presented without a session, or by a non-member of the token's org → `401`/`403` (anonymous-with-token never renders). Token for org A's listing presented in org B's member session → `403`. Preview data never reaches search/snapshot. |
| 8.10d | Observability ↔ Audiences | **Publisher: own-agent aggregates only** (Analytics module, org-scoped queries, k≥10 suppression, §10). **Operator: platform dashboards** (ops metrics, outbox depth, reconciliation status, audit verification). Structured logs with request/run ids; publisher never sees operator internals (stack traces, other orgs, provider keys). | `/dev/v1/organizations/{orgId}/analytics` (publisher query, org-nested) vs `/v1/internal/metrics*` (operator, internal network). | Query without org scope → server refuses (scope derived from session/token, never client-supplied). Suppressed cells → "Too few workspaces to show" copy, not 0. |

**`run.source` legacy-name migration mapping (§8.5a).** The old 7-value names below are retired; migration maps them onto the canonical 5-value closed set — they are not valid `run.source` values after migration:

| Legacy value | Canonical `run.source` |
|---|---|
| `consumer_install` | `production` |
| `trial_dry_run` | `production` + `trial` flag |
| `publisher_dry_run` | `developer_test` |
| `publisher_live_test` | `developer_test` + `live_test=true` |
| `ci_test` | `developer_test` |
| `eval_platform` | `eval` |
| `support_replay` | `reviewer` |

### 8.1 detail — org tenant migration (orgs layered beside workspaces, reversible)

Current state: workspace is the (consumer) tenant; `organizations` exists only as a docs/03 design sketch; **no `org_id` column and no RLS policies in code (verified: no `CREATE POLICY` in migrations 0000–0016)**. Portal publishers need an org tenant layered **beside** workspaces — workspaces stay the consumer tenant (installs, runs, billing); the org is the publisher tenant (listings, releases, finance, analytics). The org does not replace or own the workspace tenant. Migration path (each step independently shippable and reversible):

1. **Additive schema:** `organizations`, `org_members`; `workspaces.organization_id` nullable FK (consumer linkage only); `publishers.organization_id` nullable; publisher-owned agents/listings `organization_id` nullable. No behaviour change. *(Reversible: drop columns.)*
2. **Backfill (consumer linkage only):** each existing personal workspace gets a 1:1 org (owner = workspace owner) **for consumer linkage only** — this links a workspace to an org record; it does not make the org the consumer tenant and does not grant org-data access. **Pre-existing publisher-owned agents/listings are NOT backfilled to an org: they keep `organization_id` NULL = platform-operated until claimed by an Owner action in the D1 migration.** Idempotent backfill script, row-count verified.
3. **No dual-read workspace-owner fallback:** the service layer resolves org from org membership for org data. Authz for org data uses the **org role only** — workspace role/ownership **never** satisfies an org check, and org role never satisfies a workspace check. There is no dual-read period in which a workspace owner passes an org check by fallback. Portal reads/writes go through org-scoped queries.
4. **RLS in migration 0017 (one tested pass):** verified no `CREATE POLICY` exists in migrations 0000–0016 today (RLS is not an existing platform invariant). Migration **0017 adds both workspace and org policies in one tested pass**: `ENABLE ROW LEVEL SECURITY` + org policies `organization_id = current_setting('app.org_id')` on org-scoped tables, and the workspace policy, together. Generated cross-tenant tests (docs/03 §5 pattern) cover workspace and org tables in the same pass. API sets both GUCs per request after auth.
5. **Enforcement (no blanket legacy NOT NULL backfill):** new org-scoped publisher rows require `organization_id`. Legacy publisher-owned rows remain `organization_id` NULL = platform-operated until claimed by an Owner action in the D1 migration (no automatic publisher-to-org linking, no forced NOT NULL over unclaimed legacy rows). The direct-workspace-owner fallback does not exist at any step.

Rollback: steps 1–3 are additive (stop reading org columns); step 4 (migration 0017) disables the new policies; the D1 Owner-claim/enforcement tightening is the point-of-no-return and gets its own ADR + backup/restore drill (existing M13 drill pattern). See §13.4 for alternatives.

### 8.3 detail — search outbox targets

Publish-to-searchable ≤60 s (p95 relay+index budget: outbox commit → relay poll ≤5 s → index ≤30 s → headroom for retries). Takedown-to-unsearchable ≤10 s (priority lane: relay polls the fast lane every 1 s; indexer deletes by `(agent, version)` key before processing queued publishes for that aggregate). Snapshot visibility is immediate in both cases (§8.2b) — search lag never exposes a suspended version on detail pages; search results themselves filter by snapshot visibility as a second line of defence.

### 8.4 detail — kernel taxonomy and widening

The taxonomy is the existing `PermissionScope` + kernel risk levels (`low|medium|high`, `alwaysRequiresApproval`). Portal scope-picker UI, validator cross-checks (declared vs tool-graph, threat A6), install-time permission review, and the widening diff all consume the *same* schema from `packages/contracts`. Widening consequences: stricter review tier (senior reviewer required — enforced by Review module, not just UI), and storefront re-approval (existing frozen-grant flow) before existing installs run the new version. Narrowing or unchanged scopes take the standard tier and no re-approval.

---

## 9. Transactional outbox design

**Chosen design (see §13.1 for alternatives): Postgres outbox table + dedicated relay worker.**

```text
outbox_events
  id            uuid PK            -- event_id, idempotency key everywhere downstream
  aggregate_type text              -- 'agent_version' | 'run' | 'ledger_tx' | 'review' …
  aggregate_id   uuid
  type           text              -- 'version.published' | 'version.suspended' | 'run.completed' …
  org_id         uuid NULL         -- tenant for scoping; NULL = platform-global (catalog)
  payload        jsonb             -- Zod-validated at write; consumers re-validate
  created_at     timestamptz
  published_at   timestamptz NULL  -- relay stamps on successful fan-out enqueue
  attempts       int
  last_error     text NULL         -- message only, never secrets/payloads
  INDEX (published_at, created_at) -- relay scan
  INDEX (aggregate_type, aggregate_id, created_at)
```

- **Write path:** domain mutation + outbox insert in **one transaction**. If the outbox insert fails, the mutation rolls back. Payloads are validated by the same Zod schemas consumers use (contract test at write).
- **Relay:** worker polls (`SELECT … WHERE published_at IS NULL ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 500`), fans out to consumers (search indexer, analytics stream, webhook delivery, notification sinks), stamps `published_at`. Runs as its own process (existing worker pattern); multiple relay replicas safe via `SKIP LOCKED`.
- **Fast lane:** takedown events (`version.suspended`, `version.archived`, `report.takedown`) are written with `priority=high` (extra column or separate partial-index scan); relay processes high-priority rows first every 1 s → meets the ≤10 s budget with margin.
- **At-least-once + idempotent consumers:** every consumer dedupes on `event_id` — the dedupe key name is `event_id` everywhere (unique index on consumer-side `processed_events(event_id)` or natural-key upsert). Relay crash between fan-out and stamp → re-delivery → consumer no-op. This is the same discipline as billing webhooks (existing). There is no notifications dedupe key today: notifications today are a direct-insert table with no outbox, so no such claim is based on it.
- **Retention:** published rows kept 90 days (replay/debug), then archived to object storage and pruned. Unpublished-row depth alert thresholds: warn >10k, page >50k.
- **Ordering:** per-aggregate ordering preserved (single-key partition by `aggregate_id` at consumers; relay preserves `created_at` order within a batch). Cross-aggregate ordering is *not* promised — consumers must tolerate out-of-order (existing webhook posture).

This replaces nothing: the existing **direct-insert notifications table becomes one consumer sink only** under the new portal outbox — the notifications table is **not** a transactional outbox and provides no outbox/dedupe semantics today. pg-boss is **not current infrastructure** and is not adopted here (no pg-boss-as-current claim; §13.1 records it only as a rejected alternative). The canonical mechanism is the PG outbox + relay above. The design deliberately avoids a new broker (§13.1).

---

## 10. Event / analytics pipeline (brief §5.5)

```text
domain tx ──► outbox ──► relay ──► event stream (append-only, partitioned by day)
                                      │
                                      ├─► search indexer (fast lane for takedowns)
                                      ├─► hourly rollups ──┐
                                      ├─► daily rollups ───┤──► OLAP store ──► publisher aggregates (own-agent)
                                      └─► webhook delivery ┘                └─► operator dashboards
```

### 10.1 Events and privacy

Every event carries: `event_id`, `type`, `occurred_at`, `aggregate_id`, `org_id` (where applicable), and a **pseudonymized workspace id**:

```text
workspace_pseudo_id = HMAC-SHA256(key = per-publisher salt, msg = workspace_id)
```

- The salt is generated per publisher org, stored in the vault envelope system (existing KEK/DEK), rotatable (rotation re-pseudonymizes stream partitions; old partitions keep old salt version tagged on the row).
- Raw `workspace_id` **never** enters the stream or OLAP store. Run/install detail stays in Postgres (system of record); analytics holds only pseudonyms + aggregates.
- This gives publishers stable longitudinal views of *their* agents' audiences without the platform creating a cross-publisher workspace-tracking asset.

### 10.2 Rollups and suppression

- **Hourly rollups** per `(agent_id, version_id, hour_bucket, metric)`: installs, runs, success/failure, cost (minor), eval completions.
- **Daily rollups** per `(agent_id, day, metric)` + `(publisher_id, day, metric)` for portfolio views.
- **k≥10 suppression:** any rollup cell whose distinct-pseudonym count is `<10` is stored as `suppressed=true` with counts nulled. Publisher API returns the suppression state ("Too few workspaces to show") — never the count, never a zero that implies emptiness. Operator alerting may see suppression flags (not the suppressed counts).
- Rollup writers are idempotent (`INSERT … ON CONFLICT (keys) DO UPDATE` from recomputed windows); any window can be recomputed from the stream — rollups are derived data, never hand-corrected (docs/02 §7).

### 10.3 OLAP store — recommendation and tradeoffs

**Recommendation: PostgreSQL partitioned tables first (TimescaleDB only if measured pain), ClickHouse deferred.** Reasoning:

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| **Postgres partitioned tables** (range-partition by day, BRIN + composite indexes) | Zero new infra (already running PG18); same SQL dialect/tooling/backups; joins to system-of-record during reconciliation; sufficient at expected scale (rollups are pre-aggregated — OLAP holds ~agent×day×metric rows, not raw events) | Analytical scans compete with OLTP on one node; very large raw-event scans slow | **Adopt now.** Partition by day; move raw stream partitions to object storage after 90 d. |
| **TimescaleDB** (hypertables + compression) | Native time-series ergonomics, columnar compression, continuous aggregates | Extension ops burden (upgrade cadence, restore complexity); still PG-bound CPU | **Adopt only if** rollup query p95 exceeds budget on partitioned PG (recorded trigger). |
| **ClickHouse** | Best raw-event scan performance; columnar by design | New cluster to operate (replication, backups, upgrades); second query dialect (SQL-ish but different); joins to PG become app-level | **Defer.** Revisit trigger: raw-event retention or ad-hoc publisher queries exceed PG capacity *after* rollups — i.e., when we must query events, not aggregates. |

The deciding insight: publishers query **aggregates**, not raw events. Pre-aggregated rollups in partitioned Postgres are comfortably enough, keep one backup story, and avoid operating a second database before the portal has users. The ADR for this choice (§13.2) records the revisit triggers so the deferral is a decision, not an accident.

### 10.4 Observability split (restated as a pipeline property)

Publisher aggregates are computed by the Analytics module with `WHERE org_id = :session_org` (server-derived) over rollup+snapshot joins; the query layer rejects unscoped aggregate reads. Operator dashboards query platform rollups from the internal network. Logs/metrics follow the same split: publishers see their agents' outcome metrics; operators see pipeline depth, relay lag, reconciliation status, and audit-chain health.

---

## 11. Environments, feature flags, and the Test-mode chip rule

### 11.1 Environments and flags

All flags live in **validated config** (env → Zod-parsed config object at boot; no hidden globals, no client-settable flags). Changing a flag requires a deploy or an operator action that is itself audited.

| Flag / setting | Values | Effect |
|---|---|---|
| `payments_mode` | `test` \| `live` **only** | Selects payment adapter. `test`: existing test-mode provider (HMAC webhooks, fake cards surface labelled test). `live`: **requires** live provider keys + reconciliation job green + owner approval — cannot be enabled by config alone without the keys (adapter reports `not_configured` honestly, existing pattern). Clarifying parenthetical: `not_configured` belongs to **provider adapters** (it is an adapter-reported state); it is **not** a `payments_mode` value — `payments_mode` is only ever `test` or `live` (no test-mode or not-configured variants as `payments_mode` values). |
| `dev_test_credits_enabled` + allowances | per-org allowance (minor units/day) | Org owners may grant test credits to their workspaces for development/live-tests. Allowances are ledger `grant` transactions (audited, capped, expiring). |
| `live_tests_enabled` (per org) | `true` \| `false` (default `false`) | Master opt-in for §8.5b live-test spends. |
| `portal_<feature>` rollout flags | `off` \| `org_allowlist` \| `on` | Gradual rollout per feature (preview, analytics, finance). Evaluated server-side from org id; client receives only the resolved capability set. |
| `sandbox_enabled` / kill switches | existing workspace kill switch + platform kill switch | Platform kill switch halts *all* new runs and live-tests (audited, ≤5 s propagation — existing timing-tested behaviour). |

### 11.2 Test-mode chip rule (hard rule, review-enforced)

**Whenever `payments_mode=test` (or an allowance/credit is test credit), every surface that displays money, credits, charges, payable, or payout state MUST show a "Test mode" chip** adjacent to the amount, and every consequential copy (payout setup, live-test confirm, statement download) must state amounts are test values. This applies to portal finance pages, live-test cost confirmations, statements (PDF watermark "TEST"), and payout-status views. A design-review checklist item + a render test (flag on → chip present in snapshot tests) enforce it. No surface may imply real charges while in test mode. (Mirror of the existing honest-`not_configured` states: absence of live keys already renders "payments not configured" — `not_configured` is a provider-adapter state, not a `payments_mode` value (`payments_mode` is only `test`\|`live`); the chip covers the present-but-test case.)

---

## 12. Deployment topology and security boundaries

### 12.1 Topology

```mermaid
flowchart TB
    subgraph Public["Public ingress (TLS)"]
        DEVAPP["apps/developer<br/>portal + docs"]
        WEBAPP["apps/web storefront<br/>(existing)"]
        APIEDGE["apps/api /v1 + /dev/v1<br/>(DevGateway fronts /dev/v1)"]
    end
    subgraph Private["Private / internal network"]
        RVWAPP["apps/review<br/>NO public ingress"]
        WORK["workers: relay, rollups,<br/>webhooks, reconciliation, evals"]
        PGDB[("PostgreSQL 18<br/>+ outbox + RLS (0017)")]
        OLAPDB[("OLAP (partitioned PG<br/>schema or instance)")]
        SANDBOX["WSL2 sandbox<br/>(today) → microVM<br/>(future ADR)"]
    end
    DEVAPP --> APIEDGE
    WEBAPP --> APIEDGE
    RVWAPP -.->|"VPN / private subnet<br/>+ mTLS"| APIEDGE
    APIEDGE --> PGDB
    APIEDGE --> OLAPDB
    WORK --> PGDB
    WORK --> OLAPDB
    APIEDGE -->|"runs only"| SANDBOX
    SANDBOX -->|"egress proxy allowlist"| NET["Public web<br/>(allowlisted domains)"]
```

- **Public tier:** `apps/developer`, `apps/web`, `apps/api` edge. No tier here holds DB credentials beyond the API's scoped connection; browser apps hold none.
- **Private tier:** `apps/review`, workers, databases, sandbox. Review console reachable only via private network policy + SSO/hardware key (§7.2). Workers have no ingress.
- **Sandbox boundary unchanged:** agent code runs only in the WSL2 sandbox (ADR-0004) with no direct network; egress via the policy proxy. Portal/CI-triggered runs are indistinguishable to the sandbox except for `run.source` attribution.
- **Data tier:** Postgres is the system of record *and* the outbox host (§9). OLAP starts as partitioned tables in the same cluster (separate schema/database to allow later extraction), extracting to Timescale/ClickHouse only on recorded triggers (§10.3).

### 12.2 Security boundaries summary

Full treatment: `docs/06-threat-model.md` (platform) and portal `09-threat-model.md` (**exists now**; this section is the architecture-level summary it elaborates). Boundaries, in order of the data flow:

1. **Internet → portal/storefront:** all input hostile; Zod at every boundary; strict objects (unknown fields rejected); CSRF (double-submit + Origin) for cookie mutations; API-token requests origin-checked anyway.
2. **Browser → API identity:** server-derived identity only; client ids never trusted; cross-tenant/cross-org → `404`.
3. **Org tenant boundary (new):** service authz + Postgres RLS (`app.org_id` + `app.workspace_id` GUCs) via **migration 0017, which adds workspace + org policies in one tested pass** (verified: no `CREATE POLICY` in migrations 0000–0016 today — RLS is not an existing invariant), generated cross-tenant tests per table (docs/03 §5 pattern).
4. **Review boundary (new):** private-network deployable + SSO + hardware key + server-side reviewer check on every decision call; self-approval impossible; break-glass audited.
5. **Catalog write boundary:** Release orchestrator is the sole writer; publisher release signing uses **publisher-held private keys (CLI signs locally) OR a managed KMS key (private key never leaves KMS)** — the platform stores public keys + trust state and verifies, and platform import-signing is a separate named operator act (§5/§7.5); published immutability by DB trigger.
6. **Preview boundary (new):** signed expiring tokens, **organization members only, session-bound (anonymous-with-token rejected)**; preview renders public-shaped data only; no install/run capability.
7. **Sandbox/egress boundary:** unchanged (ADR-0004); publisher tool endpoints SSRF-validated at registration *and* per-hop at call time.
8. **Money boundary:** ledger append-only; reconciliation fail-closed on payouts; test-mode chip rule (§11.2); no card data stored (provider refs only, existing).
9. **Audit boundary:** hash chain across portal actions; in-transaction audit writes; chain verification job proposed (today: export only — a verify function does not exist yet, §8.10b).
10. **Observability boundary:** publisher aggregates org-scoped + k-suppressed; operator surfaces internal-only.

---

## 13. The four biggest decisions — alternatives considered

### 13.1 Transactional outbox technology

| Option | Tradeoffs | Decision |
|---|---|---|
| **A. Postgres outbox table + relay worker (chosen)** | Zero new infra; atomicity by transaction; relay is trivially scalable (`SKIP LOCKED`); debuggable with SQL | **Chosen.** Fits ADR-0002 (the database already running does the job) without adopting pg-boss. pg-boss is **not current infrastructure** — no pg-boss-as-current claim is made anywhere in this document; the PG outbox + relay is canonical. |
| B. pg-boss transactional outbox | Proven library; scheduling/retries built in | Viable second (alternative considered, **not** current infrastructure). Rejected for now: we need fan-out to multiple independent consumers with per-consumer dedupe on `event_id` and a priority lane — a bespoke relay over a plain table is simpler to reason about and test. Revisit if relay operational burden appears. |
| C. Kafka / Redpanda stream | True streaming, replay, schema registry | Rejected: new cluster to operate on a disk-constrained host (13.3 GB free at planning; ADR-0003 no-Docker posture), no consumer need yet (rollup windows are hourly/daily; fast lane is one topic's worth of behaviour). Revisit trigger: >1M events/day sustained or multi-region consumers. |
| D. Direct synchronous fan-out (publish → index inline) | Simplest | Rejected: couples publish latency/availability to search; no replay; takedown budget unprovable under load. This is today's pre-portal posture — the portal makes it untenable at scale. |

### 13.2 OLAP store

See §10.3. **Decision: partitioned Postgres now; TimescaleDB on measured pain; ClickHouse deferred** with recorded triggers. Key insight: the portal's analytical queries are over pre-aggregated rollups (agent×day×metric), whose cardinality is tiny next to raw events; operating a second database before there are publishers would be speculative infrastructure. The cost of deferring is a future migration of rollup tables (bounded, scriptable); the cost of choosing early is permanent operational surface.

### 13.3 `packages/ui` extraction staging

| Option | Tradeoffs | Decision |
|---|---|---|
| **A. Staged: tokens+primitives → console components (chosen)** | Each stage visually a no-op in `apps/web` (baselines identical); portal gets the system early; risk contained | **Chosen.** Gate: unchanged Playwright baselines per stage. |
| B. Big-bang extraction (all components at once) | Faster to "done" on paper | Rejected: any pixel regression across the verified storefront is hard to attribute; blocks portal work until the big move lands green. |
| C. Duplicate components in `apps/developer` | Zero risk to `apps/web` | Rejected: two token systems diverge; trust copy/components must be identical across storefront and portal (preview renders *real* storefront components — duplication breaks §8.10c). |

### 13.4 Org tenancy migration path (from workspaces)

| Option | Tradeoffs | Decision |
|---|---|---|
| **A. Layered additive migration: orgs beside workspaces → 1:1 consumer-linkage backfill only (legacy publisher-owned rows stay `organization_id` NULL = platform-operated until D1 Owner claim) → no dual-read workspace-owner fallback → RLS in migration 0017 → enforcement without blanket legacy NOT NULL (chosen, §8.1)** | Portal can ship on org-scoped service queries before RLS; every step reversible until the D1 claim; existing workspace (consumer tenant) data untouched in shape; org checks never satisfied by workspace checks | **Chosen.** Migration 0017 adds workspace + org RLS policies in one tested pass and lands before external publishers onboard at scale (verified: no `CREATE POLICY` in migrations 0000–0016 today). |
| B. Big-bang: rename workspace→org, re-key everything | Conceptually clean | Rejected: workspaces are also the *consumer* tenant (installs, runs, billing); publishers need orgs *in addition*, owning listings — conflating the two breaks the consumer model. Also highest migration risk. |
| C. Portal-only tenancy (orgs only in portal layer, workspaces unchanged) | No DB migration to platform tables | Rejected: tenant isolation would rest on service checks alone, permanently. Verified: **no RLS policies exist today** (no `CREATE POLICY` in migrations 0000–0016) — RLS in docs/03 is an intent, **not** an existing platform invariant; migration 0017 adds workspace + org policies in one tested pass and portal data joins it there (§8.1). |
| D. Big-bang RLS enablement on day one | Strongest isolation earliest | Rejected: enabling RLS across all tenant tables in one migration, before org columns exist, forces a flag-day with no additive steps first. |

---

## 14. Open risks and questions (owner decisions needed)

1. **Live payments go-live criteria.** `payments_mode=live` + real payouts need provider selection, KYC/assistant-provider choice, and tax/document requirements — none decided. *Proposal:* stay test-mode until reconciliation + statement flows are proven with publishers; live switch requires its own ADR + owner approval (§11.1).
2. **IdP choice for SSO/OIDC federation.** First-party vs external (e.g. Auth0/Okta/Keycloak self-host) affects cost, data residency, and hardware-key story for reviewers. *Unknown until owner decides;* the design isolates the choice behind JWKS validation so it can be made late.
3. **OLAP extraction timing.** Partitioned-Postgres-first is decided (§13.2), but the raw-event retention window (90 d in-stream, then archive?) and publisher query latency budget need owner sign-off before rollup jobs are tuned.
4. **Sandbox hosting beyond WSL2.** WSL2 is the current proven boundary (ADR-0004) but is a single-host posture. Portalscale (CI load, publisher live-tests) may need gVisor/Firecracker; that ADR is out of scope here but the `run.source` budget accounting (§8.5) is designed so capacity can be bought per-source when it lands.
5. **Preview-link model (decided).** Editor preview is a signed expiring token (≤15 min, as written in §8.10c), **organization members only, session-bound; anonymous-with-token is REJECTED by decision.** This is no longer an open question: there is no anonymous preview variant anywhere in this design (§8.10c, §12.2). Stakeholder review therefore happens inside an organization-member session, not via a shareable anonymous link.

---

## 15. Follow-ups (ADRs and companion docs this architecture requires)

| # | Artifact | Purpose |
|---|---|---|
| ADR-0008+ | Portal supersedes ADR-0005 (publisher surfaces) | Records the scope change this document assumes. Numbering is consistent: **ADR-0007 = companions missing / in-repo record adopted** (see Companions note, top of this document); **portal ADR numbering continues 0008+**, so the portal-supersession ADR is ADR-0008 or later. |
| ADR | Org tenancy + RLS migration (§8.1/§13.4) | RLS via migration 0017 (workspace + org policies in one tested pass); one-way-door flag at the D1 Owner-claim/enforcement step; backup/restore drill required. |
| ADR | Transactional outbox (§9/§13.1) | Relay ownership, retention, alert thresholds. |
| ADR | OLAP store (§10.3/§13.2) | Partitioned PG now; Timescale/ClickHouse triggers. |
| ADR | `packages/contracts` adopted as portal contract (§7.4) | No-rename decision + `/dev/v1` additive schema policy. |
| 09 | Portal threat model | Elaborates §12.2 per component (STRIDE + portal abuse cases). **Exists now** (`09-threat-model.md`). |
| — | `/dev/v1` OpenAPI + contract tests | Generated from Zod in `packages/contracts`; OpenAPI no-diff CI gate is **planned** (no such CI step exists today). |

**Verification checklist for this document's claims:** C4 diagrams render (mermaid); every §8 row traces to an existing service or a labelled new component; baseline facts (§1) match `PROGRESS.md` at `0da6ac2`; no claim of live payments, orgs, RLS, outbox, or OLAP as *existing* — all are marked proposed/new.
