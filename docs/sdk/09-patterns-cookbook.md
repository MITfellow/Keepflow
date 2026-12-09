# 09 — Patterns cookbook (SDK Layer 2 + Layer 3)

> **Checkpoint 1 banner (2026-12-09, normative):** this cookbook was drafted
> against an assumed Layer 1 and hostile review found systematic drift.
> Until its M2 rewrite pass, read it under these rulings (05 Appendices
> A/C + 04 + 03 §6.14 govern on conflict):
> - All skeletons are **pseudocode**: helpers (`draftBrief`, `auditFile`,
>   `summarizeOldTurns`, …) are illustrative and undefined; blocks are not
>   compile-checked. "Canonical" claims in §3.4/§4.4/§5.4/§6.4 headings are
>   withdrawn.
> - §2's assumed-Layer-1 inventory is **superseded** by 05's P-01…P-61
>   inventory + App.C freeze (`run(ctx)` + `ctx.input`; `tools.call(ref, input)`;
>   namespaced `memory.<ns>.*`; `ctx.saga(name, fn, {compensate})`;
>   `ctx.signal.waitFor(ref)`; `ctx.status.set`; no `ctx.emit`/`narrate`/
>   `waitForSignal`).
> - `budgetCapMinorUnits` → `amountMinor` (+`currency`). `temperature`/
>   `maxOutputTokens` model params withdrawn (§3.3; not Layer-1).
> - `callAgent` resolution is **exact-pin only** (highest-range-at-call-time
>   superseded; ADR-0015/05 App.C). §7.5's raw-input-to-child example is
>   invalid without schema match.
> - Test sketches (`createTestRun`, `h.toolCalls()`, …) superseded by the
>   frozen `createHarness` API (07 §14 reconciliation).
> - Triggers/lanes/live-graph registration/wildcard domain allowlists are
>   **host-blocked** until 02/04/05 specify them (M5); §8.4/§9.5 lane claims
>   are requirements, not mechanisms.
> - Compaction/evaluator/denial-observation flows inherit taint joins;
>   no downgrade is claimed (ADR-0015; 06 T-25).
> - Graph approval state is reserved/system-owned (05 App.C; S-145).

- **Status:** Milestone 0 specification. Blueprint-grade, executable-shaped
  examples only — no implementation is claimed by this document (M6 builds
  Layer 2/3 per `docs/sdk/README.md` milestone list). Pattern APIs that are
  not yet decided are flagged `OPEN-09-*` inline and collected in §11.
- **Date:** 2026-12-09
- **Prompt sections:** §9 (this document), ambition rungs §4 (see §9 below),
  building on §8 Layer 1 (05) and the determinism contract (04).
- **Binding inputs read for this document:** `docs/sdk/README.md` (canonical
  names, inherited decisions, honest-guarantee posture),
  `docs/portal/09-threat-model.md` (house style only — that document is the
  portal threat model, **not** a cookbook; this cookbook's scope is execution
  patterns, not portal operations), `docs/00-vision.md` and
  `docs/05-agent-package-spec.md` (platform agent kinds, skimmed).
- **Not yet present at writing time:** `docs/sdk/00-vision.md`,
  `docs/sdk/04-semantics.md`, `docs/sdk/05-api-design.md`,
  `docs/sdk/06-security-model.md`, `docs/sdk/07-test-strategy.md`,
  `docs/sdk/08-compat-policy.md`. Where this document depends on their final
  vocabulary it says so and flags an `OPEN` item rather than inventing a
  settled fact. Examples use the vocabulary the build prompt fixes for this
  document (`defineAgent`, `ctx.*`, `patterns.*`,
  `createResearchAgent`, …).

## 0. Scope and agent-kind context

This cookbook defines **how Layer 2 patterns and Layer 3 templates compose
Layer 1 primitives**. It does not define portal/Studio operations, listing
or review lifecycles, pricing, or the wire protocol.

Platform agent kinds (existing platform, per `docs/00-vision.md` §5 and
`docs/05-agent-package-spec.md` §3):

| Kind | What it is | Pattern applicability |
|---|---|---|
| (a) `declarative` | Instructions + validated tool graph as **data**, interpreted platform-side inside the sandbox | Expressible subset: `graph` (§4) as data, single-turn and bounded `toolLoop` (§3) behaviours. Custom step code and Python/TS hooks are **not** available. |
| (b) `code` | Publisher code (TS or Python SDK) in the sandbox, speaking ARP to Runtime v2 | Full cookbook: all five patterns, templates, hybrid hooks. |
| (c) `remote` | Publisher-hosted HTTPS endpoint | **Deferred** (ADR-0006): reserved enum, fails validation with `runtime_kind_deferred`. No pattern in this document may assume a remote child exists; `ctx.callAgent` targets published `code`/`declarative` versions only until that ADR is revisited. |

## 1. The Layer rule (normative)

> **Every pattern in this cookbook is built only on Layer 1 public
> primitives. A pattern introduces execution *structure*, never a second
> persistence, budgeting, approval, or narration mechanism.**

Consequences, checked per blueprint in §3–§7:

1. **No pattern-private durable state.** Anything a pattern needs to survive
   a crash/restart is a recorded `ctx.step` result, a `ctx.memory` entry, or
   an artifact. If a pattern needs bespoke storage, the pattern is wrong —
   extend Layer 1 instead (via 05/04, not via this document).
2. **No pattern-private spend.** Model/tool/child-agent consumption is
   charged at the same ledger boundary (integer minor units, ADR-0009) as a
   hand-written agent. A pattern receives a `budgetCap` and *checks/refuses
   before* the next Layer-1 call; it never meters on its own.
3. **No pattern-private approval.** Approval is requested through the same
   primitive a hand-written agent uses, bound to the same server-side run
   state (`waiting_approval`, canonical `waiting_input` per README). A
   pattern's approval policy can only *tighten* what Layer 1 allows.
4. **No pattern-private UI.** Progress, graph position, loop turn, and
   child-run links are emitted as ordinary run narration (S-UI events) from
   the Layer-1 steps/tools the pattern executes. Run Console / Dev Console
   (§4.5) render those events; they are not a side channel.

A blueprint "proves inheritance" by naming, per pattern: the exact Layer 1
primitives used, what is replayed from the event history versus re-executed,
where the budget is checked, and which narration events appear for free.

## 2. Layer 1 primitive inventory assumed by this cookbook

`OPEN-09-01`: the normative §8.2 namespace list lives in 05, which did not
exist when this document was written. The table below is the **subset this
cookbook depends on**, using the names the prompt fixes (`ctx.*`,
`patterns.*`). If 05 renames a primitive, rename it here atomically (README
canonical-name process); pattern *semantics* in §3–§8 do not change.

| Namespace (assumed §8.2) | Primitives used here | Provides (inherited by every pattern) |
|---|---|---|
| Registration | `defineAgent({...})` | Manifest/schema generation, immutable published version identity. |
| Durable steps | `ctx.step(name, fn, opts?)` | Memoised recorded execution: on replay the recorded result is returned, `fn` does not re-run. Retry/timeout policy per step. |
| Determinism | `ctx.now()`, `ctx.random()`, `ctx.uuid()`; `patched()` (04) | Recorded virtual clock / seeded randomness / recorded ids. The only legal sources of time/randomness/ids in orchestration code (§10). |
| Model | `ctx.model.generate(...)`, structured output via schema | Recorded model call (as a step), token/cost metering, redaction. |
| Tools | `ctx.tools.call(name, args, opts?)` | Gateway-mediated call: policy check → approval if required → execution → audit → metering (platform order). Idempotency key support. |
| Approval | `ctx.approval.request({...})` (`OPEN-09-04` exact name) | Server-side durable wait in `waiting_input`; decision recorded; denial is a typed outcome, not a crash. |
| Waits & lifecycle | `ctx.sleep(ms)`, `ctx.waitForSignal(name, schema?)`, `ctx.continueAsNew(state)` | Durable timers/signals; `continueAsNew` rotates history while retaining run identity and a summary state (04). |
| Budget | budget caps in config; `ctx.budget.remaining()` (read) | Ledger-boundary integer minor units (USD cents); host-side hold/capture/release. Patterns check before spending; the host enforces during spending. |
| Memory | `ctx.memory.get/set/delete`, compare-and-swap variant (§9, rung 5) | Tenant-scoped durable key/value; CAS semantics for daemon state. |
| Artifacts | `ctx.artifacts.put/get/list`, collections | Content-addressed blobs, referenceable from recorded steps and across `continueAsNew`. |
| Bounded concurrency | `ctx.parallel(items, fn, {concurrency})` (`OPEN-09-07`) | Host-bounded fan-out with per-branch recorded steps; completion order never leaks into result order (results indexed by input position). |
| Narration/log | `ctx.emit(...)` / `ctx.narrate(title, detail)`, `ctx.log(...)` | S-UI events for Run/Dev Console; structured logs with run id; secrets redacted at the boundary. |
| Composition | `ctx.callAgent(ref, input, opts)` | Attenuated child run (§7): scope/budget intersection enforced host-side; child spend debits parent hold. |
| Saga | `ctx.saga.step(name, fn, compensate)` (`OPEN-09-03`) | Forward steps with recorded compensations for approval-gated workflows (§9, rung 2). |

### 2.1 Inheritance proof sketch (applies to every pattern below)

1. **Durability:** a pattern is ordinary orchestration code whose every
   effectful action is a Layer-1 call. On crash + replay (04), recorded
   step/tool/model/approval/signal results are replayed in history order;
   only the first not-yet-recorded action re-executes. Therefore a pattern
   gets crash recovery exactly as strong as its primitives — no pattern
   code path can "lose" a model call, a tool effect, or an approval,
   because none of those exist outside a recorded primitive call.
2. **Budget:** every spend flows through `ctx.model`, `ctx.tools.call`, or
   `ctx.callAgent`, all metered host-side against the run's ledger hold in
   minor units. Pattern-level caps (`maxTurns`, per-item slices, sub-budgets)
   are *pre-flight refusals* layered on `ctx.budget.remaining()`; even a
   buggy pattern cannot overspend, because the host hold is the enforcement
   point (README honest-guarantee posture: externally, effects are
   exactly-once only when the tool honours the gateway idempotency key,
   otherwise at-least-once — patterns inherit this, they do not improve it).
3. **UI narration:** each primitive already emits its console event
   (model call, tool call, approval wait, step boundary). A pattern adds at
   most a labelled `ctx.narrate(...)` per structural transition (graph edge,
   loop turn, fan-out batch). Run Console therefore shows pattern structure
   for free; Dev Console's live graph (§4.5) is a rendering of the same
   events, not a second telemetry system.

### 2.2 Pattern index

| # | Pattern (canonical name) | Rungs served (§9) | Layer 1 primitives composed |
|---|---|---|---|
| 1 | `patterns.reactLoop` / `patterns.toolLoop` (§3) | R1–R2 | `ctx.step`, `ctx.model`, `ctx.tools.call`, `ctx.approval.request`, `ctx.budget`, `ctx.emit` |
| 2 | `patterns.graph` (§4) | R2–R4 | `ctx.step` (nodes **and** transitions), `ctx.model`, `ctx.tools.call`, `ctx.approval.request` (HITL nodes), `ctx.callAgent` (sub-agent nodes), `ctx.emit` |
| 3 | `patterns.mapReduce` (§5) | R3–R4 | `ctx.step`, `ctx.parallel`, `ctx.artifacts`, `ctx.budget`, `ctx.tools.call`/`ctx.model` via the per-item function |
| 4 | `patterns.evaluatorOptimizer` (§6) | R2–R4 | `ctx.step`, `ctx.model` (generator and/or LLM evaluator), `ctx.artifacts`, `ctx.budget` |
| 5 | `patterns.supervisor` / `patterns.handoff` + `ctx.callAgent` (§7) | R4–R5 | `ctx.callAgent`, `ctx.step`, `ctx.model`, `ctx.approval.request`, `ctx.budget`, `ctx.artifacts`, `ctx.emit` |
| — | Layer 3 templates (§8) | R1–R5 | Compositions of the above; no new primitives |
| — | Hybrid Studio IR + code hooks (§8.5) | R2–R4 | `graph` as data + recorded hook steps |

`OPEN-09-02`: `reactLoop` vs `toolLoop` — this document treats them as one
pattern with two names (ReAct = reasoning+acting interleaved by the model;
tool loop = the same structure when the "reasoning" is a fixed prompt).
Recommendation: ship one export `patterns.toolLoop` with `reactLoop` as a
deprecated alias for one major version, or vice versa. Decision belongs in
05's API snapshot; §3 below writes `toolLoop` and notes the alias.

---

## 3. Pattern 1 — `patterns.toolLoop` (alias `patterns.reactLoop`)

### 3.1 Intent

Bounded interleaving of model decisions and tool calls until a
termination predicate holds: the smallest useful shape for "an agent that
uses tools on its own until the job is done".

### 3.2 When to use / when not

- **Use** when the next action depends on the previous tool result and the
  path is not known in advance (research, repo investigation, data lookup).
- **Do not use** when the steps are known in advance (use `graph`, §4 —
  a model re-deciding a fixed pipeline wastes budget and adds variance),
  when work is embarrassingly parallel (use `mapReduce`, §5), or when a
  human must approve *between* phases rather than per tool call (use
  `graph` with HITL nodes).

### 3.3 Config surface (typed options)

```ts
import { defineAgent, patterns } from "@agentstore/agent";

type ToolRisk = "read_only" | "mutating" | "high";

type ApprovalPolicy = (call: {
  tool: string;
  risk: ToolRisk;               // resolved host-side from the tool manifest; never self-declared by the model
  argsSummary: string;          // redacted, human-readable
}) => "auto" | "approve" | "deny";
// Declarative sugar ({ autoApprove: ["web.search"], approve: ["repo.write"] })
// is OPEN-09-04; the function form is canonical until 05 decides.

interface ToolLoopOptions<Input, Output> {
  maxTurns: number;                          // hard cap on model+tools rounds
  maxConsecutiveToolErrors?: number;         // default 3; then ToolLoopExhaustedError
  budgetCapMinorUnits: number;               // required; checked before every turn
  approvalPolicy?: ApprovalPolicy;           // default: read_only→auto, mutating/high→approve
  isDone?: (a: { output?: Output; lastObservation: unknown; turn: number }) => boolean;
  cycleDetector?: {
    windowTurns?: number;                    // default 6
    maxIdenticalCalls?: number;              // default 2 within the window
    onCycle?: "fail" | "compact_and_retry";  // default "fail"
  };
  compactContext?: (c: {
    messages: readonly unknown[];
  }) => Promise<readonly unknown[]>;         // runs as recorded step "toolLoop.compact"
  onApprovalDenied?: "observation" | "fail";// default "observation": model sees the denial and can adapt
  model?: { temperature?: number; maxOutputTokens?: number }; // provider/model pinned by manifest, not here (OPEN-09-03)
}
```

### 3.4 Skeleton (TypeScript, canonical)

```ts
export const supportAgent = defineAgent({
  id: "acme/support-triage", version: "1.2.0",
  input: { /* JSON Schema: { question: string } */ },
  output: { /* JSON Schema: { answer: string; citations: string[] } */ },
  async run(ctx, input) {
    return patterns.toolLoop(ctx, {
      maxTurns: 8,
      maxConsecutiveToolErrors: 3,
      budgetCapMinorUnits: 250,             // USD 2.50 at the ledger boundary
      approvalPolicy: ({ risk }) => risk === "read_only" ? "auto" : "approve",
      cycleDetector: { windowTurns: 6, maxIdenticalCalls: 2, onCycle: "fail" },
      compactContext: async ({ messages }) =>
        ctx.step("toolLoop.compact", () => summarizeOldTurns(messages)),
      isDone: ({ output }) => output !== undefined,
      system: "Answer using tools. Cite sources. Stop when you can answer.",
      tools: ["web.search", "web.fetch", "docs.lookup"],   // declared ⊆ manifest grants
    }, input);
  },
});
```

(When not to use: fixed pipelines → §4; parallel batches → §5.)

### 3.5 Durability notes (what replays)

Each turn is: step `toolLoop.turn:<n>:model` (recorded model call) →
zero+ step `toolLoop.turn:<n>:tool:<toolName>:<seq>` tool calls (recorded,
gateway idempotency keys derived from run+turn+seq) → optional recorded
approval wait. On replay, all completed turns return recorded results; the
loop resumes at the first unrecorded turn. The identical-call detector is
pure arithmetic over recorded call hashes, so its verdict replays
identically. `compactContext` is a named step: the compacted message list
is the recorded result, never recomputed differently after a crash.

### 3.6 Failure semantics

| Failure | Semantics |
|---|---|
| Tool returns error | Recorded as an observation fed back to the model. |
| `maxConsecutiveToolErrors` reached | `ToolLoopExhaustedError` (typed); run fails with the recorded turn history intact and narrated. |
| Identical-call cycle (`onCycle:"fail"`) | `ToolCycleDetectedError` before re-issuing the duplicate call — the duplicate is never executed, so no duplicate effect. |
| `onCycle:"compact_and_retry"` | One recorded compaction, detector window cleared once; a second cycle fails. |
| Approval denied | Default: denial becomes an observation (`onApprovalDenied:"observation"`). `"fail"`: `ApprovalDeniedError`, run ends in `waiting_input`→failed path per 04, never silently continues. |
| Budget remaining < next-turn estimate | Loop stops *before* the model call: `BudgetExceededError` with `partialOutput` = last complete observation, labelled incomplete in UI. No response claims success. |
| `maxTurns` reached, not done | `MaxTurnsExceededError`, partial output attached, explicitly not a success result. |

### 3.7 Test sketch (`@agentstore/test`, name provisional OPEN-09-15)

```ts
test("toolLoop stops on identical-call cycle without executing the duplicate", async () => {
  const h = createTestRun(supportAgent, {
    model: fakeModel([{ tool: "web.search", args: { q: "x" } },
                     { tool: "web.search", args: { q: "x" } },
                     { tool: "web.search", args: { q: "x" } }]),
    tools: { "web.search": fakeTool({ result: { hits: [] } }) },
  });
  await expect(h.run({ question: "?" })).rejects.toThrow("ToolCycleDetectedError");
  expect(h.toolCalls("web.search")).toHaveLength(2); // third call never executed
});
```

Plus: approval-denied-as-observation, budget-stop-before-call, and
crash-mid-loop-then-replay (07 virtual-time/crash-fuzz harness) cases.

---

## 4. Pattern 2 — `patterns.graph`

### 4.1 Intent

An explicit, inspectable state machine/workflow: typed shared state,
named nodes, declared edges. The shape to use when the path *is* known in
advance and when a human must be able to see — and pause — exactly where
the run is.

### 4.2 When to use / when not

- **Use** for fixed multi-phase workflows, approval-gated processes,
  anything a reviewer must be able to audit as a graph (also the shape
  Studio IR compiles to, §8.5).
- **Do not use** for open-ended exploration (use `toolLoop`, §3), or as a
  disguised unbounded loop: cyclic edges without `maxIterations` and a
  budget are rejected at definition time (§10, AP-5).

### 4.3 Config surface (typed options)

```ts
type NodeKind = "step" | "subAgent" | "router" | "hitl";

interface GraphStateSchema<S> { /* JSON Schema for S; validates every node output patch */ }

type Node<S, Out = Partial<S>> =
  | { kind: "step";     run: (ctx, state: Readonly<S>) => Promise<Out> }
  | { kind: "subAgent"; agent: AgentRef; mapInput: (state: Readonly<S>) => unknown;
      mapOutput: (childOut: unknown) => Out }          // attenuated via ctx.callAgent (§7)
  | { kind: "router";   route: (state: Readonly<S>) => string | string[] } // → next node id(s); pure
  | { kind: "hitl";     prompt: (state: Readonly<S>) => ApprovalPrompt;
      apply: (decision: ApprovalDecision, state: Readonly<S>) => Out };

interface GraphEdge<S> {
  from: string; to: string;
  when?: (state: Readonly<S>) => boolean;                   // deterministic; evaluated in declared order
  maxIterations?: number;                                   // required on back-edges (to an earlier-declared node)
}

interface GraphOptions<S> {
  state: GraphStateSchema<S>;
  initial: (input: unknown) => S;
  nodes: Record<string, Node<S>>;
  entry: string;
  edges: readonly GraphEdge<S>[];
  maxSteps?: number;                 // global node-execution cap (in addition to per-edge caps)
  budgetCapMinorUnits: number;       // required
  onGraphEvent?: (e: GraphEvent) => void;  // narration-only hook, §4.5 (OPEN-09-06)
}
```

### 4.4 Skeleton (TypeScript, canonical)

```ts
export const releaseAgent = defineAgent({
  id: "acme/release", version: "0.9.0",
  async run(ctx, input) {
    return patterns.graph(ctx, {
      state: releaseStateSchema,                       // { pr:number; checks:"pending"|"green"|"red"; approved:boolean }
      initial: (i) => ({ pr: i.pr, checks: "pending", approved: false }),
      entry: "runChecks",
      budgetCapMinorUnits: 800,
      nodes: {
        runChecks: { kind: "step", run: async (c, s) => ({
          checks: (await c.tools.call("ci.status", { pr: s.pr })).conclusion ?? "red" }) },
        fix:       { kind: "step", run: async (c, s) => ({ checks: "pending", /* c.model/tool work */ }) },
        review:    { kind: "hitl",
                     prompt: (s) => ({ title: `Approve release of PR #${s.pr}?`, risk: "high" }),
                     apply: (d) => ({ approved: d.decision === "approved" }) },
        publish:   { kind: "subAgent", agent: "acme/publisher@^2.0.0",
                     mapInput: (s) => ({ pr: s.pr }), mapOutput: (o) => ({}) },
      },
      edges: [
        { from: "runChecks", to: "fix",    when: (s) => s.checks === "red" },
        { from: "runChecks", to: "review", when: (s) => s.checks === "green" },
        { from: "fix",       to: "runChecks", maxIterations: 2 },   // bounded back-edge
        { from: "review",    to: "publish", when: (s) => s.approved },
      ],
      onGraphEvent: (e) => ctx.emit("graph.transition", e),  // narration only; cannot route
    }, input);
  },
});
```

**Transition-as-named-step (normative for this pattern):** every edge
traversal executes as the recorded step
`graph.transition:<from>-><to>:<seq>` whose result is
`{ from, to, iteration, stateHash }`. Routing predicates are pure functions
of recorded state, so they would replay identically anyway — recording the
transition anyway is what gives Run Console its exact path, gives crash
replay a trustworthy "where was I", and makes §10's nondeterminism
detector meaningful. A `router` node's own decision is likewise recorded
as `graph.router:<nodeId>:<seq>`.

### 4.5 Run Console / Dev Console live graph hook

Setting `onGraphEvent` (or the 05 equivalent, `OPEN-09-06`) registers the
graph definition (node ids/kinds, edges) plus per-transition events with
the host. Dev Console renders the static graph with the current node
highlighted from `graph.transition` narration events — no publisher code
runs in the console and the hook may not return a routing decision
(linter §10: hook bodies restricted to `ctx.emit`/pure formatting).
Without the hook the graph still runs; consoles then show only step-level
narration. The hook is observability, never control flow.

### 4.6 Python variant (idiom differs materially)

Python graphs use async node functions taking `(ctx, state)` and returning
a **partial dict** merged into state (TS: returned patch object — same
idea, Python spelling). Node kinds are constructor helpers; edges are
tuples. The transition-recording and `max_iterations` rules are identical.

```python
from agentstore_agent import define_agent, patterns

@define_agent(id="acme/release-py", version="0.9.0")
async def release_agent(ctx, input):
    async def run_checks(ctx, s):
        r = await ctx.tools.call("ci.status", pr=s["pr"])
        return {"checks": r["conclusion"] or "red"}

    return await patterns.graph(
        ctx,
        state_schema=RELEASE_STATE_SCHEMA,
        initial=lambda i: {"pr": i["pr"], "checks": "pending", "approved": False},
        entry="run_checks",
        budget_cap_minor_units=800,
        nodes={
            "run_checks": patterns.step(run_checks),
            "review": patterns.hitl(
                prompt=lambda s: {"title": f"Approve PR #{s['pr']}?", "risk": "high"},
                apply=lambda d: {"approved": d["decision"] == "approved"}),
        },
        edges=[
            patterns.edge("run_checks", "review", when=lambda s: s["checks"] == "green"),
            patterns.edge("run_checks", "run_checks", max_iterations=2),  # bounded retry loop
        ],
    )
```

### 4.7 Durability notes (what replays)

Node outputs are recorded steps; state at any point is the fold of recorded
patches over `initial`. On replay, completed nodes return recorded patches
without re-executing tools/model; the current node re-executes only if it
had not completed. HITL nodes replay as the recorded approval decision.
`continueAsNew` (04) may be invoked by the pattern host between generations
with the current typed state as the summary state — graph position is part
of that state, so rotation never loses place.

### 4.8 Failure semantics

| Failure | Semantics |
|---|---|
| Node step throws (after its step retry policy) | Run fails at that node; console shows node + recorded cause; no silent skip to next edge. |
| No edge `when` matches / router returns unknown id | `GraphDeadEndError` (definition-checked where statically possible; runtime otherwise). Never a default edge. |
| Back-edge `maxIterations` exhausted | `GraphIterationLimitError`; state narration shows the looping edge. |
| HITL denied | `apply(denied)` still runs (it decides the patch); typically the next edge does not fire and the graph ends without the protected action. Denial is data, not a crash — unless the node declares `onDenied:"fail"`. |
| Sub-agent node child fails | Propagates as node failure with child run id linked; parent compensation (saga) is the caller's composition, §7. |
| State patch fails schema | `StateSchemaError` at the node boundary; the invalid patch is never folded. |

### 4.9 Test sketch

```ts
test("graph: red checks loop twice then fail with iteration error, approval never asked", async () => {
  const h = createTestRun(releaseAgent, {
    tools: { "ci.status": fakeTool({ result: { conclusion: "red" } }) },
    approvals: [],
  });
  await expect(h.run({ pr: 7 })).rejects.toThrow("GraphIterationLimitError");
  expect(h.approvalsAsked()).toHaveLength(0);
  expect(h.transitions()).toEqual(["runChecks", "fix", "runChecks", "fix"]);
});
```

Plus: crash-after-transition replay, HITL approve/deny edge divergence,
dead-end definition rejection (`defineAgent` validation), and Python parity
case (07 cross-language suite runs the same scenario in both SDKs).

---

## 5. Pattern 3 — `patterns.mapReduce`

### 5.1 Intent

Deterministic fan-out over a collection, bounded-concurrency per-item work
(each item its own recorded steps and budget slice), then a hierarchical
merge. For "process every file/ticket/record the same way, then combine".

### 5.2 When to use / when not

- **Use** for homogeneous per-item work over known collections (repo-wide
  scans, document batches, ticket triage) where item order must survive
  completion reordering.
- **Do not use** when items depend on each other's results (use `graph`),
  or when cardinality is unbounded and unchunkable — chunking must be
  able to name every item deterministically first (§5.3).

### 5.3 Config surface (typed options)

```ts
type ChunkStrategy<Input> =
  | { kind: "fixedSize"; size: number }
  | { kind: "byArtifactCollection"; collection: string }   // ctx.artifacts collection ref
  | { kind: "byKey"; key: string }                          // group items by a field, stable key order
  | { kind: "custom"; chunk: (input: Input) => readonly unknown[] }; // pure; runs as recorded step
                                                              // "mapReduce.chunk" so replay is identical

type PartialFailurePolicy = "fail_fast" | "collect_errors" | "retry_failed";

interface MapReduceOptions<Input, ItemOut, Merged> {
  chunk: ChunkStrategy<Input>;              // deterministic chunking, see below
  item: (ctx, item: unknown, index: number) => Promise<ItemOut>;  // per-item work
  merge: (ctx, parts: readonly ItemOut[]) => Promise<Merged>;     // hierarchical, §5.4
  concurrency: number;                       // bounded; host may lower it, never raise it
  perItemBudgetCapMinorUnits?: number;       // slice per item; parent reserves N × slice up front
  budgetCapMinorUnits: number;               // required, parent-level cap
  onPartialFailure?: PartialFailurePolicy;  // default "collect_errors"
  retryFailed?: { maxAttempts: number };     // used by "retry_failed" policy only
  mergeFanIn?: number;                       // default 8; merge tree arity
}
```

Deterministic chunking requirements (normative):

- Chunk ids are derived as `hash(chunkIndex + canonical(itemRefs))` —
  stable across replay and across TS/Python. Completion order never
  renames a chunk.
- `byArtifactCollection` chunks are the artifact refs **sorted by ref**
  (content-addressed refs sort deterministically); never filesystem
  listing order.
- `byKey` groups sorted by canonical key string (Unicode code-unit order,
  not locale order — §10 AP-2).
- A `custom` chunk function must be pure over its recorded input; it is
  executed once as a recorded step and its output list is the chunk plan
  for the whole run.

### 5.4 Skeleton (TypeScript, canonical)

```ts
export const repoAuditAgent = defineAgent({
  id: "acme/repo-audit", version: "1.0.0",
  async run(ctx, input) {
    return patterns.mapReduce(ctx, {
      chunk: { kind: "byArtifactCollection", collection: input.scanId },
      concurrency: 4,
      perItemBudgetCapMinorUnits: 40,
      budgetCapMinorUnits: 2000,
      onPartialFailure: "retry_failed",
      retryFailed: { maxAttempts: 2 },
      item: async (c, ref) => {
        const src = await c.artifacts.get(ref);
        return c.step(`audit:${ref}`, () => auditFile(src));   // recorded per item
      },
      mergeFanIn: 8,
      merge: async (c, parts) => ({ findings: parts.flatMap(p => p.findings) }),
    }, input);
  },
});
```

Hierarchical merge: with `mergeFanIn = k`, level 0 merges groups of ≤k
item results (recorded steps `mapReduce.merge:0:<groupIdx>`), level 1
merges those, until one result remains (recorded as the pattern result).
Merge steps are recorded, so a crash during merging replays item results
from history and re-merges only unfinished levels. Merge functions are
expected to be order-stable over their indexed input slice (§5.3).

### 5.5 Durability notes (what replays)

The chunk plan (recorded step), each item's steps (recorded under its
chunk id), and each merge level (recorded) replay from history. A crash
mid-fan-out resumes only unfinished items — finished items' effects are
**not** re-executed (their tool calls carry idempotency keys derived from
chunk id, so even a re-execution attempt at the gateway is deduplicated
where the tool honours keys; §1 honesty posture otherwise).

### 5.6 Failure semantics

| Policy | Semantics |
|---|---|
| `fail_fast` | First terminal item failure stops scheduling new items; in-flight items finish-or-are-recorded, then `MapItemFailedError` with the failing chunk id. Merge does not run. |
| `collect_errors` (default) | Failed items contribute `{ chunkId, error }` placeholders; merge **does** run over successes + error records (merge receives them explicitly — no silent dropping); result is labelled `partial: true` with `failedChunks[]`. |
| `retry_failed` | Failed items retried up to `retryFailed.maxAttempts` (each attempt a recorded step with its own budget slice check); still-failing items then follow `collect_errors` semantics and the result is labelled partial. |
| Per-item slice exhausted | That item fails `BudgetExceededError` for its slice; parent budget untouched beyond the reservation; policy above decides propagation. |
| Parent cap exhausted | No new items scheduled; `BudgetExceededError`; completed item results remain recorded and listed as partial. |

Silent partial success is forbidden: any result produced under
`collect_errors`/`retry_failed` carries the failure list in the output
schema-typed field, so consumers cannot mistake it for complete.

### 5.7 Test sketch

```ts
test("mapReduce: results keep chunk order under out-of-order completion; failures collected", async () => {
  const h = createTestRun(repoAuditAgent, {
    artifacts: fakeCollection(["a.rs", "b.rs", "bad.rs"]),
    itemDelays: { "a.rs": 30, "b.rs": 0 },          // virtual time: b finishes first
    tools: { /* auditFile steps stubbed per ref; bad.rs throws */ },
  });
  const out = await h.run({ scanId: "scan-1" });
  expect(out.partial).toBe(true);
  expect(out.failedChunks).toEqual([expect.objectContaining({ chunkId: expect.stringMatching(/bad/) })]);
  expect(out.findings.map(f => f.file)).toEqual(["a.rs", "b.rs"]); // input order, not completion order
});
```

Plus: deterministic-chunk-plan replay test, per-item slice exhaustion,
merge-level crash replay, concurrency-cap observation (max in-flight ≤ cap).

---

## 6. Pattern 4 — `patterns.evaluatorOptimizer`

### 6.1 Intent

Generate → evaluate against a rubric → revise, looping until a quality
threshold or a hard cap. For drafting work where "good enough" is
measurable (summaries, code patches, replies) and an audit trail of
*why each revision was rejected* matters as much as the final artifact.

### 6.2 When to use / when not

- **Use** when a rubric can be written down and a revision loop is cheaper
  than a human's first-pass review; retain critique lineage for reviewers.
- **Do not use** when correctness is mechanically checkable (run the check
  as a `graph` step instead — an LLM judge is not a test), or when the
  evaluator would judge its own unchecked output with tools attached
  (evaluators run tool-free by construction below).

### 6.3 Config surface (typed options)

```ts
interface Rubric {
  criteria: readonly { id: string; description: string; weight?: number }[];
  scale: { min: 0; max: 1 };                 // OPEN-09-08: scale fixed here until 05 decides
  threshold: number;                         // overall weighted score in [0,1] to stop
}

type Evaluator<Input, Draft> =
  | { kind: "deterministic"; evaluate: (ctx, draft: Draft, input: Input) =>
        Promise<{ scores: Record<string, number>; critique: string }> }
  | { kind: "llm"; /* judge model+prompt from manifest/config; tool-free, rubric rendered from Rubric */ };

interface EvaluatorOptimizerOptions<Input, Draft> {
  rubric: Rubric;
  evaluator: Evaluator<Input, Draft>;
  generate: (ctx, input: Input, critique?: string) => Promise<Draft>;  // first pass + revisions
  maxIterations: number;                     // required hard cap
  budgetCapMinorUnits: number;               // required
  acceptBestOnExhaustion?: boolean;          // default false: failing the cap is a typed outcome, not silent acceptance
}
```

### 6.4 Skeleton (TypeScript, canonical)

```ts
export const briefAgent = defineAgent({
  id: "acme/brief-writer", version: "0.4.0",
  async run(ctx, input) {
    return patterns.evaluatorOptimizer(ctx, {
      rubric: {
        criteria: [
          { id: "grounded",  description: "Every claim cites a provided source.", weight: 2 },
          { id: "concise",   description: "Under 300 words." },
          { id: "actionable", description: "Ends with concrete next steps." },
        ],
        scale: { min: 0, max: 1 }, threshold: 0.8,
      },
      evaluator: { kind: "llm" },            // tool-free judge; scored as recorded step
      generate: async (c, i, critique) =>
        c.step("draft", () => draftBrief(i, critique)), // critique undefined on first pass
      maxIterations: 4,
      budgetCapMinorUnits: 600,
    }, input);
  },
});
```

### 6.5 Critique lineage retention (normative)

Every iteration stores, via `ctx.artifacts`: the draft artifact, the
evaluation record `{ scores, critique, evaluatorKind, iteration }`, and a
`parentRef` link to the previous iteration. The final result (success or
cap-exhaustion) returns `lineage: [{ iteration, draftRef, scores, critiqueRef }]`
in recorded order. Lineage artifacts survive `continueAsNew` (artifacts
are content-addressed, §2) and are listed in the run's console timeline.
A revision that scores *worse* is retained too — the loop always feeds the
**latest** critique to the generator, but never deletes a worse draft;
`acceptBestOnExhaustion:true` may select the best-scoring recorded draft
and must label the result with its iteration number.

### 6.6 Durability notes (what replays)

Generator and evaluator are steps; on replay, completed iterations return
recorded drafts/scores and the loop resumes at the first unrecorded
iteration. The LLM evaluator's recorded result means a judge is never
silently re-rolled after a crash (a re-roll could both change the verdict
and double-charge; replay-returning avoids both).

### 6.7 Failure semantics

| Condition | Semantics |
|---|---|
| Threshold met | Success; result = meeting draft + full lineage. |
| `maxIterations` exhausted, best < threshold | `QualityThresholdNotMetError` carrying best scores + lineage, **unless** `acceptBestOnExhaustion:true`, in which case result is labelled `acceptedBelowThreshold:true` with the best iteration identified. Never an unlabelled near-miss. |
| Budget exhausted mid-loop | `BudgetExceededError` before the next generate/evaluate call; lineage so far retained and attached. |
| Evaluator throws / returns malformed scores | Evaluator step retry policy applies; persistent failure fails the run with the last draft preserved as an artifact (critique: "unevaluable"), not silently accepted. |
| Deterministic evaluator throws | Same as above — determinism makes this a bug signal, surfaced loudly in tests. |

### 6.8 Test sketch

```ts
test("evaluatorOptimizer: stops at threshold, retains failed first draft in lineage", async () => {
  const h = createTestRun(briefAgent, {
    evaluator: fakeEvaluator([{ grounded: 0.4 }, { grounded: 0.9 }]), // deterministic stub (tests only)
  });
  const out = await h.run({ topic: "Q3 plan", sources: [] });
  expect(out.lineage).toHaveLength(2);
  expect(out.lineage[0].scores.grounded).toBe(0.4);   // worse draft retained, not deleted
  expect(out.acceptedIteration).toBe(1);
});
```

Plus: cap-exhaustion labelled/unlabelled variants, budget stop, judge
tool-free assertion (evaluator step records zero tool calls).

---

## 7. Pattern 5 — `patterns.supervisor` / `patterns.handoff` + `ctx.callAgent`

### 7.1 Intent

A supervisor agent that delegates to specialist child agents — its own
published children or other publishers' — with hard attenuation: a child
can never exceed the scopes or budget its parent delegates, and can never
loosen an approval the parent required.

### 7.2 When to use / when not

- **Use** when the work decomposes into specialist roles with different
  tools/models, or when composing another publisher's published agent as a
  component (§7.4).
- **Do not use** for same-publisher simple sequencing (`graph` sub-agent
  nodes, §4, are enough), or to launder approvals: routing a mutating
  action through a child to avoid a parent approval prompt is prevented
  host-side (§7.3) and is a review-blocking anti-pattern (§10 AP-6).

### 7.3 Attenuation (normative)

Effective child capabilities are an **intersection**, computed host-side:

```
effectiveScopes  = parentGranted ∩ requestedScopes ∩ childManifestScopes
effectiveBudget  = min(requestedSubBudget, parentRemaining at call time)
effectiveApproval = strictest(parentPolicy(tool), requestedPolicy(tool), childPolicy(tool))
```

`OPEN-09-09` (policy-composition order) fixes only the "strictest wins"
rule here; the exact composition table for `auto/approve/deny` belongs to
06. Worked delegation examples:

| Child (role ascription is parent-local) | Delegated scopes | Sub-budget (minor units) | Approval posture |
|---|---|---|---|
| Researcher | `web.search`, `web.fetch` **only** (no write tools exist in its grant) | 150 | Read-only → auto under parent policy; anything else is outside the intersection and denied before execution. |
| Coder | `repo.read` (+ model), **no** `repo.write` | 400 | Reads auto; a `repo.write` attempt is not in scope → denied, not prompted. |
| Publisher | `repo.read`, `pr.create` | 100 | `pr.create` is `mutating` → **approval required** (parent policy), even if the child publisher's own default is auto. |

A child attempting a scope outside the intersection gets a recorded
policy denial (gateway audit event), never a prompt escalated to the user
as if the parent had asked.

### 7.4 Cross-publisher composition

`ctx.callAgent` accepts a reference `agentId@range` where `agentId` is the
canonical publisher/agent id and `range` is a semver range
(`OPEN-09-09`: range dialect — npm-style vs Cargo-style — decided in 05;
examples use npm-style `^2.0.0`).

Resolution, host-side, in order (the SDK-visible surface ends at the call;
resolution itself is not publisher code):

1. **Resolve:** highest *published* version satisfying the range.
   Unpublished/draft/suspended versions are invisible (README trust
   boundaries). No match → `AgentVersionNotFoundError` before any spend.
2. **Composability gate:** the resolved version's manifest must declare
   `composable: true`. Absent/false → `AgentNotComposableError`. This is a
   publisher opt-in per published version; it cannot be set by the caller.
3. **Schema-match negotiation:** caller's declared expected input/output
   schemas are compared with the child's published schemas. Exact schema
   hash match, or the compatibility rule of `OPEN-09-09` once decided;
   mismatch → `SchemaMismatchError` before spend. **No silent coercion,
   truncation, or field-dropping fallback.**
4. **Attenuation & escrow:** §7.3 intersection computed; sub-budget amount
   is reserved from the parent's ledger hold in minor units.
5. **Execute** as a child run (`run.source` inherited; parent/child run ids
   linked). Input passed to the child is exactly the caller's `input`
   mapped through the matched schema — never the parent's memory,
   artifacts listing, or transcript wholesale (tenant/tool isolation).
6. **Settle & revenue-split hook (host-side only):** on child completion,
   the host settles the sub-budget hold and records the ledger
   revenue-split between parent and child publishers per ADR-0009
   governed accounts. **SDK-visible surface is limited to:** (a) the
   child run record (`childRunId`, publisher id, settled minor units) in
   the parent's recorded step result, and (b) an optional narration
   callback `onChildRunSettled({ childRunId, agentId, settledMinorUnits })`
   which receives no split percentages, rates, or account ids. Percentages
   and accounts are host/ledger data, never SDK data.

### 7.5 Config surface and skeletons

```ts
interface SupervisorOptions {
  specialists: readonly {
    as: string;                       // parent-local role name used in handoff narration
    agent: string;                    // AgentRef "publisher/agent@^range" or own child id
    scopes: readonly string[];        // requested; intersected host-side (§7.3)
    budgetCapMinorUnits: number;      // sub-budget escrow; must be > 0
    approvalPolicy?: ApprovalPolicy;  // may only tighten the parent's
  }[];
  budgetCapMinorUnits: number;        // supervisor's own cap (its model + delegations)
  maxHandoffs?: number;               // default 8; handoff loop cap
  passToChild?: (state) => { /* which fields of shared state cross the boundary: artifact refs + schema fields only */ };
}
```

TypeScript (supervisor with two attenuated sub-agents — also rung 4, §9):

```ts
export const leadAgent = defineAgent({
  id: "acme/lead", version: "1.0.0",
  async run(ctx, input) {
    const prior = await ctx.callAgent("acme/researcher@^1.0.0", input, {
      scopes: ["web.search", "web.fetch"], budgetCapMinorUnits: 150 });
    const draft = await ctx.callAgent("acme/coder@^3.1.0",
      { findings: prior.findingsRef }, {
      scopes: ["repo.read"], budgetCapMinorUnits: 400 });
    return { priorRef: prior.findingsRef, draftRef: draft.draftRef };
  },
});
```

`patterns.supervisor` wraps the same calls with model-driven handoff
routing (the supervisor model's recorded `handoff` tool call selects the
next specialist from `specialists[]`); `patterns.handoff` is the
single-transfer variant (control passes once, supervisor does not resume).
Both are sugar over `ctx.callAgent` + `ctx.step` and inherit §7.3/§7.4
unchanged. `OPEN-09-09`: whether `handoff` (non-resuming) is a distinct
pattern export or a `supervisor` option.

Python variant (idiom differs: `await` calls, snake_case options,
specialists as dicts):

```python
from agentstore_agent import define_agent, patterns

@define_agent(id="acme/lead-py", version="1.0.0")
async def lead_agent(ctx, input):
    prior = await ctx.call_agent(
        "acme/researcher@^1.0.0", input,
        scopes=["web.search", "web.fetch"], budget_cap_minor_units=150)
    draft = await ctx.call_agent(
        "acme/coder@^3.1.0", {"findings_ref": prior["findings_ref"]},
        scopes=["repo.read"], budget_cap_minor_units=400)
    return {"prior_ref": prior["findings_ref"], "draft_ref": draft["draft_ref"]}
```

Note the invariant both spellings share: sub-budgets are escrowed before
the call, scopes intersect host-side, and only schema fields/artifact refs
cross — Python dicts do not smuggle parent state into the child.

### 7.6 Durability notes (what replays)

Each `ctx.callAgent` is a recorded step whose result includes the child
run id and settled amount. On parent replay, a completed child call
returns its recorded result — the child is **not** re-run (re-running
would double-spend against the escrow and double-apply effects). If the
parent crashes *during* a child call, replay reconciles by child run id:
a child run that completed host-side is adopted by id; a child run that
never started is re-issued once. Supervisor handoff decisions are recorded
steps (`supervisor.handoff:<seq>`), so routing replays identically.

### 7.7 Failure semantics

| Failure | Semantics |
|---|---|
| Child run fails | Recorded child failure propagates as a typed `ChildRunFailedError` (child run id + code). Supervisor may catch it as data **only** via explicit policy (`onChildFailure:"collect"`); default is propagate-and-fail. No silent retry of a failed child (its effects may be partially applied — §1 posture). |
| Schema mismatch / not composable / version not found | Pre-spend typed errors (§7.4 steps 1–3); zero ledger movement. |
| Sub-budget exhausted mid-child | Child run ends `BudgetExceededError`; parent sees the same typed error with settled amount; parent hold released for the unspent remainder. |
| Approval denied inside child | Child policy decides observation-vs-fail (its own recorded semantics); parent cannot override a denial into an approval. |
| Handoff loop (`maxHandoffs`) | `HandoffLimitError`; full delegation narration retained for review. |

### 7.8 Test sketch

```ts
test("supervisor: child scopes intersect parent grant; repo.write never reaches child", async () => {
  const h = createTestRun(leadAgent, {
    children: { "acme/coder@^3.1.0": fakeChild({ attempts: ["repo.write"] }) },
    grants: ["web.search", "repo.read"],       // parent grant lacks repo.write
  });
  await expect(h.run({ q: "?" })).rejects.toThrow("ChildRunFailedError");
  expect(h.gatewayDenials()).toContainEqual(expect.objectContaining({ tool: "repo.write", reason: "scope_intersection" }));
});
```

Plus: not-composable gate, schema-mismatch pre-spend (assert zero holds),
sub-budget escrow arithmetic (parent charged exactly settled amount),
cross-publisher child run id linkage in narration.

---

## 8. Layer 3 templates (§9.2)

Templates are **named compositions** of §3–§7 patterns with sane defaults.
A template is a function returning a `defineAgent` definition; using one
must be exactly equivalent — in durability, budget, and approval terms —
to hand-composing the same patterns. `OPEN-09-11`: template import path
(`@agentstore/agent/templates` assumed) and final default budgets/models
(tuned against flagships, M8). Amounts below are USD minor units at the
ledger boundary. Every invocation example is ≤20 lines.

### 8.1 `createResearchAgent` — read-only investigation → cited report

- **Composes:** `toolLoop` (§3) over web/docs tools; optional
  `evaluatorOptimizer` groundedness pass (§6) when `judge: true`.
- **Knobs:** `tools` (default `["web.search","web.fetch"]`),
  `maxTurns` (12), `budgetCapMinorUnits` (300), `judge` (false),
  `sources` (allowlist domains, optional).
- **Default posture:** all tools `read_only` → auto-approve; no mutating
  tool can be added without moving the template's approval policy to the
  `toolLoop` default (mutating/high → approve). Output schema pins
  `{ answer, citations[] }`.

```ts
import { createResearchAgent } from "@agentstore/agent/templates";

export const researcher = createResearchAgent({
  id: "acme/research", version: "1.0.0",
  budgetCapMinorUnits: 300,
  maxTurns: 12,
  judge: true,
  sources: ["docs.example.com", "*.example.org"],
});
```

### 8.2 `createRepoEngineerAgent` — investigate, patch, (approve) open PR

- **Composes:** `toolLoop` for investigation; `graph` (§4) for the
  read→propose→approve→publish phases so the approval is a visible HITL
  node; `ctx.callAgent` optional for a publisher child.
- **Knobs:** `repo` (required), `budgetCapMinorUnits` (1500),
  `allowWrite` (false — investigation only), `prApproval` (`"required"`
  default), `maxFixIterations` (2, the graph back-edge cap).
- **Default posture:** `repo.read` auto; **any** write/`pr.create`
  requires HITL approval; with `allowWrite:false` the write tools are not
  in the grant at all (denied, not prompted).

```ts
import { createRepoEngineerAgent } from "@agentstore/agent/templates";

export const engineer = createRepoEngineerAgent({
  id: "acme/engineer", version: "2.3.0",
  repo: "acme/widgets",
  allowWrite: true,                 // pr.create still approval-gated by default
  prApproval: "required",
  budgetCapMinorUnits: 1500,
  maxFixIterations: 2,
});
```

### 8.3 `createTriageAgent` — classify incoming items, propose actions

- **Composes:** single `toolLoop` turn budget over read tools, then one
  `ctx.approval.request` batch for proposed mutating actions; or standing
  `mapReduce` (§5) when fed a collection.
- **Knobs:** `labels` (taxonomy), `budgetCapMinorUnits` (100),
  `autoApply` (subset of label actions allowed without approval; default
  empty — everything mutating is proposed, not applied),
  `batch` (true → `mapReduce` over the input collection).
- **Default posture:** classification is read-only/auto; applying labels,
  assignments, or closures is `mutating` → approval unless explicitly in
  `autoApply` by the *installing user*, never by the template silently.

```ts
import { createTriageAgent } from "@agentstore/agent/templates";

export const triage = createTriageAgent({
  id: "acme/triage", version: "0.8.0",
  labels: ["bug", "docs", "question", "spam"],
  batch: true,
  autoApply: ["label:docs"],        // user-visible choice; all other actions proposed
  budgetCapMinorUnits: 100,
});
```

### 8.4 `createPipelineAgent` — scheduled/triggered multi-step pipeline with recovery

- **Composes:** `graph` (§4) phases + `ctx.saga` compensations for
  irreversible stages + `ctx.sleep`/`ctx.waitForSignal` for stage gates.
- **Knobs:** `stages` (ordered step/sub-agent nodes), `budgetCapMinorUnits`
  (5000), `approvalGates` (stage names requiring HITL; deploy/promote
  stages gated by default), `onStageFailure` (`"compensate"` default |
  `"pause"`).
- **Default posture:** read/validate stages auto; publish/deploy/promote
  stages approval-gated; a failed irreversible stage triggers recorded
  compensations in reverse order, and the run narrates each compensation.

```ts
import { createPipelineAgent } from "@agentstore/agent/templates";

export const pipeline = createPipelineAgent({
  id: "acme/nightly-etl", version: "1.4.0",
  budgetCapMinorUnits: 5000,
  stages: ["extract", "validate", "transform", "load", "notify"],
  approvalGates: ["load"],
  onStageFailure: "compensate",
});
```

### 8.5 Hybrid mode — Studio IR agent + typed code hooks

**Shape.** A Studio-authored agent is declarative data (nodes/edges/state
schema — the §4 `graph` surface as IR, cf. platform declarative kind §0)
loaded into a `code`-kind agent, with publisher code attached only at
typed hook points. The IR alone is a valid agent; hooks are additive.

**What stays visual (IR data):** node graph and edges, router conditions
(data form), HITL prompt text, template knobs (§8.1–§8.4), tool grants,
budget caps. Everything a reviewer must be able to read without reading
code lives here.

**What must be code (hooks):**

| Hook | Contract |
|---|---|
| `onBeforeNode(nodeId, hookCtx)` | Runs as recorded step `hook:<nodeId>:before`. May return `allow`, `deny` (node fails with `HookDeniedError`, reason narrated), or a state patch within the state schema. May not route, may not perform unrecorded I/O (§10 linter), time-bounded like any step. Receives read-only state snapshot + node id + recorded `ctx.now()`. |
| Custom step implementation | Replaces a node's body. Signature identical to a `graph` `step` node (`(ctx, state) → patch`). The graph, edges, and console rendering are unchanged — Dev Console shows the node as a normal node with a `custom` badge in the step name. |
| Guardrails | Pure predicates `(state, nodeInput) → verdict` composed from the deterministic-evaluator shape (§6.3). Evaluated inside the `onBeforeNode` step (or as their own recorded steps) so verdicts replay. A guardrail library must be side-effect-free; the linter enforces no I/O imports in guardrail modules (§10). |

```ts
// Studio IR exported to code; hooks keyed by stable node ids from the IR.
export const hybrid = defineAgent({
  id: "acme/hybrid", version: "1.0.0",
  async run(ctx, input) {
    return patterns.graph(ctx, graphFromIR(studioIR /* rev 41 */), {
      hooks: {
        onBeforeNode: (nodeId, hc) => nodeId === "publish" && !hc.state.approved
          ? { deny: "publish requires approval node first" } : { allow: true },
        customSteps: { enrich: async (c, s) => ({ enriched: await enrichStep(c, s) }) },
        guardrails: [budgetGuardrail, piiGuardrail],
      },
    }, input);
  },
});
```

**Eject-to-code round trip (expectation; normative text in prompt §19.1,
versioning rules in 08).** `OPEN-09-12`:

1. Studio **eject** generates a code file (TS/Python) whose IR is embedded
   as data with a generation header (`generated from Studio IR rev N —
   edits here make this file the source of truth`).
2. After eject, **code is canonical**: re-import into Studio is
   best-effort (graph structure and knobs round-trip; hook bodies and
   arbitrary custom-step code come back as opaque `custom` nodes, never
   silently dropped or rewritten). A re-import that loses a hook must
   say so explicitly in Studio — silent loss is a correctness bug.
3. Node ids are stable across eject/re-import (they are the hook keys and
   the console's graph keys); renaming a node in either surface renames
   it everywhere via the IR rev counter.
4. Ejecting does not change the agent's published identity: the generated
   code must still pass the same manifest/schema validation; a published
   version remains immutable (README invariant) — eject produces a *new
   draft version*, never an in-place edit.

---

## 9. Ambition rungs (§4) — mapping and mini-blueprints

`OPEN-09-14`: rung wording below follows the order the build prompt gives
the five worked examples; reconcile names with `docs/sdk/00-vision.md` §4
when it lands. Rungs are cumulative: each rung may use every lower rung's
patterns.

| Rung | Shape | Patterns / templates that serve it | Durable waits allowed |
|---|---|---|---|
| R1 — single-turn | One model call (+ maybe read tools inline), structured output, done | `toolLoop` with `maxTurns:1`; `createResearchAgent` (judge off) | None beyond the run |
| R2 — tool-using, approval-gated workflow | Multi-turn tools + HITL + compensations | `toolLoop`, `graph` (HITL nodes), saga; `createRepoEngineerAgent`, `createTriageAgent` | Approval waits |
| R3 — long-running | Sleeps, signals, `continueAsNew` generations | `graph`, `evaluatorOptimizer` over long horizons; `createPipelineAgent` | `ctx.sleep`, `ctx.waitForSignal`, `continueAsNew` |
| R4 — multi-agent | Supervisor over attenuated specialists, incl. cross-publisher | `supervisor`/`handoff`, `ctx.callAgent`; all templates as children | Child-run waits |
| R5 — daemon | Event-driven, keyed concurrency, CAS memory, effectively never-ending | R3+R4 composition; `createPipelineAgent` in triggered mode | Signals/webhooks, memory CAS loops (§9.5) |

### 9.1 Rung 1 — single-turn structured extraction

One recorded model call with a JSON-Schema output; no tools, no loop, no
waits. Failure = the call fails, nothing partial to explain.
Key calls: `ctx.model.generate({ schema })` once, inside the run's single
step. Budget: one call's worth, held and settled at run end.

### 9.2 Rung 2 — approval-gated workflow with saga

Prose: the agent drafts a change (tools read-only), asks approval before
the mutating step, and records a compensation for every irreversible
action so a later failure unwinds in reverse order. Approval denial stops
the saga before the mutating step — nothing to compensate. Crash after
the mutating step replays the recorded compensation list, it does not
re-execute the mutation (idempotency keys, §1).
Key calls: `graph` with an `hitl` node; `ctx.saga.step(name, fn, compensate)`
per irreversible stage; `ctx.approval.request` inside the HITL node.

### 9.3 Rung 3 — long-running sleep/signal agent with `continueAsNew`

Prose: the agent waits for an external signal (e.g. a payment webhook or a
scheduled `ctx.sleep`), does a bounded batch of work, then rotates history
with `continueAsNew(summaryState)` so the event history stays small while
run identity, budget hold, and artifact refs persist. The summary state is
the typed graph state (§4) or an explicit schema — never a transcript dump.
Key calls: `ctx.waitForSignal("payment.received", schema)`, `ctx.sleep`,
`ctx.continueAsNew({ phase, artifactRefs, counters })`, per-generation
budget re-check via `ctx.budget.remaining()`.

### 9.4 Rung 4 — supervisor with 2 attenuated sub-agents

Prose: as §7.5 — a researcher child with `web.*` read scopes only
(150 minor units) and a coder child with `repo.read` only (400), called
sequentially by the parent with schema-matched inputs. Neither child can
write, spend beyond its escrow, or widen its own approval policy; the
parent's narration links both child run ids.
Key calls: `ctx.callAgent("acme/researcher@^1.0.0", …, { scopes, budgetCapMinorUnits })`,
then `ctx.callAgent("acme/coder@^3.1.0", …, { scopes: ["repo.read"] })`.

### 9.5 Rung 5 — webhook daemon with keyed concurrency + CAS memory

Prose: signals arrive continuously; the daemon processes them under a
per-key lane (one in-flight run-generation per `key`, e.g. per workspace
or per ticket id) so the same entity is never processed concurrently by
itself, while different keys proceed in parallel up to a host bound.
Shared daemon state lives in `ctx.memory` and is updated with
compare-and-swap: read version, compute, CAS-write; on CAS conflict the
generation re-reads and recomputes rather than overwriting — lost updates
are impossible, stale-overwrite bugs become explicit retries. Each
generation ends with `continueAsNew` carrying only the CAS snapshot refs
and counters.
Key calls: `ctx.waitForSignal("webhook.received", schema)`,
`ctx.memory.cas(key, expectedVersion, nextValue)` in a bounded retry loop,
`patterns.graph` per key-lane with `ctx.continueAsNew` per generation.
`OPEN-09-09` (cont.): keyed-concurrency lane semantics (queue vs drop vs
coalesce under contention) belong to 04; this cookbook requires only that
the lane discipline is a Layer-1 host property, not daemon code.

---

## 10. Anti-patterns and their detection

Each anti-pattern breaks the determinism contract (04) or the budget rule
(§1). Detection cross-refs: linters are specified in 06
(`@agentstore/lint-ts` / `agentstore-lint-py`); runtime/conformance
detection in 07 (replay-divergence, virtual-time, crash-fuzz suites).
Rule ids below are provisional (`OPEN-09-13` naming belongs to 06).

| # | Anti-pattern | Why it breaks things | Linter (06) | Runtime/test detection (07) |
|---|---|---|---|---|
| AP-1 | **Nondeterministic branching in orchestration:** `Date.now()`/`new Date()`/`Math.random()`/direct `fetch` used to choose branches, keys, or timings outside a recorded step | Replay takes a different path than history recorded → divergence, double effects, or lost progress after crash | `agentstore/no-unrecorded-nondeterminism`: bans `Date.now`, `Math.random`, `new Date()` (no-arg), `crypto.randomUUID` in agent code; allows `ctx.now()/random()/uuid()`; same rules in Ruff plugin for Python | Replay-divergence detector: run recorded history twice under virtual time, diff decision sequences; crash-fuzz kills runs at every step boundary and asserts identical convergent outcomes |
| AP-2 | **Iteration-order dependence:** branching on `Object.keys`/dict/Set/Map iteration order inherited from unordered sources (tool results, artifact listings, JSON parsed from the wire) | TS/Python and even two TS runs can iterate differently → different chunk plans, merges, or approvals | `agentstore/no-order-dependent-iteration` (heuristic + review): flag iteration feeding control flow without an explicit sort; canonical-sort helper offered (`sortByCanonicalKey`) | Property tests: permute recorded tool-result/artifact order, assert identical run outcomes (§5 chunking rules are the pattern-level fix) |
| AP-3 | **Unrecorded fetch / I/O in orchestration code:** raw `fetch`, fs, sockets, or SDK calls from publisher code outside `ctx.step`/`ctx.tools.call` | Effects and results invisible to replay, metering, policy, and console; bypasses gateway order (policy→approval→execute→audit) | `agentstore/no-unrecorded-io`: bans network/fs imports in agent entrypoints except allowlisted pure modules; sandbox egress proxy is the backstop | Gateway architecture test (platform R-097 pattern): no direct tool import path exists; egress attempts without a grant denied and audited |
| AP-4 | **Non-idempotent tool in an auto-retry step:** step retry policy (or `mapReduce` `retry_failed`, §5) applied to a mutating tool call without an idempotency key | Retry after ambiguous failure double-applies the effect (charge, send, create) — violates the §1 posture that retries must be safe | `agentstore/no-retry-without-idempotency`: retry options on a step whose body calls a `mutating`/`high` tool require `idempotencyKey` derivation or a tool manifest declaring idempotency support | Fault-injection tests: kill between gateway execution and step-result recording; assert single visible effect when key honoured, typed ambiguity error otherwise |
| AP-5 | **Unbounded loop without `budgetCap`:** `toolLoop`/`graph` back-edge/`evaluatorOptimizer` without `maxTurns`/`maxIterations`/`budgetCapMinorUnits` | Runaway spend (denial of wallet) and non-termination; also unreviewable | `agentstore/require-bounds`: pattern config validation at definition time — the three patterns *require* the caps in their TS/Python types (§3.3, §4.3, §6.3), so this is partly structural; linter catches cap-spoofing (`maxTurns: Infinity`, `budgetCapMinorUnits: 0` sentinel misuse) | Definition-time rejection tests; host hold expiry as last backstop (run state machine `expired`) |
| AP-6 | **Approval-shopping via child agents:** routing a mutating action through `ctx.callAgent` or a template knob so it executes under a laxer policy than the parent's | Defeats HITL; the user approved agent A, agent B acted | `agentstore/no-approval-shopping` (review rule): flag `callAgent` delegations whose scope set includes mutating tools absent a parent approval policy entry | §7.3 intersection tests: child effective approval asserted `strictest-wins` for every delegated mutating tool (07 security suite) |
| AP-7 | **Self-judging evaluator with tools:** LLM evaluator (§6) given tool access, or judging a draft it can silently edit | Judge manipulation; scores no longer evidence | `agentstore/evaluator-tool-free` (pattern-level: §6.3 has no tool slot by construction; linter catches custom evaluator closures capturing `ctx.tools`) | Test sketch §6.8 assertion: zero tool calls recorded during evaluator steps |

---

## 11. OPEN register (decisions this document does not make)

| ID | Question | Owner doc | Interim rule in this cookbook |
|---|---|---|---|
| OPEN-09-01 | Exact §8.2 Layer-1 namespace/primitive names | 05 | Table §2 names are assumed; rename atomically when 05 freezes. |
| OPEN-09-02 | `reactLoop` vs `toolLoop`: one export + alias, or two patterns? | 05 API snapshot | One pattern (§3), `toolLoop` written, alias behaviour TBD. |
| OPEN-09-03 | Budget config shape; saga primitive name/shape (`ctx.saga.step`); where model pinning lives | 05 | `budgetCapMinorUnits: number` everywhere; saga sketched §9.2. |
| OPEN-09-04 | Approval primitive name (`ctx.approval.request` vs `ctx.waitForApproval`) and declarative-vs-function policy DSL | 05 (+06) | Function policy canonical (§3.3); declarative sugar noted. |
| OPEN-09-05 | Graph state merge semantics (patch vs replace per key; conflict handling) | 05 | Patch-object return (§4); schema-validated per node (§4.8). |
| OPEN-09-06 | Live graph rendering transport (S-UI event names for `onGraphEvent`) | 05/13 (S-UI) | Narration-only hook (§4.5); consoles render recorded transitions. |
| OPEN-09-07 | `ctx.parallel` as Layer-1 primitive vs pattern-internal concurrency; chunk-strategy catalog completeness | 05/04 | `ctx.parallel` assumed; retried `custom` chunk functions recorded (§5.3). |
| OPEN-09-08 | Evaluator rubric scale, weighted-threshold semantics, deterministic-evaluator signature | 05 | `[0,1]` weighted scale (§6.3); signature shown in §6.3. |
| OPEN-09-09 | `handoff` as distinct export; semver-range dialect; schema-match compatibility rule; approval-composition table; keyed-lane contention semantics; revenue-split rates | 05 / 06 / 04 / host ledger (ADR-0009) | Strictest-wins (§7.3); exact-or-typed-mismatch (§7.4); split is host-side (§7.4 step 6). |
| OPEN-09-10 | — (merged into OPEN-09-09) | — | — |
| OPEN-09-11 | Template import paths; default budgets/models/thresholds | 05 snapshot; M8 flagships | `@agentstore/agent/templates`; defaults §8 labelled illustrative. |
| OPEN-09-12 | Hybrid hook signatures; eject round-trip fidelity rules (§19.1) | 08 | Sketch §8.5; no-silent-loss rule stated. |
| OPEN-09-13 | Linter rule ids and Python snake_case mapping executed by lint packages | 06 | Provisional ids (§10); Python snake_case spellings (§4.6, §7.5). |
| OPEN-09-14 | Rung definitions/names | 00-vision §4 | Cumulative ladder §9 following prompt order. |
| OPEN-09-15 | `@agentstore/test` harness API names (`createTestRun`, `fakeModel`, …) | 07 | Names in test sketches are provisional. |

## 12. Pattern-implementer conformance checklist (for M6)

A Layer 2/3 implementation conforms to this cookbook only if **all** hold:

- [ ] Every effectful action in every pattern flows through a §2 Layer-1
      primitive; no pattern module performs I/O, reads wall-clock time, or
      meters spend itself (grep/architecture test, §10 AP-1/AP-3).
- [ ] Each pattern's blueprint above can name its primitives, and replay /
      budget / narration behaviour matches the inheritance proof (§2.1).
- [ ] Caps are structurally required (`maxTurns`, `budgetCapMinorUnits`,
      `maxIterations`/`maxSteps`, `maxHandoffs`) — omission is a type error,
      not a default (AP-5).
- [ ] Partial/failure outcomes are typed and labelled; no pattern returns
      unlabelled partial success (§5.6, §6.7).
- [ ] Every pattern ships the §3–§7 test sketches (adapted to final 05/07
      names) in both TS and Python where the SDK exists, plus a crash-replay
      case from the 07 harness.
- [ ] OPEN items touched by the implementation are resolved in their owner
      doc first and this cookbook's §11 row updated in the same change.

*End of 09-patterns-cookbook.md.*
