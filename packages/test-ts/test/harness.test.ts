/**
 * @agentstore/test harness self-tests (07 §8/§13 harness/* suite).
 * Drives real TS SDK agents against the arp-spec ScriptedHost via the
 * harness bridge — no production code is doubled.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import { ApprovalDeniedError, defineAgent, defineToolRef } from "../../sdk-ts/src/index.js";
import {
  createHarness,
  scriptedModel,
  verifyCrashResilience,
} from "../src/index.js";

async function waitFor(cond: () => boolean, label: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const SummarizeTool = defineToolRef({
  name: "text.summarize",
  idempotency: "idempotent_with_key",
  input: z.object({ text: z.string() }),
  output: z.object({ summary: z.string() }),
});

describe("harness: scripted model", () => {
  it("hello agent with scripted model object output", async () => {
    const Agent = defineAgent({
      name: "com.example.hello-model",
      input: z.object({ text: z.string() }),
      output: z.object({ summary: z.string(), bullets: z.array(z.string()) }),
      tiers: ["fast"],
      async run(ctx) {
        return ctx.model.object({
          tier: "fast",
          schema: z.object({ summary: z.string(), bullets: z.array(z.string()) }),
          prompt: `Summarize:\n${ctx.input.text}`,
        });
      },
    });
    const harness = createHarness(Agent, {
      model: scriptedModel([{ respond: { object: { summary: "ok", bullets: ["a", "b"] } } }]),
    });
    const res = await harness.run({ text: "long text" });
    expect(res.error).toBeUndefined();
    expect(res.output).toEqual({ summary: "ok", bullets: ["a", "b"] });
    expect(res.modelCalls).toHaveLength(1);
    expect(res.harnessErrors).toEqual([]);
  });

  it("prompt-regex matching selects entries out of order", async () => {
    const Agent = defineAgent({
      name: "com.example.regex-model",
      input: z.object({ text: z.string() }),
      output: z.object({ first: z.string(), second: z.string() }),
      tiers: ["fast"],
      async run(ctx) {
        const first = await ctx.model.generate({ tier: "fast", prompt: "first please" });
        const second = await ctx.model.generate({ tier: "fast", prompt: "second please" });
        return { first: first.text, second: second.text };
      },
    });
    const harness = createHarness(Agent, {
      model: scriptedModel([
        { match: /second/, respond: { text: "B" } },
        { match: /first/, respond: { text: "A" } },
      ]),
    });
    const res = await harness.run({ text: "x" });
    expect(res.error).toBeUndefined();
    expect(res.output).toEqual({ first: "A", second: "B" });
    expect(res.modelCalls).toHaveLength(2);
  });

  it("model 429 fault is retryable inside a retried step", async () => {
    const Agent = defineAgent({
      name: "com.example.model-retry",
      input: z.object({ text: z.string() }),
      output: z.object({ text: z.string() }),
      tiers: ["fast"],
      async run(ctx) {
        const r = await ctx.step(
          "think",
          async (s) => s.model.generate({ tier: "fast", prompt: "hi" }),
          { retry: { maxAttempts: 2 } },
        );
        return { text: r.text };
      },
    });
    const harness = createHarness(Agent, {
      model: scriptedModel([
        { respond: { error: { status: 429, message: "slow down" } } },
        { respond: { text: "ok" } },
      ]),
    });
    const res = await harness.run({ text: "x" });
    expect(res.error).toBeUndefined();
    expect(res.output).toEqual({ text: "ok" });
    expect(res.modelCalls).toHaveLength(2);
  });
});

describe("harness: tool doubles with fault injection", () => {
  it("fails twice then succeeds; 3 calls, one identical idempotency key", async () => {
    const Agent = defineAgent({
      name: "com.example.tool-retry",
      input: z.object({ text: z.string() }),
      output: z.object({ summary: z.string() }),
      tools: [SummarizeTool],
      async run(ctx) {
        const out = await ctx.step(
          "summarize",
          async (s) => s.tools.call(SummarizeTool, { text: ctx.input.text }, { idempotencyKey: "send-1" }),
          { retry: { maxAttempts: 3 } },
        );
        return { summary: out.summary };
      },
    });
    const harness = createHarness(Agent, {
      tools: {
        "text.summarize": { failTimes: 2, result: { summary: "done" } },
      },
    });
    const res = await harness.run({ text: "hello" });
    expect(res.error).toBeUndefined();
    expect(res.output).toEqual({ summary: "done" });
    const calls = res.toolCalls.filter((c) => c.toolId === "text.summarize");
    expect(calls).toHaveLength(3);
    expect(harness.toolCallCount("text.summarize")).toBe(3);
    expect(calls.every((c) => c.idempotencyKey !== null)).toBe(true);
    expect(new Set(calls.map((c) => c.idempotencyKey)).size).toBe(1);
    expect(() => harness.assertSameKeyAcrossRetries("text.summarize")).not.toThrow();
  });
});

describe("harness: approvals", () => {
  const approvalOpts = {
    key: "send:1",
    title: "Send email",
    description: "One email will be sent.",
    risk: "medium" as const,
    affectedResources: ["Inbox: 1 message"],
    preview: "hello body",
    actions: [
      { id: "approve", label: "Approve", kind: "approve" as const },
      { id: "deny", label: "Deny", kind: "deny" as const },
    ],
  };

  function makeAgent() {
    return defineAgent({
      name: "com.example.approver",
      input: z.object({ text: z.string() }),
      output: z.object({ outcome: z.string(), decision: z.string() }),
      async run(ctx) {
        try {
          const res = await ctx.approval.request({ ...approvalOpts, timeoutMs: 60000, onTimeout: "throw" });
          return { outcome: "approved", decision: res.decision };
        } catch (err) {
          if (err instanceof ApprovalDeniedError) return { outcome: "denied", decision: "denied" };
          throw err;
        }
      },
    });
  }

  it("auto-approve resolves the approval", async () => {
    const harness = createHarness(makeAgent(), { approvals: { auto: "approve" } });
    const res = await harness.run({ text: "x" });
    expect(res.error).toBeUndefined();
    expect(res.output).toEqual({ outcome: "approved", decision: "approved" });
  });

  it("onApproval deny path delivers the named key and denies", async () => {
    const seenKeys: string[] = [];
    const harness = createHarness(makeAgent(), {
      approvals: {
        onApproval: (key) => {
          seenKeys.push(key);
          return "denied";
        },
      },
    });
    const res = await harness.run({ text: "x" });
    expect(res.error).toBeUndefined();
    expect(res.output).toEqual({ outcome: "denied", decision: "denied" });
    expect(seenKeys).toEqual(["send:1"]);
  });
});

describe("harness: virtual clock", () => {
  it("manual advance resolves a virtual sleep with exact now() delta", async () => {
    const Agent = defineAgent({
      name: "com.example.sleeper-harness",
      input: z.object({ text: z.string() }),
      output: z.object({ delta: z.number() }),
      async run(ctx) {
        const before = ctx.now();
        await ctx.sleep(60000);
        return { delta: ctx.now() - before };
      },
    });
    const harness = createHarness(Agent, {});
    const pending = harness.run({ text: "x" }, { autoAdvanceTimers: false });
    await waitFor(() => harness.host.pendingTimerIds().length === 1, "timer pending");
    await harness.clock.advance(60000);
    const res = await pending;
    expect(res.error).toBeUndefined();
    expect(res.output).toEqual({ delta: 60000 });
    expect(harness.host.pendingTimerIds()).toHaveLength(0);
  });
});

describe("harness: cassette record/replay", () => {
  it("records sanitized cassette and replays to identical output", async () => {
    const Agent = defineAgent({
      name: "com.example.cassette-agent",
      input: z.object({ text: z.string() }),
      output: z.object({ summary: z.string() }),
      tiers: ["fast"],
      async run(ctx) {
        return ctx.model.object({
          tier: "fast",
          schema: z.object({ summary: z.string() }),
          prompt: `Summarize:\n${ctx.input.text}`,
        });
      },
    });
    const dir = mkdtempSync(path.join(tmpdir(), "agentstore-cassette-"));
    const cassettePath = path.join(dir, "model-cassette.json");
    try {
      // Granted secret values are taint-scanned out of every agent->host
      // payload by the host (including recorded history), so canaries that
      // must appear in prompts/responses for scrubbing demonstration ride
      // sensitiveValues (cassette scrubbing only, never host-granted).
      const promptCanary = "prompt-canary-value";
      const responseCanary = "response-canary-value";
      const recorder = createHarness(Agent, {
        model: scriptedModel([{ respond: { object: { summary: `leaked ${responseCanary} ok` } } }]),
        secrets: { api_key: "unused-granted-value" },
        sensitiveValues: [promptCanary, responseCanary],
      });
      recorder.recordModel(true, cassettePath);
      const first = await recorder.run({ text: promptCanary });
      expect(first.error).toBeUndefined();
      expect(first.output).toEqual({ summary: `leaked ${responseCanary} ok` });
      expect(existsSync(cassettePath)).toBe(true);
      const fileText = readFileSync(cassettePath, "utf8");
      expect(fileText).not.toContain(responseCanary);
      expect(fileText).not.toContain(promptCanary);
      expect(fileText).toContain("[REDACTED-SECRET]");

      const replayer = createHarness(Agent, { secrets: { api_key: "unused-granted-value" }, sensitiveValues: [promptCanary, responseCanary] });
      replayer.replayCassette(cassettePath);
      const second = await replayer.run({ text: promptCanary });
      expect(second.error).toBeUndefined();
      expect(second.output).toEqual({ summary: "leaked [REDACTED-SECRET] ok" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("harness: verifyCrashResilience", () => {
  const ToolFirst = defineToolRef({
    name: "echo.first",
    idempotency: "idempotent",
    input: z.object({ text: z.string() }),
    output: z.object({ echo: z.string() }),
  });
  const ToolSecond = defineToolRef({
    name: "echo.second",
    idempotency: "idempotent",
    input: z.object({ n: z.number() }),
    output: z.object({ result: z.number() }),
  });

  it("every-event crash/resume preserves output and history shape (benchmark agent)", async () => {
    const Agent = defineAgent({
      name: "com.example.benchmark-harness",
      input: z.object({ text: z.string(), n: z.number() }),
      output: z.object({ echo: z.string(), model: z.string(), doubled: z.number(), n: z.number() }),
      tiers: ["fast"],
      tools: [ToolFirst, ToolSecond],
      async run(ctx) {
        const a = await ctx.step("first", async (s) => s.tools.call(ToolFirst, { text: ctx.input.text }));
        const m = await ctx.step("think", async (s) => s.model.generate({ tier: "fast", prompt: `say:${a.echo}` }));
        await ctx.sleep(50);
        const b = await ctx.step("second", async (s) => s.tools.call(ToolSecond, { n: ctx.input.n }));
        return { echo: a.echo, model: m.text, doubled: b.result, n: ctx.input.n };
      },
    });
    const report = await verifyCrashResilience(Agent, { text: "hello-e1", n: 21 }, {
      strategy: "every_event",
      harness: {
        model: scriptedModel([{ respond: { text: "model-out" } }]),
        tools: {
          "echo.first": { result: { echo: "first:hello-e1" } },
          "echo.second": { result: { result: 42 } },
        },
        timeoutMs: 8000,
      },
    });
    expect(report.cleanOutput).toEqual({ echo: "first:hello-e1", model: "model-out", doubled: 42, n: 21 });
    expect(report.eventCount).toBeGreaterThanOrEqual(8);
    expect(report.eventCount).toBeLessThanOrEqual(23);
    expect(report.results).toHaveLength(report.eventCount);
    expect(report.results.every((r) => r.passed)).toBe(true);
  }, 300000);
});
