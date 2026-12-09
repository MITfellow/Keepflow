# 03 — Data model

PostgreSQL is the system of record. All money in integer minor units (ISO 4217 minor units), all timestamps `timestamptz` UTC. Tenancy: **workspace** is the tenant boundary; every tenant-scoped table carries `workspace_id` and is protected by server-side authorization checks today; row-level security policies do NOT yet exist in migrations — planned (portal migration 0017 adds workspace+org policies). Schema implemented with Drizzle + SQL migrations.

## 1. Entity diagrams

### 1.1 Identity and tenancy

```mermaid
erDiagram
    users ||--o{ sessions : "expires, rotated"
    users ||--o| passkeys : "webauthn credentials"
    users ||--o| totp_secrets : "encrypted secret"
    users ||--o{ workspace_members : "role"
    organizations ||--o{ org_members : "role"
    organizations ||--o{ workspaces : "optional parent"
    workspaces ||--o{ workspace_members : ""
    workspaces ||--o{ api_tokens : "scoped, hashed"
    workspaces ||--|| workspace_settings : "kill switch, prefs"

    users { uuid id citext email_uniq "argoned at auth" timestamptz created_at }
    sessions { uuid id uuid user_id text hashed_token timestamptz expires_at timestamptz last_seen_at }
    passkeys { uuid id uuid user_id text credential_id bytea public_key text device_label }
    totp_secrets { uuid id uuid user_id bytea secret_encrypted timestamptz confirmed_at }
    workspaces { uuid id text name bool is_personal uuid organization_id timestamptz created_at }
    workspace_members { uuid id uuid workspace_id uuid user_id enum role "owner|admin|member|viewer" }
    organizations { uuid id text name }
    org_members { uuid id uuid organization_id uuid user_id enum role }
    api_tokens { uuid id uuid workspace_id uuid user_id text name bytea token_hash text scopes[] timestamptz expires_at timestamptz revoked_at }
    workspace_settings { uuid id uuid workspace_id bool kill_switch_enabled text default_approval_mode text locale text theme }
```

**Notes**
- Sessions store only hashed tokens; rotation invalidates the old row (R-002).
- `workspace_members.role` + `org_members.role` feed the role matrix (R-009); R-078 precedence reads org → workspace → agent.
- Personal workspace created in the same transaction as user signup (R-001).

### 1.2 Catalog and content

```mermaid
erDiagram
    publishers ||--o{ agents : ""
    agents ||--o{ agent_versions : "immutable once published"
    agent_versions ||--o| manifests : "jsonb, validated"
    agent_versions ||--o{ package_scans : "scan results"
    agent_versions ||--o{ reviews : ""
    agents ||--o{ installations : "workspace pinned version"
    agents ||--o{ reports : "user reports"
    agents }o--o{ categories : "controlled taxonomy"
    agents ||--o{ agent_tools : "declared tools (from manifest)"
    teams ||--o{ team_members : "DAG nodes"
    tools ||--o{ tool_connections : "per workspace"
    editorial_stories ||--o{ editorial_refs : "embedded agents/teams"

    publishers { uuid id text name text bio bool operator_verified text trust_score_method_version }
    agents { uuid id text slug "unique" uuid publisher_id text name text tagline text content_rating jsonb metadata }
    agent_versions { uuid id uuid agent_id text semver enum state enum review_source jsonb manifest_raw text changelog timestamptz published_at "unique(agent,semver)" }
    manifests { uuid id uuid version_id int manifest_version "jsonb payload + content_hash" }
    package_scans { uuid id uuid version_id jsonb findings enum status "passed|blocked" timestamptz scanned_at }
    categories { text id "unique" text label }
    agent_tools { uuid id uuid agent_id text tool_id enum requirement "required|optional" }
    teams { uuid id text slug text name text workflow_summary bigint budget_minor jsonb limits }
    team_members { uuid id uuid team_id uuid agent_id int position jsonb handoff_type "acyclic enforced" }
    tools { uuid id text slug text name enum type "integration|skill|connector|browser|runtime|knowledge" jsonb oauth_config_ref }
    editorial_stories { uuid id enum kind text slug text title text front_matter_md text body_md enum state timestamptz published_at }
    editorial_refs { uuid id uuid story_id enum ref_type uuid ref_id int position }
    reports { uuid id uuid agent_id uuid version_id uuid reporter_id enum reason text details enum state "open|triaged|resolved|dismissed" text internal_notes }
```

**Invariants (enforced by constraints + service + tests)**
- `agent_versions` content is append-only after `published` — SQL trigger rejects UPDATE of content columns; state changes go through the transition table (R-024, R-025).
- `slug`, `(agent_id, semver)` unique; `manifest` validated by `packages/validator` before insert (R-020).
- `editorial_stories.body_md` rendered through the sanitizer; raw HTML stripped (R-028).
- No free-floating score columns writable by app code — eval/review aggregates derive from child rows (R-153).

### 1.3 Grants, runs, approvals

```mermaid
erDiagram
    installations ||--o| grants : "one active grant set per ws+agent"
    installations ||--o{ runs : ""
    grants ||--o{ runs : "decision input"
    runs ||--o{ run_steps : "append-only, checkpointed"
    runs ||--o{ approvals : "waiting_approval"
    runs ||--o{ usage_events : "tokens, tool calls, spend"
    runs ||--o{ checkpoints : "resume points"
    schedules ||--o{ runs : "triggered"
    workspaces ||--o{ kill_switch : "checked every hop"

    installations { uuid id uuid workspace_id uuid agent_id uuid pinned_version_id timestamptz created_at "unique(ws,agent)" }
    grants { uuid id uuid workspace_id uuid agent_id jsonb scopes "per-scope risk+pattern" bigint spend_cap_minor text currency jsonb allowed_domains enum approval_mode bool frozen_until_reapproved timestamptz updated_at }
    runs { uuid id uuid workspace_id uuid agent_id uuid version_id uuid installation_id enum state jsonb input_summary text error_code bigint held_minor bigint cost_minor text idempotency_key "unique" timestamptz created_at timestamptz finished_at }
    run_steps { uuid id uuid run_id int seq enum kind "plan|tool|obs|draft|final|approval" jsonb payload_redacted timestamptz at "unique(run,seq)" }
    approvals { uuid id uuid run_id uuid step_id jsonb request enum decision "pending|approved|edited|denied|expired" jsonb granted_delta timestamptz expires_at timestamptz decided_at }
    checkpoints { uuid id uuid run_id int seq jsonb state "versioned" timestamptz at }
    usage_events { uuid id uuid run_id enum meter "model_tokens|tool_call|sandbox_seconds" bigint units bigint cost_minor }
    schedules { uuid id uuid workspace_id uuid agent_id enum kind "once|cron|trigger" text cron_expr timestamptz once_at text trigger_event text tz enum state timestamptz next_run_at enum missed_policy }
```

**Invariants**
- `runs.idempotency_key` unique per workspace — duplicate submits return the original run (R-129).
- `run_steps` append-only (`seq` monotonic, unique); terminal run state is immutable (R-091).
- Grants frozen (`frozen_until_reapproved`) block new-version execution until re-approval (R-080).
- Approval expiry defaults to deny + terminate (R-083).

### 1.4 Billing, reviews, audit, ops

```mermaid
erDiagram
    workspaces ||--o{ ledger_accounts : "wallet, revenue, holds…"
    ledger_transactions ||--o{ ledger_entries : "balanced, append-only"
    ledger_accounts ||--o{ ledger_entries : ""
    workspaces ||--o{ subscriptions : ""
    plans ||--o{ subscriptions : ""
    subscriptions ||--o{ invoices : ""
    ledger_transactions ||--o{ payment_events : "reconciliation"
    workspaces ||--o{ payment_methods : "saved methods (provider refs only)" }
    agents ||--o{ reviews : "unique(ws,agent)"
    reviews ||--o{ review_votes : "unique(ws,review)"
    workspaces ||--o{ audit_events : "hash chain"
    workspaces ||--o{ notifications_outbox : ""
    eval_suites ||--o{ eval_runs : "real executions"
    eval_runs ||--o{ runs : "links source runs"

    ledger_transactions { uuid id uuid workspace_id text idempotency_key "unique" enum kind "hold|capture|release|grant|purchase|refund|adjust" timestamptz at text reason }
    ledger_entries { uuid id uuid transaction_id uuid account_id bigint amount_minor text currency "sum per tx = 0" }
    ledger_accounts { uuid id uuid workspace_id text kind "wallet|hold|revenue|credit_liability|refund" text currency }
    plans { text id "free|pay_per_run|pro|team|plus" jsonb entitlements bigint price_minor }
    subscriptions { uuid id uuid workspace_id text plan_id enum state timestamptz renews_at timestamptz cancelled_at }
    invoices { uuid id uuid workspace_id uuid subscription_id bigint total_minor text currency enum state jsonb lines }
    payment_methods { uuid id uuid workspace_id text provider text brand text last4 int exp_month int exp_year bool is_default }
    reviews { uuid id uuid workspace_id uuid agent_id int stars text title text body text[] tags bool verified_run timestamptz edited_at "unique(ws,agent)" }
    review_votes { uuid id uuid review_id uuid workspace_id bool helpful "unique" }
    audit_events { uuid id uuid workspace_id text actor text action text target jsonb input_summary text result text prev_hash text hash timestamptz at }
    notifications_outbox { uuid id uuid workspace_id text kind jsonb payload enum state int attempts timestamptz dedupe_key "unique when set" }
    eval_suites { uuid id text slug text version jsonb methodology text[] metrics }
    eval_runs { uuid id uuid suite_id uuid agent_version_id jsonb scores timestamptz ran_at text reproducibility_note }
    redeem_codes { uuid id text code_hash "unique" bigint amount_minor timestamptz expires_at uuid redeemed_by }
    tool_connections { uuid id uuid workspace_id text tool_id enum state "connected|expired|revoked" text vault_ref timestamptz connected_at }
```

**Invariants**
- Ledger: every `ledger_transactions` row's entries sum to zero (deferred constraint + check + property tests, R-127); entries never UPDATE/DELETE (trigger); corrections are new `kind=adjust` transactions (R-139).
- `idempotency_key` unique across billing mutations (R-129).
- `audit_events` hash chain: `hash = sha256(prev_hash || canonical(event))` (R-013); app role has INSERT+SELECT only. `workspace_id` is nullable for platform-scope events (actor `admin-cli`); **one global chain** orders all events. Reports are **platform-scoped** (reporter + agent, operator visibility only) — not workspace rows.
- `reviews` one per (workspace, agent); `verified_run` computed by lookup, never client-set (R-147, R-148).
- `notifications_outbox.dedupe_key` gives at-least-once delivery with dedupe (R-179).

## 2. Tenancy model

- **Tenant = workspace.** All product data (installations, grants, runs, reviews authored, connections, ledger, notifications, audit) is workspace-scoped.
- **RLS:** every tenant table has a policy `using (workspace_id = current_setting('app.workspace_id')::uuid)`; the API sets the GUC per request after auth; the CLI sets it explicitly. Integration tests attempt cross-tenant access as the app role on **every** tenant table (R-010) — generated from the table inventory so new tables cannot be forgotten (test reads `information_schema` and asserts an RLS policy exists).
- **Platform-global data:** publishers, agents, versions, categories, tools, teams, editorial, eval definitions — readable by all; writable only via operator pipeline.
- **Organizations** are an optional parent for workspaces; org roles participate in policy precedence (R-078). Org membership is never implied by workspace membership.
- **User deletion:** personal rows deleted/anonymized; ledger + audit rows retained with subject anonymized (R-177).

## 3. Retention rules

| Data | Retention | On user deletion |
|---|---|---|
| Session rows | 30-day rolling expiry; purged 30d after revoke | deleted |
| Run step payloads (inputs/outputs) | manifest `data_handling`: `none` (purged on completion), `30d`, `indefinite`; platform default **30d** | deleted |
| Run headers (state, cost, duration, agent) | retained (needed for stats/verified-run); personal fields stripped | retained, subject anonymized |
| Model transcripts | per manifest; default 30d | deleted |
| Notifications | 90d | deleted |
| Audit events | retained; subject anonymized | retained, anonymized |
| Ledger, invoices, payment events | retained (financial audit obligation) | retained, anonymized |
| Review content | until author deletes; aggregates recomputed | deleted + recomputed |
| Search index | derived; rebuilt from source | rebuilt (removes deleted) |
| Uploaded knowledge files | until removed or agent uninstall; scanned copies 90d | deleted |

Retention is enforced by scheduled jobs with the policy stored next to the data (manifest-driven), tested by a fake-clock suite. Legal review may widen the financial/audit rows before production — recorded as an open item, not silently assumed.

## 4. Indexing (initial set; refined with query evidence)

- `sessions(token_hash)`, `passkeys(credential_id)`, `api_tokens(token_hash)` — auth hot paths.
- `agents(slug)` unique; `agent_versions(agent_id, semver)` unique; partial index on `(state)` for catalog filters; `pgvector` HNSW index on embedding column (search); `pg_trgm` GIN on name/tagline.
- `installations(workspace_id)`, `grants(workspace_id, agent_id)` unique; `runs(workspace_id, created_at desc)`, partial `(state)` for active runs.
- `ledger_entries(account_id, transaction_id)`; `audit_events(workspace_id, at desc)`; `reviews(agent_id)` + `reviews(workspace_id)`.
- No N+1: repository layer returns shaped aggregates; list endpoints paginate with keyset where unbounded.

## 5. Migration rules

- Forward-only numbered SQL migrations with matching `down` where reversible; each migration idempotent under retry (IF NOT EXISTS/CONFLICT where applicable).
- Every migration runs in CI against a copy of a populated database (R-201 migration tests) — no data loss asserted by row counts + checksums.
- RLS policy changes ship with the generated cross-tenant test update in the same commit.
- `published` immutability triggers are part of the schema migration, not only service code.
