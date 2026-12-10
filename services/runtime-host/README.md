# @agentstore/runtime-host (SDK M2 skeleton + M3 durable stores + M4 memory/artifacts)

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
