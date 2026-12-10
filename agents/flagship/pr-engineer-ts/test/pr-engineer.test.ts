/**
 * Flagship PR-to-Production engineer tests (M8, honest local scope).
 *
 * Direct fake-transport harness in the m6 style (real AgentContextImpl
 * over a fake session; steps execute live, replay covered by SDK
 * suites). The fake model routes by prompt markers; ci.test is a
 * scripted deterministic tool (pass-after-one-failure, or always fail).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalBytes, sha256Hex } from "../../../../packages/arp-spec/src/index.js";
import { ManifestV2Schema } from "../../../../packages/arp-spec/src/generated-ts/manifest-v2.js";
import {
  AgentContextImpl,
  ToolFailedError,
  type ToolRef,
} from "@agentstore/agent";
import {
  prEngineer,
  CiTestTool,
  PrCleanupTool,
  PrCreateTool,
  PrDraftTool,
  RepoReadTool,
} from "../src/agent.js";

// ------------------------------------------------------------ fake harness (m6 style)

interface CapturedCall {
  method: string;
  params: Record<string, unknown>;
}

interface FakeSpec {
  modelResponder?: (params: Record<string, unknown>) => string;
  toolResults?: Record<string, unknown | ((args: unknown) => unknown)>;
  approvalDecisions?: Array<"approved" | "denied">;
}

interface Fake {
  // `any` generic: the harness serves agent definitions of any input shape.
  ctx: AgentContextImpl<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  calls: CapturedCall[];
  notifications: Array<{ method: string; params: Record<string, unknown> }>;
  artifacts: Array<{ content: string; filename?: string }>;
}

function budgetSnapshot(): Record<string, unknown> {
  return { currency: "USD", total_minor: 100000, reserved_minor: 0, spent_minor: 0, reservations: [] };
}

const INITIAL_DIFF = "diff --git a/parser.ts b/parser.ts\n+ if (!input) return fallback;";
const REVISED_DIFF = "diff --git a/parser.ts b/parser.ts\n+ if (!input) return fallback; // v2 test-fix";

function prResponder(params: Record<string, unknown>): string {
  const text = JSON.stringify(params["messages"] ?? "");
  if (params["response_schema"] !== undefined) {
    if (text.includes("Propose a concrete patch")) {
      return JSON.stringify({ proposal: "Guard empty parser input", diff: INITIAL_DIFF });
    }
    if (text.includes("Revise the patch")) {
      return JSON.stringify({ diff: REVISED_DIFF });
    }
    return JSON.stringify({ diff: INITIAL_DIFF });
  }
  // investigate reactLoop over repo.read
  if (text.includes("file content")) return "Findings: parser crashes on empty input.";
  return JSON.stringify({ tool_calls: [{ tool: "repo.read", args: { path: "src/parser.ts" } }] });
}

function makeDirect(spec: FakeSpec = {}, input: unknown = {}): Fake {
  const calls: CapturedCall[] = [];
  const notifications: Fake["notifications"] = [];
  const artifacts: Fake["artifacts"] = [];
  const stepCounters = new Map<string, number>();
  let stepSeq = 0;
  let artifactSeq = 0;
  let transferSeq = 0;
  let reservationSeq = 0;
  let approvalSeq = 0;
  const approvalQueue = [...(spec.approvalDecisions ?? [])];

  const request = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    calls.push({ method, params });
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
      case "history.append":
        return {};
      case "saga.register":
        return { registration_id: `saga-${String(params["name"] ?? "x")}` };
      case "model.generate": {
        const text = spec.modelResponder !== undefined ? spec.modelResponder(params) : "generic";
        return { content: text, usage: { total_tokens: 3 } };
      }
      case "model.count_tokens":
        return { tokens: 10 };
      case "tool.call": {
        const toolId = String(params["tool_id"] ?? "");
        const handlers = spec.toolResults ?? {};
        if (!(toolId in handlers)) throw new ToolFailedError(`fake tool not configured: ${toolId}`);
        const handler = handlers[toolId] as unknown | ((args: unknown) => unknown);
        const result = typeof handler === "function" ? (handler as (a: unknown) => unknown)(params["args"]) : handler;
        return { result, labels: [] };
      }
      case "approval.request": {
        approvalSeq += 1;
        return { approval_id: `ap-${approvalSeq}`, decision: approvalQueue.shift() ?? "approved" };
      }
      case "artifact.put": {
        const content = params["content"];
        artifactSeq += 1;
        if (typeof content !== "string") throw new Error(`fake artifact.put only handles string content (got ${typeof content})`);
        artifacts.push({ content, ...(typeof params["filename"] === "string" ? { filename: params["filename"] } : {}) });
        return { artifact_id: `art-${artifactSeq}`, sha256: sha256Hex(canonicalBytes(content)), bytes: canonicalBytes(content).length };
      }
      case "artifact.list":
        return { items: [] };
      case "budget.query":
        return { budget_snapshot: budgetSnapshot() };
      case "budget.reserve":
        reservationSeq += 1;
        return { reservation_id: `res-${reservationSeq}`, budget_snapshot: budgetSnapshot() };
      case "budget.release":
        return { budget_snapshot: budgetSnapshot() };
      case "budget.split":
        transferSeq += 1;
        return { transfer_id: `tr-${transferSeq}`, budget_snapshot: budgetSnapshot() };
      case "ui.render":
        return { render_id: "render-1" };
      default:
        throw new Error(`unexpected fake method ${method}`);
    }
  };

  const fakeSession = {
    runId: "run-pr",
    attempt: 1,
    request: (method: string, params: Record<string, unknown>) => request(method, params),
    notify: async (method: string, params: Record<string, unknown>) => {
      notifications.push({ method, params });
    },
    registerProducer: () => undefined,
    sendStreamChunk: async () => undefined,
    endProducerStream: async () => undefined,
  };

  const tools = [RepoReadTool, CiTestTool, PrDraftTool, PrCreateTool, PrCleanupTool] as unknown as ToolRef<unknown, unknown>[];
  const ctx = new AgentContextImpl<Record<string, unknown>>({
    session: fakeSession as unknown as never,
    runContext: {
      run_id: "run-pr",
      agent_id: "com.example.flagship-pr-engineer",
      agent_version: "1.0.0",
      source: "developer_test",
      attempt: 1,
      chain_id: "run-pr",
      segment_seq: 0,
      execution_mode: "durable",
      granted_scopes: [],
      patched_set: [],
      budget_snapshot: { currency: "USD", total_minor: 100000, reserved_minor: 0, spent_minor: 0, reservations: [] },
    },
    input: input as Record<string, unknown>,
    tiers: ["balanced"],
    tools,
    grantedCapabilities: [],
    limits: {},
    abortController: new AbortController(),
    historyEvents: [],
    anchorSeedMs: Date.parse("2026-12-09T12:00:00.000Z"),
  });
  // `any` generic: harness ctx is cast per-test by the agent under test.
  return { ctx: ctx as unknown as AgentContextImpl<any>, calls, notifications, artifacts }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

function wires(fake: Fake, method: string): CapturedCall[] {
  return fake.calls.filter((c) => c.method === method);
}

function toolWires(fake: Fake, toolId: string): CapturedCall[] {
  return wires(fake, "tool.call").filter((c) => c.params["tool_id"] === toolId);
}

type CiMode = "pass-after-fix" | "always-fail";

function prFake(input: unknown, opts: { approval?: "approved" | "denied"; ciMode?: CiMode } = {}): Fake {
  let ciCalls = 0;
  const ciMode: CiMode = opts.ciMode ?? "pass-after-fix";
  return makeDirect(
    {
      modelResponder: prResponder,
      approvalDecisions: [opts.approval ?? "approved"],
      toolResults: {
        "repo.read": { content: "file content: parser.ts crashes on empty input" },
        "ci.test": () => {
          ciCalls += 1;
          if (ciMode === "always-fail") return { passed: 1, failed: 1, failures: ["empty-input test"] };
          return ciCalls === 1
            ? { passed: 1, failed: 1, failures: ["empty-input test"] }
            : { passed: 2, failed: 0, failures: [] };
        },
        "pr.draft": { url: "https://example.invalid/draft/1" },
        "pr.create": { url: "https://example.invalid/pr/42" },
        "pr.cleanup": { ok: true },
      },
    },
    input,
  );
}

// ------------------------------------------------------------ behaviour

describe("flagship pr engineer", () => {
  it("approve path: test-fix loop revises once, then publishes exactly once with the final diff", async () => {
    const fake = prFake({ task: "fix parser empty input" }, { approval: "approved" });
    const out = await prEngineer.run(fake.ctx);

    expect(out.status).toBe("published");
    expect(out.approved).toBe(true);
    expect(out.testsPassed).toBe(true);
    expect(out.prUrl).toBe("https://example.invalid/pr/42");
    expect(out.diff).toBe(REVISED_DIFF);
    expect(out.cleaned).toBe(false);

    const creates = toolWires(fake, "pr.create");
    expect(creates).toHaveLength(1);
    expect(creates[0]?.params["args"]).toMatchObject({ repo: "acme/widgets", diff: REVISED_DIFF });
    expect(toolWires(fake, "pr.cleanup")).toHaveLength(0);
    expect(toolWires(fake, "ci.test").length).toBeGreaterThanOrEqual(2);

    // CodeDiff preview rendered + carried in the approval request.
    expect(JSON.stringify(wires(fake, "ui.render"))).toContain("CodeDiff");
    const approvals = wires(fake, "approval.request");
    expect(approvals).toHaveLength(1);
    expect(JSON.stringify(approvals[0]?.params["preview"] ?? "")).toContain("v2 test-fix");
    expect(wires(fake, "saga.register")).toHaveLength(1);
  });

  it("reject path: saga compensation cleans the draft and pr.create is never called", async () => {
    const fake = prFake({ task: "fix parser empty input" }, { approval: "denied" });
    const out = await prEngineer.run(fake.ctx);

    expect(out.status).toBe("approval_denied");
    expect(out.approved).toBe(false);
    expect(out.cleaned).toBe(true);
    expect(out.prUrl).toBe("");
    expect(toolWires(fake, "pr.create")).toHaveLength(0);
    const cleanups = toolWires(fake, "pr.cleanup");
    expect(cleanups).toHaveLength(1);
    expect(cleanups[0]?.params["args"]).toEqual({ url: "https://example.invalid/draft/1" });
  });

  it("tests never pass: no approval is asked, draft is compensated, nothing publishes", async () => {
    const fake = prFake({ task: "fix parser empty input" }, { ciMode: "always-fail" });
    const out = await prEngineer.run(fake.ctx);

    expect(out.status).toBe("tests_failed");
    expect(out.testsPassed).toBe(false);
    expect(wires(fake, "approval.request")).toHaveLength(0);
    expect(toolWires(fake, "pr.create")).toHaveLength(0);
    expect(toolWires(fake, "pr.cleanup")).toHaveLength(1);
  });

  it("manifest.example.json validates against the arp-spec Manifest v2 zod schema", () => {
    const raw = JSON.parse(readFileSync(new URL("../manifest.example.json", import.meta.url), "utf8")) as unknown;
    const parsed = ManifestV2Schema.safeParse(raw);
    if (!parsed.success) throw new Error(`manifest invalid: ${JSON.stringify(parsed.error.issues)}`);
    expect(parsed.data.name).toBe("com.example.flagship-pr-engineer");
  });
});

// ------------------------------------------------------------ eval suite (harness fakes)

interface EvalCase {
  name: string;
  input: { task: string };
  expectOutputContains?: string;
  expectToolCalls?: string[];
  approval?: string;
  ciMode?: string;
}

/**
 * Minimal subset parser for this flagship's eval.yaml (block maps with
 * flow-JSON inputs and quoted scalars; valid YAML for the CLI parser).
 * `approval` / `ciMode` are runner-local extensions the CLI ignores.
 */
function parseEvalSuite(text: string): { name: string; cases: EvalCase[] } {
  let suiteName = "";
  const cases: EvalCase[] = [];
  let current: EvalCase | null = null;
  const quoted = (s: string): string => s.trim().replace(/^"|"$/g, "");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("name:") && suiteName === "") {
      suiteName = quoted(line.slice(5));
      continue;
    }
    if (line.startsWith("- name:")) {
      current = { name: quoted(line.slice(7)), input: { task: "" } };
      cases.push(current);
      continue;
    }
    if (current === null) continue;
    if (line.startsWith("input:")) current.input = JSON.parse(line.slice(6).trim()) as EvalCase["input"];
    else if (line.startsWith("expectOutputContains:")) current.expectOutputContains = quoted(line.slice(21));
    else if (line.startsWith("expectToolCalls:")) current.expectToolCalls = (JSON.parse(line.slice(16).trim()) as string[]).map(String);
    else if (line.startsWith("approval:")) current.approval = quoted(line.slice(9));
    else if (line.startsWith("ciMode:")) current.ciMode = quoted(line.slice(7));
  }
  return { name: suiteName, cases };
}

describe("flagship pr engineer eval suite", () => {
  it("passes every case in eval.yaml via harness fakes", async () => {
    const text = readFileSync(new URL("../eval.yaml", import.meta.url), "utf8");
    const suite = parseEvalSuite(text);
    expect(suite.name).toBe("pr-engineer-ts");
    expect(suite.cases.length).toBeGreaterThanOrEqual(3);
    for (const c of suite.cases) {
      const fake = prFake(c.input, {
        approval: c.approval === "denied" ? "denied" : "approved",
        ciMode: c.ciMode === "always-fail" ? "always-fail" : "pass-after-fix",
      });
      const out = await prEngineer.run(fake.ctx);
      if (c.expectOutputContains !== undefined) {
        expect(JSON.stringify(out), `case ${c.name}`).toContain(c.expectOutputContains);
      }
      const toolIds = wires(fake, "tool.call").map((w) => String(w.params["tool_id"] ?? ""));
      for (const expected of c.expectToolCalls ?? []) {
        expect(toolIds, `case ${c.name} tool calls`).toContain(expected);
      }
    }
  });
});
