# AgentStore Agent SDK — durable execution semantics (04)

Status: Milestone 0 normative semantics, prompt §7. Binding index:
`docs/sdk/README.md`. Wire format, framing, message catalog, and canonical
byte encoding are owned by `03-protocol.md` (not yet published at time of
writing); this document fixes the *semantic* objects, orders, and failure
behaviors those wire messages must express. Language API shapes are owned by
`05-api-design.md`; security mechanisms by `06-security-model.md`; test-suite
architecture by `07-test-strategy.md`. Where this document needs a wire name,
field, default, or encoding that §7 does not fix, it says **OPEN-O<n>** and
collects it in Appendix B instead of inventing a value. OPEN items do not
block conformance to everything else here, but an implementation claiming
cross-language parity must close the OPEN items it depends on (notably the
PRNG algorithm and canonical encoding) in 03 or an ADR before M1 codegen.

The key words MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY are to be read as
in RFC 2119.

## 0. Conformance goal

Two independent implementations (TypeScript, Python, Go proof client) are
conforming iff, given the same inputs defined in §3.1, they emit the same
command sequence (defined in §3.4 over fingerprints, not raw wire bytes) and
the same failure behavior at every history prefix. Raw wire bytes are 03's
concern; if command sequences match semantically and 03 canonical encoding is
honored, wire bytes match too.

Inherited platform facts this document relies on (from
`docs/sdk/README.md`): history store keys are `(tenant_kind, tenant_id,
run_id)` with consumer runs partitioned by `workspace_id` and publisher/test
runs by `organization_id` (ADR-0010); `run.source ∈ production |
developer_test | preview | eval | reviewer` (ADR-0008); Runtime v2 run
states extend the legacy 8-state DB enum additively with `sleeping,
waiting_signal, waiting_input, paused, continued_as_new, cancelling,
completing, timed_out`, and `waiting_approval` is kept as a legacy alias
emitted for `waiting_input` during the transition window (window length:
OPEN-O06). SDK-visible budgets are integer minor units at the ledger
boundary (ADR-0009); this matters only where budgets carry across segments
(§8).

## 1. Canonical vocabulary (§7.1)

### 1.1 Run, segment, chain

- A **Run** is one logical agent execution. It has an immutable `run_id`
  assigned at creation by the host. `run_id` MUST NOT change for the life of
  the run segment and MUST NOT be reused for a different run in the same
  tenant.
- A run may be split into **segments** by continueAsNew (§8). Each segment
  is a separate Run record with its own `run_id`, all sharing one immutable
  `chain_id`. Segment *n+1*'s `run_id` is fresh; `chain_id` is preserved
  exactly. Correlation across segments is by `chain_id`, never by `run_id`.
- The **segment header** is history event `E[0]` of every segment (§1.5) and
  carries at minimum: `run_id`, `chain_id`, predecessor segment `run_id`
  (null for the first segment), tenant key `(tenant_kind, tenant_id)`,
  `run.source`, the pinned artifact triple (§9.1), the initial input (or a
  host reference to it, per 03), the history limits in force for the segment
  (§8.1), the execution mode (§2), and `started_at` (host time of creation).
- A **parent link** names the spawning run segment for child runs (§11,
  row 8). Parent links are preserved across continueAsNew (§8.3).

### 1.2 Attempt

An **Attempt** is one host dispatch of a worker to execute or replay a run
segment up to its live frontier. A segment accumulates attempts across
crashes, restarts, sleep/wake cycles, and pauses. `attempt_id` is a
host-assigned wire field (03: TBD, OPEN-O03); no semantic rule in this
document depends on its value except poison-run accounting (§10.4), where
attempts are counted, not identified.

A **step attempt** (§4.2) is one execution try of an Activity inside a
`ctx.step`. Step attempts are nested inside run attempts: a single run
attempt may contain many step attempts, and a step attempt that crashes the
worker interrupts the run attempt. Retry option `maxAttempts` counts step
attempts only.

### 1.3 Command

A **Command** is an intent emitted by Orchestration Code (§1.6) through the
SDK, addressed to the host. Command *kinds* in this document are semantic
names; their wire names are 03's (OPEN-O03):

| Semantic command | Meaning |
|---|---|
| `step.invoke` | Execute Activity Code for a step; await its recorded return or error |
| `timer.start` | Start a durable timer (§5) |
| `timer.cancel` | Cancel a timer that has not fired (race losers, §6/§7) |
| `wait.signal` / `wait.input` / `wait.child` / `wait.trigger` | Block until a source in §6 completes |
| `signal.consume` | Mark a buffered signal event consumed (§6.3) — may be folded into the wait result by 03 (OPEN-O03) |
| `child.spawn` | Create a child run exactly once (§9, §11 row 8) |
| `child.cancel` | Request cancellation of a child run (scope cleanup, §7.3) |
| `memory.read` / `memory.write`, `artifact.write` | Memory/artifact operations (§11 rows 4–5; host surface per 02/M4) |
| `saga.register` | durably record a compensation (§4.5) |
| `patch.marker` | Record the evaluation outcome of `ctx.patched(id)` (§9.3) |
| `checkpoint.write` | Checkpoint-mode state boundary (§2.2) |
| `continueAsNew` | Atomically close this segment and create its successor (§8.2) |
| `run.complete` / `run.fail` | Terminal orchestration outcomes |

Status and query registration (§12) are **not** commands. Heartbeats (§4.3)
are not commands.

### 1.4 Event

An **Event** is a host-recorded fact appended to a segment's history. Events
are the only input (besides `initial_input`) that Orchestration Code may
observe. An event's payload is frozen once appended; corrections happen only
by appending new events (e.g. a failure event supersedes an in-progress
step attempt). Event kinds used below: segment header, command accepted,
step completed, step failed (retryable and terminal), timer fired,
timer cancelled, signal received, input received, approval requested,
approval decided, child created, child completed/failed, memory/artifact
operation outcome, compensation registered, compensation completed,
compensation failed, patch marker evaluated, checkpoint written,
in-flight cancellation requested, history budget warning, segment closed
(`continued_as_new`), run completed, run failed. Kind names on the wire are
03's (OPEN-O03); the *set* above is normative-semantic.

### 1.5 History

The **History** of a segment is the ordered, append-only sequence
`E[0..N]` of its events. `E[0]` is the segment header. Order in `E` is the
sole ordering evidence: there is no wall-clock partial order available to
Orchestration Code beyond the `event_time` timestamps carried by events
(§3.3). N grows monotonically within a segment. Byte size of a history is
the sum of canonical encoded event sizes as defined by 03 (exact accounting
rule: OPEN-O02). History is tenant-scoped; no read path may cross tenants
(README/ADR-0010; enforcement in 06).

### 1.6 Orchestration Code and Activity Code

**Orchestration Code** is the developer's deterministic function (§3):
it receives `initial_input` and the `ctx` object, and emits commands. It
MUST be a pure function of `(initial_input, history_prefix)` in the sense
of §3.2. All branching in Orchestration Code is therefore replayable.

**Activity Code** is any code executed inside a `ctx.step` callback
(§4.1). Activity Code is unrestricted: it may read wall clocks, use real
randomness, perform I/O, iterate unordered collections. While an activity
is executing it produces no history; its **return value or raised error is
the recorded outcome**. On replay, if that outcome is recorded, the activity
MUST NOT be re-executed (§4.1 memoization). If the worker crashes before the
outcome is recorded, the activity may execute again on a later step attempt
— side-effect safety in that window is the developer's, subject to §11.

The boundary is lexical and SDK-enforced: code inside the step callback is
Activity Code; code outside it that runs in the orchestration executor is
Orchestration Code. SDKs MUST keep the two in separate execution contexts so
that activity-only capabilities (I/O, clocks) are not silently available to
orchestration (§3.6 guards are the dev/test enforcement of this boundary).

### 1.7 Step, step_path

A **Step** is one `ctx.step` invocation from Orchestration Code. Every step
invocation has a **step_path** (§4.4) that uniquely addresses it within the
segment. Step paths address recorded outcomes, structure the fingerprint
(§3.4), name the idempotency key (§4.3), and appear in every error that
escapes a step (§10.1).

### 1.8 Run states used by this document

`running`, `sleeping` (§5), `waiting_signal`, `waiting_input` (§6),
`paused` (§10.3), `continued_as_new` (segment terminal, §8.2), `cancelling`
(scope/shield/resume transitions, §7.3), `completing`, `failed`, `timed_out`.
Publication states of marketplace agent versions (the 18-state machine,
ADR-0008) are a different machine and MUST NOT be conflated with these.

## 2. Two execution modes (§7.2)

Every agent/run selects exactly one mode, recorded in `E[0]`. The switch is
a single configuration value (03/02: field name OPEN-O03); Orchestration
Code is identical in both modes and uses the same ARP primitives (§1.3).
Mode MUST NOT change mid-segment; continueAsNew (§8) creates a new segment
which MAY select a different mode (recorded in its own `E[0]`).

### 2.1 Durable Replay mode (default)

The host supplies a history prefix `E[0..K]` to the SDK. The SDK
re-executes Orchestration Code in **replay mode**: every command the code
emits is matched against the recorded command subsequence of `E` (§3.4,
Appendix A); recorded completions are delivered as results, recoverable
errors are rethrown as typed exceptions at the same `step_path` (§10.1), and
**no completed step, model call, or tool call is re-run**. Activity Code
for a completed step never executes during replay. Execution becomes
**live** at the first emitted command that has no matching recorded
command/outcome pair (the *live frontier*, Appendix A). All guarantees in
§11 row 1–8 that say "exactly-once replay" apply in this mode.

### 2.2 Checkpoint mode

`ctx.checkpoint(state)` writes a durable boundary: the host appends a
`checkpoint.write` event carrying the developer-serialized `state` (encoding
per 03, OPEN-O02) and the history index at which it was taken. On crash,
execution resumes from the **most recent checkpoint**: SDK restores the
state variable and continues after that checkpoint call site. Code between
checkpoints re-executes after a crash. Therefore:

- Side effects performed between checkpoints may repeat (at-least-once in
  that window). The **developer owns idempotency between checkpoints** —
  e.g. by issuing tool calls with stable idempotency keys or an outbox —
  because the SDK records no per-step outcomes there. §11 rows degrade in
  this mode as noted per row.
- Steps completed *at or before* the latest checkpoint are not re-run;
  their outcomes are folded into checkpoint state by the developer's own
  code (the SDK does not memoize them individually in this mode).
- `ctx.step`, timers, waits, sagas, and scopes are the same primitives;
  their recorded outcomes are whatever the checkpoints capture, not
  per-command memo entries. Durable time (§5) still suspends the worker the
  same way: a checkpoint-mode run blocked in `ctx.sleep` past the fast-wait
  threshold is `sleeping` with the worker suspended, and wakes identically.
- `ctx.patched(id)` in checkpoint mode: marker events are part of the
  checkpoint stream; semantics otherwise as §9.3. Whether a run may mix
  per-step replay memoization inside a checkpoint-mode run is OPEN-O08.
- Determinism requirements of §3 still apply to Orchestration Code in
  checkpoint mode **to the extent needed for `patched()` and for
  reproducible re-execution between checkpoints to be meaningful**; the
  strong replay-mismatch guarantee (§3.5) is a Durable Replay mode
  guarantee. Checkpoint-mode code that is nondeterministic between
  checkpoints will silently diverge rather than raise
  `NondeterminismError` — linters/guards (§3.6) are the primary defense
  there. (Exact interop rules: OPEN-O08.)

### 2.3 Mode selection guidance (non-normative)

Durable Replay is the default and the only mode that earns the §11 table
verbatim. Checkpoint mode trades per-step guarantees for simpler mental
models in short, mostly-linear agents. Choosing Checkpoint mode MUST be a
deliberate, recorded configuration decision, not a fallback.

## 3. Determinism contract (§7.3)

### 3.1 The purity equation

Let `P` be Orchestration Code (identified by the pinned artifact triple,
§9.1, including its configuration), `I` the segment's `initial_input`, and
`E[0..K]` a history prefix. Conforming execution satisfies:

```
execute(P, I, E[0..K]) -> (command_sequence, terminal_or_blocked_state)
```

as a **pure function**: same `(P, I, E[0..K], patched_set_snapshot, mode)`
always yields the same command sequence and the same per-command outcomes
delivered to each branch. Nothing else may influence it: not attempt_id,
worker identity, host wall clock, host process memory, dictionary/object
iteration order of the host language, goroutine/thread scheduling, or load.
Patched-set snapshot is the deployment-time set of patch ids in force at
the live frontier (§9.3); during replay it is overridden by recorded marker
outcomes.

### 3.2 What this forbids in Orchestration Code

Orchestration Code MUST NOT observe, directly or indirectly: wall-clock
time except via `ctx.now()` (§3.3); randomness except via `ctx.random()` /
`ctx.uuid()` (§3.3); unordered collection iteration where iteration order
can affect emitted commands; I/O; environment/node/process state; locale-
or timezone-dependent formatting that can affect commands; concurrent
primitives outside `ctx` (§7). Code that needs any of these belongs in
Activity Code (§1.6), whose result is recorded and replayed as data.

### 3.3 Deterministic replacements

- **`ctx.now()`** — history-anchored clock. It returns the `event_time` of
  the most recently consumed history event at the call point; before any
  non-header event is consumed it returns the `started_at` in `E[0]`. It is
  therefore non-decreasing along any execution and identical on replay.
  Implementations MUST NOT return unrecorded host wall time to
  Orchestration Code. (Consequently, "current time" at the live frontier is
  by definition the last recorded event's time; code needing fresher time
  must obtain it through a recorded event — a step, a timer firing, a
  signal.) Whether the first live `ctx.now()` is anchored to host time
  captured into a synthetic event before return is an implementation
  strategy detail, provided the returned value is the recorded anchor.
  Comparisons, `ctx.sleepUntil` arithmetic (§5), and timestamped status
  strings all use this clock.
- **`ctx.random()`** — deterministic PRNG keyed by `(run_id, seq)`, where
  `seq` is a **single shared counter** incremented once per draw of *either*
  kind (`ctx.random()` or `ctx.uuid()`) in deterministic execution order
  (replay order = record order, §7.2) — ADR-0016 pins this (supersedes any
  disjoint-counter reading). It returns a double in `[0, 1)`. Required
  properties, algorithm-agnostic (algorithm now pinned by ADR-0016:
  HMAC-SHA256 counter-mode stream, `uint64be/2^64` mapping):
  (P1) identical `(run_id, seq)` yields identical output on every host,
  language, attempt, and restart; (P2) output does not depend on
  `attempt_id`, worker, wall time, or any OS entropy source; (P3) distinct
  `seq` values within a run yield statistically independent streams
  suitable for shuffling, sampling, and jitter;
  (P4) the sequence is reproducible from `E[0]` alone — no secret seed is
  drawn at runtime, so the run_id is the only key material;
  (P5) `ctx.random()` calls inside Activity Code are **not** this API —
  activity randomness is real and its outcome is recorded (§1.6); the two
  never share a counter.
  The concrete algorithm is pinned by **ADR-0016** (HMAC-SHA256 counter-mode,
  seed = `utf8("arp-prng-v1") || utf8(run_id) || u64be(seq)`; `run_id` fed as
  canonical UUID-string UTF-8 bytes). §7's properties remain the contract;
  ADR-0016 is the conforming instantiation (test vectors in
  `packages/arp-spec/vectors/`). Range-specific helpers (integers,
  choices) are 05's surface and MUST be built on exactly this stream.
- **`ctx.uuid()`** — deterministic identity derived from `(run_id, seq)`
  over the **same shared counter** as `ctx.random()` (ADR-0016: each draw
  of either kind consumes the next seq; calls to one therefore *do*
  perturb the other's subsequent values — by design, pinned for
  cross-language identity). Properties mirror P1–P4: same call
  point on replay yields the same value; no OS entropy; uniqueness across
  call points within a run by construction. Presentation form is RFC 4122
  UUID text; derivation is ADR-0016 (SHA-256 name-based, version 5).

### 3.4 Command fingerprint

Every command emitted during replay is matched to history by **fingerprint**:

```
fingerprint(command) = (command_type, step_path, canonical_target)
```

- `command_type` is the semantic kind (§1.3) mapped to its 03 wire name.
- `step_path` is the emitting invocation's path (§4.4); for commands not
  issued inside a step (waits, timers at branch level, spawns, markers,
  continueAsNew) it is the path of the enclosing scope/branch/step context
  that issued them (§4.4 paths cover these uniformly).
- `canonical_target` is the deterministic encoding of everything the
  command addresses: target identity plus its full argument payload,
  canonically encoded (03 canonical rules: key order irrelevant, encoding
  of numbers/strings/absence-vs-null fixed by 03 — OPEN-O02). Volatile
  per-attempt fields (attempt_id, worker id, dispatch timestamps, retry
  counters, client-generated ids derived per attempt) MUST be excluded.
  Two commands with equal fingerprints MUST have semantically equal
  arguments; unequal arguments MUST yield unequal fingerprints. (Digest
  vs. full-payload comparison is a 03 implementation choice; the equality
  semantics here are normative.)

Replay matching rule: the *i*-th command emitted in replay order (§7.2)
MUST have the same fingerprint as the *i*-th recorded command. Any deviation
is a determinism violation (§3.5). Command identity therefore does not
depend on display metadata: step `title`/`description` (§4.3) MUST NOT be
part of `canonical_target` — retitling a step is a presentation change and
MUST NOT break replay of recorded histories (subject to §9.3 marker rules
when behavior changes, which is a different thing from display text).

### 3.5 Replay mismatch → `NondeterminismError`

On fingerprint mismatch, or on a command arriving where history has a
recorded command of a different path/type, or on history ending with an
unconsumed completion for a command replay never emits, the SDK MUST abort
the attempt with **`NondeterminismError`** and MUST NOT emit any live
command beyond the mismatch point. The error value MUST carry:

- `expected`: fingerprint (and type/path) of the recorded command;
- `actual`: fingerprint (and type/path) of the emitted command, or
  `absent`/`extra` markers for the unconsumed/extra cases;
- `step_path`: the mismatching path;
- `history_index`: index in `E` of the expected command's event;
- `source_frame`: best-effort source location of the emitting call site
  (function name, file, line where the host can capture it; may be null on
  hosts without source capture — the null case MUST be distinguishable
  from a captured frame);
- `diff`: a redacted expected-vs-actual comparison of `canonical_target`
  (field-level keys that differ; raw secret-bearing values MUST be redacted
  per 06 — digests and key names are the safe representation);
- `hints`: zero or more root-cause hints from the heuristic list below,
  matched conservatively (hints are advisory; the error itself is certain).

Heuristic hints include at least: wall-clock read (`Date.now`,
`time.time`, `time.Now`, `new Date()`); platform randomness (`Math.random`,
`random.*` module-level, `rand.*`); unsorted Map/Set/dict iteration feeding
command order or arguments; locale-dependent ordering/formatting;
floating-point environment variance; host-language concurrency racing
outside `ctx` (e.g. `Promise.all` completion-order assumptions);
conditional step skipping changed without `ctx.patched` (§9.3); time-based
branching on unanchored clocks.

A mismatch is deterministic: re-dispatching the same `(P, I, E)` will
reproduce it. The host therefore MUST NOT treat `NondeterminismError` as a
transient worker failure for purposes of blind re-dispatch beyond the
poison accounting of §10.4; the run's terminal state mapping for
nondeterminism is OPEN-O05 (`failed` is the working assumption).

### 3.6 Prevention: linters and dev/test runtime guards

Detection at replay (§3.5) is the backstop; prevention is earlier:

- **Linters** (`@agentstore/lint-ts` ESLint plugin; `agentstore-lint-py`
  Ruff plugin — canonical names per README) MUST flag, in Orchestration
  Code: wall-clock APIs (`Date.now`, no-arg `Date`, `performance.now`,
  Python `time.time/monotonic`, Go `time.Now`), platform RNG
  (`Math.random`, `crypto.randomUUID`/`getRandomValues`, module-level
  `random.*`, Go `math/rand` global sources), timers-as-sleeps
  (`setTimeout` used for control flow), and unordered-iteration patterns
  where statically visible. Exact rule sets are 06's; the banned-API list
  here is normative-minimum. No Go linter exists in the canonical name
  table yet — guard coverage for the Go proof client is OPEN-O15.
- **Dev/test runtime guards** (test harnesses `@agentstore/test`,
  `agentstore-test`; 07 owns architecture): TypeScript implementations
  trap banned globals in a fresh realm / via `Proxy` on `Date`, `Math`,
  `performance`, `crypto` so touching them in Orchestration Code throws
  immediately in tests. Python implementations use `sys.addaudithook`
  (PEP 578) events plus restricted builtins in the orchestration namespace
  (no ambient `time`/`random` modules; only `ctx` replacements) so banned
  access fails loudly in dev/test. A guard trip MUST fail the test with an
  error naming the banned API and the current `step_path`/frame; it MUST
  NOT be silently swallowed. Guards are a dev/test conformance aid, not the
  production security boundary (06 owns sandboxing); production
  enforcement is replay mismatch (§3.5) plus the sandbox profile.
- **Activity escape hatch:** none of the above applies inside Activity
  Code (§1.6). The intended fix for legitimately nondeterministic work is
  moving it into a step, not disabling the guard.

## 4. Steps, retries, and sagas (§7.4)

### 4.1 Step execution and memoization

`ctx.step(name, activity, options?)` (shape per 05) executes `activity` as
Activity Code and records its outcome keyed by `step_path`:

- **Success memoization:** a step whose completion event is recorded returns
  the recorded value on replay without executing `activity` again —
  exactly-once replay (§11 row 1).
- **Terminal-failure memoization:** a step that exhausted retries (or hit a
  non-retryable error, §4.2) records a **terminal failure event** carrying
  the typed error (§10.1). On replay the SDK rethrows that same typed error
  at the same `step_path` without re-executing the activity. Orchestration
  `try/catch` around the step therefore behaves identically in replay and
  live execution, including falling through to live execution after the
  catch when the frontier is passed.
- **Mid-execution crash:** if the worker dies while `activity` runs, no
  outcome is recorded; the step is re-attempted live after replay reaches
  it (§11 rows 2–3 govern what repetition means externally).
- Recorded values/errors MUST be serializable under 03 canonical encoding
  to be memoizable; a non-serializable return is a programming error raised
  at the live frontier (error kind per 05; the step records a terminal
  failure rather than an unencodable success — exact classification is
  OPEN-O13 for exotic types).

### 4.2 Retry policy

Per-step `retry` options (defaults OPEN-O04; field semantics normative):

```
retry: {
  maxAttempts,          // total step attempts including the first; >=1
  initialInterval,      // delay before attempt 2
  maxInterval,          // cap on any single retry delay
  backoffMultiplier,    // interval_{n+1} = min(maxInterval, interval_n * backoffMultiplier)
  jitter,               // 0..1 fraction; actual delay randomized within it by the host
  nonRetryableErrors,   // error type codes that fail terminally on first occurrence
}
```

Delay between attempt *n* and *n+1* is host-scheduled using Durable Time
primitives (§5) — it is not an orchestration `ctx.sleep`, and if the run is
suspended across the delay the worker is suspended exactly as in §5.2.
Host-side jitter randomness need not be deterministic: its effect enters
history only through subsequent event timestamps, which replay reproduces
from those timestamps (§3.3 anchoring) — but implementations MUST NOT let
jitter randomness leak into Orchestration Code except through `ctx.now()`.
A retryable failure records a step-failed (retryable) event per attempt;
the terminal failure records step-failed (terminal) (§4.1). Error-code
matching for `nonRetryableErrors` is by the typed error's stable code (§10.1;
code registry OPEN-O13).

### 4.3 Step options

Per-step options beyond `retry`:

```
{
  title, description,        // display templates; see below
  visibility: 'user' | 'internal',
  retry: {...},              // §4.2
  timeouts: { startToClose, scheduleToClose, heartbeatTimeout },
  idempotencyKeyOverride,    // string; default below
}
```

- **`title` / `description` templates:** presentation-only strings shown in
  console/S-UI. They MUST NOT participate in the fingerprint (§3.4), MUST
  NOT affect matching, and changing them MUST NOT invalidate recorded
  histories. Interpolation of argument values into templates is evaluated
  at live execution for display; on replay the recorded display strings (if
  recorded at all — 03: OPEN-O03) are authoritative and templates are not
  re-evaluated for matching. Placeholder grammar: OPEN-O07 (05).
- **`visibility`:** `'user'` (default) steps surface in the default user
  console view. `'internal'` steps are elided from default user views but
  **remain fully recorded in history** and visible to operator/audit reads
  under 06's rules. Internal never means unlogged: the audit invariant
  (every agent action logged) is preserved; visibility is a presentation
  filter, and any sealing/redaction of internal step *arguments* is 06's
  concern (OPEN-O16 alignment with FABLE §8 console rules).
- **Timeouts:** `startToClose` bounds one step attempt's execution from
  activity start; expiry fails that attempt (retryable unless the timeout
  error code is listed non-retryable). `scheduleToClose` bounds the span
  from the step command's recorded schedule time to its completion
  (including queueing and retries); expiry fails the step **terminally**
  (memoized terminal failure) regardless of remaining attempts — interaction
  with retry policy is OPEN-O13 if 03/05 choose otherwise, but terminality
  is the §7 working rule. `heartbeatTimeout` bounds the gap between
  activity heartbeats (§4.3 below); expiry fails the current attempt as
  retryable. All three are recorded in the step command so replay applies
  identically.
- **Activity heartbeats:** Activity Code MAY heartbeat through the ctx
  surface 05 defines. Heartbeats are host-observed liveness signals for
  `heartbeatTimeout` enforcement and MUST NOT append history events
  (assumption flagged OPEN-O10: if 03 records them, replay must ignore
  them for matching purposes). A heartbeat MUST NOT extend
  `startToClose`/`scheduleToClose`.
- **`idempotencyKeyOverride`:** default key is `hash(run_id, step_path)`
  — stable across attempts, replays, and languages (algorithm: OPEN-O02).
  The key is forwarded to tool gateways (§11 row 3). An override replaces
  the default verbatim; uniqueness and stability across retries then become
  the developer's responsibility. The key is excluded from
  `canonical_target` matching only if it equals the derived default (§3.4
  volatile-field rule); a non-default override IS part of the target and
  changing it is a behavior change governed by §9.3.

### 4.4 step_path syntax (normative)

```
step_path := element ("/" element)*
element   := name "#" counter        // ordinary step / scope / saga step
           | "$" branchIndex "#" counter   // parallel branch (§7.4)
counter   := decimal invocation index, 0-based
name      := non-empty; characters  \  /  #  $  are backslash-escaped
```

Rules:

1. The counter for an element is scoped by `(parent_path, name)`: it counts
   invocations of that element name under that parent, in deterministic
   execution order. Loop iterations therefore yield `poll#0`, `poll#1`, ….
2. Unnamed steps use name `step`; unnamed scopes use `scope`.
3. Entering a `ctx.scope`, a saga compensation group, or a parallel branch
   appends an element; leaving it pops it. A step inside branch *i* of the
   *k*-th parallel call at path *p* has path `p/$i#k/...`.
4. Saga compensations (§4.5) address as
   `<registering_step_path>/~<name>#<counter>` as a sibling element form
   (`~` is literal, not escaped, and MUST NOT begin a developer name
   unescaped within saga contexts — 05 validates).
5. Counters are derived during execution, never stored: replay recomputes
   them and they MUST come out equal if the histories match (§3.5 catches
   divergence). Changing which call sites execute conditionally changes
   counters downstream — that is precisely the nondeterminism §9.3
   `patched()` exists to manage.
6. Names are identifiers, not titles: they SHOULD be short, stable,
   developer-chosen (`fetch_calendar`), never interpolated from runtime
   data. A name interpolated from history-anchored data is legal but makes
   the path data-dependent; SDKs SHOULD warn (lint) — paths remain
   deterministic provided the data is.

Examples: `step#0` · `fetch#0` · `poll#2/fetch#0` ·
`main#0/$1#0/step#3` · `charge#0/~refund#0`.

### 4.5 Sagas

A saga is a registration-order stack of **compensations** attached to
completed steps/scopes. Normative semantics:

- `saga.register(name, compensation)` (shape per 05) is a durable command:
  after the associated step's success is recorded, the host appends a
  compensation-registered event capturing the compensation's identity
  (its `step_path`, §4.4 rule 4) and the arguments needed to run it. The
  compensation function body is Activity-like code (resolve via the pinned
  artifact, §9.1) invoked later as its own steps.
- **Rollback order is LIFO** by recorded registration completion order
  (history sequence), never by wall-clock scheduling luck.
- **Crash-during-rollback is resumable:** each compensation's outcome is
  recorded like a step's (§4.1 memoization applies). If the worker crashes
  mid-rollback, replay/restart resumes rollback at the first compensation
  lacking a recorded outcome; completed compensations MUST NOT re-run.
  Rollback in progress is itself durable state in history, not worker
  memory.
- A compensation that fails terminally after its own retries does not stop
  the rollback: remaining compensations MUST still be attempted
  (best-effort completion of the stack); errors accumulate. The original
  failure that triggered rollback remains the primary error propagated to
  Orchestration Code; compensation failures are attached/surfaced per 05
  (shape OPEN-O14) and MUST appear in the console record.
- Rollback runs shielded from further cancellation up to the force-kill
  deadline (§7.3): a cancel request during rollback does not interrupt the
  stack; it is delivered after rollback completes (or at force-kill, §7.3).
  Compensations triggered by scope exit (§7.3) follow the same rule.
- Saga registration after rollback has begun, and registering compensation
  for a step that later fails terminally, are handled by 05's API rules;
  semantically a compensation exists only once its registration event is
  recorded, and only forward progress can register.

## 5. Durable time (§7.5)

### 5.1 Timers

`ctx.sleep(duration)` and `ctx.sleepUntil(t)` (shapes per 05) emit
`timer.start`. `sleepUntil(t)` computes duration as `t - ctx.now()` using
the history-anchored clock (§3.3); if `t <= ctx.now()` it returns
immediately and MUST NOT emit a timer (replay reproduces this because
`ctx.now()` is anchored). `ctx.sleep(0)` likewise emits no timer. A
positive sleep always emits `timer.start` in both modes — the fast-wait
optimization below changes worker suspension, not recording.

The timer's **scheduled-for time** is `start_event.event_time + duration`,
computed by the host from the recorded `timer.start` event and stored with
it. When the host delivers the wake, it appends `timer.fired` whose
timestamp is the actual delivery time (≥ scheduled-for; late delivery
under host load does not rewrite scheduled-for). After wake, `ctx.now()`
returns the `timer.fired` event_time (§3.3). Whether now-after-sleep should
instead return scheduled-for is OPEN-O17; fired-time is the working rule
because it is what the history actually records.

### 5.2 Fast-wait threshold and worker suspension

If `duration > fast_wait_threshold` (default **5 s**, configurable per
agent/run configuration — location OPEN-O04), the host **suspends the
worker**: the run enters state `sleeping`, the worker process/thread is
released, and a sleeping run consumes **no compute billing** while
suspended. At scheduled-for time (pinned release wake: the wake target is
the recorded scheduled-for, not recomputed on restart) the host appends
`timer.fired` and redispatches the run. Restarting mid-sleep MUST NOT
shift the pinned wake time, MUST NOT require replaying past the sleep
(the sleep is the frontier), and MUST NOT double-fire: exactly one
`timer.fired` per `timer.start` (a second delivery attempt is deduplicated
by timer identity in 03).

At or below the threshold (fast-wait), the worker MAY simply block/sleep
in-process; the run stays `running`. The threshold is a performance and
billing boundary only — externally visible semantics (recorded events,
`ctx.now()` outcomes) are identical on both sides, provided the fired
event_time is recorded either way.

Cancelling a pending timer (race losers §6, scope cleanup §7.3) emits
`timer.cancel`; a cancelled timer never fires. A `timer.fired` already
recorded before cancellation wins and is delivered normally — cancellation
racing delivery is resolved by history order (§7.2 of scheduling rules,
§7.1 below): whichever of fired/cancelled is first in `E` is true forever.

### 5.3 Virtual clock in tests

Test harnesses (`@agentstore/test`, `agentstore-test`; architecture in 07)
MUST provide a virtual clock: `ctx.now()` starts at `E[0].started_at` (or a
test-configured epoch, OPEN-O18), time advances only when no task is
runnable or the test explicitly advances it, and timers fire in
`(scheduled_for, timer_creation_sequence)` order. Virtual-time execution
MUST produce the same command sequences and results as wall-clock execution
of the same scenario (§13 suite 4). Tests MUST NOT use real sleeps to wait
out durable timers.

## 6. Waits (§7.6)

### 6.1 Sources and forms

`ctx.waitFor(source)` blocks Orchestration Code until one source completes;
`ctx.waitFor([s1, s2, …])` **races** its sources and returns the first
completion (by history order, §6.2). Source kinds:

| Kind | Completes when | State while waiting (sole source) |
|---|---|---|
| `signal` | a named external signal is delivered | `waiting_signal` |
| `approval` | a named approval is decided (§11 row 7) | `waiting_input` (legacy alias `waiting_approval`) |
| `input` | user/operator input arrives | `waiting_input` |
| `child` | a spawned child run reaches a terminal or queried state (per 05) | `running` (OPEN-O06 confirm) |
| `timeout` | an internal timer fires (§5; duration from the wait call) | `sleeping` (sole source) |
| `trigger` | a host trigger event arrives (distinction from `signal` is OPEN-O09) | `waiting_signal` (working assumption) |

### 6.2 Race resolution

The winner is the source whose completion event has the **smallest history
index** among the raced sources — host arrival order as recorded, never
wall-clock tie-breaking inside the SDK. If two completions are recorded,
the second is not lost: signals/inputs buffer (§6.3); timers that lose are
cancelled (§5.2); child completions remain queryable. A raced wait returns
a structured result identifying `{source_kind, source_id, value}`
(value shape per 05; for timeout, value carries the fired timer identity).

### 6.3 Buffering and consumption

Signal/input/approval events arriving while no branch waits on them are
appended to history and **buffered**: a later wait consumes the oldest
unconsumed matching event first (FIFO per source identity). Each buffered
event is consumed at most once per segment; consumption order is
deterministic on replay because it is a function of `E`. Buffer overflow
policy (caps, dropping) is OPEN-O09 (02/03) — silently dropping a buffered
signal would violate §11 row 6/7 reasoning and MUST NOT be the default.

### 6.4 Run-level waiting reason

While any branch is blocked in a wait, the run record MUST carry a
structured **`waiting_reason`** describing the frontier blockage:

```
waiting_reason: {
  kind: 'signal'|'approval'|'input'|'child'|'timeout'|'trigger',
  source_id,            // signal name / approval id / child run_id / timer id...
  since,                // history-anchored time the wait began
  deadline,             // scheduled-for time if a timeout source exists, else null
  step_path,            // path of the waiting invocation
}
```

State derivation (run-level, when several branches wait): if any pending
source is `signal`/`trigger` → `waiting_signal`; else if any is
`approval`/`input` → `waiting_input`; else if any is `timeout` →
`sleeping`; else (`child` only) → `running`. `waiting_reason` in the
multi-branch case is the union view per branch exposed through
introspection (§12); the run record's headline `waiting_reason` is the
highest-precedence entry by the order just given, ties broken by lowest
`step_path` lexicographic order (§7.1). Exact record fields are 03's
(OPEN-O03); the derivation rules above are normative.

## 7. Structured concurrency (§7.7) and scheduling order

### 7.1 Scheduling partial order (normative)

Parallel branches impose only a partial order; the SDK's observable
behavior must be the deterministic linearization defined here.

- **R1 Program order.** Within one branch, commands take effect in lexical
  execution order; nothing reorders a branch.
- **R2 Emission order.** The global command sequence is the order commands
  are emitted by the scheduler. On replay this sequence MUST equal the
  recorded command subsequence of `E` exactly (§3.4). Implementations MUST
  NOT reorder emissions for optimization.
- **R3 Index-order advance.** The deterministic micro-scheduler always
  advances the runnable task with the **lowest branch index**; a task runs
  until it emits a command, blocks, or completes (run-to-yield).
- **R4 Completion injection by history index.** Results enter execution
  only as history events, in `E` index order. If several completions are
  recorded, branch *j* receives its result when the scheduler reaches that
  event in index order, regardless of wall-clock completion order and
  regardless of which branch is currently running (delivery is buffered
  per R5).
- **R5 Buffered delivery.** A completion for a task that is not currently
  blocked on it (e.g. a raced loser, a branch scheduled later) is buffered
  and delivered when that task next waits on it or is scheduled — per its
  branch's program order. Buffered values are exactly the recorded values.
- **R6 Live frontier.** In live execution, branches run concurrently in
  reality; the host appends completions to `E` in actual arrival order.
  From then on R4 governs: once recorded, that order is the only order.
  Wall-clock races therefore affect history exactly once (at record time)
  and never again.
- **R7 No observable effect without a record.** A branch MUST NOT cause any
  externally visible effect (command emission past the frontier, status
  change that influences commands — status cannot, §12) based on a
  completion that is not yet in `E`.

Tie-breaking beyond R3–R4 is unnecessary: `E` index is a total order, and
branch indices are assigned in creation (emission) order, which replay
reproduces.

### 7.2 Combinators

`ctx.parallel` spawns indexed branches; `ctx.all`, `ctx.any`, `ctx.race`
are combinators over parallel branches inside a scope (API shapes in 05;
guarantees here):

- **`all`**: completes with the tuple of branch results in branch-index
  order when every branch completes. If a branch fails terminally, its
  error (earliest failure event in `E` if several) is thrown after scope
  cleanup (§7.3) cancels siblings. Other branches' recorded outcomes remain
  in history and their compensations (§4.5) still run under §7.3 rules.
- **`any`**: completes with the first **successful** branch result in
  history-completion order (R4); remaining branches are cancelled via
  scope cleanup. If every branch fails terminally, `any` throws — the
  working rule is the earliest failure in `E` (symmetric with `all`); the
  alternative (latest) is OPEN-O11 for 05 to confirm.
- **`race`**: completes with the first branch completion in history order,
  success or typed error alike; an error completion is thrown, a success
  returned. Losers are cancelled via scope cleanup; their already-recorded
  outcomes stay valid (§6.2 buffering applies analogously).
- **`parallel` alone** returns handles; joining is explicit (05). Handles
  to branches inside a scope MUST become unusable after scope exit (§7.3).

### 7.3 Scopes and shields

`ctx.scope(body)` (shape per 05) guarantees **no orphan tasks**: every task
spawned inside the scope — parallel branches, waits, timers, child spawns —
is accounted for before the scope exits, on *every* exit path: normal
return, error, cancellation delivery, and (via recorded events) worker
crash/restart.

- **Normal exit:** scope waits until all spawned tasks complete (joining
  handles the body did not await is the SDK's job; orphaning by neglect is
  prevented, not merely warned about).
- **Error/cancellation exit:** remaining tasks are cancelled (§1.3
  `child.cancel` for child runs; timer/wait cancellation for local tasks),
  then their **shielded cleanup** (§4.5, §7.3 shield) runs to completion
  subject to the force-kill deadline, then tasks are joined. Only then
  does the original error propagate. Propagation priority is deterministic:
  body error first, else earliest child failure event in `E`, else
  cancellation.
- **Crash exit:** tasks are scheduler-local and die with the worker; durable
  children (spawned runs) persist host-side and are re-attached on replay
  by `step_path` (§11 row 8) — scope structure is reconstructed from
  history, and cleanup obligations recorded before the crash are honored
  after it. A scope whose cleanup was interrupted by crash resumes cleanup
  (§4.5 for saga compensations specifically).
- **`ctx.shield(fn)`:** runs `fn` protected from cancellation delivery:
  parent cancellation, soft-budget wrap-up (§10.2), and scope-exit
  cancellation are *recorded* (so replay reproduces them) but *delivered*
  only when the shielded region exits. Shielding never protects against:
  (a) the **force-kill deadline** — a host-configured maximum shield
  duration (value/location OPEN-O04) after which the host force-kills the
  attempt; cleanup past the deadline is lost and the scope guarantee
  degrades to "everything recorded in `E`", with resume re-entering replay
  normally; (b) worker/process death (replay semantics still apply);
  (c) `continueAsNew` (§8) — shielding across a segment boundary is not
  offered; a shielded region MUST complete or be abandoned-with-record
  before segment close (interaction rules OPEN-O12). Pause (§10.3) is a
  host freeze, not cancellation, and does not interact with shield.
  Shielded cleanup that itself contains steps records those steps normally.

## 8. Bounded histories and continueAsNew (§7.8)

### 8.1 Limits and the 75% warning

Each segment header records two limits: `max_history_events` (example
default 10,000) and `max_history_bytes` (example default 32 MiB) — the
examples in §7 are adopted as defaults unless 02 configuration overrides
them (override authority/location OPEN-O04); the limits MUST exist and
MUST be per-segment values in `E[0]`. When recorded usage first crosses
**75%** of either limit within a segment, the host MUST append a
history-budget warning event (a `budget.warning`-class event; wire name
OPEN-O03) exactly once per dimension per segment. The SDK surfaces:

- `ctx.history.usage()` → `{events, bytes, maxEvents, maxBytes, fraction}`
  where the values are counts over the **consumed history prefix** at the
  call point (§3.3 anchoring: deterministic on replay — the call returns
  the count of `E[0..p]` for the current replay/live pointer *p*, never a
  live unsynchronized host scan that could differ from the recorded
  prefix). Byte accounting follows 03 (OPEN-O02).
- The warning event is visible to Orchestration Code as data (a queryable
  flag via usage/diagnostic surface per 05 — it MUST NOT silently throw).

Crossing 100% without continueAsNew is a host policy decision (02): the
working rule is that the host refuses to append further non-essential
events and fails the segment with a typed limit error (§10) unless the code
continues-as-new; exact behavior OPEN-O04. Orchestration Code SHOULD treat
the 75% warning as the trigger to prepare segment rollover.

### 8.2 continueAsNew: atomic segment close

`ctx.continueAsNew(state)` (shape per 05) is a command that, **in one host
transaction**: (1) appends the segment-close event marking this segment
`continued_as_new`, (2) creates the successor segment (new `run_id`, same
`chain_id`, `E[0]` carrying `state` as its `initial_input`), (3) updates
the chain head pointer, and (4) transfers carried budgets/memory references
per §8.3. Atomicity invariant: after any crash, either the close event
exists and the successor exists (and the old segment is terminal,
dispatching it again is a no-op), or neither exists (and the command is
re-driven live after replay). There is no observable state "closed but no
successor" or "successor but predecessor still active". The successor's
`E[0]` records predecessor `run_id`, the carry decisions (§8.3), and a
monotonic per-chain segment sequence number.

The `state` value handed over MUST be serializable under 03 (size limits
OPEN-O12). Orchestration Code after `continueAsNew` does not resume in the
old segment; the function is written to accept either the original input
type or the segmented state type in the successor (05 union handling).
Local variables, open scopes (§7.3), and in-flight steps do **not** cross:
`continueAsNew` from inside a scope/shield/step is governed by OPEN-O12
(working assumption: code MUST close scopes and complete steps first;
implementations MUST reject it inside Activity Code — it is orchestration
surface only).

### 8.3 What carries across

| Carried | Rule |
|---|---|
| Budgets | Remaining spend/compute budget carries by default if `carryBudget` is true; false starts the successor with fresh segment budget (policy in 02). Amounts are integer minor units (ADR-0009). Default of the option: OPEN-O12 (true is the working assumption). |
| Memory | Memory *references/namespaces* carry iff `carryMemory` true; contents stay in the memory service (02/M4) and are not inlined into history. Default: OPEN-O12. |
| Parent links | Successor's parent pointer = predecessor segment; child runs spawned earlier keep pointing at their spawning segment; chain traversal MUST work across all segments. |
| Console continuity | Operator/user console sequence numbers continue monotonically per `chain_id` across segments; a segment-boundary marker is emitted so the log reads continuously. No sequence reuse. |
| Source & artifact | `run.source` preserved; artifact triple re-pinned §9.1 — successor pins may differ (rollover is the sanctioned upgrade point for in-flight chains, §9.2). |
| Not carried | Local state besides explicit `state`; open scopes/shields; un-consumed *volatile* status (§12) unless re-set by successor code; step counters (restart per segment). |

Counter reset is safe precisely because histories are per-segment: §4.4
paths are segment-relative and the fingerprint includes them within one
segment's matching only.

## 9. Safe in-flight evolution (§7.9)

### 9.1 Artifact pinning

Every segment header pins the exact artifact that may execute it:
`(agent_id, agent_version, content_digest)` — agent identity, agent package
version, and the content digest of the bundle (signing/digest mechanics in
03/06). The host MUST resolve code and configuration for a segment only by
this triple; a digest mismatch at load MUST refuse the attempt (fail
closed, no partial replay). `agent_version` here is the SDK artifact
version, distinct from marketplace publication versions (README); both
appear in records and MUST NOT be conflated in 02's schema. Pinning is
per-segment: a new artifact version takes effect for a chain at its next
continueAsNew (§8.3), never mid-segment.

### 9.2 Revocation is the only forced termination

Publishing new versions, editing listings, or deploying new SDK code MUST
NOT migrate, restart-with-new-code, or otherwise disturb segments pinned to
older artifacts — in-flight runs finish (or roll over) on the pin they
started with. The **sole exception is revocation**: when the pinned
artifact (or its agent) is revoked/suspended for safety, the host MAY
forcibly terminate affected segments; revocation is the only forced
termination this model permits. The resulting run state for a
revocation-kill is OPEN-O05 (working assumption: `failed` with a typed
revocation cause, distinct from user `stop`). Terminated-by-revocation
segments record the revoking authority and reason in their final event;
their histories remain auditable per tenant retention (02).

### 9.3 `ctx.patched(id)` markers

Behavior changes to in-flight code use explicit markers. `ctx.patched(id)`
(shape per 05) evaluates a deployment-time boolean for patch id `id`:

- **At the live frontier** (no recorded outcome): the SDK evaluates the
  current deployment's patched set, emits `patch.marker`, and returns the
  result. The host records the outcome in `E` before any subsequent command.
- **On replay** (outcome recorded): returns the recorded boolean, always,
  even after newer deployments. Code before the marker must be able to
  reproduce the pre-marker history; code after branches on the recorded
  value, and post-marker commands are matched as live commands when the
  frontier is passed — so a run that recorded `false` keeps executing the
  legacy branch to completion, and a run that records `true` after rollout
  executes the new branch from that point. Both branches are first-class:
  neither is an error.
- Changing control flow, step order, step arguments, or skipping/adding
  steps **without** a preceding `patched()` marker (or an equivalent
  recorded marker event) will surface as `NondeterminismError` (§3.5) on
  replay — by design. Marker ids are developer-chosen strings; uniqueness
  discipline and namespacing are 05's (OPEN-O07). `patched()` MUST be
  called in deterministic orchestration order like any command and counts
  in `step_path` addressing as its enclosing context (§3.4).

### 9.4 Replay-test gate

Before an artifact version that changes orchestration behavior is allowed
to serve live frontiers (new runs or rollovers), CI MUST replay recorded
histories (golden histories from tests and, where retention permits,
sanitized production prefixes) against the new artifact: every history
must replay without `NondeterminismError` **or** the divergence must occur
strictly after a `patched()` marker whose recorded outcome selects the old
branch. A replay that diverges without marker coverage blocks rollout.
Mechanics (test harness, corpus storage, redaction of production histories)
are 07's; this gate is normative for the M6/M7 release process (§25.2
checkpoints in README milestones).

## 10. Failure semantics (§7.10)

### 10.1 Typed exceptions replay identically

Step failures recorded in history (§4.1) carry a **typed error**: a stable
type code (registry OPEN-O13) plus a serializable payload. On replay the
SDK reconstructs and throws the same typed exception at the same
`step_path`; `try/catch` in Orchestration Code therefore takes the same
branches in replay, in live continuation, and across languages (error
*causes* may be language exceptions internally, but the cross-boundary
identity is the code+payload). Errors escaping Orchestration Code entirely
fail the segment (`run.fail`) with the typed error recorded as the
segment's terminal event. Error payloads MUST be redacted per 06 before
surfacing outside the tenant boundary. Non-serializable error objects fall
under §4.1's classification rule.

### 10.2 Soft-budget wrap-up grace

When a configured **soft budget** (spend/compute budget owned host-side;
distinct from the history-size budget of §8.1 — conflation is OPEN-O04)
is crossed mid-run, the host sets a wrap-up flag rather than killing: the
in-flight step/scope completes its current shielded cleanup (§7.3), and
cancellation (soft) is delivered at the next await point outside shields.
New work started after the flag is set is the developer's explicit choice
via ctx surface 05 defines (e.g. budget checks); the SDK MUST NOT silently
start fresh steps on behalf of code that ignored the flag — but code that
never checks can still be force-stopped at the hard budget/deadline
(02 policy, OPEN-O04). Grace duration is configuration (OPEN-O04); the
*shape* — flag, finish current atomic unit, deliver at await, shields
honored, force-kill as backstop — is normative.

### 10.3 Host pause

An authorized operator/UI pause transitions the run to `paused`: no new
events are delivered, timers do not fire into the run while paused (their
pinned scheduled-for times are unchanged; late-by-pause delivery is
recorded at resume with its actual event_time), and the worker is suspended
or released. **Resume is instant** in the semantic sense: it requires no
history rewrite, no re-execution past the frontier, and no code reload —
the next dispatch simply continues replay-to-frontier then live. Pause is
not cancellation: scopes, shields, and sagas are frozen, not unwound.
Authority for pause (who may pause whose runs) is 02/06.

### 10.4 Poison-run breaker

A run attempt that crashes (worker/host execution failure, not a typed
step failure) without appending new events has made no progress at history
offset *K* (the frontier index). The host counts **consecutive
no-progress attempt failures at the same offset**. Progress (any new event
appended) resets the counter to zero. When the count **exceeds**
`max_consecutive_attempt_failures` (default **5**; off-by-one vs. ≥ is
OPEN-O05 — working rule: attempts 1–5 at the same offset are re-dispatched,
the failure that makes the count exceed 5 terminates the segment), the host
MUST stop dispatching and transition the segment to `failed` with a
**poison dump**: last history offset/index, last `step_path` reached,
attempt count, per-attempt host error summaries (redacted, 06), and a
reference to the retained history. `NondeterminismError` (§3.5) counts as a
no-progress failure at its offset for this breaker (it is deterministic, so
it will trip the breaker if endlessly re-dispatched — hosts SHOULD
short-circuit re-dispatch once a mismatch is recorded, per §3.5). The
breaker is a backstop against crash loops (§13 suite 1 exercises it); it
MUST NOT fire on runs making progress, however slowly.

## 11. Idempotency matrix (§7.11)

Guarantees below are for Durable Replay mode (§2.1) unless a row says
otherwise. "Replay" means re-execution against a recorded history; "crash
window" means a crash after an external effect but before its outcome is
recorded. Checkpoint mode degradations are stated per row.

| # | Operation | Guarantee | Conditions / limits |
|---|---|---|---|
| 1 | **Step** (`ctx.step` activity outcome) | **Exactly-once replay**: recorded return/error is delivered without re-executing Activity Code; terminal failures rethrow identically (§4.1, §10.1) | Requires recorded outcome. Crash-window executions before recording may repeat the activity *invocation* (rows 2–3 govern external effects). Checkpoint mode: only at/below latest checkpoint (§2.2). |
| 2 | **Model call** | **At-most-once recorded completion**: once a model completion is recorded, replay never re-calls the model for that step; the recorded completion is the value | The provider invocation itself may repeat if crash precedes recording (tokens may be spent twice; outputs differ — recorded one wins). Provider-native idempotency/seed support, if used, is per-05/06 and does not strengthen this row by itself. Output determinism is NOT guaranteed — memoization is. |
| 3 | **Tool call** | **Exactly-once IFF the tool honors the gateway idempotency key; otherwise at-least-once** (honest-guarantee posture, README) | Key = `hash(run_id, step_path)` by default or `idempotencyKeyOverride` (§4.3), stable across all step attempts. Exactly-once requires the gateway to forward the key AND the tool to dedupe on it across retries/crash-retries. Tools without key support may execute repeatedly in the crash window and on retries after ambiguous failures. |
| 4 | **Memory** write/read | **Exactly-once effect** per memory operation id (derived as in row 3): host applies each write at most once; replay returns the recorded read/write outcome | Reads in orchestration are memoized snapshots (recorded values), so replay observes a consistent prefix. Cross-segment carries follow `carryMemory` (§8.3). Checkpoint mode: writes between checkpoints may repeat unless keyed — developer's duty (§2.2). |
| 5 | **Artifact** write | **Exactly-once creation** of the artifact record: content-addressed by digest; re-writing identical content+key returns the existing artifact | Distinct content under one key, or one content under distinct keys, follows 02 artifact rules (M4). Replay never duplicates an artifact record. Pinned triple (§9.1) is how artifacts are later consumed. |
| 6 | **Notify** | **Exactly-once *logical* notification**: duplicate dispatches for one notification id are suppressed at the host logical layer | Physical delivery by the downstream sender may still be at-least-once; suppression depends on the dedupe retention window (02, OPEN-O09 storage/duration). Logical = what the user/operator sees as one notification. |
| 7 | **Approval** | **Exactly-once logical decision**: approval request creation is deduped by its deterministic id; the recorded decision (approve/reject/edit per 05) is final and replay returns it | Duplicate submissions against one approval id are idempotent no-ops returning the recorded decision. Approval *policy* enforcement at decision time is 06's; this row is about single-decision recording. Legacy state alias rules: §0/§6.1. |
| 8 | **Spawn / `agent.call`** | **Exactly-once creation**: child run creation keyed by `(run_id, step_path)`; replay/retry returns the same child `run_id`, never a second child | Child execution itself is a separate segment chain with its own history (parent link §1.1). Cancellation follows §7.3 (`child.cancel` raced with natural completion — first recorded in `E` wins). Checkpoint mode: spawns between checkpoints may duplicate unless keyed (§2.2). |

Reading rule: rows 2–3 are the honest core — the SDK memoizes *records*;
the outside world is exactly-once only where a dedupe key is honored end
to end. Any documentation or UI copy derived from this matrix MUST preserve
the conditions column (FABLE §8 plain-language trust rules).

## 12. Live introspection (§7.12)

- **`ctx.status.set(value)`:** sets operator/user-visible run status text
  (serializable value; shape per 05). Semantics: it is **not** a command,
  appends **no** history event, does not participate in fingerprints, and
  MUST NOT influence orchestration control flow (it is write-only display
  — code MUST NOT read it back to branch; reads go through recorded data).
  On replay, `status.set` calls SHOULD re-apply the same display value in
  execution order (last-wins at the frontier matches live); the latest
  value is persisted by the host on the run record (store: 02) for
  console/S-UI. While suspended (`sleeping`/`waiting_*`/`paused`) the last
  set value remains the displayed status. Secret-bearing values are 06's
  redaction concern.
- **`ctx.query.register(name, handler)`:** registers a named, host-invoked
  read-only query (dev console, portal, operator tooling). Registration
  rebuilds identically on replay (it is setup, not a command; no history
  matching). **Purity rules (normative):** a handler (a) receives only a
  snapshot derived from the consumed history prefix and run record (exact
  snapshot contents: OPEN-O18/05 — status value, history usage §8.1, last
  checkpoint state in checkpoint mode, waiting_reason §6.4);
  (b) MUST NOT mutate history, emit commands, call steps, set status, or
  spawn — attempts MUST raise a query-purity error (kind per 05);
  (c) results are **not recorded** in history, so a handler MUST be a pure
  function of its snapshot to be reproducible — side-effecting handlers
  are outside the model and MUST be rejected by the SDK surface where
  detectable; (d) handlers MAY be invoked while the run is suspended or
  paused, against the last recorded frontier snapshot. Re-registering an
  existing name: OPEN-O18 (replace vs. error — 05 decides; working
  assumption: replace, last registration wins, deterministically by
  registration order).

## 13. Mandatory verification suites (§7.13) — summary

Six suites are **mandatory conformance gates** for SDK/runtime claims;
architecture, harnesses, and corpus management live in `07-test-strategy.md`.
A suite that is "not run" MUST be reported as not run, never implied
(FABLE §2). Pass criteria here are the semantic contracts 07 must encode:

1. **Exhaustive crash-fuzz.** For a scenario with history `E[0..N]`, crash
   the worker after every prefix `E[0..K]` for all K (plus mid-activity
   crash points), restart, and require the final command sequence, results,
   and terminal state to equal the golden uninterrupted run. Any K that
   diverges is a blocking defect. (Poison-breaker interplay §10.4 is part
   of the oracle.)
2. **History permutation / concurrency fuzz.** Generate recorded histories
   that differ only in the interleaving of independent branch completions;
   replay must accept each and produce results consistent with *that*
   history's order (R4, §7.1). Permuting *dependent* events (program-order
   violations) must be detected as mismatch (§3.5). This suite is the
   empirical proof of the scheduling rules.
3. **Nondeterminism corpus (≥25 cases).** Each banned pattern (wall clock,
   platform RNG, unordered iteration, locale dependence, racy host
   concurrency, marker-less control-flow change, … × TS/Py at minimum) MUST
   be caught by linter, dev/test guard, or replay `NondeterminismError`
   with correct `step_path`. A pattern caught by none is a blocking defect
   in §3.6 or §3.5.
4. **Virtual-time / scope torture.** Dense timers, sleeps across the
   fast-wait threshold, raced waits, scopes with error/cancel/shield exits,
   saga rollbacks interrupted by crashes — all under the virtual clock
   (§5.3), asserting: no orphan tasks, LIFO compensation order, pinned
   wake times, and command-sequence equality with wall-clock runs.
5. **Cross-language parity.** One scenario corpus (including §3.3
   `random`/`uuid` streams once O01 closes) executed in TS, Python, and the
   Go proof client against identical histories; fingerprint sequences,
   results, typed errors, and failure states MUST be identical. This suite
   is what "byte-identical command sequences" (§0) is measured by.
6. **Soak (≥5000 cycles).** Long-running scenarios executing ≥5000
   step/timer/wait cycles, including continueAsNew rollovers (§8) and
   crash/restart cycles, with history limits enforced, no wedge, no drift
   in `ctx.now()` anchoring, and poison-breaker silence on progressing
   runs.

## 14. Conformance checklist (semantic)

An implementation conforms to this document iff: vocabulary and state names
match §1; mode selection/reset rules (§2) hold; the purity equation (§3.1)
and replacements (§3.3) hold; fingerprint matching and mismatch behavior
(§3.4–3.5) hold; step/retry/saga semantics (§4) hold including terminal
failure memoization; durable time (§5), waits (§6), structured concurrency
and scheduling (§7 incl. R1–R7) hold; history bounds, warning, and atomic
continueAsNew (§8) hold; pinning/revocation/`patched()` (§9) hold; failure
semantics incl. poison breaker (§10) hold; §11 rows are honored *with
their conditions*; introspection purity (§12) holds; and the §13 suites
pass (or are explicitly reported not-run with the claim downgraded).

## Appendix A. Replay scheduler (abstract machine)

For implementers (05 owns language mechanics; the observable rules are
§7.1 R1–R7). State: task list (index-ordered), history pointer `p` over
`E[0..N]`, recorded-command pointer `c` over the command subsequence,
per-task blocked-on identifier.

```
loop while tasks unfinished:
  if a recorded completion event at p addresses a blocked task:
      deliver value/typed-error to that task; p := next; continue   # R4/R5
  pick lowest-index runnable task                                   # R3
  run task until it emits a command / blocks / completes            # R1
  on command emission:
      if c < recorded commands:
          require fingerprint == recorded[c] else NondeterminismError (§3.5)
          c++; task blocks on that command's outcome                # R2
      else:
          LIVE FRONTIER: freeze replay delivery; execute live (R6);
          host appends outcomes to E in arrival order; resume loop
          with delivery from the appended suffix
  on task completion/failure: record locally; if it was the last task
  in its scope, perform scope exit (§7.3)
```

Invariants: **I1** replay command sequence == recorded command sequence;
**I2** every branch result equals the recorded completion addressed by its
`step_path`; **I3** no Activity executes while its recorded outcome is
unconsumed; **I4** the live frontier is the first command without a
recorded command/outcome pair. Any scheduler satisfying I1–I4 and R1–R7 is
conforming regardless of internal strategy (fuel, fibers, generators,
goroutines-under-index-discipline).

## Appendix B. OPEN register

| ID | Item | Owner |
|---|---|---|
| O01 | `ctx.random()`/`ctx.uuid()` concrete algorithm, run_id byte encoding, seed derivation (properties fixed in §3.3; cross-language parity impossible until closed) | 03/ADR before M1 |
| O02 | Canonical encoding: number/float formatting, Unicode normalization, absent-vs-null, `canonical_target` bytes, history byte accounting, `hash()` for default idempotency keys, checkpoint/state encoding | 03 |
| O03 | Wire names/fields for all commands/events (`budget.warning`-class name, `patch.marker`, timer/signal/child cancels, consumption folding, `E[0]` limit/mode fields, `waiting_reason` fields) | 03 |
| O04 | Defaults & config authority: retry defaults, timeout maxima, fast-wait threshold location, history-limit overrides + 100% behavior, soft-budget grace + hard limits, shield force-kill deadline | 02/03/05 |
| O05 | Off-by-one in poison breaker (exceeds vs. ≥) and terminal state names for nondeterminism / poison / revocation-kill | 02/03 |
| O06 | Child-only wait run state; `waiting_approval` alias emission window length | 02 (README default adopted: alias during transition) |
| O07 | `title`/`description` template placeholder grammar; `patched()` id validation/namespacing | 05 |
| O08 | Checkpoint-mode interop: mixed per-step memoization; exact determinism scope; `patched()` in checkpoint mode | 03/05 |
| O09 | `trigger` vs `signal` distinction; signal/input buffer caps and overflow; notify dedupe retention | 02/03 |
| O10 | Heartbeat recording assumption (assumed non-history) and heartbeat API | 03/05 |
| O11 | `any()` all-fail error choice (earliest-in-E working rule) | 05 |
| O12 | `carryMemory`/`carryBudget` defaults; `continueAsNew` state size limits; scope/shield/step interaction with segment close | 03/05 |
| O13 | Typed-error code registry; non-retryable matching; `scheduleToClose` terminality; non-serializable return/error classification | 03/05 |
| O14 | Saga compensation-failure surfacing shape; registering during rollback | 05 |
| O15 | Go linter/guard coverage (no canonical Go lint package yet) | 06/07 |
| O16 | `'internal'` visibility alignment with audit/console redaction rules | 06 |
| O17 | `ctx.now()` after sleep: fired-time (working rule) vs scheduled-for | 03/05 |
| O18 | Query snapshot contents; re-registration policy; virtual-clock default epoch | 05/07 |

*End of 04-semantics.md.*


---

## 15. Checkpoint 1 reconciliation (normative — wins on conflict)

Added 2026-12-09 after hostile review. Cross-refs: 03 §6.14 (wire rules),
ADR-0013 (tenancy/alias), ADR-0014/0015 (secrets/approvals/taint).

### 15.1 Run state machine — transition table (closes F14; owner: this doc)

Canonical states (16). `*` = terminal (absorbing). Legacy DB mapping:
`waiting_approval` rows read as `waiting_input`; legacy terminal `stopped`
reads as `cancelled` for new runs (DB value retained for pre-migration rows);
legacy `expired` reads as `timed_out`.

| State | Entered from | Entered when | Exits to |
|---|---|---|---|
| `queued` | — (creation) | run accepted, awaiting worker/concurrency | `starting`, `cancelled`, `timed_out` |
| `starting` | `queued`, `sleeping`, `waiting_signal`, `waiting_input`, `paused` | sandbox provisioned / wake / resume (new attempt) | `running`, `failed`, `cancelled`, `timed_out` |
| `running` | `starting` | handshake complete | `sleeping`, `waiting_signal`, `waiting_input`, `paused`, `cancelling`, `completing`, `continued_as_new`*, `failed`, `timed_out` |
| `sleeping` | `running` | durable timer exceeds fast-wait threshold (default 5s), worker released | `starting` (timer fired), `paused`, `cancelling`, `timed_out` |
| `waiting_signal` | `running` | parked on signal/child/trigger wait (kind ∈ signal, child, trigger) | `starting` (delivered), `paused`, `cancelling`, `timed_out` |
| `waiting_input` | `running` | parked on approval/input (kind ∈ approval, input) | `starting` (resolved), `paused`, `cancelling`, `timed_out` |
| `paused` | `running`, `sleeping`, `waiting_signal`, `waiting_input`, `cancelling` (force-killed saga, §15.4) | user/admin/maintenance pause | `starting`, `cancelling`, `cancelled` |
| `cancelling` | any non-terminal | cooperative cancel delivered | `cancelled`, `failed`, `timed_out`, `paused` (force-kill during saga) |
| `completing` | `running` | `run.complete` received, flushing | `completed`, `failed` |
| `continued_as_new`* | `running` | segment closed by continueAsNew (successor created atomically) | — (terminal for the segment) |
| `completed`* | `completing` | verified output stored | — |
| `failed`* | `starting`, `running`, `cancelling`, `completing` | typed terminal error (incl. `saga_incomplete` subcode) | — |
| `cancelled`* | `queued`, `starting`, `paused`, `cancelling` | cancellation finished or legacy `stopped` | — |
| `timed_out`* | any non-terminal | run-level wall/schedule deadline exceeded | — |

Invariants: every transition is atomic CAS on `(run_id, state_version)` +
history append; terminal states absorbing; `continued_as_new` creates the
successor in the same transaction (03 R-6).

### 15.2 Wait kinds and state derivation (closes F6/F13)

Single enum `wait_kind ∈ {approval, input, signal, child, trigger}`
(`timeout` is a race leg, never a parked kind). State derivation is
host-computed and threshold-aware: a sole `timeout` wait above the
fast-wait threshold → `sleeping`; a race containing non-timeout sources →
`waiting_input` if any non-timeout source is approval/input, else
`waiting_signal`; runnable sibling branches keep the run `running` with
`waiting_reason` recorded on the run record. `waiting_reason` is a host
run-record field (03 R-17), not a wire message.

### 15.3 Carry table completed (closes F11)

`continueAsNew` is callable only at command boundaries (no in-flight step
exists at the boundary). At close, the host: settles/releases open budget
reservations (balance carries iff `carry.budget`); carries memory iff
`carry.memory`; carries the chain inbox — buffered signals in arrival
order, pending timers (same `timer_id`), saga registrations, pending
approval/input entities (resolvable against the successor); pending waits
re-issue naturally as successor orchestration re-executes to the same
wait point and reattaches by `wait_id` derivation. Caller-supplied-key
EXT dedupe records carry via chain alias; default-derived records reset
with the segment. Local variables, scopes, volatile status, and per-segment
counters do not carry.

### 15.4 Cancellation, shield, saga terminals (closes F9/F29)

One timeline (03 R-7 governs wire): cancel → grace window for shielded
cleanup → saga compensations (durable, LIFO, per-compensation recorded)
may extend to `force_kill_deadline`; force-kill → `paused` (saga
incomplete, resumable). Terminal saga outcome mapping: compensation
exhaustion/failure → run `failed` + `details.subcode="saga_incomplete"`;
original error remains primary. "Resumable" applies only to
crash/force-kill interruption, never to terminal compensation failure.

### 15.5 Checkpoint-mode equivalence narrowing (closes F15)

§2.2 stands as written (effects between checkpoints may repeat;
nondeterministic code silently diverges). §11's guarantee table applies
**verbatim only in replay mode**; in checkpoint mode row guarantees hold
at checkpoint boundaries for keyed effects. S-017/S-018/S-023 amended in
01 to match. No other reading is conforming.

### 15.6 Clock anchor and heartbeat split (closes F16/F31)

`ctx.now()` anchor = `RunStarted.event_time` (host-recorded at start;
no synthetic tick event — E indices are impl-identical). After a sleep,
`ctx.now()` returns the timer's recorded fire time (≥ `scheduled_for`).
Heartbeats split per 03 R-12 (process liveness vs activity); §4.3's
`heartbeatTimeout` is the activity bound only.

### 15.7 OPEN closures

O06 closed by ADR-0013 (alias criteria there). O01/O02 (PRNG, canonical
encoding) are **M1 entry gates** via ADR-0016 — §0/§3.4 byte-identity and
fingerprint-equality claims are downgraded to within-implementation until
ADR-0016 lands (03 R-15). O03 wire names closed by 03 R-1/R-2/R-3 for the
listed primitives; remaining O-items keep their M1/M2 owners in Appendix B.
