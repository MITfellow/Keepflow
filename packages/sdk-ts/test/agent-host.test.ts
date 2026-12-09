/**
 * Integration tests against the arp-spec ScriptedHost simulator.
 *
 * The simulator is message-level (handle(msg) -> msg[]), so a small bridge
 * pumps framed messages between the SDK LengthPrefixedTransport and
 * host.handle(). Simulator import uses a relative path (M2-local; the
 * arp-spec package does not export ./simulator — coordinator may add an
 * export later).
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
// Relative simulator import paths are the M2 test-local choice (see header).
import { ScriptedHost, type HostConfig } from "../../arp-spec/src/simulator/index.js";
import type { ArpMessage } from "../../arp-spec/src/simulator/types.js";
import { connect, defineAgent, defineToolRef, serve, type AgentDefinition, type ByteTransport, LengthPrefixedTransport, createInMemoryPair } from "../src/index.js";

interface Bridge {
  transport: LengthPrefixedTransport;
  pump: Promise<void>;
  toHost: Array<Record<string, unknown>>;
  stop(): Promise<void>;
}

function startBridge(
  host: ScriptedHost,
  byte: ByteTransport,
  opts: { kick: "start" | "resume" | "none"; input?: unknown },
): Bridge {
  const transport = new LengthPrefixedTransport(byte);
  const toHost: Array<Record<string, unknown>> = [];
  let kicked = false;
  const pump = (async (): Promise<void> => {
    try {
      for await (const raw of transport.messages()) {
        const msg = raw as ArpMessage;
        toHost.push(raw as Record<string, unknown>);
        const outs = await host.handle(msg);
        for (const out of outs) {
          await transport.send(out);
        }
        if (!kicked && opts.kick !== "none" && msg.method === "initialized") {
          kicked = true;
          const kickMsg = opts.kick === "start" ? host.startRun(opts.input ?? null) : host.resumeRun();
          await transport.send(kickMsg);
        }
      }
    } catch {
      // Pump ends on transport close / framing teardown in tests.
    }
  })();
  return {
    transport,
    pump,
    toHost,
    async stop(): Promise<void> {
      await transport.close().catch(() => undefined);
      await Promise.race([
        pump,
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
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

function terminalOutput(toHost: Array<Record<string, unknown>>): Record<string, unknown> | undefined {
  for (const msg of toHost) {
    if (msg["method"] === "run.complete") {
      const params = msg["params"] as Record<string, unknown> | undefined;
      return params?.["output"] as Record<string, unknown> | undefined;
    }
  }
  return undefined;
}

async function runWithHost<I, O>(
  agentDef: AgentDefinition<I, O>,
  host: ScriptedHost,
  opts: { kick: "start" | "resume"; input?: unknown },
): Promise<{ toHost: Array<Record<string, unknown>>; bridge: Bridge }> {
  const [agentByte, hostByte] = createInMemoryPair();
  const bridge = startBridge(host, hostByte, opts);
  const servePromise = serve(agentDef, agentByte);
  try {
    // Wait on the captured terminal message, not host.isTerminated: a
    // replayed run.complete with identical key+params returns the host's
    // stored dedupe response without re-dispatching (isTerminated stays
    // false after resetSession) — the message is the reliable signal.
    await waitFor(() =>
      bridge.toHost.some((m) => m["method"] === "run.complete" || m["method"] === "run.fail"),
    );
  } finally {
    await bridge.stop();
    await Promise.race([
      servePromise.catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  }
  return { toHost: bridge.toHost, bridge };
}

const ListEvents = defineToolRef({
  name: "calendar.list_events",
  idempotency: "idempotent",
  input: z.object({ calendarId: z.string() }),
  output: z.object({ events: z.array(z.object({ id: z.string(), title: z.string() })) }),
});

describe("sdk agent vs ScriptedHost", () => {
  // Host round-trips are fast locally; 20s leaves headroom over waitFor(10s).
  it("(a) hello-world agent completes with validated output", async () => {
    const Hello = defineAgent({
      name: "com.example.hello",
      input: z.object({ text: z.string() }),
      output: z.object({ greeting: z.string() }),
      async run(ctx) {
        return { greeting: `Hello ${ctx.input.text}` };
      },
    });
    const host = new ScriptedHost({});
    const { toHost } = await runWithHost(Hello, host, { kick: "start", input: { text: "world" } });
    expect(host.runState).toBe("completed");
    expect(terminalOutput(toHost)).toEqual({ greeting: "Hello world" });
    expect(host.historyKinds()).toContain("run.completed");
  });

  it("(b) tool-call agent inside a step; ctx.now anchored by host history", async () => {
    const Briefer = defineAgent({
      name: "com.example.briefer",
      input: z.object({ calendarId: z.string() }),
      output: z.object({ brief: z.string(), now: z.number() }),
      tools: [ListEvents],
      async run(ctx) {
        const fetched = await ctx.step("fetch", async () => {
          const now = ctx.now();
          const { events } = await ctx.tools.call(ListEvents, { calendarId: ctx.input.calendarId });
          return { events, now };
        });
        return { brief: fetched.events.map((e) => e.title).join("; "), now: fetched.now };
      },
    });
    const host = new ScriptedHost({
      tools: {
        "calendar.list_events": {
          result: { events: [{ id: "1", title: "Standup" }, { id: "2", title: "Design review" }] },
        },
      },
    });
    const { toHost } = await runWithHost(Briefer, host, { kick: "start", input: { calendarId: "cal-1" } });
    expect(host.runState).toBe("completed");
    expect(host.toolEffectCount("calendar.list_events")).toBe(1);
    expect(host.historyKinds()).toContain("tool.call.completed");
    expect(host.historyKinds()).toContain("command.scheduled");
    expect(terminalOutput(toHost)).toEqual({
      brief: "Standup; Design review",
      now: Date.parse("2026-12-09T12:00:00.000Z"),
    });
  });

  it("(c) replay: step activity is not re-executed and output is identical", async () => {
    let stepExecutions = 0;
    const ReplayAgent = defineAgent({
      name: "com.example.replay",
      input: z.object({ calendarId: z.string() }),
      output: z.object({ brief: z.string(), executions: z.number() }),
      tools: [ListEvents],
      async run(ctx) {
        const fetched = await ctx.step("fetch", async () => {
          stepExecutions += 1;
          const { events } = await ctx.tools.call(ListEvents, { calendarId: ctx.input.calendarId });
          return { brief: events.map((e) => e.title).join("; ") };
        });
        return { brief: fetched.brief, executions: stepExecutions };
      },
    });
    const host = new ScriptedHost({
      tools: {
        "calendar.list_events": { result: { events: [{ id: "1", title: "Standup" }] } },
      },
    });
    const first = await runWithHost(ReplayAgent, host, { kick: "start", input: { calendarId: "cal-1" } });
    expect(stepExecutions).toBe(1);
    expect(host.toolEffectCount("calendar.list_events")).toBe(1);
    const firstOutput = terminalOutput(first.toHost);
    expect(firstOutput).toEqual({ brief: "Standup", executions: 1 });

    // Restart: same host (history retained), fresh session via run.resume.
    host.resetSession();
    const second = await runWithHost(ReplayAgent, host, { kick: "resume" });
    expect(stepExecutions).toBe(1);
    expect(host.toolEffectCount("calendar.list_events")).toBe(1);
    expect(terminalOutput(second.toHost)).toEqual(firstOutput);
    expect(host.toolExecutionCount("calendar.list_events")).toBe(1);
  });

  it("model.object parses JSON output and validates against the schema", async () => {
    const Summarizer = defineAgent({
      name: "com.example.summarizer2",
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
    const host = new ScriptedHost({
      models: [{ content: '{"summary":"ok","bullets":["a","b"]}' }],
    } satisfies HostConfig);
    const { toHost } = await runWithHost(Summarizer, host, { kick: "start", input: { text: "long text" } });
    expect(host.runState).toBe("completed");
    expect(terminalOutput(toHost)).toEqual({ summary: "ok", bullets: ["a", "b"] });
    expect(host.modelCallCount).toBe(1);
  });

  it("model.object repairs invalid output inside the same step (bounded)", async () => {
    const Summarizer = defineAgent({
      name: "com.example.summarizer3",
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
    const host = new ScriptedHost({
      models: [{ content: "not json at all" }, { content: '{"summary":"fixed","bullets":[]}' }],
    });
    const { toHost } = await runWithHost(Summarizer, host, { kick: "start", input: { text: "long text" } });
    expect(host.runState).toBe("completed");
    expect(terminalOutput(toHost)).toEqual({ summary: "fixed", bullets: [] });
    expect(host.modelCallCount).toBe(2);
  });
});

describe("layer 0 client vs ScriptedHost", () => {
  it("connect() handshakes and issues typed requests", async () => {
    const host = new ScriptedHost({});
    const [clientByte, hostByte] = createInMemoryPair();
    const bridge = startBridge(host, hostByte, { kick: "none" });
    const client = await connect(clientByte, { capabilities: ["durable_replay"] });
    try {
      expect(client.handshake.selectedVersion).toBe("arp/1");
      expect(client.handshake.runContext["run_id"]).toBe(host.currentRunId);
      const budget = await client.request<Record<string, unknown>>("budget.query", {});
      const snapshot = budget["budget_snapshot"] as Record<string, unknown>;
      expect(snapshot["total_minor"]).toBe(100000);
      await client.notify("log", { level: "info", message: "client-check" });
      expect(host.ready).toBe(true);
    } finally {
      await client.close();
      await bridge.stop();
    }
  });
});
