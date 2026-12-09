# @agentstore/runtime-host (SDK M2 skeleton + M3 durable stores)

Runtime v2 host: ARP session coordinator over ports (history, kernel policy,
tool gateway, model gateway, sandbox). Private ESM TypeScript, strict.

Status: workspace member (`services/*` in pnpm-workspace.yaml); M3 adds the
PostgreSQL history/timer stores, cross-run signal routing, atomic
continueAsNew close and the WSL sandbox adapter behind the existing ports.
Apply `migrations/0001_arp_history.sql` to the dev DB before using the PG
stores (idempotent; `pg` + `@types/pg` ^8.23.1 match apps/api).

## Honest production defaults

| Port | Default in this skeleton |
|---|---|
| KernelPolicy | `DenyByDefaultKernelPolicy` — denies everything. `KernelPolicyAdapter(db)` wraps apps/api `evaluateForWorkspace` (workspace tenants only, fails closed). |
| ToolGateway | `UnavailableToolGateway`. `ToolGatewayAdapter(db)` wraps apps/api `executeTool` (re-evaluates kernel itself; never `riskTrusted`/`preApproved` from agent input). |
| ModelGateway | `UnavailableModelGateway` (`model_failed`/`not_configured`). `DeterministicEchoModelGateway` exists for tests/dev emulator only — injected explicitly, never a default. |
| SandboxRunner | `UnavailableSandboxRunner` (`SandboxUnavailableError`) by default. `WslSandboxRunner` (M3) dynamically wraps apps/api `runInWslSandbox` behind the same port and fails closed with `SandboxUnavailableError` when WSL2/the module is unavailable — never a faked result. |
| HistoryStore | `InMemoryHistoryStore` (tests/skeleton, non-durable) and `PgHistoryStore` (M3, `arp_history_events`/`arp_segments`, advisory-lock optimistic appends, atomic continueAsNew close; see `migrations/0001_arp_history.sql`). |
| TimerStore | `InMemoryTimerStore` (default, non-durable) and `PgTimerStore` (M3, `arp_timers` with lease+fencing; a restarted coordinator reloads pending timers and fires overdue ones exactly once). |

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
(04 §15.1), resume-after-fence with dedupe across attempts. Memory,
artifacts, checkpoint, streaming, and `agent.call` are capability-gated and
answered `unsupported` (`not_in_m2_skeleton`) — not faked.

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
