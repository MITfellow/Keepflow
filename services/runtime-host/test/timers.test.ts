/**
 * Durable timers (M3): InMemoryTimerStore lease/fencing units, coordinator
 * sleeping/fast-wait wake semantics against ManualClock, and PG restart
 * survival (new coordinator instance over the same DB fires an overdue
 * timer exactly once). PG parts skip without DATABASE_URL.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ScriptedAgent } from "../../../packages/arp-spec/src/simulator/agent.js";

import {
  ExecutionCoordinator,
  InMemoryHistoryStore,
  InMemoryTimerStore,
  ManualClock,
  PgHistoryStore,
  PgTimerStore,
  type ArpMessage,
  type CoordinatorConfig,
  type CoordinatorDeps,
  type RunKey,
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
  const timers = new InMemoryTimerStore();
  const host = new ExecutionCoordinator(binding(overrides), {
    history: store,
    timers,
    toolGateway: new FakeToolGatewayForTest(),
    kernelPolicy: new AllowAllKernelForTest(),
    clock: new ManualClock(),
    ...deps,
  });
  return { host, store, timers };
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

async function startTimer(host: ExecutionCoordinator, agent: ScriptedAgent, params: Record<string, unknown>, idem: string): Promise<Record<string, unknown>> {
  const msg = agent.buildCommand({ method: "timer.start", params, idempotency_key: idem });
  await exchange(host, agent, msg);
  return resultOf(agent, msg.id as string);
}

// ------------------------------------------------------------------ store units

describe("InMemoryTimerStore lease/fencing", () => {
  const runKey: RunKey = { tenantKind: "workspace", tenantId: "ws-1", runId: "run-1" };

  it("orders due timers by (scheduled_for, creation_seq), cancels once, fences claims", async () => {
    const timers = new InMemoryTimerStore();
    const base = { tenantKind: "workspace", tenantId: "ws-1", runId: "run-1", waitId: "w", stepPath: "" };
    await timers.register({ ...base, timerId: "t2", waitId: "t2", scheduledForMs: 2000, creationSeq: 2 });
    await timers.register({ ...base, timerId: "t1", waitId: "t1", scheduledForMs: 1000, creationSeq: 1 });
    await timers.register({ ...base, timerId: "t3", waitId: "t3", scheduledForMs: 1000, creationSeq: 3 });

    expect((await timers.due(runKey, 1500)).map((t) => t.timerId)).toEqual(["t1", "t3"]);
    expect(await timers.cancel(runKey, "t3")).toBe(true);
    expect(await timers.cancel(runKey, "t3")).toBe(false);
    expect((await timers.due(runKey, 1500)).map((t) => t.timerId)).toEqual(["t1"]);

    const tokenA = await timers.claim(runKey, "t1", "owner-a", 1000, 1500);
    expect(tokenA).toBe(1);
    // Lease still held by A at the same instant: B cannot claim.
    expect(await timers.claim(runKey, "t1", "owner-b", 1000, 1500)).toBeNull();
    // Wrong fencing token cannot fire.
    expect(await timers.markFired(runKey, "t1", 99, new Date(1500).toISOString())).toBe(false);
    expect(await timers.markFired(runKey, "t1", 1, new Date(1500).toISOString())).toBe(true);
    expect(await timers.markFired(runKey, "t1", 1, new Date(1500).toISOString())).toBe(false);
    expect((await timers.due(runKey, 5000)).map((t) => t.timerId)).toEqual(["t2"]);
  });

  it("moveRun carries pending timers to the successor run id", async () => {
    const timers = new InMemoryTimerStore();
    await timers.register({
      tenantKind: "workspace", tenantId: "ws-1", runId: "run-1",
      timerId: "carry", waitId: "carry", stepPath: "", scheduledForMs: 5000, creationSeq: 1,
    });
    expect(await timers.moveRun(runKey, "run-2")).toBe(1);
    expect((await timers.listPending({ ...runKey, runId: "run-2" })).map((t) => t.timerId)).toEqual(["carry"]);
    expect(await timers.listPending(runKey)).toEqual([]);
  });
});

// ------------------------------------------------------------------ coordinator wake

describe("coordinator timer wake semantics (ManualClock)", () => {
  it("sole long timer parks in sleeping, then wakes sleeping->starting->running with run.resume + timer.fired", async () => {
    const { host, store } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    await handshake(host, agent);

    const started = await startTimer(host, agent, { timer_id: "t-sleep", delay_ms: 60000 }, "t-sleep-start");
    expect(started["scheduled_for"]).toBe("2026-12-09T12:01:00.000Z");
    expect(host.runState).toBe("sleeping");
    expect(host.waitingReason()).toMatchObject({ kind: "timeout", source_id: "t-sleep", deadline: "2026-12-09T12:01:00.000Z" });
    expect(await host.tick()).toEqual([]);

    const fired = await host.advanceTime(60000);
    expect(fired.map((m) => m.method)).toEqual(["run.resume", "timer.fired"]);
    expect(host.runState).toBe("running");
    expect(host.pendingTimerIds()).toEqual([]);
    expect(await host.tick()).toEqual([]);
    const kinds = (await store.read(host.runKey, -1, 100)).events.map((e) => e.kind);
    expect(kinds.filter((k) => k === "timer.fired.completed")).toHaveLength(1);
  });

  it("fast-wait timer stays running and notifies only timer.fired", async () => {
    const { host } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    await handshake(host, agent);
    await startTimer(host, agent, { timer_id: "t-fast", delay_ms: 1000 }, "t-fast-start");
    expect(host.runState).toBe("running");
    const fired = await host.advanceTime(1000);
    expect(fired.map((m) => m.method)).toEqual(["timer.fired"]);
    expect(host.runState).toBe("running");
  });

  it("custom fastWaitThresholdMs: 2000ms timer sleeps at threshold 1000, 500ms does not", async () => {
    const a = makeHost({ fastWaitThresholdMs: 1000 });
    const agentA = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    await handshake(a.host, agentA);
    await startTimer(a.host, agentA, { timer_id: "t-long", delay_ms: 2000 }, "t-long-start");
    expect(a.host.runState).toBe("sleeping");

    const b = makeHost({ fastWaitThresholdMs: 1000 });
    const agentB = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    await handshake(b.host, agentB);
    await startTimer(b.host, agentB, { timer_id: "t-short", delay_ms: 500 }, "t-short-start");
    expect(b.host.runState).toBe("running");
  });

  it("explicit park timer sleeps below threshold and wakes with resume", async () => {
    const { host } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    await handshake(host, agent);
    await startTimer(host, agent, { timer_id: "t-park", delay_ms: 100, park: true }, "t-park-start");
    expect(host.runState).toBe("sleeping");
    const fired = await host.advanceTime(100);
    expect(fired.map((m) => m.method)).toEqual(["run.resume", "timer.fired"]);
    expect(host.runState).toBe("running");
  });

  it("timer.cancel persists, wakes a sleeping run, and the timer never fires", async () => {
    const { host, store } = makeHost();
    const agent = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    await handshake(host, agent);
    await startTimer(host, agent, { timer_id: "t-cancel", delay_ms: 60000 }, "t-cancel-start");
    expect(host.runState).toBe("sleeping");

    const cancelMsg = agent.buildCommand({
      method: "timer.cancel",
      params: { timer_id: "t-cancel" },
      idempotency_key: "t-cancel-cancel",
    });
    await exchange(host, agent, cancelMsg);
    expect(resultOf(agent, cancelMsg.id as string)).toMatchObject({ cancelled: true });
    expect(host.runState).toBe("running");
    expect(host.pendingTimerIds()).toEqual([]);

    expect(await host.advanceTime(120000)).toEqual([]);
    const kinds = (await store.read(host.runKey, -1, 100)).events.map((e) => e.kind);
    expect(kinds).not.toContain("timer.fired.completed");
    expect(kinds).toContain("timer.cancel.completed");
  });
});

// ------------------------------------------------------------------ PG restart

const DATABASE_URL = process.env["DATABASE_URL"];
const live = DATABASE_URL !== undefined && DATABASE_URL !== "";

describe.skipIf(!live)("durable timers over PostgreSQL: restart survival", () => {
  let pool: Pool;
  const openStores: Array<{ close(): Promise<void> }> = [];
  const tenantsUsed = new Set<string>();

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL as string });
    const sql = readFileSync(new URL("../migrations/0001_arp_history.sql", import.meta.url), "utf8");
    await pool.query(sql);
  }, 30_000);

  afterAll(async () => {
    for (const s of openStores) await s.close();
    for (const tenantId of tenantsUsed) {
      await pool.query("DELETE FROM arp_timers WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM arp_segments WHERE tenant_id = $1", [tenantId]);
      await pool.query("DELETE FROM arp_history_events WHERE tenant_id = $1", [tenantId]);
    }
    await pool.end();
  });

  it("a new coordinator over the same PG store fires an overdue timer exactly once, scheduled_for unshifted", async () => {
    const tenantId = `itest-${randomUUID()}`;
    tenantsUsed.add(tenantId);
    const cfg = binding({ tenantId, runId: "run-restart" });

    // Coordinator A arms a 60s timer, then goes away (no tick).
    const historyA = new PgHistoryStore({ connectionString: DATABASE_URL as string });
    const timersA = new PgTimerStore({ connectionString: DATABASE_URL as string });
    openStores.push(historyA, timersA);
    const hostA = new ExecutionCoordinator(cfg, {
      history: historyA,
      timers: timersA,
      kernelPolicy: new AllowAllKernelForTest(),
      clock: new ManualClock(),
    });
    const agentA = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    await handshake(hostA, agentA);
    const started = await startTimer(hostA, agentA, { timer_id: "restart-timer", delay_ms: 60000 }, "restart-start");
    expect(started["scheduled_for"]).toBe("2026-12-09T12:01:00.000Z");
    expect(hostA.runState).toBe("sleeping");

    // Coordinator B: fresh instance, fresh pools, same DB, attempt 2.
    const historyB = new PgHistoryStore({ connectionString: DATABASE_URL as string });
    const timersB = new PgTimerStore({ connectionString: DATABASE_URL as string });
    openStores.push(historyB, timersB);
    const hostB = new ExecutionCoordinator(binding({ tenantId, runId: "run-restart", attempt: 2 }), {
      history: historyB,
      timers: timersB,
      kernelPolicy: new AllowAllKernelForTest(),
      clock: new ManualClock(),
    });
    const agentB = new ScriptedAgent({ requestedCapabilities: ["durable_replay"] });
    await handshake(hostB, agentB);
    // Pending durable timer was reloaded at initialize; still parked.
    expect(hostB.pendingTimerIds()).toEqual(["restart-timer"]);
    expect(hostB.runState).toBe("sleeping");
    const storedBefore = await timersB.get(hostB.runKey, "restart-timer");
    expect(storedBefore?.scheduledFor).toBe("2026-12-09T12:01:00.000Z");
    expect(storedBefore?.status).toBe("pending");

    // Scheduler tick two minutes after start: overdue fires once.
    const fired = await hostB.tick(Date.parse("2026-12-09T12:02:00.000Z"));
    expect(fired.map((m) => m.method)).toEqual(["run.resume", "timer.fired"]);
    expect(hostB.runState).toBe("running");
    const storedAfter = await timersB.get(hostB.runKey, "restart-timer");
    expect(storedAfter?.status).toBe("fired");
    expect(storedAfter?.scheduledFor).toBe("2026-12-09T12:01:00.000Z");

    const events = (await historyB.read(hostB.runKey, -1, 100)).events;
    expect(events.filter((e) => e.kind === "timer.fired.completed")).toHaveLength(1);
    expect(await hostB.tick()).toEqual([]);
  });
});
