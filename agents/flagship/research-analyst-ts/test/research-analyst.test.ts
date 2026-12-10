/**
 * Flagship Deep Research Analyst tests (M8, honest local scope).
 *
 * Direct fake-transport harness in the m6 style: a real
 * `AgentContextImpl` over a fake in-test session that records wires
 * and serves deterministic scripted model/tool responses. Recording
 * is disabled (no `durable_replay` capability), so steps execute
 * live; replay semantics are covered by the SDK suites. The fake
 * model is scripted by message markers, never by agent internals.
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
import { researchAnalyst, RESEARCH_BUDGET_MINOR, WebFetchTool, WebSearchTool } from "../src/agent.js";

// ------------------------------------------------------------ fake harness (m6 style)

interface CapturedCall {
  method: string;
  params: Record<string, unknown>;
}

interface FakeSpec {
  modelResponder?: (params: Record<string, unknown>) => string;
  toolResults?: Record<string, unknown | ((args: unknown) => unknown)>;
}

interface Fake {
  // `any` generic: the harness serves agent definitions of any input shape.
  ctx: AgentContextImpl<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  calls: CapturedCall[];
  notifications: Array<{ method: string; params: Record<string, unknown> }>;
  artifacts: Array<{ content: string; filename?: string }>;
  /** step_path values returned by step.begin (the recorded paths). */
  stepPaths: string[];
}

function budgetSnapshot(): Record<string, unknown> {
  return { currency: "USD", total_minor: 100000, reserved_minor: 0, spent_minor: 0, reservations: [] };
}

/**
 * Marker-scripted fake model for the research loop:
 * turn 1 -> web.search, turn 2 -> web.fetch, turn 3 -> final text;
 * structured (`response_schema`) calls -> synthesis JSON whose
 * citation labels are extracted from the prompt's available list.
 */
function researchResponder(params: Record<string, unknown>): string {
  const text = JSON.stringify(params["messages"] ?? "");
  if (params["response_schema"] !== undefined) {
    // Labels arrive JSON-escaped inside the wire messages; unescape so
    // they byte-match the labels the agent recorded from tool calls.
    const labels = [...text.matchAll(/web\.(?:search|fetch):\{[^}]*\}/g)].map((m) =>
      (m[0] as string).replaceAll("\\\"", "\""),
    );
    const unique = [...new Set(labels)];
    return JSON.stringify({ answer: "Synthesized answer with citations.", citationLabels: unique.slice(0, 2) });
  }
  if (text.includes("fetched page")) return "Findings gathered from tools.";
  if (text.includes("-hit")) return JSON.stringify({ tool_calls: [{ tool: "web.fetch", args: { url: "https://example.invalid/page" } }] });
  const q = text.includes("BadTopic") ? "BadTopic" : "topic";
  return JSON.stringify({ tool_calls: [{ tool: "web.search", args: { q } }] });
}

function makeDirect(spec: FakeSpec = {}, input: unknown = {}): Fake {
  const calls: CapturedCall[] = [];
  const notifications: Fake["notifications"] = [];
  const artifacts: Fake["artifacts"] = [];
  const stepPaths: string[] = [];
  const stepCounters = new Map<string, number>();
  let stepSeq = 0;
  let artifactSeq = 0;
  let transferSeq = 0;
  let reservationSeq = 0;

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
        stepPaths.push(step_path);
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
      case "approval.request":
        return { approval_id: "ap-1", decision: "approved" };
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
    runId: "run-research",
    attempt: 1,
    request: (method: string, params: Record<string, unknown>) => request(method, params),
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
      run_id: "run-research",
      agent_id: "com.example.flagship-research-analyst",
      agent_version: "1.0.0",
      source: "developer_test",
      attempt: 1,
      chain_id: "run-research",
      segment_seq: 0,
      execution_mode: "durable",
      granted_scopes: [],
      patched_set: [],
      budget_snapshot: { currency: "USD", total_minor: 100000, reserved_minor: 0, spent_minor: 0, reservations: [] },
    },
    input: input as Record<string, unknown>,
    tiers: ["balanced"],
    tools: [WebSearchTool, WebFetchTool] as unknown as ToolRef<unknown, unknown>[],
    grantedCapabilities: [],
    limits: {},
    abortController: new AbortController(),
    historyEvents: [],
    anchorSeedMs: Date.parse("2026-12-09T12:00:00.000Z"),
  });
  // `any` generic: harness ctx is cast per-test by the agent under test.
  return { ctx: ctx as unknown as AgentContextImpl<any>, calls, notifications, artifacts, stepPaths }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

function wires(fake: Fake, method: string): CapturedCall[] {
  return fake.calls.filter((c) => c.method === method);
}

function researchFake(input: unknown, badTopicFails = false): Fake {
  return makeDirect(
    {
      modelResponder: researchResponder,
      toolResults: {
        "web.search": (args: unknown) => {
          const q = (args as { q: string }).q;
          if (badTopicFails && q === "BadTopic") throw new ToolFailedError("fake search outage for BadTopic");
          return { hits: [`${q}-hit`] };
        },
        "web.fetch": { text: "fetched page content" },
      },
    },
    input,
  );
}

// ------------------------------------------------------------ behaviour

describe("flagship research analyst", () => {
  it("fans out per subquestion, binds citations to recorded step paths, respects the budget cap, compacts", async () => {
    const fake = researchFake({ question: "Compare topics", subquestions: ["Alpha topic", "Beta topic"] });
    const out = await researchAnalyst.run(fake.ctx);

    expect(out.answer).toBe("Synthesized answer with citations.");
    expect(out.partial).toBe(false);
    expect(out.findings).toEqual(["Findings gathered from tools.", "Findings gathered from tools."]);

    // Citations bound to tool step paths: every citation stepPath is a
    // recorded step.begin path, and each distinct path is an item step.
    const stepPaths = new Set(fake.stepPaths);
    expect(stepPaths.size).toBeGreaterThan(0);
    expect(out.citations.length).toBeGreaterThan(0);
    for (const cit of out.citations) {
      expect(stepPaths.has(cit.stepPath), `citation stepPath ${cit.stepPath} must be a recorded step path`).toBe(true);
      expect(cit.stepPath).toContain("research.item.");
      expect(cit.label).toMatch(/^web\.(search|fetch):/);
    }

    // Budget cap: parallel escrow splits the parent cap across branches.
    const splits = wires(fake, "budget.split").map((c) => Number(c.params["amount_minor"]));
    expect(splits.reduce((a, b) => a + b, 0)).toBe(RESEARCH_BUDGET_MINOR);
    expect(splits.every((n) => n > 0 && n <= RESEARCH_BUDGET_MINOR)).toBe(true);

    // Compaction ran as a recorded step (compact.<turn>).
    expect(wires(fake, "step.begin").some((c) => String(c.params["name"]).startsWith("compact."))).toBe(true);

    // CitationList rendered over the wire; report artifact persisted.
    const renders = wires(fake, "ui.render");
    expect(renders.length).toBeGreaterThan(0);
    expect(JSON.stringify(renders)).toContain("CitationList");
    expect(JSON.stringify(renders)).toContain("step_path");
    expect(fake.artifacts).toHaveLength(1);
    expect(fake.artifacts[0]?.filename).toBe("research-report.json");
    expect(fake.artifacts[0]?.content).toContain("Synthesized answer with citations.");
    expect(out.reportArtifactId).toMatch(/^art-/);
  });

  it("collects a failing item as partial instead of fabricating its findings", async () => {
    const fake = researchFake({ question: "Mixed", subquestions: ["Alpha topic", "BadTopic"] }, true);
    const out = await researchAnalyst.run(fake.ctx);
    expect(out.partial).toBe(true);
    expect(out.findings).toEqual(["Findings gathered from tools."]);
    // Only the successful item's citations survive binding.
    expect(out.citations.length).toBeGreaterThan(0);
    expect(out.citations.every((c) => c.stepPath.includes("research.item.0"))).toBe(true);
  });

  it("manifest.example.json validates against the arp-spec Manifest v2 zod schema", () => {
    const raw = JSON.parse(readFileSync(new URL("../manifest.example.json", import.meta.url), "utf8")) as unknown;
    const parsed = ManifestV2Schema.safeParse(raw);
    if (!parsed.success) throw new Error(`manifest invalid: ${JSON.stringify(parsed.error.issues)}`);
    expect(parsed.data.name).toBe("com.example.flagship-research-analyst");
  });
});

// ------------------------------------------------------------ eval suite (harness fakes)

interface EvalCase {
  name: string;
  input: { question: string; subquestions?: string[] };
  expectOutputContains?: string;
  expectToolCalls?: string[];
}

/**
 * Minimal subset parser for this flagship's eval.yaml: block maps with
 * flow-JSON `input:` values and quoted scalars (valid YAML; the CLI's
 * real YAML parser accepts the same file). Keeps the suite runnable
 * pre-install without adding a yaml dependency to this package.
 */
function parseEvalSuite(text: string): { name: string; cases: EvalCase[] } {
  let suiteName = "";
  const cases: EvalCase[] = [];
  let current: EvalCase | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("name:") && suiteName === "") {
      suiteName = line.slice(5).trim().replace(/^"|"$/g, "");
      continue;
    }
    if (line.startsWith("- name:")) {
      current = { name: line.slice(7).trim().replace(/^"|"$/g, ""), input: { question: "" } };
      cases.push(current);
      continue;
    }
    if (current === null) continue;
    if (line.startsWith("input:")) {
      current.input = JSON.parse(line.slice(6).trim()) as EvalCase["input"];
    } else if (line.startsWith("expectOutputContains:")) {
      current.expectOutputContains = line.slice(21).trim().replace(/^"|"$/g, "");
    } else if (line.startsWith("expectToolCalls:")) {
      current.expectToolCalls = (JSON.parse(line.slice(16).trim()) as string[]).map(String);
    }
  }
  return { name: suiteName, cases };
}

describe("flagship research analyst eval suite", () => {
  it("passes every case in eval.yaml via harness fakes", async () => {
    const text = readFileSync(new URL("../eval.yaml", import.meta.url), "utf8");
    const suite = parseEvalSuite(text);
    expect(suite.name).toBe("research-analyst-ts");
    expect(suite.cases.length).toBeGreaterThanOrEqual(3);
    for (const c of suite.cases) {
      const fake = researchFake(c.input);
      const out = await researchAnalyst.run(fake.ctx);
      const haystack = JSON.stringify(out);
      if (c.expectOutputContains !== undefined) {
        expect(haystack, `case ${c.name}`).toContain(c.expectOutputContains);
      }
      const toolIds = wires(fake, "tool.call").map((w) => String(w.params["tool_id"] ?? ""));
      for (const expected of c.expectToolCalls ?? []) {
        expect(toolIds, `case ${c.name} tool calls`).toContain(expected);
      }
    }
  });
});
