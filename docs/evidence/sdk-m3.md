# SDK M3 evidence — durable execution engine + verification suites (2026-12-09)

Gate (prompt §25.2 M3 / §7.13): replay engine, checkpoint mode, step, saga,
virtual timers, parallel/scope/shield, continueAsNew, patched, determinism
linters & runtime guards; all six mandatory verification suites green.

## §7.13 suites (results)

| Suite | Result | Evidence |
|---|---|---|
| E1 Exhaustive crash-fuzz | PASS | `services/runtime-host/test/m3-verification.test.ts`: kill after every history-event boundary k=1..23 of a benchmark agent (tool→model→sleep→tool), fresh serve() resume; final output identical, gateway effect count identical (dedupe), step executions memoized |
| E2 Permutation fuzz | PASS | 3 completion permutations incl. reverse; commutative join invariant; race = history-first winner per-history |
| E3 Nondeterminism corpus | PASS | `packages/arp-spec/test/nondeterminism.test.ts`: 16 buggy agents (Date.now, Math.random, crypto.randomUUID, key/Map/Set order, closure/global mutation, float order, env, Promise order…) each replay-fail with `nondeterminism_detected` + step_path; 4 controls replay clean |
| E4 Virtual-time torture | PASS | 30d/365d sleeps resolve on ManualClock ticks in ms wall time; nested scope timeout; shielded saga cleanup under cancel |
| E5 Cross-language parity | PASS | Python subprocess vs TS agent: same tool_id/step_path/canonical args/fingerprint inputs, equal outputs (idempotency derivation differs by design: TS chain-ordinal vs Py fingerprint — asserted as inputs-equal, not key-equal) |
| E6 Soak | PASS | 5,000 continueAsNew segments (coordinator public API loop), events linear (10,000), no quadratic retention |

## Engine bugs found by the suites and fixed by coordinator

- **F1** SDK `history.append` idempotency ordinals not advanced on replay
  consumption → dedupe conflicts after resume. Fixed: appends keyed by
  `(fingerprint, phase, ordinal)` + ordinal seeding from recorded prefix +
  ordinal bump on live execution (also exposed a latent `budget.query`
  peek-without-bump bug).
- **F2** Resume deadlock when a timer fired while detached: SDK now
  resolves sleeps from recorded `timer.fired.completed` (keyed by timer_id).
- **F3** `fenceAttempt` seq-space burn from straggler handlers: epoch-scoped
  seq minting (AsyncLocalStorage) + stale-epoch output suppression.
  (Full handleMessage serialization was tried first and reverted: it
  broke legitimate branch concurrency E2.)
- **F4** Concurrent `appendHistory` race (parallel step.begins): serialized
  append queue.
- **F5** Dedupe `aliasRun` copy-and-keep retention → quadratic/OOM at 250
  segments: changed to move semantics.
- **F6** Successor `segment.header` state not recognized as run input by
  TS SDK resume: accepts `payload.state`.

## Verified (root `pnpm verify` exit 0, log root-verify-m3)

API serial 399/399 · arp-spec 114/114 (incl. E3 corpus 20) · codegen 11/11 +
ts/py/go drift in sync · runtime-host 55/55 (incl. live-PG history/timer
restart suites; migration 0001 applied twice idempotently) · sdk-ts 46/46
(M2 + M3 durable + 4 cross-lang) · Python 80/80 · lint-ts 57/57 ·
Go generated vet/build + sdk-go tests (CI steps; local portable Go 1.27.4).

## Honest limits

PG dedupe remains process-local sequenced with history append (R-1 replay
honesty); successor coordinators re-derive approval/input waits on
re-execution (timers + signal inbox are reconstructed); scope/shield
timeouts in TS SDK use local timers (not durable) — flagged for M4;
memory/artifacts/children (`spawn_child` execution)/secrets execution =
M4/M5 typed stubs; pyright not run (absent).
