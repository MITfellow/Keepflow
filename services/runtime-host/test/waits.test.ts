/**
 * Signal inbox + waits (M3, 04 §5-§9/§15): signal.wait race groups with
 * loser wait.cancelled, approval/input registries waking waiting_input,
 * run.await child completion, cross-run same-tenant signal.send with
 * cross-tenant not_found, buffered inbox persisted in history (incl.
 * restart over the same store), and continueAsNew carry (§15.3).
 * All deterministic: ManualClock, no real sleeps.
 */
import { describe, expect, it } from "vitest";

import { ScriptedAgent } from "../../../packages/arp-spec/src/simulator/agent.js";

import {
  ExecutionCoordinator,
  InMemoryHistoryStore,
  InMemorySignalHub,
  ManualClock,
  type ArpMessage,
  type CoordinatorConfig,
  type CoordinatorDeps,
} from "../src/index.js";
import { AllowAllKernelForTest, FakeToolGatewayForTest } from "./fakes.js";

const ALL_CAPS = [
  "durable_replay", "checkpoint", "streaming_model", "streaming_tool",
  "memory", "artifacts", "ui", "children", "a2a", "triggers", "taint_labels",
];

function binding(overrides: Partial<CoordinatorConfig> = {}): CoordinatorConfig {
  return {
    tenantKind: "workspace",
    tenantId: "ws-1",
    runId: "run-1",
    agentId: "com.example.agent",
    agentVersion: "1.0.0",
    source: "developer_test",
    manifestCapabilities: [...ALL_CAPS],
    budget: { currency: "USD", totalMinor: 1000 },
    startInput: { task: "hello" },
    ...overrides,
  };
}

function makeHost(overrides: Partial<CoordinatorConfig> = {}, deps: Partial<CoordinatorDeps> = {}) {
  const store = new InMemoryHistoryStore();
  const host = new ExecutionCoordinator(binding(overrides), {
    history: store,
    toolGateway: new FakeToolGatewayForTest(),
    kernelPolicy: new AllowAllKernelForTest(),
    clock: new ManualClock(),
    ...deps,
  });
  return { host, store };
}

async function exchange(host: ExecutionCoordinator, agent: ScriptedAgent, msg: unknown): Promise<ArpMessage[]> {
  const seen: ArpMessage[] = [];
  let current: unknown[] = [msg];
  for (let round = 0; round < 12; round += 1) {
    const next: unknown[] = [];
    for (const m of current) {
      const hostOut = await host.handleMessage(m as ArpMessage);
      seen.push(...hostOut);
      for (const h of hostOut) next.push(...(await agent.handle(h as never)));
    }
    if (next.length === 0) break;
    current = next;
  }
  return seen;
}

async function handshake(host: ExecutionCoordinator, agent: ScriptedAgent): Promise<void> {
  await exchange(host, agent, agent.buildInitialize());
  await exchange(host, agent, agent.buildInitialized());
}

function resultOf(agent: ScriptedAgent, id: string): Record<string, unknown> {
  const resp = agent.responsesById.get(id);
  expect(resp, `response for ${id}`).toBeDefined();
  expect(resp?.error, `no error for ${id}: ${JSON.stringify(resp?.error)}`).toBeUndefined();
  return (resp?.result ?? {}) as Record<string, unknown>;
}

function errorOf(agent: ScriptedAgent, id: string): { code: string; message: string; details?: Record<string, unknown> } {
  const resp = agent.responsesById.get(id);
  expect(resp, `response for ${id}`).toBeDefined();
  return resp?.error?.data as { code: string; message: string; details?: Record<string, unknown> };
}

async function send(host: ExecutionCoordinator, agent: ScriptedAgent, method: string, params: Record<string, unknown>, idem: string): Promise<Record<string, unknown>> {
  const msg = agent.buildCommand({ method, params, idempotency_key: idem });
  await exchange(host, agent, msg);
  return resultOf(agent, msg.id as string);
}

describe("signal race group: loser is cancelled, never fires", () => {
  it("signal.wait + timer.start in one group: signal wins, timer wait.cancelled", async () => {
    const { host, store } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    await handshake(host, agent);

    const sigWait = await send(host, agent, "signal.wait", { signal_name: "go", wait_id: "w-sig", group_id: "g1" }, "sig-wait-1");
    expect(sigWait).toMatchObject({ wait_id: "w-sig", status: "pending" });
    expect(host.runState).toBe("waiting_signal");

    const timer = await send(host, agent, "timer.start", { timer_id: "t-race", delay_ms: 60000, group_id: "g1" }, "t-race-start");
    expect(timer["timer_id"]).toBe("t-race");
    // Non-timeout race leg keeps precedence: still waiting_signal, not sleeping.
    expect(host.runState).toBe("waiting_signal");
    expect(host.waitingReason()).toMatchObject({ kind: "signal", source_id: "go" });

    const delivered = await host.deliverSignal({ signal_name: "go", payload: { ok: 1 } });
    expect(delivered.map((m) => m.method)).toContain("signal.deliver");
    const cancelled = delivered.find((m) => m.method === "wait.cancelled");
    expect(cancelled?.params).toMatchObject({ wait_id: "t-race", group_id: "g1" });
    for (const m of delivered) await agent.handle(m as never);

    expect(host.runState).toBe("running");
    expect(host.pendingTimerIds()).toEqual([]);
    expect(await host.advanceTime(120000)).toEqual([]);

    const events = (await store.read(host.runKey, -1, 100)).events;
    const loser = events.find((e) => e.kind === "wait.cancel.completed");
    expect(loser?.payload).toMatchObject({ wait_id: "t-race", group_id: "g1", race_loser: true });
    expect(events.map((e) => e.kind)).not.toContain("timer.fired.completed");
  });
});

describe("approval/input registries wake waiting_input", () => {
  it("approval.request parks in waiting_input; resolveApproval wakes to running", async () => {
    const { host, store } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: ["ui", "durable_replay"] });
    await handshake(host, agent);

    const req = await send(host, agent, "approval.request", { prompt: "send it?", approval_id: "ap-1", wait_id: "w-ap1" }, "ap-req-1");
    expect(req).toMatchObject({ approval_id: "ap-1", status: "pending", wait_id: "w-ap1" });
    expect(host.runState).toBe("waiting_input");
    expect(host.waitingReason()).toMatchObject({ kind: "approval", source_id: "ap-1" });

    const out = await host.resolveApproval("ap-1", "approved");
    expect(out.map((m) => m.method)).toEqual(["approval.resolved"]);
    expect(out[0]?.params).toMatchObject({ approval_id: "ap-1", decision: "approved" });
    expect(host.runState).toBe("running");
    for (const m of out) await agent.handle(m as never);

    const kinds = (await store.read(host.runKey, -1, 100)).events.map((e) => e.kind);
    expect(kinds).toContain("approval.resolved.completed");
    await expect(host.resolveApproval("ap-1", "approved")).rejects.toMatchObject({ body: { code: "conflict" } });
  });

  it("input.request parks in waiting_input; provideInput wakes to running with the value", async () => {
    const { host } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: ["ui", "durable_replay"] });
    await handshake(host, agent);

    const req = await send(host, agent, "input.request", { input_id: "in-1", prompt: "which file?" }, "in-req-1");
    expect(req).toMatchObject({ input_id: "in-1", status: "pending" });
    expect(host.runState).toBe("waiting_input");

    const out = await host.provideInput("in-1", { answer: 42 });
    expect(out.map((m) => m.method)).toEqual(["input.provided"]);
    expect(out[0]?.params).toMatchObject({ input_id: "in-1", value: { answer: 42 } });
    expect(host.runState).toBe("running");
  });
});

describe("child spawn + run.await completion delivery", () => {
  it("completeChild delivers child.completed to the parent session and releases escrow", async () => {
    const { host, store } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: ["children", "durable_replay"] });
    await handshake(host, agent);

    const spawn = await send(host, agent, "run.spawn_child", { input: { task: "child" }, budget_cap_minor: 100 }, "spawn-1");
    const childId = spawn["child_run_id"] as string;
    expect(host.budgetSnapshot().reserved_minor).toBe(100);

    const awaited = await send(host, agent, "run.await", { child_run_id: childId, wait_id: "w-child" }, "await-1");
    expect(awaited).toMatchObject({ child_run_id: childId, status: "pending" });
    expect(host.runState).toBe("waiting_signal");
    expect(host.waitingReason()).toMatchObject({ kind: "child", source_id: childId });

    const out = await host.completeChild(childId, "completed", { answer: 1 });
    expect(out.map((m) => m.method)).toContain("child.completed");
    const completed = out.find((m) => m.method === "child.completed");
    expect(completed?.params).toMatchObject({ child_run_id: childId, outcome: "completed", output: { answer: 1 } });
    for (const m of out) await agent.handle(m as never);

    expect(host.runState).toBe("running");
    expect(host.budgetSnapshot().reserved_minor).toBe(0);
    expect(host.childRecord(childId)?.status).toBe("completed");
    const kinds = (await store.read(host.runKey, -1, 100)).events.map((e) => e.kind);
    expect(kinds).toContain("child.completed.completed");
  });
});

describe("cross-run signal.send: same tenant delivered, cross-tenant not_found", () => {
  it("delivers into the target run's history; other-tenant target answers not_found with no write", async () => {
    const hub = new InMemorySignalHub();
    const a = makeHost({ tenantId: "ws-A", runId: "run-A" }, { signalHub: hub });
    const b = makeHost({ tenantId: "ws-B", runId: "run-B" }, { signalHub: hub });
    const c = makeHost({ tenantId: "ws-A", runId: "run-C" }, { signalHub: hub });
    const agentA = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    const agentB = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    const agentC = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    await handshake(a.host, agentA);
    await handshake(b.host, agentB);
    await handshake(c.host, agentC);

    // C parks on signal "go".
    await send(c.host, agentC, "signal.wait", { signal_name: "go", wait_id: "w-c" }, "c-wait-1");
    expect(c.host.runState).toBe("waiting_signal");

    // A (same tenant ws-A) signals C by run id.
    const sent = await send(
      a.host,
      agentA,
      "signal.send",
      { signal_name: "go", target: { kind: "run", run_id: "run-C" }, payload: { x: 1 } },
      "a-send-1",
    );
    expect(sent).toMatchObject({ delivered: 1, queued: 0 });
    expect(c.host.runState).toBe("running");

    // Persisted in C's history as signal.delivered (inbox), payload intact.
    const cEvents = (await c.store.read(c.host.runKey, -1, 100)).events;
    const deliveredEvent = cEvents.find((e) => e.kind === "signal.delivered.completed");
    expect(deliveredEvent?.payload).toMatchObject({ signal_name: "go", payload: { x: 1 } });
    // And queued for C's own transport loop, not A's session.
    const cOut = c.host.takeOutboundMessages();
    expect(cOut.map((m) => m.method)).toContain("signal.deliver");
    for (const m of cOut) await agentC.handle(m as never);
    expect(a.host.takeOutboundMessages()).toEqual([]);

    // Cross-tenant: explicit other-tenant target -> not_found (404-class),
    // indistinguishable from missing, and B's history stays clean.
    const crossMsg = agentA.buildCommand({
      method: "signal.send",
      params: {
        signal_name: "go",
        target: { kind: "run", run_id: "run-B", tenant_kind: "workspace", tenant_id: "ws-B" },
        payload: { x: 2 },
      },
      idempotency_key: "a-send-cross",
    });
    await exchange(a.host, agentA, crossMsg);
    expect(errorOf(agentA, crossMsg.id as string).code).toBe("not_found");

    // Cross-tenant without explicit tenant fields: hub lookup is tenant-exact.
    const crossMsg2 = agentA.buildCommand({
      method: "signal.send",
      params: { signal_name: "go", target: { kind: "run", run_id: "run-B" }, payload: { x: 3 } },
      idempotency_key: "a-send-cross-2",
    });
    await exchange(a.host, agentA, crossMsg2);
    expect(errorOf(agentA, crossMsg2.id as string).code).toBe("not_found");

    const bEvents = (await b.store.read(b.host.runKey, -1, 100)).events;
    expect(bEvents.map((e) => e.kind)).not.toContain("signal.delivered.completed");
    expect(b.host.takeOutboundMessages()).toEqual([]);
  });
});

describe("buffered signal inbox persisted in history", () => {
  it("a signal with no waiter buffers with payload; a restarted coordinator consumes it", async () => {
    const first = makeHost();
    const agent1 = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    await handshake(first.host, agent1);

    expect(await first.host.deliverSignal({ signal_name: "later", payload: { n: 7 } })).toEqual([]);
    const bufferedEvent = (await first.store.read(first.host.runKey, -1, 100)).events.find(
      (e) => e.kind === "signal.delivered.completed",
    );
    expect(bufferedEvent?.payload).toMatchObject({ signal_name: "later", buffered: true, payload: { n: 7 } });

    // Fresh coordinator instance over the SAME history store (restart):
    // inbox is rebuilt from history events, not process memory.
    const host2 = new ExecutionCoordinator(binding({ attempt: 2 }), {
      history: first.store,
      kernelPolicy: new AllowAllKernelForTest(),
      clock: new ManualClock(),
    });
    const agent2 = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    await handshake(host2, agent2);
    const waited = await send(host2, agent2, "signal.wait", { signal_name: "later", wait_id: "w-later" }, "later-wait-1");
    expect(waited).toMatchObject({ wait_id: "w-later", status: "resolved", payload: { n: 7 } });
    expect(host2.runState).toBe("running");
  });
});

describe("continueAsNew carry (§15.3): inbox, timers, approvals carry; reservations release", () => {
  it("atomic close seeds successor header; carried state resolves against the successor", async () => {
    const { host, store } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);
    const oldRunId = host.currentRunId;

    const reserved = await send(host, agent, "budget.reserve", { amount_minor: 200, currency: "USD" }, "reserve-1");
    expect(typeof reserved["reservation_id"]).toBe("string");
    expect(host.budgetSnapshot().reserved_minor).toBe(200);

    await send(host, agent, "timer.start", { timer_id: "carry-t", delay_ms: 60000 }, "carry-t-start");
    await host.deliverSignal({ signal_name: "carry-sig", payload: { k: 2 } });
    await send(host, agent, "approval.request", { prompt: "p", approval_id: "ap-carry", wait_id: "w-carry" }, "ap-carry-req");
    await send(host, agent, "saga.register", { name: "refund", step_path: "charge#0" }, "saga-1");

    const closed = await send(
      host,
      agent,
      "run.continue_as_new",
      { state: { step: 2 }, carry: { memory: true, budget: true } },
      "continue-1",
    );
    const newRunId = closed["new_run_id"] as string;
    expect(typeof newRunId).toBe("string");
    expect(host.runState).toBe("continued_as_new");
    expect(host.successorRunIdValue).toBe(newRunId);
    // Reservations settled/released at close; balance (total) carries.
    expect(host.budgetSnapshot().reserved_minor).toBe(0);
    expect(host.budgetSnapshot().total_minor).toBe(1000);

    const oldEvents = (await store.read({ tenantKind: "workspace", tenantId: "ws-1", runId: oldRunId }, -1, 100)).events;
    expect(oldEvents[oldEvents.length - 1]?.kind).toBe("run.continued_as_new");
    const newEvents = (await store.read({ tenantKind: "workspace", tenantId: "ws-1", runId: newRunId }, -1, 100)).events;
    expect(newEvents).toHaveLength(1);
    expect(newEvents[0]?.kind).toBe("segment.header");
    expect(newEvents[0]?.payload).toMatchObject({
      predecessor_run_id: oldRunId,
      state: { step: 2 },
      carry: { memory: true, budget: true },
    });
    const segments = await store.listSegments({ tenantKind: "workspace", tenantId: "ws-1" }, oldRunId);
    expect(segments.map((s) => s.runId)).toContain(newRunId);

    // Successor session on the same coordinator object.
    const agent2 = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent2);
    expect(agent2.resumed).toBe(true);
    expect(host.pendingTimerIds()).toEqual(["carry-t"]);

    // Carried buffered signal resolves immediately against the successor.
    const waited = await send(host, agent2, "signal.wait", { signal_name: "carry-sig", wait_id: "w-carry-sig" }, "carry-sig-wait");
    expect(waited).toMatchObject({ status: "resolved", payload: { k: 2 } });

    // Carried approval resolves against the successor.
    const resolved = await host.resolveApproval("ap-carry", "approved");
    expect(resolved.map((m) => m.method)).toContain("approval.resolved");

    // Carried timer fires (sole pending timeout > threshold -> sleeping wake).
    const fired = await host.advanceTime(60000);
    expect(fired.map((m) => m.method)).toContain("timer.fired");
    expect(host.pendingTimerIds()).toEqual([]);
  });
});
