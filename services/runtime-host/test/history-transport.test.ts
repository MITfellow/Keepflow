/**
 * HistoryStore, framing/transport, transition-table, adapter-default, and
 * sandbox-port tests. Test doubles are in ./fakes.ts (labelled); production
 * defaults are asserted to deny/unavailable.
 */
import { PassThrough } from "node:stream";

import { describe, expect, it } from "vitest";

import { ScriptedAgent } from "../../../packages/arp-spec/src/simulator/agent.js";

import {
  ExecutionCoordinator,
  FrameDecoder,
  FrameTooLargeError,
  HistoryConflictError,
  HostError,
  InMemoryHistoryStore,
  InMemoryTransport,
  KernelPolicyAdapter,
  ManualClock,
  RUN_STATE_TRANSITIONS,
  SandboxUnavailableError,
  StdioTransport,
  ToolGatewayAdapter,
  ToolGatewayError,
  TruncatedFrameError,
  UnavailableSandboxRunner,
  assertTransition,
  attachCoordinator,
  decodeFrames,
  encodeFrame,
  oversizeHeader,
  type RunKey,
} from "../src/index.js";
import { AllowAllKernelForTest, FakeToolGatewayForTest, InMemorySandboxRunnerForTest } from "./fakes.js";

const runKey = (tenantId = "ws-1", runId = "run-1"): RunKey => ({
  tenantKind: "workspace",
  tenantId,
  runId,
});

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("InMemoryHistoryStore", () => {
  it("assigns contiguous seqs, accounts canonical bytes, and pages reads", async () => {
    const store = new InMemoryHistoryStore();
    const key = runKey();
    const first = await store.append(
      key,
      [
        { kind: "tool.call.completed", step_path: "", payload: { tool_id: "weather.lookup" }, labels: [] },
        { kind: "run.completed", step_path: "", payload: { output_summary: "done" }, labels: [] },
      ],
      { expectedLastSeq: -1, chainId: "run-1", segmentSeq: 0, nowIso: "2026-12-09T12:00:00.000Z" },
    );
    expect(first.seqs).toEqual([0, 1]);
    expect(first.lastSeq).toBe(1);
    expect(await store.byteTotal(key)).toBeGreaterThan(0);

    const page = await store.read(key, 0, 1);
    expect(page.events.map((e) => e.event_id)).toEqual([1]);
    expect(page.hasMore).toBe(false);
    expect(page.historyEventCount).toBe(2);
  });

  it("rejects appends whose expectedLastSeq is stale (optimistic concurrency)", async () => {
    const store = new InMemoryHistoryStore();
    const key = runKey();
    await store.append(key, [{ kind: "a", step_path: "", payload: null }], { expectedLastSeq: -1 });
    await expect(
      store.append(key, [{ kind: "b", step_path: "", payload: null }], { expectedLastSeq: -1 }),
    ).rejects.toBeInstanceOf(HistoryConflictError);
    const ok = await store.append(key, [{ kind: "b", step_path: "", payload: null }], { expectedLastSeq: 0 });
    expect(ok.seqs).toEqual([1]);
  });

  it("partitions by tenant: same run id under another tenant is a different history", async () => {
    const store = new InMemoryHistoryStore();
    await store.append(runKey("ws-1"), [{ kind: "a", step_path: "", payload: null }], { expectedLastSeq: -1 });
    expect(await store.lastSeq(runKey("ws-2"))).toBe(-1);
    await store.append(runKey("ws-2"), [{ kind: "b", step_path: "", payload: null }], { expectedLastSeq: -1 });
    const ws1 = await store.read(runKey("ws-1"), -1, 10);
    const ws2 = await store.read(runKey("ws-2"), -1, 10);
    expect(ws1.events.map((e) => e.kind)).toEqual(["a"]);
    expect(ws2.events.map((e) => e.kind)).toEqual(["b"]);
  });

  it("indexes continueAsNew segment chains by chain_id and reads them in order", async () => {
    const store = new InMemoryHistoryStore();
    const tenant = { tenantKind: "workspace" as const, tenantId: "ws-1" };
    await store.createSegment(runKey("ws-1", "run-1"), {
      chainId: "chain-1",
      segmentSeq: 0,
      predecessorRunId: null,
    });
    await store.append(runKey("ws-1", "run-1"), [{ kind: "seg0.event", step_path: "", payload: 1 }], {
      chainId: "chain-1",
      segmentSeq: 0,
    });
    await store.createSegment(runKey("ws-1", "run-2"), {
      chainId: "chain-1",
      segmentSeq: 1,
      predecessorRunId: "run-1",
    });
    await store.append(runKey("ws-1", "run-2"), [{ kind: "seg1.event", step_path: "", payload: 2 }], {
      chainId: "chain-1",
      segmentSeq: 1,
    });

    const segments = await store.listSegments(tenant, "chain-1");
    expect(segments.map((s) => s.runId)).toEqual(["run-1", "run-2"]);
    const chain = await store.readChain(tenant, "chain-1");
    expect(chain.map((e) => e.kind)).toEqual(["seg0.event", "seg1.event"]);
    expect(chain.map((e) => e.segment_seq)).toEqual([0, 1]);
  });
});

describe("length-prefixed framing (03 §6.2.1)", () => {
  it("round-trips coalesced and split frames", () => {
    const a = { jsonrpc: "2.0", method: "ping", meta: { seq: 1 } };
    const b = { jsonrpc: "2.0", method: "tool.call", meta: { seq: 2 } };
    const joined = Buffer.concat([encodeFrame(a), encodeFrame(b)]);
    expect(decodeFrames(joined)).toEqual([a, b]);

    const decoder = new FrameDecoder();
    const single = encodeFrame(a);
    expect(decoder.push(single.subarray(0, 3))).toEqual([]);
    expect(decoder.push(single.subarray(3))).toEqual([a]);
  });

  it("rejects oversize prefixes before reading the body, zero-length frames, and truncation", () => {
    const decoder = new FrameDecoder(1024);
    expect(() => decoder.push(oversizeHeader(10_000))).toThrow(FrameTooLargeError);
    // Decoder is dead after a framing error.
    expect(() => decoder.push(encodeFrame({ ok: true }))).toThrow();

    const zero = new FrameDecoder();
    const zeroPrefix = Buffer.alloc(4);
    expect(() => zero.push(zeroPrefix)).toThrow();

    const truncated = new FrameDecoder();
    truncated.push(encodeFrame({ ok: true }).subarray(0, 5));
    expect(() => truncated.finish()).toThrow(TruncatedFrameError);
  });
});

describe("run state transitions (04 §15.1)", () => {
  it("allows table transitions and rejects illegal ones with a typed conflict", () => {
    expect(() => assertTransition("queued", "starting")).not.toThrow();
    expect(() => assertTransition("running", "completing")).not.toThrow();
    expect(() => assertTransition("completing", "completed")).not.toThrow();
    expect(() => assertTransition("queued", "running")).toThrow(HostError);
    expect(() => assertTransition("completed", "running")).toThrow(HostError);
    expect(RUN_STATE_TRANSITIONS["completed"]).toEqual([]);
    expect(RUN_STATE_TRANSITIONS["continued_as_new"]).toEqual([]);
  });
});

describe("sandbox port honesty", () => {
  it("production runner throws SandboxUnavailableError; the test fake is labelled and records calls", async () => {
    const req = {
      tenant: { tenantKind: "workspace" as const, tenantId: "ws-1" },
      runId: "run-1",
      attempt: 1,
      agentId: "com.example.agent",
      agentVersion: "1.0.0",
      input: { task: "hello" },
    };
    await expect(new UnavailableSandboxRunner().run(req)).rejects.toBeInstanceOf(SandboxUnavailableError);

    const fake = new InMemorySandboxRunnerForTest();
    const result = await fake.run(req);
    expect(result.status).toBe("completed");
    expect(result.outputText).toContain("hello");
    expect(fake.calls).toHaveLength(1);
  });
});

describe("apps/api adapter degradation (no db / wrong tenant / bogus db)", () => {
  it("kernel adapter without a db denies policy_not_configured", async () => {
    const adapter = new KernelPolicyAdapter(null);
    const decision = await adapter.evaluate({
      tenant: { tenantKind: "workspace", tenantId: "ws-1" },
      runId: "run-1",
      attempt: 1,
      stepPath: "",
      scope: "tools:weather.lookup",
      resourcePattern: "weather.lookup",
      risk: "low",
    });
    expect(decision.outcome).toBe("deny");
    expect(decision.code).toBe("policy_not_configured");
  });

  it("kernel adapter denies organization tenants instead of falling back to workspace policy", async () => {
    const adapter = new KernelPolicyAdapter({});
    const decision = await adapter.evaluate({
      tenant: { tenantKind: "organization", tenantId: "org-1" },
      runId: "run-1",
      attempt: 1,
      stepPath: "",
      scope: "tools:weather.lookup",
      resourcePattern: "weather.lookup",
      risk: "low",
    });
    expect(decision.outcome).toBe("deny");
    expect(decision.code).toBe("kernel_tenant_unsupported");
  });

  it("kernel adapter with a bogus db fails closed (deny, never allow)", async () => {
    const adapter = new KernelPolicyAdapter({});
    const decision = await adapter.evaluate({
      tenant: { tenantKind: "workspace", tenantId: "ws-1" },
      runId: "run-1",
      attempt: 1,
      stepPath: "",
      scope: "tools:weather.lookup",
      resourcePattern: "weather.lookup",
      risk: "low",
    });
    expect(decision.outcome).toBe("deny");
  });

  it("tool adapter without a db throws an unavailable ToolGatewayError", async () => {
    const adapter = new ToolGatewayAdapter(null);
    await expect(
      adapter.call({
        tenant: { tenantKind: "workspace", tenantId: "ws-1" },
        runId: "run-1",
        attempt: 1,
        stepPath: "",
        toolId: "weather.lookup",
        args: {},
        idempotencyKey: "k1",
        labels: [],
      }),
    ).rejects.toBeInstanceOf(ToolGatewayError);
  });
});

describe("transports drive the coordinator", () => {
  it("in-memory pair: agent completes handshake + tool.call over attachCoordinator", async () => {
    const store = new InMemoryHistoryStore();
    const gateway = new FakeToolGatewayForTest();
    const host = new ExecutionCoordinator(
      {
        tenantKind: "workspace",
        tenantId: "ws-1",
        runId: "run-1",
        agentId: "com.example.agent",
        agentVersion: "1.0.0",
        manifestCapabilities: ["durable_replay"],
        budget: { currency: "USD", totalMinor: 1000 },
        startInput: { task: "hello" },
      },
      {
        history: store,
        toolGateway: gateway,
        kernelPolicy: new AllowAllKernelForTest(),
        clock: new ManualClock(),
      },
    );
    const [hostEnd, agentEnd] = InMemoryTransport.pair();
    attachCoordinator(hostEnd, host);
    const agent = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    // ScriptedAgent.handle returns its responses instead of sending them;
    // forwarding them here stands in for the agent process's send loop (and
    // keeps agent-direction seq contiguous, exactly as a real agent would).
    agentEnd.onMessage(async (msg) => {
      const responses = await agent.handle(msg as never);
      for (const response of responses) agentEnd.send(response as never);
    });

    agentEnd.send(agent.buildInitialize());
    await flush();
    expect(agent.selectedVersion).toBe("arp/1");

    agentEnd.send(agent.buildInitialized());
    await flush();
    expect(agent.started).toBe(true);

    const toolMsg = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "weather.lookup", args: { city: "Oslo" } },
      idempotency_key: "transport-tool-1",
    });
    agentEnd.send(toolMsg);
    await flush();
    expect(gateway.calls).toHaveLength(1);
    expect(agent.responsesById.get(toolMsg.id as string)?.result).toBeDefined();
  });

  it("stdio transport over caller-owned streams answers a framed initialize", async () => {
    const store = new InMemoryHistoryStore();
    const host = new ExecutionCoordinator(
      {
        tenantKind: "workspace",
        tenantId: "ws-1",
        runId: "run-1",
        agentId: "com.example.agent",
        agentVersion: "1.0.0",
        manifestCapabilities: ["durable_replay"],
      },
      { history: store, clock: new ManualClock() },
    );
    const agentIn = new PassThrough();
    const hostOut = new PassThrough();
    const transport = new StdioTransport(agentIn, hostOut);
    attachCoordinator(transport, host);

    const received: Buffer[] = [];
    hostOut.on("data", (chunk: Buffer) => received.push(chunk));

    const agent = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    agentIn.write(encodeFrame(agent.buildInitialize()));
    await flush();

    const messages = decodeFrames(Buffer.concat(received)) as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(1);
    const result = messages[0]?.["result"] as Record<string, unknown>;
    expect(result["selected_version"]).toBe("arp/1");
    transport.close();
  });
});
