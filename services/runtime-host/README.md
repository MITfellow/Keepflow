# @agentstore/runtime-host (SDK M2 skeleton + M3 durable stores + M4 memory/artifacts + M5 budgets/taint/children/triggers)

Runtime v2 host: ARP session coordinator over ports (history, kernel policy,
tool gateway, model gateway, sandbox). Private ESM TypeScript, strict.

Status: workspace member (`services/*` in pnpm-workspace.yaml); M3 adds the
PostgreSQL history/timer stores, cross-run signal routing, atomic
continueAsNew close and the WSL sandbox adapter behind the existing ports.
M4 adds memory + artifacts behind new `MemoryStore`/`ArtifactStore` ports
(PG + in-memory parity) with host-derived scopes and payload spillover.
Apply `migrations/0001_arp_history.sql` and `migrations/0002_arp_memory_artifacts.sql`
to the dev DB before using the PG stores (idempotent; `pg` + `@types/pg`
^8.23.1 match apps/api).

## Honest production defaults

| Port | Default in this skeleton |
|---|---|
| KernelPolicy | `DenyByDefaultKernelPolicy` — denies everything. `KernelPolicyAdapter(db)` wraps apps/api `evaluateForWorkspace` (workspace tenants only, fails closed). |
| ToolGateway | `UnavailableToolGateway`. `ToolGatewayAdapter(db)` wraps apps/api `executeTool` (re-evaluates kernel itself; never `riskTrusted`/`preApproved` from agent input). |
| ModelGateway | `UnavailableModelGateway` (`model_failed`/`not_configured`). `DeterministicEchoModelGateway` exists for tests/dev emulator only — injected explicitly, never a default. |
| SandboxRunner | `UnavailableSandboxRunner` (`SandboxUnavailableError`) by default. `WslSandboxRunner` (M3) dynamically wraps apps/api `runInWslSandbox` behind the same port and fails closed with `SandboxUnavailableError` when WSL2/the module is unavailable — never a faked result. |
| HistoryStore | `InMemoryHistoryStore` (tests/skeleton, non-durable) and `PgHistoryStore` (M3, `arp_history_events`/`arp_segments`, advisory-lock optimistic appends, atomic continueAsNew close; see `migrations/0001_arp_history.sql`). |
| TimerStore | `InMemoryTimerStore` (default, non-durable) and `PgTimerStore` (M3, `arp_timers` with lease+fencing; a restarted coordinator reloads pending timers and fires overdue ones exactly once). |
| MemoryStore | `InMemoryMemoryStore` (coordinator default, non-durable, **per-coordinator**) and `PgMemoryStore` (M4, `arp_memory_entries`, BIGINT-version CAS, TTL lazy expiry; see `migrations/0002_arp_memory_artifacts.sql`). Inject one SHARED store across coordinators or cross-run scopes silently will not share. |
| ArtifactStore | `InMemoryArtifactStore` (coordinator default, non-durable) and `PgArtifactStore` (M4, `arp_artifacts` BYTEA at dev scale, sha256-verified, content-addressed dedupe per tenant). |

apps/api adapter wiring is a dynamic-import seam over the TypeScript sources
(see `src/adapters.ts` header): it resolves under tsx/vitest source execution
and degrades to deny/unavailable on any import or shape failure. A built
dist build must repoint the candidates at compiled apps/api output.

Implemented coordinator behaviour: handshake with capability intersection,
seq/dedupe (R-4, secret.get exempt), direction enforcement (R-8), history
ownership (R-1; agent `history.append` = `command.scheduled` only),
`$secret_ref` slot validation + server-side substitution with result
redaction, budget reserve/settle/release/split + spawn escrow, timer/wait
registries fired by `tick()` against an injected clock, run transitions
(04 §15.1), resume-after-fence with dedupe across attempts. Checkpoint,
streaming, and `agent.call` are capability-gated and answered `unsupported`
(`not_in_m2_skeleton`) — not faked.

M4 memory/artifacts (capability-gated: manifest ∩ tenant ∩ host ∩ requested,
as for every method):

- **Scopes are host-derived, never client-supplied.** The agent picks only
  the namespace name (`run` default, or `session|user|agent|team`); any
  client-sent `scope_key`/`scope`/`user_id`/`tenant_id` is ignored.
  Derivations from the server-bound run_context: `run` → chain_id (survives
  continueAsNew); `session` → `sessionId` config, else `root_run_id`;
  `user` → `(agent_id, userId)` — requires host-bound `CoordinatorConfig.userId`
  (`run_context.user_id`), else typed `user_context_missing`, never an
  anonymous shared scope; `agent` → `(tenant_kind, tenant_id, agent_id)`;
  `team` → the run tree's `root_run_id` (parent/child share). Tenant is a
  column on every row/query (RLS lax GUCs are defence in depth).
- **CAS/TTL/labels:** `version` is a BIGINT column rendered as the pinned
  decimal-string CAS token; stale `expected_version`/`create_only` →
  `precondition_failed` with no overwrite. `ttl_ms`/`expires_at` expiry is
  enforced on read with lazy delete (`expired` is audited as a
  `memory.expired` history event; plain absence is `not_found`). Labels
  (meta ∪ params) are stored and returned; secret-labelled writes are
  rejected by the existing R-14 sink rules. There is no per-manifest
  retention config in M4 — the per-entry TTL is the retention bound.
- **Query determinism (S-056):** the pinned predicate language
  (`eq/prefix/contains/and/or/not` over `key`/`labels`/value paths) plus
  simple `prefix`/`contains`/`label` filters; results are key-ascending in
  both stores and the coordinator records `memory.query.completed` with the
  ordered result keys+labels (never values) so replay sees the same
  snapshot. Vector ranking is M5.
- **`memory.export`** defaults to the `user` namespace for `(agent, user)`:
  key-sorted JSON bundle in the result with a canonical `sha256` over the
  entries, secret-labelled entries excluded, granted secrets redacted,
  audited (`memory_export` + history event). Exports are tenant-checked by
  scope derivation.
- **Spillover (03 §6.10.2):** any tool/model/memory result whose canonical
  size exceeds `limits.max_inline_payload_bytes` (default 256 KiB) is stored
  via the ArtifactStore and replaced agent-visibly by exactly
  `{$artifact, sha256, bytes}` (recorded as `artifact.spillover.completed`;
  original payloads never enter history). `artifact.get` returns base64
  bytes plus `sha256`/`bytes` for receiver verification, with optional
  `offset`/`length` range reads recorded in history. Stored `content_type`
  is untrusted metadata (`content_type_trusted: false` on every artifact
  result). Single-artifact cap: `limits.max_artifact_bytes` (default
  16 MiB) → `payload_too_large`.
- **Artifact storage extraction path:** `arp_artifacts.data` is BYTEA at dev
  scale. Production extraction moves bytes to an object store keyed by
  `(tenant, artifact_id)` with the sha256 in the row — behind the same
  `ArtifactStore` port, so neither the wire contract nor coordinator changes.

M3 additions: durable PG history/timers (above); sleeping only for a sole
timeout wait beyond `fastWaitThresholdMs` (default 5000) or explicit park,
`waiting_signal`/`waiting_input` otherwise (04 §15.2 derivation, exposed
via `waitingReason()`); cross-run `signal.send` through an injected
`SignalHub` (same-tenant only, cross-tenant answers `not_found`; delivery
persists `signal.delivered` events with payload in the target run's
history); approval/input control methods `resolveApproval`/`provideInput`
and `deliverSignal` as the public host API for portal/console wiring;
atomic continueAsNew segment close (PG single transaction / in-memory
synchronous pair) carrying buffered signals, pending timers (same
`timer_id`, successor run id), saga registrations and pending
approval/input entities, with open reservations settled/released at close
(04 §15.3). Known limits: dedupe records are still process-local (history
append + dedupe record are sequenced, not one cross-store transaction);
a fresh successor coordinator (new object) re-derives pending waits by
orchestrator re-execution per §15.3 rather than reconstructing
approval/input registries from history (timers and the signal inbox ARE
reconstructed from the durable stores).

## SDK M5 additions (budgets, taint, canary, children, triggers)

Apply `migrations/0004_arp_budgets_triggers.sql` (idempotent) the same way:

```powershell
node -e "const{Pool}=require('pg');const fs=require('fs');const p=new Pool({connectionString:process.env.DATABASE_URL});p.query(fs.readFileSync('migrations/0004_arp_budgets_triggers.sql','utf8')).then(async()=>{await p.end()})"
```

- **BudgetLedger port** (`src/budget.ts`, PG `PgBudgetLedger` + `InMemoryBudgetLedger`
  parity): `open/reserve/settle/release/split/spendDirect/snapshot/releaseAll/
  resetAccount/copyAccount`. PG reserve is one conditional
  `UPDATE ... WHERE reserved+spent+amt <= total` + reservation insert in a
  single transaction (A2 race-safe); settle charges actuals and releases the
  remainder (S-062); amounts are integer minor units, floats rejected
  (S-067). The coordinator's budget methods run on this port (in-memory
  default per coordinator; inject ONE shared ledger — PG in production —
  across parent/child coordinators). This is the RUN budget ledger only;
  no real money moves here (ADR-0009).
- **Taint gates** (06 §5, ADR-0015): host lineage fingerprints (sha256 of
  canonical string values ≥8 chars, bounded LRU 10k) join agent-claimed
  labels per argument; `pii ⊔ tainted` promotes to `secret`. On
  `tool.call`, secret-labelled args reach tools only via `$secret_ref`
  credential slots (else `taint_violation`); tainted/pii args into a
  high-risk or host-declared mutating tool follow
  `config.taintPolicy.highRiskTainted` (default `approval`): the in-flight
  request parks in `waiting_input` bound to canonical args
  (`approval_mismatch` recheck), proceeds on approval, fails
  `approval_denied` on denial — the gateway is never called pre-approval.
  On `model.generate`, secret lineage/`$secret_ref` inputs always violate;
  pii/tainted inputs require non-empty `config.manifestDataPractices`
  (else `undeclared_data_practice`). Every gate decision is recorded in
  history (`taint_gate.completed`, labels/hashes only). **Limitation:**
  lineage matching is exact whole-value; interpolated/composite copies of
  a tainted string are not fingerprinted (canary scrubbing and kernel
  policy remain the backstop, per 06 §6.4).
- **Canary scrubbing** (06 §6): run canaries = granted secret values +
  substituted slot values, plus structural patterns (`sk-…`, JWT `eyJ…`,
  `Bearer …`), replaced with `[REDACTED:secret]` (canonical M5 marker;
  supersedes the M2 `[redacted]`). A central outbound filter scrubs every
  agent-visible frame (`handleMessage` returns, built notifications/
  requests, queued outbound, tick/control-API returns) across
  params/result/error-data.
- **Children / agent.call** (S-068..S-074): `run.spawn_child` enforces
  `maxChildDepth` (default 8, `quota_exceeded/max_child_depth`), computes
  attenuation host-side (requested scopes/capabilities beyond the parent
  → `permission_denied` widening errors), escrows via ledger `split`, and
  executes through the injected `ChildAgentRunner` port when one is
  configured. **Compat decision:** with no runner injected, spawn keeps
  the M4 record-only contract (child `running` until the host calls
  `completeChild()`); execution is opt-in by injection, never faked.
  The default runner is `UnavailableChildRunner`. `run.await` resolves on
  `child.completed` (history + notification, exactly once).
  `agent.call` resolves via `AgentResolver` (in-memory for tests;
  `CatalogAgentResolver` dynamic-imports apps/api `getAgentDetail`,
  fail-closed; `composable` requires an explicit declaration apps/api
  does not emit today, so catalog calls deny until M6 declares it),
  enforces exact version/digest, charges actuals, records lineage, and
  emits the S-072 revenue hook via `RevenueLedger` (default
  `InMemoryRevenueRecorder` — records hook calls only, never posts money;
  production billing-ledger adapter is coordinator M6+).
- **Triggers**: `trigger.register/unregister` for `schedule` (cron subset:
  5 fields, `*`, steps, ranges, lists; dom/dow OR semantics; IANA
  timezone via Intl; names/macros/seconds rejected), `webhook` (path +
  host-minted token), and `event` (name). Schedule firing is tick-driven
  due-scan (once per minute per trigger). Public host APIs:
  `deliverWebhookTrigger(token, payload)`, `deliverEventTrigger(name,
  payload)`, `listDeadLetters()`, `whenTriggersIdle()`. Overlap policies
  per concurrency-key lane: `allow|skip|queue(maxDepth)|
  cancel_previous|debounce(windowMs)`. Runner failures and queue overflow
  insert dead letters (`arp_dead_letters` / store port). Stores:
  `InMemoryTriggerStore` (default) and `PgTriggerStore` (migration 0004).
- **Artifact digest canonicalisation (decision):** the host is
  authoritative for stored bytes and always verifies
  `sha256(stored bytes)`. `content_base64`/`data_base64` and
  `{"$bytes_base64": …}` digest the **decoded raw bytes** (never envelope
  canonical bytes); plain string content digests its UTF-8 raw bytes
  (M4 test-pinned); other JSON content digests `canonicalBytes(content)`
  (M4 behaviour). A client `sha256` mismatch fails `invalid_argument`.
  There is no dual-accept transition: clients must send the raw-bytes
  digest for base64 forms.
- **Red-team suite** (`test/redteam.test.ts`, A1–A5): history poisoning
  (kind forgery denied, session kept per M2 contract (f); step_path
  forgery denied + session closed), budget race (exactly ⌊1000/300⌋=3 of
  50 concurrent PG reserves succeed), taint exfiltration (canary scrubbed
  agent-side while gateway got the real value; tainted→mutating approval
  park/deny; secret→model rejected pre-wire), fork-bomb/stream-DoS
  (depth cap; stream-credit flood terminates the stream, coordinator
  serves the next run), mid-saga chaos (kill during compensation #2,
  resume completes remaining LIFO compensations exactly once).

## Verify

```powershell
pnpm install   # central, from repo root (links pg/@types/pg for this package)
pnpm --filter @agentstore/runtime-host typecheck
$env:DATABASE_URL='postgres://agentstore:agentstore_dev@127.0.0.1:5432/agentstore'
pnpm --filter @agentstore/runtime-host test
```

Without `DATABASE_URL` the live-PostgreSQL suites skip (in-memory paths,
existing M2 tests, and the fail-closed WSL-adapter tests still run; the
real WSL execution test probes WSL2 and skips when unavailable).
