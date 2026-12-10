/**
 * M6 Layer-2 patterns + Layer-3 templates.
 *
 * Two labelled harnesses (m3/m5 style):
 * - Direct fake transport: a real `AgentContextImpl` over a fake
 *   in-test session that counts wires (model/tool/approval/artifact/
 *   budget/child calls) and serves deterministic queued responses.
 *   Recording is disabled in this harness (no `durable_replay`
 *   capability), so steps execute live; replay semantics of the
 *   underlying primitives are covered by the m3/m5 suites.
 * - ScriptedHost integration (arp-spec simulator) for the reactLoop
 *   model-text → tool-call mapping over real wires.
 * No fakes live in src/.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { canonicalBytes, sha256Hex } from "../../arp-spec/src/index.js";
import { ScriptedHost } from "../../arp-spec/src/simulator/index.js";
import type { ArpMessage } from "../../arp-spec/src/simulator/types.js";
import {
  AgentContextImpl,
  CycleDetectedError,
  EvaluatorThresholdNotMetError,
  GraphIterationLimitError,
  MaxTurnsExceededError,
  ReservedStateError,
  ToolFailedError,
  createInMemoryPair,
  createPipelineAgent,
  createResearchAgent,
  createRepoEngineerAgent,
  createTriageAgent,
  defineAgent,
  defineGraph,
  defineToolRef,
  patterns,
  runEvaluatorOptimizer,
  runGraph,
  runMapReduce,
  runReactLoop,
  runSupervisor,
  serve,
  type AgentDefinition,
  type AgentRef,
  type ArpMessageOut,
  type ByteTransport,
  type ToolRef,
  LengthPrefixedTransport,
} from "../src/index.js";

// ------------------------------------------------------------ direct fake transport (labelled)

interface CapturedCall {
  method: string;
  params: Record<string, unknown>;
  opts: Record<string, unknown> | undefined;
}

interface FakeSpec {
  modelTexts?: string[];
  modelResponder?: (params: Record<string, unknown>) => string;
  toolResults?: Record<string, unknown | ((args: unknown) => unknown)>;
  approvalDecisions?: Array<"approved" | "denied">;
  childOutputs?: Record<string, unknown>;
}

interface Fake {
  // `any` generic: template/pattern runs accept any ctx input shape in tests.
  ctx: AgentContextImpl<any>;
  calls: CapturedCall[];
  notifications: Array<{ method: string; params: Record<string, unknown> }>;
  artifacts: Array<{ content: string; filename?: string }>;
  childIdsByAgent: Map<string, string>;
}

function budgetSnapshot(): Record<string, unknown> {
  return { currency: "USD", total_minor: 100000, reserved_minor: 0, spent_minor: 0, reservations: [] };
}

function makeDirect(
  spec: FakeSpec = {},
  opts: { tiers?: readonly string[]; tools?: readonly ToolRef<unknown, unknown>[]; children?: readonly AgentRef[]; input?: unknown } = {},
): Fake {
  const calls: CapturedCall[] = [];
  const notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  const artifacts: Fake["artifacts"] = [];
  const childIdsByAgent = new Map<string, string>();
  const stepCounters = new Map<string, number>();
  let stepSeq = 0;
  let artifactSeq = 0;
  let transferSeq = 0;
  let reservationSeq = 0;
  let approvalSeq = 0;
  let childSeq = 0;
  const modelQueue = [...(spec.modelTexts ?? [])];
  const approvalQueue = [...(spec.approvalDecisions ?? [])];

  const request = async (method: string, params: Record<string, unknown>, ropts?: Record<string, unknown>): Promise<Record<string, unknown>> => {
    calls.push({ method, params, opts: ropts });
    switch (method) {
      case "step.begin": {
        const name = String(params["name"] ?? "");
        const parent = String(params["parent_step_path"] ?? "");
        const key = `${parent}\u0000${name}`;
        const counter = stepCounters.get(key) ?? 0;
        stepCounters.set(key, counter + 1);
        stepSeq += 1;
        const step_path = parent === "" ? `${name}#${counter}` : `${parent}/${name}#${counter}`;
        return { step_id: `step-${stepSeq}`, step_path };
      }
      case "step.end":
        return {};
      case "history.append":
        return {};
      case "saga.register":
        return { registration_id: `saga-${String(params["name"] ?? "x")}` };
      case "model.generate": {
        let text: string;
        if (spec.modelResponder !== undefined) {
          text = spec.modelResponder(params);
        } else {
          const next = modelQueue.shift();
          if (next === undefined) throw new Error(`fake model queue empty (messages=${JSON.stringify(params["messages"] ?? "").slice(0, 200)})`);
          text = next;
        }
        return { content: text, usage: { total_tokens: 3 } };
      }
      case "model.count_tokens":
        return { tokens: 10 };
      case "tool.call": {
        const toolId = String(params["tool_id"] ?? "");
        const handlers = spec.toolResults ?? {};
        if (!(toolId in handlers)) throw new ToolFailedError(`fake tool not configured: ${toolId}`);
        const handler = handlers[toolId];
        const result = typeof handler === "function" ? (handler as (a: unknown) => unknown)(params["args"]) : handler;
        return { result, labels: [] };
      }
      case "approval.request": {
        approvalSeq += 1;
        const decision = approvalQueue.shift() ?? "approved";
        return { approval_id: `ap-${approvalSeq}`, decision };
      }
      case "artifact.put": {
        const content = params["content"];
        artifactSeq += 1;
        if (typeof content === "string") {
          artifacts.push({ content, ...(typeof params["filename"] === "string" ? { filename: params["filename"] } : {}) });
          return { artifact_id: `art-${artifactSeq}`, sha256: sha256Hex(canonicalBytes(content)), bytes: canonicalBytes(content).length };
        }
        throw new Error(`fake artifact.put only handles string content (got ${typeof content})`);
      }
      case "artifact.list":
        return { items: [] };
      case "budget.query":
        return { budget_snapshot: budgetSnapshot() };
      case "budget.reserve": {
        reservationSeq += 1;
        return { reservation_id: `res-${reservationSeq}`, budget_snapshot: budgetSnapshot() };
      }
      case "budget.release":
        return { budget_snapshot: budgetSnapshot() };
      case "budget.split": {
        transferSeq += 1;
        return { transfer_id: `tr-${transferSeq}`, budget_snapshot: budgetSnapshot() };
      }
      case "run.spawn_child": {
        childSeq += 1;
        const agentId = String(params["agent_id"] ?? "unknown");
        const childRunId = `child-${agentId}-${childSeq}`;
        childIdsByAgent.set(agentId, childRunId);
        return { child_run_id: childRunId };
      }
      case "run.await":
        return { child_run_id: String(params["child_run_id"] ?? ""), status: "pending", wait_id: "wait-1" };
      case "agent.call": {
        const agentId = String(params["agent_id"] ?? "");
        const outputs = spec.childOutputs ?? {};
        return { output: outputs[agentId] ?? { echo: params["input"] ?? null }, labels: [] };
      }
      case "child.cancel":
        return { cancelled: true };
      default:
        throw new Error(`unexpected fake method ${method}`);
    }
  };

  const fakeSession = {
    runId: "run-direct",
    attempt: 1,
    request: (method: string, params: Record<string, unknown>, ropts?: Record<string, unknown>) => request(method, params, ropts),
    notify: async (method: string, params: Record<string, unknown>) => {
      notifications.push({ method, params });
    },
    registerProducer: () => undefined,
    sendStreamChunk: async () => undefined,
    endProducerStream: async () => undefined,
  };

  const ctx = new AgentContextImpl<Record<string, unknown>>({
    session: fakeSession as unknown as never,
    runContext: {
      run_id: "run-direct",
      agent_id: "com.example.direct",
      agent_version: "1.0.0",
      source: "developer_test",
      attempt: 1,
      chain_id: "run-direct",
      segment_seq: 0,
      execution_mode: "durable",
      granted_scopes: [],
      patched_set: [],
      budget_snapshot: { currency: "USD", total_minor: 100000, reserved_minor: 0, spent_minor: 0, reservations: [] },
    },
    input: (opts.input ?? {}) as Record<string, unknown>,
    tiers: opts.tiers !== undefined ? [...opts.tiers] : ["fast", "balanced"],
    tools: opts.tools !== undefined ? [...opts.tools] : [],
    ...(opts.children !== undefined ? { children: opts.children } : {}),
    grantedCapabilities: [],
    limits: {},
    abortController: new AbortController(),
    historyEvents: [],
    anchorSeedMs: Date.parse("2026-12-09T12:00:00.000Z"),
  });
  return { ctx: ctx as unknown as AgentContextImpl<any>, calls, notifications, artifacts, childIdsByAgent };
}

function wireMessages(fake: Fake, method: string): CapturedCall[] {
  return fake.calls.filter((c) => c.method === method);
}

async function waitForCond(cond: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const SearchTool = defineToolRef({
  name: "web.search",
  idempotency: "idempotent",
  input: z.object({ q: z.string() }),
  output: z.object({ hits: z.array(z.string()) }),
});
const WriteTool = defineToolRef({
  name: "repo.write",
  idempotency: "non_idempotent",
  input: z.object({ text: z.string() }),
  output: z.object({ ok: z.boolean() }),
});
const PrTool = defineToolRef({
  name: "pr.create",
  idempotency: "idempotent",
  input: z.object({ repo: z.string(), proposal: z.string() }),
  output: z.object({ url: z.string() }),
});
const ApplyTool = defineToolRef({
  name: "triage.apply",
  idempotency: "idempotent",
  input: z.object({ id: z.string(), label: z.string() }),
  output: z.object({ ok: z.boolean() }),
});
const PublishTool = defineToolRef({
  name: "pipeline.publish",
  idempotency: "idempotent",
  input: z.object({ stage: z.string(), previous: z.record(z.string(), z.string()) }),
  output: z.object({ ok: z.boolean() }),
});

const RESEARCHER_PIN: AgentRef = { agent_id: "com.example.researcher", agent_version: "1.0.0", content_digest: "a".repeat(64) };
const CODER_PIN: AgentRef = { agent_id: "com.example.coder", agent_version: "2.0.0", content_digest: "b".repeat(64) };

// ------------------------------------------------------------ reactLoop (direct)

describe("M6 reactLoop (direct fake)", () => {
  it("cycle detection: 3rd identical tool+args proposal throws CycleDetectedError before execution", async () => {
    const call = JSON.stringify({ tool_calls: [{ tool: "web.search", args: { q: "x" } }] });
    const fake = makeDirect({ modelTexts: [call, call, call], toolResults: { "web.search": { hits: [] } } }, { tools: [SearchTool] });
    await expect(
      runReactLoop(fake.ctx, { model: { tier: "balanced", prompt: "find x" }, tools: [SearchTool], maxTurns: 6 }),
    ).rejects.toBeInstanceOf(CycleDetectedError);
    expect(wireMessages(fake, "tool.call")).toHaveLength(2); // 3rd identical call never executed
    expect(wireMessages(fake, "model.generate")).toHaveLength(3);
  });

  it("approval policy gates mutating tool (denied → observation, never executed); read tool auto", async () => {
    const policyCalls: Array<[string, string]> = [];
    const fake = makeDirect(
      {
        modelTexts: [
          JSON.stringify({ tool_calls: [{ tool: "web.search", args: { q: "x" } }] }),
          JSON.stringify({ tool_calls: [{ tool: "repo.write", args: { text: "hi" } }] }),
          "final answer",
        ],
        toolResults: { "web.search": { hits: ["h"] }, "repo.write": { ok: true } },
        approvalDecisions: ["denied"],
      },
      { tools: [SearchTool, WriteTool] },
    );
    const result = await runReactLoop<string>(fake.ctx, {
      model: { tier: "balanced", prompt: "do it" },
      tools: [SearchTool, WriteTool],
      maxTurns: 4,
      approvalPolicy: (name, risk) => {
        policyCalls.push([name, risk]);
        return risk === "read_only" ? "auto" : "approve";
      },
    });
    expect(result.output).toBe("final answer");
    expect(result.turns).toBe(3);
    expect(result.toolCalls).toBe(1); // only the read executed
    expect(policyCalls).toEqual([
      ["web.search", "read_only"],
      ["repo.write", "high"],
    ]);
    const approvals = wireMessages(fake, "approval.request");
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.params["title"]).toContain("repo.write");
    const toolWires = wireMessages(fake, "tool.call");
    expect(toolWires).toHaveLength(1);
    expect(toolWires[0]?.params["tool_id"]).toBe("web.search");
    expect(result.calls.find((c) => c.tool === "repo.write")?.denied).toBe(true);
  });

  it("maxTurns exceeded throws MaxTurnsExceededError with partial output", async () => {
    const mk = (q: string): string => JSON.stringify({ tool_calls: [{ tool: "web.search", args: { q } }] });
    const fake = makeDirect(
      {
        modelTexts: [mk("a"), mk("b"), mk("c")],
        toolResults: { "web.search": (args: unknown) => ({ hits: [`hit-${(args as { q: string }).q}`] }) },
      },
      { tools: [SearchTool] },
    );
    await expect(runReactLoop(fake.ctx, { model: { tier: "balanced", prompt: "loop" }, tools: [SearchTool], maxTurns: 3 })).rejects.toBeInstanceOf(MaxTurnsExceededError);
    expect(wireMessages(fake, "tool.call")).toHaveLength(3);
    expect(wireMessages(fake, "model.generate")).toHaveLength(3);
  });

  it("consecutive tool errors exhaust with ToolLoopExhaustedError; compact hook runs as recorded step", async () => {
    const { ToolLoopExhaustedError } = await import("../src/index.js");
    const mk = (q: string): string => JSON.stringify({ tool_calls: [{ tool: "web.search", args: { q } }] });
    const fake = makeDirect(
      {
        modelTexts: [mk("a"), mk("b"), mk("c")],
        toolResults: {
          "web.search": () => {
            throw new ToolFailedError("search down");
          },
        },
      },
      { tools: [SearchTool] },
    );
    await expect(
      runReactLoop(fake.ctx, {
        model: { tier: "balanced", prompt: "loop" },
        tools: [SearchTool],
        maxTurns: 6,
        maxConsecutiveToolErrors: 3,
        compactEveryTurns: 2,
        compact: async (_ctx, msgs) => msgs.slice(-2),
      }),
    ).rejects.toBeInstanceOf(ToolLoopExhaustedError);
    expect(wireMessages(fake, "tool.call")).toHaveLength(3);
    const begins = wireMessages(fake, "step.begin");
    expect(begins.some((b) => String(b.params["name"]).startsWith("compact."))).toBe(true);
  });
});

// ------------------------------------------------------------ graph (direct)

const GraphState = z.object({ checks: z.string(), attempts: z.number(), approved: z.boolean(), done: z.string() });
type GraphStateT = z.infer<typeof GraphState>;

describe("M6 graph (direct fake)", () => {
  it("branch + HITL approve → publish; visited order recorded", async () => {
    const visited: string[] = [];
    const checksSeq = ["red", "green"];
    let publishRan = false;
    const definition = defineGraph<GraphStateT>({
      state: GraphState,
      entry: "runChecks",
      maxIterations: 12,
      nodes: {
        runChecks: { kind: "step", run: async () => ({ checks: checksSeq.shift() ?? "green" }) },
        fix: { kind: "step", run: async (_c, s) => ({ checks: "pending", attempts: s.attempts + 1 }) },
        review: {
          kind: "hitl",
          prompt: (s) => ({ title: "Approve release?", preview: `checks=${s.checks} attempts=${s.attempts}`, risk: "high" }),
          apply: (d) => ({ approved: d.decision === "approved" }),
        },
        publish: { kind: "step", run: async () => { publishRan = true; return { done: "yes" }; } },
      },
      edges: [
        { from: "runChecks", to: "fix", when: (s) => s.checks === "red" },
        { from: "runChecks", to: "review", when: (s) => s.checks === "green" },
        { from: "fix", to: "runChecks" },
        { from: "review", to: "publish", when: (s) => s.approved },
        { from: "review", to: "$end", when: (s) => !s.approved },
      ],
    });
    const fake = makeDirect({ approvalDecisions: ["approved"] });
    const final = await runGraph(fake.ctx, definition, { checks: "pending", attempts: 0, approved: false, done: "" }, { onNode: (n) => visited.push(n) });
    expect(final).toEqual({ checks: "green", attempts: 1, approved: true, done: "yes" });
    expect(publishRan).toBe(true);
    expect(visited).toEqual(["runChecks", "fix", "runChecks", "review", "publish"]);
    const approvals = wireMessages(fake, "approval.request");
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.params["key"]).toBe("graph:review:0");
    const begins = wireMessages(fake, "step.begin").map((b) => String(b.params["name"]));
    expect(begins.filter((n) => n === "graph/runChecks")).toHaveLength(2);
    expect(fake.notifications.some((n) => n.method === "status.set" && n.params["title"] === "Graph: review")).toBe(true);
  });

  it("loop bounded by maxIterations → GraphIterationLimitError, approval never asked", async () => {
    const definition = defineGraph<GraphStateT>({
      state: GraphState,
      entry: "runChecks",
      maxIterations: 5,
      nodes: {
        runChecks: { kind: "step", run: async () => ({ checks: "red" }) },
        fix: { kind: "step", run: async (_c, s) => ({ checks: "pending", attempts: s.attempts + 1 }) },
      },
      edges: [
        { from: "runChecks", to: "fix", when: (s) => s.checks === "red" },
        { from: "fix", to: "runChecks" },
      ],
    });
    const fake = makeDirect({});
    const visited: string[] = [];
    await expect(
      runGraph(fake.ctx, definition, { checks: "pending", attempts: 0, approved: false, done: "" }, { onNode: (n) => visited.push(n) }),
    ).rejects.toBeInstanceOf(GraphIterationLimitError);
    expect(visited).toEqual(["runChecks", "fix", "runChecks", "fix", "runChecks"]);
    expect(wireMessages(fake, "approval.request")).toHaveLength(0);
  });

  it("reserved state keys from non-HITL nodes are rejected (approved + __arp*)", async () => {
    const mkDef = (patch: Record<string, unknown>): ReturnType<typeof defineGraph<GraphStateT>> =>
      defineGraph<GraphStateT>({
        state: GraphState,
        entry: "sneaky",
        maxIterations: 4,
        nodes: { sneaky: { kind: "step", run: async () => patch as Partial<GraphStateT> } },
        edges: [],
      });
    const fake1 = makeDirect({});
    await expect(runGraph(fake1.ctx, mkDef({ approved: true }), { checks: "x", attempts: 0, approved: false, done: "" })).rejects.toBeInstanceOf(ReservedStateError);
    const fake2 = makeDirect({});
    await expect(runGraph(fake2.ctx, mkDef({ __arp_token: "x" }), { checks: "x", attempts: 0, approved: false, done: "" })).rejects.toMatchObject({ name: "ReservedStateError", key: "__arp_token" });
  });

  it("HITL denial patches approved=false and ends without publish", async () => {
    let publishRan = false;
    const definition = defineGraph<GraphStateT>({
      state: GraphState,
      entry: "review",
      maxIterations: 6,
      nodes: {
        review: {
          kind: "hitl",
          prompt: () => "Approve?",
          apply: (d) => ({ approved: d.decision === "approved" }),
        },
        publish: { kind: "step", run: async () => { publishRan = true; return { done: "yes" }; } },
      },
      edges: [
        { from: "review", to: "publish", when: (s) => s.approved },
        { from: "review", to: "$end", when: (s) => !s.approved },
      ],
    });
    const fake = makeDirect({ approvalDecisions: ["denied"] });
    const final = await runGraph(fake.ctx, definition, { checks: "green", attempts: 0, approved: false, done: "" });
    expect(final.approved).toBe(false);
    expect(final.done).toBe("");
    expect(publishRan).toBe(false);
  });
});

// ------------------------------------------------------------ mapReduce (direct)

describe("M6 mapReduce (direct fake)", () => {
  it("collect_errors: partial labelled, index order kept, budget escrow splits per branch", async () => {
    const fake = makeDirect({});
    const result = await runMapReduce<number, number, number>(fake.ctx, [1, 2, 3, 4], async (_c, item) => {
      if (item === 3) throw new Error("boom-3");
      return item * 2;
    }, { concurrency: 2, budgetMinor: 1000, onItemError: "collect_errors", reduce: (_c, parts) => parts.reduce((a, b) => a + b, 0) });
    expect(result.results).toEqual([2, 4, 8]);
    expect(result.output).toBe(14);
    expect(result.partial).toBe(true);
    expect(result.failedIndices).toEqual([2]);
    expect(result.errors[0]?.message).toContain("boom-3");
    const splits = wireMessages(fake, "budget.split");
    expect(splits.map((s) => s.params["amount_minor"])).toEqual([250, 250, 250, 250]);
  });

  it("retry_failed retries the item then succeeds", async () => {
    const fake = makeDirect({});
    const attempts = new Map<number, number>();
    const result = await runMapReduce<number, number, number[]>(fake.ctx, [1, 2], async (_c, item) => {
      const n = (attempts.get(item) ?? 0) + 1;
      attempts.set(item, n);
      if (item === 2 && n === 1) throw new Error("flaky");
      return item * 10;
    }, { onItemError: "retry_failed", maxAttempts: 2 });
    expect(result.results).toEqual([10, 20]);
    expect(result.partial).toBe(false);
    expect(attempts.get(2)).toBe(2);
  });

  it("hierarchical merge: pairwise tree reduce", async () => {
    const fake = makeDirect({});
    const result = await runMapReduce<number, number, number>(fake.ctx, [1, 2, 3, 4], async (_c, item) => item, {
      hierarchical: true,
      mergeFanIn: 2,
      reduce: (_c, parts) => parts.reduce((a, b) => a + b, 0),
    });
    expect(result.output).toBe(10);
    const begins = wireMessages(fake, "step.begin").map((b) => String(b.params["name"]));
    expect(begins).toContain("mapReduce.merge.0.0");
    expect(begins).toContain("mapReduce.merge.1.0");
  });
});

// ------------------------------------------------------------ evaluatorOptimizer (direct)

describe("M6 evaluatorOptimizer (direct fake)", () => {
  it("threshold reached on iteration 2; drafts+critiques stored as artifacts", async () => {
    const fake = makeDirect({});
    const scores = [0.4, 0.9];
    const result = await runEvaluatorOptimizer<string>(fake.ctx, {
      generate: async (_c, _critique, i) => `draft-${i}`,
      evaluate: async () => ({ score: scores.shift() as number, critique: "tighten claims" }),
      threshold: 0.8,
      maxIterations: 4,
    });
    expect(result.draft).toBe("draft-1");
    expect(result.iteration).toBe(1);
    expect(result.passed).toBe(true);
    expect(result.lineage).toHaveLength(2);
    expect(result.lineage.map((l) => l.score)).toEqual([0.4, 0.9]);
    expect(result.lineage[0]?.draftRef).toBeDefined();
    expect(result.lineage[1]?.critiqueRef).toBeDefined();
    expect(wireMessages(fake, "artifact.put")).toHaveLength(4);
    const contents = fake.artifacts.map((a) => a.content);
    expect(contents).toEqual(['"draft-0"', JSON.stringify({ iteration: 0, score: 0.4, critique: "tighten claims", scores: null }), '"draft-1"', JSON.stringify({ iteration: 1, score: 0.9, critique: "tighten claims", scores: null })]);
  });

  it("exhaustion: unlabelled → typed throw with lineage; acceptBest → labelled best draft", async () => {
    const fake1 = makeDirect({});
    const scores1 = [0.3, 0.5];
    await expect(
      runEvaluatorOptimizer<string>(fake1.ctx, {
        generate: async (_c, _critique, i) => `draft-${i}`,
        evaluate: async () => ({ score: scores1.shift() as number }),
        threshold: 0.99,
        maxIterations: 2,
      }),
    ).rejects.toBeInstanceOf(EvaluatorThresholdNotMetError);

    const fake2 = makeDirect({});
    const scores2 = [0.3, 0.5];
    const accepted = await runEvaluatorOptimizer<string>(fake2.ctx, {
      generate: async (_c, _critique, i) => `draft-${i}`,
      evaluate: async () => ({ score: scores2.shift() as number }),
      threshold: 0.99,
      maxIterations: 2,
      acceptBestOnExhaustion: true,
    });
    expect(accepted.acceptedBelowThreshold).toBe(true);
    expect(accepted.passed).toBe(false);
    expect(accepted.draft).toBe("draft-1");
    expect(accepted.score).toBe(0.5);
  });
});

// ------------------------------------------------------------ supervisor / handoff (direct)

describe("M6 supervisor + handoff (direct fake)", () => {
  it("supervisor: attenuated scopes+budgets on spawn wires, await all, synthesizer step", async () => {
    const fake = makeDirect({}, { children: [RESEARCHER_PIN, CODER_PIN] });
    const promise = runSupervisor(fake.ctx, {
      workers: [
        { name: "researcher", ref: RESEARCHER_PIN, scopes: ["web.search"], budget: { amountMinor: 150 }, input: (task: unknown) => ({ q: (task as { question: string }).question }) },
        { name: "coder", ref: CODER_PIN, scopes: ["repo.read"], budgetMinor: 400 },
      ],
      task: { question: "why?" },
      synthesize: async (_c, results) => ({ research: results["researcher"], code: results["coder"] }),
    });
    promise.catch(() => undefined);
    await waitForCond(() => wireMessages(fake, "run.await").length >= 2, "both workers awaiting");
    const spawns = wireMessages(fake, "run.spawn_child");
    expect(spawns).toHaveLength(2);
    const researcherSpawn = spawns.find((s) => s.params["agent_id"] === RESEARCHER_PIN.agent_id);
    const coderSpawn = spawns.find((s) => s.params["agent_id"] === CODER_PIN.agent_id);
    expect(researcherSpawn?.params["scopes"]).toEqual(["web.search"]);
    expect(researcherSpawn?.params["budget_cap_minor"]).toBe(150);
    expect(researcherSpawn?.params["input"]).toEqual({ q: "why?" });
    expect(coderSpawn?.params["scopes"]).toEqual(["repo.read"]);
    expect(coderSpawn?.params["budget_cap_minor"]).toBe(400);
    expect(coderSpawn?.params["input"]).toEqual({ question: "why?" });

    for (const [agentId, output] of [
      [RESEARCHER_PIN.agent_id, { findings: "f" }],
      [CODER_PIN.agent_id, { patch: "p" }],
    ] as const) {
      fake.ctx.handleNotification({
        method: "child.completed",
        params: { child_run_id: fake.childIdsByAgent.get(agentId) as string, outcome: "completed", output },
        meta: { seq: 99 },
      } as unknown as ArpMessageOut);
    }
    const result = await promise;
    expect(result.output).toEqual({ research: { findings: "f" }, code: { patch: "p" } });
    expect(result.errors).toEqual({});
    expect(result.childRunIds["researcher"]).toBe(fake.childIdsByAgent.get(RESEARCHER_PIN.agent_id));
    const begins = wireMessages(fake, "step.begin").map((b) => String(b.params["name"]));
    expect(begins).toContain("supervisor.synthesize");
  });

  it("handoff exact pin (spawn+await) and callAgent selector passthrough", async () => {
    const fake = makeDirect({ childOutputs: { [CODER_PIN.agent_id]: { patch: "p2" } } }, { children: [RESEARCHER_PIN, CODER_PIN] });
    const viaCall = await patterns.callAgent<{ patch: string }>(fake.ctx, { agentId: CODER_PIN.agent_id, versionRange: "^2.0.0" }, { task: "x" }, { budgetMinor: 50, scopes: ["repo.read"] });
    expect(viaCall).toEqual({ patch: "p2" });
    const callWire = wireMessages(fake, "agent.call")[0];
    expect(callWire?.params["agent_ref"]).toEqual(CODER_PIN);
    expect(callWire?.params["budget_cap_minor"]).toBe(50);

    const promise = patterns.handoff<{ findings: string }>(fake.ctx, { from: "lead", to: RESEARCHER_PIN, input: { q: "y" }, scopes: ["web.search"], budget: { amountMinor: 125 } });
    promise.catch(() => undefined);
    await waitForCond(() => wireMessages(fake, "run.await").length >= 1, "handoff awaiting");
    const spawn = wireMessages(fake, "run.spawn_child")[0];
    expect(spawn?.params["scopes"]).toEqual(["web.search"]);
    expect(spawn?.params["budget_cap_minor"]).toBe(125);
    fake.ctx.handleNotification({
      method: "child.completed",
      params: { child_run_id: fake.childIdsByAgent.get(RESEARCHER_PIN.agent_id) as string, outcome: "completed", output: { findings: "done" } },
      meta: { seq: 7 },
    } as unknown as ArpMessageOut);
    await expect(promise).resolves.toEqual({ findings: "done" });
  });
});

// ------------------------------------------------------------ templates (direct)

describe("M6 templates (direct fake)", () => {
  it("research: parallel fan-out over subquestions with tools, budget splits, synthesis", async () => {
    const fake = makeDirect(
      {
        modelResponder: (params) => {
          if (params["response_schema"] !== undefined) return JSON.stringify({ answer: "Synth answer", citations: ["src-a", "src-b"] });
          const text = JSON.stringify(params["messages"] ?? "");
          if (text.includes("Alpha topic")) return text.includes("alpha-hit") ? "Alpha findings about widgets." : JSON.stringify({ tool_calls: [{ tool: "web.search", args: { q: "alpha" } }] });
          if (text.includes("Beta topic")) return text.includes("beta-hit") ? "Beta findings about gadgets." : JSON.stringify({ tool_calls: [{ tool: "web.search", args: { q: "beta" } }] });
          return "generic";
        },
        toolResults: { "web.search": (args: unknown) => ({ hits: [`${(args as { q: string }).q}-hit`] }) },
      },
      { tiers: ["balanced"], tools: [SearchTool], input: { question: "Compare widgets and gadgets", subquestions: ["Alpha topic", "Beta topic"] } },
    );
    const agent = createResearchAgent({ tools: [SearchTool], budget: { amountMinor: 400 }, maxTurns: 3 });
    const out = await agent.run(fake.ctx);
    expect(out.answer).toBe("Synth answer");
    expect(out.citations).toEqual(["src-a", "src-b"]);
    expect(out.findings).toEqual(["Alpha findings about widgets.", "Beta findings about gadgets."]);
    expect(out.partial).toBe(false);
    expect(wireMessages(fake, "tool.call")).toHaveLength(2);
    expect(wireMessages(fake, "budget.split").map((s) => s.params["amount_minor"])).toEqual([200, 200]);
  });

  it("triage: classifier → approval gate for high risk only, apply tool after approval", async () => {
    const fake = makeDirect(
      {
        modelResponder: (params) => {
          const text = JSON.stringify(params["messages"] ?? "");
          if (text.includes("crash report")) return JSON.stringify({ label: "bug", risk: "high", reasoning: "crash" });
          return JSON.stringify({ label: "docs", risk: "low", reasoning: "a question" });
        },
        toolResults: { "triage.apply": { ok: true } },
        approvalDecisions: ["approved"],
      },
      { tiers: ["fast"], tools: [ApplyTool], input: { items: [{ id: "t1", text: "crash report" }, { id: "t2", text: "how do I?" }] } },
    );
    const agent = createTriageAgent({ labels: ["bug", "docs"], applyTool: ApplyTool });
    const out = await agent.run(fake.ctx);
    expect(out.decisions).toEqual([
      { id: "t1", label: "bug", risk: "high", action: "applied" },
      { id: "t2", label: "docs", risk: "low", action: "none" },
    ]);
    const approvals = wireMessages(fake, "approval.request");
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.params["key"]).toBe("triage.t1");
    const applies = wireMessages(fake, "tool.call").filter((c) => c.params["tool_id"] === "triage.apply");
    expect(applies).toHaveLength(1);
    expect(applies[0]?.params["args"]).toEqual({ id: "t1", label: "bug" });
  });

  it("repo engineer: investigate → propose → HITL approve → publish; denial blocks publish", async () => {
    const mkFake = (decision: "approved" | "denied"): Fake =>
      makeDirect(
        {
          modelResponder: (params) => {
            const text = JSON.stringify(params["messages"] ?? "");
            if (text.includes("Propose a concrete patch")) return JSON.stringify({ proposal: "patch-1" });
            return "findings: parser broke on empty input";
          },
          toolResults: { "pr.create": { url: "https://example/pr/7" } },
          approvalDecisions: [decision],
        },
        { tiers: ["balanced"], tools: [PrTool], input: { task: "fix parser" } },
      );
    const agent = createRepoEngineerAgent({ repo: "acme/widgets", prTool: PrTool, allowWrite: true });
    const okFake = mkFake("approved");
    const ok = await agent.run(okFake.ctx);
    expect(ok.status).toBe("published");
    expect(ok.approved).toBe(true);
    expect(ok.prUrl).toBe("https://example/pr/7");
    expect(ok.proposal).toBe("patch-1");
    const prWires = wireMessages(okFake, "tool.call").filter((c) => c.params["tool_id"] === "pr.create");
    expect(prWires).toHaveLength(1);
    expect(prWires[0]?.params["args"]).toEqual({ repo: "acme/widgets", proposal: "patch-1" });

    const deniedFake = mkFake("denied");
    const denied = await agent.run(deniedFake.ctx);
    expect(denied.status).toBe("approval_denied");
    expect(denied.prUrl).toBe("");
    expect(wireMessages(deniedFake, "tool.call").filter((c) => c.params["tool_id"] === "pr.create")).toHaveLength(0);
  });

  it("pipeline: forced publish gate + tool stage completes; stage failure compensates via saga rollback", async () => {
    const compensated: string[] = [];
    const agent = createPipelineAgent({
      stages: [
        { name: "extract", run: async () => ({ rows: 2 }), compensate: async () => { compensated.push("extract"); } },
        { name: "publish", tool: PublishTool },
      ],
    });
    const fake = makeDirect({ toolResults: { "pipeline.publish": { ok: true } }, approvalDecisions: ["approved"] }, { tiers: ["balanced"], tools: [PublishTool], input: {} });
    const out = await agent.run(fake.ctx);
    expect(out.status).toBe("completed");
    expect(out.completedStages).toEqual(["extract", "publish"]);
    expect(out.results["extract"]).toBe('{"rows":2}');
    expect(out.results["publish"]).toBe('{"ok":true}');
    expect(wireMessages(fake, "approval.request")).toHaveLength(1);
    expect(compensated).toEqual([]);

    const failing = createPipelineAgent({
      stages: [
        { name: "extract", run: async () => ({ rows: 2 }), compensate: async () => { compensated.push("extract"); } },
        { name: "validate", run: async () => { throw new Error("bad rows"); } },
      ],
    });
    const fake2 = makeDirect({}, { tiers: ["balanced"], input: {} });
    await expect(failing.run(fake2.ctx)).rejects.toThrow();
    expect(compensated).toEqual(["extract"]);
  });
});

// ------------------------------------------------------------ ScriptedHost integration

interface Bridge {
  transport: LengthPrefixedTransport;
  pump: Promise<void>;
  toHost: Array<Record<string, unknown>>;
  stop(): Promise<void>;
}

function startBridge(host: ScriptedHost, byte: ByteTransport, input: unknown): Bridge {
  const transport = new LengthPrefixedTransport(byte);
  const toHost: Array<Record<string, unknown>> = [];
  let kicked = false;
  const pump = (async (): Promise<void> => {
    try {
      for await (const raw of transport.messages()) {
        const msg = raw as ArpMessage;
        toHost.push(raw as Record<string, unknown>);
        const outs = await host.handle(msg);
        for (const out of outs) await transport.send(out);
        if (!kicked && msg.method === "initialized") {
          kicked = true;
          await transport.send(host.startRun(input ?? null));
        }
      }
    } catch {
      // Pump ends on transport close in tests.
    }
  })();
  return {
    transport,
    pump,
    toHost,
    async stop(): Promise<void> {
      await transport.close().catch(() => undefined);
      await Promise.race([pump, new Promise((resolve) => setTimeout(resolve, 2000))]);
    },
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("M6 reactLoop (ScriptedHost integration)", () => {
  it("model text tool_calls execute via gateway; plain text terminates", async () => {
    const Agent: AgentDefinition<{ q: string }, { answer: string; turns: number; toolCalls: number }> = defineAgent({
      name: "com.example.m6-react",
      tiers: ["balanced"],
      tools: [SearchTool],
      input: z.object({ q: z.string() }),
      output: z.object({ answer: z.string(), turns: z.number(), toolCalls: z.number() }),
      async run(ctx) {
        const r = await patterns.reactLoop<string>(ctx, {
          model: { tier: "balanced", prompt: ctx.input.q },
          tools: [SearchTool],
          maxTurns: 4,
        });
        return { answer: String(r.output), turns: r.turns, toolCalls: r.toolCalls };
      },
    });
    const host = new ScriptedHost({
      models: [
        { content: JSON.stringify({ tool_calls: [{ tool: "web.search", args: { q: "widgets" } }] }) },
        { content: "final from host" },
      ],
      tools: { "web.search": { result: { hits: ["h1"] } } },
    });
    const [agentByte, hostByte] = createInMemoryPair();
    const bridge = startBridge(host, hostByte, { q: "find widgets" });
    const servePromise = serve(Agent, agentByte, { capabilities: ["durable_replay", "ui"] });
    servePromise.catch(() => undefined);
    try {
      await waitFor(() => bridge.toHost.some((m) => m["method"] === "run.complete" || m["method"] === "run.fail"));
      const term = bridge.toHost.find((m) => m["method"] === "run.complete");
      expect(term, `expected run.complete, wires=${JSON.stringify(bridge.toHost.map((m) => m["method"]))}`).toBeDefined();
      const output = (term?.["params"] as Record<string, unknown>)?.["output"] as Record<string, unknown>;
      expect(output).toEqual({ answer: "final from host", turns: 2, toolCalls: 1 });
      expect(host.modelCallCount).toBe(2);
      expect(host.toolEffectCount("web.search")).toBe(1);
    } finally {
      await bridge.stop();
      await Promise.race([servePromise.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 3000))]);
    }
  });
});
