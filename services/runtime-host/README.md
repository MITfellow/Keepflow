# @agentstore/runtime-host (SDK M2 skeleton)

Runtime v2 host: ARP session coordinator over ports (history, kernel policy,
tool gateway, model gateway, sandbox). Private ESM TypeScript, strict.

Status: **skeleton, not a workspace member yet.** `services/*` is added to
pnpm-workspace.yaml by the coordinator; `pnpm install` then links
`@agentstore/arp-spec` (workspace dep). Until that lands, tsconfig `paths`
and the vitest aliases resolve the same arp-spec sources.

## Honest production defaults

| Port | Default in this skeleton |
|---|---|
| KernelPolicy | `DenyByDefaultKernelPolicy` — denies everything. `KernelPolicyAdapter(db)` wraps apps/api `evaluateForWorkspace` (workspace tenants only, fails closed). |
| ToolGateway | `UnavailableToolGateway`. `ToolGatewayAdapter(db)` wraps apps/api `executeTool` (re-evaluates kernel itself; never `riskTrusted`/`preApproved` from agent input). |
| ModelGateway | `UnavailableModelGateway` (`model_failed`/`not_configured`). `DeterministicEchoModelGateway` exists for tests/dev emulator only — injected explicitly, never a default. |
| SandboxRunner | `UnavailableSandboxRunner` (`SandboxUnavailableError`). The WSL2 adapter over apps/api `runInWslSandbox` is coordinator/M3 work behind the same port (02 §9.4). |
| HistoryStore | `InMemoryHistoryStore` (tests/skeleton, non-durable). PostgreSQL adapter against the coordinator history tables replaces it behind the port. |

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

## Verify (pre-workspace-link, using apps/api binaries)

From this directory, with `@types/node`/`vitest` resolvable (workspace install
or equivalent links in `./node_modules`):

```powershell
& ..\..\apps\api\node_modules\.bin\tsc.cmd --noEmit -p tsconfig.json
& ..\..\apps\api\node_modules\.bin\vitest.cmd run
```

After `pnpm install` adds the workspace links, `pnpm --filter @agentstore/runtime-host typecheck` / `test` work directly.
