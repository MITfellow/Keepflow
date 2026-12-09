# Golden scenarios (M1 simulator goldens)

Executable scenario definitions for the M1 simulators
(`src/simulator/host.ts` + `src/simulator/agent.ts`, driven by
`src/simulator/runner.ts`). Format: `{id, title, config?, steps, final?}`
where each step is `{from, method?, action?, frame?, params?, expect?}`.
Steps run sequentially against a fresh `ScriptedHost`/`ScriptedAgent`
pair with a fixed virtual clock (`2026-12-09T12:00:00.000Z`) and
deterministic PRNG seeded by `config.runId`. Captured ids are substituted
into later steps via `"$field"` templates.

| Golden | File | Covers |
|---|---|---|
| GT-1 | `gt-1-hello.json` | handshake, run.start, run.complete |
| GT-2 | `gt-2-approval.json`, `gt-2b-approval-deny.json` | approval grant + deny legs (deny terminal `run.fail`, `permission_denied`/`approval_denied` subcode) |
| GT-3 | `gt-3-crash-replay.json` | crash, attempt 2 `resume_seq:1`, retryable-not-stored, dedupe replay, key-reuse conflict |
| GT-4 | `gt-4-timer.json` | `delay_ms` authoritative, timer survives crash, duplicate `timer.fired` dedupe |
| GT-5 | `gt-5-signal-query.json` | signal wait/deliver, snapshot-pure `query.invoke`, unknown query `unsupported` |
| GT-6 | `gt-6-child-budget.json` | R-11 spawn escrow, intra-run split, child budget isolation, `not_found` cross-scope |
| GT-7 | `gt-7-stream-credits.json` | credits, replenish, contiguous chunks, over-credit termination (host- and agent-produced legs) |
| GT-8 | `gt-8-cancel-saga.json` | cancel grace, shielded compensation, force-kill paused/resumable |
| GT-9 | `gt-9-continue-as-new.json` | chain/segment lineage, carried buffered signal + timer, caller-key dedupe carry |
| GT-10 | `gt-10-taint.json` | secret-labelled to model => `taint_violation`, zero model calls |
| GT-11 | `gt-11-model-happy.json` | non-streaming generate + structured object, embed, count_tokens |
| GT-12 | `gt-12-branches.json` | branches/join with permuted completions |
| GT-13 | `gt-13-malformed-shutdown.json` | malformed frames, version mismatch, `ping`, `shutdown.prepare` |
| GT-15 | `gt-15-secret.json` | `secret.get` existence-hiding, `$secret_ref` slot substitution |
| GT-16 | `gt-16-wait-race.json` | wait race group, loser auto-cancel (`wait.cancelled`) |

## GT-14 — excluded (deferred)

GT-14 (remote same-attempt reconnect, 03 §6.14 R-16/R-20) is **not**
included. Remote transport profile selection, run-token
lifetime/refresh/`jti`/attempt binding, mTLS cases, and the WebSocket
binary rule are decided by the M1 remote-profile ADR; until it lands,
remote transport is outside the `arp/1` freeze and same-attempt reconnect
is an M2 golden. The local (stdio/UDS) profile has no same-attempt
reconnect (§6.7.4): process restart is a new attempt, which GT-3/GT-4
cover.
