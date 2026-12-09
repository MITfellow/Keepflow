# SDK M2 evidence — Layer 0/1 core + hello-world E2E, Checkpoint 2 (2026-12-09)

Gate (prompt §25.2 M2): Layer 0 transports, handshake, Runtime v2 skeleton,
minimal TS, Python, and Go clients running hello world + tool call
end-to-end; 100% Layer-0/basic Layer-1 conformance pass in TS, Py, Go.

## Verified (coordinator runs, this machine)

- **Cross-language Checkpoint-2 E2E** (`packages/sdk-ts/test/cross-lang-host.test.ts`, 3/3):
  TS agent in-process, **Python agent as subprocess over stdio**, and
  **Go agent as subprocess over stdio** each complete hello-world +
  `text.summarize` tool call against the **real** Runtime v2
  `ExecutionCoordinator` (kernel/tool gateway via test-double ports;
  production defaults deny/unavailable covered in runtime-host suite).
- `pnpm verify` (root) → **exit 0**: API serial 399/399, arp-spec 94/94,
  codegen 11/11 + ts/py/go drift gates in sync, runtime-host 23/23,
  `@agentstore/agent` 23/23 (20 unit/integration + 3 cross-lang),
  Python unittest **41/41 OK**.
- Go: `go vet` + `go build` + `go test ./... -count=3` clean
  (portable Go 1.27.4; generated-go also vet/build clean).
  One real race found by coordinator stress (handshake-result handoff
  nil deref) fixed with atomic handoff + bounded wait.
- Python: `mypy --strict` clean (external binary); pyright **not run**
  (absent — honest). ADR-0016 vectors bit-identical TS↔Py↔Go.

## Deliverables

- `packages/sdk-ts` (`@agentstore/agent`): Layer 0 framing/transport/client
  (credits, seq, deadlines) + Layer 1 `defineAgent`/`ctx.step` replay
  memoization/`tools.call`/`model.object` bounded repair; M3+ surfaces are
  typed `unsupported` stubs.
- `packages/sdk-py` (`agentstore-agent`): stdlib-only asyncio mirror;
  `@define_agent`, memoized `step`, tools/model; subprocess stdio proven.
- `packages/sdk-go` (proof client, unpublished per ADR-0012): Layer 0 +
  minimal Layer 1, vectors pass, hello over stdio proven vs host.
- `services/runtime-host`: coordinator skeleton (handshake/dedupe/history
  policy/budget escrow/secret handles/lifecycle), in-memory history store,
  kernel+tool-gateway adapters wired to real `apps/api` services
  (fail-closed), sandbox port-only (`not_configured`), model gateway
  port-only default unavailable.
- CI: setup-go (vet/build generated + sdk-go test) and setup-python 3.11
  steps added; root verify extended (runtime-host, sdk-ts, python unittests).

## Known M2 limits (honest, scheduled)

Durable timers/signals/HITL/memory/artifacts/children/sagas/budgets UI =
M3–M5 typed stubs; PG history adapter + WSL sandbox adapter = M3;
streaming producer paths minimal; Go `-race` not run (no CGO toolchain);
pyright not run (absent); remote transport ADR still open (GT-14 deferred).
