/**
 * Corpus of Studio IR (`ir/1`) documents for interpreter tests.
 * Coverage: G1 model+tool chain; G2 branch; G3 bounded loop (+G3b
 * exhaustion); G4 parallel; G5 approval+input; G6 sleep+sub_agent+ui+
 * code_hook; G7 code_hook with no injected hook; G_ALL carries every one
 * of the 11 node kinds for eject tests.
 */
import type { AgentIr } from "@agentstore/arp-spec";

export const DIGEST_A = "a".repeat(64);
export const DIGEST_B = "b".repeat(64);
export const DIGEST_C = "c".repeat(64);

function makeGraph(id: string, nodes: AgentIr["nodes"], edges: AgentIr["edges"]): AgentIr {
  return { id, version: "ir/1", nodes, edges, stateSchema: { type: "object", properties: {} } };
}

/** G1: model -> tool chain. */
export const G1_MODEL_TOOL: AgentIr = makeGraph(
  "corpus/g1-model-tool",
  [
    { id: "gen", kind: "model", model: "fast", prompt: "Draft a reply" },
    { id: "fetch", kind: "tool", toolRef: { tool_id: "docs.fetch", tool_version: "1.0.0" } },
  ],
  [{ from: "gen", to: "fetch" }],
);

/** G2: branch on `count == 3`, positional true/false edges. */
export const G2_BRANCH: AgentIr = makeGraph(
  "corpus/g2-branch",
  [
    { id: "check", kind: "branch", condition: "count == 3" },
    { id: "yes", kind: "code_hook", hook_id: "set-yes" },
    { id: "no", kind: "code_hook", hook_id: "set-no" },
  ],
  [
    { from: "check", to: "yes" },
    { from: "check", to: "no" },
  ],
);

/** G3: bounded loop — loop head `guard`, body `inc` (code hook), exit to `done`. */
export const G3_LOOP: AgentIr = makeGraph(
  "corpus/g3-loop",
  [
    { id: "inc", kind: "code_hook", hook_id: "inc" },
    { id: "guard", kind: "loop", max_iterations: 3, condition: "count == 3" },
    { id: "done", kind: "code_hook", hook_id: "finish" },
  ],
  [
    { from: "inc", to: "guard" },
    { from: "guard", to: "inc" },
    { from: "guard", to: "done" },
  ],
);

/** G3b: loop with no exit edge and no exit condition — must exhaust. */
export const G3B_LOOP_EXHAUST: AgentIr = makeGraph(
  "corpus/g3b-loop-exhaust",
  [
    { id: "inc", kind: "code_hook", hook_id: "inc" },
    { id: "guard", kind: "loop", max_iterations: 2 },
  ],
  [
    { from: "inc", to: "guard" },
    { from: "guard", to: "inc" },
  ],
);

/** G4: parallel fan-out (tool branch + model branch) converging at `join`. */
export const G4_PARALLEL: AgentIr = makeGraph(
  "corpus/g4-parallel",
  [
    { id: "fork", kind: "parallel", branches: ["left", "right"] },
    { id: "left", kind: "tool", toolRef: { tool_id: "docs.left", tool_version: "1.0.0" } },
    { id: "right", kind: "model", prompt: "Say the word" },
    { id: "join", kind: "code_hook", hook_id: "joiner" },
  ],
  [
    { from: "fork", to: "left" },
    { from: "fork", to: "right" },
    { from: "left", to: "join" },
    { from: "right", to: "join" },
  ],
);

/** G5: approval gate, then structured input. */
export const G5_APPROVAL_INPUT: AgentIr = makeGraph(
  "corpus/g5-approval-input",
  [
    { id: "approve", kind: "approval", prompt: "Ship it?", actions: ["approve", "deny"] },
    {
      id: "form",
      kind: "input",
      prompt: "Who are you?",
      input_schema: {
        type: "object",
        properties: { name: { type: "string" }, age: { type: "integer" } },
        required: ["name"],
      },
    },
  ],
  [{ from: "approve", to: "form" }],
);

/** G6: durable sleep, sub-agent child, UI render, code hook. */
export const G6_SLEEP_CHILD_UI_HOOK: AgentIr = makeGraph(
  "corpus/g6-sleep-child-ui-hook",
  [
    { id: "wait", kind: "sleep", delay_ms: 60000 },
    {
      id: "child",
      kind: "sub_agent",
      agentRef: { agent_id: "com.example.child", agent_version: "1.0.0", content_digest: DIGEST_C },
    },
    { id: "show", kind: "ui", component: { type: "Markdown", text: "done" } },
    { id: "enrich", kind: "code_hook", hook_id: "enrich" },
  ],
  [
    { from: "wait", to: "child" },
    { from: "child", to: "show" },
    { from: "show", to: "enrich" },
  ],
);

/** G7: a single code_hook node (used with no injected hook). */
export const G7_CODE_HOOK_MISSING: AgentIr = makeGraph(
  "corpus/g7-code-hook-missing",
  [{ id: "only", kind: "code_hook", hook_id: "missing" }],
  [],
);

/** G_ALL: every one of the 11 IR node kinds (eject corpus). */
export const G_ALL_KINDS: AgentIr = makeGraph(
  "corpus/g-all-kinds",
  [
    { id: "m1", kind: "model", model: "balanced", prompt: "Draft" },
    { id: "t1", kind: "tool", toolRef: { tool_id: "docs.fetch", tool_version: "2.0.0", content_digest: DIGEST_A } },
    { id: "b1", kind: "branch", condition: 'mode == "fast" && ready == true' },
    { id: "l1", kind: "loop", max_iterations: 5, condition: "attempts == 5" },
    { id: "p1", kind: "parallel", branches: ["pb1", "pb2"] },
    { id: "pb1", kind: "model", prompt: "Left" },
    { id: "pb2", kind: "model", prompt: "Right" },
    { id: "a1", kind: "approval", prompt: "Proceed?", actions: ["approve", "deny", "edit"] },
    { id: "i1", kind: "input", prompt: "Details?", input_schema: { type: "object", properties: { note: { type: "string" } } } },
    { id: "s1", kind: "sleep", delay_ms: 1500 },
    {
      id: "sa1",
      kind: "sub_agent",
      agentRef: { agent_id: "com.example.kid", agent_version: "3.1.0", content_digest: DIGEST_B },
    },
    { id: "u1", kind: "ui", component: { type: "StatusBadge", label: "ok", tone: "success" } },
    { id: "ch1", kind: "code_hook", hook_id: "hook-one", sha256: DIGEST_A },
  ],
  [
    { from: "m1", to: "t1" },
    { from: "t1", to: "b1" },
    { from: "b1", to: "l1" },
    { from: "b1", to: "a1" },
    { from: "l1", to: "m1" },
    { from: "l1", to: "p1" },
    { from: "p1", to: "pb1" },
    { from: "p1", to: "pb2" },
    { from: "pb1", to: "a1" },
    { from: "pb2", to: "a1" },
    { from: "a1", to: "i1" },
    { from: "i1", to: "s1" },
    { from: "s1", to: "sa1" },
    { from: "sa1", to: "u1" },
    { from: "u1", to: "ch1" },
  ],
);
