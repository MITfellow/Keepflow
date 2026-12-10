/**
 * Coordinator E2E against the arp-spec ScriptedAgent (relative import —
 * simulator is a test dependency only; production src/ never imports it).
 * Fake gateway/kernel ports live in ./fakes.ts beside these tests and are
 * labelled test doubles; production defaults deny/unavailable (asserted in
 * the "production defaults" block at the bottom).
 */
import { describe, expect, it } from "vitest";

import { ScriptedAgent } from "../../../packages/arp-spec/src/simulator/agent.js";

import {
  DeterministicEchoModelGateway,
  ExecutionCoordinator,
  ManualClock,
  InMemoryHistoryStore,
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
    grantedScopes: ["tools:weather.lookup"],
    budget: { currency: "USD", totalMinor: 1000 },
    startInput: { task: "hello" },
    ...overrides,
  };
}

function makeHost(overrides: Partial<CoordinatorConfig> = {}, deps: Partial<CoordinatorDeps> = {}) {
  const store = new InMemoryHistoryStore();
  const gateway = new FakeToolGatewayForTest();
  const host = new ExecutionCoordinator(binding(overrides), {
    history: store,
    toolGateway: gateway,
    kernelPolicy: new AllowAllKernelForTest(),
    modelGateway: new DeterministicEchoModelGateway(),
    clock: new ManualClock(),
    ...deps,
  });
  return { host, store, gateway };
}

/** Pump messages host<->agent until quiescent. Returns every host message seen. */
async function exchange(host: ExecutionCoordinator, agent: ScriptedAgent, msg: unknown): Promise<ArpMessage[]> {
  const seen: ArpMessage[] = [];
  let current: unknown[] = [msg];
  for (let round = 0; round < 12; round += 1) {
    const next: unknown[] = [];
    for (const m of current) {
      const hostOut = await host.handleMessage(m as ArpMessage);
      seen.push(...hostOut);
      for (const h of hostOut) {
        const agentOut = await agent.handle(h as never);
        next.push(...agentOut);
      }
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
  expect(resp?.error, `error response for ${id}`).toBeDefined();
  return resp?.error?.data as { code: string; message: string; details?: Record<string, unknown> };
}

describe("(a) hello-world: initialize -> initialized -> run.start -> tool.call -> model -> run.complete", () => {
  it("drives a full run and records the exact history kinds", async () => {
    const { host, store, gateway } = makeHost(
      { tools: { "weather.lookup": { costMinor: 0 } } },
    );
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);

    expect(agent.selectedVersion).toBe("arp/1");
    expect(agent.started).toBe(true);
    expect(agent.startInput).toEqual({ task: "hello" });

    const toolMsg = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "weather.lookup", args: { city: "Oslo" } },
      idempotency_key: "tool-1",
    });
    await exchange(host, agent, toolMsg);
    const toolResult = resultOf(agent, toolMsg.id as string);
    expect((toolResult["result"] as Record<string, unknown>)["ok"]).toBe(true);
    expect(gateway.calls).toHaveLength(1);
    expect(gateway.calls[0]?.args).toEqual({ city: "Oslo" });

    const modelMsg = agent.buildCommand({
      method: "model.generate",
      params: { messages: [{ role: "user", content: "hello model" }] },
      idempotency_key: "model-1",
    });
    await exchange(host, agent, modelMsg);
    const modelResult = resultOf(agent, modelMsg.id as string);
    expect(String(modelResult["content"])).toContain("hello model");
    expect(modelResult["provider_kind"]).toBe("deterministic-echo");

    const completeMsg = agent.buildCommand({
      method: "run.complete",
      params: { output_summary: "done" },
      idempotency_key: "complete-1",
    });
    await exchange(host, agent, completeMsg);
    resultOf(agent, completeMsg.id as string);
    expect(host.runState).toBe("completed");

    const page = await store.read(host.runKey, -1, 100);
    expect(page.events.map((e) => e.kind)).toEqual([
      "tool.call.completed",
      "model.generate.completed",
      "run.completed",
    ]);
  });
});

describe("(b) replay: session death mid-run, resume attempt 2, dedupe prevents double tool effect", () => {
  it("resumes with history and replays the stored tool result without re-calling the gateway", async () => {
    const { host, store, gateway } = makeHost();
    const agent1 = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent1);

    const toolMsg = agent1.buildCommand({
      method: "tool.call",
      params: { tool_id: "weather.lookup", args: { city: "Oslo" } },
      idempotency_key: "tool-retry-1",
    });
    await exchange(host, agent1, toolMsg);
    resultOf(agent1, toolMsg.id as string);
    expect(gateway.calls).toHaveLength(1);

    host.closeTransport();
    expect(host.currentAttempt).toBe(2);

    const agent2 = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent2);
    expect(agent2.resumed).toBe(true);
    const replayInfo = agent2.runContext?.["replay_info"] as Record<string, unknown>;
    expect(replayInfo["is_replay"]).toBe(true);
    expect(replayInfo["history_event_count"]).toBe(1);

    const retryMsg = agent2.buildCommand({
      method: "tool.call",
      params: { tool_id: "weather.lookup", args: { city: "Oslo" } },
      idempotency_key: "tool-retry-1",
    });
    await exchange(host, agent2, retryMsg);
    const retryResult = resultOf(agent2, retryMsg.id as string);
    expect((retryResult["result"] as Record<string, unknown>)["ok"]).toBe(true);
    // Dedupe: the gateway was NOT called a second time.
    expect(gateway.calls).toHaveLength(1);

    const readMsg = agent2.buildCommand({
      method: "history.read",
      params: { after_event_seq: -1, limit: 10 },
    });
    await exchange(host, agent2, readMsg);
    const readResult = resultOf(agent2, readMsg.id as string);
    const events = readResult["events"] as Array<Record<string, unknown>>;
    expect(events.map((e) => e["kind"])).toContain("tool.call.completed");

    const page = await store.read(host.runKey, -1, 100);
    expect(page.events.map((e) => e.kind)).toEqual(["tool.call.completed"]);
  });
});

describe("(c) budget escrow on spawn_child", () => {
  it("escrows the child cap and denies spawns over the remaining budget", async () => {
    const { host } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: ["children", "durable_replay"] });
    await handshake(host, agent);

    const spawn1 = agent.buildCommand({
      method: "run.spawn_child",
      params: { input: { task: "child" }, budget_cap_minor: 500 },
      idempotency_key: "spawn-1",
    });
    await exchange(host, agent, spawn1);
    const spawnResult = resultOf(agent, spawn1.id as string);
    expect(typeof spawnResult["child_run_id"]).toBe("string");
    expect(host.budgetSnapshot().reserved_minor).toBe(500);

    const spawn2 = agent.buildCommand({
      method: "run.spawn_child",
      params: { input: { task: "child2" }, budget_cap_minor: 600 },
      idempotency_key: "spawn-2",
    });
    await exchange(host, agent, spawn2);
    expect(errorOf(agent, spawn2.id as string).code).toBe("budget_exceeded");

    const reserve = agent.buildCommand({
      method: "budget.reserve",
      params: { amount_minor: 200, currency: "USD" },
      idempotency_key: "reserve-1",
    });
    await exchange(host, agent, reserve);
    const reserveResult = resultOf(agent, reserve.id as string);
    expect(host.budgetSnapshot().reserved_minor).toBe(700);

    const release = agent.buildCommand({
      method: "budget.release",
      params: { reservation_id: reserveResult["reservation_id"] },
      idempotency_key: "release-1",
    });
    await exchange(host, agent, release);
    resultOf(agent, release.id as string);
    expect(host.budgetSnapshot().reserved_minor).toBe(500);
  });
});

describe("(d) secret.get existence-hiding + $secret_ref substitution into declared slots only", () => {
  it("mints handles, hides unknown names, substitutes server-side, and redacts agent-visible results", async () => {
    const { host, gateway } = makeHost({
      secrets: { granted: { "weather.api_key": "s3cr3t-value-xyz" } },
      tools: { "weather.lookup": { credentialSlots: ["credential"], allowsSecret: true, costMinor: 0 } },
    });
    const agent = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    await handshake(host, agent);

    const getMsg = agent.buildCommand({
      method: "secret.get",
      params: { secret_name: "weather.api_key", purpose: "weather" },
    });
    await exchange(host, agent, getMsg);
    const getResult = resultOf(agent, getMsg.id as string);
    const handleId = getResult["handle_id"] as string;
    expect(typeof handleId).toBe("string");
    expect(getResult["labels"]).toEqual(["secret"]);
    expect(JSON.stringify(agent.responsesById.get(getMsg.id as string))).not.toContain("s3cr3t-value-xyz");

    // Existence-hiding: two different unknown names are indistinguishable.
    for (const name of ["missing.key", "other.missing"]) {
      const probe = agent.buildCommand({
        method: "secret.get",
        params: { secret_name: name },
      });
      await exchange(host, agent, probe);
      const err = errorOf(agent, probe.id as string);
      expect(err.code).toBe("permission_denied");
      expect(err.details?.["subcode"]).toBe("secret_not_granted");
      expect(err.message).toBe("secret is not available for this run");
    }

    // $secret_ref outside a declared credential slot -> taint_violation, no gateway call.
    const badSlot = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "weather.lookup", args: { city: "Oslo", api_key: { $secret_ref: handleId } } },
      idempotency_key: "bad-slot-1",
    });
    await exchange(host, agent, badSlot);
    const badErr = errorOf(agent, badSlot.id as string);
    expect(badErr.code).toBe("taint_violation");
    expect(badErr.details?.["subcode"]).toBe("secret_ref_outside_slot");
    expect(gateway.calls).toHaveLength(0);

    // Valid slot -> gateway receives the substituted value server-side...
    const goodSlot = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "weather.lookup", args: { city: "Oslo", credential: { $secret_ref: handleId } } },
      idempotency_key: "good-slot-1",
    });
    await exchange(host, agent, goodSlot);
    resultOf(agent, goodSlot.id as string);
    expect(gateway.calls).toHaveLength(1);
    expect((gateway.calls[0]?.args as Record<string, unknown>)["credential"]).toBe("s3cr3t-value-xyz");
    // ...but the agent-visible result (fake gateway echoes args) is redacted.
    // M5: canonical marker is [REDACTED:secret] (06 §6) — assertion updated
    // to the new marker with identical intent (value absent, marker visible).
    const goodRespJson = JSON.stringify(agent.responsesById.get(goodSlot.id as string));
    expect(goodRespJson).not.toContain("s3cr3t-value-xyz");
    expect(goodRespJson).toContain("[REDACTED:secret]");
  });
});

describe("(e) direction forgery rejected and session closed", () => {
  it("denies a host-to-agent method sent by the agent and closes the session", async () => {
    const { host, gateway } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);

    await exchange(host, agent, agent.wrongDirectionMessage("run.start", {}));
    expect(host.sessionClosed).toBe(true);
    const forgedResp = [...agent.responsesById.values()].at(-1);
    expect(forgedResp?.error?.data.code).toBe("permission_denied");
    expect(forgedResp?.error?.data.details?.["subcode"]).toBe("wrong_direction");

    const after = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "weather.lookup", args: {} },
      idempotency_key: "after-close-1",
    });
    await exchange(host, agent, after);
    expect(errorOf(agent, after.id as string).code).toBe("protocol_error");
    expect(gateway.calls).toHaveLength(0);
  });
});

describe("(f) history forgery rejected; legitimate command.scheduled appends still work", () => {
  it("rejects host-only kinds from history.append without closing the session", async () => {
    const { host, store } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    await handshake(host, agent);

    const forged = agent.forgedHistoryMessage("tool.call.completed");
    await exchange(host, agent, forged);
    const err = errorOf(agent, forged.id as string);
    expect(err.code).toBe("permission_denied");
    expect(err.details?.["subcode"]).toBe("history_forgery");
    expect(host.ready).toBe(true);

    const legit = agent.buildCommand({
      method: "history.append",
      params: { events: [{ kind: "command.scheduled", step_path: "", payload: { note: "ok" } }] },
      idempotency_key: "hist-ok-1",
    });
    await exchange(host, agent, legit);
    const legitResult = resultOf(agent, legit.id as string);
    expect(legitResult["event_seqs"]).toEqual([0]);

    const page = await store.read(host.runKey, -1, 100);
    expect(page.events.map((e) => e.kind)).toEqual(["command.scheduled"]);
  });
});

describe("production defaults deny/unavailable (no test doubles injected)", () => {
  it("denies tool.call via the default deny-by-default kernel and never calls the gateway", async () => {
    const store = new InMemoryHistoryStore();
    const gateway = new FakeToolGatewayForTest();
    const host = new ExecutionCoordinator(binding(), {
      history: store,
      toolGateway: gateway,
      clock: new ManualClock(),
      // no kernelPolicy, no modelGateway: production defaults
    });
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);

    const toolMsg = agent.buildCommand({
      method: "tool.call",
      params: { tool_id: "weather.lookup", args: { city: "Oslo" } },
      idempotency_key: "default-deny-1",
    });
    await exchange(host, agent, toolMsg);
    const err = errorOf(agent, toolMsg.id as string);
    expect(err.code).toBe("permission_denied");
    expect(err.details?.["subcode"]).toBe("kernel_denied");
    expect(err.details?.["kernel_code"]).toBe("policy_not_configured");
    expect(gateway.calls).toHaveLength(0);

    const modelMsg = agent.buildCommand({
      method: "model.generate",
      params: { messages: [{ role: "user", content: "hi" }] },
      idempotency_key: "model-default-1",
    });
    await exchange(host, agent, modelMsg);
    // Kernel denies before the (also unavailable) model gateway: same subcode family.
    expect(errorOf(agent, modelMsg.id as string).code).toBe("permission_denied");
  });

  it("reports model_failed/not_configured when kernel allows but no model gateway is injected", async () => {
    const store = new InMemoryHistoryStore();
    const host = new ExecutionCoordinator(binding(), {
      history: store,
      kernelPolicy: new AllowAllKernelForTest(),
      clock: new ManualClock(),
    });
    const agent = new ScriptedAgent({ requestedCapabilities: [...ALL_CAPS] });
    await handshake(host, agent);

    const modelMsg = agent.buildCommand({
      method: "model.generate",
      params: { messages: [{ role: "user", content: "hi" }] },
      idempotency_key: "model-unavailable-1",
    });
    await exchange(host, agent, modelMsg);
    const err = errorOf(agent, modelMsg.id as string);
    expect(err.code).toBe("model_failed");
    expect(err.details?.["subcode"]).toBe("not_configured");
  });
});

describe("timers fire via tick() against the injected clock", () => {
  it("stores scheduled_for at start and fires exactly once when due", async () => {
    const { host } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    await handshake(host, agent);

    const timerMsg = agent.buildCommand({
      method: "timer.start",
      params: { timer_id: "timer-1", delay_ms: 5000 },
      idempotency_key: "timer-1-start",
    });
    await exchange(host, agent, timerMsg);
    const timerResult = resultOf(agent, timerMsg.id as string);
    expect(timerResult["scheduled_for"]).toBe("2026-12-09T12:00:05.000Z");
    expect(host.pendingTimerIds()).toEqual(["timer-1"]);

    expect(await host.tick()).toEqual([]);
    const fired = await host.advanceTime(5000);
    expect(fired.map((m) => m.method)).toEqual(["timer.fired"]);
    expect(host.pendingTimerIds()).toEqual([]);
    expect(await host.tick()).toEqual([]);
  });
});
