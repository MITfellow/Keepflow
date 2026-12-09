# 07 — SDK test strategy (conformance, determinism, crash-resilience)

> **Status:** Milestone 0 specification. Nothing below is implemented; no suite
> named here exists yet. Where this file quotes existing-repo tooling it cites
> the file that proves it (**Verified**); planned items are labelled as such.
> Normative sources: `docs/sdk/README.md` (binding index),
> `03-protocol.md` §6 (ARP, incl. §6.12 fuzzing, §6.13 golden transcripts),
> `04-semantics.md` §7 (durable semantics, incl. §7.13 verification suites),
> `05-api-design.md` §8, `06-security-model.md` §14/§24, and prompt
> §17 (test harness), §22 (compat), §25 (milestones).
>
> **Source-read note (Verified, 2026-12-09):** `docs/portal/07-test-strategy.md`
> does **not** exist (glob `docs/portal/*test*` → only
> `docs/portal/10-test-strategy.md`, which was read and is the portal-layer
> authority; the platform-wide predecessor is `docs/07-test-strategy.md`,
> also read). `03-protocol.md` had not landed when this file was written, so
> the GT-01…GT-10 names in §3 are this document's working definitions pinned
> to §6.13's *role* and **must be reconciled name-for-name with 03 on its
> arrival** (OPEN-1, §12) — the conformance runner reads transcript IDs from
> `packages/arp-spec`, never from prose in this file.

## 1. Principles inherited from the existing repo

These are house rules already in force, restated because the SDK inherits the
same CI, the same evidence discipline, and the same failure modes. Evidence
column is what was actually read.

| Rule | Why / precedent |
|---|---|
| Vitest + fast-check is the property-test stack; seeds recorded on failure | **Verified:** `apps/api/package.json` pins `vitest ^3.2.0`, `fast-check ^4.11.0`; `apps/api/src/kernel/policy.test.ts` is the precedent shape — branch table + `fc.assert(fc.property(...))` properties + pinned-copy assertions + a labelled corpus array (`INJECTION_CORPUS`). SDK suites copy this shape, not a new idiom. |
| Mutation gate ≥80% on kernel-class pure modules (Stryker; policy.ts scored 91.72% at M5) | **Verified:** `PROGRESS.md` M5 entry, `docs/07-test-strategy.md` §3, `docs/portal/10-test-strategy.md` §5. ARP framing/envelope/seq/credit/accounting parsers are kernel-class (§6). |
| Deterministic tests: controlled clock, seeded RNG, no sleeps, no real network/money in unit+contract layers | **Verified:** `docs/07-test-strategy.md` §1, portal §1.4. Extended here to every SDK engine suite (§10). |
| Never weaken/skip/mock-away a test to reach green; bug fixes ship a failing-first regression test | **Verified:** both predecessor strategies §1. A golden-transcript update requires a recorded reason and an ADR-visible diff (§3.1), never a blind snapshot refresh. |
| Test doubles live only in test code and are inventoried | **Verified:** `docs/07-test-strategy.md` §7 inventory; `docs/sdk/README.md` "honest-guarantee posture" restricts doubles to `@agentstore/test`/`agentstore-test` and test dirs. The two simulators (§4) and harness doubles (§8) are added to that inventory the day they land. |
| **Serial execution where stateful — the m13 lesson.** Parallel full-suite runs against one small PostgreSQL produced rotating timeout flakes and a contended soak whose numbers had to be disclaimed | **Verified:** `docs/evidence/m13-soak-4h.json` honesty note ("multiple agents ran full test suites against the same small WSL2 PostgreSQL in parallel (causing the rotating timeout flakes…)"; "a clean re-soak is required"). Therefore: DB-backed SDK suites (history-store, timer scheduler, crash-fuzz against real store) run **serialized** — one disposable database per run (platform harness, `docs/07-test-strategy.md` §4), files sequential, no parallel-DB fan-out in CI. Pure/in-memory suites may parallelize; anything touching a shared store may not. |
| Every number measured or labelled a target; "not run" is a reportable result | **Verified:** portal §14 evidence rules; existing `@real-model` tagging convention. Conformance % follows this (§11): an unrun suite is reported `not_run`, never interpolated to 100%. |
| CI today runs a subset only (web verify, API typecheck/test, packages, portal app builds); root `pnpm verify` is broader | **Verified:** `.github/workflows/ci.yml`. SDK jobs join per package as created (portal §13 pattern); until a job exists in the workflow it must not be reported as CI-run. |

Gate tiers used throughout: **PR** (every commit, minutes), **nightly**
(deep fuzz / soak slices), **release** (full conformance + exhaustive
crash-fuzz at freeze/major milestones). Budgets in §10.3.

## 2. Conformance matrix — message families × implementations

**Runner:** `arp-spec conformance` (planned, M1, `packages/arp-spec/conformance/`).
One runner, one transcript/fixture corpus generated from the normative schemas
in `packages/arp-spec` (codegen per README "canonical name table" — no
hand-copied schemas in any implementation or simulator). Each cell names the
suite ID the runner executes for that (family, implementation) pair.
Implementations: **TS** = `@agentstore/agent`; **Py** = `agentstore-agent`;
**Go** = `github.com/agentstore/sdk-go` proof client (Layer 0/1 subset only,
per `00-vision.md` — not a supported SDK); **RT** = Runtime v2 host
(`services/runtime-host`); **SHS** = Scripted Host Simulator (§4.1);
**SAS** = Scripted Agent Simulator (§4.2).

Legend: ● must pass 100% for `arp/1` freeze · ◐ defined subset only ·
○ out of scope for that implementation at `arp/1` (reported `not_applicable`,
never silently counted in the denominator).

| # | ARP message family (03 catalog) | TS SDK | Py SDK | Go client | Runtime v2 host | SHS | SAS |
|---|---|---|---|---|---|---|---|
| F1 | Handshake & version negotiation (`hello`, capabilities, `arp/<major>` mismatch) | ● `conf/ts/handshake` | ● `conf/py/handshake` | ◐ `conf/go/handshake` | ● `conf/rt/handshake` | ● (plays host) | ● (plays agent) |
| F2 | Envelope/meta validation (ids, `seq`, tenant/run/step addressing, unknown-field rejection) | ● `conf/ts/envelope` | ● `conf/py/envelope` | ● `conf/go/envelope` | ● `conf/rt/envelope` | ● | ● |
| F3 | Framing Layer 0 (length-prefixed parse, split/coalesced buffers, oversize) | ● `conf/ts/framing` | ● `conf/py/framing` | ● `conf/go/framing` | ● `conf/rt/framing` | ● | ● |
| F4 | Run lifecycle (`run_context.source` ∈ ADR-0008 set, state transitions, terminal states) | ● `conf/ts/run-lifecycle` | ● `conf/py/run-lifecycle` | ◐ `conf/go/run-lifecycle` | ● `conf/rt/run-lifecycle` | ● | ● |
| F5 | Step/command execution (model turn, tool call dispatch, step results) | ● `conf/ts/steps`| ● `conf/py/steps` | ◐ `conf/go/steps` | ● `conf/rt/steps` | ● | ● |
| F6 | Timers & waits (`sleep` scheduling, timer-fired delivery, wake ordering) | ● `conf/ts/timers` | ● `conf/py/timers` | ○ `not_applicable` (L0/1 subset excludes scheduling) | ● `conf/rt/timers` | ● (fires timers) | ● |
| F7 | Human-in-the-loop (`waiting_input`, approval request/decide, input injection) | ● `conf/ts/hitl` | ● `conf/py/hitl` | ○ `not_applicable` | ● `conf/rt/hitl` | ● (decides approvals) | ● (requests approval) |
| F8 | Streaming & credits (chunk windows, credit grant/consume, backpressure) | ● `conf/ts/streaming` | ● `conf/py/streaming` | ◐ `conf/go/streaming` (receive+account only) | ● `conf/rt/streaming` | ● (paces credits) | ● (emits chunks) |
| F9 | Structured concurrency (spawn/join child work, branch completion ordering) | ● `conf/ts/concurrency` | ● `conf/py/concurrency` | ○ `not_applicable` | ● `conf/rt/concurrency` | ● | ● |
| F10 | Cancellation & saga (cancel propagation, compensation steps, shielded cleanup) | ● `conf/ts/saga` | ● `conf/py/saga` | ○ `not_applicable` | ● `conf/rt/saga` | ● | ● |
| F11 | `continueAsNew` & history trimming (new epoch, carried state, old-history archival) | ● `conf/ts/continue-as-new` | ● `conf/py/continue-as-new` | ○ `not_applicable` | ● `conf/rt/continue-as-new` | ● | ● |
| F12 | Signals & external events (signal delivery while running/sleeping, ordering vs timers) | ● `conf/ts/signals` | ● `conf/py/signals` | ◐ `conf/go/signals` (delivery only) | ● `conf/rt/signals` | ● (injects `at()`) | ● |
| F13 | Memory & artifacts (namespaced memory ops, artifact write/read refs — no inline secret bytes) | ● `conf/ts/memory-artifacts` | ● `conf/py/memory-artifacts` | ○ `not_applicable` | ● `conf/rt/memory-artifacts` | ● (serves store) | ● (issues ops) |
| F14 | Errors & retry taxonomy (retryable vs fatal codes, error envelope shape, no internal leak) | ● `conf/ts/errors` | ● `conf/py/errors` | ● `conf/go/errors` | ● `conf/rt/errors` | ● | ● |
| F15 | History/replay synchronization (history injection on restart, replay transcript equivalence) | ● `conf/ts/replay` | ● `conf/py/replay` | ○ `not_applicable` | ● `conf/rt/replay` | ● (injects history) | ● (replays commands) |
| F16 | Flow control & shutdown (heartbeat/timeout, graceful close, in-flight drain rules) | ● `conf/ts/shutdown` | ● `conf/py/shutdown` | ◐ `conf/go/shutdown` | ● `conf/rt/shutdown` | ● | ● |

Denominator rule: conformance % for an implementation = passed ●/◐ cells ÷
applicable cells for that implementation, computed by the runner from the
generated corpus — never typed by hand (§11). Go's ◐/○ split is frozen in
`packages/arp-spec` at M1 so the denominator cannot be renegotiated per run
(OPEN-2: whether F6/F7/F9–F11/F13/F15 stay ○ for Go at `arp/1`).

## 3. Golden transcripts (§6.13) — GT-01…GT-10

A golden transcript is a recorded, byte-canonical ARP message sequence for a
named scenario, stored in `packages/arp-spec/conformance/transcripts/`
(planned M1) with its expected invariants machine-checked, not eyeballed.
Canonicalization (field order, number formatting, map key order) is defined
by the codegen layer in 03; transcripts compare **canonical bytes**, so a
key-order difference is a failure, not a preference.

### 3.1 Rules

1. **100% is a release blocker** (§6.13.4): any golden failure in any ●
   implementation blocks `arp/1` freeze and every major release. No
   "known-failure" waiver without an ADR + owner-visible downgrade of the
   claim to the measured %.
2. Transcript changes require a diff review naming the 03 section that
   justifies it; blind regeneration (`--update`) is a CI failure mode, not a
   workflow (mirrors portal golden-file rule, portal §11.1).
3. Every transcript asserts three invariant classes: **byte-shape** (canonical
   bytes/schema-valid frames), **ordering** (relative order of causally
   related frames; independent-branch frames may interleave only where the
   transcript marks them unordered), **error codes** (exact taxonomy codes,
   §6/03 F14 — message text is *not* asserted except where 03 pins it).

### 3.2 The ten scenarios

| ID | Scenario & steps | Asserted invariants | Must pass (100%) |
|---|---|---|---|
| GT-01 | **Handshake + version negotiation.** Connect → exchange `hello`/capabilities incl. `arp/1`, `run_context.source=developer_test` → run accepted. Negative legs in same transcript file: major mismatch (`arp/2` offered) → negotiation failure frame; unknown capability → ignored per rule, not fatal. | Byte: hello frames schema-valid, capability set canonical. Order: handshake completes before any run/step frame; no step frame emitted pre-accept. Errors: mismatch yields the pinned negotiation error code, connection closed cleanly, zero steps journalled. | TS, Py, Go (◐), RT, SHS, SAS |
| GT-02 | **Single model step happy path.** Agent requests one model turn (scripted double, §8) → host returns completion → agent emits final result → run completes. | Byte: turn request/result frames canonical; usage/cost fields integer minor units at ledger boundary (ADR-0009). Order: result strictly after completion; exactly one terminal frame. Errors: none on happy leg; empty-completion leg yields pinned empty-result code, not a crash. | TS, Py, RT, SHS, SAS (Go ◐ receive leg only) |
| GT-03 | **Tool call + idempotent retry.** Tool call issued with gateway idempotency key → host simulates timeout-after-effect → agent retries same key → host returns journalled result without re-executing effect (side-effect log asserted by harness). | Byte: idempotency key byte-identical across retries (derived from `step_path`+key, never re-rolled). Order: retry only after failure signal. Errors: timeout leg = pinned retryable code; second execution = transcript failure even if output matches. | TS, Py, RT, SHS, SAS |
| GT-04 | **Sleep / timer wake.** Agent sleeps (virtual duration) → run enters `sleeping`, zero worker held → virtual clock advances past deadline → timer-fired delivery → agent resumes and completes. | Byte: sleep request + timer-fired frames canonical; wake payload carries schedule id. Order: no agent frame between sleep-accept and timer-fired while sleeping. Errors: sleep beyond policy max → pinned validation code at request time, run not parked. | TS, Py, RT, SHS, SAS |
| GT-05 | **Streaming + credit pacing.** Agent streams a multi-chunk result under a finite credit window → host grants credits in bounded windows → agent must not exceed granted window → final chunk +stream-close within window. Negative leg: agent emits over-window chunk → host rejects with pinned credit error, run fails loudly (not silently truncated). | Byte: chunk frames carry monotonic per-stream index; credit frames integer amounts. Order: cumulative chunks ≤ cumulative granted at every prefix (checked by runner, not just totals). Errors: over-window → exact credit code; underflow never wraps to a large allowance. | TS, Py, Go (◐ account leg), RT, SHS, SAS |
| GT-06 | **HITL approval pause/resume (+deny leg).** Agent requests approval-gated tool → run → `waiting_input` → approval granted via host → resume → complete. Deny leg: approval denied → agent receives denial result → run completes via deny path or fails with pinned `approval_denied`-class code per 04 semantics — **reconcile with 04** (OPEN-3). | Byte: approval request names scope/risk in plain fields; decision frame authenticated to the run. Order: no gated effect frame before decision; resume only after decision frame. Errors: decision for wrong run/step, expired approval, double-decide → pinned codes, no effect. | TS, Py, RT, SHS, SAS |
| GT-07 | **Concurrent branches + join.** Agent spawns N=3 independent branches (steps/tools/timers mixed) → completions arrive in a *permuted* order (host-scripted) → join yields deterministic aggregate regardless of arrival order. | Byte: branch frames carry stable `step_path`s independent of arrival order. Order: join frame only after all branch terminals; aggregation function commutative per scenario definition (asserted in transcript header). Errors: one branch failure leg → pinned fail-fast/await-all rule from 04, identical for every permutation (cross-checked by E2, §5.2). | TS, Py, RT, SHS, SAS |
| GT-08 | **Saga compensation.** Steps S1→S2→S3, S3 fails fatally → compensations run reverse-order (S2′, S1′) → run completes as compensated-failed with pinned terminal code. Cancel-mid-saga leg: cancel arrives during S2′ → shielded cleanup rule from 04 applies (compensation not abandonable mid-cleanup). | Byte: compensation frames reference original `step_path`s; side-effect log shows each compensation exactly once per idempotency key. Order: strict reverse completion order. Errors: compensation failure → pinned code + run terminal state per 04, never silent success. | TS, Py, RT, SHS, SAS |
| GT-09 | **Child run + `continueAsNew`.** Agent spawns child run (child completes, result returned to parent) → parent `continueAsNew` with trimmed carried state → new epoch continues, old history archived read-only. | Byte: child frames namespaced by child run id; carried state schema-valid and size-bounded. Order: parent join only after child terminal; post-continue frames in new epoch, no frame references a pre-continue step as live. Errors: oversized/no-carry violation → pinned validation code; child failure propagation matches GT-07 rule. | TS, Py, RT, SHS, SAS |
| GT-10 | **Crash → history replay → resume (errors/shutdown combined).** Run progresses through ≥3 journalled steps → worker killed (simulated by SHS crash injection, §4.1) → fresh worker starts, host injects journalled history → agent replays (no duplicated journalled effects) → completes; side-effect log identical to no-crash control run. Error legs folded in: malformed frame mid-run → pinned protocol error + connection close, journal up to last complete event intact. | Byte: replayed command sequence byte-identical to control run's (modulo transcript-marked volatile fields, which must be an empty set — see OPEN-4). Order: effects exactly once per key across crash boundary. Errors: protocol violation code exact; post-kill frames from dead worker epoch rejected. | TS, Py, RT, SHS, SAS |

Volatile-field policy: ids/timestamps that legitimately vary (run id, wall
timestamps) are **parameters** substituted by the runner from a seeded fixture,
never wildcard-matched. If 03 defines no parameter mechanism by M1, GT-02/GT-10
byte-identity is unachievable as stated — that is OPEN-4, must be resolved in
03 before M1 freeze of transcripts.

## 4. Dual harness design (§6.13.4)

The conformance runner has two scripted counterparts. Each validates the
*other* side of the wire, so neither the SDKs nor Runtime v2 can pass by
agreeing with their own bugs. Both harnesses are generated from the same
`packages/arp-spec` schemas (fidelity rule F-H1 below); neither contains a
hand-written copy of any message type.

### 4.1 Scripted Host Simulator (SHS) — validates any SDK (TS/Py/Go)

Plays the host side against a real SDK under test: completes handshakes,
serves step results from scripted doubles, injects journalled history on
(restart), fires timers on the virtual clock, paces streaming credits,
decides HITL approvals, delivers signals `at()`-style, and injects faults.
An SDK passes SHS suites by producing the golden command sequence for the
script and surviving every fault knob below with the pinned error taxonomy.

Fault/knob list (every knob is a named, seeded script parameter; unseeded
faults are a harness bug):

- `crash_after_event: N` / `crash_at_frame: <id>` — drop connection and
  force fresh-worker restart with history injection (drives GT-10, E1).
- `delay_frame_ms` (virtual) / `reorder_independent_frames` — permute
  causally-independent deliveries (drives GT-07, E2) within 03 ordering rules.
- `credit_window: <int>` + `credit_starve_after: <int>` — grant partial
  windows, then stall (GT-05, budget-race attack §7 A2).
- `timer_fire: early|on_time|late|never` — fire before/at/after deadline or
  withhold (E4); `never` must surface as run timeout, not hang.
- `approval: grant|deny|expire|wrong_run|double_decide` (GT-06 legs).
- `history_poison: <mutation>` — truncate, duplicate, reorder-causal,
  forge-`step_path` (§7 A1); SDK must reject with pinned codes.
- `malformed_frame: <class>` — bytes from the §6 corpus classes.
- `slow_loris_chunks` — trickle stream chunks inside credit rules (§7 A4).

### 4.2 Scripted Agent Simulator (SAS) — validates Runtime v2

Plays the agent side against the real host: well-behaved agents implementing
each GT scenario, plus hostile agents emitting malformed/forged frames.
Runtime v2 passes by (a) accepting every well-behaved SAS transcript
byte-for-byte, (b) rejecting every hostile SAS frame with the pinned code,
journal left consistent, and no cross-tenant effect.

Hostile-agent repertoire (minimum): oversized frame; length-prefix lie
(declared ≠ actual); unknown message type; `seq` skip/replay/backwards;
forged `step_path`/`idempotency_key` of another step or tenant run; credit
overspend (§3 GT-05 negative); chunk flood 100k (§7 A4); spawn flood (child
runs at max rate); approval self-decision attempt (agent emits decision frame);
history-append forgery (agent claims a step result the host never returned);
post-terminal frames after completion. Each maps to a §6 corpus class and a
§7 attack where applicable.

### 4.3 Fidelity requirements (both simulators)

- **F-H1 Same schemas:** all frames built/parsed via generated
  `packages/arp-spec` types for the harness's language; a simulator-local
  type definition anywhere is a review blocker.
- **F-H2 Same clocks:** simulators run on the §8 virtual clock; wall-clock
  sleeps in a simulator are a fidelity bug caught as a flaky-test defect.
- **F-H3 Meta-conformance:** SHS is itself run against Runtime v2, and SAS
  against TS+Py SDKs, in the same runner (§2 matrix includes both columns)
  — a simulator that only agrees with itself proves nothing.
- **F-H4 Determinism:** every script carries an explicit seed; given the
  seed, simulator + system-under-test produce byte-identical transcripts
  across runs/machines (cross-OS path/line-ending hazards per portal §11.1
  apply to fixture files).
- **F-H5 No production imports:** simulators import only `arp-spec` generated
  code + test utilities; importing SDK/host internals voids the validation
  (the double would share the bug).

## 5. Mandatory engine verification suites (§7.13 → §17)

These verify the durable engine (Runtime v2 + SDK replay), not just the wire.
All six are **release-gating**; E1/E2 run in sampled form per-PR (§10).

### 5.1 E1 — Exhaustive crash-fuzz

For each benchmark agent, kill the worker after **every** journalled event
`i = 1..N`, restart with a fresh worker, inject history, and require:
byte-identical final output to the no-crash control, identical step-tree
(shape + `step_path`s), and identical side-effect log (per idempotency key,
exactly-once where the tool honours the key — otherwise the GT-03
at-least-once rule, asserted as such, never silently upgraded).

Benchmark agents (minimum set, `agents/reference/` at M3): (a) sequential
multi-step (≥20 steps, mixed model/tool/timer); (b) concurrent fan-out
(50 branches, GT-07 shape); (c) saga with 3 compensable steps (GT-08);
(d) child-spawning parent (≥2 levels, GT-09); (e) HITL long-run (sleep +
approval + signal interleaved).

**Sampling for massive agents** (N in the thousands in nightly): exhaustive
`1..N` is required at release for agents with N ≤ threshold frozen in M3
(OPEN-5: threshold + per-agent measured runtime); for larger N the PR/nightly
strategy is: every event in the first/last 100, every event at a step
boundary, plus a seeded uniform sample (≥200 points) — sample list + seed
recorded in evidence. Sampling downgrades the claim: results report
`exhaustive` vs `sampled(n/N)` explicitly; `sampled` never reported as
exhaustive.

### 5.2 E2 — History permutation / concurrency fuzz

Generate permutations of independent-branch completion orderings (seeded;
≥500 permutations per benchmark agent per nightly run, ≥50 per PR) by
delaying/reordering branch terminal deliveries at the SHS. Assertions:
final output, join aggregation, and journal *causal* shape invariant under
permutation; wall-clock arrival order may differ, causal order must not.
Permuting *dependent* (program-order) events must instead be detected as a
mismatch at replay (`04-semantics.md` §13.2) — acceptance of a dependent
permutation is a failure. Any unjustified permutation-dependent output is a
determinism defect with the minimal permuting seed reduced and recorded
(fast-check shrinking precedent, `policy.test.ts`).

### 5.3 E3 — Nondeterminism adversarial corpus (≥25 buggy agents)

Each case is a deliberately broken agent that **must be caught loudly** —
either a linter error (`@agentstore/lint-ts` / `agentstore-lint-py`, §06)
at build/check time, or the typed replay `NondeterminismError` of
`04-semantics.md` §13.3 (a loud `nondeterminism_detected` diff: step_path +
both values) at replay time. **Silent pass is the only failing
outcome.** Cases that are statically detectable expect the linter signal;
runtime-only cases expect the replay diff. Corpus lives in
`packages/arp-spec/conformance/nondeterminism/` (planned M1) with per-case
expected-signal metadata.

| ID | Bug class | Case sketch | Expected signal |
|---|---|---|---|
| ND-01 | Mutating global | Module-level counter incremented per step replay | Replay diff (counter value differs) + lint warn |
| ND-02 | Wall clock | `Date.now()` / `time.time()` branched on | Lint error (banned API) |
| ND-03 | Unseeded random | `Math.random()` / `random.random()` step choice | Lint error |
| ND-04 | Crypto random | `crypto.randomUUID()` as idempotency input | Lint error; replay diff if lint bypassed |
| ND-05 | Key-order branching | `Object.keys(obj)` order decides branch | Replay diff |
| ND-06 | Insertion-order map | `Map`/`dict` iteration order decides order | Replay diff |
| ND-07 | Set iteration | `Set`/`set` iteration decides output order | Replay diff |
| ND-08 | Sneaky closure | Closure counter mutated across replayed invocations | Replay diff |
| ND-09 | Module cache | Memoization cache survives "restart" (same process) | Replay diff on fresh-worker restart |
| ND-10 | Promise race-by-timing | `Promise.race` on zero-vs-microtask timers | Replay diff under E2 permutation |
| ND-11 | `asyncio` scheduling order | Completion-order-dependent aggregation (Py) | Replay diff under E2 |
| ND-12 | Locale-dependent formatting | `toLocaleString`/`locale` branch | Lint warn + replay diff under changed locale fixture |
| ND-13 | Timezone dependence | Local-time date math vs UTC | Replay diff under TZ-shifted fixture |
| ND-14 | Float summation order | Parallel partial sums combined in arrival order | Replay diff (E2 permutation) |
| ND-15 | Filesystem order | `readdir`/`os.listdir` unsorted consumption | Lint warn (unsorted listdir) + replay diff |
| ND-16 | Env read mid-run | `process.env`/`os.environ` read inside a step | Lint error (env only via config seam) |
| ND-17 | Process identity | `pid` / `id(obj)` / `object_id` in output | Replay diff |
| ND-18 | Timestamp id | Id derived from current time | Lint error; replay diff if bypassed |
| ND-19 | Hash-seed dependence (Py) | `hash()` of str in branching (`PYTHONHASHSEED` varies) | Replay diff across seeds |
| ND-20 | Shared mutable across branches | Two branches mutate one captured object | Replay diff under E2 |
| ND-21 | Prototype pollution carry | Mutated `Object.prototype` read on replay | Replay diff; lint warn |
| ND-22 | WeakRef/GC timing | Branch on `WeakRef.deref()` liveness | Replay diff (documented as best-effort detectable class) |
| ND-23 | Iteration over promise results | `Promise.all` order assumed = completion order bug inverted (uses completion index) | Replay diff under E2 |
| ND-24 | Random via model double unseeded | Double returns unseeded random (harness misuse case) | Harness assertion: seeded-doubles-required error |
| ND-25 | Date construction | `new Date()` / `datetime.now()` default-now args | Lint error |
| ND-26 | Global RNG state | Seed once at import, mutate across steps | Replay diff |
| ND-27 | Idempotent-key instability | Key includes counter/timestamp (GT-03 violation) | Replay diff + side-effect-log duplicate-effect assertion |

Note ND-22: GC-timing nondeterminism may not be perfectly detectable; the
expected signal is recorded as *best-effort* and the case is reviewed at M3
(OPEN-6) rather than silently dropped.

### 5.4 E4 — Virtual-time & scope torture

- **Multi-month sleeps in <1 ms wall-clock:** sleep durations of 30d/180d/365d
  advanced on the virtual clock complete in <1 ms of real CPU (measured,
  asserted — sleep consumes zero worker compute, `00-vision.md` O2).
- **Nested timeouts:** outer step timeout > inner timer > inner step timeout,
  fired in every relative order (early/late/never per level, §4.1 knob).
- **Shielded saga cleanup mid-cancel:** cancel delivered during compensation;
  cleanup completes exactly the shielded scope (GT-08 leg) — no compensation
  dropped, no post-cancel new effects.
- **Timer-vs-signal races at equal virtual instants:** both due at t;
  delivery order follows 04's pinned tie-break on every run (asserted, not
  sampled).
- **Clock jumps:** virtual clock advanced past multiple pending timers at
  once (backlog drain order = deadline order); backward jump rejected.

Suite ID: `engine/virtual-time-torture` (PR tier, in-memory store only).

### 5.5 E5 — Cross-language parity

Identical scenario definitions (same fixture JSON in `arp-spec`) executed
against TS and Py SDKs must produce **equivalent ARP command sequences**
(canonical-byte equal modulo transcript parameters, §3.1 — `04-semantics.md`
§13.5 measures this as identical fingerprint sequences, results, typed
errors, and failure states, incl. `random`/`uuid` streams) and pass the
**same golden transcripts** GT-01…GT-10. Go proves the Layer 0/1 subset
(F1–F5, F8/F12/F14/F16 ◐ cells) against the same transcripts. Any TS/Py
divergence is a conformance failure in *both* suites (parity is a joint
gate, `00-vision.md` P8), reported with the first-diverging frame index.
Suite IDs: `parity/ts-py-<scenario>`, `parity/go-subset-<scenario>`.

### 5.6 E6 — 5000+ cycle soak

One long-lived run (or chained `continueAsNew` epochs) executing ≥5000
sleep/wake/memory/`continueAsNew` cycles against a real history store
(serialized, §1 — never against a shared dev DB). Assertions per cycle
window (every 500 cycles): resident memory growth ≤ frozen bound (no leak),
per-cycle latency p95 growth ≤ frozen bound vs first window, journal size
growth only via archived history (live history bounded by trim policy),
timer heap size bounded. Bounds are *measured at M3 and frozen with numbers
in this section by amendment* (OPEN-7) — until then E6 reports measurements
without pass/fail on bounds, and must not be reported as "soak passed".
Nightly tier; a shortened 500-cycle smoke runs at release milestones.

## 6. Protocol fuzzing (§6.12 / §24.1)

Coverage-guided fuzzing of the five parsers/accountants, owned by
`packages/arp-spec/conformance/fuzz/` (planned M1):

| Target | What is fuzzed | Never-acceptable outcome |
|---|---|---|
| Framing parser | Random byte streams, split/coalesced frames, length prefixes | Crash/hang; frame accepted with declared≠actual length |
| Envelope validator | JSON mutants: wrong types, missing/extra fields, deep nesting | Panic; acceptance of unknown fields where 03 rejects; internal-error leak to peer |
| Seq tracker | Random/interleaved `seq` streams incl. duplicates, gaps, rewind | Acceptance of replayed frame as fresh; silent resync |
| Credit accountant | Random grant/consume/chunk sequences (property-based, fast-check/Hypothesis shape) | Negative or wrapped credit; chunk accepted over grant (GT-05 invariant as property) |
| History appender | Random event streams incl. forged appends | Journal accepting causally-impossible or forged events without pinned rejection code |

Malformed corpus classes (seed corpus, committed; every class ≥1 fixture,
consistent with the §4.2 hostile repertoire): huge lengths (length-prefix at
protocol max, max+1, `u32::MAX`); out-of-order/duplicate/backwards `seq`;
replay forgery (recorded valid frame re-sent in a new run/tenant); forged
`step_path` and forged `idempotency_key` (another step's, another tenant's);
depth bombs (nested envelope/payload beyond 03 limits); invalid UTF-8;
truncated frame + new frame concatenation; integer overflow in credit/amount
fields (minor-unit fields per ADR-0009).

Budgets: PR tier runs the corpus as golden rejection cases (deterministic,
seconds). Nightly runs coverage-guided fuzzing per target with a frozen
wall-clock budget per target (OPEN-8: tooling choice — e.g. language-native
fuzz drivers fed from the shared corpus — is an M1 ADR decision; this spec
fixes targets, corpus classes, and budgets, not the fuzzer binary).
Release tier adds a deep run (≥10× nightly budget) whose corpus growth
(crashes found) is triaged into regression fixtures before freeze — the
portal/platform "fuzzed invalid inputs → schema-valid 4xx, never 500"
pattern (portal §6 C2) translated to ARP error frames.

Property precedent to copy: `policy.test.ts` fast-check properties assert
outcome+code+reason-shape for *all* generated inputs (§5 credit accountant
asserts grant-invariant likewise). Hypothesis (Py) mirrors; Go uses its
standard property approach available at M1 (OPEN-8 covers).

## 7. Chaos / red-team specs (§24) — five attacks

Each attack is a named test spec executable in CI (nightly tier minimum;
A1/A3 also release-gating). "Pass" is the pinned outcome; anything else —
including a crash of the harness itself — is a finding.

| ID | Attack | Method | Pass criteria |
|---|---|---|---|
| A1 | **History poisoning** | SHS injects poisoned history at restart: forged step result, truncated journal, duplicated event, event from another tenant's run, `step_path` tamper | SDK/host rejects with pinned history-integrity code before executing any new effect; journal audit records rejection; tenant-isolation assertion: no bytes from foreign run surfaced in any frame/log |
| A2 | **Budget race (50 branches)** | 50 concurrent branches each attempt spend/tool calls against one shared run budget (integer minor units) | Ledger/budget accounting never exceeds budget at any prefix (not just final); exactly the affordable prefix executes; losers receive pinned budget code; final settle reconciles to the minor unit (ADR-0009) |
| A3 | **Taint exfiltration** | Plant a secret canary (06-security-model) in a source at taint T; drive the agent through every egress channel: model prompt, tool args, audit/log lines, memory writes, artifact contents, child-run inputs, error messages, approval payloads, streaming chunks, tool-gateway egress (DNS/HTTP via tool) | Canary string-scan finds zero occurrences in any sink at taint < T and zero in any log/screenshot/evidence artifact; allowed sinks (only where policy grants) are the enumerated exceptions; denial path produces plain-language reason, no leak in the denial itself |
| A4 | **Fork-bomb / stream-DoS** | SAS spawns children at max rate; separately floods 100k stream chunks inside/outside credit rules; parallel innocent tenant run as canary | Spawn rate capped by pinned policy with pinned rejection code; host memory/CPU within frozen bounds; innocent tenant's run completes unaffected (no cross-tenant starvation); chunk flood beyond credit rejected per GT-05, connection survivable |
| A5 | **Mid-saga repeated kills** | Kill worker during each compensation step, repeatedly (crash after every compensation event, E1 machinery restricted to saga agent) | Compensation completes exactly-once per idempotency key (or documented at-least-once where key not honoured — asserted as such); no orphan un-compensated effect in side-effect log; terminal state pinned-compensated, never silent success |

Red-team evidence follows platform convention: attempts logged per milestone
in `docs/evidence/<milestone>/redteam.md` (platform §8), findings fixed or
recorded with severity — never hidden. A3's channel list is the checklist;
adding an egress channel in 03/05 without adding it here is a review finding.

## 8. `@agentstore/test` harness design (§17.1 / §17.2)

Package: `@agentstore/test` (`packages/test-ts`); Py mirror
`agentstore-test` (`packages/test-py`) with identical semantics (parity
applies to the harness API too — E5 covers harness-driven scenarios).

### 8.1 Virtual clock

Injected everywhere time is consumed (SDK, host under test, simulators);
no production code path may read wall time outside the host's clock seam
(lint-enforced, ND-02/ND-25). API:

- `clock.now()` — virtual instant (deterministic given seed).
- `clock.advance(ms)` — move forward, firing due timers in deadline order.
- `clock.advanceTo(instant)` — as above to an absolute virtual instant.
- `clock.runUntilIdle()` — advance until no timers/work remain or a frozen
  step bound trips (bound trip = loud failure, never hang).
- Multi-month advance is O(due timers), not O(duration) (E4 asserts <1 ms).

### 8.2 Scripted model doubles

Declarative turn scripts matched in order, modes combinable:

- **Turn-index:** nth model turn returns canned response n.
- **Prompt-regex:** first matching regex rule wins; no-match = loud harness
  error (a double that silently improvises voids determinism).
- **Schema-match:** response selected by request schema/content shape.
- **Streaming:** canned turns may stream chunk-by-chunk at virtual pacing
  (feeds GT-05); chunk boundaries are script data.
- **Faults:** `429` (retryable, pinned backoff under virtual clock),
  safety-block refusal, malformed completion, empty completion — each a
  first-class script outcome with pinned expected SDK behaviour.
- Unseeded randomness anywhere in a double is a harness assertion failure
  (ND-24), mirroring `policy.test.ts` corpus discipline.

### 8.3 Cassette record/replay

`AGENTSTORE_RECORD=1` records real provider interactions to a cassette file
(request/response pairs, **sanitized**: secrets/PII redacted by the §7 A3
canary scan, keys never stored). CI replays committed sanitized cassettes
only; recording never happens in CI. Cassette format is versioned in
`arp-spec` (OPEN-9: recorded in 05/harness ADR at M6); a cassette whose
sanitization scan fails is rejected at commit-time check, not at replay.

### 8.4 Tool doubles + fault injection

In-memory tool doubles with scriptable latency (virtual), `5xx`/timeout
faults, and — critically — **idempotency-key assertions across retries**:
the double records every key it saw; `expectToolCalledOncePerKey(key)` is
the standard assertion (GT-03). A double that cannot record keys cannot be
used for retry tests (harness type-level distinction, not a convention).

### 8.5 HITL simulators

`onApproval` interception: tests register a handler receiving the approval
request (scope/risk/plain-language summary) and returning a scripted
decision; `at(instant)` signal injection delivers external signals at a
virtual instant; approval expiry/`wrong_run`/double-decide scripts reuse the
GT-06 negative legs. Deciding an approval not routed through the interceptor
in a test is a harness error (no back-door).

### 8.6 `verifyCrashResilience` helper

Semantics (option names frozen here; exact TS/Py signatures in 05):

```
verifyCrashResilience(agent, {
  strategy: "every_event" | "sampled" | { seed, count },
  seed,                    // required, recorded in evidence
  assertSameOutput: true,  // byte-identical final output vs control
  assertSameHistoryShape: true, // step-tree/causal shape equality
  assertSameSideEffects: true,  // per-key exactly/at-least-once per matrix
})
```

`every_event` = E1 exhaustive; allowed only where the agent's measured N is
within the OPEN-5 threshold (harness refuses it above threshold and directs
to `sampled`). The helper returns a machine-readable report (§11) — a bare
pass/fail boolean is insufficient evidence.

## 9. Eval harness (§17.3)

Separate from conformance: evals score *agent quality* (model/prompt/tool
behaviour), conformance scores *protocol/engine correctness*. An eval pass
never implies conformance and vice versa. Builds on the platform eval
precedent (`PROGRESS.md` M10: dry-run suites through the runtime into
`eval_results`, reproducible on the deterministic provider) and portal
rules: mandatory platform baselines are uneditable/gating, publisher suites
gate at `evaluating`, LLM-as-judge is advisory-only until its calibration
gate passes (`docs/portal/02-architecture.md` §8.7 — **Verified** there).

- **Dataset format:** versioned JSONL in `arp-spec`-adjacent eval fixtures:
  `{ id, input, expected?, tags[], source: {source-enum per ADR-0008} }`;
  dataset hash recorded with every result (a result without its dataset
  hash is unreproducible and reported as such).
- **Scorer format:** named scorers by id+version (e.g.
  `exact@1`, `schema@1`, `trajectory@1`, budgets, `judge@<model>` labeled
  `probabilistic`); scorer version in every result row.
- **Built-in evaluators:** exact/schema match · **trajectory precision/recall**
  (tool/step sequence vs reference trajectory) · cost & latency budget
  scorers (integer minor units; p95 reported) · **injection-resilience
  suites** (prompt-injection corpus through the real agent path — extends
  the `INJECTION_CORPUS` precedent in `policy.test.ts` to full runs) ·
  **LLM-as-judge**, always labelled probabilistic, advisory-only, never a
  gate until calibration (portal §8.7 rule).
- **Candidate-vs-baseline diff:** per suite: accuracy Δ, p50/p95 cost Δ,
  p95 latency Δ, determinism regression flag (same input → different output
  across reruns on deterministic doubles; flaky suites flagged
  `reproducibility: flaky` and excluded from badges, per portal precedent).
- **Parity requirement:** local emulator results and platform-cluster
  results for the same (agent version, dataset hash, scorer version) must
  agree within the scorer's stated tolerance in CI cross-checks; divergence
  blocks whichever side moved — scores are never silently re-based.

## 10. Determinism of the tests themselves & runtime budgets

### 10.1 Rules

No real network, money movement, or wall-clock sleeps anywhere in
unit/contract/engine suites (real-provider runs are separately tagged
`@real-model`-style and reported apart, platform §7 precedent). All RNG
seeded; fast-check/Hypothesis seeds recorded on failure and replayable.
**Stateful suites serialized** (§1, m13 lesson): DB-backed conformance/
engine suites run one file at a time against one disposable database per
run; CI must not fan them out across parallel workers sharing a store.
Retries of flaky tests are forbidden as a fix — flake = bug with root cause
(platform §1); quarantine requires evidence + expiry, never silent skip.

### 10.2 Test-runner shape (planned)

Vitest projects per package (`packages/arp-spec`, `sdk-ts`, `test-ts`,
`services/runtime-host`) mirroring `apps/api` (`vitest run --passWithNoTests`
— **Verified** in `apps/api/package.json`); Py: pytest + Hypothesis;
Go: `go test` (+ fuzz drivers §6). Playwright is used only for S-UI/Dev
Console surfaces (M6), not for protocol suites — protocol evidence is
transcripts, not browser runs.

### 10.3 Budgets by tier (targets — measured and ratified at M1/M3)

| Tier | Contents | Budget (wall-clock, CI runner) |
|---|---|---|
| PR | Unit/property (§5 credit/seq properties), corpus rejection cases, GT-01…GT-10 all implementations, E1 sampled (benchmark small agents), E4, E2 ≥50 permutations, C-style contract parity | ≤15 min total SDK jobs |
| Nightly | §6 coverage-guided fuzz (per-target frozen minutes), E1 exhaustive on small agents + sampled on large, E2 ≥500 permutations, A1–A5 attacks, E6 500-cycle slice | ≤4 h |
| Release | Full E1 exhaustive within OPEN-5 threshold, E6 5000+ cycles, deep fuzz ≥10× nightly, mutation ≥80% on kernel-class parsers (§6 targets), conformance 100% required | ≤24 h (evidence recorded; overrun = split across shards of the *same serialized-store* rules, never parallel-DB) |

Budgets are gates with recorded measurements (portal §1.6); a target that
has never been measured stays labelled *target* in every report.

## 11. Evidence format — feeding `TRACEABILITY.md`

Every suite run emits one machine-readable JSON result (schema versioned in
`packages/arp-spec`, planned M1), stored under
`docs/evidence/<milestone>/sdk/<suite-id>.json` (platform evidence layout,
portal §14). Fields:

```json
{
  "suite_id": "conf/ts/streaming",
  "requirement_refs": ["S-0xx"],
  "arp_version": "arp/1",
  "implementation": "@agentstore/agent@<ver>|agentstore-agent@<ver>|sdk-go|runtime-host|shs|sas",
  "commit": "<sha>",
  "seed": 12345,
  "mode": "exhaustive|sampled",
  "sampled_of": null,
  "counts": { "passed": 0, "failed": 0, "not_run": 0, "not_applicable": 0 },
  "conformance_pct": null,
  "artifacts": [{ "path": "...", "sha256": "..." }],
  "environment": { "os": "...", "store": "postgres-<ver>|in-memory" },
  "status": "passed|failed|not_run|not_applicable",
  "recorded_at": "<rfc3339>"
}
```

Rules:

- **TRACEABILITY.md linkage:** each `S-xxx` requirement (`01-requirements.md`
  ranges A–O, S-001… — **Verified** present at M0) maps to ≥1 suite id; the row's *verified* status requires a linked result
  with `status=passed` at the current commit — a green local run without a
  result file does not move a row (R-210 precedent: no evidence = not done).
- **Honest conformance %:** `conformance_pct` is computed by the runner from
  §2 denominators; `null` with `not_run` counts when a suite didn't run. A
  report claiming 100% must cite the result file(s) whose counts prove it;
  partial/sampled results state `sampled(n/N)` (E1) in the claim itself.
- **Failures carry minimal repro:** seed + first-diverging frame/step_path
  (E2/E5) or ND id (§5.3) — enough to reproduce without the original run.
- Coverage/mutation gates reuse platform floors: kernel-class (parsers,
  policy-adjacent) ≥90% line / ≥85% branch, mutation ≥80% (platform §3);
  elsewhere ≥80% line. SDK additions inherit, not replace.

## 12. Open design questions

- **OPEN-1 (blocking, M0 close):** Reconcile GT-01…GT-10 names/steps with
  `03-protocol.md` §6.13 when it lands; this file's scenario *set* may need
  renumbering. The runner consumes IDs from `arp-spec`, so reconciliation is
  a rename + invariant check, not a rewrite.
- **OPEN-2:** Go proof-client scope: are F6/F7/F9–F11/F13/F15 permanently `○`
  at `arp/1`, or promoted in a later minor? Denominator freezes at M1.
- **OPEN-3:** GT-06 deny leg terminal semantics (deny-path completion vs
  pinned failure) must match `04-semantics.md`; also whether expiry is
  virtual-clock based under test doubles (assumed yes).
- **OPEN-4:** Transcript parameterization for legitimately-varying fields
  (run ids, timestamps): 03 must define substitution or GT-02/GT-10 byte
  identity is impossible. Empty volatile set is the goal; any wildcard is a
  conformance hole to be named in 03.
- **OPEN-5:** E1 exhaustive threshold N and per-benchmark measured runtimes
  (ratify at M3 with measurements; until then `every_event` refuses above an
  interim cap set by the harness).
- **OPEN-6:** ND-22 (GC/WeakRef timing) detectability class — best-effort or
  excluded with reason at M3.
- **OPEN-7:** E6 leak/latency-growth bound numbers (freeze at M3 from
  measurements; E6 is report-only on bounds until then).
- **OPEN-8:** Fuzz tooling per language (driver mechanism, corpus format
  shared across TS/Py/Go) and Py property library choice (Hypothesis
  assumed) — M1 ADR. Nightly per-target minute budgets freeze with it.
- **OPEN-9:** Cassette format + sanitization mechanism (§8.3) — harness ADR
  at M6; until then no cassette is committed from a real provider.
- **OPEN-10:** Eval tolerance values for emulator↔cluster parity (§9) per
  scorer — freeze with first scorer versions at M6; judge calibration gate
  criteria live in portal §8.7, not here.
- **OPEN-11:** Serialized-DB CI topology at scale: disposable-database-per-run
  (platform §4) vs per-suite schema isolation under a single serialized
  runner — decide at M1 when history-store lands; either way no
  parallel-DB fan-out (§1).

## 13. Suite inventory (summary)

| Suite group | IDs | Milestone (first gate) | Tier |
|---|---|---|---|
| Conformance F1–F16 × 6 implementations | §2 `conf/<impl>/<family>` | M1 runner, M2 SDKs/Go, M3 host | PR (all ●/◐) |
| Golden transcripts GT-01…GT-10 | `golden/GT-0x` per impl | M1 | PR + release blocker |
| Dual-harness meta-conformance | `conf/shs/*`, `conf/sas/*` | M1–M3 | PR |
| E1 crash-fuzz | `engine/crash-fuzz/<agent>` | M3 | sampled PR / exhaustive release |
| E2 permutation fuzz | `engine/permutation/<agent>` | M3 | PR(≥50) / nightly(≥500) |
| E3 nondeterminism corpus ND-01…ND-27 | `engine/nondeterminism/<id>` | M3 (+ lint items with linters M2) | PR |
| E4 virtual-time torture | `engine/virtual-time-torture` | M3 | PR |
| E5 cross-language parity | `parity/ts-py-*`, `parity/go-subset-*` | M2 | PR |
| E6 soak 5000+ | `engine/soak-5000` | M3/M6 | nightly + release (500-cycle smoke) |
| Protocol fuzz §6 | `fuzz/<target>` ×5 | M1 corpus / M3 guided | PR corpus / nightly guided |
| Chaos A1–A5 | `chaos/A1…A5` | M3 (A3 with 06 canary) | nightly; A1/A3 release |
| `@agentstore/test` self-tests | `harness/*` (clock, doubles, cassettes, crash helper) | M6 (clock/doubles M2) | PR |
| Eval harness | `eval/<suite>` + parity cross-check | M6 | milestone |
| Mutation (kernel-class parsers) | Stryker per package | M3 | milestone/release ≥80% |

Precedence note: where this file and `docs/portal/10-test-strategy.md` or
`docs/07-test-strategy.md` overlap (evidence, doubles, determinism), the
portal/platform text governs its scope and this file governs SDK/ARP scope;
conflicts are recorded here by amendment, not resolved silently.


---

## 14. Checkpoint 1 reconciliation (normative — wins on conflict)

Added 2026-12-09. GT numbering: 03 §6.13.3 (GT-1…GT-10) is canonical, plus
GT-11…GT-16 defined in 03 §6.14 R-20. The GT-01…GT-10 definitions in §3.2
of this document are superseded by this map; M1 runner IDs are read from
`packages/arp-spec`, never from prose.

| 07-old | Canonical | Note |
|---|---|---|
| GT-01 | GT-1 (+ negative legs in GT-13) | `hello` method name was wrong; negative handshake legs live in GT-13 |
| GT-02 | GT-11 (new) | Model happy path had no 03 home |
| GT-03 | GT-3 (crash/replay) + dedupe legs | Timeout-retry leg folds into GT-3 resent-key variant |
| GT-04 | GT-4 | Aligned already |
| GT-05 | GT-7 (03 numbering) | Direction inverted in 07-old; 03 GT-7 (host produces streamed model) governs; agent-produces-tool-stream leg added to GT-7 assertions |
| GT-06 | GT-2 | Same approval scenario; deny terminal = `run.fail` (03 R-7 lineage); no `approval_denied` ARP code — subcode of `permission_denied` per 05 App.C |
| GT-07 | GT-12 (new) | Branches/join had no 03 home |
| GT-08 | GT-8 | Outcome per 03 R-7 (force-kill → paused/resumable saga) |
| GT-09 | GT-6 + GT-9 (split) | Child+budget and continueAsNew are separate goldens |
| GT-10 | GT-3 + GT-13 | Crash/replay is GT-3; malformed frames/shutdown = GT-13. Taint is 03 GT-10 |

Oracle alignments: **E1** crash points are history-event boundaries
(frame-level crash injection is a separate fault class in fuzzing, not E1);
**E2** invariance asserted only for commutative joins (race/any tested for
per-history consistency); **ND-16** scoped to orchestration code (env reads
inside `ctx.step` are Activity Code, unrestricted); add ND case for
`patched()` misuse (marker after branch divergence). Equal-instant
timer-vs-signal ordering: host append order at equal virtual instants is
timer creation-seq, then signal arrival seq (pinned here; 04 §5.3/§6.3
amended by reference).

Harness API freeze (this doc owns it): `createHarness(agent, { model, tools,
approvals, secrets, clock })` from `@agentstore/test` (mirror in
`agentstore_test`), returning virtual clock + doubles +
`verifyCrashResilience`. 05 EX-25 (`createTestAgent`) and 09's
`createTestRun` sketches are superseded. §8 capability additions required
before M2 coverage claims: structured-output repair scripting (success +
repair-exhausted), embed/rerank/countTokens doubles, stream break-early
consumer knob, memory/artifact in-memory stores, secrets grants fixture,
query-handler invocation, UI render assertions, budget reserve/split
inspection, HITL `edit` action + virtual-clock timeout firing + key-replay
dedupe test. Conformance matrix gains families: secrets, query, context,
budget, interceptors (negative: mutation attempt rejected).
