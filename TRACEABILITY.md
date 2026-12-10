# TRACEABILITY — requirement → code → test → evidence

Source requirements: `docs/01-requirements.md` (R-001…R-214). This file is updated in the **same commit** as the code and test that close a requirement. A requirement with no row here is not done.

## How to use

1. When code for an R-xxx lands, add/update its row: implementation path, test path(s), evidence path (`docs/evidence/<milestone>/…`), and status.
2. Status values: `planned` → `implemented` → `verified` (test + observed in the running system) → `deferred` (with reason + ADR).
3. Milestone gate review diffs this file against the milestone's requirement range; missing rows block the gate (process rule; evidence requirement R-210).

## Rows

| Req | Implementation | Test | Evidence | Status |
|---|---|---|---|---|
| R-001…R-214 | — | — | — | planned (pre-M0) |

## Coverage summary

| Range | Domain | Verified count |
|---|---|---|
| R-001–R-018 | Platform/identity/tenancy | 0 |
| R-019–R-036 | Catalog/packages | 0 |
| R-037–R-064 | Storefront/workspace UI | 0 |
| R-065–R-074 | Search | 0 |
| R-075–R-090 | Permission kernel | 0 |
| R-091–R-112 | Runtime/runs/sandbox | 0 |
| R-113–R-126 | Tools/vault/egress | 0 |
| R-127–R-146 | Billing | 0 |
| R-147–R-162 | Reviews/evals/charts | 0 |
| R-163–R-172 | Teams | 0 |
| R-173–R-188 | Workspace/privacy/notifications | 0 |
| R-189–R-200 | Design/a11y/i18n | 0 |
| R-201–R-214 | Testing/evidence/ops | 0 |

## SDK rows (S-001…S-150, added at SDK Checkpoint 1, 2026-12-09)

Source requirements: `docs/sdk/01-requirements.md`. Rollup rows per group
(same precedent as the R rollup above); per-ID rows expand in the commit
that closes each milestone's range. All `planned` at M0 — no SDK code exists
yet; claiming otherwise would violate the evidence rule.

| Req | Implementation | Test | Evidence | Status |
|---|---|---|---|---|
| S-001…S-008 (A. ARP core) | `packages/arp-spec/schemas/*`, `src/simulator/*` | `packages/arp-spec/test/*` (94 tests) | `docs/evidence/sdk-m1.md` | implemented (M1; `verified` at M2 conformance vs real SDK/host) |
| S-009…S-015 (B. Streaming) | \packages/sdk-ts/src/{transport,client}.ts\, \packages/sdk-py\ framing/credits, runtime-host stream accounting | framing/credit tests TS+Py | \docs/evidence/sdk-m2.md\ | implemented (producer streaming minimal; full M3) |
| S-016…S-023 (C. Durable execution) | \packages/sdk-ts/src/context.ts\, \services/runtime-host/src/coordinator.ts\ | E1 crash-fuzz + replay suites | \docs/evidence/sdk-m3.md\ | implemented |
| S-024…S-030 (D. Steps/sagas) | \packages/sdk-ts\, \packages/sdk-py\ | m3-durable + saga tests | \docs/evidence/sdk-m3.md\ | implemented |
| S-031…S-038 (E. Time/waits/HITL) | \services/runtime-host/src/{timers,coordinator}.ts\, SDKs, S-UI console | timers/waits tests + durable E2E + sui e2e | \docs/evidence/sdk-m3.md\, \sdk-m4.md\ | implemented |
| S-039…S-045 (F. Concurrency) | \packages/sdk-ts/src/context.ts\ | E2 permutation suite | \docs/evidence/sdk-m3.md\ | implemented |
| S-046…S-052 (G. continueAsNew) | coordinator segment close + SDKs | E6 soak 5000 | \docs/evidence/sdk-m3.md\ | implemented |
| S-053…S-060 (H. Memory/artifacts) | \services/runtime-host/src/memory-artifacts.ts\, SDK memory/artifacts | runtime-host 99 + sdk-ts/py suites | \docs/evidence/sdk-m4.md\ | implemented |
| S-061…S-067 (I. Budgets) | \services/runtime-host/src/budget.ts\ (PG ledger) + coordinator wiring | redteam A2 + budget suites | \docs/evidence/sdk-m5.md\ | implemented |
| S-068…S-074 (J. Multi-agent) | coordinator children/agent.call + sdk-ts spawn/callAgent | m5.test.ts (real sdk-ts child) + redteam A4 | \docs/evidence/sdk-m5.md\ | implemented |
| S-075…S-081 (K. Triggers) | \services/runtime-host/src/triggers.ts\ + coordinator lanes | triggers/redteam tests | \docs/evidence/sdk-m5.md\ | implemented |
| S-082…S-088 (L. Agent UI) | \packages/agent-ui\, \pps/web\ RunConsoleSui | agent-ui 23 + web 38 + sui e2e (mock; real gated) | \docs/evidence/sdk-m4.md\ | implemented |
| S-089…S-096 (M. Security) | coordinator taint gates + canary scrubber + lint-ts | redteam A1/A3/A4/A5 | \docs/evidence/sdk-m5.md\ | implemented |
| S-097…S-103 (N. Tool server) | \packages/tool-server-ts\, \packages/tool-server-py\ | conformance 31 + py 37 | \docs/evidence/sdk-m5.md\ | implemented |
| S-104…S-111 (O. SDK surface) | \packages/sdk-ts\, \packages/sdk-py\, \packages/sdk-go\ | sdk-ts 23, py 41, go vet/test | \docs/evidence/sdk-m2.md\ | implemented |
| S-112…S-118 (P. Testing/eval) | — (M2/M3) | — | — | planned |
| S-119…S-125 (Q. Emulator/CLI) | — (M6/M7) | — | — | planned |
| S-126…S-131 (R. Studio IR) | — (M6) | — | — | planned |
| S-132…S-137 (S. Compat/gates) | — (M2 per-release; M7 freeze) | — | — | planned |
| S-138…S-143 (T. Observability) | — (M2–M4) | — | — | planned |
| S-144…S-149 (U. Patterns) | — (M6) | — | — | planned |
| S-150 (U. Flagship gate) | — (M8) | — | — | planned |
