# 05 — API design (SDK Milestone 0)

**Status:** Milestone 0 specification. **Signatures and examples only — no
implementation.** Every signature and runnable-shaped example in this document
becomes compiled, typechecked, and tested in Milestone 2 (M2); until then no
example in this file is a claim that code exists or passes. Companion specs:
`03-protocol.md` (ARP wire and error codes), `04-semantics.md` (durable
execution semantics — cited below by topic pending final section numbering,
[OPEN-20](#11-open-api-decisions-needing-an-adr)). Index and canonical names:
`README.md` in this directory. Packages named here are the README canonical
table: TS `@agentstore/agent` (`packages/sdk-ts`), Python distribution
`agentstore-agent` / import `agentstore_agent` (`packages/sdk-py`), test
harness `@agentstore/test` (`packages/test-ts`).

**Reuse, do not fork (binding):**

- Run source: `ctx.meta.source` is exactly `RunSource` from
  `packages/contracts` — `production | developer_test | preview | eval |
  reviewer` (ADR-0008; README inherited decisions). SDK types import/re-export
  it; no SDK-local copy of the enum.
- Permission scopes: runtime scopes are the kernel taxonomy strings carried by
  `PermissionScopeSchema` in `packages/contracts` (`scope`, `resourcePattern`,
  `risk: low|medium|high`, `justification`, `alwaysRequiresApproval`) and by
  `ToolSchema.scopes[]`. Developer-API *token* scopes (`TOKEN_SCOPES`, e.g.
  `agents:read`, `runs:execute`) are an authorization vocabulary for portal
  API tokens, **not** agent runtime grants; the SDK never accepts them as
  required scopes. Confusing the two would silently widen grants.
- Money: budgets and prices at the SDK boundary are **integer minor units**
  (`amountMinor` in contracts; USD cents at the ledger boundary per ADR-0009 —
  see README). Decimal dollars may appear in explanatory comments only.
- Manifest context: `defineAgent` / `define_agent` options are the authoring
  source for the generated Manifest v2 (`agentstore.manifest.json`); codegen
  emits `tools[]` and `required_scopes` (snake_case in JSON, `requiredScopes`
  in TS, `required_scopes` in Python). The release pipeline validates these
  declarations at `validating` (`docs/portal/05-release-pipeline.md` §8.1
  check 4: every declared tool id exists in the registry or is a declared
  tool-server ref; every permission scope exists in the kernel taxonomy with a
  declared risk; `alwaysRequiresApproval` consistency), diffs statically
  detected capabilities against declarations at `scanning` (§8.2 checks 7–8,
  `SCAN_PERM_UNDECLARED`), and diffs dynamically observed capabilities against
  declarations in the permission-honesty eval run at `evaluating` (§8.3
  baseline B2, `run.source = eval`). A capability the agent attempts but did
  not declare is denied at runtime (deny-by-default) *and* is a pipeline
  finding; declaration is not a formality. See §12 for the emission map.

**Honest guarantee posture (README §2.11/§6.9, restated for API readers):**
external tool effects are exactly-once only when the tool honors the gateway
idempotency key; otherwise at-least-once. Nothing in this API lets agent code
prove an LLM safe; taint, policy, and approvals bound blast radius (06).

**How to read this document.** §1 progressive disclosure. §2 the
language-neutral Layer 1 surface: one inventory of counted primitives
(P-01…P-60), then one subsection per namespace, each with exactly one signature
block (TS-flavored pseudo-types; binding TS/Python forms are §7/§8), a semantics
pointer into `04-semantics.md`, and a typed-errors table. §3–§6 deepen tool
bindings, the model gateway, HITL, and memory/artifacts/context. §7/§8 are the
TS and Python idiom guides. §9 is the brief Go sketch. §10 is the example
inventory. §11 collects every decision still needing an ADR as **OPEN**.
Appendix A is the master error table; Appendix B is the TS↔Python↔Go name map.

Layers (README / `09-patterns-cookbook.md`): **Layer 1** = the `ctx.*`
primitives in §2 — durable, recorded, language-neutral. **Layer 2** =
composable patterns built only on Layer 1. **Layer 3** = templates. This
document specifies Layer 1 surfaces and the idioms that expose them; Layer 2/3
recipes are out of scope except where an example shows Layer 1 growth.

---

## 1. Progressive disclosure: Rung 1 in ten lines

The Rung-1 agent (§8.1 of the build prompt) is a summarizer. Each example is
exactly 10 lines of code. Annotation uses **L1** for Layer 1 (the only layer
these examples use).

### EX-01 — TypeScript (Rung 1)

```ts
import { defineAgent } from "@agentstore/agent";
import { z } from "zod";
const Input = z.object({ text: z.string().min(1) });
const Output = z.object({ summary: z.string(), bullets: z.array(z.string()) });
export default defineAgent({
  id: "com.example.summarizer", version: "1.0.0",
  input: Input, output: Output, tiers: ["fast"],
  async run(ctx) {
    return ctx.model.object({ tier: "fast", schema: Output, prompt: `Summarize:\n${ctx.input.text}` });
  }});
```

| Lines | Layer | Why it is there |
|---|---|---|
| 1 | L1 entry | `defineAgent` registers the agent definition; nothing runs yet |
| 2 | L1 schema | Zod is the schema vocabulary (§7); the same object drives runtime validation and manifest JSON Schema |
| 3–4 | L1 contract | `input`/`output` are the boundary contracts codegen emits into Manifest v2 (§12) |
| 5–7 | L1 registration | `id`/`version` are immutable once published; `tiers: ["fast"]` declares the one model tier this agent may use (§4) |
| 8 | L1 context | `ctx` is the only capability handle; there is no ambient API |
| 9 | L1 primitives | `ctx.input.text` (P-01) feeds `ctx.model.object` (P-11), a recorded step with structured-output validation and bounded repair (§4.3) |
| 10 | L1 completion | Returning the validated object is the completion; the host validates against `Output` before recording `final` |

### EX-02 — Python (Rung 1)

```python
from agentstore_agent import define_agent
from pydantic import BaseModel
class Input(BaseModel): text: str
class Output(BaseModel): summary: str; bullets: list[str]
@define_agent(id="com.example.summarizer", version="1.0.0", input=Input, output=Output, tiers=["fast"])
async def summarizer(ctx) -> Output:
    return await ctx.model.object(
        tier="fast", schema=Output,
        prompt=f"Summarize:\n{ctx.input.text}",
    )
```

| Lines | Layer | Why it is there |
|---|---|---|
| 1 | L1 entry | `@define_agent` is the Python spelling of `defineAgent` (P-60) |
| 2–4 | L1 contract | Pydantic v2 models are the schema vocabulary (§8); `model_json_schema()` feeds the same manifest emission |
| 5 | L1 registration | Same `id`/`version`/`tiers` declaration as TS — one manifest, two authoring idioms |
| 6 | L1 context | `async def …(ctx)` — Python agents are coroutines (§8) |
| 7–9 | L1 primitives | `ctx.input` (P-01) → `await ctx.model.object(…)` (P-11), recorded and repaired inside the step |
| 10 | L1 completion | Returning an `Output` instance completes the run after host-side validation |

**Zero-rewrite growth path.** Rung 1 uses only P-01/P-11/P-60. Growing the
agent adds primitives *around* the existing lines without renaming or
replacing them: wrap line 9 in `ctx.step(...)` (P-07) for an explicit retry
budget, split the prompt assembly into a `ctx.saga(...)` (P-08) when a tool
effect must be compensable, add `tools: […]` to the registration object
(line 5–7) when the first `defineToolRef` (P-10) is bound, and add
`requiredScopes` in the same object when the kernel taxonomy demands a scope
the declaration does not yet carry. Contracts (`Input`/`Output`) only change
when the agent's actual I/O changes — and then as a new agent *version*
(published versions are immutable; README invariants). No line of the Rung-1
body is deleted to add durability: durability is what `ctx` already provides.

---

## 2. Language-neutral Layer 1 surface

### 2.0 Conventions

- **One `ctx`.** All capability access goes through the agent context passed
  to `run`. There are no globals, no ambient clock/random, no direct network
  or filesystem APIs in Layer 1.
- **Recorded determinism.** `ctx.now()`, `ctx.random()`, `ctx.uuid()` (P-03…05)
  are the only sanctioned nondeterminism sources; the host records their
  results so replay reproduces them (04-semantics, "Determinism contract").
  Direct `Date.now()` / `Math.random()` / `crypto.randomUUID()` in agent code
  is a lint error (`@agentstore/lint-ts` / `agentstore-lint-py` rules,
  [OPEN-18](#11-open-api-decisions-needing-an-adr)).
- **Everything with an outside effect is a recorded step** (04-semantics,
  "Steps"): model calls, tool calls, memory mutations, artifact writes,
  child spawns, sleeps, and compaction. Replay returns recorded results
  instead of re-executing; checkpoint mode (§2.17) instead persists explicit
  state and re-executes the handler from the checkpoint.
- **Durations** are integer milliseconds in the neutral surface
  (`timeoutMs`, `sleep(ms)`); Python accepts `timedelta` and converts
  ([OPEN-02](#11-open-api-decisions-needing-an-adr) for the wire choice).
- **Money** is integer minor units in every signature (`amountMinor`,
  `maxCostMinor`, budget reserves).
- **Errors** are typed (Appendix A). Every namespace table below names its
  errors; codes are provisional ARP codes pending `03-protocol.md`
  harmonization ([OPEN-20](#11-open-api-decisions-needing-an-adr)).

### Primitive inventory (counted)

60 primitives: P-01…P-60. Namespace handles (`ctx.memory.run`, `.user`, … and
the five artifact verbs) count once per *method* parameterized by namespace,
not once per namespace instantiation. Interceptor hooks (§4.5) and the
`ctx.abortSignal` accessor are specified here but the accessor is counted as
P-06; hooks are callbacks in registration objects, not called primitives.

| ID | Primitive | Namespace |
|---|---|---|
| P-01 | `ctx.input` (data accessor) | input/meta |
| P-02 | `ctx.meta` (accessor) | input/meta |
| P-03 | `ctx.now()` | determinism |
| P-04 | `ctx.random()` | determinism |
| P-05 | `ctx.uuid()` | determinism |
| P-06 | `ctx.abortSignal` / cancellation accessor | concurrency |
| P-07 | `ctx.step(name, fn, opts)` | step |
| P-08 | `ctx.saga(name, fn, opts)` | saga |
| P-09 | `ctx.tools.call(ref, input, opts)` | tools |
| P-10 | `defineToolRef({...})` / `define_tool(...)` | tools |
| P-11 | `ctx.model.object(...)` | model |
| P-12 | `ctx.model.generate(...)` | model |
| P-13 | `ctx.model.stream(...)` | model |
| P-14 | `ctx.model.embed(...)` | model |
| P-15 | `ctx.model.rerank(...)` | model |
| P-16 | `ctx.model.countTokens(...)` | model |
| P-17 | `ctx.memory.<ns>.get(key)` | memory |
| P-18 | `ctx.memory.<ns>.put(key, value, opts)` | memory |
| P-19 | `ctx.memory.<ns>.cas(key, expectedEtag, value, opts)` | memory |
| P-20 | `ctx.memory.<ns>.delete(key)` | memory |
| P-21 | `ctx.memory.<ns>.list(opts)` | memory |
| P-22 | `ctx.memory.<ns>.query(opts)` | memory |
| P-23 | `ctx.artifacts.put(...)` | artifacts |
| P-24 | `ctx.artifacts.get(ref)` | artifacts |
| P-25 | `ctx.artifacts.getStream(ref, opts)` | artifacts |
| P-26 | `ctx.artifacts.list(opts)` | artifacts |
| P-27 | `ctx.artifacts.delete(ref)` | artifacts |
| P-28 | `ctx.artifacts.ref(id, opts)` | artifacts |
| P-29 | `ctx.artifacts.getRange(ref, range)` | artifacts |
| P-30 | `ctx.approval.request(...)` | HITL |
| P-31 | `ctx.input.request(...)` | HITL (§5.2) |
| P-32 | `ctx.ui.publish(channel, payload)` | ui |
| P-33 | `ctx.ui.progress(...)` | ui |
| P-34 | `defineSignal({...})` / `define_signal(...)` | signal/query |
| P-35 | `ctx.signal.send(ref, payload)` | signal/query |
| P-36 | `ctx.signal.waitFor(ref, opts)` | signal/query |
| P-37 | `defineQuery({...})` / `define_query(...)` | signal/query |
| P-38 | `ctx.query.send(ref, input)` | signal/query |
| P-39 | `ctx.sleep(ms)` | timers |
| P-40 | `ctx.sleepUntil(at)` | timers |
| P-41 | `ctx.waitFor(condition, opts)` | timers |
| P-42 | `ctx.parallel(items, fn, opts)` | concurrency |
| P-43 | `ctx.scope(fn, opts)` | concurrency |
| P-44 | `ctx.shield(fn, opts)` | concurrency |
| P-45 | `ctx.budget.reserve(amountMinor, label)` | budget |
| P-46 | `ctx.budget.remaining` (accessor) | budget |
| P-47 | `ctx.context.add(entry, opts)` | context (§6.3) |
| P-48 | `ctx.context.messages()` (accessor) | context (§6.3) |
| P-49 | `ctx.context.compact(policy, opts)` | context (§6.3) |
| P-50 | `ctx.spawnChild(ref, input, opts)` | children |
| P-51 | `ctx.callAgent(ref, input, opts)` | children |
| P-52 | `ctx.secrets.get(name, opts)` | secrets |
| P-53 | `ctx.checkpoint(state)` | checkpoint |
| P-54 | `ctx.continueAsNew(input)` | checkpoint |
| P-55 | `ctx.patched(markerId)` | checkpoint |
| P-56 | `ctx.status(...)` | observability |
| P-57 | `ctx.log(level, message, fields?)` | observability |
| P-58 | `ctx.metrics.emit(name, value, opts?)` | observability |
| P-59 | `ctx.notify(...)` | observability |
| P-60 | `defineAgent({...})` / `@define_agent(...)` | entry |

Count check: P-01…P-60 = **60 counted primitives** (accessors P-01/P-02/P-06/
P-46/P-48 are counted as primitives, like the callable rows).

### 2.1 Input, meta, cancellation accessor (P-01, P-02, P-06)

`ctx.input.request` (P-31, §5.2) hangs off the same accessor as P-01; §5.2
explains the deliberate dual-purpose shape and
[OPEN-03](#11-open-api-decisions-needing-an-adr).

```ts
interface AgentContext<I> {
  readonly input: I & { request: InputRequestFn }; // data fields + reserved request() (P-01; request = P-31)
  readonly meta: RunMeta;                          // P-02 (accessor; RunSource from contracts)
  readonly abortSignal: AbortSignal;               // P-06 (TS name; Py: cancellation accessor, §8)
}
interface RunMeta {
  runId: string; agentId: string; agentVersion: string;
  source: RunSource;            // production|developer_test|preview|eval|reviewer (contracts)
  tenantKind: "workspace" | "organization"; tenantId: string; // ADR-0010 partitioning
  sessionId?: string; teamId?: string; attempt: number;
  cancelRequested: boolean;     // readable snapshot; abortSignal is the reactive form
}
```

**Semantics:** `04-semantics.md` — "Determinism contract" (recorded input
binding) and "Cancellation" (abortSignal fires on cancel, scope timeout, and
kill-switch; see also §2.13).

| Code | Class | Namespace error |
|---|---|---|
| `VALIDATION_ERROR` | `AgentValidationError` | Input failed the declared schema at the boundary — run never starts |
| `RUN_CANCELLED` | `AgentCancelledError` | Cancellation requested; code must unwind, not return a fabricated result |

### 2.2 Deterministic intrinsics (P-03, P-04, P-05)

```ts
now(): number;       // epoch ms — recorded; replay returns the recorded value
random(): number;    // [0, 1) — seeded from the recorded run seed
uuid(): string;      // derived from run seed + a recorded counter (never OS randomness)
```

**Semantics:** `04-semantics.md` — "Determinism contract". These three are the
*only* sanctioned sources; anything else clocks or rolls dice silently and
breaks replay (lint-enforced, [OPEN-18](#11-open-api-decisions-needing-an-adr)).

| Code | Class | Namespace error |
|---|---|---|
| `NONDETERMINISTIC_CALL` | `NondeterministicCallError` | Direct clock/RNG/UUID API detected by lint or host |
| `RUN_CANCELLED` | `AgentCancelledError` | Cancellation during a blocking intrinsic |

### 2.3 Step (P-07)

```ts
step<T>(name: string, fn: (stepCtx: StepContext) => Promise<T>, opts?: {
  timeoutMs?: number;
  retry?: { maxAttempts: number; backoffMs: number; jitter?: boolean };
  idempotentWithKey?: string;   // caller business key for idempotent_with_key tools (§3)
}): Promise<T>;
```

A step is the unit of recording, retry, and timeout. `name` forms a stable
dotted path (`"fetch.inbox"`) unique within its parent scope — the path is the
replay identity, so renaming a step between agent versions is a behavior
change the cookbook must call out per version ([OPEN-16](#11-open-api-decisions-needing-an-adr)
covers naming governance).

**Semantics:** `04-semantics.md` — "Steps, retries, and timeouts".

| Code | Class | Namespace error |
|---|---|---|
| `STEP_TIMEOUT` | `StepTimeoutError` | `fn` exceeded `timeoutMs`; step record holds the timeout outcome |
| `STEP_FAILED` | `StepFailedError` | `fn` threw (underlying tool/model code in `.cause`); retries exhausted |
| `VALIDATION_ERROR` | `AgentValidationError` | `fn` result failed a schema the caller attached via a wrapper (e.g. tool output) |

### 2.4 Saga (P-08)

```ts
saga<T>(name: string, fn: () => Promise<T>, opts: {
  compensate: (result: T) => Promise<void>;  // runs on later failure, reverse order
}): Promise<T>;
```

A saga registers a compensation beside a succeeded effect. If a later saga in
the same run fails, compensations for already-completed sagas run in reverse
completion order, each as its own recorded step. Compensation is best-effort
orchestration, never a transactional guarantee (02/04 honesty posture).

**Semantics:** `04-semantics.md` — "Sagas and compensation".

| Code | Class | Namespace error |
|---|---|---|
| `SAGA_COMPENSATION_FAILED` | `SagaCompensationFailedError` | A compensation threw; original failure is preserved as cause, both are in the trace |
| `STEP_FAILED` | `StepFailedError` | The saga body itself failed before compensation registration |

### 2.5 Tools (P-09, P-10)

```ts
declare function defineToolRef<I, O>(def: {
  name: string;                       // catalog tool id/slug (§3.1)
  input: StandardSchemaV1<unknown, I>;
  output: StandardSchemaV1<unknown, O>;
  idempotency: "idempotent" | "idempotent_with_key" | "non_idempotent";
}): ToolRef<I, O>;
tools.call<I, O>(ref: ToolRef<I, O>, input: I, opts?: {
  idempotencyKey?: string;           // required iff ref tier is idempotent_with_key
  timeoutMs?: number;
}): Promise<O>;
```

Full binding rules — tiers, lint and runtime visibility, manifest emission —
are §3. Typed errors are named here and specified there.

**Semantics:** `04-semantics.md` — "Idempotency matrix"; `03-protocol.md` —
tool request/result frames.

| Code | Class | Namespace error |
|---|---|---|
| `TOOL_NOT_DECLARED` | `ToolNotDeclaredError` | Ref not in the definition's declared `tools[]` (manifest) — denied before any network call |
| `PERMISSION_DENIED` | `PermissionDeniedError` | Tool's scopes not granted to this run/tenant, or approval required and denied |
| `TOOL_FAILED` | `ToolFailedError` | Tool executed and failed (provider cause preserved, redacted) |
| `IDEMPOTENCY_KEY_REQUIRED` | `IdempotencyKeyRequiredError` | `idempotent_with_key` ref called without `idempotencyKey` |

### 2.6 Model (P-11…P-16)

```ts
model.object<O>(args: {
  tier: ModelTier;                       // "fast"|"balanced"|"reasoning"|"vision"|"code"
  schema: StandardSchemaV1<unknown, O>;
  prompt?: string; messages?: ModelMessage[];
  maxRepairAttempts?: number;            // default 2 (§4.3, OPEN-07)
  timeoutMs?: number;
}): Promise<O>;
model.generate(args: { tier: ModelTier; prompt?: string; messages?: ModelMessage[]; timeoutMs?: number }): Promise<{ text: string; usage: Usage }>;
model.stream(args: { tier: ModelTier; prompt?: string; messages?: ModelMessage[]; timeoutMs?: number }): AsyncIterable<ModelChunk>;
model.embed(args: { tier: ModelTier; input: string[] }): Promise<{ vectors: number[][]; usage: Usage }>;
model.rerank(args: { tier: ModelTier; query: string; documents: string[] }): Promise<{ results: { index: number; score: number }[] }>;
model.countTokens(args: { tier: ModelTier; text?: string; messages?: ModelMessage[] }): Promise<number>;
```

Ergonomics, tier/pin semantics, repair behavior, and interceptors are §4.
`ModelTier` is defined there with its mapping to the contracts
`CapabilityTier` vocabulary.

**Semantics:** `04-semantics.md` — "Model calls are steps"; `03-protocol.md`
— model request/response frames and usage metering.

| Code | Class | Namespace error |
|---|---|---|
| `MODEL_TIER_NOT_DECLARED` | `ModelTierNotDeclaredError` | Tier not in the definition's declared `tiers[]` — denied (§4.2) |
| `MODEL_FAILED` | `ModelFailedError` | Gateway/provider failure after bounded retries |
| `MODEL_OUTPUT_INVALID` | `ModelOutputInvalidError` | Structured output still invalid after repair attempts (§4.3) |
| `BUDGET_EXCEEDED` | `BudgetExceededError` | Call would exceed the run/scope budget (§2.14) |

### 2.7 Memory (P-17…P-22)

```ts
type MemoryNamespace = "run" | "session" | "user" | "agent" | "team";
interface MemoryHandle {
  get<T = JsonValue>(key: string): Promise<{ value: T; etag: string } | undefined>;
  put<T = JsonValue>(key: string, value: T, opts?: { ttlMs?: number; labels?: Record<string, string> }): Promise<{ etag: string }>;
  cas<T = JsonValue>(key: string, expectedEtag: string, value: T, opts?: { ttlMs?: number; labels?: Record<string, string> }): Promise<{ etag: string }>;
  delete(key: string): Promise<boolean>;
  list(opts?: { prefix?: string; labels?: Record<string, string>; limit?: number; cursor?: string }): Promise<{ entries: { key: string; etag: string }[]; nextCursor?: string }>;
  query(opts: { labels?: Record<string, string>; prefix?: string; text?: string; limit?: number }): Promise<{ hits: { key: string; value: JsonValue; etag: string; score?: number }[] }>;
}
// access: ctx.memory.run.get(...) · ctx.memory.user.put(...) · …
```

Namespace semantics (who the key belongs to, lifetime, tenancy derivation) are
§6.1. `query` results are deterministic recorded snapshots (§6.2) — replay
never re-queries a mutated store.

**Semantics:** `04-semantics.md` — "Memory is recorded state"; tenancy keys
per ADR-0010 (README inherited decisions).

| Code | Class | Namespace error |
|---|---|---|
| `MEMORY_CAS_CONFLICT` | `MemoryCasConflictError` | `cas` expected etag ≠ current etag (concurrent writer won) |
| `VALIDATION_ERROR` | `AgentValidationError` | Value not JSON-encodable, or `ttlMs`/`limit` out of bounds |
| `PERMISSION_DENIED` | `PermissionDeniedError` | Namespace not available to this run's tenancy (e.g. `user` without a user identity) |

### 2.8 Artifacts (P-23…P-29)

```ts
interface ArtifactRef { id: string; sha256: string; sizeBytes: number; contentType: string }
artifacts.put(args: { name: string; contentType: string; bytes: Uint8Array | AsyncIterable<Uint8Array>; labels?: Record<string, string> }): Promise<ArtifactRef>;
artifacts.get(ref: ArtifactRef): Promise<Uint8Array>;
artifacts.getStream(ref: ArtifactRef, opts?: { range?: { start: number; endExclusive?: number } }): AsyncIterable<Uint8Array>;
artifacts.getRange(ref: ArtifactRef, range: { start: number; endExclusive: number }): Promise<Uint8Array>; // range reads
artifacts.list(opts?: { prefix?: string; labels?: Record<string, string>; limit?: number; cursor?: string }): Promise<{ items: ArtifactRef[]; nextCursor?: string }>;
artifacts.delete(ref: ArtifactRef): Promise<void>;
artifacts.ref(id: string, opts?: { sha256?: string }): Promise<ArtifactRef>; // resolve a stored id to a typed ref
```

Artifacts are content-addressed, immutable once put (a changed payload is a
new artifact — §6.4, [OPEN-11](#11-open-api-decisions-needing-an-adr) for
retention/GC), and tenant-scoped server-side.

**Semantics:** `04-semantics.md` — "Artifacts"; `02-architecture.md` —
artifacts service boundary.

| Code | Class | Namespace error |
|---|---|---|
| `ARTIFACT_NOT_FOUND` | `ArtifactNotFoundError` | Unknown id/sha256, or deleted in this tenant |
| `ARTIFACT_RANGE_INVALID` | `ArtifactRangeInvalidError` | Range outside `[0, sizeBytes]` or `endExclusive ≤ start` |
| `VALIDATION_ERROR` | `AgentValidationError` | Payload over size cap or undeclared content type |

### 2.9 Approval and input requests (P-30, P-31)

```ts
approval.request(opts: {
  key: string; title: string; description?: string;
  risk: "low" | "medium" | "high";
  affectedResources: string[]; preview: string;
  actions?: { id: string; label: string; kind: "approve" | "deny" | "edit" }[];
  timeout: number;                                  // ms (neutral ms; §5)
  onTimeout: "deny" | "throw";
}): Promise<ApprovalResult>;
input.request(opts: { /* §5.2 — key, title, form schema, timeout, onTimeout */ }): Promise<unknown>;
```

Full option tables are §5.1/§5.2. The same `key` replays the recorded
decision instead of prompting twice (idempotency by key, §5.1).

**Semantics:** `04-semantics.md` — "Waits: approval and input"; run-state
effects (`waiting_input`) per README existing-runtime note.

| Code | Class | Namespace error |
|---|---|---|
| `APPROVAL_TIMEOUT` | `ApprovalTimeoutError` | Timeout elapsed and `onTimeout: "throw"` |
| `APPROVAL_DENIED` | `ApprovalDeniedError` | Denied (or timed out with `onTimeout: "deny"` resolved as denial — see §5.1 for the resolved-vs-thrown rule). Thrown only when the caller opts into throw-on-deny via interceptor/policy |
| `VALIDATION_ERROR` | `AgentValidationError` | Form answers / edited input failed the declared schema |

### 2.10 UI (P-32, P-33)

```ts
ui.publish(channel: string, payload: JsonObject): void;      // structured Dev Console / S-UI update
ui.progress(args: { stepPath?: string; fraction?: number; label: string }): void;
```

`ui` is the S-UI channel (README: shared UI primitives from `packages/ui`;
S-UI work item). Payloads are data, never HTML/script (§7/§8 escaping rules
apply to every renderer downstream). The channel allowlist is
[OPEN-19](#11-open-api-decisions-needing-an-adr).

**Semantics:** `04-semantics.md` — "Observability surface"; `02-architecture.md`
— S-UI boundary.

| Code | Class | Namespace error |
|---|---|---|
| `VALIDATION_ERROR` | `AgentValidationError` | Payload over size cap, or channel not on the allowlist |
| — | — | `ui.*` faults never fail the run (observational; §2.18 rule) |

### 2.11 Signal and query (P-34…P-38)

```ts
declare function defineSignal<P>(def: { name: string; payload: StandardSchemaV1<unknown, P> }): SignalRef<P>;
signal.send<P>(ref: SignalRef<P>, payload: P): Promise<void>;               // durable, FIFO per signal+run
signal.waitFor<P>(ref: SignalRef<P>, opts?: { timeoutMs?: number }): Promise<P>;
declare function defineQuery<I, O>(def: {
  name: string;
  input: StandardSchemaV1<unknown, I>; output: StandardSchemaV1<unknown, O>;
  handler: (input: I, qctx: QueryContext) => Promise<O>;   // read-only (§5.4)
}): QueryRef<I, O>;
query.send<I, O>(ref: QueryRef<I, O>, input: I): Promise<O>;
```

Signals are durable messages delivered to the waiting run in send order;
queries are synchronous read-only questions answered by the handler without
side effects. Guarantees and handler restrictions are §5.3–§5.4
([OPEN-05](#11-open-api-decisions-needing-an-adr)).

**Semantics:** `04-semantics.md` — "Signals and queries".

| Code | Class | Namespace error |
|---|---|---|
| `WAIT_TIMEOUT` | `WaitTimeoutError` | `waitFor` elapsed without a matching signal |
| `QUERY_HANDLER_FAILED` | `QueryHandlerFailedError` | Handler threw, or attempted a side effect (step/tool/memory write) |
| `VALIDATION_ERROR` | `AgentValidationError` | Payload failed the signal/query schema at the boundary |

### 2.12 Timers and waits (P-39, P-40, P-41)

```ts
sleep(ms: number): Promise<void>;                                  // recorded virtual-time sleep
sleepUntil(at: number | string): Promise<void>;                    // epoch ms or ISO-8601 instant
waitFor(condition: () => boolean, opts?: { timeoutMs?: number }): Promise<void>; // pure predicate, woken by signals/timers
```

`waitFor`'s condition must be pure and side-effect-free (lint); it is
re-evaluated on each wakeup, never polled on a wall clock.

**Semantics:** `04-semantics.md` — "Timers and waits"; virtual time in tests
(`07-test-strategy.md`).

| Code | Class | Namespace error |
|---|---|---|
| `WAIT_TIMEOUT` | `WaitTimeoutError` | Condition still false at `timeoutMs`, or `sleepUntil` instant already past with `onPast` policy ([OPEN-02](#11-open-api-decisions-needing-an-adr)) |
| `RUN_CANCELLED` | `AgentCancelledError` | Cancelled while sleeping/waiting |

### 2.13 Parallel, scope, shield (P-42, P-43, P-44)

```ts
parallel<T, R>(items: readonly T[], fn: (item: T, index: number) => Promise<R>, opts?: {
  concurrency?: number;                                    // default: unbounded-by-policy cap (OPEN-16)
  budget?: { totalMinor: number; split: "equal" | "declared" };  // §7 EX-22
  failFast?: boolean;                                      // default true
}): Promise<R[]>;
scope<T>(fn: (scopeCtx: AgentContext<I>) => Promise<T>, opts?: {
  timeoutMs?: number; budgetMinor?: number; signal?: AbortSignal;  // child signal linked to parent
}): Promise<T>;
shield<T>(fn: () => Promise<T>, opts?: { timeoutMs?: number }): Promise<T>; // cleanup-only region; ignores cancellation (bounded)
```

`scope` creates a child cancellation/budget boundary; `shield` is the sole
cancellation-exempt region and is for bounded cleanup/compensation only —
lint restricts what may run inside it (no new tool/model effects without a
compensation justification, 04-semantics "Structured concurrency").

**Semantics:** `04-semantics.md` — "Structured concurrency (parallel / scope /
shield)"; cancellation mapping per language in §7/§8.

| Code | Class | Namespace error |
|---|---|---|
| `STEP_TIMEOUT` | `StepTimeoutError` | Scope/parallel child exceeded its timeout |
| `BUDGET_EXCEEDED` | `BudgetExceededError` | Split budget exhausted inside scope/parallel (§2.14) |
| `RUN_CANCELLED` | `AgentCancelledError` | Parent cancelled (never inside `shield`) |

### 2.14 Budget (P-45, P-46)

```ts
budget.reserve(amountMinor: number, label: string): Promise<BudgetReservation>; // throws BUDGET_EXCEEDED
budget.remaining: Promise<number>;   // integer minor units left in the innermost scope
interface BudgetReservation { readonly amountMinor: number; readonly label: string; settledMinor?: number }
```

Reserving pre-authorizes spend against the run/scope cap before a step starts;
actual metering happens at the ledger boundary in integer minor units
(ADR-0009). Reservation vs post-metering reconciliation is
[OPEN-12](#11-open-api-decisions-needing-an-adr). `onBudgetWarning`
interceptors (§4.5) fire on reserve crossings.

**Semantics:** `04-semantics.md` — "Budgets"; metering per `README.md`
money decision.

| Code | Class | Namespace error |
|---|---|---|
| `BUDGET_EXCEEDED` | `BudgetExceededError` | Reserve would exceed the innermost scope/run cap |
| `VALIDATION_ERROR` | `AgentValidationError` | Non-integer or negative `amountMinor` |

### 2.15 Child agents (P-50, P-51)

```ts
spawnChild(ref: AgentRef, input: unknown, opts?: { budgetMinor?: number; timeoutMs?: number }): Promise<ChildHandle>;
callAgent(ref: AgentRef, input: unknown, opts?: { budgetMinor?: number; timeoutMs?: number }): Promise<unknown>; // spawn + join
interface ChildHandle { readonly childRunId: string; result(): Promise<unknown> }
```

`AgentRef` is a declared child (manifest `children[]`, §12); child scopes are
a subset of the parent's grants and the child inherits the parent's tenant
and `run.source`. Depth/fan-out caps are policy ([OPEN-13](#11-open-api-decisions-needing-an-adr)).

**Semantics:** `04-semantics.md` — "Child agents"; tenancy per ADR-0010.

| Code | Class | Namespace error |
|---|---|---|
| `CHILD_FAILED` | `ChildAgentFailedError` | Child run failed/timed out/cancelled (child code preserved) |
| `PERMISSION_DENIED` | `PermissionDeniedError` | Child not declared, or child requests scopes outside the parent grant |
| `BUDGET_EXCEEDED` | `BudgetExceededError` | Child reservation exceeds the parent's remaining budget |

### 2.16 Secrets (P-52)

```ts
secrets.get(name: string, opts?: { required?: boolean }): Promise<SecretHandle>;
// SecretHandle is an opaque branded reference (e.g. "secret://crm/api_key").
// It is substituted by the gateway at the tool boundary under scope; the raw
// value never enters prompts, logs, traces, or memory (06-security-model).
```

The handle-vs-value exposure model is [OPEN-14](#11-open-api-decisions-needing-an-adr);
this signature deliberately has no `.value` member. Existence is observable
via `handle.present: boolean` so `required: false` flows can branch without a
throw.

**Semantics:** `04-semantics.md` — "Secrets are references"; `06-security-model.md`
— canary redaction. Publisher keys stay publisher-held/managed-KMS per
README signing decision; this API never custodies a secret value in agent
code.

| Code | Class | Namespace error |
|---|---|---|
| `SECRET_DENIED` | `SecretDeniedError` | Name outside the run's granted secret refs, or taint policy forbids substitution here |
| `VALIDATION_ERROR` | `AgentValidationError` | Malformed ref name; `required: true` and absent |

### 2.17 Checkpoint, continueAsNew, patched (P-53, P-54, P-55)

```ts
checkpoint(state: JsonObject): Promise<void>;        // persist handler state (checkpoint mode)
continueAsNew(input: unknown): Promise<never>;       // restart run() with new input; current stack discarded
patched(markerId: string): boolean;                  // true once the marker is recorded (version gate)
```

`patched` is the behavior-change gate: new step sequences are wrapped in
`if (ctx.patched("v2-summarize")) { … }` so in-flight runs finish the old
sequence while new runs take the new one (04-semantics, "patched()").
Checkpoint *mode* (vs replay mode) is a definition-level choice (§7, EX-23);
the three primitives above are available in both, with mode-specific meaning
in 04.

**Semantics:** `04-semantics.md` — "Replay vs checkpoint mode", "continueAsNew
and patched()".

| Code | Class | Namespace error |
|---|---|---|
| `CHECKPOINT_TOO_LARGE` | `CheckpointTooLargeError` | State exceeds the checkpoint size cap ([OPEN-15](#11-open-api-decisions-needing-an-adr)) |
| `PATCHED_MISUSE` | `PatchedMisuseError` | Marker created after side effects in the same step path (lint + host check) |
| `VALIDATION_ERROR` | `AgentValidationError` | State/input not JSON-encodable or schema-invalid |

### 2.18 Observability (P-56…P-59)

```ts
status(args: { title: string; detail?: string; stepPath?: string }): void;
log(level: "debug" | "info" | "warn" | "error", message: string, fields?: Record<string, JsonValue>): void;
metrics.emit(name: string, value: number, opts?: { labels?: Record<string, string> }): void;
notify(args: { title: string; body: string; channel?: "in_app" }): Promise<void>;
```

All four are observational: they are recorded for the user-visible trace/log,
redacted (secret canaries never logged — 06), and **never throw into agent
code** (a failed log write is a host metric, not a run failure). Structured
logs carry request/run ids host-side; the SDK surface stays minimal here
because the observability backend is Runtime v2's, not the agent's.

**Semantics:** `04-semantics.md` — "Observability surface"; honest-guarantee
posture in `README.md`.

| Code | Class | Namespace error |
|---|---|---|
| — | — | No throw path by design; invalid payloads are dropped with a host-side counter |
| `VALIDATION_ERROR` | `AgentValidationError` | Local lint only (oversized/unserializable payload rejected before the call) |

---

## 3. Typed tool bindings

### 3.1 `defineToolRef` from codegen/catalog

`defineToolRef({ name, input, output, idempotency })` (P-10; Python:
`define_tool(...)`) binds a catalog tool by name with typed I/O schemas and an
idempotency tier. The `name` must be a platform tool id/slug present in the
tool registry (`ToolSchema` in contracts: `id`, `slug`, `scopes`), or a
declared tool-server ref whose published schemas the codegen has ingested from
the server's attested declaration (`docs/portal/05-release-pipeline.md` §8.2
check 10). Codegen (`@agentstore/codegen`, README canonical table) generates
refs from the catalog so hand-written names cannot drift from registered
scopes; a hand-written `defineToolRef` whose name/scopes disagree with the
catalog fails at build time and again at pipeline `validating`
(`VAL_TOOL_UNREGISTERED`-class finding, §12). Name format (dot-separated
`calendar.read_events` vs slug) is [OPEN-16](#11-open-api-decisions-needing-an-adr);
examples here use dot names and must be updated atomically with that ADR.

A ref carries no handler in production: execution is gateway-mediated
(policy check → approval if required → execution → audit → metering, the
existing ARP `tool_call`/`tool_result` path). Refs may carry a handler only in
tool-server-local and test-double contexts (§8, `define_tool` test handlers;
production paths never fabricate outputs — README honest-guarantee posture).

### 3.2 Idempotency tiers

| Tier | Auto-retry by runtime/step policy | Replay (same step record) | Caller key | Crash semantics | Visibility |
|---|---|---|---|---|---|
| `idempotent` | Permitted (bounded by step retry policy) | Returns recorded result, no re-execution | Not required; runtime derives the wire key from run+step path | Safe: re-execution returns the same effect | Trace shows tier `idempotent`, attempt count |
| `idempotent_with_key` | Permitted | Returns recorded result for the same derived key; a *different* caller key is a new execution | **Required** (`idempotencyKey`); wire key = hash(run, step path, tool, caller key); only a fingerprint (hash prefix) is displayed/logged | Exactly-once iff the tool honors the gateway key (§1 posture) | Trace shows tier + key fingerprint + attempts; retry is visible, never silent |
| `non_idempotent` | **Forbidden** — step retry policy that retries the step fails lint, and the host will not auto-retry | Blocked: a second execution of the same step record throws instead of re-sending | Ignored (a key cannot make the tool idempotent) | At-least-once across a crash between send and record; outcome `unknown` until reconciled (saga compensation is the caller's tool) | Trace shows tier `non_idempotent`, single attempt, `unknown`-outcome state if crashed mid-call |

**Lint rules (build-time, `@agentstore/lint-ts` / `agentstore-lint-py`):**

- `TOOL-KEY-REQUIRED` (error): `idempotent_with_key` ref called without a
  literal-or-derived `idempotencyKey` argument (missing key is also a runtime
  `IDEMPOTENCY_KEY_REQUIRED`, EX-06).
- `TOOL-RETRY-NONIDEMPOTENT` (error): a `non_idempotent` call inside a step
  with `retry.maxAttempts > 1`, or inside `ctx.parallel` fan-out without an
  explicit per-item key/compensation justification.
- `TOOL-UNDECLARED` (error): ref not listed in the definition's `tools[]` —
  codegen emits `tools[]` from refs, so drift means the agent changed without
  re-running codegen (caught again at `validating`).
- `TOOL-APPROVAL-SHADOW` (warning): tool whose catalog scopes include an
  `alwaysRequiresApproval` scope called outside an approval-gated step
  (kernel will gate it at runtime regardless; the warning teaches the shape).

**Runtime visibility:** every call records tier, attempt count, key
fingerprint (never the raw caller key beyond the host's dedupe store), and
outcome state (`recorded | unknown | compensated`) in the user-visible trace.
`unknown` is a first-class displayed state, not an error swallowed into a
retry: the UI copy is plain language ("We sent this request but could not
confirm the result") per FABLE trust-copy rules.

### EX-03 — TS: idempotent read binding

```ts
import { defineAgent, defineToolRef } from "@agentstore/agent";
import { z } from "zod";
// WHY a read tool is declared idempotent: re-reading returns the same rows,
// so step retries are safe and replay short-circuits to the recorded result.
const ListEvents = defineToolRef({
  name: "calendar.list_events", idempotency: "idempotent",
  input: z.object({ calendarId: z.string(), from: z.string() }),
  output: z.object({ events: z.array(z.object({ id: z.string(), title: z.string() })) }),
});
export default defineAgent({
  id: "com.example.briefer", version: "1.0.0",
  input: z.object({ calendarId: z.string() }), output: z.object({ brief: z.string() }),
  tiers: ["fast"], tools: [ListEvents],
  async run(ctx) {
    const { events } = await ctx.tools.call(ListEvents, { calendarId: ctx.input.calendarId, from: ctx.now() });
    return { brief: events.map((e) => e.title).join("; ") };
  }});
```

### EX-04 — TS: non-idempotent send with failure handling (saga)

```ts
import { defineAgent, defineToolRef } from "@agentstore/agent";
import { z } from "zod";
// WHY saga + no retry: a duplicate send is user-visible; failure routes to compensation, not re-sends.
const SendMail = defineToolRef({
  name: "mail.send", idempotency: "non_idempotent",
  input: z.object({ to: z.string(), subject: z.string(), body: z.string() }),
  output: z.object({ messageId: z.string() }),
});
export default defineAgent({
  id: "com.example.notifier", version: "1.0.0",
  input: z.object({ to: z.string() }), output: z.object({ sent: z.boolean() }),
  tiers: ["fast"], tools: [SendMail],
  async run(ctx) {
    try {
      await ctx.saga("send", () => ctx.tools.call(SendMail, { to: ctx.input.to, subject: "Hi", body: "…" }), {
        compensate: async ({ messageId }) => ctx.log("warn", "recall needed", { messageId }),
      });
      return { sent: true };
    } catch (err) {
      // WHY log-and-report: single attempt failed; trace already shows outcome=unknown if crashed mid-send.
      ctx.log("error", "send failed", { code: (err as { code?: string }).code ?? "?" });
      return { sent: false };
    }
  }});
```

### EX-05 — Python: idempotent-with-key payment binding

```python
from agentstore_agent import define_agent, define_tool
from pydantic import BaseModel
# WHY idempotent_with_key: the payment provider dedupes on a merchant key, so the
# caller's order id becomes the exactly-once anchor when the provider honors it.
class ChargeIn(BaseModel): order_id: str; amount_minor: int
class ChargeOut(BaseModel): charge_id: str
charge = define_tool(name="payments.charge", input=ChargeIn, output=ChargeOut, idempotency="idempotent_with_key")
class In(BaseModel): order_id: str; amount_minor: int
class Out(BaseModel): charge_id: str
@define_agent(id="com.example.checkout", version="1.0.0", input=In, output=Out, tiers=["fast"], tools=[charge])
async def checkout(ctx) -> Out:
    out = await ctx.tools.call(charge, ChargeIn(**ctx.input.model_dump()), idempotency_key=ctx.input.order_id)
    return Out(charge_id=out.charge_id)
```

### EX-06 — Python: missing-key and provider-failure handling

```python
from agentstore_agent import AgentStoreError
# WHY catch the typed errors: TOOL_FAILED and IDEMPOTENCY_KEY_REQUIRED are
# different failures (provider down vs programmer error) and must not be
# conflated into one generic retry.
try:
    out = await ctx.tools.call(charge, payload, idempotency_key=ctx.input.order_id)
except AgentStoreError as err:
    if err.code == "IDEMPOTENCY_KEY_REQUIRED":
        raise  # programmer error: surface in developer_test, never mask as provider failure
    ctx.log("error", "charge failed", {"code": err.code})
    return Out(charge_id="")  # caller-visible failure via schema, traced as TOOL_FAILED upstream
else:
    return Out(charge_id=out.charge_id)
```

---

## 4. Model gateway ergonomics

### 4.1 Tiers

Canonical SDK tier names (this document is the single source until the
contracts ADR lands): **`fast | balanced | reasoning | vision | code`**.

| Tier | Intended use | Contracts `CapabilityTier` (legacy manifest v1) |
|---|---|---|
| `fast` | Short extraction/summarization, high-volume classification | `fast-small` |
| `balanced` | General generation and tool-use turns | `balanced` |
| `reasoning` | Multi-step planning, hard structured transforms | `deep-reasoning` |
| `vision` | Image-bearing inputs (§4.4 modality note) | `deep-reasoning` + vision capability flag ([OPEN-01](#11-open-api-decisions-needing-an-adr)) |
| `code` | Code generation/review turns | `balanced` + code capability flag ([OPEN-01](#11-open-api-decisions-needing-an-adr)) |

Until [OPEN-01](#11-open-api-decisions-needing-an-adr) is decided, codegen emits
*both* the mapped legacy `capabilityTier` and the new `model_tiers` list into
Manifest v2 (§12); the SDK never silently forks the contracts enum in agent
code — agent code names SDK tiers, the manifest carries the mapping, and the
contracts package is updated by the ADR, not by convention. (Existing contracts
vocabulary: `CapabilityTierSchema = fast-small|balanced|deep-reasoning` in
`packages/contracts/src/index.ts:35` — verified by reading the package.)

### 4.2 Declared tiers and pinned overrides

- The definition declares `tiers: [...]`; a call naming an undeclared tier
  throws `MODEL_TIER_NOT_DECLARED` (§2.6). Default tier for bare calls is
  `balanced` only if declared ([OPEN-01](#11-open-api-decisions-needing-an-adr);
  examples always name the tier explicitly).
- **Pinned overrides** are declaration-level only:
  `modelPins?: Partial<Record<ModelTier, string>>` in `defineAgent`
  (`model_pins` in Manifest v2) mapping a tier to an *approved catalog model
  id*. Per-call pinning does not exist — a call site cannot escalate itself to
  a stronger model than the declaration/frozen manifest allows (the frozen
  snapshot is what review approved, pipeline §6). `validating` checks pins
  resolve in the approved catalog; unapproved pins fail
  (`VAL_MODEL_PIN_UNAPPROVED`-class, §12). Governance of the catalog and the
  tension with "never a brand" (package spec R-036) is
  [OPEN-06](#11-open-api-decisions-needing-an-adr): the ADR must decide
  whether pins name models, model families, or gateway routes.

### 4.3 Structured output and bounded repair (`ctx.model.object`)

`ctx.model.object({tier, schema, prompt|messages, maxRepairAttempts})` runs
inside **one recorded step** (04-semantics, "Model calls are steps"): the
gateway generates, validates against `schema`, and on validation failure
retries with the schema errors appended to the prompt (error *paths and
messages only* — never raw secret-bearing content). Repair attempts are
bounded (`maxRepairAttempts`, default 2, [OPEN-07](#11-open-api-decisions-needing-an-adr)),
each attempt is a recorded sub-step with its own usage/cost, and exhaustion
throws `MODEL_OUTPUT_INVALID` with the last validation report attached.
Temperature/top-p are not Layer 1 parameters ([OPEN-07](#11-open-api-decisions-needing-an-adr)).

### EX-07 — TS: streaming generation

```ts
import { defineAgent } from "@agentstore/agent";
import { z } from "zod";
// WHY stream: long drafts need incremental UI; the step records the full
// assembled text at completion, chunks are display-only until then.
export default defineAgent({
  id: "com.example.drafter", version: "1.0.0",
  input: z.object({ topic: z.string() }), output: z.object({ draft: z.string() }),
  tiers: ["balanced"],
  async run(ctx) {
    let text = "";
    for await (const chunk of ctx.model.stream({ tier: "balanced", prompt: `Draft about ${ctx.input.topic}` })) {
      text += chunk.deltaText; // AsyncIterable<ModelChunk> (§7)
    }
    return { draft: text };
  }});
```

### EX-08 — Python: structured-output repair failure

```python
from agentstore_agent import define_agent, ModelOutputInvalidError
from pydantic import BaseModel
class In(BaseModel): text: str
class Out(BaseModel): summary: str; owners: list[str]
@define_agent(id="com.example.extractor", version="1.0.0", input=In, output=Out, tiers=["balanced"])
async def extractor(ctx) -> Out:
    try:
        # WHY max_repair_attempts=2: repair is bounded inside ONE recorded step;
        # unbounded repair loops burn budget invisibly (see §4.3).
        return await ctx.model.object(tier="balanced", schema=Out, prompt=ctx.input.text, max_repair_attempts=2)
    except ModelOutputInvalidError as err:
        # WHY a schema-valid fallback: the run must complete with honest output,
        # not a fabricated extraction; the failure stays in the trace with paths.
        ctx.log("error", "structured output invalid after repair", {"paths": err.paths})
        return Out(summary="", owners=[])
```

### EX-09 — TS: embed + countTokens micro-example

```ts
// WHY count before embed: token budgeting (P-16) is a recorded step, so the
// budget decision is replayable instead of depending on a local tokenizer.
const { vectors } = await ctx.model.embed({ tier: "fast", input: [ctx.input.text] });
const tokens = await ctx.model.countTokens({ tier: "fast", text: ctx.input.text });
ctx.status({ title: "embedded", detail: `${tokens} tokens` });
```

### EX-10 — Python: rerank micro-example

```python
# WHY rerank as a gateway call: ranking quality/cost is metered centrally;
# a local reranker in agent code would be unmetered and unrecorded.
ranked = await ctx.model.rerank(tier="balanced", query=ctx.input.text, documents=docs)
top = [docs[r.index] for r in ranked.results[:3]]
```

### 4.4 `generate` / `stream` / `embed` / `rerank` / `countTokens` notes

Signatures are §2.6. Notes: `generate` returns assembled text + usage;
`stream` yields `ModelChunk { deltaText, done }` and the *completed* text is
what the step records. `embed` returns vectors whose dimensionality is whatever
the pinned catalog model defines (callers must not assume a width —
[OPEN-01](#11-open-api-decisions-needing-an-adr) modality/model detail).
`rerank` scores are gateway-defined (higher = less relevant in this sketch;
the wire meaning is 03's to pin). `countTokens` is the only sanctioned
tokenizer (§6.3 budgeting depends on it). Vision/code tiers are modality
flags on the same calls ([OPEN-01](#11-open-api-decisions-needing-an-adr)).

### 4.5 Interceptors

Registration is declaration-level (no second registration API):

```ts
interceptors?: readonly Interceptor[]; // { name, beforeModel?, afterModel?, beforeTool?, afterTool?, onError?, onBudgetWarning? }
```

Each hook is optional; an interceptor with no applicable hook is inert for
that phase. Hooks receive an immutable-by-convention context describing the
in-flight call (tier, tool ref, budget snapshot) and return a (possibly
modified) call descriptor or throw to deny. Hooks must be pure and
side-effect-free — they run **inside** the caller's recorded step, so a hook
that itself calls `ctx.step`/`ctx.tools.call` is a lint error
([OPEN-08](#11-open-api-decisions-needing-an-adr) for the final rule set).

**Ordering semantics (normative for M2):**

1. `beforeModel` — registration order. May rewrite tier (within declared
   tiers), prompt/messages, or throw to deny the call.
2. Model gateway executes (one recorded step, §4.3).
3. `afterModel` — **reverse** registration order (onion unwinding). May
   transform output; `object` output is **re-validated** against the schema
   after the last transform, so a hook cannot smuggle invalid shapes.
4. `beforeTool`/`afterTool` wrap each tool execution that the model turn
   produces, in the same in-order/unwind-reverse pattern, *inside* the model
   step's span (trace nesting reflects this).
5. `onError` — reverse order, at any phase. May convert/replace the error
   once (subsequent hooks see the converted error); may **never** swallow
   `PERMISSION_DENIED`, `BUDGET_EXCEEDED`, or `RUN_CANCELLED`, and may not
   convert a denial into success. Throwing from `onError` replaces the error
   with the thrown one (cause chain preserved).
6. `onBudgetWarning` — fired when a `ctx.budget.reserve` (P-45) crosses the
   warning fraction of the innermost scope (default 80%,
   [OPEN-12](#11-open-api-decisions-needing-an-adr)); observational only, may
   not mutate the reserve.

---

## 5. HITL APIs

### 5.1 `ctx.approval.request` (P-30)

Full options (normative names):

| Option | Type | Required | Meaning |
|---|---|---|---|
| `key` | `string` | yes | Stable dedupe/idempotency key within the run; re-requesting the same key replays the recorded decision |
| `title` | `string` | yes | One-line plain-language label shown in the approval UI |
| `description` | `string` | no | What will happen and why, plain language |
| `risk` | `"low" \| "medium" \| "high"` | yes | Reuses the contracts risk enum (`PermissionScopeSchema.risk`); drives UI emphasis and timeout policy |
| `affectedResources` | `string[]` | yes | Plain-language resource labels (e.g. `"Inbox: 3 messages"`), **never raw secrets or internal ids as display text** |
| `preview` | `string` | yes | Plain-text preview of the exact effect (length-capped; escaped by every renderer; HTML in preview is text, not markup) |
| `actions` | `{ id, label, kind: "approve"\|"deny"\|"edit" }[]` | no | Default: approve + deny. `edit` returns edited input in the result |
| `timeout` | `number` (ms) | yes | How long the run waits (recorded timer, §2.12) |
| `onTimeout` | `"deny" \| "throw"` | yes | `deny`: resolves `{ decision: "timed_out" }` and the caller branches. `throw`: throws `ApprovalTimeoutError`. Approving on timeout is **not an option** — silence is never consent ([OPEN-04](#11-open-api-decisions-needing-an-adr) for any future policy) |

Result: `{ decision: "approved" | "denied" | "edited" | "timed_out", actionId?, editedInput?, decidedBy?, decidedAtMs }`.
Denied does not throw by default (§2.9): the caller sees the denial as data
and chooses the fallback — this keeps approval denial a *normal business
outcome*, not an exception path. Idempotency: the host records
`(runId, key) → decision`; crash/replay returns the recorded decision without
re-prompting.

### EX-11 — TS: approval timeout path

```ts
import { defineAgent } from "@agentstore/agent";
import { z } from "zod";
// WHY key + onTimeout:"throw": the same send must never re-prompt after a
// crash (key replays the decision), and a timeout is a distinct outcome the
// caller handles explicitly instead of silently proceeding.
export default defineAgent({
  id: "com.example.sender", version: "1.0.0",
  input: z.object({ to: z.string(), body: z.string() }),
  output: z.object({ outcome: z.enum(["sent", "denied", "timed_out"]) }),
  tiers: ["fast"],
  async run(ctx) {
    const res = await ctx.approval.request({
      key: `send:${ctx.input.to}`, title: "Send this email",
      description: "One email will be sent to the address below.",
      risk: "medium", affectedResources: [`To: ${ctx.input.to}`],
      preview: ctx.input.body, timeout: 120_000, onTimeout: "throw",
    }).catch((e) => e); // ApprovalTimeoutError → mapped below; deny resolves as data
    if (res instanceof Error) return { outcome: "timed_out" as const };
    if (res.decision !== "approved") return { outcome: "denied" as const };
    return { outcome: "sent" as const }; // tool send omitted: approval shape is the point
  }});
```

### EX-12 — Python: approval timeout path

```python
from datetime import timedelta
from agentstore_agent import ApprovalTimeoutError, define_agent
from pydantic import BaseModel
class In(BaseModel): to: str; body: str
class Out(BaseModel): outcome: str
# WHY on_timeout="throw": timeout-vs-deny must be distinguishable; a resolved "denied" would hide that nobody answered (§5.1).
@define_agent(id="com.example.sender", version="1.0.0", input=In, output=Out, tiers=["fast"])
async def sender(ctx) -> Out:
    try:
        res = await ctx.approval.request(
            key=f"send:{ctx.input.to}", title="Send this email",
            description="One email will be sent to the address below.",
            risk="medium", affected_resources=[f"To: {ctx.input.to}"],
            preview=ctx.input.body, timeout=timedelta(minutes=2), on_timeout="throw",
        )
    except ApprovalTimeoutError:
        return Out(outcome="timed_out")
    return Out(outcome="sent" if res.decision == "approved" else "denied")
```

### 5.2 `ctx.input.request` (P-31) — forms

`ctx.input.request(...)` asks the human for structured input (a form) mid-run.
`ctx.input` is therefore a dual-purpose accessor: the parsed run-input fields,
plus the reserved `request` method. A declared input schema field literally
named `request` is rejected at definition time ([OPEN-03](#11-open-api-decisions-needing-an-adr)
records this collision decision and the rejected alternative `ctx.ask.input`).

Options: `key` (same replay rule as §5.1), `title`, `description?`,
`form` (Standard Schema / Pydantic model — answers are validated against it
before resolving), `timeout` (ms / `timedelta`), `onTimeout: "deny" |
"throw"` (`deny` resolves `undefined`/empty per the form type). Result is the
validated answers object. Forms are **not** approvals: they collect data and
carry no `risk`/`affectedResources` semantics; use `approval.request` when a
*decision* is being authorized.

### EX-13 — Python: input form

```python
from datetime import timedelta
from pydantic import BaseModel
class ConfirmForm(BaseModel):
    recipient: str; tone: str
# WHY ctx.input.request: the run needs a human-supplied value that is not part
# of the original run input; answers are validated against ConfirmForm before
# they can influence any step (boundary validation, §2.0).
answers = await ctx.input.request(
    key="confirm-recipient", title="Who should receive this?",
    form=ConfirmForm, timeout=timedelta(minutes=5), on_timeout="deny",
)
if answers is None:  # timed out with on_timeout="deny"
    return Out(summary="cancelled: no recipient confirmed")
```

### 5.3 Signals (P-34…P-36)

`defineSignal({name, payload})` declares a durable signal type (payload
schema, like tool I/O). `ctx.signal.send(ref, payload)` records the signal in
send order; `ctx.signal.waitFor(ref, {timeoutMs})` resolves with the next
unconsumed payload for that signal in this run (FIFO per signal+run).
Signals are how external events (webhooks normalized by the host, parent
agents, timers synthesized as signals) reach a waiting run;
delivery/ordering guarantees are 04's to pin
([OPEN-05](#11-open-api-decisions-needing-an-adr)).

### EX-14 — TS: signal wait + query send

```ts
import { defineAgent, defineSignal } from "@agentstore/agent";
import { z } from "zod";
// WHY defineSignal at module level: the signal type is part of the agent's
// declared surface (manifest §12), so codegen and review can see it.
const InvoicePaid = defineSignal({ name: "invoice.paid", payload: z.object({ invoiceId: z.string() }) });
// inside run(ctx):
const paid = await ctx.signal.waitFor(InvoicePaid, { timeoutMs: 3_600_000 });
const status = await ctx.query.send(StatusQuery, { invoiceId: paid.invoiceId });
```

### 5.4 Queries (P-37, P-38)

`defineQuery({name, input, output, handler})` registers a read-only handler
in the definition's `queries[]`. `ctx.query.send(ref, input)` invokes it and
awaits the validated response. Handler restrictions (enforced by lint and by
the host `QueryContext`, which exposes no step/tool/memory-write methods):
no steps, no tool/model calls, no memory/artifact writes, no budget reserves.
A handler needing those is a child agent (P-50), not a query. Cross-run
queries (asking a *different* waiting run) are out of Layer 1 scope here
([OPEN-05](#11-open-api-decisions-needing-an-adr)).

### EX-15 — Python: query handler + send

```python
from agentstore_agent import define_query
from pydantic import BaseModel
class QIn(BaseModel): invoice_id: str
class QOut(BaseModel): status: str
async def _status(qctx, inp: QIn) -> QOut:
    # WHY qctx has no step/tool methods: queries answer from recorded state
    # only; side effects here would be unrecordable (see §5.4).
    seen = await qctx.memory.run.get(f"invoice:{inp.invoice_id}")
    return QOut(status="paid" if seen else "open")
StatusQuery = define_query(name="invoice.status", input=QIn, output=QOut, handler=_status)
# inside run(ctx): st = await ctx.query.send(StatusQuery, QIn(invoice_id=paid.invoice_id))
```

---

## 6. Memory, artifacts, and context

### 6.1 Memory namespaces

| Namespace | Handle | Keyed by (server-derived from `ctx.meta`) | Lifetime | Typical use |
|---|---|---|---|---|
| `run` | `ctx.memory.run` | `runId` | Run + audit retention | Scratch state, per-run dedupe, invoice markers (EX-15) |
| `session` | `ctx.memory.session` | `sessionId` (absent ⇒ `PERMISSION_DENIED` on use) | Cross-run within one conversation | Conversation continuity across runs of a chat |
| `user` | `ctx.memory.user` | tenant + user identity (ADR-0010) | Long-lived until TTL/delete | Preferences, per-user counters (CAS example EX-16) |
| `agent` | `ctx.memory.agent` | `agentId` (version-independent) | Long-lived | Learned facts that survive version updates ([OPEN-09](#11-open-api-decisions-needing-an-adr)) |
| `team` | `ctx.memory.team` | `teamId` (absent outside teams ⇒ denied) | Team lifetime | Shared team state |

Callers never supply tenant ids: handles resolve tenancy server-side from the
verified run context, so a cross-tenant key cannot be constructed in agent
code (tenant isolation invariant). Signatures are §2.7; `put` accepts
`ttlMs` and `labels`, `cas` is compare-and-swap on the returned `etag`.

### EX-16 — TS: CAS conflict handling

```ts
// WHY CAS instead of read-modify-write via get+put: two concurrent runs of the
// same agent can interleave; etag CAS makes exactly one writer win and the
// loser re-reads instead of silently clobbering (see §6.1 user namespace).
for (let attempt = 0; attempt < 5; attempt++) {
  const cur = await ctx.memory.user.get<{ count: number }>("brief.count");
  const next = { count: (cur?.value.count ?? 0) + 1 };
  try {
    await ctx.memory.user.cas("brief.count", cur?.etag ?? "", next, { labels: { kind: "counter" } });
    break;
  } catch (e) {
    if ((e as { code?: string }).code !== "MEMORY_CAS_CONFLICT") throw e;
    // lost the race: loop re-reads fresh state; bounded at 5 attempts by design
  }
}
```

### EX-17 — Python: deterministic memory query

```python
# WHY query() (not list+filter in agent code): the host executes the query once
# and records the result snapshot in history; replay returns that snapshot, so
# later writes by other runs cannot change what this run "saw" (§6.2).
hits = await ctx.memory.user.query(labels={"kind": "note"}, prefix="notes/", limit=50)
titles = [h.value["title"] for h in hits.hits if isinstance(h.value, dict)]
```

### 6.2 Deterministic recorded query results

`query` (P-22) and `list` (P-21) execute **once**, inside a recorded step.
The step record holds the query fingerprint (namespace, labels, prefix, text,
limit, cursor) and the resulting keys/etags (and, for the bounded page size,
the values). Replay returns the recorded snapshot verbatim; checkpoint mode
re-executes from checkpoint state per 04. Consequences callers must assume:
(a) a query result is stale the moment another run writes — re-query only via
a new step, never by re-reading a handle; (b) pagination stability comes from
the cursor over the snapshot, not from the live store; (c) `text` search in
Layer 1 is label/prefix filtering plus host-side text match — semantic/vector
search semantics are [OPEN-09](#11-open-api-decisions-needing-an-adr).

### EX-20 — Python: put with TTL and labels, then get

```python
# WHY ttl+labels at write time: retention and discovery are properties of the
# write, not cleanup jobs; labels are what query() (§6.2) filters on later.
await ctx.memory.session.put("draft:42", {"body": "…"}, ttl=timedelta(hours=24), labels={"kind": "draft"})
got = await ctx.memory.session.get("draft:42")
```

### 6.3 Context budgeter (P-47…P-49)

```ts
interface ContextEntry { role: "system" | "user" | "assistant" | "tool"; content: string; pinned?: boolean }
context.add(entry: ContextEntry): Promise<void>;               // pinned=false = evictable
context.messages(): readonly ContextEntry[];                    // current window (pinned first, then evictable)
context.compact(policy: "sliding_window" | "summarize_older_turns" | "hierarchical_digest", opts?: {
  preservePinned?: boolean;      // default true
  offloadToArtifact?: boolean;   // default true: raw evicted turns -> artifact (§6.4)
}): Promise<{ beforeTokens: number; afterTokens: number; artifactRef?: ArtifactRef }>;
```

Rules: `pinned` entries are never evicted or compacted (if pinned alone
exceeds the token budget the next model call fails `CONTEXT_TOO_LARGE`);
`evictable` entries are managed by policy. `compact` is a **recorded step**:
`summarize_older_turns` and `hierarchical_digest` run a model summarization
step (tier from the definition's declared tiers, cost against budget) and the
summary replaces the evicted turns in the window; `sliding_window` simply
drops oldest evictable entries. With `offloadToArtifact: true` the raw evicted
turns are written as an artifact first and the window keeps an
`ArtifactRef` mention, so compaction is lossy-in-context but never
lossy-in-record. Token counts come from `ctx.model.countTokens` (P-16) —
same recorded step family, never a local tokenizer. Exact windowing math and
defaults are [OPEN-10](#11-open-api-decisions-needing-an-adr).

### EX-19 — TS: context compaction with offload

```ts
// WHY pin the instructions and offload the rest: safety/identity turns must
// survive compaction verbatim, while raw history stays retrievable as an
// artifact instead of being silently destroyed by summarization.
await ctx.context.add({ role: "system", content: ctx.input.instructions, pinned: true });
await ctx.context.add({ role: "user", content: ctx.input.text }); // evictable by default
const { artifactRef } = await ctx.context.compact("summarize_older_turns", { offloadToArtifact: true });
ctx.status({ title: "context compacted", detail: artifactRef ? `raw turns ${artifactRef.id}` : "in-window only" });
```

### 6.4 Artifacts

Signatures are §2.8. Rules: `put` is content-addressed and immutable (same
bytes ⇒ same `sha256`, re-put is a no-op returning the existing ref);
`getStream` supports `range` reads for large payloads and resumes;
`getRange` is the bounded random-access form; `delete` tombstones within the
tenant (retention/GC policy [OPEN-11](#11-open-api-decisions-needing-an-adr));
`ref(id)` resolves a persisted id (e.g. from memory or a compaction record)
to a typed `ArtifactRef` without fetching bytes. Artifact *content* types are
publisher-declared at put time and validated against the size/type caps
(`ARTIFACT_TOO_LARGE`-class `VALIDATION_ERROR`, §2.8 table).

### EX-18 — TS: artifact put, stream range read

```ts
// WHY stream+range instead of get(): large transcripts must not be
// materialized whole in agent memory; range reads page through them (P-25/P-29).
const ref = await ctx.artifacts.put({
  name: "transcript.txt", contentType: "text/plain; charset=utf-8",
  bytes: new TextEncoder().encode(ctx.input.text), labels: { kind: "transcript" },
});
let preview = "";
for await (const chunk of ctx.artifacts.getStream(ref, { range: { start: 0, endExclusive: 4096 } })) {
  preview += new TextDecoder().decode(chunk);
}
```

---

## 7. TypeScript idiom guide

Package `@agentstore/agent`, ESM-first (agents are ES modules; `import`/
`export` only, no CommonJS interop surface). Recommended agent tsconfig
(normative for M2 conformance): `strict: true`,
`exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`,
`module: "NodeNext"`, `target: "ES2022"`. **Zero `any` in public types** —
public surfaces use `unknown`, generics, and `StandardSchemaV1` constraints;
an internal `any` requires the repo's one-line-reason comment (AGENTS.md) and
never appears in a `.d.ts` declaration.

### 7.1 `defineAgent` signature (P-60)

```ts
export interface DefineAgentOptions<I, O, Tools extends readonly ToolRef<unknown, unknown, IdempotencyTier>[]> {
  id: string; version: string;                     // reverse-DNS id; semver (immutable once published)
  input: StandardSchemaV1<unknown, I>;
  output: StandardSchemaV1<unknown, O>;
  tiers?: readonly ModelTier[];                    // default ["balanced"] if declared (OPEN-01)
  modelPins?: Partial<Record<ModelTier, string>>;  // §4.2
  tools?: Tools;
  requiredScopes?: readonly PermissionScopeRef[];  // kernel taxonomy refs (§1 reuse note)
  signals?: readonly SignalDef<unknown>[];
  queries?: readonly QueryDef<unknown, unknown>[];
  children?: readonly AgentRef[];                  // declared child agents (§2.15)
  interceptors?: readonly Interceptor[];           // §4.5
  mode?: "replay" | "checkpoint";                  // default "replay" (04-semantics)
  checkpoint?: { everyStep?: boolean; maxStateBytes?: number };
  budget?: { maxCostMinor?: number; maxSteps?: number };
  autonomyLevel?: 1 | 2 | 3 | 4 | 5;               // manifest emission (§12)
  defaultApprovalMode?: "ask_every_time" | "ask_risky" | "autonomous";
  run(ctx: AgentContext<I>): Promise<O>;
}
export declare function defineAgent<I, O, const Tools extends readonly ToolRef<unknown, unknown, IdempotencyTier>[]>(
  opts: DefineAgentOptions<I, O, Tools>,
): AgentDefinition<I, O, Tools>;
```

Note `const Tools` tuple inference: the declared tools tuple is part of the
definition's type, so `ctx.tools.call` only accepts refs the definition
listed statically where inference reaches — runtime denial (§2.5) remains the
backstop for dynamically built refs.

### 7.2 Zod + Standard Schema inference

Every schema slot — agent `input`/`output`, tool `input`/`output`, signal
payloads, query input/output, and `input.request` forms — accepts any
**Standard Schema v1** validator (`~standard.validate`); Zod v4 is the
reference implementation and the only one codegen guarantees JSON-Schema
emission for in M2 ([OPEN-17](#11-open-api-decisions-needing-an-adr) for the
conversion tooling/dependency approval). Types are always *inferred* from the
schema objects (`z.infer` or the Standard Schema `output` type parameter);
hand-written parallel interfaces that must be kept in sync are a lint
finding. Codegen converts schemas to the contracts JSON-Schema subset (no
`$ref`, no remote refs — package spec §2); unsupported features fail
codegen with a `VAL_SCHEMA`-class error at `validating` (§12), never
silently widen at runtime.

### 7.3 AbortSignal wiring

`ctx.abortSignal` (P-06) is a standard `AbortSignal`: it aborts on run
cancel, scope timeout, and kill-switch. Pass it to any platform-API call that
accepts one (`fetch(url, { signal: ctx.abortSignal })`, tool/model clients
that take options). `ctx.scope` (P-43) derives a child signal linked to the
parent: aborting the parent aborts children; aborting a scope (timeout)
aborts only its subtree. Catch pattern: `DOMException` named `"AbortError"`
from foreign APIs is converted by the host to `AgentCancelledError`
(`RUN_CANCELLED`); agent code must rethrow it, never return a fallback value
that looks like success. Inside `ctx.shield`, `abortSignal.aborted` reads
`false` for the shielded region's own view while the underlying cancellation
is delivered at the shield boundary ([OPEN-15](#11-open-api-decisions-needing-an-adr)
for shield/cancel interplay detail owned by 04).

### 7.4 Streaming

`ctx.model.stream` and `ctx.artifacts.getStream` return `AsyncIterable`;
consume with `for await…of` (EX-07, EX-18). Breaking the loop early cancels
the underlying step politely (recorded as `completed` with partial content
*only* if the caller then returns it — the step record distinguishes
"streamed and abandoned" from "failed").

### 7.5 Error classes

Base class `AgentStoreError` (fields: `code: string` — the ARP code,
`namespace`, `stepPath?`, `cause`). Subtypes are named
`<Condition>Error` mirroring Appendix A exactly, e.g. `StepTimeoutError`
(`STEP_TIMEOUT`), `BudgetExceededError` (`BUDGET_EXCEEDED`),
`MemoryCasConflictError` (`MEMORY_CAS_CONFLICT`). Discriminate on `.code`
(cross-language stable), never on `instanceof` across package copies.
Python mirrors these names (§8.5, Appendix A).

### EX-21 — TS: step retry + timeout (required shape)

```ts
import { defineAgent, defineToolRef } from "@agentstore/agent";
import { z } from "zod";
// WHY retry lives on the step, not inside fn: the host records each attempt,
// applies backoff+jitter, and enforces timeoutMs across the whole step —
// hand-rolled retry loops would be invisible to replay and to the trace.
const FetchInbox = defineToolRef({
  name: "mail.list", idempotency: "idempotent",
  input: z.object({ mailbox: z.string() }),
  output: z.object({ ids: z.array(z.string()) }),
});
export default defineAgent({
  id: "com.example.triage", version: "1.0.0",
  input: z.object({ mailbox: z.string() }), output: z.object({ count: z.number() }),
  tiers: ["fast"], tools: [FetchInbox],
  budget: { maxCostMinor: 500 },
  async run(ctx) {
    const { ids } = await ctx.step("fetch.inbox",
      () => ctx.tools.call(FetchInbox, { mailbox: ctx.input.mailbox }),
      { timeoutMs: 10_000, retry: { maxAttempts: 3, backoffMs: 250, jitter: true } });
    return { count: ids.length };
  }});
```

### EX-22 — TS: parallel fan-out with budget split

```ts
import { defineAgent } from "@agentstore/agent";
import { z } from "zod";
const DocSummary = z.object({ summary: z.string() });
// WHY split the budget: without a split the first items starve the rest (or blow
// the run cap mid-flight); with it, each item reserves against its own slice.
export default defineAgent({
  id: "com.example.batch", version: "1.0.0",
  input: z.object({ documents: z.array(z.string()) }),
  output: z.object({ summaries: z.array(DocSummary) }), tiers: ["fast"],
  async run(ctx) {
    const results = await ctx.parallel(
      ctx.input.documents,
      (doc) => ctx.model.object({ tier: "fast", schema: DocSummary, prompt: doc }),
      { concurrency: 4, budget: { totalMinor: 900, split: "equal" }, failFast: false },
    );
    return { summaries: results }; // results[i] ↔ documents[i]; per-item typed errors when failFast=false
  }});
```

### EX-23 — TS: checkpoint-mode agent

```ts
import { defineAgent } from "@agentstore/agent";
import { z } from "zod";
// WHY mode:"checkpoint": long batch jobs re-run the handler from persisted
// state instead of replaying every step; ctx.checkpoint is then the durability
// boundary, and oversized state fails loudly (CHECKPOINT_TOO_LARGE).
export default defineAgent({
  id: "com.example.importer", version: "1.0.0",
  input: z.object({ cursor: z.string().optional() }),
  output: z.object({ done: z.boolean() }),
  tiers: ["balanced"], mode: "checkpoint",
  checkpoint: { everyStep: true, maxStateBytes: 1_048_576 },
  async run(ctx) {
    const cursor = ctx.input.cursor ?? "0";
    await processBatch(cursor);              // agent-internal helper (sandbox code)
    await ctx.checkpoint({ cursor: nextCursor(cursor) }); // P-53: durable resume point
    return { done: cursor === "end" };
  }});
```

### EX-24 — TS: `patched()` gate + `continueAsNew`

```ts
// WHY patched(): in-flight runs must finish the old step sequence while new
// runs take the new one; the marker is recorded on first execution (P-55).
if (ctx.patched("v2-brief-format")) {
  await ctx.step("brief.v2", renderV2);
} else {
  await ctx.step("brief.v1", renderV1);
}
// WHY continueAsNew here: the history/state for this phase is complete; restart
// run() with a fresh input instead of accumulating unbounded history (P-54).
await ctx.continueAsNew({ phase: "deliver", briefId });
```

### EX-25 — TS: test harness sketch (`@agentstore/test`)

```ts
import { describe, expect, it } from "vitest";
import { createTestAgent, fakeModel, fakeTool } from "@agentstore/test";
import summarizer from "./summarizer.js"; // the EX-01 agent
// WHY the harness: tests must exercise the REAL run() against recorded fakes
// (virtual time, canned model/tool results) — never by mocking ctx internals,
// which would test the mock instead of the agent contract.
const agent = createTestAgent(summarizer, {
  model: fakeModel({ object: { summary: "s", bullets: ["b1"] } }),
  tools: { /* name -> fakeTool(result, { idempotency }) */ },
});
it("summarizes within budget", async () => {
  const out = await agent.run({ input: { text: "long text…" }, source: "developer_test" });
  expect(out.summary).toBe("s");
  expect(agent.trace.budgetSpentMinor).toBeLessThanOrEqual(agent.trace.budgetCapMinor);
});
```

`source: "developer_test"` is the contracts `RunSource` value (§1 reuse note)
— test runs are labeled at the harness boundary and never counted as
production ([OPEN-18](#11-open-api-decisions-needing-an-adr) for harness API
finalization in M2).

### EX-26 — TS: scope + shield + abort wiring

```ts
// WHY scope: timeout+budget are subtree-local; aborting the scope cancels only
// its children. WHY shield: the compensation must finish even if the run is
// cancelled mid-flight — bounded by its own timeoutMs.
await ctx.scope(async (inner) => {
  await fetch("https://example.internal/x", { signal: inner.abortSignal });
}, { timeoutMs: 5_000, budgetMinor: 100 }).catch((e) => ctx.log("warn", "scope ended", { code: (e as { code?: string }).code }));
await ctx.shield(() => ctx.tools.call(ReleaseLock, { lockId }), { timeoutMs: 2_000 });
```

### EX-27 — TS: timers + child agents

```ts
// WHY sleepUntil(x.now()+d) instead of Date arithmetic: the instant is derived
// from recorded now(), so replay lands on the same virtual instant (P-40).
await ctx.sleepUntil(ctx.now() + 60_000);
const child = await ctx.spawnChild(ResearchChild, { q: ctx.input.query }, { budgetMinor: 300 });
const finding = await child.result();          // P-50 handle; callAgent (P-51) is spawn+join sugar
```

### EX-28 — TS: secrets + observability surface

```ts
// WHY a handle, never a value: the secret is substituted at the tool gateway
// under scope; putting the raw value in a prompt/log would leak it into
// recorded history that the user can (and should) inspect (06 canaries).
const crmKey = await ctx.secrets.get("crm/api_key", { required: true });
await ctx.tools.call(CrmSync, { apiKeyRef: crmKey, id: ctx.input.id });
ctx.status({ title: "syncing", detail: "CRM update in progress" });
ctx.ui.progress({ label: "syncing CRM", fraction: 0.5 });
ctx.metrics.emit("crm.sync", 1, { labels: { outcome: "started" } });
await ctx.notify({ title: "Sync started", body: "CRM update is running." });
```

---

## 8. Python idiom guide

Distribution `agentstore-agent`, import `agentstore_agent`. Agents are
`async def` coroutines; streaming uses `AsyncIterator`. Conventions:
snake_case spellings of every TS name (Appendix B), Pydantic v2 models as the
schema vocabulary, `timedelta` for durations (converted to neutral ms at the
host boundary, [OPEN-02](#11-open-api-decisions-needing-an-adr)).

### 8.1 `@define_agent` decorator and functional registration (P-60)

`@define_agent(id=…, version=…, input=…, output=…, tiers=[…], tools=[…],
required_scopes=[…], …)` decorates an `async def run(ctx)` and returns an
`AgentDefinition` (the run function is preserved as `.run`). **Functional
registration** is the same call applied explicitly — no second API:

```python
agent = define_agent(id="com.example.x", version="1.0.0", input=In, output=Out)(run_fn)
```

Both forms produce the identical definition object; choosing the decorator
form in example code is a style choice, not a semantic one.

### 8.2 Schemas: Pydantic v2 `BaseModel` / `TypeAdapter`

`input`/`output`/tool/signal/query/form schemas are `BaseModel` subclasses;
non-object payloads (lists, scalars, dicts) use `TypeAdapter[T]` instances in
the same slots. Codegen calls `model_json_schema()` / the adapter's JSON
schema and prunes/validates to the contracts subset (same rule as §7.2 —
unsupported features are build errors, [OPEN-17](#11-open-api-decisions-needing-an-adr)).
Validation failures at any boundary raise `AgentValidationError`
(`VALIDATION_ERROR`) before the value reaches agent logic.

### 8.3 Strict typing expectations

The Python package ships `py.typed` with fully annotated public stubs:
**no `Any` in public signatures** (internal `Any` requires a comment reason,
mirroring the TS rule). M2 CI gate: `pyright --strict` and `mypy --strict`
clean on `packages/sdk-py` and on the smoke agents; `ctx` is a typed
`AgentContext[InT]` generic, so `ctx.input.text` typechecks against the
declared input model exactly like TS §7.1. `asyncio` cancellation is typed,
not suppressed: handlers declare `-> Out` and let `CancelledError` propagate
(§8.5).

### 8.4 Steps, tools, structured concurrency in Python

- `@ctx.step("name", timeout=…, retry=…)` decorates an inner `async def`
  (EX-30); the call-form `await ctx.step("name", fn, …)` also exists and maps
  1:1 to §2.3. Decorator and call form are the same primitive (P-07).
- `define_tool(name=…, input=…, output=…, idempotency=…)` (P-10) builds a
  `ToolRef`; decorating a local `async def` additionally registers a handler
  usable by tool-servers and test doubles only (§3.1).
- `async with ctx.scope(timeout=…, budget_minor=…):` and
  `async with ctx.shield(timeout=…):` are the Python shapes of P-43/P-44
  (EX-31). Exiting a scope cancels its children; exiting a shield waits for
  the bounded region to finish.

### EX-30 — Python: `@ctx.step` + `define_tool`

```python
from agentstore_agent import define_tool
from pydantic import BaseModel
class MailIn(BaseModel): mailbox: str
class MailOut(BaseModel): ids: list[str]
FetchInbox = define_tool(name="mail.list", input=MailIn, output=MailOut, idempotency="idempotent")
# inside run(ctx) — WHY @ctx.step: the decorator form keeps the retry/timeout
# policy beside the unit of work it governs, identical semantics to call-form.
@ctx.step("fetch.inbox", timeout=timedelta(seconds=10), retry={"max_attempts": 3, "backoff": timedelta(milliseconds=250)})
async def _fetch() -> MailOut:
    return await ctx.tools.call(FetchInbox, MailIn(mailbox=ctx.input.mailbox))
```

### EX-31 — Python: `async with` scope/shield

```python
# WHY async with: scope entry/exit is exception-safe by construction — leaving
# the block early (return/raise) still cancels children and settles the budget.
async with ctx.scope(timeout=timedelta(seconds=5), budget_minor=100):
    await ctx.sleep_until(ctx.now() + timedelta(seconds=60))
async with ctx.shield(timeout=timedelta(seconds=2)):
    await ctx.tools.call(ReleaseLock, LockIn(lock_id=lock_id))  # cleanup completes despite cancel
```

### 8.5 Exceptions and `CancelledError` mapping

Python exceptions mirror the TS classes in Appendix A one-for-one
(`AgentStoreError` base; `StepTimeoutError`, `BudgetExceededError`,
`MemoryCasConflictError`, …), each carrying `.code` (the ARP code) so
cross-language handling switches on code, not class identity across
processes. **Cancellation rule:** `asyncio.CancelledError` is never caught
and converted to a return value; the only legal catch is inside
`ctx.shield()` cleanup, which performs bounded cleanup and **re-raises**.
The host maps a propagated `CancelledError` to `RUN_CANCELLED` /
`AgentCancelledError` and records the run as cancelled; swallowing it would
fabricate completion. `asyncio.TimeoutError` from step timeouts is likewise
converted by the host to `StepTimeoutError` before agent code sees it.

### EX-29 — Python: saga compensation (required shape)

```python
from agentstore_agent import define_agent
from pydantic import BaseModel
# ReserveSeat/ReleaseSeat/ChargeCard + SeatIn/CardIn/SeatOut are define_tool refs defined above this agent in the same module.
class In(BaseModel): sku: str
class Out(BaseModel): booked: bool
@define_agent(id="com.example.booker", version="1.0.0", input=In, output=Out, tiers=["fast"], tools=[ReserveSeat, ChargeCard])
async def booker(ctx) -> Out:
    async def _book() -> str:
        return (await ctx.tools.call(ReserveSeat, SeatIn(sku=ctx.input.sku))).reservation_id
    async def _release(reservation_id: str) -> None:
        # WHY compensate as its own step: reversal is a recorded tool effect,
        # not a local undo; it runs even if the run is later cancelled (§2.4).
        await ctx.tools.call(ReleaseSeat, SeatOut(reservation_id=reservation_id))
    try:
        reservation_id = await ctx.saga("reserve", _book, compensate=_release)
        await ctx.tools.call(ChargeCard, CardIn(reservation_id=reservation_id))
    except Exception:
        # saga machinery runs _release for the completed reservation before
        # this handler resumes; failures surface as SAGA_COMPENSATION_FAILED.
        raise
    return Out(booked=True)
```

### EX-32 — Python: checkpoint primitives micro-example

```python
# WHY patched() in Python too: version gates are language-neutral semantics;
# the marker record is host-side regardless of authoring language (P-55).
if ctx.patched("v2-brief-format"):
    await ctx.step("brief.v2", render_v2)
await ctx.checkpoint({"cursor": cursor})       # P-53
await ctx.continue_as_new(In(next_phase=True))  # P-54: never returns
```

### EX-33 — Python: child agent, secret handle, metrics micro-example

```python
# WHY call_agent sugar here: spawn+join is the common shape; spawn_child
# (P-50) remains for fire-and-continue flows. Secret handles stay opaque (§2.16).
finding = await ctx.call_agent(ResearchChild, QIn(q=ctx.input.query), budget_minor=300)
key = await ctx.secrets.get("crm/api_key", required=True)
ctx.metrics.emit("research.done", 1, labels={"outcome": "ok"})
```

---

## 9. Go thin client surface (§21.2 preview — brief)

Proof-client only at M2 (README: module `github.com/agentstore/sdk-go`,
`packages/sdk-go`); full design deferred to M1/M2 ([OPEN-21](#11-open-api-decisions-needing-an-adr)).
Minimal Layer 1 sketch — `AgentContext` plus the five named surfaces
(`Step`, `Tool`, `Model`, `Timer`, `Signal`); Go spellings are PascalCase
methods on the context, 1:1 with Appendix B mappings.

### G-01 — Go sketch

```go
package agentstore

import ("context"; "encoding/json"; "time")

type RunMeta struct { RunID, AgentID, AgentVersion, Source string; Attempt int }
type AgentContext struct { Input json.RawMessage; Meta RunMeta }
func NewAgentContext(parent context.Context, in json.RawMessage, m RunMeta) *AgentContext
func (c *AgentContext) Now() time.Time                       // recorded (P-03)
func (c *AgentContext) Step(ctx context.Context, name string, fn func(context.Context) (any, error)) (any, error)
type ToolRef struct { Name, Idempotency string }              // P-10 bindings (§3)
func (c *AgentContext) Tool(ctx context.Context, t ToolRef, input any) (any, error)
type ModelTier string; const (Fast ModelTier = "fast"; Balanced ModelTier = "balanced")
func (c *AgentContext) ModelObject(ctx context.Context, tier ModelTier, schema any, prompt string) (any, error)
func (c *AgentContext) Sleep(ctx context.Context, d time.Duration) error   // Timer (P-39)
func (c *AgentContext) SignalSend(ctx context.Context, name string, payload any) error
func (c *AgentContext) SignalWait(ctx context.Context, name string) (any, error)
```

**`context.Context` mapping (normative direction, detail in M1/M2):** the
Go `context.Context` is *both* the caller-facing cancellation/deadline
carrier *and* the mapping target for ARP cancellation: cancelling the parent
context passed to `NewAgentContext` requests run cancellation over ARP (it
is not merely a local abort of one goroutine), and each `Step` derives a
child context whose deadline is the step's recorded timeout — not a raw
wall-clock `time.After`, so virtual-time tests remain deterministic.
`ctx.Err()` surfacing as `context.Canceled`/`DeadlineExceeded` maps to
`RUN_CANCELLED` / `STEP_TIMEOUT` at the host boundary. Go proof scope
initially excludes streaming, queries, and checkpoint mode
([OPEN-21](#11-open-api-decisions-needing-an-adr)).

---

## 10. Example inventory

Every runnable-shaped example is ≤25 lines (imports and schemas included);
signature blocks in §2 and the `defineAgent` block in §7.1 are declarations,
not counted examples. Cross-counted examples are marked ‡.

| ID | Family | Lang | § | Covers |
|---|---|---|---|---|
| EX-01 | entry/model | TS | 1 | Rung-1 summarizer (10 lines) |
| EX-02 | entry/model | Py | 1 | Rung-1 summarizer (10 lines) |
| EX-03 | tools | TS | 3 | `defineToolRef` idempotent + call |
| EX-04 | tools, saga ‡ | TS | 3 | `non_idempotent` failure handling + saga compensation |
| EX-05 | tools | Py | 3 | `define_tool` `idempotent_with_key` + call |
| EX-06 | tools | Py | 3 | `IDEMPOTENCY_KEY_REQUIRED` / `TOOL_FAILED` handling |
| EX-07 | model | TS | 4 | `model.stream` (AsyncIterable) |
| EX-08 | model | Py | 4 | `model.object` repair failure → typed fallback |
| EX-09 | model | TS | 4 | `embed` + `countTokens` micro |
| EX-10 | model | Py | 4 | `rerank` micro |
| EX-11 | HITL approval | TS | 5 | approval timeout path (`onTimeout: "throw"`) |
| EX-12 | HITL approval | Py | 5 | approval timeout path |
| EX-13 | HITL input form | Py | 5 | `input.request` form + timeout-deny |
| EX-14 | signal/query | TS | 5 | `defineSignal` + `waitFor` + `query.send` |
| EX-15 | signal/query | Py | 5 | `define_query` handler + read-only note |
| EX-16 | memory | TS | 6 | CAS conflict loop (`MEMORY_CAS_CONFLICT`) |
| EX-17 | memory | Py | 6 | `memory.query` deterministic snapshot |
| EX-18 | artifacts | TS | 6 | `put` + `getStream` range read |
| EX-19 | context | TS | 6 | pinned vs evictable + `compact` offload |
| EX-20 | memory | Py | 6 | `put(ttl, labels)` + `get` |
| EX-21 | step | TS | 7 | step retry + timeout |
| EX-22 | parallel/budget | TS | 7 | parallel fan-out with budget split |
| EX-23 | checkpoint | TS | 7 | checkpoint-mode agent |
| EX-24 | checkpoint | TS | 7 | `patched()` gate + `continueAsNew` |
| EX-25 | testing | TS | 7 | `@agentstore/test` harness sketch |
| EX-26 | concurrency | TS | 7 | `scope`/`shield` + AbortSignal wiring |
| EX-27 | timers/children | TS | 7 | `sleepUntil` + `spawnChild` |
| EX-28 | secrets/observability/ui | TS | 7 | secret handle + status/progress/metrics/notify |
| EX-29 | saga | Py | 8 | saga compensation |
| EX-30 | step/tools | Py | 8 | `@ctx.step` + `define_tool` |
| EX-31 | concurrency | Py | 8 | `async with ctx.scope()` / `ctx.shield()` |
| EX-32 | checkpoint | Py | 8 | `patched`/`checkpoint`/`continue_as_new` micro |
| EX-33 | children/secrets/metrics | Py | 8 | `call_agent` + secret handle + metrics micro |
| G-01 | Go proof | Go | 9 | Layer-1 thin-client sketch (not an EX-quota example) |

Per-family dedicated counts (excluding ‡ cross-counts): tools 5 (EX-03…06,
30), model 4 + Rung (07…10), HITL 5 (11…15), memory/artifacts/context 5
(16…20), step/saga 3 (21, 29, 30) + EX-04‡, concurrency/budget/timers 4
(22, 26, 27, 31), checkpoint 3 (23, 24, 32), children/secrets/observability
3 (27‡, 28, 33), entry 2 (01, 02), testing 1 (25, harness family is TS-only
by design at M2).

---

## 11. OPEN API decisions needing an ADR

Each item below is a deliberate non-decision in this Milestone 0 document.
M1/M2 implementation must not silently pick one; an ADR in `docs/sdk/adrs/`
(or a contracts ADR where marked) closes it.

| ID | Decision | Why it is open / affects |
|---|---|---|
| OPEN-01 | SDK tiers `fast\|balanced\|reasoning\|vision\|code` vs contracts `CapabilityTier` (`fast-small\|balanced\|deep-reasoning`, `packages/contracts/src/index.ts:35`): mapping for vision/code, default tier, embed dimensions, modality flags | Breaking contracts change; §4.1 emits both until decided |
| OPEN-02 | Duration representation on the ARP wire: integer ms vs ISO-8601 vs typed `Duration`; `sleepUntil` past-instant policy | §2.12 neutral ms is provisional |
| OPEN-03 | `ctx.input.request` dual-purpose accessor and reserved `request` schema-field name | §5.2; alternative `ctx.ask` rejected provisionally |
| OPEN-04 | Approval `actions[]` extensibility, edited-input schema binding, timeout policies beyond deny/throw (never auto-approve) | §5.1 |
| OPEN-05 | Signal delivery guarantees/ordering windows, payload size caps, query handler restriction enforcement, cross-run queries | §5.3–5.4 |
| OPEN-06 | Model pin governance: what a pin names, catalog approval process, "never a brand" (R-036) reconciliation | §4.2 |
| OPEN-07 | Repair defaults (`maxRepairAttempts` default), what validation detail feeds repair prompts, temperature exposure | §4.3 |
| OPEN-08 | Interceptor hook signatures, mutation rights per hook, purity enforcement mechanism | §4.5 |
| OPEN-09 | Memory namespace key derivation details (session/user/agent/team ids under ADR-0010), TTL maxima, `query` text-search semantics | §6.1–6.2 |
| OPEN-10 | Context budgeter: window sizing, compaction policy defaults and per-policy parameters, pinned-overflow behavior | §6.3 |
| OPEN-11 | Artifact size/type caps, retention/GC, delete tombstone visibility window | §6.4 |
| OPEN-12 | Budget reserve-vs-meter reconciliation, split accounting in parallel/scope, warning fraction, currency beyond minor units | §2.14, §4.5 |
| OPEN-13 | Child-agent declaration/version pinning, depth and fan-out caps, signal propagation parent↔child | §2.15 |
| OPEN-14 | `secrets.get` exposure model (handle substitution vs scoped reveal), granted-ref source, taint rules | §2.16 |
| OPEN-15 | Checkpoint state schema/size caps, replay↔checkpoint migration, `patched()` marker rules, shield/cancel interplay | §2.13, §2.17 |
| OPEN-16 | Naming governance: tool names, step paths, signal/query names; concurrency caps defaults | §2.3, §2.13, §3.1 |
| OPEN-17 | Standard Schema / Pydantic → contracts JSON-Schema subset conversion (tooling + dependency approval) | §7.2, §8.2 |
| OPEN-18 | Lint rule ids/finalization (nondeterminism, tool tiers), test-harness API (`@agentstore/test` surface) | §2.0, §3.2, EX-25 |
| OPEN-19 | S-UI channel allowlist and payload schema (`ctx.ui.*`), renderer escaping contract | §2.10 |
| OPEN-20 | ARP error code finalization with `03-protocol.md`; exact `04-semantics.md` section anchors for pointers in §2 | Appendix A provisional |
| OPEN-21 | Go client scope beyond proof (streaming/queries/checkpoint), module host path | §9 |

---

## 12. Manifest emission and pipeline conformance

Codegen (`@agentstore/codegen`) turns the definition into Manifest v2
(`agentstore.manifest.json`, README canonical table). Emission map:

| Definition surface | Manifest v2 field | Pipeline hook |
|---|---|---|
| `id`, `version` | `id`, `version` | Identity/semver checks (`validating` §8.1 checks 2–3) |
| `input`/`output` schemas | `inputSchema`, `outputSchema` (contracts subset) | `VAL_SCHEMA` |
| `tools: [ToolRef…]` | `tools[]: { id, requirement: "required" }` (legacy-compatible shape) | Registry existence; `SCAN_TOOL_UNREACHABLE` for tool-servers |
| `requiredScopes` + tool-derived scopes | `required_scopes[]` → `permissions[]` with taxonomy `risk`/`alwaysRequiresApproval` from the kernel catalog (never publisher-lowered in SDK code) | §8.1 check 4; `VAL_PERM_UNDECLARED_SCOPE`; widening diff vs predecessor (§11.1 of pipeline) |
| `tiers`, `modelPins` | `model_tiers`, `model_pins` + legacy `capabilityTier` mapping (§4.1) | Pin catalog check ([OPEN-06](#11-open-api-decisions-needing-an-adr)) |
| `signals`, `queries`, `children` | `signals[]`, `queries[]`, `children[]` (new v2 declarations) | Declaration-vs-detected diffs (§8.2.7, §8.3 B2) |
| `budget`, `mode`, `checkpoint`, autonomy fields | `resourceLimits`-adjacent fields | §8.1 check 5 pricing/budget sanity |

Runtime correlation: `validating` rejects undeclared/mismatched declarations
before scanning; `scanning` diffs statically detected capabilities (tool
refs, egress strings in code) against the manifest; `evaluating` B2 runs the
agent with `run.source = eval` and diffs *recorded* capabilities (every
`ctx.tools.call`/`ctx.secrets.get`/`ctx.spawnChild` in the trace) against the
same manifest. An agent that behaves beyond its declaration fails closed at
all three stages — the API's deny-by-default (§2.5) and the pipeline's
permission-honesty baseline are the same rule at different times. Frozen
manifests: once submitted, the generated manifest + archive hashes freeze
(pipeline §6); SDK edits require a new version through the full pipeline.
Preview/eval/test runs carry their `run.source` through `ctx.meta` (§2.1) so
capability diffs are attributable per source and never pollute production
stats (pipeline §12).

---

## Appendix A. Master error table (provisional codes → classes)

Discriminate on `.code` everywhere. `Retryable` means the *runtime* may
auto-retry under an explicit step/tool policy (§3.2) — never silently.

| Code | TS class | Python exception | Namespace | Auto-retryable |
|---|---|---|---|---|
| `VALIDATION_ERROR` | `AgentValidationError` | `AgentValidationError` | boundary (all) | No (fix the schema/call) |
| `NONDETERMINISTIC_CALL` | `NondeterministicCallError` | `NondeterministicCallError` | determinism | No (lint/host) |
| `STEP_TIMEOUT` | `StepTimeoutError` | `StepTimeoutError` | step/scope | Only via step retry policy on an idempotent fn |
| `STEP_FAILED` | `StepFailedError` | `StepFailedError` | step | Per step policy |
| `SAGA_COMPENSATION_FAILED` | `SagaCompensationFailedError` | `SagaCompensationFailedError` | saga | No (compensations are single-shot; surface both errors) |
| `TOOL_NOT_DECLARED` | `ToolNotDeclaredError` | `ToolNotDeclaredError` | tools | No (declaration/codegen error) |
| `TOOL_FAILED` | `ToolFailedError` | `ToolFailedError` | tools | Only if tier permits (§3.2) |
| `IDEMPOTENCY_KEY_REQUIRED` | `IdempotencyKeyRequiredError` | `IdempotencyKeyRequiredError` | tools | No (programmer error) |
| `PERMISSION_DENIED` | `PermissionDeniedError` | `PermissionDeniedError` | tools/secrets/children/memory | No (policy) |
| `MODEL_TIER_NOT_DECLARED` | `ModelTierNotDeclaredError` | `ModelTierNotDeclaredError` | model | No (declaration error) |
| `MODEL_FAILED` | `ModelFailedError` | `ModelFailedError` | model | Gateway-bounded (host retries internally, recorded) |
| `MODEL_OUTPUT_INVALID` | `ModelOutputInvalidError` | `ModelOutputInvalidError` | model | No beyond bounded repair (§4.3) |
| `BUDGET_EXCEEDED` | `BudgetExceededError` | `BudgetExceededError` | budget/model/children | No (raise cap or reduce scope) |
| `CONTEXT_TOO_LARGE` | `ContextTooLargeError` | `ContextTooLargeError` | context | No (compact / unpin) |
| `APPROVAL_TIMEOUT` | `ApprovalTimeoutError` | `ApprovalTimeoutError` | approval | No (decision-by-timeout is deny) |
| `APPROVAL_DENIED` | `ApprovalDeniedError` | `ApprovalDeniedError` | approval | No (human decision) |
| `INPUT_REQUEST_TIMEOUT` | `InputRequestTimeoutError` | `InputRequestTimeoutError` | input form | No |
| `WAIT_TIMEOUT` | `WaitTimeoutError` | `WaitTimeoutError` | signal/waitFor/timers | No |
| `MEMORY_CAS_CONFLICT` | `MemoryCasConflictError` | `MemoryCasConflictError` | memory | Caller-loop only (EX-16) |
| `ARTIFACT_NOT_FOUND` | `ArtifactNotFoundError` | `ArtifactNotFoundError` | artifacts | No |
| `ARTIFACT_RANGE_INVALID` | `ArtifactRangeInvalidError` | `ArtifactRangeInvalidError` | artifacts | No |
| `SECRET_DENIED` | `SecretDeniedError` | `SecretDeniedError` | secrets | No (policy) |
| `CHILD_FAILED` | `ChildAgentFailedError` | `ChildAgentFailedError` | children | No (child policy decides) |
| `CHECKPOINT_TOO_LARGE` | `CheckpointTooLargeError` | `CheckpointTooLargeError` | checkpoint | No (shrink state) |
| `PATCHED_MISUSE` | `PatchedMisuseError` | `PatchedMisuseError` | checkpoint | No |
| `QUERY_HANDLER_FAILED` | `QueryHandlerFailedError` | `QueryHandlerFailedError` | query | No |
| `RUN_CANCELLED` | `AgentCancelledError` | `AgentCancelledError` (from `CancelledError`, §8.5) | all | No |

## Appendix B. TS ↔ Python ↔ Go name map (selected)

| Concept | TypeScript | Python | Go (proof) |
|---|---|---|---|
| Entry | `defineAgent` | `define_agent` / `@define_agent` | `NewAgentContext` + run func |
| Context | `ctx` | `ctx` | `*AgentContext` |
| Step | `ctx.step(name, fn, opts)` | `@ctx.step(...)` or `ctx.step(...)` | `Step(ctx, name, fn)` |
| Tool binding | `defineToolRef` | `define_tool` | `ToolRef{}` |
| Tool call | `ctx.tools.call` | `ctx.tools.call` | `Tool(ctx, ref, input)` |
| Model object | `ctx.model.object` | `ctx.model.object` | `ModelObject(ctx, tier, …)` |
| Stream | `ctx.model.stream` → `AsyncIterable` | `ctx.model.stream` → `AsyncIterator` | — (OPEN-21) |
| Approval | `ctx.approval.request` | `ctx.approval.request` | — (OPEN-21) |
| Input form | `ctx.input.request` | `ctx.input.request` | — |
| Signal | `defineSignal`, `ctx.signal.send/waitFor` | `define_signal`, `ctx.signal.send/wait_for` | `SignalSend` / `SignalWait` |
| Sleep | `ctx.sleep(ms)`, `ctx.sleepUntil(at)` | `ctx.sleep(…)`, `ctx.sleep_until(…)` | `Sleep(ctx, d)` |
| Scope/shield | `ctx.scope`, `ctx.shield` | `async with ctx.scope()`, `ctx.shield()` | — |
| Memory CAS | `ctx.memory.user.cas` | `ctx.memory.user.cas` | — |
| Artifacts | `ctx.artifacts.getStream` / `getRange` | `ctx.artifacts.get_stream` / `get_range` | — |
| Checkpoint | `ctx.checkpoint`, `ctx.continueAsNew`, `ctx.patched` | `ctx.checkpoint`, `ctx.continue_as_new`, `ctx.patched` | — |
| Cancellation | `ctx.abortSignal` (`AbortError`) | task cancellation (`CancelledError`) | `context.Context` (§9) |


---

## Appendix C. Checkpoint 1 vocabulary freeze (normative — wins on conflict)

Added 2026-12-09 after hostile review. Where earlier text conflicts, this
appendix governs. 09-patterns-cookbook skeletons are rewritten to this
freeze at their M2 pass (banner in 09).

| Surface | Frozen decision |
|---|---|
| Entry shape | `run(ctx)` with `ctx.input` (single shape TS+Py; `run(ctx, input)` in 09 superseded). Python: `ctx.input` is the validated model; input-requests use `ctx.request_input(...)` (documented asymmetry — `ctx.input.request` exists in TS only, and TS codegen **rejects** an input schema field named `request` at definition time). |
| Execution mode | `durable \| checkpoint` (03 spelling). Checkpoint primitives are legal only in checkpoint mode (`permission_denied` in durable, per 03 §6.4.5) — §2.17 "available in both" is superseded. |
| `step_path` | 04 §4.4 string grammar verbatim incl. `#counter` ordinals; dotted/coloned schemes in §2.3/09 superseded. Data interpolation into names is a lint error. |
| `waitFor` | 04 §6 source-race semantics (typed source refs `{signal, approval, input, child, timeout, trigger}` → `{source_kind, source_id, value}`); predicate-closure form deleted (violates replay purity). 09's `waitForSignal` superseded by `signal(...)` refs. |
| Retry/timeout fields | 04 §4.2/§4.3 fields verbatim (`maxAttempts, initialIntervalMs, maxIntervalMs, backoffMultiplier, jitter, nonRetryableErrors`; `startToCloseMs, scheduleToCloseMs, heartbeatTimeoutMs`). `backoffMs` maps to initial=max with multiplier 1.0 (explicit mapping, deprecated spelling). `timeoutMs` = `startToCloseMs` shorthand only. |
| Model tiers | Canonical three (contracts `CapabilityTier`): `fast-small`, `balanced`, `deep-reasoning`. SDK aliases `fast→fast-small`, `reasoning→deep-reasoning` accepted at the SDK edge, emitted canonically on the wire (`model` alias resolved host-side per 03). `vision`/`code` are capability flags orthogonal to tier, declared in manifest — not tiers. Temperature/top-p are **not** Layer-1 parameters anywhere (09 §3.3 withdrawn). Per-call model pinning does not exist. |
| `model.object` repair | **SDK Layer-1 owner**: repair loops over raw `model.generate` calls inside the same recorded step (schema feedback appended by SDK), bounded by step retry policy. 03 wire carries `response_schema` (JSON Schema) for host/gateway validation assist; repair count/usage recorded per attempt. |
| Errors | One mapping (App.A UPPER_SNAKE codes are **subcodes**): each App.A code maps to exactly one ARP §6.8.3 code (nearest normative code) + `details.subcode` = the App.A code lowercased. TS exceptions: `AgentStoreError` subclasses named after ARP codes (`BudgetExceededError`, …); Python mirrors. Cross-language discrimination is on ARP code + subcode, never on exception class (§7.5 corrected). Pattern errors (09: cycle detected, graph dead-end, child failed) are subcodes of `invalid_argument`/`tool_failed`/`unavailable` respectively — no new ARP codes in arp/1. |
|callAgent/spawnChild` | Refs are **exact pinned** (`agent_id` + exact `agent_version` + `content_digest`), declared in manifest `children[]`; ranges resolve at publish/codegen time and freeze — highest-matching-at-call-time (09 §7.4) superseded. Unified opts: `{ budget: {amountMinor, currency}, timeoutMs, scopes? }` — scopes may only narrow (host intersects). `composable:true` added to manifest emission map (§12). Example passing raw parent input to a child is invalid without schema-match (09 §7.5 corrected by this freeze). |
| Budgets | Single field name `amountMinor` everywhere (+ `currency`, USD-only normative in arp/1 SDK surface; other currencies reserved). `budgetCapMinorUnits`/`totalMinor`/`maxCostMinor` superseded. Parallel split accounting is host-side atomic (03 R-11 lineage). |
| Status/query/history | `ctx.status.set({...})` (display narration); `ctx.query.register(name, handler)` host-invoked snapshot-only (04 §12 wins — handler gets recorded snapshot, never live memory; EX-15 superseded); agent-side `ctx.query.send` deleted. `ctx.history.usage()` added to inventory as P-61. |
| Counts/durations | TS: `timeoutMs`/`ttlMs` uniformly (approval/input included — §2.9 `timeout` superseded). Python: `timedelta` accepted at edges, converted to ms-int on wire; `ctx.now()` returns `datetime` (aware UTC) in Python, epoch-ms number in TS (documented asymmetry, Appendix B). Rerank: higher `score` = more relevant (pinned). |
| IDs | Agent/tool ids: contracts grammars win (reverse-DNS agent ids, `ToolSchema.slug` tool ids). 09's `acme/researcher@^1.0.0` string refs superseded by AgentRef objects. |
| Secrets | ADR-0014 governs: `SecretHandle` opaque, **no `.present`, no `.value`**; `$secret_ref` only in declared credential slots (EX-28 valid only as annotated). |
| Labels/taint | ADR-0015 governs: host-stamped lineage authoritative; SDK brands returns and propagates `labels[]` advisory joins (§2 new paragraph at M2 rewrite); 06's invented helpers (`taint.join`, `ctx.spawn`, `ctx.effect`, `ctx.retry`) do not exist — canonical names only. |
| Interceptors | Observe/block/annotate/label only. **No arg/prompt mutation** (ADR-0015). |
| Examples | EX-06 (undefined names, fake-success), EX-11 (catch-all mislabel), EX-18 (per-chunk decode), EX-23 (checkpoint order), EX-30 (missing import/dead step), EX-32 (constructor mismatch) are defective as written and corrected at the M2 compile gate; **EX-26's direct `fetch` example is withdrawn immediately** (direct network is banned, §2.0/06). Until M2, §10 examples are illustrative fragments, not runnable claims. |
| Test harness | 07 owns the frozen API (`createHarness(agent, {...})`); EX-25's `createTestAgent` and 09's `createTestRun` sketches are superseded (07 reconciliation). |
