# @agentstore/studio-interpreter

Dogfood Studio interpreter (SDK M6, S-127): an ordinary SDK agent that
executes Studio Agent IR documents (`ir/1`, `@agentstore/arp-spec`
`AgentIr`) as data, using **only Layer-1 primitives** from
`@agentstore/agent` — no privileged interpreter backdoor into the host.
Every node transition is a recorded `ctx.step("ir/<nodeId>", …)` step, so
an IR run transits SDK → ARP → host identically to a hand-written code
agent (02 §9.3 P4, 09 §8.5 hybrid mode).

## Dogfood status

- **Status:** M6 eject/interpreter v1. The interpreter executes the
  documented subset below against ScriptedHost (the arp-spec simulator,
  a labelled test double) in `test/corpus.test.ts`. It is **not** wired
  into production traffic: declarative cutover is gated on the parity
  suite vs the old executor (02 §9.3), which is future work.
- **Workspace wiring:** this package declares `workspace:*` deps on
  `@agentstore/agent` and `@agentstore/arp-spec`, but `agents/*` is not
  yet a `pnpm-workspace.yaml` glob (coordinator follow-up, outside this
  package's owned paths). Until then, verification uses junctions into
  the already-installed sibling packages plus the `apps/api` tool
  binaries (exact commands in the M6 build report).

## Programmatic API

```ts
import { createStudioInterpreter, ejectToCode } from "@agentstore/studio-interpreter";

const agent = createStudioInterpreter({
  codeHooks: {
    // keyed by node id (fallback: the node's IR hook_id)
    enrich: async (ctx, node, state) => ({ enriched: true }),
  },
  toolResolver: (toolId) => /* ToolRef | undefined */,
  maxNodeExecutions: 1000, // optional, default 1000
});
// agent.name === "com.agentstore.studio-interpreter"
```

Agent input (validated with Zod at the boundary; the graph is validated
against the arp-spec generated `AgentIrSchema`):

```ts
{ graph: AgentIr /* ir/1 */, input: unknown /* initial state */, hooks?: never }
```

`hooks` must be absent — hooks are programmatic only (see Hook contract).
A present `hooks` field fails schema validation.

## Supported subset (interpreter semantics, v1)

State is a `Record<string, unknown>` seeded from `input.input`
(record → shallow copy; null/undefined → `{}`; other → `{ value }`).
Each node returns a patch that is shallow-merged; the final state is the
agent output. State keys starting `$arp`/`__arp` are rejected
(`reserved_state_key`). Entry node: first declared node with no incoming
edges that is not a parallel branch root (pure-cycle fallback: first
`loop` node as loop head, else first non-branch node, else first node).
Step naming: a node's first execution is the recorded step
`ir/<nodeId>`; repeat executions (loop iterations) append a deterministic
`#<seq>` visit suffix so recorded-step fingerprints stay unique in a
live run (the SDK keys step.begin appends by name+parent fingerprint).

| IR node kind | Layer-1 execution | Patch merged into state |
|---|---|---|
| `model` | `ctx.model.generate({ tier, prompt })` in `ir/<id>` step | `{ [id]: text }` |
| `tool` | `ctx.tools.call(resolvedRef, { ...state })` | record → its fields; else `{ [id]: result }` |
| `branch` | condition eval (ir-cond v1) | `{ [id]: boolean }` |
| `loop` | route only (see routing) | `{ [id]: visitCount }` |
| `parallel` | `ctx.parallel(branches, …)` over branch regions | branch patches in declared order, plus `{ [id]: branchPatches }` |
| `approval` | `ctx.approval.request({ onDenied: "return", actions })` | `{ [id]: decision }` (+ edited fields when `edited`) |
| `input` | `ctx.input.request({ form })` | record → its fields; else `{ [id]: value }` |
| `sleep` | `ctx.sleep(delay_ms)` | `{ [id]: delay_ms }` |
| `sub_agent` | `ctx.spawnChild(agentRef, { ...state })` + `handle.await()` | record → its fields; else `{ [id]: output }` |
| `ui` | `ctx.ui.render(component)` (shape asserted first) | `{ [id]: component.type }` |
| `code_hook` | injected hook (see below) | hook's returned patch |

Routing rules (deterministic, declared edge order):

- **Edge conditions** (any node): if outgoing edges carry `condition`s,
  the first edge whose condition evaluates true wins; a single
  unconditional edge is the fallback; none → `graph_dead_end`.
- **Branch nodes** without edge conditions: positional — first edge is
  the true branch, second is the false branch.
- **Loop nodes**: positional — first edge is the body, second is the
  exit. The node `condition` is the exit predicate (schema: “exit
  predicate”), evaluated at the loop head. The body runs at most
  `max_iterations` times; reaching the bound with an exit edge takes
  the exit, without one it fails `quota_exceeded / ir_loop_exhausted`.
  A single-edge loop whose exit predicate fires ends the graph.
- **Parallel nodes**: each branch entry runs its reachable region
  (convergence nodes reachable from ≥2 branches are excluded and owned
  by the main walker) on a snapshot clone, concurrently via
  `ctx.parallel`. Branch patches merge in declared branch order; the
  walker continues at the first branch's successor.
- Multiple unconditional edges from a non-control node →
  `graph_ambiguous_edges`.
- A global `maxNodeExecutions` cap (default 1000) bounds total node
  executions (`ir_max_node_executions`).

Model tier mapping (`node.model` alias → SDK tier): exact SDK tier names
pass through; otherwise `deep…` → `deep-reasoning`, `reason…` →
`reasoning`, `fast`+`small` → `fast-small`, `fast…` → `fast`, anything
else (or absent) → `balanced`. `node.prompt` is used verbatim (no
templating in v1); absent prompt → a JSON state summary.

`input` node forms: `input_schema` is converted by a small
JSON-Schema→Zod subset converter (object properties of type
string/number/integer/boolean/array/object, string enums, `required`).
Anything else degrades to `z.unknown()` per property (documented
converter limits; full JSON Schema is not claimed).

Per-node IR `retry`/`timeouts` fields are **not** honoured as overrides
in v1 — host step profiles apply (recorded step timeouts are the host's).
`budgets` on the graph is likewise not enforced by the interpreter in v1
(host metering still applies to every effect).

## Condition grammar (ir-cond v1)

Safe mini-evaluator — no dynamic code execution, ever. Grammar:

```
expr     := orExpr
orExpr   := andExpr ( "||" andExpr )*
andExpr  := equality ( "&&" equality )*
equality := unary ( ("==" | "!=") unary )?        // not chainable
unary    := "!"* primary
primary  := "(" expr ")" | operand
operand  := path | literal
path     := ident ( "." ident )*                  // ident = [A-Za-z_][A-Za-z0-9_]*
literal  := string | number | true | false | null
string   := "..." | '...'  (escapes: \\ \' \" \n \t \r)
number   := "-"? digits ("." digits)? ([eE][+-]?digits)?
```

Semantics: paths resolve against state (missing → `undefined`);
`==`/`!=` are strict; bare operands/parenthesised expressions are
truthiness-tested. Conditions over 1000 chars, nesting over 50, calls,
indexing, arithmetic, relational operators, assignment, template
literals, and `__proto__`/`constructor`/`prototype` segments are all
rejected with `IrConditionError` (`invalid_argument / ir_condition`).

## Hook contract

- `codeHooks` is keyed by **node id**; lookup falls back to the node's
  IR `hook_id`. Signature:
  `(ctx, node, stateSnapshot) => Promise<partialStatePatch>`.
- The hook runs inside the node's recorded `ir/<id>` step (replays from
  history). It receives a shallow state **snapshot** — mutations to the
  snapshot do not leak; only the returned patch merges.
- The returned patch must be a plain record, else
  `invalid_argument / hook_output_not_patch`. Reserved keys are rejected.
- No hook injected for a `code_hook` node →
  `unsupported / code_hook_missing` (typed; the run fails, never skips).
- Hooks are programmatic only: they cannot be supplied through agent
  input (`hooks?: never`) and are not part of the IR document.

## Tool resolver contract

`toolResolver(toolId)` returns an SDK `ToolRef` (typically via
`defineToolRef`) or `undefined`. The interpreter calls it with the whole
current state as tool input; the ToolRef's input/output schemas validate
at the SDK boundary as usual. Unresolved (or no resolver) →
`unsupported / tool_unresolved`. The agent definition declares no tools
or children up front — pins are graph data, resolved per run.

## Eject limits (eject v1)

`ejectToCode(graph): string` generates a readable `defineAgent` skeleton:
generation header (graph id/version, edges), one recorded
`ctx.step("ir/<nodeId>", …)` per node in declared order, and conditions
preserved verbatim as comments. It is string generation only.

Recorded M6 limits:

- Control flow is **not** linearised: branch routing, loop bodies, and
  parallel convergence appear as comments/skeleton steps.
- `tool` and `code_hook` nodes are skeleton throws with wiring
  instructions (a ToolRef / hook must be attached by the publisher).
- `input` node forms are `z.looseObject({})` placeholders.
- Behaviour parity is claimed only for straight-line chains the
  publisher completes; the parity suite (02 §9.3) is future work.
- The generated file is a skeleton, not an embedded-IR round trip
  (09 §8.5 full round-trip fidelity is later work).

## Tests

Vitest corpus (≥6 IR documents, all 11 node kinds) executed against the
arp-spec `ScriptedHost` simulator (labelled test double) plus ir-cond
unit tests and eject assertions:

- `test/corpus.test.ts` — G1 model+tool, G2 branch (both directions),
  G3 bounded loop + G3b exhaustion, G4 parallel, G5 approval+input
  (approve and deny), G6 sleep+sub_agent+ui+code_hook, G7
  code_hook_missing; asserts outputs and recorded `ir/<id>` step paths.
- `test/condition.test.ts` — evaluator supported grammar + rejections.
- `test/eject.test.ts` — eject mirroring, determinism, no dynamic sinks.
- `test/schema.test.ts` — input schema (`hooks?: never`, strict graph).

Run (after workspace install): `pnpm --filter @agentstore/studio-interpreter test`
and `pnpm --filter @agentstore/studio-interpreter typecheck`.
